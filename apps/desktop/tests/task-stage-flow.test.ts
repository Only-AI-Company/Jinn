import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { expectLog } from "./helpers/strictLogs";
import { openJinnDatabase, type JinnDatabase } from "../src/main/storage/database";
import { TaskRepository } from "../src/main/storage/taskRepository";
import { TaskService } from "../src/main/domain/taskService";
import {
  StageUnlockDelivery as StageUnlockDrain,
  createStageUnlockWake,
  type StageUnlockDrainDeps,
  type StageUnlockDrainReport,
  type StageUnlockWakeRequest,
} from "../src/main/scheduler/stageUnlockDelivery";
import type {
  CollaborationCriteria,
  CollaborationRoles,
  CollaborationSubject,
  TaskFlowStage,
  TaskRecord,
} from "../src/shared/domain";
import type { NotificationInput, NotificationRecord } from "../src/shared/notifications";

/**
 * The dynamic stage state machine (V2.1 §3, W01c): parent-coordination CAS with exactly one
 * flow-version increment per semantic write, one effective unlock for parallel completions,
 * crash-recoverable pending_wake consumption, the fail-closed in-flight matrix, and F6 ancestor
 * invalidation — all against the real SQLite store.
 */

const dirs: string[] = [];
const dbs: JinnDatabase[] = [];
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const changes = { notify: (): void => undefined };

async function freshService(dbPath = ":memory:"): Promise<{
  db: JinnDatabase;
  repo: TaskRepository;
  service: TaskService;
  drains: number[];
}> {
  const db = await openJinnDatabase(dbPath);
  dbs.push(db);
  const repo = new TaskRepository(db.client);
  const drains: number[] = [];
  const service = new TaskService(repo, changes, undefined, undefined, undefined, undefined, () => {
    drains.push(1);
  });
  return { db, repo, service, drains };
}

async function addStage(service: TaskService, taskId: string, expectedFlowVersion: number, label: string) {
  return service.updateTaskFlowStages({ taskId, expectedFlowVersion, operation: { kind: "add_stage", label } });
}

async function parentOf(repo: TaskRepository, childId: string): Promise<TaskRecord | null> {
  const child = await repo.get(childId);
  return child?.parentTaskId ? repo.get(child.parentTaskId) : null;
}

async function attach(service: TaskService, repo: TaskRepository, childId: string, toStepId: string) {
  const parent = await parentOf(repo, childId);
  if (!parent) throw new Error("fixture: child has no parent");
  return service.moveTaskToStage({ taskId: childId, expectedFlowVersion: parent.flowVersion, toStepId });
}

function stageOf(parent: TaskRecord, stageId: string): TaskFlowStage {
  const stage = parent.stages?.items.find((item) => item.id === stageId);
  if (!stage) throw new Error(`fixture: stage ${stageId} missing`);
  return stage;
}

/** Parent (with a bound conversation, started) plus the given stages; every child is created and
 * attached. The parent-start hook wakes the first stage holding open work, so a returned flow is
 * live: the first stage sits in `pending_wake` until the drain consumes it. */
async function buildFlow(
  service: TaskService,
  repo: TaskRepository,
  spec: readonly { readonly stage: string; readonly children: readonly string[] }[],
): Promise<{ parentId: string; stageIds: string[] }> {
  const parent = await service.upsertTask({ id: "flow-parent", title: "父任务" });
  await service.upsertTask({ id: parent.id, threadId: "thr-flow" }); // non-semantic write, no bump
  let version = parent.flowVersion;
  const stageIds: string[] = [];
  for (const entry of spec) {
    const result = await addStage(service, parent.id, version, entry.stage);
    version = result.flowVersion;
    stageIds.push(result.stages.items.at(-1)!.id);
  }
  for (const [index, entry] of spec.entries()) {
    for (const childId of entry.children) {
      await service.upsertTask({ id: childId, title: `子任务 ${childId}`, parentTaskId: parent.id });
      version = (await parentOf(repo, childId))!.flowVersion;
      version = (await attach(service, repo, childId, stageIds[index]!)).flowVersion;
    }
  }
  await service.upsertTask({ id: parent.id, status: "running" }); // unlock-state migration, no bump
  return { parentId: parent.id, stageIds };
}

// --- collaboration card fixtures (in-flight occupancy and executor targeting) ---

const agentActor: CollaborationSubject = { kind: "agent", id: "agent-1", displayName: "主 Agent" };
const userActor: CollaborationSubject = { kind: "user", id: "owner", displayName: "Owner" };
const criteria = (): CollaborationCriteria => ({ schemaVersion: 1, items: [{ id: "crit-1", text: "有可核验的产出" }] });
const rolesWith = (executor: CollaborationSubject, reviewer: CollaborationSubject | null): CollaborationRoles => ({
  schemaVersion: 1,
  proposer: userActor,
  registeredBy: agentActor,
  planner: null,
  executor,
  reviewer,
});
const payloadInput = { schemaVersion: 1 as const, fields: { note: "fixture" } };

async function arrangeCard(
  repo: TaskRepository,
  taskId: string,
  executor: CollaborationSubject,
  reviewer: CollaborationSubject | null,
): Promise<void> {
  const created = await repo.createCollaboration({
    taskId,
    phase: "plan",
    roles: rolesWith(executor, reviewer),
    criteria: criteria(),
    actor: agentActor,
    operationId: `arrange:${taskId}`,
    requestDigest: `digest:${taskId}`,
    payload: payloadInput,
  });
  if (created.outcome !== "appended") throw new Error("fixture: card was not created");
}

async function dispatchJob(repo: TaskRepository, taskId: string, jobId: string, partnerId: string): Promise<void> {
  const card = await repo.getCollaboration(taskId);
  if (!card) throw new Error("fixture: no card");
  const started = await repo.appendCollaborationEvent({
    taskId,
    expectedRevision: card.revision,
    kind: "start",
    actor: agentActor,
    operationId: `start:${taskId}`,
    requestDigest: `digest:start:${taskId}`,
    payload: payloadInput,
    snapshotPatch: { phase: "execute", startedEventId: "self" },
  });
  if (started.outcome !== "appended") throw new Error("fixture: card did not start");
  const delegation = await repo.beginCollaborationDelegation({
    taskId,
    jobId,
    job: { parentThreadId: "thr-fixture", partnerId, runtime: "pi-session", prompt: "fixture", cwd: "/tmp" },
    expectedRevision: card.revision + 1,
    actor: agentActor,
    operationId: `dispatch:${jobId}`,
    requestDigest: `digest:dispatch:${jobId}`,
    payload: payloadInput,
  });
  if (delegation.outcome !== "appended") throw new Error("fixture: delegation did not start");
}

