import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { afterEach, describe, expect, it } from "vitest";
import { openJinnDatabase, type JinnDatabase } from "../src/main/storage/database";
import { LATEST_VERSION } from "../src/main/storage/migrations";
import { TaskRepository, type CollaborationAppendResult } from "../src/main/storage/taskRepository";
import type {
  CollaborationCriteria,
  CollaborationEventPayloadInput,
  CollaborationRoles,
  CollaborationSubject,
} from "../src/shared/domain";

/**
 * The collaboration store's own contract (v18, architecture §2.1): one card per task, one
 * in-flight job per card, one dispatch and one receipt per job, optimistic revisions, an
 * append-only history whose last seq is the snapshot revision, idempotent operation keys, and
 * whole-card deletion without orphans.
 */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const actor: CollaborationSubject = { kind: "agent", id: "agent-1", displayName: "主 Agent" };
const roles = (): CollaborationRoles => ({
  schemaVersion: 1,
  proposer: { kind: "user", id: "owner", displayName: "Owner" },
  registeredBy: { kind: "agent", id: "agent-1", displayName: "主 Agent" },
  planner: null,
  executor: { kind: "partner", id: "partner-a", displayName: "执行伙伴" },
  reviewer: { kind: "partner", id: "partner-b", displayName: "验收伙伴" },
});
const criteria = (): CollaborationCriteria => ({
  schemaVersion: 1,
  items: [
    { id: "crit-1", text: "只统计已支付且未退款记录" },
    { id: "crit-2", text: "给出可复算的两条明细" },
  ],
});
const payload = (fields: unknown = { note: "样本" }): CollaborationEventPayloadInput => ({ schemaVersion: 1, fields });
const digestOf = (operationId: string): string => `digest:${operationId}`;

async function freshRepo(): Promise<{ db: JinnDatabase; repo: TaskRepository }> {
  const db = await openJinnDatabase(":memory:");
  return { db, repo: new TaskRepository(db.client) };
}

const arrangeInput = (taskId: string, operationId = `arrange:${taskId}`) => ({
  taskId,
  phase: "plan" as const,
  roles: roles(),
  criteria: criteria(),
  actor,
  operationId,
  requestDigest: digestOf(operationId),
  payload: payload(),
});

async function seedCard(repo: TaskRepository, taskId: string): Promise<number> {
  await repo.upsert({ id: taskId, title: `任务 ${taskId}` });
  const created = await repo.createCollaboration(arrangeInput(taskId));
  if (created.outcome !== "appended") throw new Error("fixture card was not created");
  return created.event.seq;
}

