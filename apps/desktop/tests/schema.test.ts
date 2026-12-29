import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { describe, expect, it } from "vitest";
import { CANONICAL_TABLE_NAMES, openJinnDatabase } from "../src/main/storage/database";
import { resolveJinnPaths } from "../src/main/storage/paths";
import { TaskRepository } from "../src/main/storage/taskRepository";

describe("Jinn v2 canonical storage foundation", () => {
  it("creates all canonical generic transactional tables while allowing reviewed schema extensions", async () => {
    const db = await openJinnDatabase(":memory:");
    try {
      const tables = await db.listTables();
      expect(tables).toEqual(expect.arrayContaining([...CANONICAL_TABLE_NAMES].sort()));
    } finally {
      db.close();
    }
  });

  it("migrates an existing v8 telemetry table before creating the task_id index", async () => {
    const dir = mkdtempSync(join(tmpdir(), "jinn-task-id-migration-"));
    const dbPath = join(dir, "legacy.sqlite");
    const legacy = createClient({ url: `file:${dbPath}` });
    // The shape step 7 leaves behind: everything v8 had, without v9's task_id.
    await legacy.execute(`CREATE TABLE run_telemetry (
      id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      partner_id TEXT NOT NULL,
      trigger_source TEXT NOT NULL CHECK (trigger_source IN ('user', 'rhythm', 'worker_callback', 'inbox', 'partner_job')),
      rhythm_id TEXT,
      goal_id TEXT,
      model_id TEXT NOT NULL,
      start_context_tokens INTEGER NOT NULL DEFAULT 0,
      total_input_tokens INTEGER NOT NULL DEFAULT 0,
      total_output_tokens INTEGER NOT NULL DEFAULT 0,
      tool_calls INTEGER NOT NULL DEFAULT 0,
      tool_errors INTEGER NOT NULL DEFAULT 0,
      blocked_tool_calls INTEGER NOT NULL DEFAULT 0,
      rejected_tool_calls INTEGER NOT NULL DEFAULT 0,
      error_breakdown_json TEXT NOT NULL DEFAULT '{}',
      browser_json TEXT NOT NULL DEFAULT '{}',
      status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'failed', 'cancelled', 'interrupted')),
      duration_ms INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      turn_id TEXT,
      started_at TEXT,
      finished_at TEXT,
      last_step_summary TEXT,
      cost_usd REAL NOT NULL DEFAULT 0
    )`);
    // A real v8 database already has the tasks table step 8 created; step 9 adds its work contract.
    await legacy.execute(`CREATE TABLE tasks (
      id TEXT PRIMARY KEY,
      goal_id TEXT,
      parent_task_id TEXT,
      title TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'waiting', 'blocked', 'done', 'cancelled')),
      priority INTEGER NOT NULL DEFAULT 2,
      blocked_reason TEXT,
      next_action TEXT,
      thread_id TEXT,
      partner_job_id TEXT,
      due_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      completed_at TEXT
    )`);
    await legacy.execute("PRAGMA user_version = 8");
    legacy.close();

    try {
      const db = await openJinnDatabase(dbPath);
      try {
        const columns = await db.client.execute("PRAGMA table_info(run_telemetry)");
        expect(columns.rows.some((row) => row.name === "task_id")).toBe(true);
        const indexes = await db.client.execute("PRAGMA index_list(run_telemetry)");
        expect(indexes.rows.some((row) => row.name === "idx_run_telemetry_task_created")).toBe(true);
      } finally {
        db.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enforces idempotency uniqueness on action_audit and inbox_items.external_id", async () => {
    const db = await openJinnDatabase(":memory:");
    try {
      const now = new Date().toISOString();
      await db.client.execute({
        sql: `INSERT INTO action_audit (id, idempotency_key, thread_id, tool_name, target_summary, status, created_at)
              VALUES (?, ?, ?, ?, ?, ?, ?)`,
        args: ["a1", "idem-001", "t1", "ext_send", "target-a", "committed", now],
      });

      await expect(
        db.client.execute({
          sql: `INSERT INTO action_audit (id, idempotency_key, thread_id, tool_name, target_summary, status, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?)`,
          args: ["a2", "idem-001", "t1", "ext_send", "target-a", "committed", now],
        }),
      ).rejects.toThrow();

      await db.client.execute({
        sql: `INSERT INTO inbox_items (id, source_extension_id, external_id, title, parts_json, created_at, updated_at)
              VALUES (?, ?, ?, ?, ?, ?, ?)`,
        args: ["i1", "ext-demo", "ext-msg-42", "Demo", "[]", now, now],
      });

      await expect(
        db.client.execute({
          sql: `INSERT INTO inbox_items (id, source_extension_id, external_id, title, parts_json, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?)`,
          args: ["i2", "ext-demo", "ext-msg-42", "Demo dup", "[]", now, now],
        }),
      ).rejects.toThrow();
    } finally {
      db.close();
    }
  });

  it("maps stage and input-ref rows whole or not at all, keeps historical rows plain, and never lets an ordinary upsert reset them", async () => {
    const db = await openJinnDatabase(":memory:");
    try {
      const repo = new TaskRepository(db.client);
      await repo.upsert({ id: "t-mapping", title: "映射样例" });
      // A historical (pre-v20) row: the migrated defaults read as "no stage, no refs, version 1".
      expect(await repo.get("t-mapping")).toMatchObject({ stepId: null, flowVersion: 1, stages: null, inputRefs: null });

      const stagesJson = JSON.stringify({
        schemaVersion: 1,
        items: [
          { id: "stg-a", label: "调研", round: 2, unlockStatus: "unlocked", unlockKey: "stage_unlock:t-flow:stg-a:v2:r2", unlockedAt: "2026-12-23T00:00:00.000Z" },
          { id: "stg-b", label: "交付", round: 1, unlockStatus: "locked", unlockKey: null, unlockedAt: null },
        ],
      });
      const refsJson = JSON.stringify([
        { ref: "file:report.md", label: "周报", addedBy: "user", originThreadId: "thr-1", addedAt: "2026-12-23T00:00:00.000Z" },
        { ref: "url:https://example.com/a", addedBy: "agent", originThreadId: null, addedAt: "2026-12-23T00:00:00.000Z" },
      ]);
      await db.client.execute({
        sql: "UPDATE tasks SET parent_task_id = 't-flow', step_id = 'stg-a', flow_version = 3, stages_json = ?, input_refs_json = ? WHERE id = 't-mapping'",
        args: [stagesJson, refsJson],
      });
      expect(await repo.get("t-mapping")).toMatchObject({
        parentTaskId: "t-flow",
        stepId: "stg-a",
        flowVersion: 3,
        stages: {
          schemaVersion: 1,
          items: [
            { id: "stg-a", label: "调研", round: 2, unlockStatus: "unlocked", unlockKey: "stage_unlock:t-flow:stg-a:v2:r2" },
            { id: "stg-b", label: "交付", round: 1, unlockStatus: "locked", unlockKey: null, unlockedAt: null },
          ],
        },
        inputRefs: [
          { ref: "file:report.md", label: "周报", addedBy: "user", originThreadId: "thr-1", addedAt: "2026-12-23T00:00:00.000Z" },
          { ref: "url:https://example.com/a", addedBy: "agent", originThreadId: null, addedAt: "2026-12-23T00:00:00.000Z" },
        ],
      });

      // The parent-coordination contract (V2.1 W01c) owns these writes; an ordinary upsert must
      // pass them through untouched instead of resetting the stage identity.
      const preserved = await repo.upsert({ id: "t-mapping", title: "改名后的任务" });
      expect(preserved).toMatchObject({ stepId: "stg-a", flowVersion: 3, stages: { schemaVersion: 1 } });
      expect(preserved.inputRefs).toHaveLength(2);
      expect(preserved.inputRefs?.[0]).toMatchObject({ ref: "file:report.md", label: "周报", addedBy: "user" });
      expect((await repo.get("t-mapping"))?.title).toBe("改名后的任务");

      // A damaged snapshot reads as "no flow", never half a flow: orchestration runs on whole
      // truth or nothing.
      const damagedStages = [
        "{not json",
        JSON.stringify({ schemaVersion: 2, items: [] }),
        JSON.stringify({ schemaVersion: 1, items: [{ id: "stg-a", label: "缺字段", round: 1 }] }),
        JSON.stringify({ schemaVersion: 1, items: [{ id: "stg-a", label: "坏状态", round: 1, unlockStatus: "running", unlockKey: null, unlockedAt: null }] }),
        JSON.stringify({ schemaVersion: 1, items: [
          { id: "stg-a", label: "第一", round: 1, unlockStatus: "locked", unlockKey: null, unlockedAt: null },
          { id: "stg-a", label: "重复主键", round: 1, unlockStatus: "locked", unlockKey: null, unlockedAt: null },
        ] }),
      ];
      for (const damaged of damagedStages) {
        await db.client.execute({ sql: "UPDATE tasks SET stages_json = ? WHERE id = 't-mapping'", args: [damaged] });
        expect((await repo.get("t-mapping"))?.stages).toBeNull();
      }
      const damagedRefs = [
        "{broken",
        JSON.stringify({ items: [] }),
        JSON.stringify([{ ref: "file:x.md", addedBy: "robot", originThreadId: null, addedAt: "2026-12-23T00:00:00.000Z" }]),
      ];
      for (const damaged of damagedRefs) {
        await db.client.execute({ sql: "UPDATE tasks SET input_refs_json = ? WHERE id = 't-mapping'", args: [damaged] });
        expect((await repo.get("t-mapping"))?.inputRefs).toBeNull();
      }

      // The storage-layer guard schemaGuard cannot compare (W00 §2.8): the version never leaves
      // the ≥1 domain, and the database itself refuses a zero version.
      await expect(
        db.client.execute({ sql: "UPDATE tasks SET flow_version = 0 WHERE id = 't-mapping'" }),
      ).rejects.toThrow();
    } finally {
      db.close();
    }
  });

  it("keeps configs, sessions, blobs, and v2 sqlite cleanly isolated from v1", () => {
    const paths = resolveJinnPaths({ homeDir: "/tmp/jinn-home", userDataDir: "/tmp/jinn-data" });
    expect(paths.configFile).toBe("/tmp/jinn-home/config.json");
    expect(paths.partnersFile).toBe("/tmp/jinn-home/partners.json");
    expect(paths.piMcpFile).toBe("/tmp/jinn-home/pi/mcp.json");
    expect(paths.browserIdentitiesFile).toBe("/tmp/jinn-data/jinn/browser-identities.json");
    expect(paths.piSettingsFile).toBe("/tmp/jinn-home/pi/settings.json");
    expect(paths.mainMemoryFile).toBe("/tmp/jinn-home/MEMORY.md");
    expect(paths.databaseFile).toBe("/tmp/jinn-data/jinn-v2.sqlite");
    expect(paths.secretsFile).toBe("/tmp/jinn-data/jinn/vault/secrets.enc");
  });
});
