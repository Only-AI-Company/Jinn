/**
 * The renderer's contract for durable work items. Tasks are part of the goals surface: the page
 * creates, progresses, completes and removes them next to the Goal they advance.
 */

import type {
  TaskCollaborationEventRecord,
  TaskCollaborationRecord,
  TaskDeleteImpact,
  TaskDependencySummary,
  TaskFlowOperation,
  TaskFlowStages,
  TaskInputRefEntry,
  TaskRecord,
  TaskScheduleSummary,
  TaskStatus,
  TaskUpsertInput,
} from "./domain";
import type { ResourceKind } from "./resourceRefs";
import type { CursorPage } from "./pagination";

/** Only Pi currently enforces the complete blind-review policy. */
export function supportsBlindReview(partner: { readonly runtime: string }): boolean {
  return partner.runtime === "pi-session";
}

export type TaskSortBy = "default" | "manual" | "priority" | "updated" | "created" | "due";

export interface TaskListFilter {
  readonly goalId?: string;
  readonly threadId?: string;
  readonly status?: TaskStatus;
  readonly openOnly?: boolean;
  readonly parentTaskId?: string;
  /** Only rows whose parent stage is this stable stage id (relation card: 同阶段并行). */
  readonly stepId?: string;
  /** Only root tasks (no parent): the workbench tree's top level. */
  readonly rootOnly?: boolean;
  /** Server-projected board bucket (V2.1 §5.1); the renderer never derives one itself. */
  readonly boardBucket?: TaskBoardBucket;
  readonly priority?: number;
  /** Tasks whose executor (collaboration card, else linked partner job) is this partner. */
  readonly partnerId?: string;
  readonly search?: string;
  /** Only collaborated Tasks whose reviewer is the user and whose verdict is due right now. */
  readonly needsMe?: boolean;
  /** Restrict results to tasks completed (or updated if completed_at is null) within the last N days. */
  readonly completedWithinDays?: number;
  /** Server-side sort order (all modes preserve deterministic keyset pagination). */
  readonly sortBy?: TaskSortBy;
  readonly limit?: number;
  readonly cursor?: string | null;
}

/**
 * The workbench's read-only lifecycle bucket, projected SERVER-side (V2.1 §5.1). It never becomes
 * a writable field and never derives from a stage's unlock state — busy-ness and the baton come
 * from subtasks, cards and real partner jobs only (F4). `cancelled` sits outside the four buckets
 * and stays reachable through its own status filter.
 */
export type TaskBoardBucket = "plan" | "active" | "review" | "done";

/** Everything `boardBucketOf` needs, all of it already on a list row or its batched projection. */
export interface TaskBoardBucketInput {
  readonly status: TaskStatus;
  readonly collab: {
    readonly phase: TaskCollaborationRecord["phase"];
    readonly started: boolean;
    /** False also for 免验收 cards (reviewer: null): they never sit in review. */
    readonly reviewerPresent: boolean;
  } | null;
}

/** The one derivation of the board bucket; list rows, the detail view and tests share it. */
export function boardBucketOf(input: TaskBoardBucketInput): TaskBoardBucket | null {
  if (input.status === "done") return "done";
  if (input.status === "cancelled") return null;
  if (input.collab?.phase === "review" && input.collab.reviewerPresent) return "review";
  if (input.status === "running" || input.status === "waiting" || input.status === "blocked") return "active";
  if (input.collab?.started === true) return "active";
  if (input.status === "pending") return "plan";
  return null;
}

/**
 * What one collaborated Task looks like in a list, projected server-side in ONE batched query
 * (never N+1). `null` for ordinary Tasks, which keep working exactly as before.
 * Counts and the `needsMe` filter are aggregated over the WHOLE filtered set before pagination,
 * so a last-page hit still shows in the first page's totals.
 */
export interface TaskCollabSummary {
  readonly phase: TaskCollaborationRecord["phase"];
  readonly hold: TaskCollaborationRecord["hold"];
  /** Why the card is not advancing, in the service's own words; null while it advances. */
  readonly holdReason: string | null;
  /** Deliveries of the card's current definition ("第 N 次交付"). */
  readonly deliveryCount: number;
  /** Who holds the ball right now: the executing partner, the reviewer, or the Agent. */
  readonly handlerLabel: string | null;
  /** True while a delegation is in flight; "已暂停" and "执行中" can then be told apart. */
  readonly working: boolean;
  /** The user's verdict is due on this card right now (reviewer = user, delivery waiting). */
  readonly needsMe: boolean;
  readonly needsMeReason: string | null;
  /** True when delivery + required acceptance verdict are complete and the card awaits settlement. */
  readonly readyToSettle?: boolean;
  /** True when a live delivery is recorded on the current definition version. */
  readonly hasDelivery?: boolean;
  /** The one thing that happens next, in plain words. */
  readonly nextStep: string;
}

