import type { GuildConfig, GuildConfigStore } from "../../guilds/index.js";
import { earningRule, sharedXpGuildIds, type XpConfig, type XpMethod } from "../domain/policy.js";

export interface XpRepository {
  award(
    guildId: string,
    userId: string,
    method: XpMethod,
    amount: number,
    cooldownSeconds: number,
  ): Promise<boolean>;
  sharingConfigurations(): Promise<XpConfig[]>;
  totals(guildIds: string[], userId?: string): Promise<{ userId: string; xp: number | null }[]>;
}

export class XpService {
  private readonly pendingEventConfigs = new Map<string, Promise<GuildConfig | null>>();
  private readonly lastAwards = new Map<string, number>();
  private readonly pendingAwards = new Map<
    string,
    { startedAt: number; promise: Promise<boolean>; retry?: Promise<boolean> }
  >();

  constructor(
    private readonly repository: XpRepository,
    private readonly config: Pick<GuildConfigStore, "getOrCreate" | "findByGuildId">,
    private readonly now: () => number = () => performance.now(),
    private readonly maxCooldownEntries = 100_000,
  ) {}
  async award(guildId: string, userId: string, method: XpMethod = "messages") {
    return (await this.earn(guildId, userId, method)).status === "awarded";
  }
  async awardEvent(
    guildId: string,
    userId: string,
    method: XpMethod,
    verifyOwnership: () => Promise<boolean>,
  ) {
    if (!this.config.findByGuildId) {
      return (await verifyOwnership()) && this.award(guildId, userId, method);
    }
    let pendingConfig = this.pendingEventConfigs.get(guildId);
    if (!pendingConfig) {
      pendingConfig = this.config.findByGuildId(guildId).finally(() => {
        this.pendingEventConfigs.delete(guildId);
      });
      this.pendingEventConfigs.set(guildId, pendingConfig);
    }
    const config = await pendingConfig;
    if (!config || !earningRule(config, method) || !(await verifyOwnership())) return false;
    const current = await this.config.findByGuildId(guildId);
    const rule = current && earningRule(current, method);
    return rule ? this.applyAward(guildId, userId, method, rule, true) : false;
  }
  async earn(guildId: string, userId: string, method: XpMethod) {
    const config = await this.config.getOrCreate(guildId);
    const rule = earningRule(config, method);
    if (!rule) return { status: "disabled" as const, amount: 0 };
    const awarded = await this.applyAward(guildId, userId, method, rule, true);
    return {
      status: awarded ? ("awarded" as const) : ("cooldown" as const),
      amount: rule.amount,
    };
  }
  private async applyAward(
    guildId: string,
    userId: string,
    method: XpMethod,
    rule: NonNullable<ReturnType<typeof earningRule>>,
    allowRetry: boolean,
  ): Promise<boolean> {
    const key = `${guildId}:${userId}:${method}`;
    const startedAt = this.now();
    const lastAward = this.lastAwards.get(key);
    if (lastAward !== undefined && startedAt - lastAward < rule.cooldownSeconds * 1000)
      return false;

    // Include the rule so an in-flight write cannot hide a settings change.
    const pendingKey = `${key}:${rule.amount}:${rule.cooldownSeconds}`;
    const pending = this.pendingAwards.get(pendingKey);
    if (pending && startedAt - pending.startedAt < rule.cooldownSeconds * 1000) {
      if ((await pending.promise) || !allowRetry) return false;
      // The persisted cooldown may have elapsed. Let one waiter own the retry
      // and share its completion with the rest of the original burst.
      if (pending.retry) {
        await pending.retry;
        return false;
      }
      pending.retry = this.retryAward(guildId, userId, method, rule);
      return pending.retry;
    }

    const write = this.repository.award(guildId, userId, method, rule.amount, rule.cooldownSeconds);
    this.pendingAwards.set(pendingKey, { startedAt, promise: write });
    try {
      const awarded = await write;
      if (awarded && this.maxCooldownEntries > 0) {
        // Start the cooldown before I/O, conservatively. PostgreSQL remains the
        // authority after eviction, a restart, or awards from another process.
        const latestAward = Math.max(startedAt, this.lastAwards.get(key) ?? -Infinity);
        this.lastAwards.delete(key);
        if (this.lastAwards.size >= this.maxCooldownEntries)
          this.lastAwards.delete(this.lastAwards.keys().next().value!);
        this.lastAwards.set(key, latestAward);
      }
      return awarded;
    } finally {
      if (this.pendingAwards.get(pendingKey)?.promise === write)
        this.pendingAwards.delete(pendingKey);
    }
  }
  private async retryAward(
    guildId: string,
    userId: string,
    method: XpMethod,
    rule: NonNullable<ReturnType<typeof earningRule>>,
  ): Promise<boolean> {
    const config = this.config.findByGuildId
      ? await this.config.findByGuildId(guildId)
      : await this.config.getOrCreate(guildId);
    const current = config && earningRule(config, method);
    if (
      !current ||
      current.amount !== rule.amount ||
      current.cooldownSeconds !== rule.cooldownSeconds
    )
      return false;
    return this.applyAward(guildId, userId, method, current, false);
  }
  async totals(guildId: string, userId?: string) {
    const config = await this.config.getOrCreate(guildId);
    const configs =
      config.xpSharing === "server" ? [] : await this.repository.sharingConfigurations();
    const totals = await this.repository.totals(sharedXpGuildIds(config, configs), userId);
    return totals
      .map((row) => ({ userId: row.userId, xp: row.xp ?? 0 }))
      .sort((a, b) => b.xp - a.xp || a.userId.localeCompare(b.userId));
  }
}
