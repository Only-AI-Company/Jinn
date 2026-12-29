import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DomainChanges } from "../src/main/domain/domainChanges";
import { ArtifactService } from "../src/main/domain/artifactService";
import { ArtifactRepository } from "../src/main/storage/artifactRepository";
import { TaskService } from "../src/main/domain/taskService";
import { BlobStore } from "../src/main/storage/blobStore";
import { openJinnDatabase, type JinnDatabase } from "../src/main/storage/database";
import { JinnRepositories } from "../src/main/storage/repositories";
import { TaskRepository } from "../src/main/storage/taskRepository";
import type { TaskCollaborationEventRecord } from "../src/shared/domain";
import { TASK_COLLAB_CONFLICT_MARK } from "../src/shared/taskIpc";

/**
 * C06b server side: the batched list projection with pre-pagination `needsMe` aggregation
 * (approvals living in a conversation are never misattributed to a card), the collaboration
 * detail read, and the trusted user write actions — stale revisions refuse with the recoverable
 * conflict error, and only the card's own user reviewer may sign.
 */

const actor = { kind: "agent" as const, id: "main-agent", displayName: "主 Agent" };
const user = { kind: "user" as const, id: "owner", displayName: "Owner" };
const payload = { schemaVersion: 1 as const, fields: {} };
const digest = (key: string): string => createHash("sha256").update(key).digest("hex");

interface Harness {
  db: JinnDatabase;
  tasks: TaskRepository;
  taskService: TaskService;
  root: string;
}

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function harness(): Promise<Harness> {
  const root = mkdtempSync(join(tmpdir(), "jinn-c06b-ipc-"));
  dirs.push(root);
  const db = await openJinnDatabase(":memory:");
  const repos = new JinnRepositories(db.client);
  const tasks = new TaskRepository(db.client);
  const blobs = new BlobStore(join(root, "blobs"));
  const taskService = new TaskService(tasks, new DomainChanges(), undefined, undefined, new ArtifactService(new ArtifactRepository(db.client)), blobs);
  await db.client.execute({
    sql: "INSERT INTO threads (id, title, partner_id, pi_session_path, updated_at) VALUES ('th-1', '主对话', 'boss', '/s.jsonl', 'now')",
    args: [],
  });
  return { db, tasks, taskService, root };
}

/** Direct card construction through the C01 primitives: exact state control, no partner runs. */
async function seedCard(h: Harness, taskId: string, options: { reviewer: typeof user | { kind: "partner"; id: string; displayName: string }; hold?: "none" | "input" | "paused"; delivery?: boolean; verdict?: { decision: "pass" | "reject" | "missing"; criterionId: string } }): Promise<void> {
  await h.taskService.upsertTask({ id: taskId, title: `任务 ${taskId}`, threadId: "th-1" });
  await h.tasks.createCollaboration({
    taskId, phase: "plan", actor, operationId: `arrange:${taskId}`, requestDigest: digest(`arrange:${taskId}`),
    roles: {
      schemaVersion: 1, proposer: null, registeredBy: actor, planner: null,
      executor: { kind: "partner", id: "worker-a", displayName: "执行伙伴甲" },
      reviewer: options.reviewer,
    },
    criteria: {
      schemaVersion: 1,
      items: [
        { id: "crit-total", text: "汇总 160" },
        { id: "crit-details", text: "两条明细" },
      ],
    },
    payload,
  });
  const started = await h.tasks.appendCollaborationEvent({
    taskId, expectedRevision: 1, kind: "start", actor,
    operationId: `start:${taskId}`, requestDigest: digest(`start:${taskId}`),
    payload: { schemaVersion: 1, fields: { reworkLimit: 1 } },
    snapshotPatch: { phase: "execute", startedEventId: "self" },
  });
  let deliveryEventId: string | null = null;
  if (options.delivery) {
    const delivered = await h.tasks.appendCollaborationEvent({
      taskId, expectedRevision: started.event.seq, kind: "delivery", actor,
      operationId: `delivery:${taskId}`, requestDigest: digest(`delivery:${taskId}`),
      payload: { schemaVersion: 1, fields: { items: [], manifestSha256: "m" } },
      snapshotPatch: { phase: "review", deliveryEventId: "self" },
    });
    deliveryEventId = delivered.event.id;
  }
  if (options.verdict) {
    await h.tasks.appendCollaborationEvent({
      taskId, expectedRevision: started.event.seq + 1, kind: "verdict", actor,
      operationId: `verdict:${taskId}`, requestDigest: digest(`verdict:${taskId}`),
      relatedEventId: deliveryEventId ?? undefined,
      payload: { schemaVersion: 1, fields: { status: options.verdict.decision, items: [{ criterionId: options.verdict.criterionId, decision: options.verdict.decision, reason: "核", evidenceRefs: ["r"] }] } },
    });
  }
  if (options.hold && options.hold !== "none") {
    const current = (await h.tasks.getCollaboration(taskId))!.revision;
    await h.tasks.appendCollaborationEvent({
      taskId, expectedRevision: current, kind: "pause", actor,
      operationId: `hold:${taskId}`, requestDigest: digest(`hold:${taskId}`),
      payload,
      snapshotPatch: { hold: options.hold, holdReason: options.hold === "input" ? "验收判定存在缺证项；请补证后再提交。" : "人工暂停。" },
    });
  }
}

