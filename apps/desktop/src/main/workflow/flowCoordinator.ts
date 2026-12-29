import { join } from "node:path";
import type { TaskService } from "../domain/taskService";
import type { ResourceLeaseCoordinator } from "../domain/resourceLeaseCoordinator";
import type { PartnerManager } from "../partners/partnerManager";
import type { PiSessionHost } from "../pi/sessionHost";
import type { JinnRepositories } from "../storage/repositories";
import type { JinnPaths } from "../storage/paths";
import type { NodeExecutionSnapshot, TaskRepository } from "../storage/taskRepository";
import type { TaskRecord } from "@shared/domain";
import { CardRunner, wfDigest, wfOpId, WORKFLOW_ACTOR, type WorkflowContext } from "./cardRunner";
import { isNodeDispatchReady } from "./types";

export { isNodeDispatchReady } from "./types";

export interface WorkflowCoordinatorDependencies {
  readonly repo: TaskRepository;
  readonly service: TaskService;
  readonly partners: PartnerManager;
  readonly leases: ResourceLeaseCoordinator;
  readonly threads: Pick<JinnRepositories, "getThread" | "upsertThread" | "getGoal">;
  readonly sessionHost: Pick<PiSessionHost, "sendMessage" | "roomBlocked">;
  readonly paths: Pick<JinnPaths, "homeDir" | "sessionsDir">;
  readonly bossPartnerId: string;
  /** Ordinary tasks keep their existing execution path. */
  readonly dispatchPlainTask?: (taskId: string) => Promise<boolean>;
  readonly resolveTaskThread?: (task: TaskRecord) => Promise<string>;
  readonly deliverPendingStages?: (parentId: string) => Promise<void>;
  readonly ownerNotifications?: {
    readonly hasGroupKey: (key: string) => boolean;
    readonly publish: (input: import("@shared/notifications").NotificationInput) => unknown;
  };
}

export interface WorkflowReconcileScope {
  readonly parentTaskId?: string;
  readonly taskId?: string;
}

export interface WorkflowReopenRequest {
  readonly parentTaskId: string;
  readonly targetTaskIds: readonly string[];
  readonly operationId: string;
  readonly feedback: string;
  readonly evidenceRefs: readonly string[];
}

export class WorkflowCoordinator {
  private readonly inFlightByParent = new Map<string, Promise<void>>();
  private readonly inFlightByTask = new Map<string, Promise<boolean>>();
  private readonly parentDirty = new Set<string>();
  private readonly waitingForLease = new Set<string>();
  private globalFlight: Promise<void> | null = null;
  private globalDirty = false;
  private readonly runner: CardRunner;
  private readonly unsubscribe: () => void;
  private disposed = false;

  constructor(private readonly deps: WorkflowCoordinatorDependencies) {
    this.runner = new CardRunner({ repo: deps.repo, service: deps.service, partners: deps.partners,
      resolveContext: snap => this.resolveContext(snap), onLeaseBusy: id => this.waitingForLease.add(id),
      onEscalation: (id, reason, occurrence, route) => route === "owner"
        ? this.notifyOwner(id, reason, occurrence) : this.wakeArbitration(id, reason, occurrence) });
    this.unsubscribe = deps.leases.onLeaseReleased(() => {
      if (this.disposed) return;
      const waiting = [...this.waitingForLease];
      this.waitingForLease.clear();
      for (const taskId of waiting) void this.reconcile({ taskId })
        .catch(error => console.error("[Jinn] Lease wake failed", error));
    });
  }

  dispose(): void {
    this.disposed = true;
    this.unsubscribe();
  }

  private async resolveContext(snap: NodeExecutionSnapshot): Promise<WorkflowContext> {
    const goal = snap.task.goalId ? await this.deps.threads.getGoal(snap.task.goalId) : null;
    const threadId = [snap.task.threadId, goal?.threadId, snap.parent?.threadId]
      .find(id => id && !this.deps.sessionHost.roomBlocked?.(id)) ?? await this.deps.resolveTaskThread?.(snap.task);
    if (!threadId) throw new Error("工作流任务缺少所属对话；无法派发。");
    const thread = await this.deps.threads.getThread(threadId);
    if (!thread) throw new Error("工作流所属对话不存在；无法派发。");
    if (snap.task.threadId !== threadId) await this.deps.repo.upsert({ id: snap.task.id, threadId });
    const cwd = snap.task.executionCwd ?? goal?.workspacePath ?? thread.workspacePath ?? thread.workspacePaths?.[0] ?? undefined;
    const fileIntent = /\b(code|repository|repo|implement|fix|test|file)\b|代码|仓库|修复|实现|文件|测试/iu;
    return { threadId, ...(cwd ? { cwd } : {}), homeDir: this.deps.paths.homeDir,
      deliveryKind: fileIntent.test(snap.task.title + " " + snap.task.description) ? "code" : "text" };
  }

