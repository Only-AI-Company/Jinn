import { samePartnerSource } from "../partners/partnerSubjects";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type {
  CollaborationCriteria,
  CollaborationEventPayloadInput,
  CollaborationRoles,
  CollaborationSubject,
  PartnerJobRecord,
  PartnerJobEventType,
  PartnerJobStatus,
  TaskCollaborationEventRecord,
  TaskCollaborationRecord,
  TaskCompletionActor,
  TaskDeleteImpact,
  TaskDependencySummary,
  TaskInputRefEntry,
  TaskRecord,
  TaskStatus,
  TaskUpsertInput,
} from "@shared/domain";
import {
  TASK_COLLAB_CONFLICT_MARK,
  boardBucketOf,
  deriveChildAggregateStatus,
  type TaskCollabChecklistItem,
  type TaskCollabSummary,
  type TaskCollaborationDetailView,
  type TaskCollaborationHistoryQuery,
  type TaskUpdateInputRefsResult,
  type UserVerdictItemInput,
} from "@shared/taskIpc";
import { formatResourceRef, parseResourceRef } from "@shared/resourceRefs";
import type { CursorPage } from "@shared/pagination";
import type { TaskListItem } from "@shared/taskIpc";
import { TASK_STATUS_LABELS } from "@shared/resourceLabels";
import type { ArtifactService } from "./artifactService";
import type { DomainChanges } from "./domainChanges";
import type { ResourceLeaseCoordinator } from "./resourceLeaseCoordinator";
import {
  buildAcceptanceContract,
  computeFileIdentity,
  manifestSha256Of,
  parseAndVerifyVerdict,
  textIdentity,
  type DeliveryManifestItem,
  type VerdictTarget,
  type VerdictParseOutcome,
} from "./verdictParser";
import type {
  CollaborationSettleResult,
  CollaborationSnapshotPatch,
  CollaborationTaskPatch,
  TaskFlowOperation,
  TaskFlowWriteResult,
  TaskListFilter,
  TaskRepository,
  WorkflowReopenInput,
  ReopenUpstreamInput,
} from "../storage/taskRepository";
import type { RunLifecycleRepository } from "../storage/runLifecycleRepository";

function receiptBlocker(status: "failed" | "needs_user", summary: string, legacyJobId?: string): string {
  const prefix = legacyJobId ? `伙伴作业 ${legacyJobId} ` : "伙伴执行";
  return `${prefix}${status === "failed" ? "失败" : "待确认"}${summary ? `：${summary}` : "。"}`;
}

export interface TaskRemoveOptions {
  readonly confirmed?: boolean;
  readonly cascadeChildren?: boolean;
}

const ALLOWED_TRANSITIONS: Readonly<Record<TaskStatus, readonly TaskStatus[]>> = {
  pending: ["pending", "running", "waiting", "blocked", "done", "cancelled"],
  waiting: ["pending", "running", "waiting", "blocked", "done", "cancelled"],
  blocked: ["pending", "running", "waiting", "blocked", "done", "cancelled"],
  // A live run's completion is settled by the run, not by an ordinary edit. Waiting/blocked/progress
  // checkpoints are allowed while it runs; finishing or cancelling it needs the execution stopped first.
  // A stale "running" row with no live run may be corrected by the person.
  running: ["running", "pending", "waiting", "blocked", "done", "cancelled"],
  // Terminal states: `done` may reopen to active/pending states but cannot flip straight to
  // `cancelled`; `cancelled` must explicitly reopen to `pending` before any other transition.
  done: ["done", "pending", "running", "waiting", "blocked"],
  cancelled: ["cancelled", "pending"],
};

const REASON_FOR_BLOCK = "请先停止正在执行的对话，或等待其结束，再改变状态。";
/** Pure-text delivery payloads at or under this size are carried in the event itself; larger
 * texts belong in the blob store, never in an unbounded SQLite column. */
const INLINE_TEXT_BUDGET_BYTES = 16 * 1024;
/** Per-delivery file budget: a delivery above this fails closed and the reviewer decides. */
const DELIVERY_FILE_BUDGET_BYTES = 32 * 1024 * 1024;
/** Structured input references a task carries (V2.1 §4.2): refs + provenance, bounded. */
const MAX_INPUT_REFS = 32;

/**
 * Durable work-item service for Tasks that may span multiple Runs and days.
 * The single writer of Task lifecycle: transitions, live-run ownership, deletion impact and completion provenance.
 */
export class TaskService {
  constructor(
    private readonly repo: TaskRepository,
    private readonly changes?: Pick<DomainChanges, "notify">,
    private readonly runs?: Pick<RunLifecycleRepository, "attachTaskToActiveRun" | "hasLiveRunForTask">,
    private readonly revokeBrowserScope?: (taskId: string) => void,
    /** Partner deliverables: registered BEFORE the receipt, idempotently, full-location dedupe. */
    private readonly deliverables?: Pick<ArtifactService, "recordPartnerDeliverables">,
    /** Large text deliveries spill here (J03/four-layer storage: SQLite carries only hashes). */
    private readonly blobs?: { spillLargeOutput(label: string, content: string, scopeId?: string): { blobPath: string; totalBytes: number } },
    /** Called after a coordinated write that may have left a stage in `pending_wake` (V2.1 F5):
     * the host wires this to the unlock drain so the wake fires right after the commit. */
    private readonly stageUnlockTrigger?: () => void,
    /** Called after a task write may have promoted scheduled/dependency triggers to `pending_wake` (v21). */
    private readonly taskTriggerDrain?: (taskId?: string) => void,
    /** Optional workspace lease coordinator used when clearing reconciled collaboration jobs. */
    private readonly leaseCoordinator?: Pick<ResourceLeaseCoordinator, "listActiveLeases" | "resolveReconciliation">,
  ) {}

  computeAffectedDownstreamTaskIds(parentTaskId: string, targetTaskIds: readonly string[]): Promise<readonly string[]> {
    return this.repo.computeAffectedDownstreamTaskIds(parentTaskId, targetTaskIds);
  }

  pauseTasksForReopenAtomic(input: WorkflowReopenInput): Promise<{ readonly flowVersion: number }> {
    return this.repo.pauseTasksForReopenAtomic(input);
  }

  reopenUpstreamAtomic(input: ReopenUpstreamInput): Promise<{ readonly flowVersion: number }> {
    return this.repo.reopenUpstreamAtomic(input);
  }

  /**
   * Stage CRUD on one parent (V2.1 §3.2): add / rename / reorder / remove under the
   * `expectedFlowVersion` CAS. Renaming is a pure description write and never bumps the version;
   * removing requires an empty stage. A stage that woke in this transaction is drained right after.
   */
  async updateTaskFlowStages(input: {
    readonly taskId: string;
    readonly expectedFlowVersion: number;
    readonly operation: TaskFlowOperation;
  }): Promise<TaskFlowWriteResult> {
    const result = await this.repo.applyTaskFlowStages(input);
    this.changes?.notify("goals");
    if (result.wokeStages.length > 0) this.stageUnlockTrigger?.();
    return result;
  }

  /**
   * First attach / cross-stage move of a child onto one of its parent's stages (V2.1 §3.2):
   * the in-flight and done-stage guards live in the repository's coordination transaction; this
   * door only wires the notifications and the post-commit drain.
   */
  async moveTaskToStage(input: {
    readonly taskId: string;
    readonly expectedFlowVersion: number;
    readonly toStepId: string;
  }): Promise<TaskFlowWriteResult> {
    const result = await this.repo.moveTaskToStage(input);
    this.changes?.notify("goals");
    if (result.wokeStages.length > 0) this.stageUnlockTrigger?.();
    return result;
  }

  /** The host wiring that consumes pending_wake stages right after a coordinating commit. */
  private triggerStageUnlockDrain(): void {
    this.stageUnlockTrigger?.();
  }

  listTasks(filter?: TaskListFilter): Promise<readonly TaskRecord[]> {
    return this.repo.list(filter);
  }

  async listTasksPage(filter?: TaskListFilter): Promise<CursorPage<TaskListItem>> {
    const page = await this.repo.listPage(filter);
    // Two batched reads for the whole page (never a query per row). Counts and the `needsMe`
    // filter were aggregated by the repository BEFORE pagination, so a hit on the last page
    // still shows in this page's totals. The board bucket and child progress are new read-only
    // projections (V2.1 §5.1/§5.2) and never change what an existing summary field means.
    const ids = page.items.map((item) => item.id);
    const [summaries, progress, depMap, scheduleMap] = await Promise.all([
      this.repo.listCollaborationSummaries(ids),
      this.repo.listChildProgress(ids),
      this.repo.listDependencySummaryMap(ids),
      this.repo.listTaskSchedulesMap(ids),
    ]);
    const byTask = new Map(summaries.map((summary) => [summary.taskId, summary]));
    const progressByParent = new Map(progress.map((row) => [row.parentId, row]));
    return {
      ...page,
      items: page.items.map((task) => {
        const summary = byTask.get(task.id);
        const childProgress = progressByParent.get(task.id);
        const depSummary = depMap.get(task.id) ?? null;
        const schedule = scheduleMap.get(task.id) ?? null;
        return {
          ...task,
          collabSummary: summary ? this.collabSummaryOf(summaryOf(summary)) : null,
          boardBucket: boardBucketOf({
            status: task.status,
            collab: summary
              ? { phase: summary.phase, started: summary.startedEventId !== null, reviewerPresent: reviewerPresentOf(summary.rolesJson) }
              : null,
          }),
          childProgress: childProgress
            ? {
                total: childProgress.total,
                done: childProgress.done,
                blocked: childProgress.blocked,
                running: childProgress.running,
                waiting: childProgress.waiting,
                pending: childProgress.pending,
                cancelled: childProgress.cancelled,
                aggregateStatus: deriveChildAggregateStatus(childProgress),
              }
            : null,
          dependencySummary: depSummary,
          schedule,
        };
      }),
    };
  }

  /** Batched collaboration summary map for callers like `TaskWorkbenchService.detail` (children). */
  async listCollabSummaryMap(taskIds: readonly string[]): Promise<ReadonlyMap<string, TaskCollabSummary>> {
    if (taskIds.length === 0) return new Map();
    const summaries = await this.repo.listCollaborationSummaries(taskIds);
    return new Map(summaries.map((summary) => [summary.taskId, this.collabSummaryOf(summaryOf(summary))]));
  }

  /** One card's list projection, in the person's words (product §3: 阶段、处理人、下一步). */
  private collabSummaryOf(summary: CollabSummaryInput): TaskCollabSummary {
    const working = summary.activeJobId !== null;
    const hasDelivery = summary.deliveryEventId !== null;
    const needsMe = summary.phase === "review" && summary.reviewerIsUser
      && summary.hold === "none" && hasDelivery && !summary.verdictRecorded;
    const readyToSettle =
      summary.hold === "none" &&
      !working &&
      hasDelivery &&
      (summary.phase === "settle" ||
        (summary.phase === "review" && summary.verdictRecorded) ||
        (summary.phase === "execute" && !summary.reviewerPresent));
    let handlerLabel: string | null = summary.executorLabel;
    let nextStep: string;
    switch (summary.phase) {
      case "plan":
        nextStep = "等开始执行";
        break;
      case "execute":
        if (summary.hold === "paused") {
          nextStep = working ? "已暂停新工作；执行者仍在收尾" : "已暂停；可恢复或改派";
        } else if (summary.hold === "input") {
          nextStep = "请先处理下方问题，再继续推进。";
        } else if (summary.hold === "reconcile") {
          nextStep = "正在核对上次执行结果";
        } else if (readyToSettle) {
          nextStep = "交付已登记，待结算";
        } else {
          nextStep = working ? "执行者正在处理" : "等待派发执行";
        }
        break;
      case "review":
        handlerLabel = summary.reviewerIsUser ? "你" : summary.reviewerLabel;
        if (summary.hold === "none") {
          if (summary.verdictRecorded) {
            nextStep = "验收通过，等结算";
          } else if (needsMe) {
            handlerLabel = "你";
            nextStep = "等你逐项验收本次交付";
          } else {
            nextStep = "验收人核对中";
          }
        } else if (summary.hold === "input") {
          nextStep = "补证后重新验收";
        } else if (summary.hold === "paused") {
          nextStep = "验收已暂停；可恢复";
        } else {
          nextStep = "正在核对上次结果";
        }
        break;
      case "settle":
        nextStep = "验收通过，等结算";
        break;
    }
    return {
      phase: summary.phase,
      hold: summary.hold,
      holdReason: summary.holdReason,
      deliveryCount: summary.deliveryCount,
      handlerLabel,
      working,
      needsMe,
      needsMeReason: needsMe ? "轮到你验收：请逐项核对本次交付" : null,
      readyToSettle,
      hasDelivery,
      nextStep,
    };
  }

  /** The collaboration side of one Task detail: card, same summary as lists, checklist, first page. */
  async collaborationDetail(taskId: string): Promise<TaskCollaborationDetailView | null> {
    const card = await this.repo.getCollaboration(taskId);
    if (!card) return null;
    const eventsPage = await this.repo.listCollaborationEvents(taskId, { limit: 20 });
    const deliveryCountRow = await this.repo.listCollaborationSummaries([taskId]);
    const summary = this.collabSummaryOf({
      phase: card.phase,
      hold: card.hold,
      holdReason: card.holdReason,
      activeJobId: card.activeJobId,
      deliveryEventId: card.deliveryEventId,
      verdictRecorded: card.verdictEventId !== null,
      deliveryCount: deliveryCountRow[0]?.deliveryCount ?? 0,
      executorLabel: card.roles.executor.displayName,
      reviewerPresent: card.roles.reviewer !== null,
      reviewerIsUser: card.roles.reviewer !== null && card.roles.reviewer.kind === "user",
      reviewerLabel: card.roles.reviewer === null ? "免验收" : card.roles.reviewer.displayName,
    });
    return {
      card,
      summary,
      checklist: await this.checklistOf(card),
      events: eventsPage.items,
      eventsTotal: eventsPage.total,
      eventsHasMore: eventsPage.hasMore,
      eventsCursor: eventsPage.nextCursor,
    };
  }

  collaborationEventsPage(taskId: string, query?: TaskCollaborationHistoryQuery): Promise<CursorPage<TaskCollaborationEventRecord>> {
    return this.repo.listCollaborationEvents(taskId, query);
  }

  /**
   * The CURRENT definition's checklist with its latest verdict state. A stale verdict (older
   * definition) never shows: after a criteria change the old conclusions are void, so the list
   * shows 未判定 until a new verdict lands.
   */
  private async checklistOf(card: TaskCollaborationRecord): Promise<readonly TaskCollabChecklistItem[]> {
    const verdict = await this.repo.latestVerdictEvent(card.taskId, card.definitionVersion);
    type Decision = { readonly criterionId: unknown; readonly decision: unknown; readonly reason: unknown };
    const decisions = new Map<string, { readonly decision: "pass" | "reject" | "missing"; readonly reason: string | null }>();
    if (verdict && verdict.payload.schemaVersion === 1) {
      const fields = verdict.payload.fields as { readonly items?: unknown } | null;
      if (fields && Array.isArray(fields.items)) {
        for (const raw of fields.items as readonly Decision[]) {
          if (typeof raw.criterionId !== "string") continue;
          if (raw.decision !== "pass" && raw.decision !== "reject" && raw.decision !== "missing") continue;
          decisions.set(raw.criterionId, { decision: raw.decision, reason: typeof raw.reason === "string" ? raw.reason : null });
        }
      }
    }
    return card.criteria.items.map((criterion) => {
      const decided = decisions.get(criterion.id);
      return {
        criterionId: criterion.id,
        text: criterion.text,
        decision: decided?.decision ?? null,
        reason: decided?.reason ?? null,
      };
    });
  }

