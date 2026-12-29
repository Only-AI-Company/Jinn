import { createClient } from "@libsql/client";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openJinnDatabase } from "../src/main/storage/database";
import { LATEST_VERSION } from "../src/main/storage/migrations";
import { JinnRepositories } from "../src/main/storage/repositories";
import { TaskRepository } from "../src/main/storage/taskRepository";

/**
 * S1 v26：`tasks.execution_cwd`（宿主直派多目录/多仓库并行任务的目录归属）与
 * `threads.system_kind`（后台系统线程跨重启保持非交互与侧栏隐藏）。仅 2 列，零新表；
 * `task_collaboration.execution_session_ref` 冗余列按 spec §5 明确不加。
 */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const tempDb = (label: string): string => {
  const dir = mkdtempSync(join(tmpdir(), label));
  dirs.push(dir);
  return join(dir, "jinn-v2.sqlite");
};

describe("v26 migration: tasks.execution_cwd + threads.system_kind", () => {
  it("fresh database is stamped at latest and both columns exist", async () => {
    const path = tempDb("jinn-s1-v26-fresh-");
    const db = await openJinnDatabase(path);
    try {
      expect(LATEST_VERSION).toBeGreaterThanOrEqual(26);
      expect(Number((await db.client.execute("PRAGMA user_version")).rows[0]?.user_version)).toBe(LATEST_VERSION);
      const taskCols = new Set((await db.client.execute("PRAGMA table_info(tasks)")).rows.map((row) => String(row.name)));
      const threadCols = new Set((await db.client.execute("PRAGMA table_info(threads)")).rows.map((row) => String(row.name)));
      expect(taskCols.has("execution_cwd")).toBe(true);
      expect(threadCols.has("system_kind")).toBe(true);
    } finally {
      db.close();
    }
  });

  it("a v25 database upgrades in place, keeps its rows, and passes the schema drift check", async () => {
    const path = tempDb("jinn-s1-v26-upgrade-");
    // Build at the newest shape, then wind exactly the v26 delta back and stamp 25: what a real
    // v25 database looks like.
    const seed = await openJinnDatabase(path);
    const repos = new JinnRepositories(seed.client);
    const oldThread = await repos.upsertThread({
      id: "thr-v25",
      title: "旧版本对话",
      partnerId: "boss",
      goalId: null,
      workspacePath: null,
      workspacePaths: [],
      piSessionPath: "thr-v25.jsonl",
      state: "idle",
      pinned: false,
      updatedAt: "2026-12-26T00:00:00.000Z",
    });
    const tasks = new TaskRepository(seed.client);
    const oldTask = await tasks.upsert({ id: "t-v25", title: "旧版本任务", threadId: "thr-v25" });
    // Wind exactly the v26 delta back and stamp 25: what a real v25 database looks like.
    await seed.client.executeMultiple(`
      ALTER TABLE tasks DROP COLUMN execution_cwd;
      ALTER TABLE threads DROP COLUMN system_kind;
      PRAGMA user_version = 25;
    `);
    seed.close();
    expect(oldThread.state).toBe("idle");
    expect(oldTask.title).toBe("旧版本任务");

    const db = await openJinnDatabase(path);
    try {
      expect(Number((await db.client.execute("PRAGMA user_version")).rows[0]?.user_version)).toBe(LATEST_VERSION);
      const after = new JinnRepositories(db.client);
      const thread = await after.getThread("thr-v25");
      expect(thread?.title).toBe("旧版本对话");
      // 旧行读为 NULL：未写入系统语义前不是任何一种系统线程。
      expect(thread?.systemKind ?? null).toBeNull();
      const task = await new TaskRepository(db.client).get("t-v25");
      expect(task?.executionCwd ?? null).toBeNull();

      // 新列可写可读（Row Mapper 双向）。
      await db.client.execute({
        sql: "UPDATE tasks SET execution_cwd = ? WHERE id = ?",
        args: ["/tmp/repo-a", "t-v25"],
      });
      await db.client.execute({
        sql: "UPDATE threads SET system_kind = ? WHERE id = ?",
        args: ["workflow_arbitration", "thr-v25"],
      });
      const updated = await new TaskRepository(db.client).get("t-v25");
      const updatedThread = await after.getThread("thr-v25");
      expect(updated?.executionCwd).toBe("/tmp/repo-a");
      expect(updatedThread?.systemKind).toBe("workflow_arbitration");
    } finally {
      db.close();
    }
  });

  it("upsert persists executionCwd and systemKind from the records (mapper round trip)", async () => {
    const path = tempDb("jinn-s1-v26-roundtrip-");
    const db = await openJinnDatabase(path);
    try {
      const repos = new JinnRepositories(db.client);
      const savedThread = await repos.upsertThread({
        id: "thr-sys",
        title: "系统裁决线程",
        partnerId: "boss",
        goalId: null,
        workspacePath: null,
        workspacePaths: [],
        piSessionPath: "thr-sys.jsonl",
        state: "idle",
        pinned: false,
        updatedAt: "2026-12-26T00:00:00.000Z",
        systemKind: "workflow_arbitration",
      });
      expect(savedThread.systemKind).toBe("workflow_arbitration");

      const tasks = new TaskRepository(db.client);
      const savedTask = await tasks.upsert({
        id: "t-cwd",
        title: "多目录任务",
        executionCwd: "/repos/web",
      });
      expect(savedTask.executionCwd).toBe("/repos/web");
      // 再次 upsert 不带该字段 → 保持既有值（合并语义），不抹成 NULL。
      const resaved = await tasks.upsert({ id: "t-cwd", title: "多目录任务" });
      expect(resaved.executionCwd).toBe("/repos/web");
    } finally {
      db.close();
    }
  });
});