  async reconcile(scope: WorkflowReconcileScope = {}): Promise<void> {
    if (this.disposed) return;
    if (scope.parentTaskId) {
      await this.runParent(scope.parentTaskId);
      return;
    }
    if (scope.taskId) {
      const task = await this.deps.repo.get(scope.taskId);
      if (!task) return;
      if (task.parentTaskId) await this.runParent(task.parentTaskId);
      else await this.runTask(task.id);
      return;
    }
    if (this.globalFlight) {
      this.globalDirty = true;
      return this.globalFlight;
    }
    const work = (async () => {
      try {
        do {
          this.globalDirty = false;
          await this.scanAll();
        } while (this.globalDirty && !this.disposed);
      } finally {
        this.globalFlight = null;
      }
    })();
    this.globalFlight = work;
    return work;
  }

  private async scanAll(): Promise<void> {
    await this.deps.repo.promoteSatisfiedWaitingTasks();
    await this.deps.repo.evaluateStartedFlows();
    const candidates = await this.deps.repo.listWorkflowReconcileCandidates();
    const parents = new Set(candidates.flatMap(task => task.parentTaskId ? [task.parentTaskId] : []));
    for (const entry of await this.deps.repo.listPendingStageUnlocks()) parents.add(entry.parentId);
    await Promise.all([
      ...[...parents].map(parent => this.runParent(parent)),
      ...candidates.filter(task => !task.parentTaskId).map(task => this.runTask(task.id)),
    ]);
  }

  private runParent(parentId: string): Promise<void> {
    const existing = this.inFlightByParent.get(parentId);
    if (existing) { this.parentDirty.add(parentId); return existing; }
    const work = (async () => {
      do {
        this.parentDirty.delete(parentId);
        await this.deps.repo.evaluateStageUnlockEligibility(parentId);
        await this.deps.deliverPendingStages?.(parentId);
        const parent = await this.deps.repo.get(parentId);
        if (parent?.status === "done") {
          await this.notifyOwner(parentId, "根任务已结束，请核对整包交付并向 Owner 汇总。", "complete:v" + parent.flowVersion);
        }
        const candidates = await this.deps.repo.listWorkflowReconcileCandidates();
        const results = await Promise.all(candidates.filter(task => task.parentTaskId === parentId)
          .map(task => this.runTask(task.id)));
        if (results.some(Boolean)) this.parentDirty.add(parentId);
      } while (this.parentDirty.has(parentId) && !this.disposed);
    })();
    this.inFlightByParent.set(parentId, work);
    void work.finally(() => { this.inFlightByParent.delete(parentId); this.parentDirty.delete(parentId); }).catch(() => undefined);
    return work;
  }

  private runTask(taskId: string): Promise<boolean> {
    const existing = this.inFlightByTask.get(taskId);
    if (existing) return existing;
    const work = (async () => {
      let changed = false;
      let previousRevision: number | undefined;
      for (let step = 0; step < 8 && !this.disposed; step++) {
        const snap = await this.deps.repo.getNodeExecutionSnapshot(taskId);
        if (!snap) break;
        if (!snap.task.parentTaskId && snap.task.status === "done" &&
            (snap.task.stages?.items.length || (await this.deps.repo.listChildren(taskId)).length)) {
          await this.notifyOwner(taskId, "根任务已结束，请核对整包交付并向 Owner 汇总。", "complete:v" + snap.task.flowVersion);
          break;
        }
        if (!snap.card) {
          if (isNodeDispatchReady(snap) && this.deps.dispatchPlainTask) {
            changed = (await this.deps.dispatchPlainTask(taskId)) || changed;
          }
          break;
        }
        // An idempotent replay cannot justify another parent scan.
        if (snap.card.revision === previousRevision) return false;
        previousRevision = snap.card.revision;
        if (!(await this.runner.advance(snap))) break;
        changed = true;
      }
      return changed;
    })();
    this.inFlightByTask.set(taskId, work);
    void work.finally(() => { this.inFlightByTask.delete(taskId); }).catch(() => undefined);
    return work;
  }

