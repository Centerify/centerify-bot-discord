import { isDeepStrictEqual } from "node:util";
import { type SapphireClient } from "@sapphire/framework";
import {
  PermissionFlagsBits as P,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  StringSelectMenuBuilder,
  type Guild,
  type GuildMember,
  type GuildTextBasedChannel,
} from "discord.js";
import { z } from "zod";
import { type ModuleRegistry } from "../../core/index.js";
import {
  guildConfigToken,
  guildOwnershipToken,
  commandRoleDenial,
  warningRoleSettings,
} from "../guilds/index.js";
import {
  customCommandsToken,
  type CustomCommandRecord,
  type EffectAction,
} from "../custom-commands/index.js";
import { ComponentActionExecutor } from "../custom-commands/discord/index.js";
import { validateAssignableRole } from "../guilds/discord/index.js";
import { warnMemberKey } from "../moderation/index.js";
import {
  validateMemberAction,
  getOrCreateWarnRole,
  applyWarningRoleStyle,
  scheduleWarningRoleRemoval,
} from "../moderation/discord/index.js";
import { WorkflowError } from "./errors.js";
import { WorkflowStore } from "./store.js";
import { executeWorkflow, interpolate, type Workflow, type WorkflowNode } from "./workflows.js";
import { changeTicketState } from "./tickets.js";

