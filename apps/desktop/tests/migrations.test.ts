import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { afterEach, describe, expect, it } from "vitest";
import { CANONICAL_TABLE_NAMES, openJinnDatabase } from "../src/main/storage/database";
import { BASELINE_VERSION, LATEST_VERSION, MIGRATIONS, migrateDatabase, newerDatabaseMessage } from "../src/main/storage/migrations";
import { TaskRepository } from "../src/main/storage/taskRepository";

/**
 * The database's shape moves forward in order, each step once and remembered by the version it
 * brought — not by looking at the columns and guessing what was already done.
 */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const tempDb = (label: string): { dir: string; path: string } => {
  const dir = mkdtempSync(join(tmpdir(), label));
  dirs.push(dir);
  return { dir, path: join(dir, "jinn-v2.sqlite") };
};
const versionOf = async (path: string): Promise<number> => {
  const client = createClient({ url: `file:${path}` });
  try {
    return Number((await client.execute("PRAGMA user_version")).rows[0]?.user_version);
  } finally {
    client.close();
  }
};
/** Winds a live database's tasks table back to the exact shape v19 leaves, then stamps 19. */
const downgradeTasksToV19 = async (path: string): Promise<void> => {
  const client = createClient({ url: `file:${path}` });
  try {
    await client.executeMultiple(`
      DROP INDEX IF EXISTS idx_tasks_parent_step;
      ALTER TABLE tasks DROP COLUMN step_id;
      ALTER TABLE tasks DROP COLUMN flow_version;
      ALTER TABLE tasks DROP COLUMN stages_json;
      ALTER TABLE tasks DROP COLUMN input_refs_json;
    `);
    await client.execute("PRAGMA user_version = 19");
  } finally {
    client.close();
  }
};