  getTask(id: string): Promise<TaskRecord | null> {
    return this.repo.get(id);
  }

  private async liveRunHeld(task: TaskRecord): Promise<boolean> {
    if (!this.runs) return false;
    try {
      return await this.runs.hasLiveRunForTask(task.id);
    } catch {
      // An unreadable holder check must not silently release protection.
      return true;
    }
  }

  async upsertTask(input: TaskUpsertInput, actor: TaskCompletionActor = "user"): Promise<TaskRecord> {
    const existing = input.id ? await this.repo.get(input.id) : null;
    const requestedStatus: TaskStatus = input.status ?? existing?.status ?? "pending";
    // A collaborated task is driven by its card: the ordinary door may keep checkpoints flowing but
    // may not hand-write the states and links that belong to the collaboration flow (Owner ruling,
    // 2026-12-22: ordinary tasks keep their exact old behavior).
    const card = existing ? await this.repo.getCollaboration(existing.id) : null;
    if (card) this.assertOrdinaryWriteOnCollaboratedTask(input, existing!, requestedStatus);
    // Cancelling a collaborated task is one atomic write: the card closes and the task row turns
    // in the same transaction — never two writes, never a swallowed failure (Owner ruling 2).
    if (card && input.status === "cancelled" && existing!.status !== "cancelled") {
      if (card.hold === "reconcile") {
        throw new Error("协作卡处于待核对状态；未知结果须先核对，未取消。");
      }
      if (card.activeJobId !== null) {
        throw new Error(`协作卡有在途委派（${card.activeJobId}）；请先等待或取消在途作业，未取消。`);
      }
      const extraFields = Object.keys(input).filter((key) => !["id", "status", "completionNote"].includes(key));
      if (extraFields.length > 0) {
        throw new Error(`取消协作任务时不能同时修改 ${extraFields.join("、")}；请单独提交，未取消。`);
      }
      const operationId = `cancel:${existing!.id}:${randomUUID().slice(0, 8)}`;
      await this.repo.appendCollaborationEvent({
        taskId: existing!.id,
        expectedRevision: card.revision,
        kind: "close",
        actor: collaborationActorOf(actor),
        operationId,
        requestDigest: createHash("sha256").update(operationId).digest("hex"),
        payload: { schemaVersion: 1, fields: { reason: input.completionNote?.trim() || "任务已取消。" } },
        taskPatch: { status: "cancelled" },
      });
      this.revokeBrowserScope?.(existing!.id);
      // 祖先失效与下游重锁已在同一写事务内完成（V2.1 F2/F3/F6）。
      this.changes?.notify("goals");
      const cancelled = await this.repo.get(existing!.id);
      if (!cancelled) throw new Error("任务已取消，但读取回执失败；请重新查询。");
      return cancelled;
    }
    // Subtask links stay acyclic, self-free and inside one goal's scope, whatever writes them.
    if (input.parentTaskId) {
      await this.assertParentLink(input.id ?? existing?.id, input.parentTaskId,
        input.goalId !== undefined ? input.goalId : existing?.goalId ?? null);
    }
    const heldByLiveRun = existing ? await this.liveRunHeld(existing) : false;
    if (existing && requestedStatus !== existing.status) {
      const allowed = ALLOWED_TRANSITIONS[existing.status];
      if (!allowed.includes(requestedStatus)) {
        const why =
          existing.status === "running" && requestedStatus === "done"
            ? "执行中的任务不能直接勾选完成；请先停止或等待执行结束，再核验完成。"
            : existing.status === "cancelled"
              ? `已取消的任务不能直接改为「${TASK_STATUS_LABELS[requestedStatus]}」，请先重开为待处理。`
              : `任务状态不能从「${TASK_STATUS_LABELS[existing.status]}」直接改为「${TASK_STATUS_LABELS[requestedStatus]}」。`;
        throw new Error(`${why}${heldByLiveRun ? REASON_FOR_BLOCK : "任务保持原状态。"}`);
      }
      if (heldByLiveRun && ["done", "cancelled", "pending"].includes(requestedStatus)) {
        const lead = existing.status === "running" && requestedStatus === "done"
          ? "执行中的任务不能直接勾选完成；"
          : "";
        throw new Error(`${lead}任务正被一次执行持有，不能改为「${TASK_STATUS_LABELS[requestedStatus]}」；${REASON_FOR_BLOCK}任务保持原状态。`);
      }
    }
    const preserveThread =
      heldByLiveRun && Boolean(existing?.threadId) && input.threadId !== undefined && input.threadId !== existing?.threadId;
    // Reopening, completing, cancelling or changing the actual work invalidates its prior delegation.
    if (existing && (["done", "cancelled"].includes(requestedStatus)
      || ["done", "cancelled"].includes(existing.status)
      || (["title", "description", "boundaries", "acceptanceCriteria", "threadId", "goalId", "parentTaskId"] as const)
        .some((key) => input[key] !== undefined && input[key] !== existing[key]))) {
      this.revokeBrowserScope?.(existing.id);
    }
    const saved = await this.repo.upsert(
      preserveThread ? { ...input, threadId: existing!.threadId } : input,
      { actor, note: input.completionNote ?? null },
    );
    if (saved.status === "running" && this.runs) {
      let linked = false;
      if (saved.threadId) {
        try {
          linked = await this.runs.attachTaskToActiveRun(saved.threadId, saved.id);
        } catch {
          linked = await this.runs.hasLiveRunForTask(saved.id).catch(() => false);
        }
      }
      if (!linked) {
        const restore: TaskStatus = existing && existing.status !== "running" ? existing.status : "pending";
        const completedAt = restore === "done" ? (existing?.completedAt ?? new Date().toISOString()) : null;
        await this.repo.restoreStatus(
          saved.id,
          restore,
          completedAt,
          restore === "done"
            ? { completedBy: existing?.completedBy ?? null, completionNote: existing?.completionNote ?? null }
            : undefined,
        );
        this.changes?.notify("goals");
        throw new Error(`当前执行无法关联到任务；任务已恢复为${TASK_STATUS_LABELS[restore]}。一个执行实例只关联一个主任务。`);
      }
    }
    // A parent that just left its dormant state opens its first eligible stage; an unlock-state
    // migration only — never a flow-version change (V2.1 F1). Child semantic writes coordinated
    // their parent flow, stage evaluation and ancestor invalidation inside the repository's own
    // write transaction, so nothing is invalidated again here.
    let shouldDrain = false;
    if (existing && existing.status === "pending" && ["running", "waiting", "blocked"].includes(saved.status)) {
      try {
        const evaluation = await this.repo.evaluateStageUnlockEligibility(saved.id);
        if (evaluation !== null && evaluation.wokeStages.length > 0) shouldDrain = true;
      } catch (error) {
        // The evaluation runs in its own transaction AFTER the status write landed; a concurrent
        // semantic write may have bumped the flow version in between (CAS conflict). That writer's
        // own in-transaction evaluation now sees the started parent and promotes, so failing the
        // already-committed status write here would be wrong — log and let the drain sweep repair.
        console.warn(`[Jinn StageUnlock] parent-start evaluation skipped for ${saved.id}: ${error instanceof Error ? error.message : String(error)}`);
        shouldDrain = true;
      }
    }
    // Only coordinated writes can leave a pending_wake behind; checkpoints skip the drain scan.
    const semanticChildWrite =
      (existing === null && Boolean(saved.parentTaskId)) ||
      (existing !== null && existing.parentTaskId !== saved.parentTaskId) ||
      (existing !== null && existing.status !== saved.status &&
        (["done", "cancelled"].includes(saved.status) || ["done", "cancelled"].includes(existing.status)));
    if (shouldDrain || semanticChildWrite) this.triggerStageUnlockDrain();

    // v21/v22: pure state persistence for dependencies & downstream triggers.
    // Creation / writes NEVER fire execution directly; the locked 10s resident Task Tick sweeps `pending_wake`.
    if (input.dependsOnTaskIds !== undefined) {
      await this.repo.setDependencies(saved.id, input.dependsOnTaskIds);
    }
    if (saved.status === "done" && existing?.status !== "done") {
      await this.repo.evaluateDependentTriggers(saved.id);
      this.taskTriggerDrain?.(saved.id);
    } else if (existing?.status === "done" && saved.status !== "done") {
      await this.repo.reblockDependentTriggersIfReopened(saved.id);
    }

    this.changes?.notify("goals");
    return (await this.repo.get(saved.id)) ?? saved;
  }

  /** Lists upstream dependencies (`blocked by`) for one task. */
  listDependenciesOf(taskId: string): Promise<readonly TaskDependencySummary[]> {
    return this.repo.listDependenciesOf(taskId);
  }

  /** Lists downstream tasks (`blocks`) depending on this task. */
  listDependentsOf(taskId: string): Promise<readonly TaskDependencySummary[]> {
    return this.repo.listDependentsOf(taskId);
  }

  /** Returns the pure Tick schedule bound to `task:<taskId>`, or null when unscheduled. */
  async getTaskScheduleSummary(taskId: string): Promise<import("@shared/domain").TaskScheduleSummary | null> {
    const map = await this.repo.listTaskSchedulesMap([taskId]);
    return map.get(taskId) ?? null;
  }

  /** Persists explicit manual execution order for a list/column/stage slice (v21). */
  async reorderTasks(orderedIds: readonly string[]): Promise<void> {
    await this.repo.reorderTasks(orderedIds);
    this.changes?.notify("goals");
  }

  /** Moves one task to the top of the manual execution queue (v21). */
  async moveTaskToTop(taskId: string): Promise<void> {
    await this.repo.moveTaskToTop(taskId);
    this.changes?.notify("goals");
  }

  /** Replaces peer dependencies (`blocked by`) with cycle guard and auto-wake evaluation (v21). */
  async setTaskDependencies(
    taskId: string,
    dependsOnTaskIds: readonly string[],
  ): Promise<{ readonly dependencies: readonly TaskDependencySummary[]; readonly woke: boolean }> {
    const result = await this.repo.setDependencies(taskId, dependsOnTaskIds);
    if (result.woke) this.taskTriggerDrain?.();
    this.changes?.notify("goals");
    return result;
  }

  /** Owner ruling 2026-12-22: on a collaborated task the ordinary door keeps checkpoints flowing
   * but may not hand-write what the collaboration flow owns. Ordinary tasks are untouched. */
  private assertOrdinaryWriteOnCollaboratedTask(input: TaskUpsertInput, existing: TaskRecord, requestedStatus: TaskStatus): void {
    if (input.status === "waiting") {
      throw new Error("协作任务的等待状态由协作派发写入；普通更新不能手写 waiting（请用 partner_delegate 传 collaboration 参数），任务未改动。");
    }
    if (input.status === "done") {
      throw new Error("协作任务必须经指定验收结算完成；普通更新不能直接标记完成（请先通过 tool_search 加载 task_collaborate，改用 task_collaborate(action='settle', completionNote=...)），任务未改动。");
    }
    if (input.partnerJobId !== undefined) {
      throw new Error("协作任务的伙伴作业由协作派发关联；普通更新不能手写 partnerJobId（请用 partner_delegate 传 collaboration 参数），任务未改动。");
    }
    if (input.acceptanceCriteria !== undefined) {
      throw new Error("协作后的验收标准在协作卡内维护；acceptanceCriteria 已是只读投影，请先通过 tool_search 加载 task_collaborate 并走协作变更（task_collaborate action='change'），任务未改动。");
    }
    for (const [field, label] of [["title", "标题"], ["description", "描述"], ["boundaries", "边界"]] as const) {
      const value = input[field];
      if (value !== undefined && value !== existing[field]) {
        throw new Error(`协作任务的需求文本须走协作变更动作（请通过 tool_search 加载 task_collaborate 并调用 action='change'）；普通更新不能改${label}，任务未改动。`);
      }
    }
    if (input.goalId !== undefined && input.goalId !== existing.goalId) {
      throw new Error("协作任务的范围变更须走协作变更动作（task_collaborate action='change'）；普通更新不能移动目标，任务未改动。");
    }
    if (input.threadId !== undefined && input.threadId !== existing.threadId) {
      throw new Error("协作任务的执行对话由协作流程维护；普通更新不能移动对话，任务未改动。");
    }
    if (input.parentTaskId !== undefined && input.parentTaskId !== existing.parentTaskId) {
      throw new Error("协作卡的挂接变更须走协作变更（task_collaborate action='change'）或阶段移动（先通过 tool_search 加载 task_plan 并调用 action='move_stage'）；普通更新不能移动协作卡，任务未改动。");
    }
  }

  /** Subtask links stay acyclic, self-free and within one goal's scope, whoever writes them. */
  private async assertParentLink(
    childId: string | undefined,
    parentTaskId: string,
    childGoalId: string | null,
  ): Promise<void> {
    if (childId && parentTaskId === childId) {
      throw new Error("任务不能以自己为父任务；任务未改动。");
    }
    const parent = await this.repo.get(parentTaskId);
    if (!parent) {
      throw new Error(`父任务 ${parentTaskId} 不存在；任务未改动。`);
    }
    if (childGoalId && parent.goalId && parent.goalId !== childGoalId) {
      throw new Error(`子任务不能跨目标挂接（父任务 ${parentTaskId} 属于目标 ${parent.goalId}）；任务未改动。`);
    }
    let cursor: string | null = parentTaskId;
    const seen = new Set<string>(childId ? [childId] : []);
    while (cursor && !seen.has(cursor)) {
      seen.add(cursor);
      const row = await this.repo.get(cursor);
      if (!row) break;
      if (childId && row.parentTaskId === childId) {
        throw new Error(`挂接会形成环（${childId} ↔ ${cursor}）；任务未改动。`);
      }
      cursor = row.parentTaskId;
    }
  }

  /** Caller supplies a concrete evidence note; the host checks ownership and records its source. */
  async completeCurrentTask(id: string, threadId: string, completionNote: string): Promise<TaskRecord> {
    const note = completionNote.trim();
    if (!note || Buffer.byteLength(note) > 4096) throw new Error("完成任务需要具体核验依据（最多 4096 字节）。任务未改动。");
    if (!this.runs) throw new Error("当前执行记录服务不可用；任务未改动。");
    const task = await this.repo.get(id);
    if (!task) throw new Error("未找到任务；任务未改动。");
    if (!(await this.repo.completeCurrentTask(id,threadId,note))) {
      throw new Error("只有当前对话唯一正在执行且持有该任务时，才能确认普通任务完成；请先核对任务状态及实际执行归属。任务未改动。");
    }
    this.revokeBrowserScope?.(id);
    // 阶段成员的完成可能使下一阶段进入 pending_wake（V2.1 F3/F5）；提交后立刻尝试消费。
    this.triggerStageUnlockDrain();
    await this.repo.evaluateDependentTriggers(id);
    this.taskTriggerDrain?.(id);
    this.changes?.notify("goals");
    const saved = await this.repo.get(id);
    if (!saved) throw new Error("任务已更新，但读取回执失败；请重新查询。");
    return saved;
  }