const snowflake = z.string().regex(/^\d{17,20}$/, "Use a Discord ID");
export class WorkflowService {
  private readonly cooldowns = new Map<string, number>();
  private readonly runs = new Set<AbortController>();
  constructor(
    readonly client: SapphireClient,
    readonly application: ModuleRegistry,
    readonly store = new WorkflowStore(),
  ) {}
  async channel(guild: Guild, actor: GuildMember, id: string): Promise<GuildTextBasedChannel> {
    const channel = await guild.channels.fetch(id, { force: true });
    if (
      !channel ||
      !channel.isTextBased() ||
      !channel.permissionsFor(actor)?.has([P.ViewChannel, P.SendMessages])
    )
      throw new WorkflowError(
        403,
        "Choose a server text channel you can view and send messages in",
      );
    return channel;
  }
  async effect(
    guild: Guild,
    actor: GuildMember,
    channel: GuildTextBasedChannel,
    action: EffectAction,
  ) {
    const config = await this.application.resolve(guildConfigToken).getOrCreate(guild.id);
    const canonical =
      action.action === "removetimeout"
        ? "timeout"
        : action.action === "addrole" || action.action === "removerole"
          ? "role"
          : action.action;
    const denial = commandRoleDenial(
      config.commandRoleAccess,
      canonical,
      new Set(actor.roles.cache.keys()),
    );
    if (denial) throw new WorkflowError(403, denial);
    if (action.action === "warn") {
      const moderator = await guild.members.fetch({ user: actor.id, force: true }),
        target = await guild.members.fetch({ user: action.userId, force: true }),
        me = await guild.members.fetchMe({ force: true });
      if (!moderator.permissions.has(P.ModerateMembers))
        throw new WorkflowError(403, "Moderate Members permission is required");
      if (
        !(await this.application.resolve(guildOwnershipToken).isVerified(guild.id, guild.ownerId))
      )
        throw new WorkflowError(403, "Server verification is required");
      const invalid = validateMemberAction({ guild, moderator, target });
      if (invalid) throw new WorkflowError(403, invalid);
      if (target.user.bot || target.user.system || !target.manageable)
        throw new WorkflowError(403, "Choose a member who can be warned");
      const settings = warningRoleSettings(config.warningRoleSettings),
        durationMs = action.durationMs ?? settings.defaultDurationMs;
      if (settings.mode !== "none" && !me.permissions.has(P.ManageRoles))
        throw new WorkflowError(
          403,
          "Centerify needs Manage Roles for the configured warning policy",
        );
      const result = await this.application.resolve(warnMemberKey).execute(
        {
          guildId: guild.id,
          targetUserId: target.id,
          moderatorUserId: moderator.id,
          reason: action.reason,
          durationMs,
        },
        {
          prepareRole: async (_, count) => {
            const role = await getOrCreateWarnRole(guild, count, settings);
            if (!role) return { id: null, name: "No role", error: null };
            const roleError = validateAssignableRole(guild, role, moderator);
            if (!roleError) await applyWarningRoleStyle(role, settings);
            return { id: role.id, name: role.name, error: roleError };
          },
          assignRole: async (_, id) => {
            await target.roles.add(id, `Centerify warning by ${moderator.id}`);
          },
        },
      );
      if (result.status === "rejected") throw new WorkflowError(403, result.reason);
      if (durationMs) scheduleWarningRoleRemoval(guild.client, result.moderationCase);
      return `Warning added — Case #${result.moderationCase.caseNumber}.`;
    }
    const command = {
      id: 0,
      guildId: guild.id,
      ...this.application.resolve(customCommandsToken).validator.definition({
        name: "workflow-action",
        content: [{ type: "TEXT", text: "Workflow action" }],
      }),
      createdBy: actor.id,
      updatedBy: actor.id,
      createdAt: "",
      updatedAt: "",
      usageCount: 0,
      lastUsedAt: null,
    } as CustomCommandRecord;
    return new ComponentActionExecutor().execute(
      {
        guildId: guild.id,
        channelId: channel.id,
        userId: actor.id,
        guild,
        member: actor,
        channel,
        command,
        args: [],
        source: "internal",
      },
      action,
      async () => command,
      () => true,
    );
  }
  async runWorkflow(
    guild: Guild,
    actor: GuildMember,
    channel: GuildTextBasedChannel,
    w: Workflow,
    args: string[],
  ) {
    if (this.runs.size >= 100) throw new WorkflowError(429, "Workflow capacity reached");
    const runId = crypto.randomUUID();
    const controller = new AbortController();
    this.runs.add(controller);
    const respond = async (text: string) => {
      if (controller.signal.aborted) throw new WorkflowError(408, "Cancelled");
      await channel.send({ content: text, allowedMentions: { parse: [] } });
    };
    try {
      const result = await executeWorkflow(
        w,
        {
          authorize: async () => {
            if (!this.client.isReady() || !this.client.guilds.cache.has(guild.id))
              throw new WorkflowError(503, "Centerify is disconnected from this server");
            const member = await guild.members
              .fetch({ user: actor.id, force: true })
              .catch(() => null);
            if (!member) throw new WorkflowError(403, "You are no longer a member of this server");
            if (
              !(await this.application
                .resolve(guildOwnershipToken)
                .isVerified(guild.id, guild.ownerId))
            )
              throw new WorkflowError(403, "Server verification is required");
            const current = await this.store.workflow(guild.id, w.name);
            if (!current?.enabled || !isDeepStrictEqual(current.published, w))
              throw new WorkflowError(409, "Workflow changed or was disabled");
            await this.channel(guild, member, channel.id);
          },
          permission: async (name) =>
            (await guild.members.fetch({ user: actor.id, force: true })).permissions.has(
              P[name as keyof typeof P],
            ),
          cooldown: async (id, seconds) => {
            const now = Date.now();
            for (const [k, until] of this.cooldowns) if (until < now) this.cooldowns.delete(k);
            const key = `${guild.id}:${w.name}:${id}:${actor.id}`;
            if ((this.cooldowns.get(key) ?? 0) > now) return false;
            if (this.cooldowns.size > 100000)
              throw new WorkflowError(429, "Cooldown capacity reached");
            this.cooldowns.set(key, now + seconds * 1000);
            return true;
          },
          action: async (node, values) => {
            const c = node.config,
              text = interpolate(c.text, values);
            const fresh = await guild.members.fetch({ user: actor.id, force: true });
            if (["response", "error"].includes(node.kind)) {
              await respond(text);
              return "Response sent";
            }
            if (node.kind === "embed") {
              await channel.send({
                embeds: [
                  {
                    title: String(c.title ?? "").slice(0, 256) || undefined,
                    description: text,
                    color: Number(c.color ?? 0xa78bfa),
                  },
                ],
                allowedMentions: { parse: [] },
              });
              return "Embed sent";
            }
            if (node.kind === "components") {
              if (c.url)
                await channel.send({
                  content: text,
                  components: [
                    new ActionRowBuilder<ButtonBuilder>().addComponents(
                      new ButtonBuilder()
                        .setStyle(ButtonStyle.Link)
                        .setURL(String(c.url))
                        .setLabel(String(c.label ?? "Learn more").slice(0, 80)),
                    ),
                  ],
                  allowedMentions: { parse: [] },
                });
              else
                await channel.send({
                  content: text,
                  components: [
                    new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
                      new StringSelectMenuBuilder()
                        .setCustomId("centerify:workflow:preview")
                        .setPlaceholder("Informational options")
                        .setDisabled(true)
                        .addOptions(
                          (c.options as string[]).map((o, i) => ({
                            label: String(o).slice(0, 100),
                            value: String(i),
                          })),
                        ),
                    ),
                  ],
                  allowedMentions: { parse: [] },
                });
              return c.url
                ? "Link button sent"
                : "Informational select menu sent (no action handler)";
            }
            if (node.kind === "action")
              return this.effect(guild, fresh, channel, this.nodeEffect(node, values));
            if (node.kind === "ticket") {
              await changeTicketState(
                guild,
                fresh,
                channel.id,
                c.action === "close" ? "closed" : "open",
              );
              return "Ticket updated";
            }
            throw new WorkflowError(400, "Unsupported action");
          },
        },
        {
          args,
          actorId: actor.id,
          signal: controller.signal,
        },
      );
      await this.store.emit(
        guild.id,
        "workflow.executed",
        `Run ${w.name}: ${result.status}`,
        actor.id,
        { runId, name: w.name, status: result.status, trace: result.trace },
      );
      return { runId, ...result };
    } finally {
      this.runs.delete(controller);
    }
  }
  nodeEffect(
    node: WorkflowNode,
    values: ReadonlyMap<string, string | number | boolean>,
  ): EffectAction {
    const c = node.config,
      userId = snowflake.parse(interpolate(c.userId, values)),
      reason = interpolate(c.reason, values);
    if (c.action === "addrole" || c.action === "removerole")
      return { action: c.action, userId, roleId: snowflake.parse(c.roleId) };
    if (c.action === "timeout")
      return { action: "timeout", userId, reason, durationMs: Number(c.durationMs) };
    return { action: c.action, userId, reason } as EffectAction;
  }
  stop() {
    for (const run of this.runs.values()) run.abort();
  }
}