describe("database migrations", () => {
  it("a fresh database is at the newest version at once, and opening it again changes nothing", async () => {
    const { path } = tempDb("jinn-migrate-fresh-");
    const db = await openJinnDatabase(path);
    expect(await versionOf(path)).toBe(LATEST_VERSION);
    // The table no longer decides which runtimes exist.
    await db.client.execute({ sql: "INSERT INTO partner_jobs (id, parent_thread_id, partner_id, runtime, prompt, cwd, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)", args: ["j1", "t1", "p1", "some-agent-nobody-listed", "do it", "/work", "now"] });
    db.close();
    const again = createClient({ url: `file:${path}` });
    try {
      expect(await migrateDatabase(again)).toMatchObject({ from: LATEST_VERSION, to: LATEST_VERSION, backupPath: null });
    } finally {
      again.close();
    }
  });

  it("a database from before versions were kept is brought to the baseline and then forward, keeping its rows and indexes", async () => {
    const { path } = tempDb("jinn-migrate-old-");
    // What an early v2 install looks like: the first core shapes, no version, a row under an old runtime.
    const old = createClient({ url: `file:${path}` });
    await old.executeMultiple(`
      CREATE TABLE threads (
        id TEXT PRIMARY KEY, title TEXT NOT NULL, partner_id TEXT NOT NULL, goal_id TEXT,
        workspace_path TEXT, pi_session_path TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'idle',
        pinned INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL
      );
      CREATE TABLE rhythms (
        id TEXT PRIMARY KEY, goal_id TEXT, partner_id TEXT NOT NULL, title TEXT NOT NULL,
        cron_expr TEXT NOT NULL, prompt TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1,
        last_run_at TEXT, next_run_at TEXT, consecutive_failures INTEGER NOT NULL DEFAULT 0,
        dedupe_key TEXT NOT NULL
      );
      -- The rhythm-lane cleanup, applied by hand (no migration exists for it).
      ALTER TABLE threads ADD COLUMN rhythm_id TEXT;
      CREATE INDEX IF NOT EXISTS idx_threads_rhythm_id ON threads(rhythm_id) WHERE rhythm_id IS NOT NULL;
      CREATE TABLE approvals (
        id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, partner_id TEXT NOT NULL, tool_name TEXT NOT NULL,
        action_summary TEXT NOT NULL, payload_json TEXT NOT NULL, idempotency_key TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending', created_at TEXT NOT NULL, resolved_at TEXT
      );
      CREATE TABLE action_audit (
        id TEXT PRIMARY KEY, idempotency_key TEXT NOT NULL UNIQUE, approval_id TEXT,
        thread_id TEXT NOT NULL, tool_name TEXT NOT NULL, target_summary TEXT NOT NULL,
        status TEXT NOT NULL, external_receipt_json TEXT, created_at TEXT NOT NULL
      );
      CREATE TABLE run_telemetry (
        id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, partner_id TEXT NOT NULL,
        trigger_source TEXT NOT NULL, model_id TEXT NOT NULL,
        start_context_tokens INTEGER NOT NULL DEFAULT 0, total_input_tokens INTEGER NOT NULL DEFAULT 0,
        total_output_tokens INTEGER NOT NULL DEFAULT 0, tool_calls INTEGER NOT NULL DEFAULT 0,
        tool_errors INTEGER NOT NULL DEFAULT 0, error_breakdown_json TEXT NOT NULL DEFAULT '{}',
        status TEXT NOT NULL, duration_ms INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL
      );
      CREATE TABLE partner_jobs (
        id TEXT PRIMARY KEY, parent_thread_id TEXT NOT NULL, partner_id TEXT NOT NULL,
        runtime TEXT NOT NULL CHECK (runtime IN ('pi-session', 'claude-cli', 'zcode-cli')),
        prompt TEXT NOT NULL, cwd TEXT NOT NULL, external_session_id TEXT,
        status TEXT NOT NULL DEFAULT 'queued', result_summary TEXT, artifacts_json TEXT NOT NULL DEFAULT '[]',
        token_usage_json TEXT, created_at TEXT NOT NULL, finished_at TEXT
      );
      CREATE INDEX idx_partner_jobs_status_cwd ON partner_jobs(status, cwd);
      INSERT INTO partner_jobs (id, parent_thread_id, partner_id, runtime, prompt, cwd, created_at) VALUES ('j0', 't0', 'p0', 'claude-cli', 'kept', '/work', 'then');
    `);
    old.close();
    expect(await versionOf(path)).toBe(0);

    const db = await openJinnDatabase(path);
    expect(await versionOf(path)).toBe(LATEST_VERSION);
    expect(LATEST_VERSION).toBeGreaterThan(BASELINE_VERSION);
    expect((await db.client.execute("SELECT id, runtime, prompt FROM partner_jobs")).rows).toEqual([{ id: "j0", runtime: "claude-cli", prompt: "kept" }]);
    const indexes = (await db.client.execute("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'partner_jobs' AND name LIKE 'idx_%'")).rows.map((row) => row.name).sort();
    expect(indexes).toEqual(["idx_partner_jobs_parent", "idx_partner_jobs_status_cwd"]);
    await db.client.execute({ sql: "INSERT INTO partner_jobs (id, parent_thread_id, partner_id, runtime, prompt, cwd, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)", args: ["j1", "t1", "p1", "codex-acp", "new", "/work", "now"] });
    expect([...(await db.listTables())].sort()).toEqual([...CANONICAL_TABLE_NAMES].sort());
    db.close();
  });

  it("repairs a v6 database the field actually has (stamped before a baseline column existed), keeps its rows, and leaves one pre-migration copy", async () => {
    const { dir, path } = tempDb("jinn-migrate-v6-drift-");
    const legacy = createClient({ url: `file:${path}` });
    await legacy.executeMultiple(readFileSync(join(import.meta.dirname, "fixtures/legacy-v6-schema.sql"), "utf8"));
    await legacy.executeMultiple(`
      INSERT INTO threads (id, title, partner_id, pi_session_path, updated_at) VALUES ('t-keep', 'kept thread', 'boss', '/sessions/keep.jsonl', 'then');
      INSERT INTO run_telemetry (id, thread_id, partner_id, trigger_source, model_id, status, created_at) VALUES ('r-keep', 't-keep', 'boss', 'user', 'm', 'completed', 'then');
    `);
    legacy.close();
    expect(await versionOf(path)).toBe(6);

    const db = await openJinnDatabase(path);
    expect(await versionOf(path)).toBe(LATEST_VERSION);
    const columns = (await db.client.execute("PRAGMA table_info(run_telemetry)")).rows.map((row) => row.name);
    expect(columns).toEqual(expect.arrayContaining(["browser_json", "cost_usd", "started_at", "task_id"]));
    expect((await db.client.execute("PRAGMA table_info(goals)")).rows.map(row=>row.name)).toContain("definition_sources_json");
    expect((await db.client.execute("SELECT id, status FROM run_telemetry")).rows).toEqual([{ id: "r-keep", status: "completed" }]);
    expect((await db.client.execute("SELECT id, title FROM threads")).rows).toEqual([{ id: "t-keep", title: "kept thread" }]);
    // Compare actual indexes on upgraded and fresh stores, independent of SQL formatting.
    const indexes = "SELECT tbl_name, name FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL ORDER BY name";
    const fresh = await openJinnDatabase(":memory:");
    try {
      expect((await db.client.execute(indexes)).rows).toEqual((await fresh.client.execute(indexes)).rows);
    } finally {
      fresh.close();
    }
    // The widened lifecycle CHECK now accepts a live run.
    await db.client.execute("UPDATE run_telemetry SET status = 'running' WHERE id = 'r-keep'");
    db.close();

    const copies = readdirSync(dir).filter((name) => name.includes(".before-migration-v6-to-v"));
    expect(copies).toHaveLength(1);
    const copy = createClient({ url: `file:${join(dir, copies[0]!)}` });
    try {
      expect(Number((await copy.execute("PRAGMA user_version")).rows[0]?.user_version)).toBe(6);
      expect((await copy.execute("SELECT id FROM threads")).rows).toEqual([{ id: "t-keep" }]);
    } finally {
      copy.close();
    }
  });

  it("refuses a database written by a newer Jinn instead of guessing at its shape", async () => {
    const { path } = tempDb("jinn-migrate-newer-");
    const newer = createClient({ url: `file:${path}` });
    await newer.execute("CREATE TABLE threads (id TEXT PRIMARY KEY)");
    await newer.execute(`PRAGMA user_version = ${LATEST_VERSION + 1}`);
    newer.close();

    await expect(openJinnDatabase(path)).rejects.toThrow(newerDatabaseMessage(LATEST_VERSION + 1));
    expect(await versionOf(path)).toBe(LATEST_VERSION + 1);
  });

  it("stops at open when a structure change skipped versioning, rather than failing later in a page", async () => {
    const { path } = tempDb("jinn-migrate-drift-");
    const drifted = createClient({ url: `file:${path}` });
    await drifted.execute("CREATE TABLE threads (id TEXT PRIMARY KEY)");
    await drifted.execute(`PRAGMA user_version = ${LATEST_VERSION}`);
    drifted.close();

    await expect(openJinnDatabase(path)).rejects.toThrow(/数据库结构与当前应用不一致.*表「threads」缺少列/u);
    expect(await versionOf(path)).toBe(LATEST_VERSION);
  });

  it("a step that cannot finish leaves the database as it was, to be tried again", async () => {
    const { path } = tempDb("jinn-migrate-stuck-");
    const db = await openJinnDatabase(path);
    db.close();
    // Wound back behind step 2 whose table to move no longer matches: the step must not half-happen.
    const stuck = createClient({ url: `file:${path}` });
    await stuck.execute(`PRAGMA user_version = ${BASELINE_VERSION}`);
    await stuck.execute("ALTER TABLE partner_jobs RENAME TO partner_jobs_moved");
    await expect(migrateDatabase(stuck)).rejects.toThrow(/第 2 步.*原样退回/);
    expect(await versionOf(path)).toBe(BASELINE_VERSION);
    expect((await stuck.execute("SELECT name FROM sqlite_master WHERE name = 'partner_jobs_v3'")).rows).toEqual([]);
    stuck.close();
  });

  it("a v19 database gains the dynamic-stage columns, keeps its task rows, and ends at the fresh shape", async () => {
    const { path } = tempDb("jinn-migrate-v20-");
    // Build the newest shape first, then wind the tasks table back to exactly what v19 leaves and
    // stamp 19: what a previous build's install carries when this build first opens it.
    const seed = await openJinnDatabase(path);
    await seed.client.execute("INSERT INTO tasks (id, title, status, created_at, updated_at) VALUES ('t-keep', '季度复盘', 'pending', 'then', 'then')");
    seed.close();
    await downgradeTasksToV19(path);

    const db = await openJinnDatabase(path);
    expect(await versionOf(path)).toBe(LATEST_VERSION);
    const columns = (await db.client.execute("PRAGMA table_info(tasks)")).rows.map((row) => row.name);
    expect(columns).toEqual(expect.arrayContaining(["step_id", "flow_version", "stages_json", "input_refs_json"]));
    // The historical row reads with the documented defaults: no stage, no refs, version 1 —
    // and the row→domain mapping hands those defaults to callers unchanged.
    const row = (await db.client.execute("SELECT step_id, flow_version, stages_json, input_refs_json, title FROM tasks WHERE id = 't-keep'")).rows[0];
    expect(row).toEqual({ step_id: null, flow_version: 1, stages_json: null, input_refs_json: null, title: "季度复盘" });
    expect(await new TaskRepository(db.client).get("t-keep")).toMatchObject({ stepId: null, flowVersion: 1, stages: null, inputRefs: null });
    // The parent-step index is there, and the flow_version CHECK survived the ALTER on both shapes —
    // schemaGuard never compares CHECK constraints, so this is asserted directly (W00 §2.8).
    const indexes = (await db.client.execute("PRAGMA index_list(tasks)")).rows.map((entry) => entry.name);
    expect(indexes).toContain("idx_tasks_parent_step");
    const tableSql = (await db.client.execute("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'tasks'")).rows[0]?.sql;
    expect(String(tableSql)).toContain("CHECK (flow_version >= 1)");
    const fresh = await openJinnDatabase(":memory:");
    try {
      expect(String((await fresh.client.execute("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'tasks'")).rows[0]?.sql)).toContain("CHECK (flow_version >= 1)");
      const indexRows = "SELECT tbl_name, name FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL ORDER BY name";
      expect((await db.client.execute(indexRows)).rows).toEqual((await fresh.client.execute(indexRows)).rows);
    } finally {
      fresh.close();
    }
    // v20 adds columns and one index only: the upgraded store holds exactly the canonical tables.
    expect([...(await db.listTables())].sort()).toEqual([...CANONICAL_TABLE_NAMES].sort());
    db.close();
  });

  it("re-opening an already-current database runs no step, keeps its rows, and writes no new pre-migration copy", async () => {
    const { dir, path } = tempDb("jinn-migrate-v20-idem-");
    // Start from a real v19 install, so the FIRST open performs the 19→20 upgrade and takes one
    // pre-migration copy; every later open must run no step and take none.
    const seed = await openJinnDatabase(path);
    await seed.client.execute("INSERT INTO tasks (id, title, created_at, updated_at) VALUES ('t-1', '保持原样', 'then', 'then')");
    seed.close();
    await downgradeTasksToV19(path);

    const first = await openJinnDatabase(path);
    expect(await versionOf(path)).toBe(LATEST_VERSION);
    first.close();
    const copiesAfterUpgrade = readdirSync(dir).filter((name) => name.includes(".before-migration-"));
    expect(copiesAfterUpgrade).toHaveLength(1);

    const second = await openJinnDatabase(path);
    expect(await migrateDatabase(second.client)).toEqual({ from: LATEST_VERSION, to: LATEST_VERSION, backupPath: null });
    second.close();
    const third = await openJinnDatabase(path);
    expect(await new TaskRepository(third.client).get("t-1")).toMatchObject({ title: "保持原样", flowVersion: 1 });
    third.close();

    expect(await versionOf(path)).toBe(LATEST_VERSION);
    expect(readdirSync(dir).filter((name) => name.includes(".before-migration-"))).toEqual(copiesAfterUpgrade);
  });

  it("a v20 step that cannot finish leaves the database as it was, and the next open succeeds whole", async () => {
    const { path } = tempDb("jinn-migrate-v20-stuck-");
    const db = await openJinnDatabase(path);
    db.close();
    // Wind back to v19 and give the step a tasks table its CREATE INDEX cannot build on: the four
    // ALTERs land first, the index fails last, and the whole transaction must unwind — columns
    // included — leaving the version stamp at 19.
    const stuck = createClient({ url: `file:${path}` });
    await stuck.executeMultiple(`
      DROP TABLE tasks;
      CREATE TABLE tasks (id TEXT PRIMARY KEY, title TEXT NOT NULL, created_at TEXT NOT NULL);
    `);
    await stuck.execute("PRAGMA user_version = 19");
    await expect(migrateDatabase(stuck)).rejects.toThrow(/第 20 步.*原样退回/);
    expect(await versionOf(path)).toBe(19);
    expect((await stuck.execute("PRAGMA table_info(tasks)")).rows.map((row) => row.name)).toEqual(["id", "title", "created_at"]);
    stuck.close();
    // Fail-closed: reopening the still-broken database refuses again instead of working around it.
    await expect(openJinnDatabase(path)).rejects.toThrow(/第 20 步.*原样退回/);
    expect(await versionOf(path)).toBe(19);

    // An operator removes the broken table; the next open re-creates it in this database's own
    // version's shape (the four columns still count as pending) and the step then runs whole.
    const repair = createClient({ url: `file:${path}` });
    await repair.execute("DROP TABLE tasks");
    repair.close();
    const healed = await openJinnDatabase(path);
    expect(await versionOf(path)).toBe(LATEST_VERSION);
    const healedColumns = (await healed.client.execute("PRAGMA table_info(tasks)")).rows.map((row) => row.name);
    expect(healedColumns).toEqual(expect.arrayContaining(["step_id", "flow_version", "stages_json", "input_refs_json"]));
    expect((await healed.client.execute("PRAGMA index_list(tasks)")).rows.map((entry) => entry.name)).toContain("idx_tasks_parent_step");
    healed.close();
  });

  it("the steps are numbered on from the baseline with none skipped", () => {
    let expected = BASELINE_VERSION;
    for (const migration of MIGRATIONS) {
      expected += 1;
      expect(migration.version, migration.name).toBe(expected);
      expect(migration.statements.length).toBeGreaterThan(0);
    }
    expect(LATEST_VERSION).toBe(expected);
  });
});
