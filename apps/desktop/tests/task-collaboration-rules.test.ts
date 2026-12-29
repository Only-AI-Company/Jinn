import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { DomainChanges } from "../src/main/domain/domainChanges";
import { TaskService } from "../src/main/domain/taskService";
import { openJinnDatabase, type JinnDatabase } from "../src/main/storage/database";
import { TaskRepository } from "../src/main/storage/taskRepository";
import type {
  CollaborationCriteria,
  CollaborationEventPayloadInput,
  CollaborationRoles,
  CollaborationSubject,
  TaskUpsertInput,
} from "../src/shared/domain";

/**
 * The collaboration rules and every completion door (C02, architecture §2.1/§3.1 + Owner rulings
 * 2026-12-22): the handover gate, the first-version role matrix, the ordinary door's limits on a
 * collaborated task, autonomy exclusivity, one settle transaction, subtask invalidation, and
 * same-transaction card deletion.
 */

const actor: CollaborationSubject = { kind: "agent", id: "main-agent", displayName: "主 Agent" };
const partnerA: CollaborationSubject = { kind: "partner", id: "partner-a", displayName: "执行伙伴" };
const partnerB: CollaborationSubject = { kind: "partner", id: "partner-b", displayName: "验收伙伴" };
const owner: CollaborationSubject = { kind: "user", id: "owner", displayName: "Owner" };

const criteria = (): CollaborationCriteria => ({
  schemaVersion: 1,
  items: [
    { id: "crit-1", text: "只统计已支付且未退款记录" },
    { id: "crit-2", text: "给出可复算的两条明细" },
  ],
});
const roles = (over: Partial<CollaborationRoles> = {}): CollaborationRoles => ({
  schemaVersion: 1,
  proposer: null,
  registeredBy: actor,
  planner: null,
  executor: partnerA,
  reviewer: partnerB,
  ...over,
});
const payload = (fields: unknown = { note: "样本" }): CollaborationEventPayloadInput => ({ schemaVersion: 1, fields: fields });
const digest = (key: string): string => `digest:${key}`;

async function fresh(): Promise<{
  db: JinnDatabase;
  repo: TaskRepository;
  service: TaskService;
}> {
  const db = await openJinnDatabase(":memory:");
  const repo = new TaskRepository(db.client);
  const runs = {
    attachTaskToActiveRun: async (): Promise<boolean> => false,
    hasLiveRunForTask: async (): Promise<boolean> => false,
  };
  return { db, repo, service: new TaskService(repo, new DomainChanges(), runs) };
}

async function seededTask(repo: TaskRepository, taskId = "t-1", patch: Partial<TaskUpsertInput> = {}): Promise<void> {
  await repo.upsert({ id: taskId, title: `任务 ${taskId}`, ...patch });
}

async function currentRevision(repo: TaskRepository, taskId: string): Promise<number> {
  return (await repo.getCollaboration(taskId))!.revision;
}

async function arrange(repo: TaskRepository, service: TaskService, taskId = "t-1"): Promise<void> {
  await service.arrangeCollaboration({
    taskId,
    proposer: null,
    registeredBy: actor,
    planner: null,
    executor: partnerA,
    reviewer: partnerB,
    criteria: criteria(),
    operationId: `arrange:${taskId}`,
    requestDigest: digest(`arrange:${taskId}`),
    payload: payload({ originalCriteria: "原文标准" }),
  });
  void repo;
}

/** Drives an arranged card from start to a passing verdict by the card's own reviewer. */
async function driveToVerdictFrom(
  repo: TaskRepository,
  service: TaskService,
  taskId = "t-1",
  verdictActor: CollaborationSubject = partnerB,
): Promise<void> {
  await service.startCollaboration({
    taskId, actor, operationId: `start:${taskId}`, requestDigest: digest(`start:${taskId}`),
    payload: payload({ authorizedBoundaries: ["~/proj"], reworkLimit: 3 }),
  });
  const round = randomUUID().slice(0, 6);
  const jobId = `job-${taskId}-${round}`;
  await repo.beginCollaborationDispatch({
    taskId, jobId, expectedRevision: await currentRevision(repo, taskId), actor,
    operationId: `dispatch:${jobId}`, requestDigest: digest(`dispatch:${jobId}`), payload: payload(),
  });
  const dispatchEvent = await repo.findDispatchEventByJob(jobId);
  await repo.recordCollaborationReceipt({
    taskId, jobId, expectedRevision: await currentRevision(repo, taskId), relatedEventId: dispatchEvent!.id,
    actor: partnerA, operationId: `receipt:${jobId}`, requestDigest: digest(`receipt:${jobId}`),
    payload: payload({ status: "completed" }),
  });
  await repo.appendCollaborationEvent({
    taskId, expectedRevision: await currentRevision(repo, taskId), kind: "delivery", actor: partnerA,
    operationId: `delivery:${round}`, requestDigest: digest(`delivery:${round}`), payload: payload(),
    snapshotPatch: { deliveryEventId: "self" },
  });
  await repo.appendCollaborationEvent({
    taskId, expectedRevision: await currentRevision(repo, taskId), kind: "verdict", actor: verdictActor,
    operationId: `verdict:${round}`, requestDigest: digest(`verdict:${round}`),
    payload: payload({ items: criteria().items.map((c) => ({ criterionId: c.id, decision: "pass" })) }),
    relatedEventId: (await repo.getCollaboration(taskId))!.deliveryEventId!,
    snapshotPatch: { verdictEventId: "self" },
  });
}

/** Drives a card from arrange to a passing verdict by the card's own reviewer. */
async function driveToVerdict(repo: TaskRepository, service: TaskService, taskId = "t-1"): Promise<void> {
  await arrange(repo, service, taskId);
  await driveToVerdictFrom(repo, service, taskId);
}