  private async inspectDeleteImpact(id: string): Promise<{
    readonly impact: TaskDeleteImpact;
    readonly descendants: readonly TaskRecord[];
    readonly descendantBlocker: string | null;
  } | null> {
    const task = await this.repo.get(id);
    if (!task) return null;
    const descendants = await this.collectDescendants(id);
    const hasLiveRun = await this.liveRunHeld(task);
    const jobRow = task.partnerJobId ? await this.repo.findPartnerJobRef(task.partnerJobId) : null;
    const linkedJob = jobRow
      ? { id: jobRow.id, status: jobRow.status as PartnerJobStatus, partnerId: jobRow.partnerId }
      : null;
    const jobActive = jobRow ? jobRow.status === "queued" || jobRow.status === "running" : false;
    const card = await this.repo.getCollaboration(id);
    const collaboration = card
      ? { hold: card.hold, activeJobId: card.activeJobId }
      : null;
    let descendantBlocker: string | null = null;
    for (const child of descendants) {
      if (await this.liveRunHeld(child)) {
        descendantBlocker = `子任务「${child.title}」正被一次执行持有；请先停止或等待执行结束。`;
        break;
      }
      if (child.partnerJobId) {
        const childJob = await this.repo.findPartnerJobRef(child.partnerJobId);
        if (childJob && (childJob.status === "queued" || childJob.status === "running")) {
          descendantBlocker = `子任务「${child.title}」关联的伙伴任务 ${childJob.id} 仍在运行；请先等待或取消它。`;
          break;
        }
      }
      const childCard = await this.repo.getCollaboration(child.id);
      if (childCard !== null) {
        if (childCard.hold === "reconcile") {
          descendantBlocker = `子任务「${child.title}」的协作卡处于待核对状态；未知结果须先核对。`;
          break;
        }
        if (childCard.activeJobId !== null) {
          descendantBlocker = `子任务「${child.title}」的协作卡仍有在途委派（${childCard.activeJobId}）；请先等待或取消它。`;
          break;
        }
      }
    }
    let reason: string | null = null;
    if (hasLiveRun) reason = "任务正被一次执行持有；请先停止或等待执行结束，删除才会保留完整执行记录。";
    else if (jobActive && linkedJob) reason = `关联的伙伴任务 ${linkedJob.id} 仍在运行；请先等待或取消它。`;
    else if (collaboration?.hold === "reconcile") reason = "协作卡处于待核对状态；未知结果须先核对，不能删除。";
    else if (collaboration?.activeJobId !== null && collaboration !== null) reason = `协作卡仍有在途委派（${collaboration.activeJobId}）；请先等待或取消它。`;
    else if (descendantBlocker) reason = descendantBlocker;
    else if (descendants.length > 0) reason = `还有 ${descendants.length} 个子任务；需要明确确认连同子任务一起处理，或先移走它们。`;
    const collaborationBlocked = collaboration !== null && (collaboration.hold === "reconcile" || collaboration.activeJobId !== null);
    return {
      impact: {
        task,
        children: descendants.map((child) => ({ id: child.id, title: child.title, status: child.status })),
        hasLiveRun,
        linkedJob,
        collaboration,
        canDelete: !hasLiveRun && !jobActive && descendantBlocker === null && !collaborationBlocked,
        reason,
      },
      descendants,
      descendantBlocker,
    };
  }

  async getTaskDeleteImpact(id: string): Promise<TaskDeleteImpact | null> {
    const inspected = await this.inspectDeleteImpact(id);
    return inspected ? inspected.impact : null;
  }

  async removeTask(id: string, options: TaskRemoveOptions = {}): Promise<boolean> {
    const inspected = await this.inspectDeleteImpact(id);
    if (!inspected) return false;
    const { impact, descendants, descendantBlocker } = inspected;
    if (impact.hasLiveRun) throw new Error(`不能删除：${impact.reason ?? "任务正被一次执行持有。"}`);
    const jobActive = impact.linkedJob && (impact.linkedJob.status === "queued" || impact.linkedJob.status === "running");
    if (jobActive) throw new Error(`不能删除：${impact.reason ?? "关联的伙伴任务仍在运行。"}`);
    if (descendants.length > 0 && options.cascadeChildren === true) {
      if (descendantBlocker) throw new Error(`不能删除：${descendantBlocker}`);
    } else if (descendants.length > 0) {
      throw new Error(`不能删除：${impact.reason ?? "还有子任务。"}任务保持原状。`);
    }
    const needsConfirm =
      descendants.length > 0 ||
      (impact.linkedJob !== null && impact.task.status !== "done" && impact.task.status !== "cancelled") ||
      (impact.collaboration !== null && impact.task.status !== "done" && impact.task.status !== "cancelled");
    if (needsConfirm && options.confirmed !== true) {
      throw new Error("删除这个任务会影响其子任务或关联记录；请在确认影响范围后再删除，任务保持原状。");
    }
    const idsToDelete = [...[...descendants].reverse().map((child) => child.id), id];
    const deletedCount = await this.repo.removeBatch(idsToDelete);
    if (deletedCount > 0) {
      for (const taskId of idsToDelete) this.revokeBrowserScope?.(taskId);
      // 阶段成员变化与祖先失效（删除 done 子成果使父卡旧结论失效，W00 旁路必修项 3 / V2.1 F6）
      // 都已在 removeBatch 的同一写事务内完成；提交后立刻尝试消费可能出现的 pending_wake。
      this.triggerStageUnlockDrain();
      this.changes?.notify("goals");
      return true;
    }
    return false;
  }

  /**
   * Propagates a finished PartnerJob's terminal outcome to any non-terminal Tasks linked via
   * `partnerJobId`. Never marks a Task `done` directly — Boss or independent review still verifies.
   */
  async reconcilePartnerJobFinished(
    job: Pick<PartnerJobRecord, "id" | "partnerId" | "status" | "resultSummary">,
  ): Promise<readonly TaskRecord[]> {
    const linked = await this.repo.findByPartnerJobId(job.id);
    if (linked.length === 0) return [];
    const summarySnippet = (job.resultSummary ?? "").replace(/\s+/gu, " ").trim().slice(0, 240);
    const updated: TaskRecord[] = [];
    for (const task of linked) {
      if (task.status === "done" || task.status === "cancelled") continue;
      // 协作卡任务由协作回执路径收口（C04 统一 reconciler）；普通旁路不得触碰卡片状态
      // （W00 旁路必修项 1b 的另一半：旁路收口到服务层）。
      if (await this.repo.hasCollaboration(task.id)) continue;
      if (task.status === "running" && (await this.liveRunHeld(task))) continue;
      const appendProgress = (note: string): string =>
        task.progressSummary.includes(note)
          ? task.progressSummary
          : [task.progressSummary.trim(), note].filter(Boolean).join("\n");

      if (job.status === "completed") {
        const note = `伙伴 ${job.partnerId}（${job.id}）已完成，待主 Agent 核验产出。`;
        const nextStatus: TaskStatus = task.status === "waiting" ? "pending" : task.status;
        const saved = await this.repo.upsert(
          {
            id: task.id,
            status: nextStatus,
            blockedReason: task.status === "waiting" ? null : task.blockedReason,
            progressSummary: appendProgress(note),
            nextAction: task.nextAction?.trim() || `核验伙伴 ${job.partnerId}（${job.id}）的产出与结果`,
          },
          { actor: "run" },
        );
        updated.push(saved);
      } else if (job.status === "needs_user" || job.status === "failed") {
        const prefix =
          job.status === "needs_user"
            ? `伙伴 ${job.partnerId}（${job.id}）暂停等待用户确认`
            : `伙伴 ${job.partnerId}（${job.id}）执行失败`;
        const reason = summarySnippet ? `${prefix}：${summarySnippet}` : prefix;
        const saved = await this.repo.upsert(
          {
            id: task.id,
            status: "blocked",
            blockedReason: reason,
            progressSummary: appendProgress(reason),
          },
          { actor: "run" },
        );
        updated.push(saved);
      } else if (job.status === "cancelled" && task.status === "waiting") {
        const note = `关联伙伴任务 ${job.id} 已取消，任务恢复待开始。`;
        const saved = await this.repo.upsert(
          {
            id: task.id,
            status: "pending",
            blockedReason: null,
            progressSummary: appendProgress(note),
          },
          { actor: "run" },
        );
        updated.push(saved);
      }
    }
    if (updated.length > 0) this.changes?.notify("goals");
    return updated;
  }

  private async collectDescendants(rootId: string): Promise<readonly TaskRecord[]> {
    const out: TaskRecord[] = [];
    const queue = [...(await this.repo.listChildren(rootId))];
    const seen = new Set<string>([rootId]);
    while (queue.length > 0) {
      const next = queue.shift()!;
      if (seen.has(next.id)) continue;
      seen.add(next.id);
      out.push(next);
      queue.push(...(await this.repo.listChildren(next.id)));
    }
    return out;
  }

  // -----------------------------------------------------------------------
  // Collaboration orchestration (C02, architecture §3.1): the card's lifecycle
  // moves only through these doors; ordinary writes are constrained above.
  // -----------------------------------------------------------------------

  /** The card snapshot for the Agent-facing facet (host-sdk shape comes back through the bridge). */
  async repoCard(taskId: string) {
    return this.repo.getCollaboration(taskId);
  }

  /** The card's history, newest first, bounded page (C06a history action). */
  async repoHistory(taskId: string, opts: { readonly cursor?: string | null; readonly limit?: number }) {
    return this.repo.listCollaborationEvents(taskId, opts);
  }

  private async requireCard(taskId: string): Promise<TaskCollaborationRecord> {
    const card = await this.repo.getCollaboration(taskId);
    if (!card) throw new Error(`任务 ${taskId} 尚未转入协作；请先建卡。`);
    return card;
  }

  private async requireLiveTask(taskId: string): Promise<TaskRecord> {
    const task = await this.repo.get(taskId);
    if (!task) throw new Error(`未找到任务 ${taskId}；未改动。`);
    return task;
  }

  /** Hands an idle pending task over to the collaboration flow (the ordinary door closes after).
   * `reviewer: null` is the V2.1 免验收 arrangement; the settlement gates move into the settle
   * transaction, nothing is relaxed here beyond the reviewer identity itself. */
  async arrangeCollaboration(input: {
    readonly taskId: string;
    readonly proposer: CollaborationSubject | null;
    readonly registeredBy: CollaborationSubject;
    readonly planner: CollaborationSubject | null;
    readonly executor: CollaborationSubject;
    readonly reviewer: CollaborationSubject | null;
    readonly criteria: CollaborationCriteria;
    readonly operationId: string;
    readonly requestDigest: string;
    readonly payload: CollaborationEventPayloadInput;
    /** Optional calling thread id; lets the same turn atomically upgrade a self-held running task to collaboration. */
    readonly callerThreadId?: string;
  }): Promise<TaskCollaborationRecord> {
    const task = await this.requireLiveTask(input.taskId);
    const heldByLiveRun = await this.liveRunHeld(task);
    if (heldByLiveRun && (!input.callerThreadId?.trim() || task.partnerJobId !== null)) {
      throw new Error("任务正被一次执行持有；请先停止或等待执行结束，未转入协作。");
    }
    const roles: CollaborationRoles = {
      schemaVersion: 1,
      proposer: input.proposer,
      registeredBy: input.registeredBy,
      planner: input.planner,
      executor: input.executor,
      reviewer: input.reviewer,
    };
    assertV21Roles(roles);
    await this.repo.createCollaboration({
      taskId: input.taskId,
      phase: "plan",
      roles,
      criteria: input.criteria,
      actor: input.registeredBy,
      operationId: input.operationId,
      requestDigest: input.requestDigest,
      payload: input.payload,
      ...(input.callerThreadId?.trim() ? { allowSameThreadRunning: input.callerThreadId.trim() } : {}),
    });
    const card = await this.repo.getCollaboration(input.taskId);
    if (!card) throw new Error("协作卡已建立，但读取回执失败；请重新查询。");
    this.changes?.notify("goals");
    return card;
  }

  /** Writes the start event (with the authorization boundary and rework ceiling in its payload)
   * and flips the card to `execute`; only an arranged, unheld, unoccupied card may start. */
  async startCollaboration(input: {
    readonly taskId: string;
    readonly expectedRevision?: number;
    readonly actor: CollaborationSubject;
    readonly operationId: string;
    readonly requestDigest: string;
    readonly payload: CollaborationEventPayloadInput;
  }): Promise<TaskCollaborationEventRecord> {
    const card = await this.requireCard(input.taskId);
    const replay = await this.replayEventOrAssertRevision(card, {
      operationId: input.operationId,
      requestDigest: input.requestDigest,
      expectedRevision: input.expectedRevision,
    });
    if (replay) return replay;
    if (card.hold !== "none") throw new Error(`协作卡处于暂停（${card.hold}）状态；请先恢复再开始。`);
    if (card.startedEventId !== null) throw new Error("协作卡已经开始过；重开后再开始。");
    if (card.activeJobId !== null) throw new Error("协作卡已有在途委派；不能重复开始。");
    const task = await this.requireLiveTask(input.taskId);
    if (task.status === "done" || task.status === "cancelled") throw new Error("任务已是终态；不能开始协作。");
    const result = await this.repo.appendCollaborationEvent({
      taskId: input.taskId,
      expectedRevision: input.expectedRevision ?? card.revision,
      kind: "start",
      actor: input.actor,
      operationId: input.operationId,
      requestDigest: input.requestDigest,
      payload: input.payload,
      snapshotPatch: { phase: "execute", startedEventId: "self" },
      wakeManualTask: input.actor.kind === "user",
    });
    this.changes?.notify("goals");
    return result.event;
  }