export type TaskDisplayTone = "neutral" | "accent" | "warning" | "success";
export type TaskDisplayRing = "pending" | "active" | "attention" | "paused" | "done" | "cancelled";

export interface TaskDisplayState {
  readonly label: string;
  readonly tone: TaskDisplayTone;
  readonly ring: TaskDisplayRing;
  readonly needsAttention: boolean;
}

/**
 * Single source of truth for user-visible Task status across cards, lists, details and floating
 * strips. Collaboration cards project from `collabSummary` (never leaking raw `tasks.status` like
 * `waiting`/`pending`); ordinary tasks project directly from `status`.
 */
export function resolveTaskDisplayState(input: {
  readonly status: TaskStatus;
  readonly collabSummary?: TaskCollabSummary | null;
}): TaskDisplayState {
  if (input.status === "done") {
    return { label: "已完成", tone: "success", ring: "done", needsAttention: false };
  }
  if (input.status === "cancelled") {
    return { label: "已取消", tone: "neutral", ring: "cancelled", needsAttention: false };
  }
  const collab = input.collabSummary;
  if (collab) {
    if (collab.hold === "reconcile") {
      return { label: "待核对", tone: "warning", ring: "attention", needsAttention: true };
    }
    if (collab.hold === "input") {
      return { label: "待处理", tone: "warning", ring: "attention", needsAttention: true };
    }
    if (collab.hold === "paused") {
      return { label: "已暂停", tone: "neutral", ring: "paused", needsAttention: false };
    }
    if (collab.readyToSettle === true || collab.phase === "settle") {
      return { label: "待结算", tone: "accent", ring: "active", needsAttention: false };
    }
    if (collab.phase === "review") {
      return {
        label: "验收中",
        tone: collab.needsMe ? "warning" : "accent",
        ring: collab.needsMe ? "attention" : "active",
        needsAttention: collab.needsMe,
      };
    }
    if (collab.phase === "plan") {
      return { label: "待启动", tone: "neutral", ring: "pending", needsAttention: false };
    }
    return collab.working
      ? { label: "执行中", tone: "accent", ring: "active", needsAttention: false }
      : { label: "待派发", tone: "neutral", ring: "active", needsAttention: false };
  }
  if (input.status === "running") {
    return { label: "执行中", tone: "accent", ring: "active", needsAttention: false };
  }
  if (input.status === "waiting") {
    return { label: "等待中", tone: "warning", ring: "active", needsAttention: false };
  }
  if (input.status === "blocked") {
    return { label: "受阻", tone: "warning", ring: "attention", needsAttention: true };
  }
  return { label: "待开始", tone: "neutral", ring: "pending", needsAttention: false };
}

export interface TaskStartEligibility {
  readonly allowed: boolean;
  readonly reason: string | null;
}

/**
 * Single source of truth for whether manual `立即执行` (`startTaskNow`) is valid right now.
 * Mirrors the host guards (`startTaskImmediately` + `requestWorkflowStart`) so UI never exposes
 * a start button on an executing, reviewing, held, or awaiting-settlement task.
 */
