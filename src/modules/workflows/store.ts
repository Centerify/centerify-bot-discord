import { createHash } from "node:crypto";
import { db } from "../../adapters/prisma/client.js";
import { WorkflowError } from "./errors.js";
import { z } from "zod";
const json = (value: unknown) => z.json().parse(JSON.parse(JSON.stringify(value ?? null)));

function fingerprint(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
export function eventOperationKey(identity: string) {
  const hex = createHash("sha256").update(identity).digest("hex").slice(0, 32);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20)}`;
}

export class WorkflowStore {
  constructor(readonly database = db) {}
  async emit(
    guildId: string,
    type: string,
    summary: string,
    actorId: string | null = null,
    data: unknown = null,
  ) {
    return this.database.orm.public.DashboardEvent.create({
      guildId,
      type,
      summary: summary.slice(0, 240),
      actorId,
      data: json(data),
    });
  }
  async once<T>(
    guildId: string,
    actorId: string,
    key: string,
    input: { workflow: string; [key: string]: unknown },
    run: () => Promise<T>,
  ): Promise<T> {
    if (!/^[a-f0-9-]{36}$/.test(key))
      throw new WorkflowError(400, "A UUID idempotency key is required");
    const digest = fingerprint(input);
    const operation = `workflow:${input.workflow}`;
    const operationKey = `${guildId}:${actorId}:${key}`;
    try {
      await this.database.orm.public.DashboardOperation.create({
        key: operationKey,
        guildId,
        actorId,
        fingerprint: digest,
      });
    } catch (error) {
      const old = await this.database.orm.public.DashboardOperation.where({
        key: operationKey,
      }).first();
      if (!old) throw error;
      if (old.fingerprint !== digest)
        throw new WorkflowError(409, "This operation key was used for different data");
      if (old.status !== "succeeded")
        throw new WorkflowError(
          409,
          "This operation was already attempted. Check the audit log before taking another action.",
        );
      return old.result as T;
    }
    await this.emit(guildId, "audit.started", `${operation} started`, actorId, {
      operationId: key,
      operation,
    });
    try {
      const result = await run();
      await this.database.orm.public.DashboardOperation.where({ key: operationKey }).update({
        status: "succeeded",
        result: json(result),
      });
      await this.emit(guildId, "audit.succeeded", `${operation} completed`, actorId, {
        operationId: key,
        operation,
      });
      return result;
    } catch (error) {
      // Effects may have reached Discord: never automatically retry an uncertain operation.
      await this.database.orm.public.DashboardOperation.where({ key: operationKey }).update({
        status: "uncertain",
      });
      await this.emit(
        guildId,
        "audit.failed",
        "Workflow operation failed or needs reconciliation",
        actorId,
        { operationId: key, operation },
      );
      throw error;
    }
  }
  workflows(guildId: string) {
    return this.database.orm.public.DashboardWorkflow.where({ guildId })
      .orderBy((w) => w.name.asc())
      .limit(100)
      .all();
  }
  workflow(guildId: string, name: string) {
    return this.database.orm.public.DashboardWorkflow.where({ guildId, name }).first();
  }
}