describe("collaboration rules and completion doors (C02)", () => {
  it("hands an idle pending task over, keeps an unknown proposer null, and projects the criteria", async () => {
    const { db, repo, service } = await fresh();
    try {
      await seededTask(repo);
      const card = await service.arrangeCollaboration({
        taskId: "t-1", proposer: null, registeredBy: actor, planner: null,
        executor: partnerA, reviewer: partnerB, criteria: criteria(),
        operationId: "arrange:t-1", requestDigest: digest("arrange:t-1"), payload: payload({ originalCriteria: "原表必须不动" }),
      });
      expect(card.phase).toBe("plan");
      expect(card.hold).toBe("none");
      expect(card.roles.proposer).toBeNull();
      const task = await repo.get("t-1")!;
      expect(task!.acceptanceCriteria).toBe("- [crit-1] 只统计已支付且未退款记录\n- [crit-2] 给出可复算的两条明细");
    } finally {
      db.close();
    }
  });

  it("refuses the handover for a task that is not idle: wrong status or an old job link", async () => {
    const { db, repo, service } = await fresh();
    try {
      await seededTask(repo, "t-run", { status: "blocked" });
      await expect(service.arrangeCollaboration({
        taskId: "t-run", proposer: null, registeredBy: actor, planner: null,
        executor: partnerA, reviewer: partnerB, criteria: criteria(),
        operationId: "arrange:t-run", requestDigest: "d", payload: payload(),
      })).rejects.toThrow("空闲待处理");

      await seededTask(repo, "t-old", { partnerJobId: "job-legacy" });
      await expect(service.arrangeCollaboration({
        taskId: "t-old", proposer: null, registeredBy: actor, planner: null,
        executor: partnerA, reviewer: partnerB, criteria: criteria(),
        operationId: "arrange:t-old", requestDigest: "d", payload: payload(),
      })).rejects.toThrow("伙伴作业");
    } finally {
      db.close();
    }
  });

  it("enforces the first-version role matrix, including alias-proof independent review", async () => {
    const { db, repo, service } = await fresh();
    try {
      await seededTask(repo);
      const base = {
        taskId: "t-1", proposer: null, registeredBy: actor, planner: null,
        executor: partnerA, reviewer: partnerB,
        criteria: criteria(), operationId: "arrange:x", requestDigest: "d", payload: payload(),
      };
      await expect(service.arrangeCollaboration({ ...base, executor: actor, reviewer: partnerB })).rejects.toThrow("仅允许伙伴执行");
      await expect(service.arrangeCollaboration({ ...base, executor: partnerA, reviewer: actor })).rejects.toThrow("另一伙伴或用户");
      await expect(service.arrangeCollaboration({ ...base, executor: partnerA, reviewer: partnerA })).rejects.toThrow("不能验收本人产出");
      const aliased: CollaborationSubject = { ...partnerB, id: "partner-b-alias", sourceFingerprint: partnerA.sourceFingerprint ?? "fp-a" };
      const executorFingerprinted: CollaborationSubject = { ...partnerA, sourceFingerprint: "fp-a" };
      await expect(service.arrangeCollaboration({ ...base, executor: executorFingerprinted, reviewer: aliased })).rejects.toThrow("别名");
      // The user may review a partner's work; the main Agent may plan it.
      await service.arrangeCollaboration({
        ...base, planner: actor, reviewer: owner, operationId: "arrange:ok", requestDigest: digest("arrange:ok"),
      });
    } finally {
      db.close();
    }
  });

  it("keeps the ordinary door open for checkpoints but closed for collaboration-owned fields", async () => {
    const { db, repo, service } = await fresh();
    try {
      await seededTask(repo);
      await arrange(repo, service);
      await expect(service.upsertTask({ id: "t-1", status: "waiting" })).rejects.toThrow("手写 waiting");
      await expect(service.upsertTask({ id: "t-1", status: "done" })).rejects.toThrow("验收结算");
      await expect(service.upsertTask({ id: "t-1", partnerJobId: "job-x" })).rejects.toThrow("partnerJobId");
      await expect(service.upsertTask({ id: "t-1", acceptanceCriteria: "改标准" })).rejects.toThrow("只读投影");
      await expect(service.upsertTask({ id: "t-1", goalId: "g-other" })).rejects.toThrow("移动目标");
      await expect(service.upsertTask({ id: "t-1", threadId: "th-other" })).rejects.toThrow("移动对话");
      // Checkpoints and priority still flow.
      await service.upsertTask({ id: "t-1", progressSummary: "已核对一半", nextAction: "继续", priority: 1 });
      const task = (await repo.get("t-1"))!;
      expect(task.progressSummary).toBe("已核对一半");
      expect(task.priority).toBe(1);

      // The ordinary task keeps its exact old behavior.
      await seededTask(repo, "t-plain");
      await service.upsertTask({ id: "t-plain", status: "waiting", partnerJobId: "job-y", acceptanceCriteria: "旧门可写" });
      expect((await repo.get("t-plain"))!.status).toBe("waiting");
    } finally {
      db.close();
    }
  });

  it("starts the card once, records the boundary payload, and refuses starts while held", async () => {
    const { db, repo, service } = await fresh();
    try {
      await seededTask(repo);
      await arrange(repo, service);
      const startEvent = await service.startCollaboration({
        taskId: "t-1", actor, operationId: "start:t-1", requestDigest: digest("start:t-1"),
        payload: payload({ authorizedBoundaries: ["~/proj"], reworkLimit: 3 }),
      });
      expect(startEvent.payload.fields).toEqual({ authorizedBoundaries: ["~/proj"], reworkLimit: 3 });
      const card = await repo.getCollaboration("t-1");
      expect(card).toMatchObject({ phase: "execute", startedEventId: startEvent.id });
      await expect(service.startCollaboration({
        taskId: "t-1", actor, operationId: "start:again", requestDigest: "d", payload: payload(),
      })).rejects.toThrow("已经开始过");
      await service.pauseCollaboration({
        taskId: "t-1", actor, operationId: "pause:1", requestDigest: digest("pause:1"), payload: payload(), reason: "等补材料",
      });
      await expect(service.startCollaboration({
        taskId: "t-1", actor, operationId: "start:held", requestDigest: "d", payload: payload(),
      })).rejects.toThrow("暂停");
    } finally {
      db.close();
    }
  });

  it("bumps the definition on a criteria change, wipes the pointers, and leaves priority tweaks alone", async () => {
    const { db, repo, service } = await fresh();
    try {
      await seededTask(repo);
      await arrange(repo, service);
      const changed = await service.changeCollaborationDefinition({
        taskId: "t-1", actor, operationId: "change:1", requestDigest: digest("change:1"), payload: payload(),
        criteria: { schemaVersion: 1, items: [{ id: "crit-4", text: "只统计已支付" }, { id: "crit-3", text: "新明细" }] },
      });
      let card = await repo.getCollaboration("t-1");
      expect(card).toMatchObject({ definitionVersion: 2, deliveryEventId: null, verdictEventId: null });
      expect(changed.definitionVersion).toBe(2);
      expect((await repo.get("t-1"))!.acceptanceCriteria).toBe("- [crit-4] 只统计已支付\n- [crit-3] 新明细");
      // A priority tweak is an ordinary write and never invalidates the definition.
      await service.upsertTask({ id: "t-1", priority: 3 });
      card = await repo.getCollaboration("t-1");
      expect(card?.definitionVersion).toBe(2);
      // The replaced ids are gone; the kept id keeps its text binding.
      expect(card?.criteria.items.map((item) => item.id)).toEqual(["crit-4", "crit-3"]);
      // Text under a kept id is refused, exactly as under an original one.
      await expect(service.changeCollaborationDefinition({
        taskId: "t-1", actor, operationId: "change:retext", requestDigest: digest("change:retext"), payload: payload(),
        criteria: { schemaVersion: 1, items: [{ id: "crit-4", text: "换文字" }, { id: "crit-3", text: "新明细" }] },
      })).rejects.toThrow("换新 ID");
    } finally {
      db.close();
    }
  });

  it("pauses and resumes through the hold, refusing repeats on either side", async () => {
    const { db, repo, service } = await fresh();
    try {
      await seededTask(repo);
      await arrange(repo, service);
      await service.pauseCollaboration({
        taskId: "t-1", actor, operationId: "pause", requestDigest: digest("pause"), payload: payload(), reason: "等授权",
      });
      expect(await repo.getCollaboration("t-1")).toMatchObject({ hold: "paused", holdReason: "等授权" });
      await expect(service.pauseCollaboration({
        taskId: "t-1", actor, operationId: "pause:2", requestDigest: "d", payload: payload(),
      })).rejects.toThrow("重复暂停");
      await service.resumeCollaboration({
        taskId: "t-1", actor, operationId: "resume", requestDigest: digest("resume"), payload: payload(),
      });
      expect(await repo.getCollaboration("t-1")).toMatchObject({ hold: "none", holdReason: null });
      await expect(service.resumeCollaboration({
        taskId: "t-1", actor, operationId: "resume:2", requestDigest: "d", payload: payload(),
      })).rejects.toThrow("无需恢复");
    } finally {
      db.close();
    }
  });

  it("settles only through the dedicated door: the verdict must be the reviewer's and pass every criterion", async () => {
    const { db, repo, service } = await fresh();
    try {
      await seededTask(repo);
      await arrange(repo, service);
      // The ordinary completion door refuses a collaborated task even in its idle pending state —
      // the SQL-level exclusion, not a status accident.
      await expect(service.completeCurrentTask("t-1", "th-x", "直接完成")).rejects.toThrow("唯一正在执行");
      await driveToVerdictFrom(repo, service, "t-1");
      const settled = await service.settleCollaboration({
        taskId: "t-1", actor, operationId: "settle:t-1", requestDigest: digest("settle:t-1"),
        payload: payload({ note: "依据原件核对" }), completedNote: "汇总 160，两条明细已核对原件。",
      });
      expect(settled.outcome).toBe("appended");
      expect(settled.task.status).toBe("done");
      expect(settled.task.completedBy).toBe("agent");
      expect(await repo.getCollaboration("t-1")).toMatchObject({ phase: "settle" });

      // The ordinary door stays closed after the settle too.
      await expect(service.upsertTask({ id: "t-1", status: "done" })).rejects.toThrow("验收结算");

      // Idempotent replay returns the same closing event; a different key on a settled card refuses.
      const replay = await service.settleCollaboration({
        taskId: "t-1", actor, operationId: "settle:t-1", requestDigest: digest("settle:t-1"),
        payload: payload(), completedNote: "汇总 160，两条明细已核对原件。",
      });
      expect(replay.outcome).toBe("duplicate");
      await expect(service.settleCollaboration({
        taskId: "t-1", actor, operationId: "settle:again", requestDigest: "d", payload: payload(), completedNote: "再结一次",
      })).rejects.toThrow("终态");
    } finally {
      db.close();
    }
  });

  it("refuses the settle for every incomplete card state", async () => {
    const { db, repo, service } = await fresh();
    try {
      // No delivery, no verdict yet.
      await seededTask(repo);
      await arrange(repo, service);
      const settleInput = {
        taskId: "t-1", actor, operationId: "settle:x", requestDigest: digest("settle:x"),
        payload: payload(), completedNote: "说明",
      };
      await expect(service.settleCollaboration(settleInput)).rejects.toThrow("没有有效交付");
      await service.startCollaboration({
        taskId: "t-1", actor, operationId: "start", requestDigest: digest("start"),
        payload: payload({ authorizedBoundaries: [], reworkLimit: 3 }),
      });
      await expect(service.settleCollaboration(settleInput)).rejects.toThrow("没有有效交付");

      // Held or occupied cards refuse.
      await service.pauseCollaboration({
        taskId: "t-1", actor, operationId: "pause", requestDigest: digest("pause"), payload: payload(), reason: "r",
      });
      await expect(service.settleCollaboration(settleInput)).rejects.toThrow("暂停");
      await service.resumeCollaboration({ taskId: "t-1", actor, operationId: "resume", requestDigest: digest("resume"), payload: payload() });

      const jobId = "job-held";
      await repo.beginCollaborationDispatch({
        taskId: "t-1", jobId, expectedRevision: await currentRevision(repo, "t-1"), actor,
        operationId: `dispatch:${jobId}`, requestDigest: digest(`dispatch:${jobId}`), payload: payload(),
      });
      await expect(service.settleCollaboration(settleInput)).rejects.toThrow("在途委派");
    } finally {
      db.close();
    }
  });

  it("accepts only the card's own reviewer's all-pass verdict and finished children", async () => {
    const { db, repo, service } = await fresh();
    try {
      await seededTask(repo);
      await arrange(repo, service);
      await service.startCollaboration({
        taskId: "t-1", actor, operationId: "start", requestDigest: digest("start"),
        payload: payload({ authorizedBoundaries: [], reworkLimit: 3 }),
      });
      const revisionOf = () => currentRevision(repo, "t-1");
      await repo.appendCollaborationEvent({
        taskId: "t-1", expectedRevision: await revisionOf(), kind: "delivery", actor: partnerA,
        operationId: "delivery:1", requestDigest: digest("delivery:1"), payload: payload(),
        snapshotPatch: { deliveryEventId: "self" },
      });
      const verdictInput = async (verdictActor: CollaborationSubject, operationId: string, items: unknown) => ({
        taskId: "t-1", expectedRevision: await revisionOf(), kind: "verdict" as const, actor: verdictActor,
        operationId, requestDigest: digest(operationId),
        payload: { schemaVersion: 1 as const, fields: items },
        relatedEventId: (await repo.getCollaboration("t-1"))!.deliveryEventId!,
        snapshotPatch: { verdictEventId: "self" as const },
      });
      const settleInput = {
        taskId: "t-1", actor, operationId: "settle:x", requestDigest: digest("settle:x"),
        payload: payload(), completedNote: "说明",
      };
      // Writing a verdict is not gated by identity; the settle refuses anyone but the card's reviewer.
      await repo.appendCollaborationEvent(await verdictInput(actor, "verdict:wrong-actor", {
        items: criteria().items.map((c) => ({ criterionId: c.id, decision: "pass" })),
      }));
      await expect(service.settleCollaboration(settleInput)).rejects.toThrow("出具者");
      // The reviewer's partial verdict stores, but the settle refuses the missing criterion.
      await repo.appendCollaborationEvent(await verdictInput(partnerB, "verdict:partial", {
        items: [{ criterionId: "crit-1", decision: "pass" }],
      }));
      await expect(service.settleCollaboration(settleInput)).rejects.toThrow("缺少标准");
      // With the reviewer's all-pass verdict in place, a cancelled or open child still blocks.
      // Attaching the child invalidates the pointers first, so the chain is re-issued on top of it.
      await service.upsertTask({ id: "t-child", title: "补充明细", parentTaskId: "t-1", status: "cancelled" });
      await expect(service.settleCollaboration(settleInput)).rejects.toThrow("没有有效交付");
      await repo.appendCollaborationEvent({
        taskId: "t-1", expectedRevision: await revisionOf(), kind: "delivery", actor: partnerA,
        operationId: "delivery:2", requestDigest: digest("delivery:2"), payload: payload(),
        snapshotPatch: { deliveryEventId: "self" },
      });
      await repo.appendCollaborationEvent(await verdictInput(partnerB, "verdict:all", {
        items: criteria().items.map((c) => ({ criterionId: c.id, decision: "pass" })),
      }));
      await expect(service.settleCollaboration(settleInput)).rejects.toThrow("子成果未完成");
      await service.upsertTask({ id: "t-child", status: "pending" });
      // Reopening the child invalidated the pointers again; after the chain is re-issued the
      // children gate still refuses, proving it stands on its own.
      await expect(service.settleCollaboration(settleInput)).rejects.toThrow("没有有效交付");
      await repo.appendCollaborationEvent({
        taskId: "t-1", expectedRevision: await revisionOf(), kind: "delivery", actor: partnerA,
        operationId: "delivery:3", requestDigest: digest("delivery:3"), payload: payload(),
        snapshotPatch: { deliveryEventId: "self" },
      });
      await repo.appendCollaborationEvent(await verdictInput(partnerB, "verdict:all-2", {
        items: criteria().items.map((c) => ({ criterionId: c.id, decision: "pass" })),
      }));
      await expect(service.settleCollaboration(settleInput)).rejects.toThrow("子成果未完成");
    } finally {
      db.close();
    }
  });

  it("reassigns only without an in-flight job: an executor swap re-delivers, a reviewer swap re-verifies", async () => {
    const { db, repo, service } = await fresh();
    try {
      await seededTask(repo);
      await driveToVerdict(repo, service, "t-1");
      // Occupied cards refuse reassignment.
      const jobId = "job-r";
      await repo.beginCollaborationDispatch({
        taskId: "t-1", jobId, expectedRevision: await currentRevision(repo, "t-1"), actor,
        operationId: `dispatch:${jobId}`, requestDigest: digest(`dispatch:${jobId}`), payload: payload(),
      });
      await expect(service.reassignCollaboration({
        taskId: "t-1", actor, operationId: "reassign:x", requestDigest: "d", payload: payload(), reviewer: owner,
      })).rejects.toThrow("在途");
      const dispatchEvent = await repo.findDispatchEventByJob(jobId);
      await repo.recordCollaborationReceipt({
        taskId: "t-1", jobId, expectedRevision: await currentRevision(repo, "t-1"), relatedEventId: dispatchEvent!.id,
        actor: partnerA, operationId: `receipt:${jobId}`, requestDigest: digest(`receipt:${jobId}`), payload: payload(),
      });
      const before = await repo.getCollaboration("t-1");
      const reassigned = await service.reassignCollaboration({
        taskId: "t-1", actor, operationId: "reassign:1", requestDigest: digest("reassign:1"), payload: payload(),
        reviewer: owner,
      });
      const card = await repo.getCollaboration("t-1");
      expect(card?.roles.reviewer?.id).toBe("owner");
      expect(card?.verdictEventId).toBeNull();
      expect(card?.deliveryEventId).toBe(before?.deliveryEventId);
      expect(reassigned.kind).toBe("change");
      // An executor swap wipes both pointers.
      await service.reassignCollaboration({
        taskId: "t-1", actor, operationId: "reassign:2", requestDigest: digest("reassign:2"), payload: payload(),
        executor: { kind: "partner", id: "partner-c", displayName: "替补执行" },
      });
      expect(await repo.getCollaboration("t-1")).toMatchObject({ deliveryEventId: null, verdictEventId: null });
    } finally {
      db.close();
    }
  });

  it("reopens a finished or cancelled card with a bumped definition and cleared pointers", async () => {
    const { db, repo, service } = await fresh();
    try {
      await seededTask(repo);
      await driveToVerdict(repo, service, "t-1");
      await service.settleCollaboration({
        taskId: "t-1", actor, operationId: "settle", requestDigest: digest("settle"),
        payload: payload(), completedNote: "完成",
      });
      await service.reopenCollaboration({
        taskId: "t-1", actor, taskActor: "user", operationId: "reopen:1", requestDigest: digest("reopen:1"), payload: payload(),
      });
      expect(await repo.getCollaboration("t-1")).toMatchObject({
        phase: "plan", startedEventId: null, deliveryEventId: null, verdictEventId: null,
      });
      expect((await repo.getCollaboration("t-1"))!.definitionVersion).toBeGreaterThan(1);
      expect((await repo.get("t-1"))!.status).toBe("pending");
    } finally {
      db.close();
    }
  });

  it("invalidates collaborating ancestors when a subtask is added, cancelled or reopened — reopening a finished card first", async () => {
    const { db, repo, service } = await fresh();
    try {
      await seededTask(repo);
      await driveToVerdict(repo, service, "t-1");
      await service.settleCollaboration({
        taskId: "t-1", actor, operationId: "settle", requestDigest: digest("settle"), payload: payload(), completedNote: "完成",
      });
      expect((await repo.get("t-1"))!.status).toBe("done");
      // Adding a child outcome invalidates the finished card: reopened first, then wiped pointers.
      await service.upsertTask({ id: "t-child", title: "补充明细", parentTaskId: "t-1" });
      const card = await repo.getCollaboration("t-1");
      expect((await repo.get("t-1"))!.status).toBe("pending");
      expect(card?.deliveryEventId).toBeNull();
      expect(card?.verdictEventId).toBeNull();
      expect(card?.definitionVersion).toBeGreaterThan(1);

      // Cancelling a child invalidates again; so does reopening it.
      const revisionAfterAdd = card!.revision;
      await service.upsertTask({ id: "t-child", status: "cancelled" });
      expect((await repo.getCollaboration("t-1"))!.revision).toBeGreaterThan(revisionAfterAdd);
      const revisionAfterCancel = (await repo.getCollaboration("t-1"))!.revision;
      await service.upsertTask({ id: "t-child", status: "pending" });
      expect((await repo.getCollaboration("t-1"))!.revision).toBeGreaterThan(revisionAfterCancel);
    } finally {
      db.close();
    }
  });

  it("refuses cyclic, self and cross-goal subtask links", async () => {
    const { db, repo, service } = await fresh();
    try {
      await seededTask(repo, "t-a", { goalId: "g-1" });
      await seededTask(repo, "t-b", { goalId: "g-1" });
      await service.upsertTask({ id: "t-a", parentTaskId: "t-b" });
      await expect(service.upsertTask({ id: "t-b", parentTaskId: "t-a" })).rejects.toThrow("环");
      await expect(service.upsertTask({ id: "t-a", parentTaskId: "t-a" })).rejects.toThrow("自己");
      await seededTask(repo, "t-c", { goalId: "g-2" });
      await expect(service.upsertTask({ id: "t-c", parentTaskId: "t-a" })).rejects.toThrow("跨目标");
      await expect(service.upsertTask({ id: "t-new", parentTaskId: "t-missing" })).rejects.toThrow("不存在");
    } finally {
      db.close();
    }
  });

  it("deletes a collaborated card and its history in the same transaction as the task rows", async () => {
    const { db, repo, service } = await fresh();
    try {
      await seededTask(repo);
      await driveToVerdict(repo, service, "t-1");
      await service.settleCollaboration({
        taskId: "t-1", actor, operationId: "settle", requestDigest: digest("settle"), payload: payload(), completedNote: "完成",
      });
      const impact = await service.getTaskDeleteImpact("t-1");
      expect(impact?.collaboration).toMatchObject({ hold: "none", activeJobId: null });
      expect(impact?.canDelete).toBe(true);
      expect(await service.removeTask("t-1", { confirmed: true })).toBe(true);
      expect(await repo.get("t-1")).toBeNull();
      expect(await repo.getCollaboration("t-1")).toBeNull();
      expect(await repo.listCollaborationEvents("t-1")).toMatchObject({ total: 0 });
      expect(await repo.findCollaborationOrphans()).toEqual({ eventsWithoutSnapshot: [], snapshotsWithoutTask: [] });

      // A card held for reconciliation refuses deletion, in preview and in fact.
      await seededTask(repo, "t-held");
      await arrange(repo, service, "t-held");
      const heldImpactInput = { confirmed: true } as const;
      const raw = db.client;
      await raw.execute(
        "UPDATE task_collaboration SET hold = 'reconcile', hold_reason = '退出超时未核对' WHERE task_id = 't-held'",
      );
      const heldImpact = await service.getTaskDeleteImpact("t-held");
      expect(heldImpact?.canDelete).toBe(false);
      expect(heldImpact?.reason).toContain("待核对");
      await expect(service.removeTask("t-held", heldImpactInput)).rejects.toThrow("待核对");
      expect(await repo.get("t-held")).not.toBeNull();

      // An occupied card refuses too.
      await seededTask(repo, "t-occ");
      await arrange(repo, service, "t-occ");
      await repo.beginCollaborationDispatch({
        taskId: "t-occ", jobId: "job-occ", expectedRevision: await currentRevision(repo, "t-occ"), actor,
        operationId: "dispatch:occ", requestDigest: digest("dispatch:occ"), payload: payload(),
      });
      await expect(service.removeTask("t-occ", { confirmed: true })).rejects.toThrow("在途委派");
    } finally {
      db.close();
    }
  });

  it("settle verifies the delivery/verdict chain versions, linkage and the reviewer's fingerprint", async () => {
    const { db, repo, service } = await fresh();
    try {
      const fingerprintedReviewer: CollaborationSubject = { kind: "partner", id: "partner-b", displayName: "验收伙伴", sourceFingerprint: "fp-reviewer" };
      await seededTask(repo);
      await service.arrangeCollaboration({
        taskId: "t-1", proposer: null, registeredBy: actor, planner: null,
        executor: { ...partnerA, sourceFingerprint: "fp-executor" }, reviewer: fingerprintedReviewer,
        criteria: criteria(), operationId: "arrange:fp", requestDigest: digest("arrange:fp"), payload: payload(),
      });
      await driveToVerdictFrom(repo, service, "t-1", fingerprintedReviewer);
      // The happy path passes with matching fingerprints.
      await service.settleCollaboration({
        taskId: "t-1", actor, operationId: "settle:ok", requestDigest: digest("settle:ok"),
        payload: payload(), completedNote: "完成",
      });
      await service.reopenCollaboration({
        taskId: "t-1", actor, taskActor: "user", operationId: "reopen:fp", requestDigest: digest("reopen:fp"), payload: payload(),
      });
      const updateEvent = (set: string, where: string): unknown =>
        db.client.execute({ sql: `UPDATE task_collaboration_events SET ${set} WHERE ${where}`, args: [] });

      // A tampered verdict version refuses the settle.
      await driveToVerdictFrom(repo, service, "t-1", fingerprintedReviewer);
      await updateEvent("definition_version = '99'", "kind = 'verdict' AND task_id = 't-1'");
      await expect(service.settleCollaboration({
        taskId: "t-1", actor, operationId: "settle:v", requestDigest: digest("settle:v"), payload: payload(), completedNote: "n",
      })).rejects.toThrow("定义版本");
      await db.client.execute({ sql: "UPDATE task_collaboration_events SET definition_version = (SELECT definition_version FROM task_collaboration WHERE task_id = 't-1') WHERE kind = 'verdict' AND task_id = 't-1'", args: [] });

      // A verdict that does not point at the current delivery refuses.
      await updateEvent("related_event_id = 'tce-elsewhere'", "kind = 'verdict' AND task_id = 't-1'");
      await expect(service.settleCollaboration({
        taskId: "t-1", actor, operationId: "settle:l", requestDigest: digest("settle:l"), payload: payload(), completedNote: "n",
      })).rejects.toThrow("指向");
      await updateEvent("related_event_id = (SELECT id FROM task_collaboration_events WHERE kind = 'delivery' AND task_id = 't-1' ORDER BY seq DESC LIMIT 1)", "kind = 'verdict' AND task_id = 't-1'");

      // A tampered delivery version refuses.
      await updateEvent("definition_version = '99'", "kind = 'delivery' AND task_id = 't-1'");
      await expect(service.settleCollaboration({
        taskId: "t-1", actor, operationId: "settle:d", requestDigest: digest("settle:d"), payload: payload(), completedNote: "n",
      })).rejects.toThrow("定义版本");
      await db.client.execute({ sql: "UPDATE task_collaboration_events SET definition_version = (SELECT definition_version FROM task_collaboration WHERE task_id = 't-1') WHERE kind = 'delivery' AND task_id = 't-1'", args: [] });

      // A verdict actor without the reviewer's fingerprint refuses.
      await db.client.execute({ sql: `UPDATE task_collaboration_events SET actor_json = '{"kind":"partner","id":"partner-b","displayName":"验收伙伴"}' WHERE kind = 'verdict' AND task_id = 't-1'`, args: [] });
      await expect(service.settleCollaboration({
        taskId: "t-1", actor, operationId: "settle:f", requestDigest: digest("settle:f"), payload: payload(), completedNote: "n",
      })).rejects.toThrow("来源身份");
      // And a mismatched fingerprint refuses too.
      await db.client.execute({ sql: `UPDATE task_collaboration_events SET actor_json = '{"kind":"partner","id":"partner-b","displayName":"验收伙伴","sourceFingerprint":"fp-other"}' WHERE kind = 'verdict' AND task_id = 't-1'`, args: [] });
      await expect(service.settleCollaboration({
        taskId: "t-1", actor, operationId: "settle:f2", requestDigest: digest("settle:f2"), payload: payload(), completedNote: "n",
      })).rejects.toThrow("来源身份");
    } finally {
      db.close();
    }
  });

  it("cancels and reopens a collaborated card atomically, refusing occupied or reconciled cards", async () => {
    const { db, repo, service } = await fresh();
    try {
      await seededTask(repo);
      await arrange(repo, service);
      await service.startCollaboration({
        taskId: "t-1", actor, operationId: "start", requestDigest: digest("start"),
        payload: payload({ authorizedBoundaries: [], reworkLimit: 3 }),
      });
      const revisionAfterStart = await currentRevision(repo, "t-1");
      await repo.beginCollaborationDispatch({
        taskId: "t-1", jobId: "job-c", expectedRevision: revisionAfterStart, actor,
        operationId: "dispatch:c", requestDigest: digest("dispatch:c"), payload: payload(),
      });
      await expect(service.upsertTask({ id: "t-1", status: "cancelled" })).rejects.toThrow("在途");
      const dispatchEvent = await repo.findDispatchEventByJob("job-c");
      await repo.recordCollaborationReceipt({
        taskId: "t-1", jobId: "job-c", expectedRevision: await currentRevision(repo, "t-1"), relatedEventId: dispatchEvent!.id,
        actor: partnerA, operationId: "receipt:c", requestDigest: digest("receipt:c"), payload: payload(),
      });
      // A card held for reconciliation refuses cancellation before anything else.
      await db.client.execute({ sql: "UPDATE task_collaboration SET hold = 'reconcile', hold_reason = '退出超时未核对' WHERE task_id = 't-1'", args: [] });
      await expect(service.upsertTask({ id: "t-1", status: "cancelled" })).rejects.toThrow("待核对");
      await db.client.execute({ sql: "UPDATE task_collaboration SET hold = 'none', hold_reason = NULL WHERE task_id = 't-1'", args: [] });
      const revisionBeforeCancel = await currentRevision(repo, "t-1");
      const cancelled = await service.upsertTask({ id: "t-1", status: "cancelled", completionNote: "用户取消" });
      expect(cancelled.status).toBe("cancelled");
      // The card closed in the same breath: one event, one revision bump, task row updated.
      expect(await currentRevision(repo, "t-1")).toBe(revisionBeforeCancel + 1);
      const events = await repo.listCollaborationEventsAscending("t-1");
      expect(events.items.at(-1)?.kind).toBe("close");
      await service.reopenCollaboration({
        taskId: "t-1", actor, taskActor: "user", operationId: "reopen:1", requestDigest: digest("reopen:1"), payload: payload(),
      });
      expect((await repo.get("t-1"))!.status).toBe("pending");
      expect((await repo.listCollaborationEventsAscending("t-1")).items.at(-1)?.kind).toBe("reopen");
    } finally {
      db.close();
    }
  });

  it("invalidates both the old and the new parent chain when a subtask moves", async () => {
    const { db, repo, service } = await fresh();
    try {
      await seededTask(repo, "t-a");
      await seededTask(repo, "t-b");
      await driveToVerdict(repo, service, "t-a");
      await driveToVerdict(repo, service, "t-b");
      const versionA = (await repo.getCollaboration("t-a"))!.definitionVersion;
      const versionB = (await repo.getCollaboration("t-b"))!.definitionVersion;
      // Attaching the child to t-a invalidates t-a once; t-a then re-issues a full chain, so its
      // conclusions are live again when the child moves away — that move must invalidate the OLD
      // chain (t-a) as well as the new one (t-b).
      await service.upsertTask({ id: "t-child", title: "子成果", parentTaskId: "t-a" });
      const revisionOf = async (taskId: string): Promise<number> => (await repo.getCollaboration(taskId))!.revision;
      await repo.appendCollaborationEvent({
        taskId: "t-a", expectedRevision: await revisionOf("t-a"), kind: "delivery", actor: partnerA,
        operationId: "delivery:a2", requestDigest: digest("delivery:a2"), payload: payload(),
        snapshotPatch: { deliveryEventId: "self" },
      });
      await repo.appendCollaborationEvent({
        taskId: "t-a", expectedRevision: await revisionOf("t-a"), kind: "verdict", actor: partnerB,
        operationId: "verdict:a2", requestDigest: digest("verdict:a2"),
        payload: payload({ items: criteria().items.map((c) => ({ criterionId: c.id, decision: "pass" })) }),
        relatedEventId: (await repo.getCollaboration("t-a"))!.deliveryEventId!,
        snapshotPatch: { verdictEventId: "self" },
      });
      expect((await repo.getCollaboration("t-a"))!.deliveryEventId).not.toBeNull();
      await service.upsertTask({ id: "t-child", parentTaskId: "t-b" });
      const cardA = await repo.getCollaboration("t-a");
      const cardB = await repo.getCollaboration("t-b");
      expect(cardA?.deliveryEventId).toBeNull();
      expect(cardA?.verdictEventId).toBeNull();
      expect(cardA?.definitionVersion).toBeGreaterThan(versionA + 1);
      expect(cardB?.deliveryEventId).toBeNull();
      expect(cardB?.definitionVersion).toBeGreaterThan(versionB);
    } finally {
      db.close();
    }
  });

  it("keeps definition changes behind the collaboration door with strict id discipline", async () => {
    const { db, repo, service } = await fresh();
    try {
      await seededTask(repo);
      await driveToVerdict(repo, service, "t-1");
      const versionBefore = (await repo.getCollaboration("t-1"))!.definitionVersion;
      // The ordinary door may not touch the need text either.
      await expect(service.upsertTask({ id: "t-1", title: "改名" })).rejects.toThrow("协作变更");
      await expect(service.upsertTask({ id: "t-1", description: "改描述" })).rejects.toThrow("协作变更");
      await expect(service.upsertTask({ id: "t-1", boundaries: "改边界" })).rejects.toThrow("协作变更");

      // Changing text under an old id is refused.
      await expect(service.changeCollaborationDefinition({
        taskId: "t-1", actor, operationId: "change:retext", requestDigest: digest("change:retext"), payload: payload(),
        criteria: { schemaVersion: 1, items: [{ id: "crit-1", text: "改了文字" }, { id: "crit-2", text: "给出可复算的两条明细" }] },
      })).rejects.toThrow("换新 ID");

      // Reordering only keeps the version and the pointers.
      const cardBefore = (await repo.getCollaboration("t-1"))!;
      await service.changeCollaborationDefinition({
        taskId: "t-1", actor, operationId: "change:reorder", requestDigest: digest("change:reorder"), payload: payload(),
        criteria: { schemaVersion: 1, items: [...cardBefore.criteria.items].reverse() },
      });
      expect((await repo.getCollaboration("t-1"))!.definitionVersion).toBe(versionBefore);
      expect((await repo.getCollaboration("t-1"))!.verdictEventId).toBe(cardBefore.verdictEventId);

      // Deleting an item bumps the version; the deleted id never comes back.
      await service.changeCollaborationDefinition({
        taskId: "t-1", actor, operationId: "change:drop", requestDigest: digest("change:drop"), payload: payload(),
        criteria: { schemaVersion: 1, items: [{ id: "crit-1", text: "只统计已支付且未退款记录" }] },
      });
      expect((await repo.getCollaboration("t-1"))!.definitionVersion).toBe(versionBefore + 1);
      expect((await repo.getCollaboration("t-1"))!.verdictEventId).toBeNull();
      await expect(service.changeCollaborationDefinition({
        taskId: "t-1", actor, operationId: "change:reuse", requestDigest: digest("change:reuse"), payload: payload(),
        criteria: { schemaVersion: 1, items: [{ id: "crit-1", text: "只统计已支付且未退款记录" }, { id: "crit-2", text: "给出可复算的两条明细" }] },
      })).rejects.toThrow("已删除");

      // Text changes via the door bump the version and land on the task row atomically.
      const changed = await service.changeCollaborationDefinition({
        taskId: "t-1", actor, operationId: "change:text", requestDigest: digest("change:text"), payload: payload(),
        title: "月报汇总（修订）", boundaries: "原表必须不动",
      });
      expect(changed.definitionVersion).toBe(versionBefore + 2);
      expect((await repo.get("t-1"))!.title).toBe("月报汇总（修订）");
      expect((await repo.get("t-1"))!.boundaries).toBe("原表必须不动");
    } finally {
      db.close();
    }
  });

  it("covers descendant collaboration cards in the delete preview and confirms non-terminal cards", async () => {
    const { db, repo, service } = await fresh();
    try {
      await seededTask(repo, "t-parent");
      await service.upsertTask({ id: "t-sub", title: "子卡任务", parentTaskId: "t-parent" });
      await arrange(repo, service, "t-sub");
      // A reconciled descendant card blocks the whole tree.
      await db.client.execute("UPDATE task_collaboration SET hold = 'reconcile', hold_reason = '未知结果' WHERE task_id = 't-sub'");
      const impact = await service.getTaskDeleteImpact("t-parent");
      expect(impact?.canDelete).toBe(false);
      expect(impact?.reason).toContain("待核对");

      // A non-terminal collaborated task requires explicit confirmation to delete.
      await db.client.execute("UPDATE task_collaboration SET hold = 'none', hold_reason = NULL WHERE task_id = 't-sub'");
      const impactOk = await service.getTaskDeleteImpact("t-parent");
      await expect(service.removeTask("t-parent", {})).rejects.toThrow("确认");
      expect(await service.removeTask("t-parent", { confirmed: true, cascadeChildren: true })).toBe(true);
      expect(await repo.getCollaboration("t-sub")).toBeNull();
      void impactOk;
    } finally {
      db.close();
    }
  });

  it("compares the full subject on reassignment and refuses terminal tasks for reassign and resume", async () => {
    const { db, repo, service } = await fresh();
    try {
      await seededTask(repo);
      await driveToVerdict(repo, service, "t-1");
      // Same id but a different fingerprint is a real change: the pointers are wiped.
      const cardBefore = (await repo.getCollaboration("t-1"))!;
      const reFingerprintedExecutor: CollaborationSubject = { kind: "partner", id: "partner-a", displayName: "执行伙伴", sourceFingerprint: "fp-other" };
      await service.reassignCollaboration({
        taskId: "t-1", actor, operationId: "reassign:fp", requestDigest: digest("reassign:fp"), payload: payload(),
        executor: reFingerprintedExecutor,
      });
      expect((await repo.getCollaboration("t-1"))!.deliveryEventId).toBeNull();
      expect((await repo.getCollaboration("t-1"))!.verdictEventId).toBeNull();
      void cardBefore;

      // Re-issue the chain on top of the reassignment, then settle to reach the terminal refusals.
      await repo.appendCollaborationEvent({
        taskId: "t-1", expectedRevision: await currentRevision(repo, "t-1"), kind: "delivery", actor: { ...partnerA, sourceFingerprint: "fp-other" },
        operationId: "delivery:fp", requestDigest: digest("delivery:fp"), payload: payload(),
        snapshotPatch: { deliveryEventId: "self" },
      });
      await repo.appendCollaborationEvent({
        taskId: "t-1", expectedRevision: await currentRevision(repo, "t-1"), kind: "verdict", actor: partnerB,
        operationId: "verdict:fp", requestDigest: digest("verdict:fp"),
        payload: payload({ items: criteria().items.map((c) => ({ criterionId: c.id, decision: "pass" })) }),
        relatedEventId: (await repo.getCollaboration("t-1"))!.deliveryEventId!,
        snapshotPatch: { verdictEventId: "self" },
      });
      await service.settleCollaboration({
        taskId: "t-1", actor, operationId: "settle:x", requestDigest: digest("settle:x"), payload: payload(), completedNote: "说明",
      });
      await expect(service.reassignCollaboration({
        taskId: "t-1", actor, operationId: "reassign:terminal", requestDigest: digest("reassign:terminal"), payload: payload(),
        reviewer: owner,
      })).rejects.toThrow("终态");
      await expect(service.resumeCollaboration({
        taskId: "t-1", actor, operationId: "resume:terminal", requestDigest: digest("resume:terminal"), payload: payload(),
      })).rejects.toThrow("终态");
    } finally {
      db.close();
    }
  });

  it("allows same-thread running task to upgrade atomically to arrange, and refuses cross-thread or job-linked running tasks", async () => {
    const db = await openJinnDatabase(":memory:");
    try {
      const repo = new TaskRepository(db.client);
      const runs = {
        attachTaskToActiveRun: async (): Promise<boolean> => false,
        hasLiveRunForTask: async (taskId: string): Promise<boolean> => {
          const res = await db.client.execute({
            sql: "SELECT 1 FROM run_telemetry WHERE task_id = ? AND status = 'running' LIMIT 1",
            args: [taskId],
          });
          return res.rows.length > 0;
        },
      };
      const service = new TaskService(repo, new DomainChanges(), runs);
      const now = new Date().toISOString();

      await seededTask(repo, "t-self", { status: "running", threadId: "th-self" });
      await db.client.execute({
        sql: `INSERT INTO run_telemetry (id, thread_id, partner_id, trigger_source, model_id, status, created_at, task_id)
              VALUES ('run-self', 'th-self', 'boss', 'user', 'm', 'running', ?, 't-self')`,
        args: [now],
      });

      // Cross-thread caller is rejected without altering task or run.
      await expect(service.arrangeCollaboration({
        taskId: "t-self", proposer: null, registeredBy: actor, planner: null,
        executor: partnerA, reviewer: partnerB, criteria: criteria(),
        operationId: "arrange:cross", requestDigest: "d-cross", payload: payload(),
        callerThreadId: "th-other",
      })).rejects.toThrow(/正被一次执行持有/);
      expect((await repo.get("t-self"))?.status).toBe("running");

      // Same-thread sole owner upgrades atomically: task returns to pending, run_telemetry.task_id clears, card exists.
      const card = await service.arrangeCollaboration({
        taskId: "t-self", proposer: null, registeredBy: actor, planner: null,
        executor: partnerA, reviewer: partnerB, criteria: criteria(),
        operationId: "arrange:self", requestDigest: "d-self", payload: payload(),
        callerThreadId: "th-self",
      });
      expect(card.phase).toBe("plan");
      expect((await repo.get("t-self"))?.status).toBe("pending");
      const runRow = await db.client.execute({ sql: "SELECT task_id FROM run_telemetry WHERE id = 'run-self'", args: [] });
      expect(runRow.rows[0]?.task_id).toBeNull();

      // Running task already bound to a partner job cannot upgrade even from the same thread.
      await seededTask(repo, "t-job", { status: "running", threadId: "th-job", partnerJobId: "job-active" });
      await db.client.execute({
        sql: `INSERT INTO run_telemetry (id, thread_id, partner_id, trigger_source, model_id, status, created_at, task_id)
              VALUES ('run-job', 'th-job', 'boss', 'user', 'm', 'running', ?, 't-job')`,
        args: [now],
      });
      await expect(service.arrangeCollaboration({
        taskId: "t-job", proposer: null, registeredBy: actor, planner: null,
        executor: partnerA, reviewer: partnerB, criteria: criteria(),
        operationId: "arrange:job", requestDigest: "d-job", payload: payload(),
        callerThreadId: "th-job",
      })).rejects.toThrow(/正被一次执行持有/);
    } finally {
      db.close();
    }
  });
});