export function canStartTaskNow(input: {
  readonly status: TaskStatus;
  readonly collabSummary?: TaskCollabSummary | null;
  readonly waitingDepsCount?: number;
  readonly linkedJobActive?: boolean;
  readonly stageUnlocked?: boolean;
}): TaskStartEligibility {
  if (input.status === "done") {
    return { allowed: false, reason: "任务已完成；如需再次执行，请先重开为待开始。" };
  }
  if (input.status === "cancelled") {
    return { allowed: false, reason: "已取消的任务不能直接执行；请先恢复为待开始。" };
  }
  if (input.status === "running") {
    return { allowed: false, reason: "任务已经在执行中；请到关联对话查看进度。" };
  }
  if ((input.waitingDepsCount ?? 0) > 0) {
    return { allowed: false, reason: "前置任务尚未完成；请等前置完成后再启动。" };
  }
  if (input.stageUnlocked === false) {
    return { allowed: false, reason: "所属阶段尚未解锁；请先完成前置阶段后再启动。" };
  }
  const collab = input.collabSummary;
  if (collab) {
    if (collab.working) {
      return { allowed: false, reason: "协作任务已有伙伴正在执行；请等待当前作业结束或点进详情查看进度。" };
    }
    if (collab.hold !== "none") {
      return { allowed: false, reason: "协作任务当前处于暂停或待处理状态；请先点进详情恢复或核对后再启动。" };
    }
    if (collab.readyToSettle === true || collab.phase === "settle") {
      return { allowed: false, reason: "协作任务已交付待结算；请点进详情确认结算，无需重新启动。" };
    }
    if (collab.phase === "review") {
      return { allowed: false, reason: "协作任务已进入验收阶段；请点进详情完成验收，无需重新启动。" };
    }
    if (collab.hasDelivery === true) {
      return { allowed: false, reason: "协作任务已登记交付；请点进详情验收或结算，无需重新启动。" };
    }
    if (input.status !== "pending") {
      return { allowed: false, reason: "协作任务当前已在处理中；请点进详情查看进展。" };
    }
    return { allowed: true, reason: null };
  }
  if (input.linkedJobActive) {
    return { allowed: false, reason: "关联伙伴作业仍在执行中；请等待当前作业结束。" };
  }
  if (input.status === "waiting") {
    return { allowed: false, reason: "任务正在等待执行结果；请稍候或点进详情查看进度。" };
  }
  return { allowed: true, reason: null };
}

export interface TaskDependencyCountSummary {
  readonly blockedByTotal: number;
  readonly blockedByUnfinished: number;
  readonly blocksTotal: number;
}

export type ChildAggregateStatus =
  | "all_completed"
  | "blocked"
  | "partially_completed"
  | "in_progress"
  | "pending";

export interface TaskChildProgressSummary {
  readonly total: number;
  readonly done: number;
  readonly blocked?: number;
  readonly running?: number;
  readonly waiting?: number;
  readonly pending?: number;
  readonly cancelled?: number;
  readonly aggregateStatus?: ChildAggregateStatus;
}

/** Pure read-only derivation of a parent task's child aggregate state (no extra DB column). */
export function deriveChildAggregateStatus(progress: {
  readonly total: number;
  readonly done: number;
  readonly blocked?: number;
  readonly running?: number;
  readonly waiting?: number;
}): ChildAggregateStatus {
  if (progress.total > 0 && progress.done >= progress.total) return "all_completed";
  if ((progress.blocked ?? 0) > 0) return "blocked";
  if (progress.done > 0 && progress.done < progress.total) return "partially_completed";
  if ((progress.running ?? 0) > 0 || (progress.waiting ?? 0) > 0) return "in_progress";
  return "pending";
}

/** A Task row plus its batched collaboration projection; ordinary rows carry `collabSummary: null`. */
export type TaskListItem = TaskRecord & {
  readonly collabSummary: TaskCollabSummary | null;
  /** Server-projected board bucket (§5.1); `null` only for cancelled rows, which sit outside the board. */
  readonly boardBucket: TaskBoardBucket | null;
  /** Direct children's done/total and read-only status breakdown in ONE batched read; `null` for leaves. */
  readonly childProgress: TaskChildProgressSummary | null;
  /** Batched peer-dependency counts (v21); `null` when this task has no dependencies or dependents. */
  readonly dependencySummary?: TaskDependencyCountSummary | null;
  /** Batched read-only projection of the pure Tick bound to this task (`rhythms.target_ref = 'task:<id>'`). */
  readonly schedule?: TaskScheduleSummary | null;
};

/** Pure read-only UI projection for live session-scoped task flows (zero business state machines). */
export interface ThreadTaskFlowFocus {
  readonly activeTasks: readonly TaskListItem[];
  readonly primaryTask: TaskListItem | null;
  readonly needsMeCount: number;
  readonly hasActiveTasks: boolean;
}

