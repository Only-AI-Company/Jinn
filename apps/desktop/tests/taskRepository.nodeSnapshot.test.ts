import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openJinnDatabase } from "../src/main/storage/database";
import { TaskRepository } from "../src/main/storage/taskRepository";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("node execution snapshot", () => {
  it("binds resume to the current definition, executor and directory and counts reviews per delivery", async () => {
    const dir = mkdtempSync(join(tmpdir(), "jinn-node-delivery-"));
    dirs.push(dir);
    const db = await openJinnDatabase(join(dir, "db.sqlite"));
    try {
      const tasks = new TaskRepository(db.client);
      await tasks.upsert({ id: "parent", title: "Parent" });
      await tasks.upsert({ id: "child", title: "Child", parentTaskId: "parent", executionCwd: "/repo" });
      const subject = (id: string) => ({ kind: "partner", id, displayName: id });
      const roles = { schemaVersion: 1, registeredBy: subject("owner"), proposer: null, planner: null,
        executor: subject("executor"), reviewer: subject("reviewer") };
      await db.client.execute({
        sql: `INSERT INTO task_collaboration (task_id, revision, definition_version, phase, started_event_id,
              hold, roles_json, criteria_json, delivery_event_id, created_at, updated_at)
              VALUES ('child', 5, 1, 'review', 'start', 'none', ?, ?, 'delivery', 'now', 'now')`,
        args: [JSON.stringify(roles), JSON.stringify({ schemaVersion: 1, items: [] })],
      });
      for (const [id, partner] of [["execute", "executor"], ["review1", "reviewer"], ["review2", "reviewer"]]) {
        await db.client.execute({
          sql: `INSERT INTO partner_jobs (id, parent_thread_id, partner_id, runtime, prompt, cwd,
                external_session_id, status, created_at) VALUES (?, 'thread', ?, 'pi-session', '', '/repo', ?, 'completed', 'now')`,
          args: [id!, partner!, `pi:${id}`],
        });
      }
      for (const [id, seq, kind, job] of [
        ["dispatch", 1, "dispatch", "execute"], ["delivery", 2, "delivery", null],
        ["r1", 3, "dispatch", "review1"], ["r2", 4, "dispatch", "review2"],
      ] as const) {
        await db.client.execute({
          sql: `INSERT INTO task_collaboration_events (id, task_id, seq, definition_version, kind, actor_json,
                created_at, operation_id, request_digest, partner_job_id, payload_json)
                VALUES (?, 'child', ?, 1, ?, ?, 'now', ?, 'digest', ?, ?)`,
          args: [id, seq, kind, JSON.stringify(subject("owner")), id, job, JSON.stringify({ schemaVersion: 1, fields: {} })],
        });
      }
      const snapshot = await tasks.getNodeExecutionSnapshot("child");
      expect(snapshot?.resumableSessionRef).toBe("pi:execute");
      expect(snapshot?.latestReviewJob?.jobId).toBe("review2");
      expect(snapshot?.reviewAttemptsForCurrentDelivery).toBe(2);
      await db.client.execute("UPDATE tasks SET execution_cwd = '/other' WHERE id = 'child'");
      expect((await tasks.getNodeExecutionSnapshot("child"))?.resumableSessionRef).toBeNull();
      await db.client.execute("UPDATE tasks SET execution_cwd = '/repo' WHERE id = 'child'");
      await db.client.execute("UPDATE task_collaboration SET definition_version = 2 WHERE task_id = 'child'");
      expect((await tasks.getNodeExecutionSnapshot("child"))?.resumableSessionRef).toBeNull();
      await db.client.execute({
        sql: "UPDATE task_collaboration SET definition_version = 1, roles_json = ? WHERE task_id = 'child'",
        args: [JSON.stringify({ ...roles, executor: subject("new-executor") })],
      });
      expect((await tasks.getNodeExecutionSnapshot("child"))?.resumableSessionRef).toBeNull();
    } finally {
      db.close();
    }
  });

  it("combines stage eligibility and dependency completion, including cancelled dependencies", async () => {
    const dir = mkdtempSync(join(tmpdir(), "jinn-node-snapshot-"));
    dirs.push(dir);
    const db = await openJinnDatabase(join(dir, "db.sqlite"));
    try {
      const tasks = new TaskRepository(db.client);
      await tasks.upsert({ id: "parent", title: "Parent" });
      await tasks.upsert({ id: "dependency", title: "Dependency" });
      await tasks.upsert({ id: "child", title: "Child", parentTaskId: "parent" });
      await db.client.execute("UPDATE tasks SET status = 'cancelled' WHERE id = 'dependency'");
      await db.client.execute("INSERT INTO task_dependencies VALUES ('child', 'dependency', 'now')");
      const snapshot = await tasks.getNodeExecutionSnapshot("child");
      expect(snapshot?.task.id).toBe("child");
      expect(snapshot?.parent?.id).toBe("parent");
      expect(snapshot?.stageUnlocked).toBe(true);
      expect(snapshot?.allDependenciesDone).toBe(false);
      expect(snapshot?.resumableSessionRef).toBeNull();
      expect(snapshot?.reviewAttemptsForCurrentDelivery).toBe(0);
      expect(snapshot?.parentReopenCount).toBe(0);
      await db.client.execute("UPDATE tasks SET status = 'done' WHERE id = 'dependency'");
      expect((await tasks.getNodeExecutionSnapshot("child"))?.allDependenciesDone).toBe(true);
      expect(await tasks.getNodeExecutionSnapshot("missing")).toBeNull();
    } finally {
      db.close();
    }
  });
});
