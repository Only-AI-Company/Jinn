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

describe("atomic workflow reopen", () => {
  it("pauses, rejects live work without partial writes, then resets the entire dependency chain", async () => {
    const dir = mkdtempSync(join(tmpdir(), "jinn-reopen-reset-"));
    dirs.push(dir);
    const db = await openJinnDatabase(join(dir, "db.sqlite"));
    try {
      const tasks = new TaskRepository(db.client);
      await tasks.upsert({ id: "parent", title: "Parent" });
      await tasks.upsert({ id: "a", title: "A", parentTaskId: "parent" });
      await tasks.upsert({ id: "b", title: "B", startMode: "on_dependencies" });
      await tasks.upsert({ id: "c", title: "C", startMode: "on_dependencies" });
      await tasks.setDependencies("b", ["a"]);
      await tasks.setDependencies("c", ["b"]);
      const actor = { kind: "system" as const, id: "host", displayName: "Host" };
      const roles = { schemaVersion: 1, registeredBy: actor, executor: actor, reviewer: null, proposer: null, planner: null };
      for (const id of ["a", "b", "c"]) {
        await db.client.execute({
          sql: `INSERT INTO task_collaboration (task_id, revision, definition_version, phase, started_event_id,
                hold, roles_json, criteria_json, delivery_event_id, verdict_event_id, created_at, updated_at)
                VALUES (?, 1, 1, 'settle', 'start', 'none', ?, ?, 'old-delivery', 'old-verdict', 'now', 'now')`,
          args: [id, JSON.stringify(roles), JSON.stringify({ schemaVersion: 1, items: [] })],
        });
      }
      await db.client.execute("UPDATE tasks SET status = 'done', completion_note = 'old' WHERE id IN ('a', 'b')");
      await db.client.execute("UPDATE tasks SET status = 'blocked' WHERE id = 'c'");
      const version = (await tasks.get("parent"))!.flowVersion;
      const input = {
        parentTaskId: "parent", expectedFlowVersion: version, targetTaskIds: ["a"], affectedTaskIds: ["b", "c"],
        operationId: "wf:reopen:parent:one", requestDigest: "digest", actor,
      };
      const paused = await tasks.pauseTasksForReopenAtomic(input);
      expect(await tasks.pauseTasksForReopenAtomic(input)).toEqual(paused);
      expect((await tasks.getCollaboration("b"))?.hold).toBe("paused");
      expect((await tasks.getCollaboration("c"))?.hold).toBe("paused");
      await db.client.execute("UPDATE task_collaboration SET active_job_id = 'live' WHERE task_id = 'c'");
      const reopen = { ...input, expectedFlowVersion: paused.flowVersion, feedback: "Fix A", evidenceRefs: ["task:c"] };
      await expect(tasks.reopenUpstreamAtomic(reopen)).rejects.toThrow();
      expect((await tasks.get("parent"))?.flowVersion).toBe(paused.flowVersion);
      expect((await tasks.getCollaboration("b"))?.hold).toBe("paused");
      expect((await tasks.get("b"))?.status).toBe("done");
      await db.client.execute("UPDATE task_collaboration SET active_job_id = NULL WHERE task_id = 'c'");
      const reopened = await tasks.reopenUpstreamAtomic(reopen);
      expect(await tasks.reopenUpstreamAtomic(reopen)).toEqual(reopened);
      for (const id of ["a", "b", "c"]) {
        expect((await tasks.get(id))?.status).toBe("pending");
        expect(await tasks.getCollaboration(id)).toMatchObject({
          definitionVersion: 2, phase: "execute", hold: "none", deliveryEventId: null, verdictEventId: null,
        });
      }
      expect((await tasks.get("b"))?.triggerState).toBe("waiting_deps");
      expect((await tasks.get("c"))?.triggerState).toBe("waiting_deps");
      expect((await tasks.get("b"))?.completionNote).toBeNull();
      expect((await tasks.getNodeExecutionSnapshot("b"))?.parentReopenCount).toBe(0);
      expect((await tasks.getNodeExecutionSnapshot("a"))?.parentReopenCount).toBe(1);
    } finally {
      db.close();
    }
  });

  it("includes later stage members and their dependency descendants and relocks those stages", async () => {
    const dir = mkdtempSync(join(tmpdir(), "jinn-reopen-stages-"));
    dirs.push(dir);
    const db = await openJinnDatabase(join(dir, "db.sqlite"));
    try {
      const tasks = new TaskRepository(db.client);
      await tasks.upsert({ id: "parent", title: "Parent" });
      for (const id of ["a", "b"]) await tasks.upsert({ id, title: id, parentTaskId: "parent" });
      await tasks.upsert({ id: "c", title: "C" });
      await tasks.setDependencies("c", ["b"]);
      const stage = (id: string) => ({ id, label: id, round: 1, unlockStatus: "unlocked", unlockKey: id, unlockedAt: "now" });
      await db.client.execute({
        sql: "UPDATE tasks SET stages_json = ? WHERE id = 'parent'",
        args: [JSON.stringify({ schemaVersion: 1, items: [stage("s1"), stage("s2")] })],
      });
      await db.client.execute("UPDATE tasks SET step_id = 's1' WHERE id = 'a'");
      await db.client.execute("UPDATE tasks SET step_id = 's2' WHERE id = 'b'");
      const affected = await tasks.computeAffectedDownstreamTaskIds("parent", ["a"]);
      expect(new Set(affected)).toEqual(new Set(["b", "c"]));
      const actor = { kind: "system" as const, id: "host", displayName: "Host" };
      const roles = { schemaVersion: 1, registeredBy: actor, executor: actor, reviewer: null, proposer: null, planner: null };
      await db.client.execute({
        sql: `INSERT INTO task_collaboration (task_id, revision, definition_version, phase, hold, roles_json,
              criteria_json, created_at, updated_at) VALUES ('a', 1, 1, 'execute', 'none', ?, ?, 'now', 'now')`,
        args: [JSON.stringify(roles), JSON.stringify({ schemaVersion: 1, items: [] })],
      });
      const input = {
        parentTaskId: "parent", expectedFlowVersion: (await tasks.get("parent"))!.flowVersion,
        targetTaskIds: ["a"], affectedTaskIds: affected, operationId: "stage-reopen", requestDigest: "digest", actor,
      };
      const paused = await tasks.pauseTasksForReopenAtomic(input);
      await tasks.reopenUpstreamAtomic({ ...input, expectedFlowVersion: paused.flowVersion, feedback: "Fix", evidenceRefs: [] });
      expect((await tasks.get("parent"))?.stages?.items[1]).toMatchObject({
        id: "s2", round: 2, unlockStatus: "locked", unlockKey: null,
      });
      expect((await tasks.getNodeExecutionSnapshot("b"))?.stageUnlocked).toBe(false);
      expect((await tasks.get("c"))?.triggerState).toBe("waiting_deps");
    } finally {
      db.close();
    }
  });

  it("includes transitive dependency descendants and rejects stale parent versions", async () => {
    const dir = mkdtempSync(join(tmpdir(), "jinn-reopen-"));
    dirs.push(dir);
    const db = await openJinnDatabase(join(dir, "db.sqlite"));
    try {
      const tasks = new TaskRepository(db.client);
      await tasks.upsert({ id: "parent", title: "Parent" });
      await tasks.upsert({ id: "a", title: "A", parentTaskId: "parent" });
      await tasks.upsert({ id: "b", title: "B", dependsOnTaskIds: ["a"], startMode: "on_dependencies" });
      await tasks.upsert({ id: "c", title: "C", dependsOnTaskIds: ["b"], startMode: "on_dependencies" });
      await tasks.setDependencies("b", ["a"]);
      await tasks.setDependencies("c", ["b"]);
      const version = (await tasks.get("parent"))!.flowVersion;
      expect(new Set(await tasks.computeAffectedDownstreamTaskIds("parent", ["a"]))).toEqual(new Set(["b", "c"]));
      await expect(tasks.pauseTasksForReopenAtomic({
        parentTaskId: "parent", expectedFlowVersion: 999, targetTaskIds: ["a"], affectedTaskIds: ["b", "c"],
        operationId: "reopen:test", requestDigest: "digest", actor: { kind: "system", id: "host", displayName: "Host" },
      })).rejects.toThrow();
      expect((await tasks.get("parent"))?.flowVersion).toBe(version);
    } finally {
      db.close();
    }
  });
});