function isLiveSessionTaskFlow(task: TaskListItem): boolean {
  if (task.status === "done" || task.status === "cancelled") return false;
  if (task.collabSummary?.needsMe || task.collabSummary?.working) return true;
  if (task.boardBucket === "active" || task.boardBucket === "review") return true;
  const hasStages = (task.stages?.items.length ?? 0) > 0;
  const childTotal = task.childProgress?.total ?? 0;
  const childDone = task.childProgress?.done ?? 0;
  // Multi-step flow roots created by task_plan stay `pending`/`manual` while their stages/children run.
  if (hasStages || childTotal > 0) {
    return childTotal === 0 || childDone < childTotal;
  }
  return false;
}

function taskFlowPriorityRank(task: TaskListItem): number {
  if (task.collabSummary?.needsMe) return 0;
  if (task.collabSummary?.working) return 1;
  if (task.boardBucket === "review") return 2;
  if (task.boardBucket === "active") return 3;
  return 4;
}

function compareTaskFlowFocus(a: TaskListItem, b: TaskListItem): number {
  const rankDiff = taskFlowPriorityRank(a) - taskFlowPriorityRank(b);
  if (rankDiff !== 0) return rankDiff;
  const timeDiff = Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
  if (!Number.isNaN(timeDiff) && timeDiff !== 0) return timeDiff;
  return b.id.localeCompare(a.id);
}

/**
 * Selects only live / in-flight task flows belonging to `threadId` so the chat top strip stays quiet
 * when idle and highlights attention/newest flows first when active.
 */
export function selectThreadTaskFlowFocus(
  items: readonly TaskListItem[],
  threadId?: string,
): ThreadTaskFlowFocus {
  const activeTasks = items
    .filter((task) => (!threadId || task.threadId === threadId) && isLiveSessionTaskFlow(task))
    .sort(compareTaskFlowFocus);
  const needsMeCount = activeTasks.filter((task) => task.collabSummary?.needsMe === true).length;
  return {
    activeTasks,
    primaryTask: activeTasks[0] ?? null,
    needsMeCount,
    hasActiveTasks: activeTasks.length > 0,
  };
}

/** One criterion of the card's CURRENT definition with its latest verdict state (null = 未判定). */
export interface TaskCollabChecklistItem {
  readonly criterionId: string;
  readonly text: string;
  readonly decision: "pass" | "reject" | "missing" | null;
  readonly reason: string | null;
}

/** The collaboration side of one Task detail: card, current checklist, first history page. */
export interface TaskCollaborationDetailView {
  readonly card: TaskCollaborationRecord;
  /** The same projection list rows show (one derivation, two surfaces). */
  readonly summary: TaskCollabSummary;
  readonly checklist: readonly TaskCollabChecklistItem[];
  readonly events: readonly TaskCollaborationEventRecord[];
  readonly eventsTotal: number;
  readonly eventsHasMore: boolean;
  readonly eventsCursor: string | null;
}

export interface TaskCollaborationHistoryQuery {
  readonly limit?: number;
  readonly cursor?: string | null;
}

export interface TaskCollaborationPauseInput {
  readonly expectedRevision: number;
  readonly operationId: string;
  readonly reason?: string;
}

export interface TaskCollaborationResumeInput {
  readonly expectedRevision: number;
  readonly operationId: string;
}

export interface TaskCollaborationReconcileInput {
  readonly expectedRevision: number;
  readonly operationId: string;
  readonly reason?: string;
}

export type ResourceLeaseReconcileDecision = "release" | "keep_blocked";

export interface ResourceLeaseView {
  readonly leaseToken: string;
  readonly resourceId: string;
  readonly resourceKind: "workspace" | "worktree" | "pool" | "acp_session";
  readonly mode: "shared_read" | "exclusive_write";
  readonly ownerKind: "room_turn" | "partner_job" | "collaboration_job" | "rhythm" | "task_trigger";
  readonly ownerId: string;
  readonly parentThreadId: string | null;
  readonly state: "held" | "releasing" | "released" | "reconcile_required";
  readonly reconciliationStatus: "none" | "pending" | "resolved";
  readonly acquiredAt: string;
  readonly expiresAt: string;
  readonly updatedAt: string;
}

export interface UserVerdictItemInput {
  readonly criterionId: string;
  readonly decision: "pass" | "reject" | "missing";
  readonly reason: string;
  readonly evidenceRefs?: readonly string[];
}

export interface UserVerdictInput {
  readonly expectedRevision: number;
  readonly operationId: string;
  readonly items: readonly UserVerdictItemInput[];
}

/** A stale-card write was refused (both conflict messages share this phrase); the renderer keeps
 * the user's input and offers a refresh. */