  /** Owner decisions belong in the visible conversation. */
  async notifyOwner(taskId: string, reason: string, occurrence: string): Promise<void> {
    const snap = await this.deps.repo.getNodeExecutionSnapshot(taskId);
    if (!snap) return;
    if (this.deps.ownerNotifications) {
      const groupKey = wfOpId("owner", taskId, occurrence);
      if (!this.deps.ownerNotifications.hasGroupKey(groupKey)) {
        this.deps.ownerNotifications.publish({ groupKey, kind: "needs_user", source: `task:${taskId}`,
          title: "工作流需要你确认", detail: reason, target: { page: "goals", ref: `task:${taskId}` } });
      }
      return;
    }
    const goal = snap.task.goalId ? await this.deps.threads.getGoal(snap.task.goalId) : null;
    const threadId = snap.task.threadId ?? goal?.threadId ?? snap.parent?.threadId;
    if (!threadId) throw new Error("无法找到需要 Owner 处理的主对话。");
    void this.deps.sessionHost.sendMessage({ threadId, triggerSource: "worker_callback",
      text: `工作流任务 ${taskId} 需要 Owner 处理。\n${reason}\n请向 Owner 汇总已确认的事实与待处理事项。\n记录：${occurrence}`
    }).catch(error => console.error("[Jinn] Workflow owner notification failed", taskId, error));
  }

  /** Wake a hidden, non-interactive boss session. Never wait for an agent turn under a workflow lock. */
  async wakeArbitration(taskId: string, reason: string, occurrence: string): Promise<void> {
    const snap = await this.deps.repo.getNodeExecutionSnapshot(taskId);
    if (!snap) return;
    const goal = snap.task.goalId ? await this.deps.threads.getGoal(snap.task.goalId) : null;
    const sourceId = snap.task.threadId ?? goal?.threadId ?? snap.parent?.threadId;
    const source = sourceId ? await this.deps.threads.getThread(sourceId) : null;
    if (!source) throw new Error("无法找到裁决所属的主对话。");
    const id = "thr-wf-" + wfDigest(wfOpId("arbitration", taskId, occurrence)).slice(0, 24);
    if (await this.deps.threads.getThread(id)) return;
    await this.deps.threads.upsertThread({
      id, title: "工作流裁决", partnerId: this.deps.bossPartnerId, goalId: snap.task.goalId,
      workspacePath: source.workspacePath, workspacePaths: source.workspacePaths,
      piSessionPath: join(this.deps.paths.sessionsDir, id + ".jsonl"),
      state: "idle", pinned: false, systemKind: "workflow_arbitration", updatedAt: new Date().toISOString(),
    });
    void this.deps.sessionHost.sendMessage({ threadId: id, triggerSource: "worker_callback",
      text: `工作流任务 ${taskId} 需要归因裁决。\n原因：${reason}\n请核对任务图、交付和验收实证，判断是否应重开上游或请求 Owner 介入。涉及不可逆动作须取得明确审批。`
    }).catch(error => console.error("[Jinn] Workflow arbitration wake failed", id, error));
  }

  /** Freeze in SQLite, confirm every external exit, then atomically invalidate the old results. */
  async reopenUpstream(request: WorkflowReopenRequest): Promise<{ readonly status: "reopened" | "input" | "reconcile"; readonly flowVersion?: number }> {
    const key = "reopen:" + request.parentTaskId;
    for (;;) {
      const existing = this.inFlightByParent.get(request.parentTaskId);
      if (!existing) break;
      await existing;
    }
    // Register the parent flight before any asynchronous operation can race this request.
    let result: { readonly status: "reopened" | "input" | "reconcile"; readonly flowVersion?: number } = { status: "reconcile" };
    const work = (async () => {
      result = await this.reopenInParent(request);
    })();
    this.inFlightByParent.set(request.parentTaskId, work);
    try { await work; } finally {
      if (this.inFlightByParent.get(request.parentTaskId) === work) this.inFlightByParent.delete(request.parentTaskId);
      this.parentDirty.delete(request.parentTaskId);
    }
    if (result.status === "reopened") void this.reconcile({ parentTaskId: request.parentTaskId })
      .catch(error => console.error("[Jinn] Reopen reconciliation failed", key, error));
    return result;
  }

