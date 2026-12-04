import { Command, type SapphireClient } from "@sapphire/framework";
import { Events, InteractionContextType, MessageFlags, PermissionFlagsBits as P } from "discord.js";
import { type ModuleRegistry, loggerToken } from "../../core/index.js";
import { discordEvent, withDiscord } from "../../adapters/discord/modules.js";
import { withApplication } from "../../adapters/discord/context.js";
import { WorkflowService } from "./service.js";
import { checkedWorkflow } from "./workflows.js";
import { eventOperationKey } from "./store.js";

export function createWorkflowsModule(
  client: SapphireClient,
  getApplication: () => ModuleRegistry,
) {
  let service: WorkflowService;
  class FlowCommand extends Command {
    override registerApplicationCommands(registry: Command.Registry) {
      registry.registerChatInputCommand((builder) =>
        builder
          .setName("flow")
          .setDescription("Run a published Centerify workflow")
          .setContexts(InteractionContextType.Guild)
          .addStringOption((o) =>
            o.setName("name").setDescription("Published workflow name").setRequired(true),
          )
          .addStringOption((o) =>
            o.setName("arguments").setDescription("Space-separated arguments"),
          ),
      );
    }
    override async chatInputRun(interaction: Command.ChatInputCommandInteraction) {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      try {
        if (!interaction.inCachedGuild()) throw new Error("Run workflows in a server");
        const saved = await service.store.workflow(
          interaction.guildId,
          interaction.options.getString("name", true),
        );
        if (!saved?.enabled || !saved.published) throw new Error("This workflow is not published");
        const definition = checkedWorkflow(saved.published);
        if (definition.nodes.find((n) => n.kind === "trigger")?.config.event !== "command")
          throw new Error("This workflow uses an event trigger");
        const actor = await interaction.guild.members.fetch({
          user: interaction.user.id,
          force: true,
        });
        const channel = await service.channel(interaction.guild, actor, interaction.channelId);
        const result = await service.store.once(
          interaction.guildId,
          actor.id,
          eventOperationKey(interaction.id),
          { workflow: definition.name, interactionId: interaction.id },
          () =>
            service.runWorkflow(
              interaction.guild,
              actor,
              channel,
              definition,
              (interaction.options.getString("arguments") ?? "").split(/\s+/).filter(Boolean),
            ),
        );
        await interaction.editReply({
          content: `Workflow ${result.status}. ${result.trace.length} steps. Run ${result.runId}`,
          allowedMentions: { parse: [] },
        });
      } catch (error) {
        await interaction.editReply({
          content: error instanceof Error ? error.message.slice(0, 1800) : "Workflow failed",
          allowedMentions: { parse: [] },
        });
      }
    }
  }
  return withDiscord(
    {
      metadata: {
        id: "workflows",
        name: "Published Discord workflows",
        version: "1.0.0",
        dependsOn: ["guilds", "custom-commands"],
      },
      register() {
        service = new WorkflowService(client, getApplication());
      },
      stop() {
        service.stop();
      },
    },
    async () => ({
      commands: { flow: FlowCommand },
      events: [
        discordEvent(Events.GuildMemberAdd, async (member) => {
          const flows = await service.store.workflows(member.guild.id);
          for (const flow of flows.filter((f) => f.enabled && f.published)) {
            try {
              const definition = checkedWorkflow(flow.published),
                trigger = definition.nodes.find((n) => n.kind === "trigger");
              if (trigger?.config.event !== "memberJoin") continue;
              const owner = await member.guild.members
                .fetch({ user: flow.updatedBy, force: true })
                .catch(() => null);
              if (
                !owner ||
                owner.id !== member.guild.ownerId ||
                !owner.permissions.has(P.ManageGuild)
              )
                continue;
              const channel = await service.channel(
                member.guild,
                owner,
                String(trigger.config.channelId),
              );
              await withApplication(getApplication(), () =>
                service.store.once(
                  member.guild.id,
                  owner.id,
                  eventOperationKey(
                    `${member.guild.id}:${member.id}:${member.joinedTimestamp}:${definition.name}`,
                  ),
                  { workflow: definition.name, event: "memberJoin", memberId: member.id },
                  () => service.runWorkflow(member.guild, owner, channel, definition, [member.id]),
                ),
              );
            } catch (error) {
              getApplication()
                .resolve(loggerToken)
                .error({ err: error, workflow: flow.name }, "Member join workflow failed");
              await service.store.emit(
                member.guild.id,
                "workflow.failed",
                `Member join workflow ${flow.name} failed`,
              );
            }
          }
        }),
      ],
    }),
  );
}