export const TASK_COLLAB_CONFLICT_MARK = "请重新读取后再提交";

export interface TaskRemoveOptions {
  readonly confirmed?: boolean;
  readonly cascadeChildren?: boolean;
}

// ---------------------------------------------------------------------------
// Trusted user write doors (V2.1 §5.2). The renderer never supplies an identity:
// the host injects the user subject and resolves real partner subjects with their
// source fingerprints. Every card write carries the revision the renderer SAW
// (a stale one is refused with the recoverable conflict error and keeps the
// draft) plus a fresh operationId; the host derives the request digest from the
// content, so the same key replays its recorded event and a replayed key with
// different content is refused.
// ---------------------------------------------------------------------------

export interface TaskArrangeCollaborationInput {
  readonly operationId: string;
  readonly executorPartnerId: string;
  readonly reviewerPartnerId?: string;
  readonly reviewerIsUser?: boolean;
  /** 免验收 mode (V2.1 §2): no independent reviewer; settlement gates move into settle. */
  readonly reviewFree?: boolean;
  readonly criteria?: readonly { readonly id: string; readonly text: string }[];
}

export interface TaskStartCollaborationInput {
  readonly expectedRevision: number;
  readonly operationId: string;
  /** Rework ceiling; must be a whole number >= 0 — a bad value would disable the rework breaker. */
  readonly reworkLimit?: number;
}

export interface TaskChangeCollaborationInput {
  readonly expectedRevision: number;
  readonly operationId: string;
  readonly criteria?: readonly { readonly id: string; readonly text: string }[];
  readonly title?: string;
  readonly description?: string;
  readonly boundaries?: string;
}

export interface TaskReassignCollaborationInput {
  readonly expectedRevision: number;
  readonly operationId: string;
  readonly executorPartnerId?: string;
  readonly reviewerPartnerId?: string;
  readonly reviewerIsUser?: boolean;
  /** Switch the card to the 免验收 mode (reviewer: null). */
  readonly reviewFree?: boolean;
}

export interface TaskSettleCollaborationInput {
  readonly expectedRevision: number;
  readonly operationId: string;
  /** Parent flow-version CAS when the settled task hangs on a stage (V2.1 F2). */
  readonly expectedFlowVersion?: number;
  readonly completedNote: string;
}

/** One stage-list change on a parent task (V2.1 §3.2); the union lives beside the stage types. */
export type { TaskFlowOperation as TaskFlowStageOperation } from "./domain";

export interface TaskUpdateFlowStagesInput {
  readonly taskId: string;
  /** Optimistic lock (F2): must equal the parent's current flow version or the write is refused. */
  readonly expectedFlowVersion: number;
  readonly operation: TaskFlowOperation;
}

export interface TaskMoveToStageInput {
  readonly taskId: string;
  /** Optimistic lock on the PARENT's flow version (F2). */
  readonly expectedFlowVersion: number;
  readonly toStepId: string;
}

export interface TaskFlowWriteResultView {
  /** The parent's flow version AFTER this write. */
  readonly flowVersion: number;
  readonly stages: TaskFlowStages;
  /** Stages that entered the wake pipeline in this write; the UI renders them by unlock status only. */
  readonly wokeStageIds: readonly string[];
}

export interface TaskUpdateInputRefsInput {
  /**
   * Optimistic lock (V2.1 §5.2/F2): the flow version of the task being edited, as the caller
   * read it. The write CASes and advances it exactly +1, so a concurrent editor (UI or Agent)
   * working from a stale read is refused with the current version instead of overwriting it.
   */
  readonly expectedFlowVersion: number;
  /** New references to attach (deduplicated by ref; an existing ref keeps its stored entry). */
  readonly add?: readonly { readonly ref: string; readonly label?: string }[];
  /** Exact `kind:target` strings to remove; unknown ones are a no-op. */
  readonly removeRefs?: readonly string[];
}

export interface TaskUpdateInputRefsResult {
  readonly entries: readonly TaskInputRefEntry[];
  /** The task's flow version AFTER this write — the next call's CAS anchor. */
  readonly flowVersion: number;
}

/** One input reference as the workbench shows it: provenance metadata and availability only —
 * never content and never a resolved absolute path. Reading/previewing re-authorizes per kind
 * through the resolver; a well-formed-but-unauthorized ref fails explicitly at use (§4.2). */