  private async reopenInParent(request: WorkflowReopenRequest): Promise<{ readonly status: "reopened" | "input" | "reconcile"; readonly flowVersion?: number }> {
    const parent = await this.deps.repo.get(request.parentTaskId);
    if (!parent || !request.operationId.trim() || !request.targetTaskIds.length ||
        request.targetTaskIds.some(id => !id.trim()) || !request.feedback.trim()) {
      throw new Error("重开请求缺少父任务、操作编号、目标或反馈。");
    }
    const targetTaskIds = [...new Set(request.targetTaskIds)].sort();
    const operationId = wfOpId("reopen", parent.id, request.operationId);
    const requestDigest = wfDigest(JSON.stringify({ parentTaskId: parent.id, targetTaskIds,
      operationId: request.operationId, feedback: request.feedback, evidenceRefs: request.evidenceRefs }));
    const replay = await this.deps.repo.findCollaborationEventByOperation(targetTaskIds[0]!,
      `${operationId}:reopen:${targetTaskIds[0]}`);
    if (replay) {
      if (replay.requestDigest !== requestDigest) throw new Error("重开操作键对应的请求内容已变化。");
      const fields = replay.payload.fields;
      if (!fields || typeof fields !== "object" || !("flowVersion" in fields) || !Number.isSafeInteger(fields.flowVersion)) {
        throw new Error("重开记录缺少流程版本。");
      }
      return { status: "reopened", flowVersion: Number(fields.flowVersion) };
    }
    const targets = await Promise.all(request.targetTaskIds.map(id => this.deps.repo.getNodeExecutionSnapshot(id)));
    if (targets.some(snap => !snap || snap.task.parentTaskId !== parent.id)) throw new Error("重开目标不属于指定父任务。");
    if (targets.some(snap => snap && snap.parentReopenCount >= 2)) {
      for (const id of request.targetTaskIds) await this.runner.hold(id, "跨阶段重开已达到两次上限，请 Owner 裁决。", "input", "none");
      await this.notifyOwner(request.targetTaskIds[0]!, "跨阶段重开次数已达上限。", request.operationId);
      return { status: "input" };
    }
    const affectedTaskIds = await this.deps.service.computeAffectedDownstreamTaskIds(parent.id, request.targetTaskIds);
    const input = { parentTaskId: parent.id, expectedFlowVersion: parent.flowVersion, targetTaskIds,
      affectedTaskIds, operationId, requestDigest, actor: WORKFLOW_ACTOR };
    const paused = await this.deps.service.pauseTasksForReopenAtomic(input);
    const failures = await Promise.all(affectedTaskIds.map(async taskId => {
      const card = await this.deps.repo.getCollaboration(taskId);
      if (!card?.activeJobId) return null;
      const result = await this.deps.partners.cancelAndWait(card.activeJobId, { timeoutMs: 5000 })
        .catch(error => ({ status: "reconcile_required" as const, reason: String(error) }));
      if (result.status === "not_running" || (result.status === "confirmed_exited" && result.leaseReleased)) {
        const job = await this.deps.repo.getPartnerJobRecord(card.activeJobId);
        if (job && !["running", "queued"].includes(job.status)) {
          await this.deps.service.reconcileCollaborationJobFinished(job);
          return null;
        }
      }
      return { taskId, jobId: card.activeJobId, reason: result.status === "reconcile_required" ? result.reason : "退出未确认。" };
    }));
    const unresolved = failures.filter((item): item is NonNullable<typeof item> => item !== null);
    if (unresolved.length) {
      for (const item of unresolved) await this.runner.hold(item.taskId, `作业 ${item.jobId} 需核对。 ${item.reason}`, "reconcile", "none");
      await this.notifyOwner(unresolved[0]!.taskId, "下游作业退出未确认，重开已停止。", operationId);
      return { status: "reconcile" };
    }
    try {
      const reopened = await this.deps.service.reopenUpstreamAtomic({ ...input, expectedFlowVersion: paused.flowVersion,
        feedback: request.feedback, evidenceRefs: request.evidenceRefs });
      return { status: "reopened", flowVersion: reopened.flowVersion };
    } catch (error) {
      await this.notifyOwner(request.targetTaskIds[0]!, "下游已暂停，重开事务未完成。" + String(error), operationId);
      return { status: "reconcile" };
    }
  }
}