async function seedApproval(db: JinnDatabase, threadId: string): Promise<void> {
  await db.client.execute({
    sql: "INSERT INTO approvals (id, thread_id, partner_id, tool_name, action_summary, payload_json, idempotency_key, status, created_at) VALUES ('appr-1', ?, 'boss', 'terminal_exec', '一条待审批', '{}', 'k1', 'pending', 'now')",
    args: [threadId],
  });
}

describe("C06b batched list projection and pre-pagination needsMe aggregation", () => {
  it("projects one summary per card in a single batch; ordinary rows carry null; last-page hits count on page one", async () => {
    const h = await harness();
    try {
      await seedCard(h, "t-user-review", { reviewer: user, delivery: true });
      await seedCard(h, "t-partner-review", { reviewer: { kind: "partner", id: "reviewer-b", displayName: "验收伙伴乙" }, delivery: true });
      await seedCard(h, "t-plan", { reviewer: user });
      for (let i = 0; i < 12; i++) await h.taskService.upsertTask({ id: `plain-${i}`, title: `普通 ${i}` });

      // needsMe counts across the WHOLE filtered set BEFORE pagination: with a page size of 5 the
      // only matching card still makes total 1, and that card is on page one of the filtered list.
      const mine = await h.taskService.listTasksPage({ needsMe: true, limit: 5 });
      expect(mine.total).toBe(1);
      expect(mine.items.map((item) => item.id)).toEqual(["t-user-review"]);
      const mineRow = mine.items[0]!;
      expect(mineRow.collabSummary).toMatchObject({
        phase: "review", hold: "none", needsMe: true, deliveryCount: 1,
        handlerLabel: "你", nextStep: "等你逐项验收本次交付",
      });
      expect(mineRow.collabSummary?.needsMeReason).toContain("轮到你验收");

      // The unfiltered page keeps every row and only collaborated ones carry a summary.
      const all = await h.taskService.listTasksPage({ limit: 200 });
      expect(all.total).toBe(15);
      const plain = all.items.find((item) => item.id === "plain-0")!;
      expect(plain.collabSummary).toBeNull();
      const partnerRow = all.items.find((item) => item.id === "t-partner-review")!.collabSummary!;
      expect(partnerRow.needsMe).toBe(false);
      expect(partnerRow.handlerLabel).toBe("验收伙伴乙");
      expect(partnerRow.nextStep).toBe("验收人核对中");
      // The un-started card sits in execute with nothing dispatched yet.
      const planRow = all.items.find((item) => item.id === "t-plan")!.collabSummary!;
      expect(planRow).toMatchObject({ phase: "execute", deliveryCount: 0, nextStep: "等待派发执行" });
    } finally {
      h.db.close();
    }
  });

  it("a pending approval in the conversation is never misattributed to either card (S6 零误归属)", async () => {
    const h = await harness();
    try {
      // Two cards on the SAME conversation plus one pending approval there: the approval belongs
      // to the conversation reminder only — neither card counts it, and the needsMe count stays 1.
      await seedCard(h, "t-a", { reviewer: user, delivery: true });
      await seedCard(h, "t-b", { reviewer: { kind: "partner", id: "reviewer-b", displayName: "验收伙伴乙" }, delivery: true });
      await seedApproval(h.db, "th-1");
      const mine = await h.taskService.listTasksPage({ needsMe: true, limit: 50 });
      expect(mine.total).toBe(1);
      expect(mine.items[0]!.id).toBe("t-a");
      const summaries = (await h.taskService.listTasksPage({ limit: 200 })).items
        .filter((item) => item.collabSummary !== null)
        .map((item) => item.collabSummary!);
      for (const summary of summaries) {
        expect(JSON.stringify(summary)).not.toContain("审批");
      }
    } finally {
      h.db.close();
    }
  });

  it("a stale hold never reads as your turn; paused-with-working is told apart from plain paused", async () => {
    const h = await harness();
    try {
      await seedCard(h, "t-input", { reviewer: user, delivery: true, hold: "input" });
      await h.taskService.upsertTask({ id: "t-working", title: "执行中任务", threadId: "th-1" });
      await h.tasks.createCollaboration({
        taskId: "t-working", phase: "plan", actor, operationId: "arrange:w", requestDigest: digest("arrange:w"),
        roles: {
          schemaVersion: 1, proposer: null, registeredBy: actor, planner: null,
          executor: { kind: "partner", id: "worker-a", displayName: "执行伙伴甲" },
          reviewer: user,
        },
        criteria: { schemaVersion: 1, items: [{ id: "c", text: "标准" }] },
        payload,
      });
      const started = await h.tasks.appendCollaborationEvent({
        taskId: "t-working", expectedRevision: 1, kind: "start", actor,
        operationId: "start:w", requestDigest: digest("start:w"), payload,
        snapshotPatch: { phase: "execute", startedEventId: "self" },
      });
      // Simulate an in-flight delegation by pointing the card at an existing job row.
      await h.db.client.execute({
        sql: "INSERT INTO partner_jobs (id, parent_thread_id, partner_id, runtime, prompt, cwd, expected_output, context_refs_json, dispatch_manifest_json, external_session_id, status, result_summary, artifacts_json, token_usage_json, created_at, finished_at) VALUES ('job-live', 'th-1', 'worker-a', 'fake', 'p', '/tmp', null, '[]', '{}', null, 'running', null, '[]', null, 'now', null)",
        args: [],
      });
      await h.db.client.execute({
        sql: "UPDATE task_collaboration SET active_job_id = 'job-live' WHERE task_id = 't-working'",
        args: [],
      });
      // A user pause KEEPS the occupancy: paused + still working is a distinct line.
      await h.taskService.pauseCollaborationByUser({ taskId: "t-working", expectedRevision: started.event.seq, operationId: "ui-pause-1" });
      const page = await h.taskService.listTasksPage({ limit: 200 });
      const inputRow = page.items.find((item) => item.id === "t-input")!.collabSummary!;
      expect(inputRow.needsMe).toBe(false);
      expect(inputRow.nextStep).toBe("补证后重新验收");
      const workingRow = page.items.find((item) => item.id === "t-working")!.collabSummary!;
      expect(workingRow).toMatchObject({ hold: "paused", working: true, nextStep: "已暂停新工作；执行者仍在收尾" });
    } finally {
      h.db.close();
    }
  });
});