export interface TaskWorkbenchInputRefView {
  readonly ref: string;
  readonly kind: ResourceKind;
  readonly target: string;
  readonly label: string | null;
  readonly addedBy: TaskInputRefEntry["addedBy"];
  readonly originThreadId: string | null;
  readonly addedAt: string;
  readonly available: boolean;
  /** What is wrong right now, in one line; null while available. */
  readonly statusDetail: string | null;
}

/** An aggregated artifact row. `fromChildTaskId` marks a child's deliverable shown on the parent —
 * display only: it grants no read authority anywhere else (§4.2 父子展示 ≠ 权限继承). */
export interface TaskWorkbenchArtifactView {
  readonly id: string;
  readonly title: string;
  readonly kind: string;
  readonly status: string;
  readonly taskId: string | null;
  readonly threadId: string;
  readonly createdAt: string;
  readonly fromChildTaskId: string | null;
}

/** Direct children, one batched read; their own trees load through pageTasks recursion. */
export interface TaskWorkbenchChildView {
  readonly id: string;
  readonly title: string;
  readonly status: TaskStatus;
  readonly stepId: string | null;
  readonly priority: number;
  readonly progress: { readonly total: number; readonly done: number };
  readonly collabSummary?: TaskCollabSummary | null;
}

/** The one-call task detail behind the workbench (V2.1 §5.2): definition relations, stages, safe
 * input metadata, aggregated artifacts and the collaboration summary — batched, never N+1. */
export interface TaskWorkbenchDetailView {
  readonly task: TaskRecord;
  readonly collabSummary: TaskCollabSummary | null;
  readonly checklist: readonly TaskCollabChecklistItem[];
  readonly parent: { readonly id: string; readonly title: string; readonly status: TaskStatus } | null;
  /** This child's own stage inside the parent's flow, by stable id. */
  readonly parentStageId: string | null;
  readonly parentStageLabel: string | null;
  /** The parent's ordered stages, so 前置/并行/下游 render without another call. */
  readonly parentStages: TaskFlowStages | null;
  /** Tasks hanging beside this one on the same parent stage. */
  readonly stageSiblings: readonly { readonly id: string; readonly title: string; readonly status: TaskStatus }[];
  readonly children: readonly TaskWorkbenchChildView[];
  /** Peer tasks this task waits on (`blocked by`, v21). */
  readonly dependencies?: readonly TaskDependencySummary[];
  /** Peer tasks waiting on this task (`blocks`, v21). */
  readonly dependents?: readonly TaskDependencySummary[];
  /** Pure Tick bound to this task (`rhythms.target_ref = 'task:<id>'`), null if unscheduled. */
  readonly schedule?: TaskScheduleSummary | null;
  readonly inputRefs: readonly TaskWorkbenchInputRefView[];
  readonly artifacts: readonly TaskWorkbenchArtifactView[];
}

export interface TaskScheduleSetInput {
  readonly enabled?: boolean;
  readonly runOnce: boolean;
  readonly runAt?: string | null;
  readonly cronExpr?: string | null;
  readonly timezone?: string | null;
}

export interface TaskStartNowResult {
  readonly task: TaskRecord;
  readonly threadId: string;
}

/** One collaborator's live busy state (F4): derived ONLY from real dispatched jobs on cards —
 * never from a stage's unlock state. */
export interface PartnerLiveState {
  readonly partnerId: string;
  readonly displayName: string;
  readonly runningJobs: number;
  readonly taskIds: readonly string[];
}