  /** A definition change (criteria, title, description or boundaries) bumps the version and wipes
   * the delivery and verdict pointers — except a pure reorder of the same {id, text} set, which
   * keeps the version and the pointers. Text under an existing id and reuse of a deleted id are
   * refused; priority tweaks stay ordinary writes and never invalidate anything. */
  async changeCollaborationDefinition(input: {
    readonly taskId: string;
    readonly expectedRevision?: number;
    readonly actor: CollaborationSubject;
    readonly operationId: string;
    readonly requestDigest: string;
    readonly payload: CollaborationEventPayloadInput;
    readonly criteria?: CollaborationCriteria;
    readonly title?: string;
    readonly description?: string;
    readonly boundaries?: string;
  }): Promise<TaskCollaborationEventRecord> {
    const card = await this.requireCard(input.taskId);
    const replay = await this.replayEventOrAssertRevision(card, {
      operationId: input.operationId,
      requestDigest: input.requestDigest,
      expectedRevision: input.expectedRevision,
    });
    if (replay) return replay;
    if (card.activeJobId !== null) throw new Error("协作卡有在途委派；请先等待或取消在途作业，再变更定义。");
    const task = await this.requireLiveTask(input.taskId);
    if (task.status === "done" || task.status === "cancelled") throw new Error("任务已是终态；变更前请先重开。");
    const hasCriteria = input.criteria !== undefined;
    const textChanged =
      (input.title !== undefined && input.title !== task.title) ||
      (input.description !== undefined && input.description !== task.description) ||
      (input.boundaries !== undefined && input.boundaries !== task.boundaries);
    if (!hasCriteria && !textChanged &&
      input.title === undefined && input.description === undefined && input.boundaries === undefined) {
      throw new Error("变更需要给出标准或需求内容；未改动。");
    }
    let substantive = textChanged;
    if (hasCriteria) {
      const currentById = new Map(card.criteria.items.map((item) => [item.id, item.text]));
      const newIds = new Set<string>();
      for (const item of input.criteria!.items) {
        if (newIds.has(item.id)) throw new Error(`协作标准 ID 重复：${item.id}；未改动。`);
        newIds.add(item.id);
        const oldText = currentById.get(item.id);
        if (oldText !== undefined && oldText !== item.text) {
          throw new Error(`标准 ${item.id} 改文必须换新 ID；未改动。`);
        }
        if (oldText === undefined && (await this.deletedCriteriaIds(input.taskId, currentById)).has(item.id)) {
          throw new Error(`标准 ID ${item.id} 在本卡历史上已删除，不能复用；请用新 ID，未改动。`);
        }
      }
      const reorderOnly =
        input.criteria!.items.length === card.criteria.items.length &&
        input.criteria!.items.every((item) => currentById.get(item.id) === item.text);
      substantive = substantive || !reorderOnly;
    }
    const baseFields = input.payload.fields !== null && typeof input.payload.fields === "object" && !Array.isArray(input.payload.fields)
      ? input.payload.fields as Record<string, unknown>
      : {};
    const enrichedPayload: CollaborationEventPayloadInput = {
      schemaVersion: 1,
      fields: { ...baseFields, ...(hasCriteria ? { previousCriteria: card.criteria.items } : {}) },
    };
    const result = await this.repo.appendCollaborationEvent({
      taskId: input.taskId,
      expectedRevision: input.expectedRevision ?? card.revision,
      kind: "change",
      actor: input.actor,
      operationId: input.operationId,
      requestDigest: input.requestDigest,
      payload: enrichedPayload,
      snapshotPatch: {
        ...(hasCriteria ? { criteria: input.criteria } : {}),
        ...(substantive
          ? { definitionVersion: card.definitionVersion + 1, deliveryEventId: null, verdictEventId: null,
              ...(card.phase === "review" ? { phase: "execute" as const } : {}) }
          : {}),
      },
      taskPatch: {
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.boundaries !== undefined ? { boundaries: input.boundaries } : {}),
      },
    });
    this.changes?.notify("goals");
    return result.event;
  }

  /** Criteria ids that once appeared on this card and are gone now: they may never come back. */
  private async deletedCriteriaIds(taskId: string, currentById: Map<string, string>): Promise<Set<string>> {
    const historical = new Set<string>();
    let afterSeq = 0;
    for (;;) {
      const page = await this.repo.listCollaborationEventsAscending(taskId, { afterSeq, limit: 100 });
      for (const event of page.items) {
        if (event.payload.schemaVersion !== 1 || event.payload.fields === null || typeof event.payload.fields !== "object") continue;
        const previous = (event.payload.fields as { previousCriteria?: unknown }).previousCriteria;
        if (!Array.isArray(previous)) continue;
        for (const item of previous) {
          const id = typeof (item as { id?: unknown })?.id === "string" ? (item as { id: string }).id : "";
          if (id) historical.add(id);
        }
      }
      if (!page.hasMore) break;
      afterSeq = page.items.at(-1)!.seq;
    }
    for (const id of currentById.keys()) historical.delete(id);
    return historical;
  }

  /** Pausing keeps the card's pointers and blocks new handovers; it does not promise the partner
   * stopped — that verification belongs to the recovery path. */
  async pauseCollaboration(input: {
    readonly taskId: string;
    readonly actor: CollaborationSubject;
    readonly operationId: string;
    readonly requestDigest: string;
    readonly payload: CollaborationEventPayloadInput;
    readonly reason?: string;
    /** The version the CALLER read; when given, the optimistic lock uses it, not the fresh read
     * (a stale caller is refused with the recoverable conflict error, nothing is written). */
    readonly expectedRevision?: number;
  }): Promise<TaskCollaborationEventRecord> {
    const card = await this.requireCard(input.taskId);
    const replay = await this.replayEventOrAssertRevision(card, {
      operationId: input.operationId,
      requestDigest: input.requestDigest,
      expectedRevision: input.expectedRevision,
    });
    if (replay) return replay;
    if (card.hold !== "none") throw new Error(`协作卡已处于暂停（${card.hold}）状态；无需重复暂停。`);
    const task = await this.requireLiveTask(input.taskId);
    if (task.status === "done" || task.status === "cancelled") throw new Error("任务已是终态；不能暂停协作。");
    const result = await this.repo.appendCollaborationEvent({
      taskId: input.taskId,
      expectedRevision: input.expectedRevision ?? card.revision,
      kind: "pause",
      actor: input.actor,
      operationId: input.operationId,
      requestDigest: input.requestDigest,
      payload: input.payload,
      snapshotPatch: { hold: "paused", holdReason: input.reason ?? null },
    });
    this.changes?.notify("goals");
    return result.event;
  }

  /** Resuming clears the hold; verifying what happened while paused happens before this is called. */
  async resumeCollaboration(input: {
    readonly taskId: string;
    readonly actor: CollaborationSubject;
    readonly operationId: string;
    readonly requestDigest: string;
    readonly payload: CollaborationEventPayloadInput;
    /** See pauseCollaboration: the caller's read wins the optimistic lock when given. */
    readonly expectedRevision?: number;
  }): Promise<TaskCollaborationEventRecord> {
    const card = await this.requireCard(input.taskId);
    const replay = await this.replayEventOrAssertRevision(card, {
      operationId: input.operationId,
      requestDigest: input.requestDigest,
      expectedRevision: input.expectedRevision,
    });
    if (replay) return replay;
    const task = await this.requireLiveTask(input.taskId);
    if (task.status === "done" || task.status === "cancelled") {
      throw new Error("任务已是终态；请先重开，未改动。");
    }
    if (card.hold === "none") throw new Error("协作卡未处于暂停状态；无需恢复。");
    if (card.hold === "reconcile") {
      throw new Error(
        "协作卡处于待核对（reconcile）状态；请先确认外部执行结果后执行核对解除，普通恢复不能跳过结果核对。",
      );
    }
    const receipt = task.status === "blocked" ? await this.repo.latestCollaborationReceipt(task.id) : null;
    const outcome = receipt?.payload.fields;
    let resumeBlockedReason: string | undefined;
    if (receipt?.partnerJobId && outcome && typeof outcome === "object" &&
        "status" in outcome && (outcome.status === "failed" || outcome.status === "needs_user")) {
      const summary = "summary" in outcome && typeof outcome.summary === "string" ? outcome.summary : "";
      const legacy = receiptBlocker(outcome.status, summary, receipt.partnerJobId);
      resumeBlockedReason = task.blockedReason === legacy ? legacy : receiptBlocker(outcome.status, summary);
    }
    // A missing-evidence verdict belongs to the old delivery. Keep it as feedback,
    // but require a new execution before another independent review.
    const verdict = card.phase === "review" && card.roles.reviewer?.kind === "partner" && card.deliveryEventId
      ? await this.repo.latestVerdictEvent(input.taskId, card.definitionVersion) : null;
    const fields = verdict?.payload.fields;
    const needsEvidence = verdict && verdict.relatedEventId === card.deliveryEventId &&
      fields && typeof fields === "object" && "status" in fields && fields.status === "missing";
    const result = await this.repo.appendCollaborationEvent({
      taskId: input.taskId,
      expectedRevision: input.expectedRevision ?? card.revision,
      resumeBlockedReason,
      kind: "resume",
      actor: input.actor,
      operationId: input.operationId,
      requestDigest: input.requestDigest,
      payload: input.payload,
      snapshotPatch: {
        hold: "none", holdReason: null,
        ...(needsEvidence ? { phase: "execute" as const, deliveryEventId: null, verdictEventId: verdict.id } : {}),
      },
    });
    this.changes?.notify("goals");
    this.taskTriggerDrain?.(input.taskId);
    return result.event;
  }

  /**
   * Explicitly resolves a `hold = 'reconcile'` collaboration card after confirming the external
   * execution outcome. Atomically clears `hold` + `activeJobId` + any stuck `running`/`queued`
   * partner_jobs row and releases any matching `reconcile_required` workspace lease.
   */
  async resolveCollaborationReconcile(input: {
    readonly taskId: string;
    readonly expectedRevision?: number;
    readonly actor: CollaborationSubject;
    readonly operationId: string;
    readonly requestDigest: string;
    readonly payload: CollaborationEventPayloadInput;
    readonly reason?: string;
  }): Promise<{ readonly event: TaskCollaborationEventRecord; readonly releasedJobId: string | null }> {
    const card = await this.requireCard(input.taskId);
    const replay = await this.replayEventOrAssertRevision(card, {
      operationId: input.operationId,
      requestDigest: input.requestDigest,
      expectedRevision: input.expectedRevision,
    });
    if (replay) {
      if (replay.kind === "reconcile") {
        return { event: replay, releasedJobId: replay.partnerJobId };
      }
      throw new Error(`协作操作 ${input.operationId} 之前用于非核对解除操作；请换新的操作键，本次未写入。`);
    }
    const task = await this.requireLiveTask(input.taskId);
    if (task.status === "done" || task.status === "cancelled") {
      throw new Error("任务已是终态；请先重开，未改动。");
    }
    if (card.hold !== "reconcile") {
      throw new Error(`协作卡当前不处于待核对（reconcile）状态（当前：${card.hold}）；无需核对解除。`);
    }
    const result = await this.repo.resolveCollaborationReconcile({
      taskId: input.taskId,
      expectedRevision: input.expectedRevision ?? card.revision,
      actor: input.actor,
      operationId: input.operationId,
      requestDigest: input.requestDigest,
      payload: input.payload,
      reason: input.reason,
    });
    if (result.releasedJobId && this.leaseCoordinator) {
      const leases = await this.leaseCoordinator.listActiveLeases().catch(() => []);
      for (const lease of leases) {
        if (
          lease.state === "reconcile_required" &&
          lease.ownerKind === "collaboration_job" &&
          lease.ownerId === result.releasedJobId
        ) {
          await this.leaseCoordinator.resolveReconciliation(lease.leaseToken, "release").catch((error: unknown) => {
            console.warn(
              `[Jinn] Failed to release reconciled lease ${lease.leaseToken} for job ${result.releasedJobId}: ${error instanceof Error ? error.message : String(error)}`,
            );
          });
        }
      }
    }
    this.changes?.notify("goals");
    this.taskTriggerDrain?.(input.taskId);
    return { event: result.event, releasedJobId: result.releasedJobId };
  }

  /** Reassignment first checks the in-flight delegation: an executor swap re-delivers from
   * switches the card to the V2.1 免验收 mode (undefined keeps the current reviewer). */
  async reassignCollaboration(input: {
    readonly taskId: string;
    readonly expectedRevision?: number;
    readonly actor: CollaborationSubject;
    readonly operationId: string;
    readonly requestDigest: string;
    readonly payload: CollaborationEventPayloadInput;
    readonly executor?: CollaborationSubject;
    readonly reviewer?: CollaborationSubject | null;
  }): Promise<TaskCollaborationEventRecord> {
    const card = await this.requireCard(input.taskId);
    const replay = await this.replayEventOrAssertRevision(card, {
      operationId: input.operationId,
      requestDigest: input.requestDigest,
      expectedRevision: input.expectedRevision,
    });
    if (replay) return replay;
    const task = await this.requireLiveTask(input.taskId);
    if (task.status === "done" || task.status === "cancelled") {
      throw new Error("任务已是终态；请先重开再改派，未改动。");
    }
    if (card.activeJobId !== null) {
      throw new Error(`协作卡有在途委派（${card.activeJobId}）；改派前先核对并处理在途作业。`);
    }
    if (input.executor === undefined && input.reviewer === undefined) {
      throw new Error("改派需要给出新的执行者或验收者；未改动。");
    }
    // A subject change is kind + id + source fingerprint: the same id under another identity is a
    // different person for the purposes of independent review. `null` reviewer is a state change
    // of its own (a review-holding card → 免验收), so it always counts as changed.
    const subjectChanged = (next: CollaborationSubject | undefined, current: CollaborationSubject): boolean =>
      next !== undefined &&
      (next.kind !== current.kind || next.id !== current.id || (next.sourceFingerprint ?? null) !== (current.sourceFingerprint ?? null));
    const executorChanged = subjectChanged(input.executor, card.roles.executor);
    const reviewerChanged =
      input.reviewer !== undefined &&
      (card.roles.reviewer === null ||
        input.reviewer === null ||
        subjectChanged(input.reviewer, card.roles.reviewer));
    const roles: CollaborationRoles = {
      ...card.roles,
      ...(input.executor !== undefined ? { executor: input.executor } : {}),
      ...(input.reviewer !== undefined ? { reviewer: input.reviewer } : {}),
    };
    assertV21Roles(roles);
    const result = await this.repo.appendCollaborationEvent({
      taskId: input.taskId,
      expectedRevision: input.expectedRevision ?? card.revision,
      kind: "change",
      actor: input.actor,
      operationId: input.operationId,
      requestDigest: input.requestDigest,
      payload: { schemaVersion: 1, fields: {
        ...(input.payload.fields && typeof input.payload.fields === "object" ? input.payload.fields : {}),
        executorChanged, reviewerChanged,
      } },
      snapshotPatch: {
        roles,
        ...(executorChanged ? { deliveryEventId: null } : {}),
        ...(card.phase === "review" && (executorChanged || roles.reviewer === null) ? { phase: "execute" as const } : {}),
        ...(executorChanged || reviewerChanged ? { verdictEventId: null } : {}),
      },
    });
    this.changes?.notify("goals");
    if (card.hold === "none") this.taskTriggerDrain?.(input.taskId);
    return result.event;
  }

  /** Reopening a finished or cancelled card bumps the definition and clears all three pointers,
   * so the next round starts from a clean, re-authorized slate. */
  async reopenCollaboration(input: {
    readonly taskId: string;
    readonly expectedRevision?: number;
    readonly actor: CollaborationSubject;
    readonly taskActor: TaskCompletionActor;
    readonly operationId: string;
    readonly requestDigest: string;
    readonly payload: CollaborationEventPayloadInput;
  }): Promise<TaskCollaborationEventRecord> {
    const task = await this.requireLiveTask(input.taskId);
    const card = await this.requireCard(input.taskId);
    const replay = await this.replayEventOrAssertRevision(card, {
      operationId: input.operationId,
      requestDigest: input.requestDigest,
      expectedRevision: input.expectedRevision,
    });
    if (replay) return replay;
    if (task.status !== "done" && task.status !== "cancelled") {
      throw new Error("只有已完成或已取消的任务才需要重开；任务未改动。");
    }
    const result = await this.repo.appendCollaborationEvent({
      taskId: input.taskId,
      expectedRevision: input.expectedRevision ?? card.revision,
      kind: "reopen",
      actor: input.actor,
      operationId: input.operationId,
      requestDigest: input.requestDigest,
      payload: input.payload,
      snapshotPatch: {
        definitionVersion: card.definitionVersion + 1,
        startedEventId: null,
        deliveryEventId: null,
        verdictEventId: null,
        phase: "plan",
      },
      taskPatch: { status: "pending" },
    });
    // 重开是子成果语义写：父级流程版本、下游重锁与祖先失效已在同一写事务内完成（V2.1 F2/F3/F6）。
    this.changes?.notify("goals");
    return result.event;
  }

  /** The only completion door for a collaborated task; all conditions are verified inside the
   * repository's settle transaction. */
  async settleCollaboration(input: {
    readonly taskId: string;
    readonly actor: CollaborationSubject;
    readonly operationId: string;
    readonly requestDigest: string;
    readonly payload: CollaborationEventPayloadInput;
    readonly completedNote: string;
    /** The version the CALLER read; a stale one is refused before anything is written. */
    readonly expectedRevision?: number;
    /**
     * Parent flow-version CAS when the settled task hangs on a stage (V2.1 F2/§2 第 7 项). REQUIRED
     * for a stage-hanging task: a settle decided on a stale parent flow must not go through just
     * because the transaction's own read would still match — the caller's basis is checked first.
     */
    readonly expectedFlowVersion?: number;
  }): Promise<CollaborationSettleResult> {
    const task = await this.requireLiveTask(input.taskId);
    const card = await this.requireCard(input.taskId);
    if (task.stepId !== null && !Number.isSafeInteger(input.expectedFlowVersion)) {
      const parentHint = task.parentTaskId
        ? `请先用 task_read(action='get', id='${task.parentTaskId}') 读取 flowVersion 并传入 expectedFlowVersion`
        : "请先读取父任务的 flowVersion 并传入 expectedFlowVersion";
      throw new Error(
        `任务挂在父流程的阶段上；结算必须携带读取到的父任务流程版本（${parentHint}），未结算。`,
      );
    }
    this.assertCallerRevision(card, input.expectedRevision);
    if (await this.liveRunHeld(task)) throw new Error("任务正被一次执行持有；请先停止或等待执行结束，未结算。");
    // The settle re-computes the delivered manifest: a file replaced, emptied or removed after the
    // verdict refuses the settle (architecture §5 — delivery, acceptance AND settle all recheck).
    const settleCard = await this.repo.getCollaboration(input.taskId);
    if (settleCard?.deliveryEventId) {
      const verified = await this.verifyCollaborationDelivery(input.taskId);
      if (!verified.ok) {
        throw new Error(`结算前交付复算未通过：${verified.reasons.join("；")}`);
      }
    }
    const result = await this.repo.settleCollaboration({
      taskId: input.taskId,
      expectedRevision: card.revision,
      actor: input.actor,
      operationId: input.operationId,
      requestDigest: input.requestDigest,
      payload: input.payload,
      completedNote: input.completedNote,
      ...(input.expectedFlowVersion !== undefined ? { expectedFlowVersion: input.expectedFlowVersion } : {}),
    });
    this.revokeBrowserScope?.(input.taskId);
    this.triggerStageUnlockDrain();
    await this.repo.evaluateDependentTriggers(input.taskId);
    this.taskTriggerDrain?.(input.taskId);
    this.changes?.notify("goals");
    return result;
  }

  // -----------------------------------------------------------------------
  // Unified collaboration reconciliation (C04): the ONE door that turns a finished
  // dispatched job into a receipt + artifacts + task/card state. The callback, the
  // startup scan and (indirectly through onJobFinished) every wait path share it.
  // -----------------------------------------------------------------------

  /**
   * Reconciles one finished dispatched job into its collaboration card. Returns null when the
   * job is not a collaboration dispatch (the ordinary path keeps its own logic). Idempotent per
   * `receipt:<jobId>`: repeating notifications add nothing. Artifacts are registered before the
   * receipt; the wake flag is only true once the receipt is durably written.
   */
  async reconcileCollaborationJobFinished(
    job: PartnerJobRecord,
  ): Promise<{ readonly taskId: string; readonly receiptOutcome: "appended" | "duplicate" | "archived"; readonly shouldWake: boolean } | null> {
    const dispatchEvent = await this.repo.findDispatchEventByJob(job.id);
    if (!dispatchEvent) return null;
    const taskId = dispatchEvent.taskId;
    const card = await this.repo.getCollaboration(taskId);
    if (!card) return null;
    const summarySnippet = (job.resultSummary ?? "").replace(/\s+/gu, " ").trim().slice(0, 240);

    // Artifacts first — they are idempotently re-triable on their own and must exist before any
    // receipt claims the delivery.
    if (job.artifacts.length > 0 && this.deliverables) {
      const task = await this.repo.get(taskId);
      await this.deliverables.recordPartnerDeliverables(job, task?.goalId ?? null, taskId);
    }

    const operationId = `receipt:${job.id}`;
    const requestDigest = createHash("sha256").update(`${operationId}:${job.status}`).digest("hex");
    const payload: CollaborationEventPayloadInput = {
      schemaVersion: 1,
      fields: { status: job.status, ...(summarySnippet ? { summary: summarySnippet } : {}) },
    };
    const actor = collaborationActorOf("run");

    // Unknown outcome (the structured reconciliation event — never a summary parse) or a late
    // arrival whose slot has already moved on: archive the receipt, touch no pointer.
    let unknown = false;
    if (job.status === "cancelled" || job.status === "failed") {
      unknown = await this.repo.hasPartnerJobEvent(job.id, "reconciliation_required" satisfies PartnerJobEventType);
    }
    const lateArrival = card.activeJobId !== job.id;
    if (lateArrival) {
      // A late arrival whose slot has already moved on: archive the receipt, touch no pointer.
      const archived = await this.repo.archiveCollaborationReceipt({
        taskId,
        jobId: job.id,
        relatedEventId: dispatchEvent.id,
        actor,
        operationId,
        requestDigest,
        payload: {
          schemaVersion: 1,
          fields: { ...(typeof payload.fields === "object" && payload.fields !== null && !Array.isArray(payload.fields) ? payload.fields as Record<string, unknown> : {}), archived: true },
        },
      });
      if (archived.outcome !== "duplicate") this.changes?.notify("goals");
      return { taskId, receiptOutcome: archived.outcome === "duplicate" ? "duplicate" : "archived", shouldWake: false };
    }
    // UNKNOWN outranks paused: a shutdown-timeout or reconciliation event means the result may
    // still be running somewhere — the occupancy (directory lock) is KEPT and the card is held
    // for reconciliation, whatever the paused state said.
    if (unknown) {
      const receipt = await this.repo.recordCollaborationReceipt({
        taskId,
        jobId: job.id,
        expectedRevision: card.revision,
        relatedEventId: dispatchEvent.id,
        actor,
        operationId,
        requestDigest,
        payload,
        releaseActiveJob: false,
        hold: "reconcile",
        holdReason: `作业 ${job.id} 的最终结果未知，需核对后再继续。`,
        taskPatch: { status: "blocked", blockedReason: `伙伴作业 ${job.id} 结果未知，待核对。` },
      });
      this.changes?.notify("goals");
      return { taskId, receiptOutcome: receipt.outcome, shouldWake: receipt.outcome === "appended" };
    }

    if (card.hold === "paused") {
      // A paused card whose job just ended: the slot is released (a finished job holds no
      // directory lock), but the hold stays and nothing advances — the person decides when.
      const receipt = await this.repo.recordCollaborationReceipt({
        taskId,
        jobId: job.id,
        expectedRevision: card.revision,
        relatedEventId: dispatchEvent.id,
        actor,
        operationId,
        requestDigest,
        payload,
      });
      this.changes?.notify("goals");
      return { taskId, receiptOutcome: receipt.outcome, shouldWake: false };
    }

    if (job.status === "cancelled") {
      // A CONFIRMED clean cancellation (no reconciliation event): the slot is released — a
      // cancelled job holds no directory lock — and the card falls back to paused (architecture
      // §3.1: with no holder, paused corresponds to waiting), so the person can resume and
      // re-dispatch. Nothing wakes: nothing to verify.
      const receipt = await this.repo.recordCollaborationReceipt({
        taskId,
        jobId: job.id,
        expectedRevision: card.revision,
        relatedEventId: dispatchEvent.id,
        actor,
        operationId,
        requestDigest,
        payload,
        holdAfterRelease: "paused",
        taskPatch: { status: "waiting", blockedReason: null },
      });
      this.changes?.notify("goals");
      return { taskId, receiptOutcome: receipt.outcome, shouldWake: false };
    }

    // A failure or a hand-back parks the card on input (the answer must come from the person or a
    // fresh decision), releases the slot, and blocks the task row.
    if (job.status === "failed" || job.status === "needs_user") {
      const receipt = await this.repo.recordCollaborationReceipt({
        taskId,
        jobId: job.id,
        expectedRevision: card.revision,
        relatedEventId: dispatchEvent.id,
        actor,
        operationId,
        requestDigest,
        payload,
        holdAfterRelease: "input",
        holdReason: job.status === "failed"
          ? `伙伴执行失败${summarySnippet ? `：${summarySnippet}` : "。"} 本次记录已保留。`
          : `伙伴需要你确认${summarySnippet ? `：${summarySnippet}` : "。"} 未代你批准任何操作。`,
        taskPatch: { status: "blocked", blockedReason: receiptBlocker(job.status, summarySnippet) },
      });
      this.changes?.notify("goals");
      return { taskId, receiptOutcome: receipt.outcome, shouldWake: receipt.outcome === "appended" };
    }

    // Completed: release the slot, bring the task back to pending for the main Agent's own
    // verification — never straight to done — and only then allow one wake.
    const receipt = await this.repo.recordCollaborationReceipt({
      taskId,
      jobId: job.id,
      expectedRevision: card.revision,
      relatedEventId: dispatchEvent.id,
      actor,
      operationId,
      requestDigest,
      payload,
      taskPatch: { status: "pending" },
    });
    this.changes?.notify("goals");
    return { taskId, receiptOutcome: receipt.outcome, shouldWake: receipt.outcome === "appended" };
  }

  // -----------------------------------------------------------------------
  // Delivery evidence & independent acceptance (C05, architecture §5)
  // -----------------------------------------------------------------------

  /** One delivered file: purpose, workspace-relative ref (or absolute inside a grant), full hash. */

  /**
   * Registers a delivery on the card: each item's identity is computed OUTSIDE the transaction
   * (streamed hash, pre/post stat race guard; missing/unreadable/oversized fail closed), the
   * manifest is a fixed-field-order canonical JSON over the sorted items, and the `delivery`
   * event carries items + manifestSha256 with the pointer aimed at itself.
   */
  async recordCollaborationDelivery(input: {
    readonly taskId: string;
    readonly expectedRevision: number;
    readonly actor: CollaborationSubject;
    readonly operationId: string;
    readonly requestDigest: string;
    readonly items: readonly {
      readonly purpose: string;
      /** The reviewer-facing reference (a relative path, `file:` ref, or display name). */
      readonly ref: string;
      /** Files only: the real path to hash. */
      readonly absPath?: string;
      /** Text items: the full UTF-8 content (≤16KB inline; larger spills to a controlled blob). */
      readonly text?: string;
    }[];
    readonly note?: string;
  }): Promise<{ readonly deliveryEventId: string; readonly manifestSha256: string }> {
    const card = await this.requireCard(input.taskId);
    const replay = await this.replayEventOrAssertRevision(card, {
      operationId: input.operationId,
      requestDigest: input.requestDigest,
      expectedRevision: input.expectedRevision,
    });
    if (replay) {
      const recordedSha = replay.payload.schemaVersion === 1 && replay.payload.fields !== null && typeof replay.payload.fields === "object"
        ? (replay.payload.fields as { readonly manifestSha256?: unknown }).manifestSha256
        : null;
      if (replay.kind === "delivery" && typeof recordedSha === "string") {
        return { deliveryEventId: replay.id, manifestSha256: recordedSha };
      }
      throw new Error(`协作操作 ${input.operationId} 之前用于非交付操作；请换新的操作键，未登记。`);
    }
    if (input.items.length === 0) throw new Error("交付至少包含一个交付项；未登记。");
    const seenRefs = new Set<string>();
    for (const item of input.items) {
      if (!item.purpose.trim() || !item.ref.trim()) {
        throw new Error("交付项需要用途与引用；未登记。");
      }
      if (item.text === undefined && item.absPath === undefined) {
        throw new Error(`交付项 ${item.ref} 需要文件路径或文本内容；未登记。`);
      }
      if (seenRefs.has(item.ref)) throw new Error(`交付引用重复：${item.ref}；未登记。`);
      seenRefs.add(item.ref);
    }
    const manifestItems: DeliveryManifestItem[] = [];
    const inlineTexts: Record<string, string> = {};
    for (const item of input.items) {
      if (item.text !== undefined) {
        // Pure-text delivery: hashed as UTF-8; ≤16KB rides inline, larger spills to a controlled blob.
        const identity = textIdentity(item.ref, item.text);
        if (identity.bytes > INLINE_TEXT_BUDGET_BYTES) {
          if (!this.blobs) throw new Error(`交付登记失败：${item.ref} 超过内联文本预算且宿主未装配输出存档；未登记。`);
          const spill = this.blobs.spillLargeOutput(`delivery-${input.taskId}-${randomUUID().slice(0, 8)}`, item.text, input.taskId);
          manifestItems.push({ purpose: item.purpose.trim(), ...identity, blobPath: spill.blobPath });
          continue;
        }
        manifestItems.push({ purpose: item.purpose.trim(), ...identity });
        inlineTexts[item.ref] = item.text;
        continue;
      }
      const identity = await computeFileIdentity(item.ref, item.absPath!);
      if (!identity.ok) throw new Error(`交付登记失败：${identity.reason}`);
      if (identity.identity.bytes > DELIVERY_FILE_BUDGET_BYTES) {
        throw new Error(`交付登记失败：${item.ref} 超过单文件预算（${DELIVERY_FILE_BUDGET_BYTES} 字节）；请拆分后交付。`);
      }
      manifestItems.push({
        purpose: item.purpose.trim(),
        ...identity.identity,
        absPath: item.absPath,
      });
      // Small pure-text files ride in the event payload so the reviewer reads them without a disk hop.
      if (identity.identity.bytes <= INLINE_TEXT_BUDGET_BYTES && /\.(md|txt|json|csv)$/i.test(item.absPath!)) {
        try {
          inlineTexts[item.ref] = readFileSync(item.absPath!, "utf8");
        } catch {
          // The re-check below will fail on the race; inline text is best-effort.
        }
      }
    }
    const manifestSha256 = manifestSha256Of(manifestItems);
    const result = await this.repo.appendCollaborationEvent({
      taskId: input.taskId,
      expectedRevision: input.expectedRevision,
      kind: "delivery",
      actor: input.actor,
      operationId: input.operationId,
      requestDigest: input.requestDigest,
      payload: {
        schemaVersion: 1,
        fields: {
          items: manifestItems,
          manifestSha256,
          ...(Object.keys(inlineTexts).length > 0 ? { inlineTexts } : {}),
          ...(input.note?.trim() ? { note: input.note.trim() } : {}),
        },
      },
      // A NEW delivery supersedes the recorded verdict: the settle gate only ever accepts a
      // verdict bound to the CURRENT delivery, so a pointer left from the previous round could
      // never settle — and while it stood, the person's own re-review was never asked again
      // (needsMe requires a clean verdict pointer). The old verdict EVENT stays in history.
      snapshotPatch: { deliveryEventId: "self", verdictEventId: null },
    });
    if (result.outcome === "duplicate") {
      const recordedSha = result.event.payload.schemaVersion === 1 && result.event.payload.fields !== null && typeof result.event.payload.fields === "object"
        ? (result.event.payload.fields as { readonly manifestSha256?: unknown }).manifestSha256
        : null;
      return {
        deliveryEventId: result.event.id,
        manifestSha256: typeof recordedSha === "string" ? recordedSha : manifestSha256,
      };
    }
    this.changes?.notify("goals");
    return { deliveryEventId: result.event.id, manifestSha256 };
  }

  /** Re-computes the CURRENT delivery's manifest against its recorded hashes. */
  async verifyCollaborationDelivery(taskId: string): Promise<{ readonly ok: true; readonly manifestSha256: string } | { readonly ok: false; readonly reasons: readonly string[] }> {
    const card = await this.repo.getCollaboration(taskId);
    if (!card) return { ok: false, reasons: [`任务 ${taskId} 尚未转入协作。`] };
    if (!card.deliveryEventId) return { ok: false, reasons: ["尚无有效交付；请先登记交付。"] };
    const event = await this.repo.getCollaborationEventById(card.deliveryEventId);
    if (!event || event.kind !== "delivery") return { ok: false, reasons: ["交付指针指向的不是交付事件。"] };
    if (event.payload.schemaVersion !== 1 || event.payload.fields === null || typeof event.payload.fields !== "object") {
      return { ok: false, reasons: ["交付事件载荷损坏。"] };
    }
    const fields = event.payload.fields as {
      items?: unknown;
      manifestSha256?: unknown;
      inlineTexts?: unknown;
    };
    const items = Array.isArray(fields.items) ? (fields.items as DeliveryManifestItem[]) : [];
    const recorded = typeof fields.manifestSha256 === "string" ? fields.manifestSha256 : "";
    // A delivery that never claimed items (synthetic review fixtures) has nothing on disk to
    // re-compute; the empty manifest IS the recorded shape.
    if (items.length === 0) return { ok: true, manifestSha256: recorded };
    const inlineTexts = fields.inlineTexts !== null && typeof fields.inlineTexts === "object" && !Array.isArray(fields.inlineTexts)
      ? (fields.inlineTexts as Record<string, string>)
      : {};
    const reasons: string[] = [];
    const recomputed: DeliveryManifestItem[] = [];
    for (const item of items) {
      if (item.kind === "text") {
        // Text re-check: the blob's bytes when spilled, the inline text otherwise.
        let text: string | null = null;
        if (item.blobPath !== undefined) {
          try {
            text = readFileSync(item.blobPath, "utf8");
          } catch {
            reasons.push(`${item.ref} 的存档文本无法读取；交付失效。`);
            continue;
          }
        } else if (typeof inlineTexts[item.ref] === "string") {
          text = inlineTexts[item.ref]!;
        } else {
          reasons.push(`${item.ref} 的内联文本缺失；交付失效。`);
          continue;
        }
        const identity = textIdentity(item.ref, text);
        if (identity.sha256 !== item.sha256 || identity.bytes !== item.bytes) {
          reasons.push(`${item.ref} 的文本与交付记录不符；交付失效。`);
          continue;
        }
        recomputed.push(item);
        continue;
      }
      const recheckPath = item.absPath ?? item.ref;
      const identity = await computeFileIdentity(item.ref, recheckPath);
      if (!identity.ok) {
        reasons.push(identity.reason);
        continue;
      }
      if (identity.identity.sha256 !== item.sha256 || identity.identity.bytes !== item.bytes) {
        reasons.push(`${item.ref} 的内容与交付记录不符（同路径替换或修改）；交付失效。`);
        continue;
      }
      recomputed.push(item);
    }
    if (reasons.length === 0) {
      const recomputedManifest = manifestSha256Of(recomputed);
      if (recomputedManifest !== recorded) {
        reasons.push("交付清单整体哈希与记录不符；交付失效。");
      }
    }
    return reasons.length === 0 ? { ok: true, manifestSha256: recorded } : { ok: false, reasons };
  }

  /** The acceptance target for a review dispatch, with the delivery's inline texts for the prompt. */
  async buildCollaborationReviewTarget(taskId: string): Promise<{
    readonly target: VerdictTarget;
    readonly inlineTexts: Record<string, string>;
  } | null> {
    const card = await this.repo.getCollaboration(taskId);
    if (!card || card.phase !== "review" || card.deliveryEventId === null) return null;
    const verified = await this.verifyCollaborationDelivery(taskId);
    if (!verified.ok) return null;
    const event = await this.repo.getCollaborationEventById(card.deliveryEventId);
    if (!event || event.payload.schemaVersion !== 1 || event.payload.fields === null || typeof event.payload.fields !== "object") return null;
    const fields = event.payload.fields as { inlineTexts?: unknown };
    const inlineTexts = fields.inlineTexts !== null && typeof fields.inlineTexts === "object" && !Array.isArray(fields.inlineTexts)
      ? (fields.inlineTexts as Record<string, string>)
      : {};
    return {
      target: {
        version: 1,
        taskId,
        jobId: "", // filled by the dispatching host with its pre-generated job id
        definitionVersion: card.definitionVersion,
        deliveryEventId: card.deliveryEventId,
        manifestSha256: verified.manifestSha256,
        criteria: card.criteria.items.map((item) => ({ id: item.id, text: item.text })),
      },
      inlineTexts,
    };
  }

  /** Moves an executed card to review: only with a hold-free, unoccupied card and a live delivery.
   * A card without a reviewer (V2.1 免验收) never enters review — it settles directly. */
  async requestCollaborationReview(input: {
    readonly taskId: string;
    readonly expectedRevision?: number;
    readonly actor: CollaborationSubject;
    readonly operationId: string;
    readonly requestDigest: string;
    readonly payload: CollaborationEventPayloadInput;
  }): Promise<TaskCollaborationEventRecord> {
    const card = await this.requireCard(input.taskId);
    const replay = await this.replayEventOrAssertRevision(card, {
      operationId: input.operationId,
      requestDigest: input.requestDigest,
      expectedRevision: input.expectedRevision,
    });
    if (replay) return replay;
    const task = await this.requireLiveTask(input.taskId);
    if (task.status === "done" || task.status === "cancelled") throw new Error("任务已是终态；不能提交验收。");
    if (card.roles.reviewer === null) throw new Error("本卡未安排独立验收者（免验收模式）；不能进入验收阶段，请直接结算。");
    if (card.hold !== "none") throw new Error(`协作卡处于暂停（${card.hold}）状态；不能提交验收。`);
    if (card.activeJobId !== null) throw new Error("协作卡有在途委派；请先等待作业结束，再提交验收。");
    if (card.deliveryEventId === null) throw new Error("还没有登记交付；先登记交付，再提交验收。");
    if (card.phase !== "execute") throw new Error(`当前阶段（${card.phase}）不能提交验收；只有执行阶段可以。`);
    const result = await this.repo.appendCollaborationEvent({
      taskId: input.taskId,
      expectedRevision: input.expectedRevision ?? card.revision,
      kind: "change",
      actor: input.actor,
      operationId: input.operationId,
      requestDigest: input.requestDigest,
      payload: input.payload,
      snapshotPatch: { phase: "review" },
    });
    this.changes?.notify("goals");
    return result.event;
  }

  /**
   * The acceptance verdict lands. Returns what happened; the caller (tool layer, C06) translates
   * it for the model. Invalid/incomplete verdicts NEVER count as a rework and NEVER advance the
   * card — they stay for the reviewer to retry with a whole answer.
   */
  async applyCollaborationVerdict(input: {
    readonly taskId: string;
    readonly jobId: string;
    readonly answerText: string;
    readonly outputComplete: boolean;
  }): Promise<{ readonly outcome: VerdictParseOutcome; readonly reworkUsed: number; readonly reworkLimit: number | null } | { readonly outcome: { status: "invalid" | "incomplete"; readonly reason: string } }> {
    const card = await this.requireCard(input.taskId);
    const operationId = `verdict:${input.jobId}`;
    // Idempotent replay FIRST: a repeated notification of the same review returns the recorded
    // decision and re-counts nothing — whatever the card's phase says now.
    const replayed = await this.repo.findCollaborationEventByOperation(input.taskId, operationId);
    if (replayed !== null && replayed.payload.schemaVersion === 1 && replayed.payload.fields !== null
      && typeof replayed.payload.fields === "object"
      && (replayed.payload.fields as { status?: unknown }).status !== undefined) {
      const storedStatus = (replayed.payload.fields as { status: VerdictParseOutcome["status"] }).status;
      const rework = await this.countCollaborationReworks(input.taskId, card.definitionVersion, card.startedEventId);
      const limit = await this.readReworkLimitAsync(card.startedEventId);
      if (storedStatus === "pass" || storedStatus === "reject" || storedStatus === "missing") {
        return { outcome: { status: storedStatus, items: [] }, reworkUsed: rework, reworkLimit: limit };
      }
      return { outcome: { status: "invalid", reason: "回执记录损坏；请重新核验。" } };
    }
    // The verdict may only come from the review job's REAL completion: the job row exists,
    // reached `completed`, its dispatch belongs to THIS card, and its partner IS the card's
    // reviewer. A coordinator typing a verdict for a job that never ran is refused here.
    const partnerJob = await this.repo.getPartnerJobRecord(input.jobId);
    if (!partnerJob || partnerJob.status !== "completed") {
      return { outcome: { status: "invalid", reason: `验收作业 ${input.jobId} 不存在或未完成；结论不能采信（疑似协调者代填）。` } };
    }
    const dispatchEvent = await this.repo.findDispatchEventByJob(input.jobId);
    if (!dispatchEvent || dispatchEvent.taskId !== input.taskId) {
      return { outcome: { status: "invalid", reason: `验收作业 ${input.jobId} 不属于任务 ${input.taskId}；不能采信（疑似协调者代填）。` } };
    }
    if (card.roles.reviewer === null) {
      return { outcome: { status: "invalid", reason: "本卡未安排独立验收者（免验收模式）；验收结论不能采信，也不能写入。" } };
    }
    if (card.roles.reviewer.kind !== "partner" || partnerJob.partnerId !== card.roles.reviewer.id) {
      return { outcome: { status: "invalid", reason: `验收作业的伙伴（${partnerJob.partnerId}）不是本卡指定验收者（${card.roles.reviewer.kind}:${card.roles.reviewer.id}）；不能采信。` } };
    }
    const dispatchFields = dispatchEvent.payload.fields;
    const actualSource = dispatchFields && typeof dispatchFields === "object" && "sourceFingerprint" in dispatchFields
      ? dispatchFields.sourceFingerprint : undefined;
    if (card.roles.reviewer.sourceFingerprint && actualSource !== card.roles.reviewer.sourceFingerprint) {
      return { outcome: { status: "invalid", reason: "验收作业来源无法与当前安排核对；请重新派发验收。" } };
    }
    if (card.phase !== "review") throw new Error("协作卡不在验收阶段；不能应用验收结论。");
    if (card.deliveryEventId === null) throw new Error("没有有效交付；不能应用验收结论。");
    const receipt = await this.repo.findReceiptEventByJob(input.jobId);
    if (!receipt || receipt.taskId !== input.taskId) {
      return { outcome: { status: "invalid", reason: `验收作业 ${input.jobId} 没有已登记的回执；不能采信该结论（疑似协调者代填）。` } };
    }
    const verifiedDelivery = await this.verifyCollaborationDelivery(input.taskId);
    if (!verifiedDelivery.ok) {
      return { outcome: { status: "invalid", reason: `交付复算未通过：${verifiedDelivery.reasons.join("；")}` } };
    }
    const reworkLimit = await this.readReworkLimitAsync(card.startedEventId);
    const target: VerdictTarget = {
      version: 1,
      taskId: input.taskId,
      jobId: input.jobId,
      definitionVersion: card.definitionVersion,
      deliveryEventId: card.deliveryEventId,
      manifestSha256: verifiedDelivery.manifestSha256,
      criteria: card.criteria.items.map((item) => ({ id: item.id, text: item.text })),
    };
    const outcome = parseAndVerifyVerdict(input.answerText, target, input.outputComplete);
    if (outcome.status === "invalid") {
      // Not a rework, not a decision: the card stays exactly as it is for the reviewer to retry.
      return { outcome: { status: "invalid", reason: outcome.reason } };
    }
    const reworkUsed = outcome.status === "reject"
      ? (await this.countCollaborationReworks(input.taskId, card.definitionVersion, card.startedEventId)) + 1
      : await this.countCollaborationReworks(input.taskId, card.definitionVersion, card.startedEventId);
    const snapshotPatch: CollaborationSnapshotPatch = outcome.status === "reject"
      ? { verdictEventId: "self", deliveryEventId: null, phase: "execute" }
      : outcome.status === "missing"
        ? { }
        : { verdictEventId: "self" };
    const holdPatch = outcome.status === "missing"
      ? { hold: "input" as const, holdReason: `验收判定存在缺证项；请补证后再提交。` }
      : outcome.status === "reject" && typeof reworkLimit === "number" && reworkUsed > reworkLimit
        ? { hold: "input" as const, holdReason: `返工已超过上限（${reworkLimit} 次）；请人工核验后再继续。` }
        : undefined;
    const verdictEvent = await this.repo.appendCollaborationEvent({
      taskId: input.taskId,
      expectedRevision: card.revision,
      kind: "verdict",
      actor: card.roles.reviewer,
      operationId,
      requestDigest: createHash("sha256").update(`verdict:${input.jobId}:${outcome.status}`).digest("hex"),
      payload: { schemaVersion: 1, fields: { status: outcome.status, items: outcome.items } },
      relatedEventId: card.deliveryEventId,
      partnerJobId: input.jobId,
      snapshotPatch: {
        ...snapshotPatch,
        ...(holdPatch ?? {}),
      },
    });
    void verdictEvent;
    this.changes?.notify("goals");
    return { outcome, reworkUsed, reworkLimit: typeof reworkLimit === "number" ? reworkLimit : null };
  }

  /** Rework rejections counted on the CURRENT definition version AFTER the current start, one per
   * deliveryEventId, over the FULL history (never a 200-row window). */
  private async countCollaborationReworks(taskId: string, definitionVersion: number, startedEventId: string | null): Promise<number> {
    let startSeq = 0;
    if (startedEventId) {
      const startRow = await this.repo.getCollaborationEventById(startedEventId);
      if (startRow) startSeq = startRow.seq;
    }
    const seenDeliveries = new Set<string>();
    let afterSeq = 0;
    for (;;) {
      const page = await this.repo.listCollaborationEventsAscending(taskId, { afterSeq, limit: 200 });
      for (const row of page.items) {
        if (row.seq <= startSeq) continue;
        if (row.definitionVersion !== definitionVersion) continue;
        if (row.kind !== "verdict") continue;
        if (row.payload.schemaVersion !== 1 || row.payload.fields === null || typeof row.payload.fields !== "object") continue;
        const status = (row.payload.fields as { status?: unknown }).status;
        if (status !== "reject") continue;
        const delivery = row.relatedEventId ?? "";
        if (!seenDeliveries.has(delivery)) seenDeliveries.add(delivery);
      }
      if (!page.hasMore) break;
      afterSeq = page.items.at(-1)!.seq;
    }
    return seenDeliveries.size;
  }

  private async readReworkLimitAsync(startedEventId: string | null): Promise<number | null> {
    if (!startedEventId) return null;
    const startRow = await this.repo.getCollaborationEventById(startedEventId);
    if (!startRow || startRow.payload.schemaVersion !== 1 || startRow.payload.fields === null
      || typeof startRow.payload.fields !== "object") return null;
    const limit = (startRow.payload.fields as { reworkLimit?: unknown }).reworkLimit;
    return typeof limit === "number" && Number.isSafeInteger(limit) && limit >= 0 ? limit : null;
  }

  /** The user's own verdict through the trusted entry — same shape as a partner verdict, no job. */
  async applyUserVerdict(input: {
    readonly taskId: string;
    readonly actor: CollaborationSubject;
    readonly expectedRevision: number;
    readonly operationId: string;
    readonly requestDigest: string;
    readonly items: readonly { readonly criterionId: string; readonly decision: "pass" | "reject" | "missing"; readonly reason: string; readonly evidenceRefs: readonly string[] }[];
  }): Promise<{ readonly status: "pass" | "reject" | "missing" }> {
    const card = await this.requireCard(input.taskId);
    const replay = await this.replayEventOrAssertRevision(card, {
      operationId: input.operationId,
      requestDigest: input.requestDigest,
      expectedRevision: input.expectedRevision,
    });
    if (replay) {
      // A replay must be the SAME content: the digest string alone does not carry the per-item
      // verdicts, so the recorded items are compared against the submission directly.
      const recorded = replay.payload.schemaVersion === 1
        ? (replay.payload.fields as { readonly items?: unknown } | null)?.items
        : null;
      const signature = (items: unknown): string => JSON.stringify(items);
      const submitted = input.items.map((item) => ({ criterionId: item.criterionId, decision: item.decision, reason: item.reason.trim(), evidenceRefs: item.evidenceRefs.filter((ref) => ref.trim()) }));
      if (Array.isArray(recorded) && signature(recorded) === signature(submitted)) {
        const status = (replay.payload.fields as { readonly status?: unknown } | null)?.status;
        if (status === "pass" || status === "reject" || status === "missing") return { status };
      }
      throw new Error(`协作操作 ${input.operationId} 之前以不同内容执行过；请换新的操作键，本次未写入。`);
    }
    if (input.actor.kind !== "user") throw new Error("只有用户本人入口可以走用户验收。");
    if (card.roles.reviewer === null) {
      throw new Error("本卡未安排独立验收者（免验收模式）；不能走用户验收，请直接结算。");
    }
    if (card.roles.reviewer.kind !== "user" || card.roles.reviewer.id !== input.actor.id) {
      throw new Error(`本卡指定验收者是 ${card.roles.reviewer.kind}:${card.roles.reviewer.id}；非本人不能代签。`);
    }
    if (card.phase !== "review") throw new Error("协作卡不在验收阶段；不能验收。");
    if (card.activeJobId !== null) throw new Error("协作卡有在途委派；请先等待作业结束，再验收。");
    if (card.deliveryEventId === null) throw new Error("没有有效交付；不能验收。");
    const verifiedDelivery = await this.verifyCollaborationDelivery(input.taskId);
    if (!verifiedDelivery.ok) {
      throw new Error(`验收前交付复算未通过：${verifiedDelivery.reasons.join("；")}`);
    }
    const byId = new Map<string, { decision: "pass" | "reject" | "missing"; reason: string; evidenceRefs: readonly string[] }>();
    for (const item of input.items) {
      if (byId.has(item.criterionId)) throw new Error(`标准 ${item.criterionId} 重复判定；未写入。`);
      const known = card.criteria.items.find((criterion) => criterion.id === item.criterionId);
      if (!known) throw new Error(`未知的标准 ${item.criterionId}；未写入。`);
      // Per-decision requiredness, mirrored from the renderer's verdictDraftValid: 通过 may stay
      // empty; 退回 needs a reason; 缺证据 must cite the evidence to supply.
      if (item.decision === "reject" && !item.reason.trim()) throw new Error(`标准 ${item.criterionId} 的退回判定需要非空理由；未写入。`);
      if (item.decision === "missing" && item.evidenceRefs.filter((ref) => ref.trim()).length === 0) {
        throw new Error(`标准 ${item.criterionId} 的缺证据判定必须引用可核验证据；未写入。`);
      }
      byId.set(item.criterionId, { decision: item.decision, reason: item.reason.trim(), evidenceRefs: item.evidenceRefs.filter((ref) => ref.trim()) });
    }
    for (const criterion of card.criteria.items) {
      if (!byId.has(criterion.id)) throw new Error(`缺少标准 ${criterion.id} 的判定；未写入。`);
    }
    const items = card.criteria.items.map((criterion) => ({ criterionId: criterion.id, ...byId.get(criterion.id)! }));
    const status = items.some((item) => item.decision === "reject") ? "reject"
      : items.some((item) => item.decision === "missing") ? "missing" : "pass";
    const reworkLimit = await this.readReworkLimitAsync(card.startedEventId);
    const reworkUsed = status === "reject"
      ? (await this.countCollaborationReworks(input.taskId, card.definitionVersion, card.startedEventId)) + 1
      : await this.countCollaborationReworks(input.taskId, card.definitionVersion, card.startedEventId);
    const snapshotPatch: CollaborationSnapshotPatch = status === "reject"
      ? { verdictEventId: "self", deliveryEventId: null, phase: "execute" }
      : status === "pass" ? { verdictEventId: "self" } : {};
    const holdPatch = status === "missing"
      ? { hold: "input" as const, holdReason: "验收判定存在缺证项；请补证后再提交。" }
      : status === "reject" && typeof reworkLimit === "number" && reworkUsed > reworkLimit
        ? { hold: "input" as const, holdReason: `返工已超过上限（${reworkLimit} 次）；请人工核验后再继续。` }
        : undefined;
    const result = await this.repo.appendCollaborationEvent({
      taskId: input.taskId,
      expectedRevision: input.expectedRevision,
      kind: "verdict",
      actor: input.actor,
      operationId: input.operationId,
      requestDigest: input.requestDigest,
      payload: { schemaVersion: 1, fields: { status, items, by: "user" } },
      relatedEventId: card.deliveryEventId,
      snapshotPatch: { ...snapshotPatch, ...(holdPatch ?? {}) },
    });
    if (result.outcome === "duplicate") {
      const recordedStatus = result.event.payload.schemaVersion === 1
        ? (result.event.payload.fields as { readonly status?: unknown } | null)?.status
        : null;
      if (recordedStatus === "pass" || recordedStatus === "reject" || recordedStatus === "missing") {
        return { status: recordedStatus };
      }
      throw new Error("该验收操作键已使用过；请换新操作键，未写入。");
    }
    this.changes?.notify("goals");
    if (status === "reject" && !holdPatch) this.taskTriggerDrain?.(input.taskId);
    return { status };
  }

  /** The trusted user entry's identity: the same subject the agent-side user actions record. */
  private static readonly TRUSTED_USER: CollaborationSubject = { kind: "user", id: "owner", displayName: "Owner" };

  /** The caller's optimistic lock, checked before every state gate: a stale read is refused with
   * the recoverable conflict error (renderer keeps the input) and nothing is written. */
  private assertCallerRevision(card: TaskCollaborationRecord, expectedRevision: number | undefined): void {
    if (expectedRevision !== undefined && card.revision !== expectedRevision) {
      throw new Error(`任务 ${card.taskId} 的协作版本已变化；${TASK_COLLAB_CONFLICT_MARK}，本次未写入。`);
    }
  }

  /**
   * Replay first, then the lock: an operation key that already ran with the same content returns
   * its recorded event (idempotent retry, whatever the current revision); the same key with
   * different content is refused; a live key meets the caller's optimistic lock before any state
   * gate, so any outside advance surfaces as the recoverable conflict error.
   */
  private async replayEventOrAssertRevision(card: TaskCollaborationRecord, input: {
    readonly operationId: string;
    readonly requestDigest: string;
    readonly expectedRevision: number | undefined;
  }): Promise<TaskCollaborationEventRecord | null> {
    const prior = await this.repo.findCollaborationEventByOperation(card.taskId, input.operationId);
    if (prior) {
      if (prior.requestDigest !== input.requestDigest) {
        throw new Error(`协作操作 ${input.operationId} 之前以不同内容执行过；请换新的操作键，本次未写入。`);
      }
      return prior;
    }
    this.assertCallerRevision(card, input.expectedRevision);
    return null;
  }

  private userDigest(taskId: string, operationId: string, body: string): string {
    return createHash("sha256").update(`${taskId}:${operationId}:${body}`).digest("hex");
  }

  /** Trusted IPC: the person pauses a card. `expectedRevision` is the optimistic lock; a stale
   * one is refused with the recoverable conflict error and nothing is written. */
  async pauseCollaborationByUser(input: {
    readonly taskId: string;
    readonly expectedRevision: number;
    readonly operationId: string;
    readonly reason?: string;
  }): Promise<{ readonly ok: true; readonly hold: TaskCollaborationRecord["hold"] }> {
    const event = await this.pauseCollaboration({
      taskId: input.taskId,
      actor: TaskService.TRUSTED_USER,
      operationId: input.operationId,
      requestDigest: this.userDigest(input.taskId, input.operationId, input.reason ?? ""),
      payload: { schemaVersion: 1, fields: { by: "user", ...(input.reason ? { reason: input.reason } : {}) } },
      expectedRevision: input.expectedRevision,
      reason: input.reason,
    });
    return { ok: true, hold: "paused" };
  }

  /** Trusted IPC: the person resumes a paused card. What happened while paused was already
   * reconciled by the host; resuming only clears the hold. */
  async resumeCollaborationByUser(input: {
    readonly taskId: string;
    readonly expectedRevision: number;
    readonly operationId: string;
  }): Promise<{ readonly ok: true }> {
    await this.resumeCollaboration({
      taskId: input.taskId,
      actor: TaskService.TRUSTED_USER,
      operationId: input.operationId,
      requestDigest: this.userDigest(input.taskId, input.operationId, "resume"),
      payload: { schemaVersion: 1, fields: { by: "user" } },
      expectedRevision: input.expectedRevision,
    });
    return { ok: true };
  }

  /** Trusted IPC: the person resolves a `reconcile`-held card after verifying the external job. */
  async resolveCollaborationReconcileByUser(input: {
    readonly taskId: string;
    readonly expectedRevision: number;
    readonly operationId: string;
    readonly reason?: string;
  }): Promise<{ readonly ok: true; readonly releasedJobId: string | null }> {
    const note = input.reason?.trim() || "已确认核对结果并解除锁定";
    const resolved = await this.resolveCollaborationReconcile({
      taskId: input.taskId,
      expectedRevision: input.expectedRevision,
      actor: TaskService.TRUSTED_USER,
      operationId: input.operationId,
      requestDigest: this.userDigest(input.taskId, input.operationId, `reconcile:${note}`),
      payload: { schemaVersion: 1, fields: { by: "user", resolution: "cleared", reason: note } },
      reason: note,
    });
    return { ok: true, releasedJobId: resolved.releasedJobId };
  }

  /** Trusted IPC: the card's own user reviewer records the per-criterion verdict. */
  async applyUserVerdictByUser(input: {
    readonly taskId: string;
    readonly expectedRevision: number;
    readonly operationId: string;
    readonly items: readonly UserVerdictItemInput[];
  }): Promise<{ readonly status: "pass" | "reject" | "missing" }> {
    const verdict = await this.applyUserVerdict({
      taskId: input.taskId,
      actor: TaskService.TRUSTED_USER,
      expectedRevision: input.expectedRevision,
      operationId: input.operationId,
      requestDigest: this.userDigest(input.taskId, input.operationId, JSON.stringify(input.items.map((item) => [item.criterionId, item.decision]))),
      items: input.items.map((item) => ({
        criterionId: item.criterionId,
        decision: item.decision,
        reason: item.reason,
        evidenceRefs: item.evidenceRefs ?? [],
      })),
    });
    return { status: verdict.status };
  }

  // -----------------------------------------------------------------------
  // Trusted UI card writes (V2.1 §5.2). The renderer never names an actor: the
  // recorded identity is the trusted user below, executor/reviewer subjects are
  // REAL partner subjects the host resolved (id + source fingerprint), the
  // request digest is derived host-side from the content, and the caller's
  // `expectedRevision` is asserted against a fresh read before any state gate —
  // a stale one is the recoverable conflict error, nothing written.
  // -----------------------------------------------------------------------

  /** Trusted IPC: the person hands an idle task to the collaboration flow. */
  async arrangeCollaborationByUser(input: {
    readonly taskId: string;
    readonly operationId: string;
    readonly executor: CollaborationSubject;
    readonly reviewer: CollaborationSubject | null;
    readonly criteria?: readonly { readonly id: string; readonly text: string }[];
  }): Promise<TaskCollaborationRecord> {
    return this.arrangeCollaboration({
      taskId: input.taskId,
      proposer: TaskService.TRUSTED_USER,
      registeredBy: TaskService.TRUSTED_USER,
      planner: null,
      executor: input.executor,
      reviewer: input.reviewer,
      criteria: input.criteria !== undefined && input.criteria.length > 0
        ? { schemaVersion: 1, items: input.criteria.map((item) => ({ id: item.id, text: item.text })) }
        : { schemaVersion: 1, items: [{ id: "crit-1", text: "按任务验收标准核验交付" }] },
      operationId: input.operationId,
      requestDigest: this.userDigest(input.taskId, input.operationId,
        JSON.stringify({ executor: input.executor, reviewer: input.reviewer, criteria: input.criteria ?? null })),
      payload: { schemaVersion: 1, fields: { by: "user" } },
    });
  }

  /** Trusted IPC: the person starts an arranged card. */
  async startCollaborationByUser(input: {
    readonly taskId: string;
    readonly expectedRevision: number;
    readonly operationId: string;
    readonly reworkLimit?: number;
  }): Promise<{ readonly startedEventId: string }> {
    const card = await this.requireCard(input.taskId);
    const reworkLimit = assertReworkLimit(input.reworkLimit);
    // Replay first (pause/resume口径): a crashed retry with the same key returns the recorded
    // event even though the revision moved on; the lock only guards a LIVE key.
    const replay = await this.replayEventOrAssertRevision(card, {
      operationId: input.operationId,
      requestDigest: this.userDigest(input.taskId, input.operationId, `start:${reworkLimit}`),
      expectedRevision: input.expectedRevision,
    });
    if (replay) return { startedEventId: replay.id };
    const event = await this.startCollaboration({
      taskId: input.taskId,
      expectedRevision: input.expectedRevision,
      actor: TaskService.TRUSTED_USER,
      operationId: input.operationId,
      requestDigest: this.userDigest(input.taskId, input.operationId, `start:${reworkLimit}`),
      payload: { schemaVersion: 1, fields: { by: "user", authorizedBoundaries: [], reworkLimit } },
    });
    this.taskTriggerDrain?.(input.taskId);
    return { startedEventId: event.id };
  }

  /** Trusted IPC: the person changes the card's definition. */
  async changeCollaborationByUser(input: {
    readonly taskId: string;
    readonly expectedRevision: number;
    readonly operationId: string;
    readonly criteria?: readonly { readonly id: string; readonly text: string }[];
    readonly title?: string;
    readonly description?: string;
    readonly boundaries?: string;
  }): Promise<{ readonly definitionVersion: number }> {
    const card = await this.requireCard(input.taskId);
    const requestDigest = this.userDigest(input.taskId, input.operationId,
      JSON.stringify({ criteria: input.criteria ?? null, title: input.title ?? null, description: input.description ?? null, boundaries: input.boundaries ?? null }));
    const replay = await this.replayEventOrAssertRevision(card, {
      operationId: input.operationId, requestDigest, expectedRevision: input.expectedRevision,
    });
    if (replay) return { definitionVersion: replay.definitionVersion };
    const event = await this.changeCollaborationDefinition({
      taskId: input.taskId,
      expectedRevision: input.expectedRevision,
      actor: TaskService.TRUSTED_USER,
      operationId: input.operationId,
      requestDigest,
      payload: { schemaVersion: 1, fields: { by: "user" } },
      ...(input.criteria !== undefined ? { criteria: { schemaVersion: 1, items: input.criteria.map((item) => ({ id: item.id, text: item.text })) } } : {}),
      ...(input.title !== undefined ? { title: input.title } : {}),
      ...(input.description !== undefined ? { description: input.description } : {}),
      ...(input.boundaries !== undefined ? { boundaries: input.boundaries } : {}),
    });
    return { definitionVersion: event.definitionVersion };
  }

  /** Trusted IPC: the person reassigns roles. Subjects are host-resolved; `reviewer: null`
   * switches the card to the 免验收 mode. */
  async reassignCollaborationByUser(input: {
    readonly taskId: string;
    readonly expectedRevision: number;
    readonly operationId: string;
    readonly executor?: CollaborationSubject;
    readonly reviewer?: CollaborationSubject | null;
  }): Promise<{ readonly ok: true }> {
    const card = await this.requireCard(input.taskId);
    const requestDigest = this.userDigest(input.taskId, input.operationId,
      JSON.stringify({ executor: input.executor ?? null, reviewer: input.reviewer === undefined ? "unchanged" : input.reviewer }));
    const replay = await this.replayEventOrAssertRevision(card, {
      operationId: input.operationId, requestDigest, expectedRevision: input.expectedRevision,
    });
    if (replay) return { ok: true };
    if (input.executor === undefined && input.reviewer === undefined) {
      throw new Error("改派需要给出新的执行者或验收者；未改动。");
    }
    await this.reassignCollaboration({
      taskId: input.taskId,
      expectedRevision: input.expectedRevision,
      actor: TaskService.TRUSTED_USER,
      operationId: input.operationId,
      requestDigest,
      payload: { schemaVersion: 1, fields: { by: "user" } },
      ...(input.executor !== undefined ? { executor: input.executor } : {}),
      ...(input.reviewer !== undefined ? { reviewer: input.reviewer } : {}),
    });
    return { ok: true };
  }

  /** Trusted IPC: the person settles the card (the only completion door, service-verified). */
  async settleCollaborationByUser(input: {
    readonly taskId: string;
    readonly expectedRevision: number;
    readonly operationId: string;
    readonly expectedFlowVersion?: number;
    readonly completedNote: string;
  }): Promise<{ readonly taskId: string; readonly status: TaskStatus }> {
    const card = await this.requireCard(input.taskId);
    if (!input.completedNote.trim()) throw new Error("结算需要具体的完成依据；未结算。");
    const requestDigest = this.userDigest(input.taskId, input.operationId, `settle:${input.completedNote.trim()}`);
    // Replay first: a settled card's revision has advanced; the same key returns the settled
    // task instead of a spurious conflict.
    const replay = await this.replayEventOrAssertRevision(card, {
      operationId: input.operationId, requestDigest, expectedRevision: input.expectedRevision,
    });
    if (replay) {
      const settled = await this.repo.get(input.taskId);
      if (!settled || settled.status !== "done") {
        throw new Error(`结算操作 ${input.operationId} 已记录，但任务当前不是完成态；请刷新后核对，本次未写入。`);
      }
      return { taskId: settled.id, status: settled.status };
    }
    const result = await this.settleCollaboration({
      taskId: input.taskId,
      expectedRevision: input.expectedRevision,
      actor: TaskService.TRUSTED_USER,
      operationId: input.operationId,
      requestDigest,
      payload: { schemaVersion: 1, fields: { by: "user" } },
      completedNote: input.completedNote.trim(),
      ...(input.expectedFlowVersion !== undefined ? { expectedFlowVersion: input.expectedFlowVersion } : {}),
    });
    return { taskId: result.task.id, status: result.task.status };
  }

  /**
   * Structured input references (V2.1 §4.2): add/remove by ref, deduplicated, refs and provenance
   * metadata only. The write gate is a SYNTAX gate (`parseResourceRef`: kind closure + target
   * shape) — it is never a read authorization; every read/preview re-authorizes through the
   * resolver, and an unauthorized ref fails explicitly there.
   *
   * Concurrency is the §5.2 flow-version lock: the caller passes the version it read, the write
   * CASes and advances the task's own version exactly +1, and a stale caller is refused with the
   * current version (draft preserved). An operation whose merge yields the stored set unchanged
   * is a no-op — an identical retry returns the current state without another version bump.
   */
  async updateTaskInputRefs(input: {
    readonly taskId: string;
    readonly expectedFlowVersion: number;
    readonly add?: readonly { readonly ref: string; readonly label?: string }[];
    readonly removeRefs?: readonly string[];
    readonly addedBy: TaskInputRefEntry["addedBy"];
    /** Where the reference came from; null falls back to the task's own conversation. */
    readonly originThreadId: string | null;
  }): Promise<TaskUpdateInputRefsResult> {
    if (!Number.isSafeInteger(input.expectedFlowVersion) || input.expectedFlowVersion < 1) {
      throw new Error("输入资料变更缺少有效的流程版本（先读取任务的 flowVersion）；未写入。");
    }
    const task = await this.requireLiveTask(input.taskId);
    const originThreadId = input.originThreadId ?? task.threadId;
    const removed = new Set((input.removeRefs ?? []).map((raw) => raw.trim()).filter(Boolean));
    let entries = (task.inputRefs ?? []).filter((entry) => !removed.has(entry.ref));
    for (const item of input.add ?? []) {
      const raw = item.ref.trim();
      // 写前校验只是语法门（§4.2 冻结口径）：kind 闭集 + target 语法。解析成功不是读取授权证明。
      const parsed = parseResourceRef(raw);
      if (!parsed) {
        throw new Error(`无法识别的资源引用：${raw.slice(0, 120)}。引用需为 kind:target 形式，且 kind 属于系统支持的类型；未写入。`);
      }
      const ref = formatResourceRef(parsed);
      if (entries.some((entry) => entry.ref === ref)) continue;
      if (entries.length + 1 > MAX_INPUT_REFS) {
        throw new Error(`任务的输入资料最多 ${MAX_INPUT_REFS} 条；请先移除不再需要的引用，未写入。`);
      }
      const label = item.label?.trim();
      entries = [...entries, {
        ref,
        ...(label ? { label } : {}),
        addedBy: input.addedBy,
        originThreadId,
        addedAt: new Date().toISOString(),
      }];
    }
    // Idempotent replay: the merge reproduced the stored set, so this operation has already
    // landed — return the current state without another version advance.
    if (JSON.stringify(entries) === JSON.stringify(task.inputRefs ?? [])) {
      return { entries: task.inputRefs ?? [], flowVersion: task.flowVersion };
    }
    const saved = await this.repo.updateInputRefs(input.taskId, entries, input.expectedFlowVersion);
    this.changes?.notify("goals");
    return { entries: saved.inputRefs ?? [], flowVersion: saved.flowVersion };
  }

  /**
   * Startup backlog: every terminal dispatched job without a receipt goes through the same
   * reconciler. Shutdown-suppressed callbacks, timeout-written cancellations and any missing
   * receipt are covered; a second restart adds nothing (the receipt key is idempotent).
   */
  async recoverCollaborationReceipts(): Promise<readonly { readonly job: PartnerJobRecord; readonly shouldWake: boolean }[]> {
    const backlog = await this.repo.listUnreceivedCollaborationJobs();
    const woken: { job: PartnerJobRecord; shouldWake: boolean }[] = [];
    for (const entry of backlog) {
      const job = await this.repo.getPartnerJobRecord(entry.jobId);
      if (!job) continue;
      const result = await this.reconcileCollaborationJobFinished(job).catch((error: unknown) => {
        console.warn(`[Jinn] Collaboration receipt recovery failed for ${entry.jobId}: ${error instanceof Error ? error.message : String(error)}`);
        return null;
      });
      if (result?.shouldWake) woken.push({ job, shouldWake: true });
    }
    return woken;
  }
}