describe("C06b collaboration detail and trusted user writes", () => {
  it("returns the card, the CURRENT definition checklist with its latest verdict, and paged history", async () => {
    const h = await harness();
    try {
      await seedCard(h, "t-detail", { reviewer: user, delivery: true, verdict: { decision: "reject", criterionId: "crit-total" } });
      const detail = await h.taskService.collaborationDetail("t-detail");
      expect(detail).not.toBeNull();
      const view = detail!;
      expect(view.card.phase).toBe("review");
      expect(view.summary).toMatchObject({ phase: "review", deliveryCount: 1, needsMe: true });
      const decided = new Map(view.checklist.map((item) => [item.criterionId, item.decision]));
      expect(decided.get("crit-total")).toBe("reject");
      expect(decided.get("crit-details")).toBeNull();
      expect(view.events[0]!.kind).toBe("verdict");
      expect(view.eventsTotal).toBe(4);
      // History paging continues where a page stopped, newest first.
      const firstPage = await h.taskService.collaborationEventsPage("t-detail", { limit: 2 });
      expect(firstPage.items.map((event) => event.kind)).toEqual(["verdict", "delivery"]);
      expect(firstPage.hasMore).toBe(true);
      const secondPage = await h.taskService.collaborationEventsPage("t-detail", { cursor: firstPage.nextCursor, limit: 2 });
      expect(secondPage.items.map((event) => event.kind)).toEqual(["start", "arrange"]);
      expect(secondPage.hasMore).toBe(false);
      // An ordinary Task has no card.
      await h.taskService.upsertTask({ id: "plain", title: "普通" });
      expect(await h.taskService.collaborationDetail("plain")).toBeNull();
      // A verdict of an OLDER definition never leaks into the current checklist.
      const currentRevision = (await h.tasks.getCollaboration("t-detail"))!.revision;
      await h.tasks.appendCollaborationEvent({
        taskId: "t-detail", expectedRevision: currentRevision, kind: "change", actor,
        operationId: "change:1", requestDigest: digest("change:1"), payload,
        snapshotPatch: {
          criteria: { schemaVersion: 1, items: [{ id: "crit-new", text: "新标准" }] },
          definitionVersion: 2,
        },
      });
      const after = (await h.taskService.collaborationDetail("t-detail"))!;
      expect(after.checklist.map((item) => item.criterionId)).toEqual(["crit-new"]);
      expect(after.checklist[0]!.decision).toBeNull();
    } finally {
      h.db.close();
    }
  });

  it("a stale revision refuses with the recoverable conflict error and writes nothing", async () => {
    const h = await harness();
    try {
      await seedCard(h, "t-conflict", { reviewer: user, delivery: true });
      const before = (await h.tasks.getCollaboration("t-conflict"))!;
      await expect(h.taskService.pauseCollaborationByUser({
        taskId: "t-conflict", expectedRevision: before.revision - 1, operationId: "ui-pause-stale",
      })).rejects.toThrow(TASK_COLLAB_CONFLICT_MARK);
      const after = (await h.tasks.getCollaboration("t-conflict"))!;
      expect(after.revision).toBe(before.revision);
      expect(after.hold).toBe("none");
      // The current revision goes through.
      await expect(h.taskService.pauseCollaborationByUser({
        taskId: "t-conflict", expectedRevision: after.revision, operationId: "ui-pause-ok",
      })).resolves.toMatchObject({ ok: true, hold: "paused" });
      // The same key with the SAME content is an idempotent replay; a stale revision on any key
      // (here a fresh key) hits the pre-checked conflict error before any state gate.
      await expect(h.taskService.pauseCollaborationByUser({
        taskId: "t-conflict", expectedRevision: after.revision, operationId: "ui-pause-ok",
      })).resolves.toMatchObject({ ok: true });
      const currentRevision = (await h.tasks.getCollaboration("t-conflict"))!.revision;
      await expect(h.taskService.pauseCollaborationByUser({
        taskId: "t-conflict", expectedRevision: currentRevision + 1, operationId: "ui-pause-stale-2",
      })).rejects.toThrow(TASK_COLLAB_CONFLICT_MARK);
    } finally {
      h.db.close();
    }
  });

  it("only the card's own user reviewer may sign; a partner reviewer or a foreign user id is refused", async () => {
    const h = await harness();
    try {
      await seedCard(h, "t-mine", { reviewer: user, delivery: true });
      await seedCard(h, "t-theirs", { reviewer: { kind: "partner", id: "reviewer-b", displayName: "验收伙伴乙" }, delivery: true });
      const items = [{ criterionId: "crit-total", decision: "pass" as const, reason: "核对一致", evidenceRefs: ["r"] }, { criterionId: "crit-details", decision: "pass" as const, reason: "核对一致", evidenceRefs: ["r"] }];
      // A partner-reviewed card refuses the user verdict outright (at its CURRENT revision, so
      // the refusal is the reviewer gate, not a stale-revision conflict).
      const theirsRevision = (await h.tasks.getCollaboration("t-theirs"))!.revision;
      await expect(h.taskService.applyUserVerdictByUser({ taskId: "t-theirs", expectedRevision: theirsRevision, operationId: "v1", items }))
        .rejects.toThrow(/非本人不能代签/);
      // A foreign "user" actor cannot sign even on the user-reviewed card (service level).
      const revision = (await h.tasks.getCollaboration("t-mine"))!.revision;
      await expect(h.taskService.applyUserVerdict({
        taskId: "t-mine", actor: { kind: "user", id: "someone-else", displayName: "别人" },
        expectedRevision: revision, operationId: "v2", requestDigest: digest("v2"), items,
      })).rejects.toThrow(/非本人不能代签/);
      // The trusted entry (owner id) goes through and its verdict lands on the checklist.
      await expect(h.taskService.applyUserVerdictByUser({ taskId: "t-mine", expectedRevision: revision, operationId: "v3", items }))
        .resolves.toMatchObject({ status: "pass" });
      const checklist = (await h.taskService.collaborationDetail("t-mine"))!.checklist;
      expect(checklist.every((item) => item.decision === "pass")).toBe(true);
    } finally {
      h.db.close();
    }
  });

  it("a re-delivery after the person's reject asks them again: the stale verdict pointer clears with the new delivery, and the round-2 pass settles", async () => {
    const h = await harness();
    try {
      await seedCard(h, "t-again", { reviewer: user });
      const deliverRound = async (round: number): Promise<void> => {
        const card = (await h.tasks.getCollaboration("t-again"))!;
        await h.taskService.recordCollaborationDelivery({
          taskId: "t-again", expectedRevision: card.revision, actor: actor,
          operationId: `deliver:${round}`, requestDigest: digest(`deliver:${round}`),
          items: [{ purpose: "对账单", ref: `report-${round}.md`, text: `第 ${round} 轮对账结果` }],
        });
        await h.taskService.requestCollaborationReview({
          taskId: "t-again", actor: actor,
          operationId: `review:${round}`, requestDigest: digest(`review:${round}`), payload,
        });
      };
      await deliverRound(1);
      expect((await h.taskService.collaborationDetail("t-again"))!.summary).toMatchObject({ phase: "review", needsMe: true });

      // 第一轮：本人退回（含理由与证据）。
      const revision1 = (await h.tasks.getCollaboration("t-again"))!.revision;
      await h.taskService.applyUserVerdictByUser({
        taskId: "t-again", expectedRevision: revision1, operationId: "verdict-reject",
        items: [
          { criterionId: "crit-total", decision: "reject", reason: "总额多计退款", evidenceRefs: ["ledger.csv"] },
          { criterionId: "crit-details", decision: "reject", reason: "明细缺失", evidenceRefs: ["ledger.csv"] },
        ],
      });
      const afterReject = (await h.taskService.collaborationDetail("t-again"))!;
      expect(afterReject.card.phase).toBe("execute");
      expect(afterReject.summary.needsMe).toBe(false);

      // 重交：新交付落地后，上一轮的验收指针不得再压住「需要你处理」。
      await deliverRound(2);
      const afterRedelivery = (await h.taskService.collaborationDetail("t-again"))!;
      expect(afterRedelivery.card.phase).toBe("review");
      expect(afterRedelivery.summary.deliveryCount).toBe(2);
      expect(afterRedelivery.summary.needsMe, "重交后必须再次轮到本人验收").toBe(true);

      // 第二轮通过后，结算门核验的正是当前交付上的验收结论。
      const revision2 = (await h.tasks.getCollaboration("t-again"))!.revision;
      await h.taskService.applyUserVerdictByUser({
        taskId: "t-again", expectedRevision: revision2, operationId: "verdict-pass",
        items: [
          { criterionId: "crit-total", decision: "pass", reason: "重交后一致", evidenceRefs: ["ledger.csv"] },
          { criterionId: "crit-details", decision: "pass", reason: "两条齐全", evidenceRefs: ["ledger.csv"] },
        ],
      });
      await h.taskService.settleCollaborationByUser({
        taskId: "t-again", expectedRevision: (await h.tasks.getCollaboration("t-again"))!.revision,
        operationId: "settle-round2", completedNote: "两轮验收通过。",
      });
      const settled = (await h.tasks.get("t-again"))!;
      expect(settled.status).toBe("done");
    } finally {
      h.db.close();
    }
  });
});