// --- drain fixture: in-memory notification ledger + recording wake ---

interface DrainRig {
  readonly drain: StageUnlockDrain;
  readonly records: NotificationInput[];
  readonly wakes: StageUnlockWakeRequest[];
  readonly resolvedKeys: string[];
  readonly goalNotifies: number;
}

interface NotificationLedger {
  readonly records: NotificationInput[];
  readonly resolvedKeys: string[];
  readonly publish: (input: NotificationInput) => NotificationRecord | null;
  readonly hasGroupKey: (groupKey: string) => boolean;
  readonly resolve: (groupKey: string) => void;
}

/** One ledger stands for one notifications.json — pass it into two rigs to simulate a restart. */
function makeLedger(): NotificationLedger {
  const records: NotificationInput[] = [];
  const resolvedKeys: string[] = [];
  return {
    records,
    resolvedKeys,
    resolve: (groupKey: string): void => {
      resolvedKeys.push(groupKey);
    },
    publish: (input: NotificationInput): NotificationRecord | null => {
      records.push(input);
      const now = new Date().toISOString();
      return {
        id: `ntf-${String(records.length).padStart(6, "0")}`,
        groupKey: input.groupKey,
        kind: input.kind,
        source: input.source,
        title: input.title,
        ...(input.detail !== undefined ? { detail: input.detail } : {}),
        count: input.count ?? 1,
        target: input.target,
        createdAt: now,
        updatedAt: now,
        status: "unread",
      };
    },
    hasGroupKey: (groupKey: string): boolean => records.some((record) => record.groupKey === groupKey),
  };
}

function makeDrain(
  repo: TaskRepository,
  options: {
    readonly roomBlocked?: (id: string) => boolean;
    readonly wake?: (request: StageUnlockWakeRequest) => Promise<void>;
    /** Simulates a crash BEFORE the accept-CAS runs. */
    readonly failMark?: boolean;
    /** Simulates losing the accept-CAS: the stage moved on while the wake was out. */
    readonly loseMark?: boolean;
    readonly ledger?: NotificationLedger;
  } = {},
): DrainRig {
  const ledger = options.ledger ?? makeLedger();
  const records = ledger.records;
  const wakes: StageUnlockWakeRequest[] = [];
  let goalNotifies = 0;
  // Explicit delegation (spreading the repo instance would drop its prototype methods).
  const tasks: StageUnlockDrainDeps["tasks"] = {
    listPendingStageUnlocks: () => repo.listPendingStageUnlocks(),
    evaluateStartedFlows: () => repo.evaluateStartedFlows(),
    get: (id) => repo.get(id),
    listChildren: (parentId) => repo.listChildren(parentId),
    getCollaboration: (taskId) => repo.getCollaboration(taskId),
    markStageUnlocked: options.failMark
      ? async () => {
          throw new Error("simulated crash before the unlock CAS");
        }
      : options.loseMark
        ? async () => false
        : (input) => repo.markStageUnlocked(input),
    rollbackStaleStageUnlock: (input) => repo.rollbackStaleStageUnlock(input),
  };
  const wake = options.wake ?? (async (request) => {
    wakes.push(request);
  });
  const drain = new StageUnlockDrain({
    tasks,
    notifications: ledger,
    roomBlocked: options.roomBlocked,
    wake,
    changes: { notify: () => {
      goalNotifies += 1;
    } },
  });
  return {
    drain,
    records,
    wakes,
    resolvedKeys: ledger.resolvedKeys,
    get goalNotifies(): number {
      return goalNotifies;
    },
  };
}