/** What the projection needs from a card, with roles already parsed. */
interface CollabSummaryInput {
  readonly phase: TaskCollaborationRecord["phase"];
  readonly hold: TaskCollaborationRecord["hold"];
  readonly holdReason: string | null;
  readonly activeJobId: string | null;
  readonly deliveryEventId: string | null;
  /** A verdict already recorded for this delivery: the decision is made, the card no longer waits. */
  readonly verdictRecorded: boolean;
  readonly deliveryCount: number;
  readonly executorLabel: string;
  readonly reviewerPresent: boolean;
  readonly reviewerIsUser: boolean;
  readonly reviewerLabel: string;
}

/** Whether a card's roles blob carries a reviewer at all (`null` = 免验收; corrupt blob = no). */
function reviewerPresentOf(rolesJson: string): boolean {
  try {
    const parsed = JSON.parse(rolesJson) as { reviewer?: unknown };
    return parsed.reviewer !== null && parsed.reviewer !== undefined;
  } catch {
    return false;
  }
}

/**
 * The start event's rework ceiling drives the verdict hold (`reworkUsed > reworkLimit` pauses for
 * the person). A NaN, negative or fractional value would silently disable that circuit breaker
 * (NaN comparisons are always false — unlimited reworks), so every caller's value is checked here
 * once. Undefined keeps the default ceiling.
 */