export interface TaskApi {
  /** First window only, kept for compatibility; use pageTasks for complete lists. */
  listTasks(filter?: TaskListFilter): Promise<readonly TaskRecord[]>;
  pageTasks(filter?: TaskListFilter): Promise<CursorPage<TaskListItem>>;
  upsertTask(input: TaskUpsertInput): Promise<TaskRecord>;
  getTaskDeleteImpact(taskId: string): Promise<TaskDeleteImpact | null>;
  removeTask(taskId: string, options?: TaskRemoveOptions): Promise<boolean>;
  /** Collaboration card + current checklist + first history page; null for ordinary Tasks. */
  taskCollaboration(taskId: string): Promise<TaskCollaborationDetailView | null>;
  /** Older history pages, newest first (the detail loads the first batch with the card). */
  taskCollaborationHistory(taskId: string, query?: TaskCollaborationHistoryQuery): Promise<CursorPage<TaskCollaborationEventRecord>>;
  /** Trusted user actions; the host injects the user identity, the renderer never supplies one. */
  pauseTaskCollaboration(taskId: string, input: TaskCollaborationPauseInput): Promise<{ readonly ok: true; readonly hold: TaskCollaborationRecord["hold"] }>;
  resumeTaskCollaboration(taskId: string, input: TaskCollaborationResumeInput): Promise<{ readonly ok: true }>;
  /** Trusted owner reconciliation for a `hold='reconcile'` card: clears hold + activeJobId + matching lease. */
  resolveTaskCollaborationReconcile(taskId: string, input: TaskCollaborationReconcileInput): Promise<{ readonly ok: true; readonly releasedJobId: string | null }>;
  /** Lists active or `reconcile_required` persistent workspace leases. */
  listResourceLeases(): Promise<readonly ResourceLeaseView[]>;
  /** Explicitly resolves a `reconcile_required` workspace lease after owner verification. */
  resolveResourceLease(leaseToken: string, decision: ResourceLeaseReconcileDecision): Promise<ResourceLeaseView | null>;
  /** Per-criterion verdict by the card's own user reviewer; one reject bounces, all pass settles toward done. */
  applyUserTaskVerdict(taskId: string, input: UserVerdictInput): Promise<{ readonly status: "pass" | "reject" | "missing" }>;
  /** Trusted card writes (arrange → start → change → reassign → settle), same lock + idempotency口径. */
  arrangeTaskCollaboration(taskId: string, input: TaskArrangeCollaborationInput): Promise<TaskCollaborationRecord>;
  startTaskCollaboration(taskId: string, input: TaskStartCollaborationInput): Promise<{ readonly startedEventId: string }>;
  changeTaskCollaboration(taskId: string, input: TaskChangeCollaborationInput): Promise<{ readonly definitionVersion: number }>;
  reassignTaskCollaboration(taskId: string, input: TaskReassignCollaborationInput): Promise<{ readonly ok: true }>;
  settleTaskCollaboration(taskId: string, input: TaskSettleCollaborationInput): Promise<{ readonly taskId: string; readonly status: TaskStatus }>;
  /** Stage list writes on a parent, under the parent's flow-version CAS (F1/F2). */
  updateTaskFlowStages(input: TaskUpdateFlowStagesInput): Promise<TaskFlowWriteResultView>;
  /** First stage attach / cross-stage move of a child, under the same CAS. */
  moveTaskToStage(input: TaskMoveToStageInput): Promise<TaskFlowWriteResultView>;
  /** Input references: store refs + provenance only; content is never attached (§4.2).
   * The write CASes the task's flow version (concurrent editors conflict instead of clobber). */
  updateTaskInputRefs(taskId: string, input: TaskUpdateInputRefsInput): Promise<TaskUpdateInputRefsResult>;
  /** One call for the whole workbench detail: relations, stages, input metadata, artifacts, card. */
  getTaskWorkbenchDetail(taskId: string): Promise<TaskWorkbenchDetailView | null>;
  /** Read-only live busy states for the collaborator sidebar (real jobs, never stage state). */
  listPartnerLiveStates(): Promise<readonly PartnerLiveState[]>;
  /** Persist manual execution order for a list/column/stage slice (v21). */
  reorderTasks(orderedIds: readonly string[]): Promise<void>;
  /** Move one task to the top of the manual execution queue (v21). */
  moveTaskToTop(taskId: string): Promise<void>;
  /** Replace peer dependencies (`blocked by`) with cycle guard + auto-wake evaluation (v21). */
  setTaskDependencies(taskId: string, dependsOnTaskIds: readonly string[]): Promise<{
    readonly dependencies: readonly TaskDependencySummary[];
    readonly woke: boolean;
  }>;
  /** Immediately start a pending/waiting task by waking the main Agent (or starting collaboration) on a bound thread (v21). */
  startTaskNow(taskId: string): Promise<TaskStartNowResult>;
  /** Bind or update the pure Tick trigger (`rhythms.target_ref = 'task:<id>'`) for one task (v21). */
  setTaskSchedule(taskId: string, input: TaskScheduleSetInput): Promise<TaskScheduleSummary>;
  /** Remove the pure Tick trigger bound to one task (the task itself stays untouched, v21). */
  clearTaskSchedule(taskId: string): Promise<boolean>;
}
