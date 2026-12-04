import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { WorkflowStore } from "../../src/modules/workflows/store.js";
import { createDatabase } from "../../src/adapters/prisma/client.js";
import { PrismaGuildConfigRepository } from "../../src/modules/guilds/infrastructure/PrismaGuildConfigRepository.js";
const url = process.env.TEST_DATABASE_URL,
  guild = `workflow-integration-${randomUUID()}`;
let database: ReturnType<typeof createDatabase>, store: WorkflowStore;
describe.skipIf(!url)("workflow PostgreSQL guarantees", () => {
  beforeAll(() => {
    database = createDatabase(url);
    store = new WorkflowStore(database);
  });
  afterAll(async () => {
    if (!database) return;
    await database.orm.public.DashboardOperation.where({ guildId: guild }).deleteAll();
    await database.orm.public.DashboardEvent.where({ guildId: guild }).deleteAll();
    await database.orm.public.GuildConfig.where({ guildId: guild }).deleteAll();
    await database.close();
  });
  test("concurrent duplicate sensitive requests execute once and replay the result", async () => {
    const key = randomUUID(),
      run = vi.fn(async () => ({ applied: true }));
    const results = await Promise.allSettled([
      store.once(guild, "actor", key, { workflow: "ban" }, run),
      store.once(guild, "actor", key, { workflow: "ban" }, run),
    ]);
    expect(run).toHaveBeenCalledTimes(1);
    expect(results.some((r) => r.status === "fulfilled")).toBe(true);
    await expect(store.once(guild, "actor", key, { workflow: "ban" }, run)).resolves.toEqual({
      applied: true,
    });
    await expect(store.once(guild, "actor", key, { workflow: "kick" }, run)).rejects.toMatchObject({
      status: 409,
    });
  });
  test("uncertain effects cannot execute again with the same operation key", async () => {
    const key = randomUUID(),
      run = vi.fn(async () => {
        throw new Error("Result lost after Discord effect");
      });
    await expect(store.once(guild, "actor", key, { workflow: "timeout" }, run)).rejects.toThrow();
    await expect(
      store.once(guild, "actor", key, { workflow: "timeout" }, run),
    ).rejects.toMatchObject({ status: 409 });
    expect(run).toHaveBeenCalledTimes(1);
  });
  test("atomic setting revisions reject stale writes", async () => {
    const repo = new PrismaGuildConfigRepository(database),
      initial = await repo.getOrCreate(guild);
    const [a, b] = await Promise.all([
      repo.updateIfCurrent(guild, { welcomeEnabled: true }, initial.updatedAt),
      repo.updateIfCurrent(guild, { loggingEnabled: true }, initial.updatedAt),
    ]);
    expect([a, b].filter(Boolean)).toHaveLength(1);
    const saved = a ?? b;
    expect(Date.parse(saved!.updatedAt)).toBeGreaterThan(Date.parse(initial.updatedAt));
    await expect(
      repo.updateIfCurrent(guild, { welcomeEnabled: false }, initial.updatedAt),
    ).resolves.toBeNull();
  });
});
