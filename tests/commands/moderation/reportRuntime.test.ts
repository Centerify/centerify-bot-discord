import { beforeEach, expect, test, vi } from "vitest";
import { MessageFlags, PermissionFlagsBits, PermissionsBitField } from "discord.js";

const mocks = vi.hoisted(() => ({ config: vi.fn(), history: vi.fn(), updateStatus: vi.fn() }));
vi.mock("../../../src/modules/guilds/discord/index.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../src/modules/guilds/discord/index.js")>()),
  guildConfigService: { getOrCreate: mocks.config },
  requireVerifiedOwnership: async () => true,
}));
vi.mock("../../../src/modules/moderation/discord/services.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../src/modules/moderation/discord/services.js")>()),
  moderationCaseService: { recentForUser: mocks.history },
  reportService: {
    createReport: async () => ({ reportNumber: 1 }),
    updateStatus: mocks.updateStatus,
  },
}));
vi.mock("../../../src/modules/moderation/discord/commandUtils.js", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../../../src/modules/moderation/discord/commandUtils.js")
  >()),
  isModerationLogChannel: () => true,
}));
vi.mock("../../../src/modules/moderation/discord/permissionGuards.js", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../../../src/modules/moderation/discord/permissionGuards.js")
  >()),
  validateChannelSendAccess: () => null,
}));
vi.mock("../../../src/adapters/discord/resources.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../src/adapters/discord/resources.js")>()),
  trackCollector: vi.fn(),
}));

import { ReportCommand } from "../../../src/modules/moderation/discord/commands/report.js";

beforeEach(() => vi.resetAllMocks());

test.each([
  { action: "history", allowed: true },
  { action: "accept", allowed: true },
  { action: "accept", allowed: false },
])(
  "acknowledges $action before applying current report access (allowed: $allowed)",
  async ({ action, allowed }) => {
    const guildId = "111111111111111111";
    const reviewerId = "222222222222222222";
    const reportedId = "333333333333333333";
    const roleId = "444444444444444444";
    const reviewer = {
      permissions: new PermissionsBitField(PermissionFlagsBits.ModerateMembers),
      roles: { cache: new Map([[roleId, {}]]) },
    };
    const fetchMember = vi.fn().mockResolvedValue(reviewer);
    const on = vi.fn();
    const guild = {
      channels: {
        fetch: async () => ({
          send: async () => ({ createMessageComponentCollector: () => ({ on }) }),
        }),
      },
      members: { fetch: fetchMember },
    };
    mocks.config
      .mockResolvedValueOnce({ loggingEnabled: true, loggingChannelId: "555555555555555555" })
      .mockResolvedValueOnce({
        commandRoleAccess: {
          report: { allowedRoleIds: [roleId], deniedRoleIds: allowed ? [] : [roleId] },
        },
      });
    mocks.history.mockResolvedValue([]);
    mocks.updateStatus.mockResolvedValue({ status: "ACCEPTED" });
    await ReportCommand.prototype.chatInputRun({
      inCachedGuild: () => true,
      guildId,
      guild,
      options: { getUser: () => ({ id: reportedId }), getString: () => "reason" },
      user: { id: reviewerId },
      deferReply: vi.fn(),
      editReply: vi.fn(),
    } as never);
    const acknowledge = vi.fn();
    const followUp = vi.fn();
    const editReply = vi.fn();
    await on.mock.calls[0]![1]({
      inCachedGuild: () => true,
      guildId,
      guild,
      user: { id: reviewerId },
      member: reviewer,
      customId: `report:${guildId}:1:${action}`,
      deferUpdate: acknowledge,
      followUp,
      editReply,
    });

    expect(acknowledge).toHaveBeenCalledOnce();
    expect(acknowledge.mock.invocationCallOrder[0]).toBeLessThan(
      fetchMember.mock.invocationCallOrder[1]!,
    );
    expect(fetchMember).toHaveBeenLastCalledWith({ user: reviewerId, force: true });
    expect(mocks.config).toHaveBeenCalledTimes(2);
    if (allowed && action === "history") {
      expect(mocks.history).toHaveBeenCalledWith(guildId, reportedId, 5);
      expect(followUp).toHaveBeenCalledWith(
        expect.objectContaining({
          content: "No moderation history found.",
          flags: MessageFlags.Ephemeral,
        }),
      );
      expect(editReply).not.toHaveBeenCalled();
    } else if (allowed) {
      expect(mocks.updateStatus).toHaveBeenCalledWith({
        guildId,
        reportNumber: 1,
        status: "ACCEPTED",
        reviewedBy: reviewerId,
      });
      expect(editReply).toHaveBeenCalledWith(expect.objectContaining({ components: [] }));
      expect(followUp).not.toHaveBeenCalled();
    } else {
      expect(mocks.history).not.toHaveBeenCalled();
      expect(mocks.updateStatus).not.toHaveBeenCalled();
      expect(editReply).not.toHaveBeenCalled();
      expect(followUp).toHaveBeenCalledWith(
        expect.objectContaining({ flags: MessageFlags.Ephemeral }),
      );
    }
  },
);