describe("task collaboration store (v18)", () => {
  it("creates a card with its arrange event, replays the same key, and refuses a different request behind it", async () => {
    const { db, repo } = await freshRepo();
    try {
      await repo.upsert({ id: "t-1", title: "月报汇总" });
      const first = await repo.createCollaboration(arrangeInput("t-1"));
      expect(first.outcome).toBe("appended");
      expect(first.event.seq).toBe(1);
      expect(first.event.kind).toBe("arrange");
      const card = await repo.getCollaboration("t-1");
      expect(card).toMatchObject({
        taskId: "t-1",
        revision: 1,
        definitionVersion: 1,
        phase: "plan",
        hold: "none",
        activeJobId: null,
        deliveryEventId: null,
        verdictEventId: null,
      });
      expect(card?.roles.reviewer?.id).toBe("partner-b");
      expect(card?.criteria.items).toHaveLength(2);

      const replay = await repo.createCollaboration(arrangeInput("t-1"));
      expect(replay.outcome).toBe("duplicate");
      expect(replay.event.id).toBe(first.event.id);

      await expect(repo.createCollaboration({ ...arrangeInput("t-1"), requestDigest: digestOf("other") })).rejects
        .toThrow("不同内容");
      await expect(repo.createCollaboration({ ...arrangeInput("t-1"), operationId: "arrange:again" })).rejects
        .toThrow("已在协作中");
    } finally {
      db.close();
    }
  });

  it("bumps the revision once per event, refuses stale revisions, and keeps the last seq equal to the revision", async () => {
    const { db, repo } = await freshRepo();
    try {
      await seedCard(repo, "t-1");
      const start = await repo.appendCollaborationEvent({
        taskId: "t-1", expectedRevision: 1, kind: "start", actor,
        operationId: "start:t-1", requestDigest: digestOf("start:t-1"), payload: payload(),
      });
      expect(start.outcome).toBe("appended");
      expect(start.event.seq).toBe(2);
      const change = await repo.appendCollaborationEvent({
        taskId: "t-1", expectedRevision: 2, kind: "change", actor,
        operationId: "change:t-1", requestDigest: digestOf("change:t-1"), payload: payload(),
      });
      expect(change.event.seq).toBe(3);
      expect((await repo.getCollaboration("t-1"))?.revision).toBe(3);

      await expect(repo.appendCollaborationEvent({
        taskId: "t-1", expectedRevision: 1, kind: "pause", actor,
        operationId: "pause:t-1", requestDigest: digestOf("pause:t-1"), payload: payload(),
      })).rejects.toThrow("已推进");

      // The dedicated paths own dispatch/receipt; the generic append refuses them outright.
      await expect(repo.appendCollaborationEvent({
        taskId: "t-1", expectedRevision: 3, kind: "dispatch", actor,
        operationId: "disp:bypass", requestDigest: digestOf("disp:bypass"), payload: payload(),
      })).rejects.toThrow("专用入口");

      const history = await repo.listCollaborationEventsAscending("t-1");
      expect(history.items.at(-1)?.seq).toBe((await repo.getCollaboration("t-1"))?.revision);
    } finally {
      db.close();
    }
  });

  it("takes the single dispatch slot, refuses a second delegation while one is in flight, and dedups the same job", async () => {
    const { db, repo } = await freshRepo();
    try {
      const revision = await seedCard(repo, "t-1");
      const first = await repo.beginCollaborationDispatch({
        taskId: "t-1", jobId: "job-1", expectedRevision: revision, actor,
        operationId: "dispatch:t-1:job-1", requestDigest: digestOf("dispatch:t-1:job-1"), payload: payload(),
      });
      expect(first.outcome).toBe("appended");
      expect(first.event.partnerJobId).toBe("job-1");
      expect((await repo.getCollaboration("t-1"))?.activeJobId).toBe("job-1");
      const currentRevision = (await repo.getCollaboration("t-1"))!.revision;

      await expect(repo.beginCollaborationDispatch({
        taskId: "t-1", jobId: "job-2", expectedRevision: currentRevision, actor,
        operationId: "dispatch:t-1:job-2", requestDigest: digestOf("dispatch:t-1:job-2"), payload: payload(),
      })).rejects.toThrow("在途委派");

      const replay = await repo.beginCollaborationDispatch({
        taskId: "t-1", jobId: "job-1", expectedRevision: currentRevision, actor,
        operationId: "dispatch:t-1:job-1", requestDigest: digestOf("dispatch:t-1:job-1"), payload: payload(),
      });
      expect(replay.outcome).toBe("duplicate");

      // The same job dispatched for another card is refused before any write.
      await repo.upsert({ id: "t-2", title: "另一卡" });
      await repo.createCollaboration(arrangeInput("t-2"));
      await expect(repo.beginCollaborationDispatch({
        taskId: "t-2", jobId: "job-1", expectedRevision: 1, actor,
        operationId: "dispatch:t-2:job-1", requestDigest: digestOf("dispatch:t-2:job-1"), payload: payload(),
      })).rejects.toThrow("已在任务 t-1");
      expect(await repo.getCollaboration("t-2")).toMatchObject({ activeJobId: null, revision: 1 });
    } finally {
      db.close();
    }
  });

  it("requires the receipt to answer its own dispatch, releases the slot once, and never receipts a job twice", async () => {
    const { db, repo } = await freshRepo();
    try {
      const revision = await seedCard(repo, "t-1");
      await repo.beginCollaborationDispatch({
        taskId: "t-1", jobId: "job-1", expectedRevision: revision, actor,
        operationId: "dispatch:t-1:job-1", requestDigest: digestOf("dispatch:t-1:job-1"), payload: payload(),
      });
      const dispatchEvent = await repo.findDispatchEventByJob("job-1");
      expect(dispatchEvent).not.toBeNull();
      const currentRevision = (await repo.getCollaboration("t-1"))!.revision;

      await expect(repo.recordCollaborationReceipt({
        taskId: "t-1", jobId: "job-1", expectedRevision: currentRevision, relatedEventId: "tce-missing", actor,
        operationId: "receipt:job-1", requestDigest: digestOf("receipt:job-1"), payload: payload(),
      })).rejects.toThrow("派发事件");
      await expect(repo.recordCollaborationReceipt({
        taskId: "t-1", jobId: "job-9", expectedRevision: currentRevision, relatedEventId: dispatchEvent!.id, actor,
        operationId: "receipt:job-9", requestDigest: digestOf("receipt:job-9"), payload: payload(),
      })).rejects.toThrow("同一作业");

      const receipt = await repo.recordCollaborationReceipt({
        taskId: "t-1", jobId: "job-1", expectedRevision: currentRevision, relatedEventId: dispatchEvent!.id, actor,
        operationId: "receipt:job-1", requestDigest: digestOf("receipt:job-1"),
        payload: payload({ status: "completed" }),
      });
      expect(receipt.outcome).toBe("appended");
      expect(receipt.event.relatedEventId).toBe(dispatchEvent!.id);
      expect((await repo.getCollaboration("t-1"))?.activeJobId).toBeNull();
      expect((await repo.findReceiptEventByJob("job-1"))?.id).toBe(receipt.event.id);

      await expect(repo.recordCollaborationReceipt({
        taskId: "t-1", jobId: "job-1", expectedRevision: receipt.event.seq, relatedEventId: dispatchEvent!.id, actor,
        operationId: "receipt:job-1:again", requestDigest: digestOf("receipt:job-1:again"), payload: payload(),
      })).rejects.toThrow("已登记过回执");

      // The freed slot serves the next round (rework dispatches a fresh job).
      const next = await repo.beginCollaborationDispatch({
        taskId: "t-1", jobId: "job-2", expectedRevision: receipt.event.seq, actor,
        operationId: "dispatch:t-1:job-2", requestDigest: digestOf("dispatch:t-1:job-2"), payload: payload(),
      });
      expect(next.outcome).toBe("appended");
    } finally {
      db.close();
    }
  });

  it("lets exactly one of two racing dispatches win the card's slot", async () => {
    const { db, repo } = await freshRepo();
    try {
      const revision = await seedCard(repo, "t-1");
      const race = await Promise.allSettled([
        repo.beginCollaborationDispatch({
          taskId: "t-1", jobId: "job-a", expectedRevision: revision, actor,
          operationId: "dispatch:a", requestDigest: digestOf("dispatch:a"), payload: payload(),
        }),
        repo.beginCollaborationDispatch({
          taskId: "t-1", jobId: "job-b", expectedRevision: revision, actor,
          operationId: "dispatch:b", requestDigest: digestOf("dispatch:b"), payload: payload(),
        }),
      ]);
      const appended = race.filter(
        (entry): entry is PromiseFulfilledResult<CollaborationAppendResult> =>
          entry.status === "fulfilled" && entry.value.outcome === "appended",
      );
      expect(appended).toHaveLength(1);
      const history = await repo.listCollaborationEventsAscending("t-1");
      expect(history.items.filter((event) => event.kind === "dispatch")).toHaveLength(1);
      const card = await repo.getCollaboration("t-1");
      expect(card?.activeJobId === "job-a" || card?.activeJobId === "job-b").toBe(true);
    } finally {
      db.close();
    }
  });

  it("replays exactly one stored event when the same operation key races itself", async () => {
    const { db, repo } = await freshRepo();
    try {
      await repo.upsert({ id: "t-1", title: "月报汇总" });
      const race = await Promise.allSettled([
        repo.createCollaboration(arrangeInput("t-1")),
        repo.createCollaboration(arrangeInput("t-1")),
      ]);
      const settled = race.filter((entry) => entry.status === "fulfilled");
      expect(settled).toHaveLength(2);
      const history = await repo.listCollaborationEventsAscending("t-1");
      expect(history.items).toHaveLength(1);
      expect((await repo.getCollaboration("t-1"))?.revision).toBe(1);
    } finally {
      db.close();
    }
  });

  it("pages the history backwards without gaps or repeats and rebuilds it forwards", async () => {
    const { db, repo } = await freshRepo();
    try {
      let revision = await seedCard(repo, "t-1");
      for (let round = 2; round <= 30; round += 1) {
        const operationId = `round:${round}`;
        const appended = await repo.appendCollaborationEvent({
          taskId: "t-1", expectedRevision: revision, kind: "change", actor,
          operationId, requestDigest: digestOf(operationId), payload: payload({ round }),
        });
        revision = appended.event.seq;
      }
      const backwards: number[] = [];
      let cursor: string | null = null;
      for (;;) {
        const page = await repo.listCollaborationEvents("t-1", { limit: 7, cursor });
        backwards.push(...page.items.map((event) => event.seq));
        if (!page.hasMore) break;
        cursor = page.nextCursor;
      }
      expect(backwards).toHaveLength(30);
      expect(backwards[0]).toBe(30);
      expect([...backwards].sort((a, b) => a - b)).toEqual(Array.from({ length: 30 }, (_, index) => index + 1));

      const forwards: number[] = [];
      let afterSeq = 0;
      for (;;) {
        const page = await repo.listCollaborationEventsAscending("t-1", { afterSeq, limit: 11 });
        forwards.push(...page.items.map((event) => event.seq));
        if (!page.hasMore) break;
        afterSeq = page.items.at(-1)!.seq;
      }
      expect(forwards).toEqual(Array.from({ length: 30 }, (_, index) => index + 1));

      await expect(repo.listCollaborationEvents("t-1", { cursor: "bogus" })).rejects.toThrow("游标");
    } finally {
      db.close();
    }
  });

  it("removes a whole card without orphans and detects broken references", async () => {
    const { db, repo } = await freshRepo();
    try {
      const revision = await seedCard(repo, "t-1");
      await repo.beginCollaborationDispatch({
        taskId: "t-1", jobId: "job-1", expectedRevision: revision, actor,
        operationId: "dispatch:t-1:job-1", requestDigest: digestOf("dispatch:t-1:job-1"), payload: payload(),
      });
      expect(await repo.removeCollaborationCard("t-1")).toBe(true);
      expect(await repo.getCollaboration("t-1")).toBeNull();
      expect(await repo.hasCollaboration("t-1")).toBe(false);
      expect(await repo.findCollaborationOrphans()).toEqual({ eventsWithoutSnapshot: [], snapshotsWithoutTask: [] });

      // An orphan event row (the shape the deletion rules make impossible while live).
      await db.client.execute(
        `INSERT INTO task_collaboration_events
           (id, task_id, seq, definition_version, kind, actor_json, created_at, operation_id, request_digest, payload_json)
         VALUES ('tce-ghost', 't-ghost', 1, 1, 'change', '{"kind":"agent","id":"a","displayName":"A"}',
                 '2026-12-22T00:00:00.000Z', 'op:ghost', 'dg', '{"schemaVersion":1}')`,
      );
      const orphaned = await repo.findCollaborationOrphans();
      expect(orphaned.eventsWithoutSnapshot).toContain("t-ghost");

      // A card whose Task row is gone.
      await repo.upsert({ id: "t-2", title: "另一卡" });
      await repo.createCollaboration(arrangeInput("t-2"));
      await db.client.execute("DELETE FROM tasks WHERE id = 't-2'");
      const missingTask = await repo.findCollaborationOrphans();
      expect(missingTask.snapshotsWithoutTask).toContain("t-2");
    } finally {
      db.close();
    }
  });

  it("keeps unknown payload versions readable, refuses them for writes, and fails closed on corrupted rows", async () => {
    const { db, repo } = await freshRepo();
    try {
      await seedCard(repo, "t-1");
      await db.client.execute(
        `INSERT INTO task_collaboration_events
           (id, task_id, seq, definition_version, kind, actor_json, created_at, operation_id, request_digest, payload_json)
         VALUES ('tce-future', 't-1', 2, 1, 'change', '{"kind":"agent","id":"a","displayName":"A"}',
                 '2026-12-22T00:00:00.000Z', 'op:future', 'dg', '{"schemaVersion":7,"x":1}')`,
      );
      const page = await repo.listCollaborationEventsAscending("t-1");
      const foreign = page.items.find((event) => event.seq === 2);
      expect(foreign?.payload).toEqual({ schemaVersion: 7, fields: null });
      expect(page.items.find((event) => event.seq === 1)?.payload.schemaVersion).toBe(1);

      await expect(repo.appendCollaborationEvent({
        taskId: "t-1", expectedRevision: 1, kind: "change", actor,
        operationId: "op:bad-payload", requestDigest: "dg",
        payload: { schemaVersion: 2, fields: {} } as unknown as CollaborationEventPayloadInput,
      })).rejects.toThrow("schemaVersion 1");

      await db.client.execute("UPDATE task_collaboration SET roles_json = '{broken' WHERE task_id = 't-1'");
      await expect(repo.getCollaboration("t-1")).rejects.toThrow("角色数据损坏");
    } finally {
      db.close();
    }
  });

  it("enforces the SQL-level invariants: enums, checks and the partial unique indexes", async () => {
    const db = await openJinnDatabase(":memory:");
    try {
      const client = db.client;
      const snapshotRow = (taskId: string, overrides = ""): string =>
        `INSERT INTO task_collaboration
           (task_id, revision, definition_version, phase, hold, roles_json, criteria_json, created_at, updated_at)
         VALUES ('${taskId}', 1, 1, ${overrides || "'plan'"}, 'none', '{}', '{}', 'now', 'now')`;
      const eventRow = (columns: string): string =>
        `INSERT INTO task_collaboration_events
           (id, task_id, seq, definition_version, kind, actor_json, created_at, operation_id, request_digest, partner_job_id, payload_json)
         VALUES (${columns})`;

      await client.execute("INSERT INTO tasks (id, title, created_at, updated_at) VALUES ('t-1', 'x', 'now', 'now')");
      await client.execute("INSERT INTO tasks (id, title, created_at, updated_at) VALUES ('t-2', 'y', 'now', 'now')");
      await client.execute(snapshotRow("t-1"));
      await client.execute(snapshotRow("t-2"));

      await expect(client.execute(snapshotRow("t-3", "'bogus'"))).rejects.toThrow();
      await expect(client.execute(snapshotRow("t-3").replace(", 1, 1, 'plan'", ", 0, 1, 'plan'"))).rejects.toThrow();
      await expect(client.execute(snapshotRow("t-3").replace("'none'", "'bogus'"))).rejects.toThrow();

      const actorJson = `'{"kind":"agent","id":"a","displayName":"A"}'`;
      await client.execute(eventRow(`'e1', 't-1', 1, 1, 'arrange', ${actorJson}, 'now', 'op:1', 'dg', NULL, '{"schemaVersion":1}'`));
      // Unknown event kind.
      await expect(client.execute(eventRow(`'e2', 't-1', 2, 1, 'teleport', ${actorJson}, 'now', 'op:2', 'dg', NULL, '{"schemaVersion":1}'`))).rejects.toThrow();
      // A dispatch without its job id.
      await expect(client.execute(eventRow(`'e3', 't-1', 3, 1, 'dispatch', ${actorJson}, 'now', 'op:3', 'dg', NULL, '{"schemaVersion":1}'`))).rejects.toThrow();
      // Same operation key inside one card.
      await expect(client.execute(eventRow(`'e4', 't-1', 4, 1, 'change', ${actorJson}, 'now', 'op:1', 'dg', NULL, '{"schemaVersion":1}'`))).rejects.toThrow();
      // The same job dispatched twice — the second card's dispatch must lose.
      await client.execute(eventRow(`'e5a', 't-1', 2, 1, 'dispatch', ${actorJson}, 'now', 'op:5a', 'dg', 'job-x', '{"schemaVersion":1}'`));
      await expect(client.execute(eventRow(`'e5', 't-2', 1, 1, 'dispatch', ${actorJson}, 'now', 'op:5', 'dg', 'job-x', '{"schemaVersion":1}'`))).rejects.toThrow();
      // Two receipts for one job, on different cards.
      await client.execute(eventRow(`'e6', 't-1', 3, 1, 'receipt', ${actorJson}, 'now', 'op:6', 'dg', 'job-x', '{"schemaVersion":1}'`));
      await expect(client.execute(eventRow(`'e7', 't-2', 2, 1, 'receipt', ${actorJson}, 'now', 'op:7', 'dg', 'job-x', '{"schemaVersion":1}'`))).rejects.toThrow();

      // One active job across all cards.
      await client.execute("UPDATE task_collaboration SET active_job_id = 'job-y' WHERE task_id = 't-1'");
      await expect(client.execute("UPDATE task_collaboration SET active_job_id = 'job-y' WHERE task_id = 't-2'")).rejects.toThrow();
    } finally {
      db.close();
    }
  });

  it("upgrades a real v6 database all the way to v18 and the collaboration store works on it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "jinn-collab-v6-upgrade-"));
    dirs.push(dir);
    const dbPath = join(dir, "jinn-v2.sqlite");
    const legacy = createClient({ url: `file:${dbPath}` });
    await legacy.executeMultiple(readFileSync(join(import.meta.dirname, "fixtures/legacy-v6-schema.sql"), "utf8"));
    await legacy.executeMultiple(
      "INSERT INTO threads (id, title, partner_id, pi_session_path, updated_at) VALUES ('t-keep', 'kept', 'boss', '/s.jsonl', 'then')",
    );
    legacy.close();

    const db = await openJinnDatabase(dbPath);
    try {
      const version = Number((await db.client.execute("PRAGMA user_version")).rows[0]?.user_version);
      expect(version).toBe(LATEST_VERSION);
      const tables = (await db.client.execute("SELECT name FROM sqlite_master WHERE type = 'table'")).rows
        .map((row) => String(row.name));
      expect(tables).toEqual(expect.arrayContaining(["task_collaboration", "task_collaboration_events"]));

      // Upgraded old rows survive, and the new store is usable on the upgraded file.
      const repo = new TaskRepository(db.client);
      await repo.upsert({ id: "t-collab", title: "升级后建卡" });
      const created = await repo.createCollaboration(arrangeInput("t-collab"));
      expect(created.outcome).toBe("appended");
      expect(await repo.findCollaborationOrphans()).toEqual({ eventsWithoutSnapshot: [], snapshotsWithoutTask: [] });
      // Kept rows intact.
      expect((await db.client.execute("SELECT id, title FROM threads")).rows).toEqual([{ id: "t-keep", title: "kept" }]);
    } finally {
      db.close();
    }
  });

  it("refuses to create a card for a task that does not exist, leaving nothing behind", async () => {
    const { db, repo } = await freshRepo();
    try {
      await expect(repo.createCollaboration(arrangeInput("t-missing"))).rejects.toThrow("不存在");
      expect(await repo.getCollaboration("t-missing")).toBeNull();
      expect(await repo.listCollaborationEvents("t-missing")).toMatchObject({ items: [], total: 0 });
    } finally {
      db.close();
    }
  });

  it("refuses a relatedEventId from another card or thin air, and accepts an intra-card one", async () => {
    const { db, repo } = await freshRepo();
    try {
      const seqA = await seedCard(repo, "t-a");
      await seedCard(repo, "t-b");
      const eventB = (await repo.listCollaborationEventsAscending("t-b")).items[0]!;

      await expect(repo.appendCollaborationEvent({
        taskId: "t-a", expectedRevision: seqA, kind: "change", actor,
        operationId: "change:a", requestDigest: digestOf("change:a"), payload: payload(),
        relatedEventId: eventB.id,
      })).rejects.toThrow("同一张卡");
      await expect(repo.appendCollaborationEvent({
        taskId: "t-a", expectedRevision: seqA, kind: "change", actor,
        operationId: "change:a2", requestDigest: digestOf("change:a2"), payload: payload(),
        relatedEventId: "tce-missing",
      })).rejects.toThrow("不属于任务");
      // Both refusals left the card untouched.
      expect((await repo.getCollaboration("t-a"))?.revision).toBe(seqA);

      const eventA = (await repo.listCollaborationEventsAscending("t-a")).items[0]!;
      const ok = await repo.appendCollaborationEvent({
        taskId: "t-a", expectedRevision: seqA, kind: "change", actor,
        operationId: "change:a3", requestDigest: digestOf("change:a3"), payload: payload(),
        relatedEventId: eventA.id,
      });
      expect(ok.outcome).toBe("appended");
      expect(ok.event.relatedEventId).toBe(eventA.id);
    } finally {
      db.close();
    }
  });

  it("updates snapshot columns atomically with the event, including self pointers and a strictly increasing definition version", async () => {
    const { db, repo } = await freshRepo();
    try {
      const seq = await seedCard(repo, "t-1");
      const start = await repo.appendCollaborationEvent({
        taskId: "t-1", expectedRevision: seq, kind: "start", actor,
        operationId: "start", requestDigest: digestOf("start"), payload: payload(),
        snapshotPatch: { phase: "execute", startedEventId: "self" },
      });
      expect(await repo.getCollaboration("t-1")).toMatchObject({
        phase: "execute",
        startedEventId: start.event.id,
        revision: start.event.seq,
      });

      const change = await repo.appendCollaborationEvent({
        taskId: "t-1", expectedRevision: start.event.seq, kind: "change", actor,
        operationId: "change:v2", requestDigest: digestOf("change:v2"), payload: payload(),
        snapshotPatch: { definitionVersion: 2, criteria: { schemaVersion: 1, items: [{ id: "crit-1", text: "新标准" }] } },
      });
      expect(change.event.definitionVersion).toBe(2);
      expect(await repo.getCollaboration("t-1")).toMatchObject({ definitionVersion: 2, revision: change.event.seq });
      expect((await repo.getCollaboration("t-1"))?.criteria.items[0]?.id).toBe("crit-1");

      // No regression, no reuse of the current value.
      await expect(repo.appendCollaborationEvent({
        taskId: "t-1", expectedRevision: change.event.seq, kind: "change", actor,
        operationId: "change:bad", requestDigest: digestOf("change:bad"), payload: payload(),
        snapshotPatch: { definitionVersion: 2 },
      })).rejects.toThrow("递增");
      await expect(repo.appendCollaborationEvent({
        taskId: "t-1", expectedRevision: change.event.seq, kind: "change", actor,
        operationId: "change:bad2", requestDigest: digestOf("change:bad2"), payload: payload(),
        snapshotPatch: { definitionVersion: 1 },
      })).rejects.toThrow("递增");

      const delivery = await repo.appendCollaborationEvent({
        taskId: "t-1", expectedRevision: change.event.seq, kind: "delivery", actor,
        operationId: "delivery:1", requestDigest: digestOf("delivery:1"), payload: payload(),
        snapshotPatch: { deliveryEventId: "self" },
      });
      const verdict = await repo.appendCollaborationEvent({
        taskId: "t-1", expectedRevision: delivery.event.seq, kind: "verdict", actor,
        operationId: "verdict:1", requestDigest: digestOf("verdict:1"), payload: payload(),
        relatedEventId: delivery.event.id,
        snapshotPatch: { verdictEventId: "self" },
      });
      expect(await repo.getCollaboration("t-1")).toMatchObject({
        deliveryEventId: delivery.event.id,
        verdictEventId: verdict.event.id,
      });

      const rolesWithPlanner: CollaborationRoles = {
        ...roles(),
        planner: { kind: "partner", id: "p-c", displayName: "规划伙伴" },
      };
      await repo.appendCollaborationEvent({
        taskId: "t-1", expectedRevision: verdict.event.seq, kind: "change", actor,
        operationId: "change:roles", requestDigest: digestOf("change:roles"), payload: payload(),
        snapshotPatch: { roles: rolesWithPlanner },
      });
      expect((await repo.getCollaboration("t-1"))?.roles.planner?.id).toBe("p-c");

      const revisionBefore = (await repo.getCollaboration("t-1"))!.revision;
      await expect(repo.appendCollaborationEvent({
        taskId: "t-1", expectedRevision: revisionBefore, kind: "change", actor,
        operationId: "change:bad-crit", requestDigest: digestOf("change:bad-crit"), payload: payload(),
        snapshotPatch: { criteria: { schemaVersion: 1, items: [{ id: "c", text: "a" }, { id: "c", text: "b" }] } },
      })).rejects.toThrow("重复");
      expect((await repo.getCollaboration("t-1"))?.revision).toBe(revisionBefore);
    } finally {
      db.close();
    }
  });

  it("keeps the dispatch slot with a held receipt and refuses hold writes on a releasing one", async () => {
    const { db, repo } = await freshRepo();
    try {
      const seq = await seedCard(repo, "t-1");
      await repo.beginCollaborationDispatch({
        taskId: "t-1", jobId: "job-1", expectedRevision: seq, actor,
        operationId: "dispatch:1", requestDigest: digestOf("dispatch:1"), payload: payload(),
      });
      const revision = (await repo.getCollaboration("t-1"))!.revision;
      const dispatchEvent = await repo.findDispatchEventByJob("job-1");
      expect(dispatchEvent).not.toBeNull();

      await expect(repo.recordCollaborationReceipt({
        taskId: "t-1", jobId: "job-1", expectedRevision: revision, relatedEventId: dispatchEvent!.id, actor,
        operationId: "receipt:job-1", requestDigest: digestOf("receipt:job-1"), payload: payload(),
        hold: "reconcile",
      })).rejects.toThrow("releaseActiveJob");

      const held = await repo.recordCollaborationReceipt({
        taskId: "t-1", jobId: "job-1", expectedRevision: revision, relatedEventId: dispatchEvent!.id, actor,
        operationId: "receipt:job-1", requestDigest: digestOf("receipt:job-1"),
        payload: payload({ status: "unknown" }),
        releaseActiveJob: false, hold: "reconcile", holdReason: "退出超时未确认远端退出，需核对。",
      });
      expect(held.outcome).toBe("appended");
      expect(await repo.getCollaboration("t-1")).toMatchObject({
        activeJobId: "job-1",
        hold: "reconcile",
        holdReason: "退出超时未确认远端退出，需核对。",
        revision: held.event.seq,
      });
      expect((await repo.findCollaborationByActiveJob("job-1"))?.taskId).toBe("t-1");
    } finally {
      db.close();
    }
  });

  it("refuses blank write keys and malformed actors, roles or criteria before touching the database", async () => {
    const { db, repo } = await freshRepo();
    try {
      await seedCard(repo, "t-1");
      const revision = (await repo.getCollaboration("t-1"))!.revision;

      await expect(repo.appendCollaborationEvent({
        taskId: "t-1", expectedRevision: revision, kind: "change", actor,
        operationId: "  ", requestDigest: "d", payload: payload(),
      })).rejects.toThrow("operationId");
      await expect(repo.appendCollaborationEvent({
        taskId: "t-1", expectedRevision: revision, kind: "change", actor,
        operationId: "op", requestDigest: "", payload: payload(),
      })).rejects.toThrow("requestDigest");
      await expect(repo.appendCollaborationEvent({
        taskId: "t-1", expectedRevision: revision, kind: "change",
        actor: { kind: "wizard" as CollaborationSubject["kind"], id: "a", displayName: "A" },
        operationId: "op", requestDigest: "d", payload: payload(),
      })).rejects.toThrow("操作者");
      await expect(repo.createCollaboration({
        ...arrangeInput("t-1"), operationId: "arrange:new",
        roles: { ...roles(), reviewer: { kind: "partner", id: "", displayName: "空" } },
      })).rejects.toThrow("验收者");
      await expect(repo.createCollaboration({
        taskId: "t-new", phase: "plan", actor, roles: roles(),
        criteria: { schemaVersion: 1, items: [{ id: "x", text: "a" }, { id: "x", text: "b" }] },
        operationId: "arrange:t-new", requestDigest: digestOf("arrange:t-new"), payload: payload(),
      })).rejects.toThrow("重复");

      // Every refusal happened at the door: nothing advanced, nothing was created.
      expect((await repo.getCollaboration("t-1"))?.revision).toBe(revision);
      expect(await repo.hasCollaboration("t-new")).toBe(false);
    } finally {
      db.close();
    }
  });
});
