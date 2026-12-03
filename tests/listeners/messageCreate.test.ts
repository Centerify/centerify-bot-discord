import { currentApplication } from "../../src/adapters/discord/context.js";
import { loggerToken } from "../../src/core/index.js";
import { beforeEach, expect, test, vi } from "vitest";
import type { Message } from "discord.js";

const mocks = vi.hoisted(() => ({
  verified: vi.fn(),
  award: vi.fn(),
  custom: vi.fn(),
  error: vi.fn(),
}));
vi.mock("../../src/modules/guilds/discord/ownership.js", () => ({
  guildOwnershipService: { isVerified: mocks.verified },
}));
vi.mock("../../src/modules/xp/discord/services.js", () => ({
  xpService: {
    async awardEvent(
      guildId: string,
      userId: string,
      method: string,
      verify: () => Promise<boolean>,
    ) {
      if (await verify()) return mocks.award(guildId, userId, method);
    },
  },
}));
vi.mock("../../src/modules/custom-commands/discord/legacyRunner.js", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../../src/modules/custom-commands/discord/legacyRunner.js")
  >()),
  runCustomCommand: mocks.custom,
}));
vi.mock("../../src/adapters/logging/runtime.js", () => ({ logger: { error: mocks.error } }));

import { dispatchDiscordEvent } from "../../src/adapters/discord/modules.js";

const message = {
  guild: { id: "guild-a" },
  author: { id: "member-a", bot: false },
  webhookId: null,
  system: false,
  content: "!hello",
};

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(currentApplication().resolve(loggerToken), "error").mockImplementation(mocks.error);
  mocks.verified.mockResolvedValue(true);
});

test("verified guild messages award XP and run custom commands", async () => {
  await dispatchDiscordEvent(currentApplication(), "messageCreate", message as unknown as Message);
  expect(mocks.award).toHaveBeenCalledWith("guild-a", "member-a", "messages");
  expect(mocks.custom).toHaveBeenCalledWith(message);
});

test("custom command delivery does not wait for XP storage", async () => {
  let finishXp!: () => void;
  mocks.award.mockReturnValue(
    new Promise<void>((resolve) => {
      finishXp = resolve;
    }),
  );
  const running = dispatchDiscordEvent(
    currentApplication(),
    "messageCreate",
    message as unknown as Message,
  );
  try {
    await vi.waitFor(() => expect(mocks.custom).toHaveBeenCalledWith(message));
  } finally {
    finishXp();
    await running;
  }
});

test.each(["hello", "", undefined])(
  "ordinary messages only check ownership for XP (%s)",
  async (content) => {
    await dispatchDiscordEvent(currentApplication(), "messageCreate", {
      ...message,
      content,
    } as unknown as Message);
    expect(mocks.verified).toHaveBeenCalledOnce();
    expect(mocks.award).toHaveBeenCalledWith("guild-a", "member-a", "messages");
    expect(mocks.custom).not.toHaveBeenCalled();
  },
);

test.each([
  { ...message, guild: null },
  { ...message, author: { ...message.author, bot: true } },
  { ...message, webhookId: "webhook" },
  { ...message, system: true },
])("ignores non-member messages", async (ignored) => {
  await dispatchDiscordEvent(currentApplication(), "messageCreate", ignored as unknown as Message);
  expect(mocks.verified).not.toHaveBeenCalled();
  expect(mocks.award).not.toHaveBeenCalled();
  expect(mocks.custom).not.toHaveBeenCalled();
});

test("unverified guilds cannot earn XP or dispatch custom commands", async () => {
  mocks.verified.mockResolvedValue(false);
  await dispatchDiscordEvent(currentApplication(), "messageCreate", message as unknown as Message);
  expect(mocks.award).not.toHaveBeenCalled();
  expect(mocks.custom).not.toHaveBeenCalled();
});

test("ownership check failures stop all automatic message actions", async () => {
  mocks.verified.mockRejectedValue(new Error("Database unavailable"));
  await expect(
    dispatchDiscordEvent(currentApplication(), "messageCreate", message as unknown as Message),
  ).resolves.toBeUndefined();
  expect(mocks.award).not.toHaveBeenCalled();
  expect(mocks.custom).not.toHaveBeenCalled();
  expect(mocks.error).toHaveBeenCalledTimes(2);
});

test("XP failures do not prevent custom commands in an authorized server", async () => {
  mocks.award.mockRejectedValue(new Error("XP unavailable"));
  await expect(
    dispatchDiscordEvent(currentApplication(), "messageCreate", message as unknown as Message),
  ).resolves.toBeUndefined();
  expect(mocks.custom).toHaveBeenCalledWith(message);
});

test("custom command errors are contained and logged", async () => {
  mocks.custom.mockRejectedValue(new Error("Missing Access"));
  await expect(
    dispatchDiscordEvent(currentApplication(), "messageCreate", message as unknown as Message),
  ).resolves.toBeUndefined();
  expect(mocks.error).toHaveBeenCalledOnce();
});