export function assertReworkLimit(value: number | undefined): number {
  if (value === undefined) return 3;
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error("返工上限必须是不小于 0 的整数；未开始。");
  }
  return value;
}

/** The repository's summary row, parsed once for the whole page. */
function summaryOf(row: {
  readonly taskId: string;
  readonly phase: TaskCollaborationRecord["phase"];
  readonly hold: TaskCollaborationRecord["hold"];
  readonly holdReason: string | null;
  readonly rolesJson: string;
  readonly activeJobId: string | null;
  readonly deliveryEventId: string | null;
  readonly verdictEventId: string | null;
  readonly deliveryCount: number;
}): CollabSummaryInput {
  let executorLabel = "执行伙伴";
  let reviewerIsUser = false;
  let reviewerLabel = "验收伙伴";
  try {
    const parsed = JSON.parse(row.rolesJson) as { executor?: { displayName?: unknown } | null; reviewer?: { kind?: unknown; displayName?: unknown } | null };
    if (typeof parsed.executor?.displayName === "string" && parsed.executor.displayName.trim()) executorLabel = parsed.executor.displayName;
    // 免验收卡（V2.1 §2）的 reviewer 键为 null：不判为待用户验收，列表标签落到「免验收」。
    // 旧数据（reviewer 为完整主体）与损坏数据行为不变。
    if (parsed.reviewer === null) {
      reviewerLabel = "免验收";
    } else if (parsed.reviewer !== undefined) {
      reviewerIsUser = parsed.reviewer.kind === "user";
      if (typeof parsed.reviewer.displayName === "string" && parsed.reviewer.displayName.trim()) reviewerLabel = parsed.reviewer.displayName;
    }
  } catch {
    // An unreadable roles blob keeps the generic labels; the card itself still shows the truth.
  }
  return {
    phase: row.phase,
    hold: row.hold,
    holdReason: row.holdReason,
    activeJobId: row.activeJobId,
    deliveryEventId: row.deliveryEventId,
    verdictRecorded: row.verdictEventId !== null,
    deliveryCount: row.deliveryCount,
    executorLabel,
    reviewerPresent: reviewerPresentOf(row.rolesJson),
    reviewerIsUser,
    reviewerLabel,
  };
}

