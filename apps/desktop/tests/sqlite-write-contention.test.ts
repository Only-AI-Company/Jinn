import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";
import type { Client, Transaction } from "@libsql/client";

import { openJinnDatabase, withSqliteWriteRetry } from "../src/main/storage/database";
import { RunLifecycleRepository } from "../src/main/storage/runLifecycleRepository";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function busyError(message = "SQLITE_BUSY: database is locked"): Error {
  const error = new Error(message);
  (error as { code?: string }).code = "SQLITE_BUSY";
  return error;
}

describe("SQLite write contention (S1 review R-2)", () => {
  it("retries contention errors and surfaces them honestly after the last attempt", async () => {
    let calls = 0;
    const recovered = await withSqliteWriteRetry(async () => {
      calls += 1;
      if (calls < 3) throw busyError();
      return "landed";
    });
    expect(recovered).toBe("landed");
    expect(calls).toBe(3);

    // The message-only shape (libsql wraps raw errors without always keeping the code).
    let messageOnly = 0;
    await withSqliteWriteRetry(async () => {
      messageOnly += 1;
      if (messageOnly < 2) throw new Error("TRANSACTION_ACTIVE: a transaction is already active");
    });
    expect(messageOnly).toBe(2);

    // A non-contention failure is not retried — it surfaces immediately.
    let fatal = 0;
    await expect(withSqliteWriteRetry(async () => {
      fatal += 1;
      throw new Error("constraint failed");
    })).rejects.toThrow("constraint failed");
    expect(fatal).toBe(1);

    // Exhaustion surfaces the last contention error instead of pretending success.
    let attempts = 0;
    await expect(withSqliteWriteRetry(async () => {
      attempts += 1;
      throw busyError();
    })).rejects.toThrow("database is locked");
    expect(attempts).toBe(10);
  });

  it("a step-summary write issued during another write's window lands via the retry", async () => {
    const dir = mkdtempSync(join(tmpdir(), "jinn-sqlite-contention-"));
    tempDirs.push(dir);
    const db = await openJinnDatabase(join(dir, "jinn-v2.sqlite"));
    try {
      const runs = new RunLifecycleRepository(db.client);
      const started = await runs.startRun({
        threadId: "thr-contention",
        partnerId: "boss",
        triggerSource: "user",
        modelId: "m1",
        startContextTokens: 10,
      });

      // First execute loses the lock race (probe-verified: a bare write issued inside another
      // connection's transaction fails — the busy handler does not save it), then the real
      // client lands the same write. updateStep must retry, not drop the summary.
      let first = true;
      const contendedClient = new Proxy(db.client, {
        get(target, prop) {
          if (prop === "execute") {
            return async (stmt: Parameters<Client["execute"]>[0]) => {
              if (first) {
                first = false;
                throw busyError();
              }
              return target.execute(stmt);
            };
          }
          const value = Reflect.get(target, prop);
          return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
        },
      }) as Client;
      const contendedRuns = new RunLifecycleRepository(contendedClient);
      await contendedRuns.updateStep(started.id, "争用期间落地的步骤摘要");
      const after = await runs.getRun(started.id);
      expect(after?.lastStepSummary).toContain("争用期间落地");
    } finally {
      db.close();
    }
  });

  it("finishRun survives a first transaction attempt that loses the contention race", async () => {
    const dir = mkdtempSync(join(tmpdir(), "jinn-sqlite-finishrun-"));
    tempDirs.push(dir);
    const db = await openJinnDatabase(join(dir, "jinn-v2.sqlite"));
    try {
      const runs = new RunLifecycleRepository(db.client);
      const started = await runs.startRun({
        threadId: "thr-finishrun",
        partnerId: "boss",
        triggerSource: "user",
        modelId: "m1",
        startContextTokens: 10,
      });

      // The embedded client serializes transactions; when two land at once the loser's
      // transaction() call rejects with SQLITE_BUSY / TRANSACTION_ACTIVE. One such loss, then
      // the real client underneath proves the whole settlement retries to completion.
      let first = true;
      const contendedClient = new Proxy(db.client, {
        get(target, prop) {
          if (prop === "transaction") {
            return async (mode: "write" | "read"): Promise<Transaction> => {
              if (first) {
                first = false;
                throw busyError("SQLITE_BUSY: database is locked");
              }
              return target.transaction(mode);
            };
          }
          const value = Reflect.get(target, prop);
          return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
        },
      }) as Client;
      const contendedRuns = new RunLifecycleRepository(contendedClient);
      const record = await contendedRuns.finishRun(started.id, {
        threadId: "thr-finishrun",
        partnerId: "boss",
        triggerSource: "user",
        modelId: "m1",
        startContextTokens: 10,
        totalInputTokens: 10,
        totalOutputTokens: 5,
        toolCalls: 0,
        toolErrors: 0,
        errorBreakdownJson: "{}",
        status: "completed",
        durationMs: 5,
      });
      expect(record?.status).toBe("completed");
      // And the row really settled — no "running" telemetry left behind.
      const reread = await runs.getRun(started.id);
      expect(reread?.status).toBe("completed");
      expect(reread?.finishedAt).toBeTruthy();
    } finally {
      db.close();
    }
  });
});
