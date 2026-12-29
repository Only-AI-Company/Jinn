import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { createClient, type Client } from "@libsql/client";
import schemaSql from "./schema.sql?raw";
import { LATEST_VERSION, migrateDatabase } from "./migrations";
import { findSchemaDrift, createMissingTables, schemaDriftMessage } from "./schemaGuard";
import { serializeLocalClient } from "./serializedClient";

export const CANONICAL_TABLE_NAMES = [
  "threads",
  "thread_session_segments",
  "goals",
  "rhythms",
  "inbox_items",
  "extension_cursors",
  "approvals",
  "action_audit",
  "action_proposals",
  "partner_jobs",
  "resource_leases",
  "partner_job_events",
  "run_telemetry",
  "artifacts",
  "tasks",
  "task_dependencies",
  "task_collaboration",
  "task_collaboration_events",
] as const;

export type CanonicalTableName = (typeof CANONICAL_TABLE_NAMES)[number];

/**
 * THE one write-contention retry helper (S1 review R-2, E2/E5): every multi-statement write and
 * every write on a multi-batch path goes through it. Retries while the embedded libsql client
 * reports contention — `TRANSACTION_ACTIVE` (another transaction holds the single
 * :memory:/embedded-replica connection) or `SQLITE_BUSY` (two pool connections writing at once;
 * the binding's `timeout` option is not a busy_timeout, probe-verified 2026-12-19). Ten attempts
 * with a linear backoff absorb ~2.7s of contention; a retry that still fails surfaces honestly.
 */
export async function withSqliteWriteRetry<T>(work: () => Promise<T>): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 10; attempt += 1) {
    try {
      return await work();
    } catch (error) {
      lastError = error;
      const code = (error as { code?: string }).code;
      const message = error instanceof Error ? error.message : String(error);
      if (code !== "TRANSACTION_ACTIVE" && code !== "SQLITE_BUSY" &&
        !message.includes("TRANSACTION_ACTIVE") && !message.includes("SQLITE_BUSY")) throw error;
      await new Promise((resolve) => setTimeout(resolve, 50 * (attempt + 1)));
    }
  }
  throw lastError;
}

export interface JinnDatabase {
  readonly client: Client;
  readonly dbPath: string;
  listTables(): Promise<readonly string[]>;
  close(): void;
}

/**
 * Opens the database through the versioned storage rules:
 * - no tables at all → this is a fresh install: `schema.sql` is the newest shape, stamped at once
 *   (replaying every step on a latest-shape database would only hide ordering mistakes);
 * - tables exist → refuse a database newer than this build, copy it, let every pending step run,
 *   then apply `schema.sql` for any table a step does not create, and check the result against it
 *   so a change that skipped versioning fails loudly.
 */
export async function openJinnDatabase(dbPath: string): Promise<JinnDatabase> {
  if (dbPath !== ":memory:") {
    mkdirSync(dirname(dbPath), { recursive: true });
  }
  const url = dbPath === ":memory:" ? ":memory:" : `file:${dbPath}`;
  const client = serializeLocalClient(createClient({ url, concurrency: 1 }));
  try {
    await client.execute("PRAGMA busy_timeout = 5000");
    await client.execute("PRAGMA foreign_keys = ON");
    if (await hasUserTables(client)) {
      const migration = await migrateDatabase(client, {
        databasePath: dbPath === ":memory:" ? undefined : dbPath,
        ensureTables: (pendingAddedColumns) => createMissingTables(client, schemaSql, pendingAddedColumns),
      });
      // Steps run first: schema.sql creates indexes over columns the newest shape has, and an old
      // table may not have gained them until its step ran. IF NOT EXISTS makes this a no-op for
      // what the steps already built. If it trips on a leftover table it cannot complete, the
      // drift check below turns that into a message naming the missing columns.
      let schemaError: unknown = null;
      try {
        await client.executeMultiple(schemaSql);
      } catch (error) {
        schemaError = error;
      }
      const drift = await findSchemaDrift(client, schemaSql);
      if (drift.length > 0) throw new Error(schemaDriftMessage(drift, migration.backupPath));
      if (schemaError) throw schemaError;
    } else {
      await client.executeMultiple(schemaSql);
      await client.execute(`PRAGMA user_version = ${LATEST_VERSION}`);
    }
  } catch (error) {
    client.close();
    throw error;
  }

  return {
    client,
    dbPath,
    async listTables(): Promise<readonly string[]> {
      const result = await client.execute(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name ASC",
      );
      return result.rows
        .map((row) => row.name)
        .filter((name): name is string => typeof name === "string");
    },
    close(): void {
      client.close();
    },
  };
}

async function hasUserTables(client: Client): Promise<boolean> {
  const result = await client.execute("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'");
  return Number(result.rows[0]?.count ?? 0) > 0;
}
