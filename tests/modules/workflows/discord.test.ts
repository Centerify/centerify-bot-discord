import { afterEach, expect, test, vi } from "vitest";
import { discordModuleToken } from "../../../src/adapters/discord/modules.js";
import { ModuleRegistry } from "../../../src/core/index.js";
import { guildOwnershipToken } from "../../../src/modules/guilds/index.js";
import { createWorkflowsModule } from "../../../src/modules/workflows/module.js";
import { eventOperationKey, WorkflowStore } from "../../../src/modules/workflows/store.js";
import type { Workflow } from "../../../src/modules/workflows/workflows.js";

vi.mock("../../../src/adapters/prisma/client.js", () => ({ db: {} }));
afterEach(() => vi.restoreAllMocks());

async function setup(event: "command" | "memberJoin") {
  const channel = {
    id: "111111111111111111",
    send: vi.fn(),
    isTextBased: () => true,
    permissionsFor: () => ({ has: () => true }),
  };
  const actor = { id: "222222222222222222", permissions: { has: () => true } };
  const guild = {
    id: "333333333333333333",
    ownerId: actor.id,
    members: { fetch: vi.fn(async () => actor) },
    channels: { fetch: async () => channel },
  };
  const client = { isReady: () => true, guilds: { cache: new Map([[guild.id, guild]]) } };
  const app = new ModuleRegistry();
  const isVerified = vi.fn(async () => true);
  for (const id of ["runtime", "guilds", "custom-commands"]) {
    app.register({
      metadata: { id, name: id, version: "1" },
      register(context) {
        if (id === "guilds") context.provide(guildOwnershipToken, { isVerified } as never);
      },
    });
  }
  app.register(createWorkflowsModule(client as never, () => app));
  await app.start();
  const definition = app.extensions(discordModuleToken)[0]!.value.definition;
  // PostgreSQL jsonb can return a different key order than the parsed workflow.
  const published: Workflow = {
    name: "greet",
    nodes: [
      {
        id: "start",
        kind: "trigger",
        label: "Start",
        position: { x: 0, y: 0 },
        config: { event, channelId: channel.id },
      },
      {
        id: "reply",
        kind: "response",
        label: "Reply",
        position: { x: 1, y: 0 },
        config: { text: "Hello {user.id}" },
      },
    ],
    description: "",
    version: 1,
    edges: [{ id: "path", source: "start", target: "reply", port: "next" }],
  };
  const saved = { name: published.name, published, enabled: true, updatedBy: actor.id };
  const workflow = vi.spyOn(WorkflowStore.prototype, "workflow").mockResolvedValue(saved as never);
  vi.spyOn(WorkflowStore.prototype, "workflows").mockResolvedValue([saved] as never);
  vi.spyOn(WorkflowStore.prototype, "emit").mockResolvedValue({} as never);
  const once = vi
    .spyOn(WorkflowStore.prototype, "once")
    .mockImplementation(async (_guild, _actor, _key, _input, run) => run());
  const interaction = {
    id: "444444444444444444",
    deferReply: vi.fn(),
    editReply: vi.fn(),
    inCachedGuild: () => true,
    guild,
    guildId: guild.id,
    channelId: channel.id,
    user: actor,
    options: { getString: (name: string) => (name === "name" ? "greet" : "") },
  };
  const command = () => definition.commands!.flow!.prototype.chatInputRun!(interaction as never);
  const member = { id: "555555555555555555", guild, joinedTimestamp: 20 };
  const join = () =>
    definition.events!.find((handler) => handler.event === "guildMemberAdd")!.run([member]);
  return {
    app,
    saved,
    guild,
    actor,
    channel,
    once,
    interaction,
    workflow,
    isVerified,
    member,
    command,
    join,
  };
}

test("/flow executes the published definition using the original interaction deduplication key", async () => {
  const f = await setup("command");
  await f.command();
  expect(f.once).toHaveBeenCalledWith(
    f.guild.id,
    f.actor.id,
    eventOperationKey(f.interaction.id),
    { workflow: "greet", interactionId: f.interaction.id },
    expect.any(Function),
  );
  expect(f.channel.send).toHaveBeenCalledWith({
    content: `Hello ${f.actor.id}`,
    allowedMentions: { parse: [] },
  });
  await f.app.stop();
});

test("disabling a published workflow or revoking guild verification blocks /flow effects", async () => {
  const f = await setup("command");
  f.workflow
    .mockResolvedValueOnce(f.saved as never)
    .mockResolvedValueOnce({ ...f.saved, enabled: false } as never);
  await f.command();
  expect(f.interaction.editReply).toHaveBeenCalledWith(
    expect.objectContaining({ content: "Workflow changed or was disabled" }),
  );
  f.isVerified.mockResolvedValue(false);
  await f.command();
  expect(f.interaction.editReply).toHaveBeenCalledWith(
    expect.objectContaining({ content: "Server verification is required" }),
  );
  expect(f.channel.send).not.toHaveBeenCalled();
  await f.app.stop();
});

test("a member join runs under the current owner and retains the original event key", async () => {
  const f = await setup("memberJoin");
  await f.join();
  expect(f.once).toHaveBeenCalledWith(
    f.guild.id,
    f.actor.id,
    eventOperationKey(`${f.guild.id}:${f.member.id}:20:greet`),
    { workflow: "greet", event: "memberJoin", memberId: f.member.id },
    expect.any(Function),
  );
  expect(f.channel.send).toHaveBeenCalledTimes(1);
  f.guild.ownerId = "666666666666666666";
  await f.join();
  expect(f.channel.send).toHaveBeenCalledTimes(1);
  await f.app.stop();
});