describe("dynamic stage state machine (V2.1 §3, W01c)", () => {
  it("unlocks the next stage exactly once for two parallel completions, with the key anchored at the first transaction's new version", async () => {
    const { repo, service } = await freshService();
    const { parentId, stageIds } = await buildFlow(service, repo, [
      { stage: "调研", children: ["c1", "c2"] },
      { stage: "执行", children: [] },
    ]);
    const before = (await repo.get(parentId))!;
    expect(before.flowVersion).toBe(7); // 1 parent + 2 stages + 2 creates + 2 attaches (start is free)
    expect(stageOf(before, stageIds[0]!).unlockStatus).toBe("pending_wake"); // first stage woke at start

    await Promise.all([
      service.upsertTask({ id: "c1", status: "done", completionNote: "完成一" }),
      service.upsertTask({ id: "c2", status: "done", completionNote: "完成二" }),
    ]);

    const after = (await repo.get(parentId))!;
    // Two semantic completions → exactly two increments (7 → 9), serialized by the write lock.
    expect(after.flowVersion).toBe(9);
    const nonLocked = after.stages?.items.filter((stage) => stage.unlockStatus !== "locked") ?? [];
    expect(nonLocked).toHaveLength(1);
    const execution = stageOf(after, stageIds[1]!);
    expect(execution.unlockStatus).toBe("pending_wake");
    // The wake came from the transaction that FINISHED the stage: the first completion left the
    // stage still open (its sibling was pending), so the second one — whose post-increment version
    // is 9 — created the key. Exactly one promotion either way.
    expect(execution.unlockKey).toBe(`stage_unlock:${parentId}:${stageIds[1]}:v9:r1`);
    expect(execution.round).toBe(1);
    // The finished research stage lost its now-obsolete wake and went back to locked.
    const research = stageOf(after, stageIds[0]!);
    expect(research.unlockStatus).toBe("locked");
    expect(research.round).toBe(2);
    expect(research.unlockKey).toBeNull();
  });

  it("refuses semantic writes behind a stale expectedFlowVersion and names the current version", async () => {
    const { repo, service } = await freshService();
    const { parentId, stageIds } = await buildFlow(service, repo, [{ stage: "调研", children: ["c1"] }]);
    const current = (await repo.get(parentId))!.flowVersion;
    await expect(service.updateTaskFlowStages({ taskId: parentId, expectedFlowVersion: 1, operation: { kind: "add_stage", label: "新阶段" } }))
      .rejects.toThrow(`第 ${current} 版`);
    await expect(service.moveTaskToStage({ taskId: "c1", expectedFlowVersion: 1, toStepId: stageIds[0]! }))
      .rejects.toThrow("挂接未改动");
    // The child completion carries the CAS too; the whole write rolls back on mismatch.
    await expect(repo.upsert({ id: "c1", status: "done", expectedFlowVersion: 1 }, { actor: "user" }))
      .rejects.toThrow(`第 ${current} 版`);
    expect((await repo.get("c1"))!.status).toBe("pending");
    expect((await repo.get(parentId))!.flowVersion).toBe(current);
  });

  it("renames a stage without bumping the version and keeps the existing unlock key", async () => {
    const { repo, service } = await freshService();
    const { parentId, stageIds } = await buildFlow(service, repo, [
      { stage: "调研", children: ["c1"] },
      { stage: "执行", children: [] },
    ]);
    const versionAfterBuild = (await repo.get(parentId))!.flowVersion;
    await service.upsertTask({ id: "c1", status: "done", completionNote: "完成" });
    const woken = (await repo.get(parentId))!;
    const key = stageOf(woken, stageIds[1]!).unlockKey;
    expect(key).not.toBeNull();

    const renamed = await service.updateTaskFlowStages({
      taskId: parentId,
      expectedFlowVersion: woken.flowVersion,
      operation: { kind: "rename_stage", stageId: stageIds[1]!, label: "执行与交付" },
    });
    expect(renamed.flowVersion).toBe(woken.flowVersion);
    const renamedStage = renamed.stages.items.find((stage) => stage.id === stageIds[1]!);
    expect(renamedStage?.label).toBe("执行与交付");
    expect(renamedStage?.unlockKey).toBe(key);
    expect(versionAfterBuild).toBeLessThan(renamed.flowVersion);
  });

  it("refuses to delete a non-empty stage and deletes an empty one with a version bump", async () => {
    const { repo, service } = await freshService();
    const { parentId, stageIds } = await buildFlow(service, repo, [
      { stage: "调研", children: ["c1"] },
      { stage: "空阶段", children: [] },
    ]);
    const before = (await repo.get(parentId))!;
    await expect(service.updateTaskFlowStages({
      taskId: parentId, expectedFlowVersion: before.flowVersion, operation: { kind: "remove_stage", stageId: stageIds[0]! },
    })).rejects.toThrow("仍有子任务");
    const after = await service.updateTaskFlowStages({
      taskId: parentId, expectedFlowVersion: before.flowVersion, operation: { kind: "remove_stage", stageId: stageIds[1]! },
    });
    expect(after.flowVersion).toBe(before.flowVersion + 1);
    expect(after.stages.items.map((stage) => stage.id)).toEqual([stageIds[0]]);
  });

  it("reordering is a semantic write that bumps once and never re-wakes a finished stage", async () => {
    const { repo, service } = await freshService();
    const { parentId, stageIds } = await buildFlow(service, repo, [
      { stage: "调研", children: ["c1"] },
      { stage: "执行", children: [] },
    ]);
    await service.upsertTask({ id: "c1", status: "done", completionNote: "完成" });
    const woken = (await repo.get(parentId))!;
    expect(stageOf(woken, stageIds[1]!).unlockStatus).toBe("pending_wake");

    // Swap: the (empty = vacuously done) execution stage leads. The DONE research stage behind it
    // becomes eligible but is never re-woken — its work is over; only the version moves, once.
    const reordered = await service.updateTaskFlowStages({
      taskId: parentId, expectedFlowVersion: woken.flowVersion,
      operation: { kind: "reorder_stages", orderedStageIds: [stageIds[1]!, stageIds[0]!] },
    });
    expect(reordered.flowVersion).toBe(woken.flowVersion + 1);
    expect(reordered.stages.items.map((stage) => stage.id)).toEqual([stageIds[1], stageIds[0]]);
    expect(stageOf({ ...woken, stages: reordered.stages }, stageIds[0]!).unlockStatus).toBe("locked");

    // A partial order list is refused without touching anything.
    await expect(service.updateTaskFlowStages({
      taskId: parentId, expectedFlowVersion: reordered.flowVersion,
      operation: { kind: "reorder_stages", orderedStageIds: [stageIds[0]!] },
    })).rejects.toThrow("完整新顺序");
    expect((await repo.get(parentId))!.flowVersion).toBe(reordered.flowVersion);
  });

  it("counts cancelled as NOT done: only REMOVING the cancelled member lets the stage complete", async () => {
    const { repo, service } = await freshService();
    const { parentId, stageIds } = await buildFlow(service, repo, [
      { stage: "调研", children: ["c1", "c2"] },
      { stage: "执行", children: [] },
    ]);
    await service.upsertTask({ id: "c1", status: "done", completionNote: "完成一" });
    let current = (await repo.get(parentId))!;
    expect(stageOf(current, stageIds[1]!).unlockStatus).toBe("locked");

    await service.upsertTask({ id: "c2", status: "cancelled" });
    current = (await repo.get(parentId))!;
    expect(stageOf(current, stageIds[1]!).unlockStatus).toBe("locked");
    expect(current.flowVersion).toBe(9); // complete + cancel, each exactly one bump over the build

    // A replacement member completing is NOT enough: the cancelled member still counts as open.
    await service.upsertTask({ id: "c3", title: "子任务 c3", parentTaskId: parentId });
    current = (await repo.get(parentId))!;
    await attach(service, repo, "c3", stageIds[0]!);
    await service.upsertTask({ id: "c3", status: "done", completionNote: "替代完成" });
    current = (await repo.get(parentId))!;
    expect(stageOf(current, stageIds[1]!).unlockStatus).toBe("locked");
    expect(current.flowVersion).toBe(12);

    // Explicitly removing the cancelled member is what finally completes the stage.
    await service.removeTask("c2");
    current = (await repo.get(parentId))!;
    expect(stageOf(current, stageIds[1]!).unlockStatus).toBe("pending_wake");
    expect(current.flowVersion).toBe(13);
  });

  it("reopening a done member re-locks the downstream stage (round += 1, key dropped) and fails closed on downstream in-flight work", async () => {
    const { repo, service } = await freshService();
    const { parentId, stageIds } = await buildFlow(service, repo, [
      { stage: "调研", children: ["c1"] },
      { stage: "执行", children: ["c2"] },
    ]);
    await service.upsertTask({ id: "c1", status: "done", completionNote: "完成" });
    let current = (await repo.get(parentId))!;
    expect(stageOf(current, stageIds[1]!).unlockStatus).toBe("pending_wake");

    // Reopen with idle downstream: the execution stage re-locks with a new round.
    await service.upsertTask({ id: "c1", status: "pending" });
    current = (await repo.get(parentId))!;
    const relocked = stageOf(current, stageIds[1]!);
    expect(relocked.unlockStatus).toBe("locked");
    expect(relocked.round).toBe(2);
    expect(relocked.unlockKey).toBeNull();

    // Research done again re-opens the execution stage; then an in-flight delegation lands there.
    await service.upsertTask({ id: "c1", status: "done", completionNote: "再完成" });
    current = (await repo.get(parentId))!;
    expect(stageOf(current, stageIds[1]!).unlockStatus).toBe("pending_wake");
    await arrangeCard(repo, "c2", { kind: "partner", id: "partner-a", displayName: "执行伙伴" }, null);
    await dispatchJob(repo, "c2", "job-reopen-guard", "partner-a");

    // Reopening while that delegation is in flight refuses the whole write.
    await expect(service.upsertTask({ id: "c1", status: "pending" })).rejects.toThrow("在途伙伴作业");
    expect((await repo.get("c1"))!.status).toBe("done");
    expect((await repo.get(parentId))!.flowVersion).toBe(current.flowVersion);
  });

  it("cancelling fails closed while a downstream stage holds in-flight work", async () => {
    const { repo, service } = await freshService();
    const { parentId, stageIds } = await buildFlow(service, repo, [
      { stage: "调研", children: ["c1"] },
      { stage: "执行", children: ["c2"] },
    ]);
    await arrangeCard(repo, "c2", { kind: "partner", id: "partner-a", displayName: "执行伙伴" }, null);
    await dispatchJob(repo, "c2", "job-cancel-guard", "partner-a");

    await expect(service.upsertTask({ id: "c1", status: "cancelled" })).rejects.toThrow("在途伙伴作业");
    expect((await repo.get("c1"))!.status).toBe("pending");
    const intact = (await repo.get(parentId))!;
    expect(stageOf(intact, stageIds[1]!).unlockStatus).toBe("locked");
  });

  it("refuses a cross-stage move out of a done stage but allows a first attach into a done stage as the insert case, re-locking downstream", async () => {
    const { repo, service } = await freshService();
    const { parentId, stageIds } = await buildFlow(service, repo, [
      { stage: "调研", children: ["c1"] },
      { stage: "执行", children: [] },
    ]);
    await service.upsertTask({ id: "c1", status: "done", completionNote: "完成" });
    const woken = (await repo.get(parentId))!;
    expect(stageOf(woken, stageIds[1]!).unlockStatus).toBe("pending_wake");

    // Moving the done member out of its finished stage is refused.
    await expect(service.moveTaskToStage({ taskId: "c1", expectedFlowVersion: woken.flowVersion, toStepId: stageIds[1]! }))
      .rejects.toThrow("来源阶段已全部完成");

    // A NEW member attached into the finished stage is the insert case: downstream re-locks.
    await service.upsertTask({ id: "c9", title: "子任务 c9", parentTaskId: parentId });
    const withC9 = (await repo.get(parentId))!;
    const inserted = await service.moveTaskToStage({ taskId: "c9", expectedFlowVersion: withC9.flowVersion, toStepId: stageIds[0]! });
    expect(inserted.flowVersion).toBe(withC9.flowVersion + 1);
    const after = (await repo.get(parentId))!;
    const relocked = stageOf(after, stageIds[1]!);
    expect(relocked.unlockStatus).toBe("locked");
    expect(relocked.round).toBe(2);
    expect(relocked.unlockKey).toBeNull();
  });

  it("detaching a child from its parent coordinates on the OLD parent, invalidates its conclusions and clears the stale step", async () => {
    const { repo, service } = await freshService();
    // Assembled by hand: the card needs a pending task, the flow needs a started parent.
    const parent = await service.upsertTask({ id: "flow-parent", title: "父任务" });
    await service.upsertTask({ id: parent.id, threadId: "thr-flow" });
    const first = await addStage(service, parent.id, parent.flowVersion, "调研");
    const second = await addStage(service, parent.id, first.flowVersion, "执行");
    const stageIds = [first.stages.items.at(-1)!.id, second.stages.items.at(-1)!.id];
    await service.upsertTask({ id: "c1", title: "子任务 c1", parentTaskId: parent.id });
    await attach(service, repo, "c1", stageIds[0]!);
    const parentId = parent.id;
    await arrangeCard(repo, parentId, { kind: "partner", id: "partner-a", displayName: "执行伙伴" }, userActor);
    const parentCardBefore = (await repo.getCollaboration(parentId))!.definitionVersion;
    const card = (await repo.getCollaboration(parentId))!;
    await repo.appendCollaborationEvent({
      taskId: parentId, expectedRevision: card.revision, kind: "delivery", actor: agentActor,
      operationId: "delivery:detach", requestDigest: "digest:detach", payload: payloadInput,
      snapshotPatch: { deliveryEventId: "self" },
    });
    expect((await repo.getCollaboration(parentId))!.deliveryEventId).not.toBeNull();

    // Start the flow (the card tolerates a running checkpoint), then detach: the child leaves the
    // parent entirely — the OLD parent is the one that coordinates.
    await service.upsertTask({ id: parentId, status: "running" });
    const before = (await repo.get(parentId))!;
    await service.upsertTask({ id: "c1", parentTaskId: null });

    const after = (await repo.get(parentId))!;
    expect(after.flowVersion).toBe(before.flowVersion + 1); // membership changed (F1)
    expect((await repo.getCollaboration(parentId))!.deliveryEventId).toBeNull(); // conclusions voided
    expect((await repo.getCollaboration(parentId))!.definitionVersion).toBeGreaterThan(parentCardBefore);
    expect((await repo.get("c1"))!.parentTaskId).toBeNull();
    expect((await repo.get("c1"))!.stepId).toBeNull(); // no ghost member in the old stage
    // With its only member gone the stage is empty — and an empty stage is exactly when someone
    // must fill or plan it, so both empty stages wake for re-planning (execution order kept).
    expect(stageOf(after, stageIds[0]!).unlockStatus).toBe("pending_wake");
    expect(stageOf(after, stageIds[1]!).unlockStatus).toBe("pending_wake");
  });

  it("invalidates conclusions recursively to every ancestor and explicitly reopens terminal ancestors (F6)", async () => {
    const { db, repo, service } = await freshService();
    // Built WITHOUT starting the parent: arrange needs a pending task, and the invalidation under
    // test does not depend on the flow being live.
    const parent = await service.upsertTask({ id: "flow-parent", title: "父任务" });
    const stage = await addStage(service, parent.id, parent.flowVersion, "调研");
    const stageId = stage.stages.items.at(-1)!.id;
    await service.upsertTask({ id: "c1", title: "子任务 c1", parentTaskId: parent.id });
    await attach(service, repo, "c1", stageId);
    const parentId = parent.id;
    // A grandparent above the flow parent, both ancestors holding cards and terminal rows.
    const grandparent = await service.upsertTask({ id: "flow-gp", title: "祖父任务" });
    await db.client.execute({ sql: "UPDATE tasks SET parent_task_id = ? WHERE id = ?", args: ["flow-gp", parentId] });
    await arrangeCard(repo, grandparent.id, { kind: "partner", id: "partner-a", displayName: "执行伙伴" }, userActor);
    await arrangeCard(repo, parentId, { kind: "partner", id: "partner-b", displayName: "执行伙伴乙" }, userActor);
    // Seed terminal states + conclusion pointers directly: the invalidation logic (not how the
    // pointers got there) is what this test exercises.
    await db.client.executeMultiple(`
      UPDATE tasks SET status = 'done', completed_at = '2026-01-01T00:00:00.000Z' WHERE id IN ('flow-gp', '${parentId}');
      UPDATE task_collaboration SET delivery_event_id = 'tce-x', verdict_event_id = 'tce-y' WHERE task_id IN ('flow-gp', '${parentId}');
    `);
    const gpCardBefore = (await repo.getCollaboration(grandparent.id))!;
    const parentCardBefore = (await repo.getCollaboration(parentId))!;

    await service.upsertTask({ id: "c1", status: "cancelled" });

    const gpCardAfter = (await repo.getCollaboration(grandparent.id))!;
    const parentCardAfter = (await repo.getCollaboration(parentId))!;
    expect(parentCardAfter.definitionVersion).toBe(parentCardBefore.definitionVersion + 1);
    expect(parentCardAfter.deliveryEventId).toBeNull();
    expect(parentCardAfter.verdictEventId).toBeNull();
    expect(gpCardAfter.definitionVersion).toBe(gpCardBefore.definitionVersion + 1);
    expect(gpCardAfter.deliveryEventId).toBeNull();
    expect(gpCardAfter.verdictEventId).toBeNull();
    // Both terminal ancestors were explicitly reopened instead of staying terminal with void conclusions.
    expect((await repo.get(grandparent.id))!.status).toBe("pending");
    expect((await repo.get(parentId))!.status).toBe("pending");
  });

  it("promotes eligible stages when the parent starts, without touching the flow version", async () => {
    const { repo, service, drains } = await freshService();
    const parent = await service.upsertTask({ id: "flow-parent", title: "父任务" });
    let version = parent.flowVersion;
    const first = await addStage(service, parent.id, version, "第一阶段");
    version = first.flowVersion;
    const second = await addStage(service, parent.id, version, "第二阶段");
    version = second.flowVersion;
    await service.upsertTask({ id: "c1", title: "子任务 c1", parentTaskId: parent.id });
    version = (await parentOf(repo, "c1"))!.flowVersion;
    version = (await attach(service, repo, "c1", first.stages.items.at(-1)!.id)).flowVersion;
    const dormant = (await repo.get(parent.id))!;
    // A dormant plan never wakes: the start gate keeps every stage locked while pending.
    expect(stageOf(dormant, first.stages.items.at(-1)!.id).unlockStatus).toBe("locked");
    expect(stageOf(dormant, second.stages.items.at(-1)!.id).unlockStatus).toBe("locked");

    await service.upsertTask({ id: parent.id, status: "running" });
    const after = (await repo.get(parent.id))!;
    expect(after.flowVersion).toBe(version); // unlock-state migration only (F1)
    const s1 = stageOf(after, first.stages.items.at(-1)!.id);
    const s2 = stageOf(after, second.stages.items.at(-1)!.id);
    expect(s1.unlockStatus).toBe("pending_wake");
    expect(s1.unlockKey).toContain(`:v${after.flowVersion}:r1`);
    expect(s2.unlockStatus).toBe("locked"); // its predecessor still holds open work
    expect(drains.length).toBeGreaterThan(0);
  });

  it("moves pending_wake → unlocked with zero version change, and stale rollback bumps only the round", async () => {
    const { repo, service } = await freshService();
    const { parentId, stageIds } = await buildFlow(service, repo, [
      { stage: "调研", children: ["c1"] },
      { stage: "执行", children: [] },
    ]);
    await service.upsertTask({ id: "c1", status: "done", completionNote: "完成" });
    const woken = (await repo.get(parentId))!;
    const key = stageOf(woken, stageIds[1]!).unlockKey!;
    const versionBefore = woken.flowVersion;

    expect(await repo.markStageUnlocked({ parentId, stageId: stageIds[1]!, unlockKey: key, unlockedAt: "2026-01-01T00:00:00.000Z" })).toBe(true);
    const unlockedRow = (await repo.get(parentId))!;
    const unlockedStage = stageOf(unlockedRow, stageIds[1]!);
    expect(unlockedStage.unlockStatus).toBe("unlocked");
    expect(unlockedStage.unlockedAt).toBe("2026-01-01T00:00:00.000Z");
    expect(unlockedRow.flowVersion).toBe(versionBefore);

    // A wrong key cannot move the stage, and a stale pending_wake rolls back with round += 1 only.
    expect(await repo.markStageUnlocked({ parentId, stageId: stageIds[1]!, unlockKey: "stage_unlock:other", unlockedAt: "x" })).toBe(false);
    expect(await repo.rollbackStaleStageUnlock({ parentId, stageId: stageIds[1]!, unlockKey: "stage_unlock:other" })).toBe(false);
    await service.upsertTask({ id: "c1", status: "pending" });
    const relockedRow = (await repo.get(parentId))!;
    const stage = stageOf(relockedRow, stageIds[1]!);
    expect(stage.unlockStatus).toBe("locked");
    expect(stage.round).toBe(2);
    expect(relockedRow.flowVersion).toBe(versionBefore + 1); // only the reopen semantic write bumped
  });

  it("keeps the busy/接力棒 derivation untouched by unlock state (F4)", async () => {
    const { repo, service } = await freshService();
    const { parentId, stageIds } = await buildFlow(service, repo, [{ stage: "执行", children: [] }]);
    const parent = (await repo.get(parentId))!;
    await service.upsertTask({ id: parent.id, status: "running" }); // parent-start hook promotes stage 1
    await service.upsertTask({ id: "c1", title: "子任务 c1", parentTaskId: parentId });
    await attach(service, repo, "c1", stageIds[0]!);
    await arrangeCard(repo, "c1", { kind: "partner", id: "partner-a", displayName: "执行伙伴" }, userActor);

    const rig = makeDrain(repo);
    await rig.drain.deliverPending(); // partner-executor stage → agent wake; the stage ends up unlocked
    await rig.drain.whenWakesSettled();
    const unlocked = (await repo.get(parentId))!;
    expect(stageOf(unlocked, stageIds[0]!).unlockStatus).toBe("unlocked");

    expect(rig.goalNotifies).toBeGreaterThan(0); // the renderer hears the unlock immediately
    const page = await service.listTasksPage({ parentTaskId: parentId });
    const summary = page.items.find((item) => item.id === "c1")?.collabSummary;
    expect(summary).not.toBeNull();
    expect(summary?.working).toBe(false); // unlocked stage ≠ busy: no active job, no dispatch
  });

  describe("unlock drain (F5 recovery)", () => {
    it("wakes once after a crash between commit and wake, and never re-wakes behind the persistent mark", async () => {
      const dir = mkdtempSync(join(tmpdir(), "jinn-stage-flow-"));
      dirs.push(dir);
      const dbPath = join(dir, "jinn.sqlite");
      const first = await freshService(dbPath);
      const { parentId, stageIds } = await buildFlow(first.service, first.repo, [
        { stage: "调研", children: ["c1"] },
        { stage: "执行", children: [] },
      ]);
      await first.service.upsertTask({ id: "c1", status: "done", completionNote: "完成" });
      // "Crash": the commit landed, the drain never ran.
      first.db.close();
      dbs.splice(dbs.indexOf(first.db), 1);

      const db2 = await openJinnDatabase(dbPath);
      dbs.push(db2);
      const repo2 = new TaskRepository(db2.client);
      const rig = makeDrain(repo2);
      const report1 = await rig.drain.deliverPending();
      await rig.drain.whenWakesSettled();
      expect(report1.scanned).toBe(1);
      expect(report1.woken).toBe(1);
      expect(report1.markedUnlocked).toBe(1);
      expect(rig.wakes).toHaveLength(1);
      const unlocked = (await repo2.get(parentId))!;
      const stage = stageOf(unlocked, stageIds[1]!);
      expect(stage.unlockStatus).toBe("unlocked");
      expect(rig.records.map((record) => record.groupKey)).toEqual([stage.unlockKey]);
      expect(stage.unlockKey).toBe(`stage_unlock:${parentId}:${stageIds[1]}:v${unlocked.flowVersion}:r1`);

      // A second boot/drain adds nothing: the mark (groupKey = unlockKey) suppresses the wake.
      const report2: StageUnlockDrainReport = await rig.drain.deliverPending();
      expect(report2.scanned).toBe(0);
      expect(rig.wakes).toHaveLength(1);
    });

    it("does not wake again when the wake was accepted but the crash hit before the unlock CAS", async () => {
      const { repo, service } = await freshService();
      const { parentId, stageIds } = await buildFlow(service, repo, [
        { stage: "调研", children: ["c1"] },
        { stage: "执行", children: [] },
      ]);
      await service.upsertTask({ id: "c1", status: "done", completionNote: "完成" });

      // First pass: wake accepted, mark written, then the process dies right before the CAS.
      const ledger = makeLedger(); // stands in for notifications.json across the "restart"
      const crashed = makeDrain(repo, { failMark: true, ledger });
      expectLog("kept pending_wake"); // the failure path IS the test
      const report = await crashed.drain.deliverPending();
      await crashed.drain.whenWakesSettled();
      expect(report.keptPending).toBe(1);
      expect(crashed.wakes).toHaveLength(1);
      expect(crashed.records).toHaveLength(1); // the persistent mark IS on disk
      const stillPending = (await repo.get(parentId))!;
      expect(stageOf(stillPending, stageIds[1]!).unlockStatus).toBe("pending_wake");

      // Restart: the cross-status mark check says "already delivered" — straight to the accept-CAS.
      const recovered = makeDrain(repo, { ledger });
      const recovery = await recovered.drain.deliverPending();
      expect(recovery.scanned).toBe(1);
      expect(recovered.wakes).toHaveLength(0);
      expect(recovery.markedUnlocked).toBe(1);
      const final = (await repo.get(parentId))!;
      expect(stageOf(final, stageIds[1]!).unlockStatus).toBe("unlocked");
      expect(final.flowVersion).toBe(stillPending.flowVersion);
    });

    it("keeps pending_wake and writes no mark when the wake fails, then succeeds on retry", async () => {
      const { repo, service } = await freshService();
      const { parentId, stageIds } = await buildFlow(service, repo, [
        { stage: "调研", children: ["c1"] },
        { stage: "执行", children: [] },
      ]);
      await service.upsertTask({ id: "c1", status: "done", completionNote: "完成" });
      const version = (await repo.get(parentId))!.flowVersion;

      const failing = makeDrain(repo, { wake: async () => { throw new Error("conversation unavailable"); } });
      expectLog("kept pending_wake"); // the failure path IS the test
      const report = await failing.drain.deliverPending();
      await failing.drain.whenWakesSettled();
      expect(report.keptPending).toBe(1);
      const kept = (await repo.get(parentId))!;
      expect(stageOf(kept, stageIds[1]!).unlockStatus).toBe("pending_wake");
      expect(kept.flowVersion).toBe(version);
      expect(failing.records).toHaveLength(0); // no mark on an uncertain wake

      const succeeding = makeDrain(repo);
      const retry = await succeeding.drain.deliverPending();
      await succeeding.drain.whenWakesSettled();
      expect(retry.woken).toBe(1);
      expect(retry.markedUnlocked).toBe(1);
      expect(stageOf((await repo.get(parentId))!, stageIds[1]!).unlockStatus).toBe("unlocked");
    });

    it("delivers a notification once when the parent conversation became a room", async () => {
      const { repo, service } = await freshService();
      const { parentId, stageIds } = await buildFlow(service, repo, [
        { stage: "调研", children: ["c1"] },
        { stage: "执行", children: [] },
      ]);
      await service.upsertTask({ id: "c1", status: "done", completionNote: "完成" });
      const parent = (await repo.get(parentId))!;
      expect(parent.threadId).toBeTruthy();
      const rig = makeDrain(repo, { roomBlocked: id => id === parent.threadId });
      await rig.drain.deliverPending();
      await rig.drain.whenWakesSettled();
      await rig.drain.deliverPending();
      expect(rig.wakes).toHaveLength(0);
      expect(rig.records).toHaveLength(1);
      expect(stageOf((await repo.get(parentId))!, stageIds[1]!).unlockStatus).toBe("unlocked");
    });

    it("sends person-executor stages to the notification ledger instead of waking a conversation", async () => {
      const { repo, service } = await freshService();
      const { parentId, stageIds } = await buildFlow(service, repo, [
        { stage: "调研", children: ["c1"] },
        { stage: "确认", children: [] },
      ]);
      await service.upsertTask({ id: "c1", status: "done", completionNote: "完成" });
      await service.upsertTask({ id: "c2", title: "子任务 c2", parentTaskId: parentId });
      const parent = (await repo.get(parentId))!;
      await service.moveTaskToStage({ taskId: "c2", expectedFlowVersion: parent.flowVersion, toStepId: stageIds[1]! });
      await arrangeCard(repo, "c2", userActor, null); // 免验收卡 + user 执行者 → 人处理

      const rig = makeDrain(repo);
      const report = await rig.drain.deliverPending();
      expect(report.notified).toBe(1);
      expect(rig.wakes).toHaveLength(0);
      expect(rig.records[0]?.kind).toBe("stage_unlocked");
      const stage = stageOf((await repo.get(parentId))!, stageIds[1]!);
      expect(rig.records[0]?.groupKey).toBe(stage.unlockKey);
      expect(stage.unlockStatus).toBe("unlocked");
    });

    it("notifies the person for a mixed stage and leaves partner dispatch to the coordinator", async () => {
      const { repo, service } = await freshService();
      const { parentId, stageIds } = await buildFlow(service, repo, [
        { stage: "调研", children: ["c1"] },
        { stage: "收尾", children: [] },
      ]);
      await service.upsertTask({ id: "c1", status: "done", completionNote: "完成" });
      await service.upsertTask({ id: "c2", title: "子任务 c2", parentTaskId: parentId });
      await service.upsertTask({ id: "c3", title: "子任务 c3", parentTaskId: parentId });
      const parent = (await repo.get(parentId))!;
      await service.moveTaskToStage({ taskId: "c2", expectedFlowVersion: parent.flowVersion, toStepId: stageIds[1]! });
      const afterAttach = (await repo.get(parentId))!;
      await service.moveTaskToStage({ taskId: "c3", expectedFlowVersion: afterAttach.flowVersion, toStepId: stageIds[1]! });
      await arrangeCard(repo, "c2", userActor, null); // 免验收卡 + user 执行者
      await arrangeCard(repo, "c3", { kind: "partner", id: "partner-a", displayName: "执行伙伴" }, null);

      const rig = makeDrain(repo);
      const report = await rig.drain.deliverPending();
      await rig.drain.whenWakesSettled();
      expect(report.notified).toBe(1); // the person's notification
      expect(report.woken).toBe(0);
      expect(rig.records[0]?.title).toContain("等你处理");
      expect(rig.wakes).toHaveLength(0);
      expect(stageOf((await repo.get(parentId))!, stageIds[1]!).unlockStatus).toBe("unlocked");
    });

    it("rolls back a stale pending_wake whose predecessors are no longer all done", async () => {
      const { db, repo, service } = await freshService();
      const { parentId, stageIds } = await buildFlow(service, repo, [
        { stage: "调研", children: ["c1"] },
        { stage: "执行", children: [] },
      ]);
      await service.upsertTask({ id: "c1", status: "done", completionNote: "完成" });
      const woken = (await repo.get(parentId))!;
      expect(stageOf(woken, stageIds[1]!).unlockKey).not.toBeNull();
      // Simulate a stale state from a partially-visible history: flip the predecessor row without
      // the coordinated path (raw write), leaving the pending_wake dangling.
      await db.client.execute({ sql: "UPDATE tasks SET status = 'pending' WHERE id = 'c1'", args: [] });

      const rig = makeDrain(repo);
      const report = await rig.drain.deliverPending();
      // The sweep repairs the drift before the entry-level rollback path ever sees it — either
      // way the stale pending_wake ends locked with a fresh round and no key.
      const repaired = (await repo.get(parentId))!;
      const stage = stageOf(repaired, stageIds[1]!);
      expect(stage.unlockStatus).toBe("locked");
      expect(stage.round).toBe(2);
      expect(stage.unlockKey).toBeNull();
      expect(repaired.flowVersion).toBe(woken.flowVersion); // defensive repair never bumps (F1)
      expect(report.rolledBack + report.scanned).toBeLessThanOrEqual(1);
    });
  });


    it("deleting a done member invalidates the holding parent card's conclusions (W00 旁路必修项 3)", async () => {
      const { repo, service } = await freshService();
      // Assembled by hand: the parent card needs a pending parent; the flow goes live afterwards.
      const parent = await service.upsertTask({ id: "flow-parent", title: "父任务" });
      await service.upsertTask({ id: parent.id, threadId: "thr-flow" });
      const first = await addStage(service, parent.id, parent.flowVersion, "调研");
      const stageId = first.stages.items.at(-1)!.id;
      await service.upsertTask({ id: "c1", title: "子任务 c1", parentTaskId: parent.id });
      await attach(service, repo, "c1", stageId);
      await arrangeCard(repo, parent.id, { kind: "partner", id: "partner-a", displayName: "执行伙伴" }, userActor);
      const card = (await repo.getCollaboration(parent.id))!;
      await repo.appendCollaborationEvent({
        taskId: parent.id, expectedRevision: card.revision, kind: "delivery", actor: agentActor,
        operationId: "delivery:remove", requestDigest: "digest:remove", payload: payloadInput,
        snapshotPatch: { deliveryEventId: "self" },
      });
      await service.upsertTask({ id: parent.id, status: "running" });
      await service.upsertTask({ id: "c1", status: "done", completionNote: "完成" });
      const versionBefore = (await repo.get(parent.id))!.flowVersion;
      expect((await repo.getCollaboration(parent.id))!.deliveryEventId).not.toBeNull();

      await service.removeTask("c1");

      const parentCard = (await repo.getCollaboration(parent.id))!;
      // The card's conclusions were earned WITH the deleted done member: they are void now.
      expect(parentCard.deliveryEventId).toBeNull();
      expect(parentCard.definitionVersion).toBeGreaterThan(card.definitionVersion);
      expect((await repo.get(parent.id))!.flowVersion).toBe(versionBefore + 1); // membership changed
      // The stage is empty and live: it wakes for re-planning.
      expect(stageOf((await repo.get(parent.id))!, stageId).unlockStatus).toBe("pending_wake");
    });

    it("a cross-parent move bumps and re-evaluates the OLD parent too (F1 阶段归属变更)", async () => {
      const { repo, service } = await freshService();
      const { parentId, stageIds } = await buildFlow(service, repo, [
        { stage: "调研", children: ["c1", "c1b"] },
        { stage: "执行", children: [] },
      ]);
      const other = await service.upsertTask({ id: "flow-other", title: "另一父任务" });
      const p2VersionBefore = (await repo.get(other.id))!.flowVersion;
      await service.upsertTask({ id: "c1b", status: "done", completionNote: "完成" });
      let current = (await repo.get(parentId))!;
      // c1 is still open, so the execution stage stays locked behind it.
      expect(stageOf(current, stageIds[1]!).unlockStatus).toBe("locked");

      await service.upsertTask({ id: "c1", parentTaskId: other.id });

      current = (await repo.get(parentId))!;
      expect(current.flowVersion).toBeGreaterThan(0);
      // The research stage is now vacuously done: the execution stage finally unlocks.
      expect(stageOf(current, stageIds[1]!).unlockStatus).toBe("pending_wake");
      // The OLD parent's version moved exactly once; the NEW parent's moved exactly once too.
      expect(current.flowVersion).toBe((await repo.get(parentId))!.flowVersion);
      expect((await repo.get(other.id))!.flowVersion).toBe(p2VersionBefore + 1);
      expect((await repo.get("c1"))!.parentTaskId).toBe(other.id);
      expect((await repo.get("c1"))!.stepId).toBeNull(); // the old stage's reference is dropped
    });

    it("refuses to flip a cancelled member straight to done (V2.1 §3.2 cancel row)", async () => {
      const { repo, service } = await freshService();
      const { parentId, stageIds } = await buildFlow(service, repo, [
        { stage: "调研", children: ["c1", "c2"] },
        { stage: "执行", children: [] },
      ]);
      await service.upsertTask({ id: "c1", status: "done", completionNote: "完成一" });
      await service.upsertTask({ id: "c2", status: "cancelled" });
      const before = (await repo.get(parentId))!;

      await expect(service.upsertTask({ id: "c2", status: "done", completionNote: "直接改完成" }))
        .rejects.toThrow("请先重开为待处理");
      expect((await repo.get("c2"))!.status).toBe("cancelled");
      expect((await repo.get(parentId))!.flowVersion).toBe(before.flowVersion);
      expect(stageOf((await repo.get(parentId))!, stageIds[1]!).unlockStatus).toBe("locked");
    });

    it("retracts the just-written notification when the accept-CAS loses the race", async () => {
      const { repo, service } = await freshService();
      const { parentId, stageIds } = await buildFlow(service, repo, [
        { stage: "调研", children: ["c1"] },
        { stage: "执行", children: [] },
      ]);
      await service.upsertTask({ id: "c1", status: "done", completionNote: "完成" });

      const rig = makeDrain(repo, { loseMark: true }); // the stage moved on while the wake was out
      const report = await rig.drain.deliverPending();
      await rig.drain.whenWakesSettled();
      expect(report.stale).toBe(1);
      expect(rig.resolvedKeys).toHaveLength(1); // the stale "已就绪" row was retracted
      expect(rig.records).toHaveLength(1);
      const kept = (await repo.get(parentId))!;
      expect(stageOf(kept, stageIds[1]!).unlockStatus).toBe("pending_wake");
    });

    it("the sweep repairs a started parent whose unlock evaluation was lost to a crash", async () => {
      const { db, repo, service } = await freshService();
      const parent = await service.upsertTask({ id: "flow-parent", title: "父任务" });
      await service.upsertTask({ id: parent.id, threadId: "thr-flow" });
      const first = await addStage(service, parent.id, parent.flowVersion, "第一阶段");
      const stageId = first.stages.items.at(-1)!.id;
      await service.upsertTask({ id: "c1", title: "子任务 c1", parentTaskId: parent.id });
      await attach(service, repo, "c1", stageId);
      // Crash window: the status write landed through a raw path (e.g. an autonomous claim) and
      // the unlock evaluation never ran — the stage sits locked with NO pending_wake anywhere.
      await db.client.execute({ sql: "UPDATE tasks SET status = 'running' WHERE id = 'flow-parent'", args: [] });
      expect(stageOf((await repo.get(parent.id))!, stageId).unlockStatus).toBe("locked");
      expect(await repo.listPendingStageUnlocks()).toHaveLength(0);

      const rig = makeDrain(repo);
      await rig.drain.deliverPending(); // the sweep evaluates, then the wake fires
      await rig.drain.whenWakesSettled();
      const repaired = (await repo.get(parent.id))!;
      expect(stageOf(repaired, stageId).unlockStatus).toBe("unlocked");
      expect(rig.wakes).toHaveLength(1);
      expect(rig.goalNotifies).toBeGreaterThan(0);
    });
  });

describe("stage-unlock wake acceptance (F5)", () => {
  const request = { threadId: "thr-1", unlockKey: "stage_unlock:p:s:v1:r1", parentTitle: "父任务", stageLabel: "阶段" };

  it("accepts a steered wake without waiting for the running turn", async () => {
    const sessionHost = {
      acceptMessage: async () => ({ kind: "steered" as const }),
    };
    const wake = createStageUnlockWake(sessionHost);
    await expect(wake(request)).resolves.toBeUndefined();
  });

  it("rejects when the woken turn ends failed, so pending_wake is kept for retry", async () => {
    const sessionHost = {
      acceptMessage: async () => ({
        kind: "started" as const,
        outcome: Promise.resolve({ status: "failed" as const, error: "模型限流" }),
      }),
    };
    const wake = createStageUnlockWake(sessionHost);
    await expect(wake(request)).rejects.toThrow("唤醒回合没有完成");
  });

  it("accepts a completed wake turn", async () => {
    const sessionHost = {
      acceptMessage: async () => ({
        kind: "started" as const,
        outcome: Promise.resolve({ status: "completed" as const }),
      }),
    };
    const wake = createStageUnlockWake(sessionHost);
    await expect(wake(request)).resolves.toBeUndefined();
  });
});