/** Who a collaboration event says acted, derived from the ordinary completion actor. */
function collaborationActorOf(actor: TaskCompletionActor): CollaborationSubject {
  if (actor === "user") return { kind: "user", id: "owner", displayName: "Owner" };
  if (actor === "agent") return { kind: "agent", id: "main-agent", displayName: "主 Agent" };
  return { kind: "system", id: "jinn-host", displayName: "Jinn" };
}

/** First-version role matrix (architecture §3.1): partners execute; another partner or the user
 * reviews, independently of the executor; the main Agent plans, coordinates and settles. */
function assertFirstVersionRoles(roles: CollaborationRoles): void {
  if (roles.executor.kind !== "partner") {
    throw new Error("首版协作仅允许伙伴执行；请选择伙伴作为执行者，未转入协作。");
  }
  if (roles.reviewer === null) {
    throw new Error("首版协作必须安排独立验收者（或免验收模式）；未转入协作。");
  }
  if (roles.reviewer.kind !== "partner" && roles.reviewer.kind !== "user") {
    throw new Error("首版验收者只能是另一伙伴或用户；未转入协作。");
  }
  if (roles.executor.id === roles.reviewer.id) {
    throw new Error("执行者不能验收本人产出；独立验收是首版底线，未转入协作。");
  }
  if (roles.executor.sourceFingerprint && roles.reviewer.sourceFingerprint && samePartnerSource(roles.executor.sourceFingerprint, roles.reviewer.sourceFingerprint)) {
    throw new Error("执行者与验收者携带同一来源身份指纹；别名不得绕过独立验收，未转入协作。");
  }
}

/**
 * V2.1 §2 的放宽角色矩阵（冲突 1 的最小兼容方案）：`reviewer: null`（免验收）只豁免验收者
 * 身份检查——回执、目录锁与崩溃恢复门禁在结算事务内核验，这里不放松；有验收者的卡原样
 * 沿用 `assertFirstVersionRoles`（C02 语义零改动）。免验收卡允许 partner/agent/user 执行者
 * （普通单人任务仍走普通 Task，卡内 agent/user 仅用于需要事件审计/结构化交接语义的场景）。
 */
function assertV21Roles(roles: CollaborationRoles): void {
  if (roles.reviewer !== null) {
    assertFirstVersionRoles(roles);
    return;
  }
  if (roles.executor.kind !== "partner" && roles.executor.kind !== "agent" && roles.executor.kind !== "user") {
    throw new Error("免验收协作的执行者只能是伙伴、主 Agent 或用户；未转入协作。");
  }
}
