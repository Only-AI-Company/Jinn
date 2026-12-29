import { createHash, randomUUID } from "node:crypto";
import { newId } from "@shared/ids";
import type { Client, Row, Transaction } from "@libsql/client";
import type {
  CollaborationCriteria,
  CollaborationEventKind,
  CollaborationEventPayload,
  CollaborationEventPayloadInput,
  CollaborationHold,
  CollaborationPhase,
  CollaborationRoles,
  CollaborationSubject,
  PartnerJobRecord,
  PartnerJobStatus,
  PartnerRuntimeKind,
  RhythmLastStatus,
  TaskCollaborationEventRecord,
  TaskCollaborationRecord,
  TaskCompletionActor,
  TaskDependencySummary,
  TaskFlowOperation,
  TaskFlowStage,
  TaskFlowStages,
  TaskInputRefEntry,
  TaskRecord,
  TaskScheduleSummary,
  TaskStageUnlockStatus,
  TaskStartMode,
  TaskStatus,
  TaskTriggerState,
  TaskUpsertInput,
} from "@shared/domain";
import { decodeCursor, encodeCursor, pageLimit, type CursorPage } from "@shared/pagination";
import type { TaskBoardBucket, TaskDependencyCountSummary, TaskSortBy } from "@shared/taskIpc";
import { asNullableString, asNumber, asString, rowToPartnerJob } from "./rowMappers";
import { withSqliteWriteRetry } from "./database";
import { canonicalizeToolPath } from "../safety/pathPolicy";

const VALID_STATUSES: ReadonlySet<string> = new Set<TaskStatus>([
  "pending",
  "running",
  "waiting",
  "blocked",
  "done",
  "cancelled",
]);
const COMPLETION_ACTORS: ReadonlySet<string> = new Set<TaskCompletionActor>(["user", "agent", "run"]);

const STAGE_UNLOCK_STATUSES: ReadonlySet<string> = new Set<TaskStageUnlockStatus>(["locked", "pending_wake", "unlocked"]);

/**
 * Reads a stage snapshot written by the parent-coordination writes (V2.1 §3.1). Anything off the
 * frozen shape — wrong schemaVersion, a stage failing its field checks, duplicated stable ids —
 * reads as "no flow" instead of half a flow: a damaged row must never drive stage orchestration.
 * A syntax gate only; resolving whether a stage may run is the coordinator's job (W01c).
 */
function readTaskFlowStages(raw: unknown): TaskFlowStages | null {
  if (typeof raw !== "string") return null;
  try {
    const v: unknown = JSON.parse(raw);
    if (!v || typeof v !== "object" || Array.isArray(v)) return null;
    const r = v as Record<string, unknown>;
    if (r.schemaVersion !== 1 || !Array.isArray(r.items)) return null;
    const items: TaskFlowStage[] = [];
    const seenIds = new Set<string>();
    for (const item of r.items) {
      if (!item || typeof item !== "object" || Array.isArray(item)) return null;
      const s = item as Record<string, unknown>;
      if (typeof s.id !== "string" || !s.id ||
        typeof s.label !== "string" ||
        typeof s.round !== "number" || !Number.isSafeInteger(s.round) || s.round < 1 ||
        typeof s.unlockStatus !== "string" || !STAGE_UNLOCK_STATUSES.has(s.unlockStatus) ||
        (s.unlockKey !== null && typeof s.unlockKey !== "string") ||
        (s.unlockedAt !== null && typeof s.unlockedAt !== "string")) return null;
      if (seenIds.has(s.id)) return null;
      seenIds.add(s.id);
      items.push({
        id: s.id,
        label: s.label,
        round: s.round,
        unlockStatus: s.unlockStatus as TaskStageUnlockStatus,
        unlockKey: s.unlockKey as string | null,
        unlockedAt: s.unlockedAt as string | null,
      });
    }
    return { schemaVersion: 1, items };
  } catch {
    return null;
  }
}

/**
 * Reads the structured input references (V2.1 §4.2). Structural only: the kind closure and target
 * syntax are enforced at the write gate (`parseResourceRef`, W02), and every real read/preview
 * re-authorizes per kind through the resolver — a well-shaped-but-unauthorized ref stored by an
 * older write stays visible here and fails explicitly at use.
 */
function readTaskInputRefs(raw: unknown): readonly TaskInputRefEntry[] | null {
  if (typeof raw !== "string") return null;
  try {
    const v: unknown = JSON.parse(raw);
    if (!Array.isArray(v)) return null;
    const items: TaskInputRefEntry[] = [];
    for (const item of v) {
      if (!item || typeof item !== "object" || Array.isArray(item)) return null;
      const e = item as Record<string, unknown>;
      if (typeof e.ref !== "string" || !e.ref ||
        (e.addedBy !== "user" && e.addedBy !== "agent") ||
        (e.originThreadId !== null && typeof e.originThreadId !== "string") ||
        typeof e.addedAt !== "string") return null;
      items.push({
        ref: e.ref,
        ...(typeof e.label === "string" && e.label ? { label: e.label } : {}),
        addedBy: e.addedBy,
        originThreadId: e.originThreadId as string | null,
        addedAt: e.addedAt,
      });
    }
    return items;
  } catch {
    return null;
  }
}

// -------------------------------------------------------------------------
// Dynamic stage flow (V2.1 §3): stable stage ids under a parent-coordination
// flow version. Every semantic write opens ONE write transaction that CASes
// the parent's `flow_version`, applies exactly one increment, re-evaluates
// stage eligibility and invalidates affected ancestor conclusions in-tx.
// -------------------------------------------------------------------------

/** The persistent idempotent unlock key (V2.1 §3.3.1.4); version + round make its domain. */
function stageUnlockKey(parentId: string, stageId: string, flowVersion: number, round: number): string {
  return `stage_unlock:${parentId}:${stageId}:v${flowVersion}:r${round}`;
}

/** How a stage's eligibility may be promoted inside one evaluation. */
type StagePromotePolicy =
  | { readonly mode: "all" }
  | { readonly mode: "only"; readonly stageId: string; readonly parentStarted: boolean }
  | { readonly mode: "none" };

/** Per-stage member facts the evaluation needs (one grouped read per parent). */
interface StageMemberState {
  /** Every member is `done`; an empty stage is vacuously done. */
  readonly done: boolean;
  /** How many children hang from this stage (0 = empty). */
  readonly members: number;
}

interface StageEvalInput {
  readonly items: readonly TaskFlowStage[];
  readonly stageState: ReadonlyMap<string, StageMemberState>;
  /** The version NEW unlock keys embed: for semantic writes the caller passes the post-increment value. */
  readonly keyVersion: number;
  readonly promote: StagePromotePolicy;
  /** Promotion only fires on a started parent (running/waiting/blocked) — a dormant plan never wakes. */
  readonly parentStarted: boolean;
  readonly parentId: string;
  readonly now: string;
}

interface StageEvalResult {
  readonly items: readonly TaskFlowStage[];
  /** EVERY stage this pass woke, in execution order (a pass may wake several, e.g. empty chains). */
  readonly woke: readonly { readonly stageId: string; readonly unlockKey: string }[];
  readonly changed: boolean;
}

/**
 * One ordered pass over the flow:
 * - a stage whose members are all done loses its wake/open right (the work is over — back to
 *   `locked`, `round += 1`);
 * - a stage whose predecessors are no longer all done re-locks (`round += 1`, key dropped — the
 *   key's round domain makes old wakes stale);
 * - a newly eligible locked stage WITH unfinished work enters `pending_wake` when the parent has
 *   started. An empty eligible stage wakes too: "ready with nothing in it" is exactly when
 *   someone must fill or plan it.
 * The transitions themselves never touch `flow_version` (V2.1 F1) — the caller decides whether
 * this evaluation rides a semantic write.
 */
function evaluateStageFlow(input: StageEvalInput): StageEvalResult {
  const items: TaskFlowStage[] = [];
  let predecessorsDone = true;
  const woke: { stageId: string; unlockKey: string }[] = [];
  let changed = false;
  for (const stage of input.items) {
    const state = input.stageState.get(stage.id) ?? { done: true, members: 0 };
    const finishedByWork = state.members > 0 && state.done;
    let next = stage;
    if ((finishedByWork || !predecessorsDone) && stage.unlockStatus !== "locked") {
      next = { ...stage, unlockStatus: "locked", round: stage.round + 1, unlockKey: null, unlockedAt: null };
    }
    const promote =
      input.promote.mode === "all" ?
        input.parentStarted :
        input.promote.mode === "only" && input.promote.parentStarted && input.promote.stageId === stage.id;
    const hasOpenWork = state.members > 0 && !state.done;
    if (promote && predecessorsDone && (hasOpenWork || state.members === 0) && next.unlockStatus === "locked") {
      const key = stageUnlockKey(input.parentId, stage.id, input.keyVersion, next.round);
      next = { ...next, unlockStatus: "pending_wake", unlockKey: key, unlockedAt: null };
      woke.push({ stageId: stage.id, unlockKey: key });
    }
    if (next !== stage) changed = true;
    items.push(next);
    predecessorsDone = predecessorsDone && state.done;
  }
  return { items, woke, changed };
}

interface StageFlowWriteResultShape {
  readonly woke: readonly { readonly stageId: string; readonly unlockKey: string }[];
}

const NO_STAGE_WAKE: StageFlowWriteResultShape = { woke: [] };

const VALID_START_MODES: ReadonlySet<string> = new Set<TaskStartMode>([
  "manual",
  "immediate",
  "on_dependencies",
]);
const VALID_TRIGGER_STATES: ReadonlySet<string> = new Set<TaskTriggerState>([
  "idle",
  "waiting_deps",
  "pending_wake",
  "triggered",
]);

const UPSERT_TASK_SQL = `INSERT INTO tasks (
        id, goal_id, parent_task_id, title, description, boundaries, acceptance_criteria, progress_summary,
        status, priority, sort_order, start_mode, trigger_state, trigger_key, last_triggered_at,
        blocked_reason, next_action, thread_id, partner_job_id,
        due_at, created_at, updated_at, completed_at, completed_by, completion_note, execution_cwd
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        goal_id = excluded.goal_id,
        parent_task_id = excluded.parent_task_id,
        title = excluded.title,
        description = excluded.description,
        boundaries = excluded.boundaries,
        acceptance_criteria = excluded.acceptance_criteria,
        progress_summary = excluded.progress_summary,
        status = excluded.status,
        priority = excluded.priority,
        sort_order = excluded.sort_order,
        start_mode = excluded.start_mode,
        trigger_state = excluded.trigger_state,
        trigger_key = excluded.trigger_key,
        last_triggered_at = excluded.last_triggered_at,
        blocked_reason = excluded.blocked_reason,
        next_action = excluded.next_action,
        thread_id = excluded.thread_id,
        partner_job_id = excluded.partner_job_id,
        due_at = excluded.due_at,
        updated_at = excluded.updated_at,
        completed_at = excluded.completed_at,
        completed_by = excluded.completed_by,
        completion_note = excluded.completion_note,
        execution_cwd = excluded.execution_cwd`;

function upsertTaskArgs(record: TaskRecord): Array<string | number | null> {
  return [
    record.id,
    record.goalId,
    record.parentTaskId,
    record.title,
    record.description,
    record.boundaries,
    record.acceptanceCriteria,
    record.progressSummary,
    record.status,
    record.priority,
    typeof record.sortOrder === "number" && Number.isFinite(record.sortOrder) ? record.sortOrder : 0,
    record.startMode && VALID_START_MODES.has(record.startMode) ? record.startMode : "manual",
    record.triggerState && VALID_TRIGGER_STATES.has(record.triggerState) ? record.triggerState : "idle",
    record.triggerKey ?? null,
    record.lastTriggeredAt ?? null,
    record.blockedReason,
    record.nextAction,
    record.threadId,
    record.partnerJobId,
    record.dueAt,
    record.createdAt,
    record.updatedAt,
    record.completedAt,
    record.completedBy,
    record.completionNote ?? null,
    record.executionCwd ?? null,
  ];
}

/**
 * The fields only the collaboration flow may write on a card-holding task. Shared by the fast
 * pre-check and the in-transaction re-check inside the parent-coordination upsert, so both gates
 * stay one definition (E5).
 */
function collaborationOwnedWriteFields(
  input: TaskUpsertInput,
  existing: TaskRecord,
  nextStatus: TaskStatus,
): string[] {
  const owned: string[] = [];
  if (nextStatus !== existing.status && (nextStatus === "done" || nextStatus === "waiting" || nextStatus === "cancelled")) {
    owned.push(`status=${nextStatus}`);
  }
  if (input.partnerJobId !== undefined && input.partnerJobId !== existing.partnerJobId) owned.push("partnerJobId");
  if (input.acceptanceCriteria !== undefined && input.acceptanceCriteria !== existing.acceptanceCriteria) owned.push("acceptanceCriteria");
  return owned;
}

function rowToTask(row: Row): TaskRecord {
  const rawStatus = asString(row.status, "pending");
  const status: TaskStatus = VALID_STATUSES.has(rawStatus) ? (rawStatus as TaskStatus) : "pending";
  const rawActor = asNullableString(row.completed_by);
  const completedBy = rawActor && COMPLETION_ACTORS.has(rawActor) ? (rawActor as TaskCompletionActor) : null;
  const rawStartMode = asString(row.start_mode, "manual");
  const startMode: TaskStartMode = VALID_START_MODES.has(rawStartMode) ? (rawStartMode as TaskStartMode) : "manual";
  const rawTriggerState = asString(row.trigger_state, "idle");
  const triggerState: TaskTriggerState = VALID_TRIGGER_STATES.has(rawTriggerState) ? (rawTriggerState as TaskTriggerState) : "idle";
  return {
    id: asString(row.id),
    goalId: asNullableString(row.goal_id),
    parentTaskId: asNullableString(row.parent_task_id),
    // v20 columns: rows migrated from v19 carry the defaults — no stage, no refs, version 1.
    stepId: asNullableString(row.step_id),
    flowVersion: Math.max(1, Math.floor(asNumber(row.flow_version, 1))),
    stages: readTaskFlowStages(row.stages_json),
    inputRefs: readTaskInputRefs(row.input_refs_json),
    title: asString(row.title),
    description: asString(row.description),
    boundaries: asString(row.boundaries),
    acceptanceCriteria: asString(row.acceptance_criteria),
    progressSummary: asString(row.progress_summary),
    status,
    priority: Math.max(1, Math.min(3, Math.floor(asNumber(row.priority, 2)))),
    sortOrder: asNumber(row.sort_order, 0),
    startMode,
    triggerState,
    triggerKey: asNullableString(row.trigger_key),
    lastTriggeredAt: asNullableString(row.last_triggered_at),
    blockedReason: asNullableString(row.blocked_reason),
    nextAction: asNullableString(row.next_action),
    threadId: asNullableString(row.thread_id),
    partnerJobId: asNullableString(row.partner_job_id),
    dueAt: asNullableString(row.due_at),
    createdAt: asString(row.created_at),
    updatedAt: asString(row.updated_at),
    completedAt: asNullableString(row.completed_at),
    completedBy,
    completionNote: asNullableString(row.completion_note),
    // v26: 宿主直派任务的目录归属；v25 及更早的行读为 NULL。
    executionCwd: asNullableString(row.execution_cwd),
  };
}

export interface TaskListFilter {
  readonly goalId?: string;
  readonly threadId?: string;
  readonly status?: TaskStatus;
  readonly openOnly?: boolean;
  readonly parentTaskId?: string;
  /** Only rows whose parent stage is this stable stage id (同阶段并行 relation). */
  readonly stepId?: string;
  /** Only root tasks (no parent). */
  readonly rootOnly?: boolean;
  /** Server-projected board bucket (V2.1 §5.1); the same derivation as `boardBucketOf`. */
  readonly boardBucket?: TaskBoardBucket;
  readonly priority?: number;
  /** Executor (card roles, else the linked partner job) is this partner. */
  readonly partnerId?: string;
  readonly search?: string;
  /** Only cards whose reviewer is the user and whose verdict is due right now. */
  readonly needsMe?: boolean;
  /** Only tasks completed (or updated if completed_at is null) within the last N days. */
  readonly completedWithinDays?: number;
  readonly sortBy?: TaskSortBy;
  readonly limit?: number;
  readonly cursor?: string | null;
}

export interface TaskCompletionInput {
  readonly actor: TaskCompletionActor;
  readonly note?: string | null;
}

type TaskCursor =
  | {
      readonly sortBy?: "default" | "manual";
      readonly closed: number;
      readonly sortOrder: number;
      readonly priority: number;
      readonly updatedAt: string;
      readonly id: string;
    }
  | {
      readonly sortBy: "priority";
      readonly closed: number;
      readonly priority: number;
      readonly sortOrder: number;
      readonly updatedAt: string;
      readonly id: string;
    }
  | {
      readonly sortBy: "updated";
      readonly updatedAt: string;
      readonly id: string;
    }
  | {
      readonly sortBy: "created";
      readonly createdAt: string;
      readonly id: string;
    }
  | {
      readonly sortBy: "due";
      readonly noDue: number;
      readonly dueAt: string;
      readonly priority: number;
      readonly id: string;
    };

const CLOSED_EXPR = "CASE WHEN status IN ('done', 'cancelled') THEN 1 ELSE 0 END";
const NO_DUE_EXPR = "CASE WHEN due_at IS NULL THEN 1 ELSE 0 END";
// Manual order wins once dragged; un-dragged rows (sort_order = 0) still naturally order P1 -> P2 -> P3.
const ORDER_BY = `${CLOSED_EXPR} ASC, sort_order ASC, priority ASC, updated_at DESC, id ASC`;

function resolveSortBy(sortBy?: TaskSortBy): "default" | "priority" | "updated" | "created" | "due" {
  if (sortBy === "priority" || sortBy === "updated" || sortBy === "created" || sortBy === "due") return sortBy;
  return "default";
}

function orderByFor(sortBy: "default" | "priority" | "updated" | "created" | "due"): string {
  switch (sortBy) {
    case "priority":
      return `${CLOSED_EXPR} ASC, priority ASC, sort_order ASC, updated_at DESC, id ASC`;
    case "updated":
      return "updated_at DESC, id ASC";
    case "created":
      return "created_at DESC, id ASC";
    case "due":
      return `${NO_DUE_EXPR} ASC, COALESCE(due_at, '') ASC, priority ASC, id ASC`;
    default:
      return ORDER_BY;
  }
}

function escapeLike(query: string): string {
  return query.replace(/[\\%_]/gu, (char) => `\\${char}`);
}

/**
 * Persistence layer for durable Agent work items.
 * Parent links support optional decomposition without introducing a DAG or workflow engine.
 * Listing is keyset-paginated with a total count; callers cannot mistake a window for everything.
 */
export interface NodeExecutionSnapshot {
  readonly task: TaskRecord;
  readonly parent: TaskRecord | null;
  readonly card: TaskCollaborationRecord | null;
  readonly stageUnlocked: boolean;
  readonly allDependenciesDone: boolean;
  readonly latestExecuteJob: {
    readonly jobId: string;
    readonly status: PartnerJobStatus;
    readonly receiptEventId: string | null;
    readonly dispatchEventId: string;
    readonly cwd: string;
    readonly externalSessionId: string | null;
  } | null;
  readonly latestReviewJob: {
    readonly jobId: string;
    readonly status: PartnerJobStatus;
    readonly receiptEventId: string | null;
    readonly dispatchEventId: string;
  } | null;
  readonly reviewAttemptsForCurrentDelivery: number;
  readonly executeAttempts: number;
  readonly latestReviewConsumed: boolean;
  readonly hasUnprocessedExecuteReceipt: boolean;
  readonly reopenFeedback: { readonly feedback: string; readonly evidenceRefs: readonly string[] } | null;
  readonly resumableSessionRef: string | null;
  readonly parentReopenCount: number;
}

export interface WorkflowReopenInput {
  readonly parentTaskId: string;
  readonly expectedFlowVersion: number;
  readonly targetTaskIds: readonly string[];
  readonly affectedTaskIds: readonly string[];
  readonly operationId: string;
  readonly requestDigest: string;
  readonly actor: CollaborationSubject;
}

export interface ReopenUpstreamInput extends WorkflowReopenInput {
  readonly feedback: string;
  readonly evidenceRefs: readonly string[];
}

export class TaskRepository {
  constructor(private readonly client: Client) {}

  async get(id: string): Promise<TaskRecord | null> {
    const res = await this.client.execute({ sql: "SELECT * FROM tasks WHERE id = ?", args: [id] });
    return res.rows[0] ? rowToTask(res.rows[0]) : null;
  }

  /** One SQLite read snapshot for every decision; no independently cached workflow state. */
  async getNodeExecutionSnapshot(taskId: string): Promise<NodeExecutionSnapshot | null> {
    const tx = await this.client.transaction("read");
    try {
      const taskRow = (await tx.execute({ sql: "SELECT * FROM tasks WHERE id = ?", args: [taskId] })).rows[0];
      if (!taskRow) return null;
      const task = rowToTask(taskRow);
      const parentRow = task.parentTaskId
        ? (await tx.execute({ sql: "SELECT * FROM tasks WHERE id = ?", args: [task.parentTaskId] })).rows[0]
        : undefined;
      const parent = parentRow ? rowToTask(parentRow) : null;
      const cardRow = (await tx.execute({ sql: "SELECT * FROM task_collaboration WHERE task_id = ?", args: [taskId] })).rows[0];
      const card = cardRow ? rowToCollaboration(cardRow) : null;
      const stageUnlocked = task.stepId === null ||
        parent?.stages?.items.find(stage => stage.id === task.stepId)?.unlockStatus === "unlocked";
      const deps = await tx.execute({
        sql: `SELECT 1 FROM task_dependencies d LEFT JOIN tasks t ON t.id = d.depends_on_task_id
              WHERE d.task_id = ? AND (t.id IS NULL OR t.status <> 'done') LIMIT 1`,
        args: [taskId],
      });
      const dispatches = card ? (await tx.execute({
        sql: `SELECT e.id AS dispatch_id, e.seq, j.id AS job_id, j.partner_id, j.status, j.cwd,
                     j.external_session_id,
                     (SELECT r.id FROM task_collaboration_events r WHERE r.task_id = e.task_id
                       AND r.kind = 'receipt' AND r.partner_job_id = e.partner_job_id LIMIT 1) AS receipt_id
                     , (SELECT r.seq FROM task_collaboration_events r WHERE r.task_id = e.task_id
                       AND r.kind = 'receipt' AND r.partner_job_id = e.partner_job_id LIMIT 1) AS receipt_seq
              FROM task_collaboration_events e JOIN partner_jobs j ON j.id = e.partner_job_id
              WHERE e.task_id = ? AND e.definition_version = ? AND e.kind = 'dispatch'
              ORDER BY e.seq DESC`,
        args: [taskId, card.definitionVersion],
      })).rows : [];
      const deliveryRow = card?.deliveryEventId ? (await tx.execute({
        sql: "SELECT seq FROM task_collaboration_events WHERE id = ? AND task_id = ? AND kind = 'delivery' AND definition_version = ?",
        args: [card.deliveryEventId, taskId, card.definitionVersion],
      })).rows[0] : undefined;
      const deliverySeq = deliveryRow ? asNumber(deliveryRow.seq) : null;
      const verdictRow = card?.verdictEventId ? (await tx.execute({
        sql: "SELECT seq FROM task_collaboration_events WHERE id = ? AND task_id = ?",
        args: [card.verdictEventId, taskId],
      })).rows[0] : undefined;
      const cwdRow = task.executionCwd ? null : (await tx.execute({
        sql: `SELECT COALESCE(g.workspace_path, th.workspace_path) AS cwd FROM tasks t
              LEFT JOIN goals g ON g.id = t.goal_id
              LEFT JOIN threads th ON th.id = COALESCE(t.thread_id, g.thread_id)
              WHERE t.id = ?`, args: [taskId],
      })).rows[0];
      const currentCwd = task.executionCwd ?? asNullableString(cwdRow?.cwd);
      // A reassignment separates attempts even when the same id returns with new grants.
      const changed = card ? (await tx.execute({
        sql: `SELECT MAX(CASE WHEN json_extract(payload_json, '$.fields.executorChanged') THEN seq END) AS executor_seq,
                     MAX(CASE WHEN json_extract(payload_json, '$.fields.reviewerChanged') THEN seq END) AS reviewer_seq
              FROM task_collaboration_events WHERE task_id = ? AND definition_version = ? AND kind = 'change'
                AND json_valid(payload_json)`,
        args: [taskId, card.definitionVersion],
      })).rows[0] : undefined;
      const executions = dispatches.filter(row => card?.roles.executor.kind === "partner" &&
        asNumber(row.seq) > Number(changed?.executor_seq ?? 0) &&
        asString(row.partner_id) === card.roles.executor.id && (deliverySeq === null || asNumber(row.seq) < deliverySeq));
      const execute = executions.find(row => !verdictRow || card?.phase !== "execute" || asNumber(row.seq) > asNumber(verdictRow.seq));
      const processedSeq = card ? (await tx.execute({
        sql: `SELECT MAX(seq) AS seq FROM task_collaboration_events
              WHERE task_id = ? AND definition_version = ? AND kind IN ('delivery', 'verdict')`,
        args: [taskId, card.definitionVersion],
      })).rows[0]?.seq : null;
      const hasUnprocessedExecuteReceipt = !!execute && asString(execute.status) === "completed" &&
        execute.receipt_seq !== null && execute.receipt_seq !== undefined &&
        asNumber(execute.receipt_seq) > (processedSeq == null ? 0 : asNumber(processedSeq));
      const resumable = executions.find(row => currentCwd !== null &&
        canonicalizeToolPath(asString(row.cwd)) === canonicalizeToolPath(currentCwd));
      // The attempt budget belongs to the delivery, even if the reviewer changes.
      const reviewRows = deliverySeq === null ? [] : dispatches.filter(row => asNumber(row.seq) > deliverySeq);
      const review = reviewRows.find(row => asNumber(row.seq) > Number(changed?.reviewer_seq ?? 0) &&
        card?.roles.reviewer?.kind === "partner" && asString(row.partner_id) === card.roles.reviewer.id);
      const consumedReview = review ? (await tx.execute({
        sql: "SELECT 1 FROM task_collaboration_events WHERE task_id = ? AND operation_id IN (?, ?)",
        args: [taskId, `wf:invalid:${asString(review.job_id)}`, `verdict:${asString(review.job_id)}`],
      })).rows.length > 0 : false;
      const reopenRow = card ? (await tx.execute({
        sql: `SELECT payload_json FROM task_collaboration_events
              WHERE task_id = ? AND definition_version = ? AND kind = 'reopen' ORDER BY seq DESC LIMIT 1`,
        args: [taskId, card.definitionVersion],
      })).rows[0] : undefined;
      const reopenFields = reopenRow ? parseCollaborationPayloadJson(asString(reopenRow.payload_json), taskId, "reopen").fields : null;
      const reopenFeedback = reopenFields && typeof reopenFields === "object" && "feedback" in reopenFields &&
        typeof reopenFields.feedback === "string" ? {
          feedback: reopenFields.feedback,
          evidenceRefs: "evidenceRefs" in reopenFields && Array.isArray(reopenFields.evidenceRefs)
            ? reopenFields.evidenceRefs.filter((ref): ref is string => typeof ref === "string") : [],
        } : null;
      const latestExecuteJob = execute ? {
        jobId: asString(execute.job_id), status: asString(execute.status) as PartnerJobStatus,
        receiptEventId: asNullableString(execute.receipt_id), dispatchEventId: asString(execute.dispatch_id),
        cwd: asString(execute.cwd), externalSessionId: asNullableString(execute.external_session_id),
      } : null;
      const latestReviewJob = review ? {
        jobId: asString(review.job_id), status: asString(review.status) as PartnerJobStatus,
        receiptEventId: asNullableString(review.receipt_id), dispatchEventId: asString(review.dispatch_id),
      } : null;
      const reopenRows = task.parentTaskId ? (await tx.execute({
        sql: `SELECT e.operation_id, e.payload_json FROM task_collaboration_events e
              JOIN tasks t ON t.id = e.task_id WHERE t.parent_task_id = ? AND e.kind = 'reopen'`,
        args: [task.parentTaskId],
      })).rows : [];
      const reopenOperations = new Set(reopenRows.flatMap(row => {
        const payload = parseCollaborationPayloadJson(asString(row.payload_json), taskId, "reopen");
        const fields = payload.fields;
        return fields && typeof fields === "object" && "parentTaskId" in fields && fields.parentTaskId === task.parentTaskId &&
          "reopenOperationId" in fields && typeof fields.reopenOperationId === "string" ? [fields.reopenOperationId] : [];
      }));
      await tx.commit();
      return {
        task, parent, card, stageUnlocked, allDependenciesDone: deps.rows.length === 0,
        latestExecuteJob, latestReviewJob, reviewAttemptsForCurrentDelivery: reviewRows.length,
        executeAttempts: executions.length, latestReviewConsumed: consumedReview,
        hasUnprocessedExecuteReceipt,
        reopenFeedback,
        resumableSessionRef: resumable ? asNullableString(resumable.external_session_id) : null,
        parentReopenCount: reopenOperations.size,
      };
    } catch (error) {
      await tx.rollback().catch(() => undefined);
      throw error;
    } finally {
      tx.close();
    }
  }

  async listWorkflowReconcileCandidates(): Promise<readonly TaskRecord[]> {
    const rows = await this.client.execute(`
      SELECT t.* FROM tasks t LEFT JOIN task_collaboration c ON c.task_id = t.id
      WHERE t.trigger_state = 'pending_wake'
         OR (c.hold = 'none' AND t.status IN ('pending', 'waiting', 'running', 'blocked'))
      ORDER BY t.parent_task_id, t.sort_order, t.id
    `);
    return rows.rows.map(rowToTask);
  }

  /** Explicit start is durable even if the process exits before the next workflow scan. */
  async requestWorkflowStart(taskId: string): Promise<TaskRecord> {
    const snap = await this.getNodeExecutionSnapshot(taskId);
    if (!snap?.card) {
      throw new Error("未找到该协作任务；请刷新列表后再试，任务未改动。");
    }
    if (snap.card.activeJobId) {
      throw new Error("协作任务已有伙伴正在执行；请等待当前作业结束或点进详情查看进度，未重复启动。");
    }
    if (snap.card.hold !== "none") {
      throw new Error("协作任务当前处于暂停或待处理状态；请先点进详情恢复或核对后再启动，任务保持原状态。");
    }
    if (snap.card.phase === "review") {
      throw new Error("协作任务已进入验收阶段；请点进详情完成验收，无需重新启动。");
    }
    if (snap.card.phase === "settle") {
      throw new Error("协作任务已进入结算阶段；请点进详情确认结算，无需重新启动。");
    }
    if (snap.card.deliveryEventId !== null) {
      throw new Error("协作任务已登记交付；请点进详情验收或结算，无需重新启动。");
    }
    if (!snap.stageUnlocked) {
      throw new Error("所属阶段尚未解锁；请先完成前置阶段后再启动，任务保持原状态。");
    }
    if (!snap.allDependenciesDone) {
      throw new Error("前置任务尚未完成；请等前置完成后再启动，任务保持原状态。");
    }
    if (snap.task.status !== "pending") {
      throw new Error("协作任务已在处理中；请点进详情查看进度，未重复启动。");
    }
    const result = await this.client.execute({
      sql: `UPDATE tasks SET trigger_state = 'pending_wake', trigger_key = ?, updated_at = ?
            WHERE id = ? AND status = 'pending' AND flow_version = ?`,
      args: [`workflow-start:${taskId}:v${snap.card.definitionVersion}`, new Date().toISOString(), taskId, snap.task.flowVersion],
    });
    if (!result.rowsAffected) throw new Error("任务状态已变化；请重新读取后启动。");
    const saved = await this.get(taskId);
    if (!saved) throw new Error("任务不存在。");
    return saved;
  }

  /** Later stages plus the transitive reverse dependency graph, including cross-parent edges. */
  async computeAffectedDownstreamTaskIds(parentTaskId: string, targetTaskIds: readonly string[]): Promise<readonly string[]> {
    const tx = await this.client.transaction("read");
    try {
      const ids = await this.affectedDownstreamInTx(tx, parentTaskId, targetTaskIds);
      await tx.commit();
      return ids;
    } catch (error) {
      await tx.rollback().catch(() => undefined);
      throw error;
    } finally {
      tx.close();
    }
  }

  private async affectedDownstreamInTx(
    tx: Transaction, parentTaskId: string, targetTaskIds: readonly string[],
  ): Promise<readonly string[]> {
    const targets = new Set(targetTaskIds);
    if (!targets.size) throw new Error("请指定要重开的上游任务；本次未写入。");
    const parentRow = (await tx.execute({ sql: "SELECT stages_json FROM tasks WHERE id = ?", args: [parentTaskId] })).rows[0];
    if (!parentRow) throw new Error(`父任务 ${parentTaskId} 不存在；本次未写入。`);
    const stages = readTaskFlowStages(parentRow.stages_json)?.items ?? [];
    const children = (await tx.execute({
      sql: "SELECT id, step_id FROM tasks WHERE parent_task_id = ?", args: [parentTaskId],
    })).rows;
    const targetRows = children.filter(row => targets.has(asString(row.id)));
    if (targetRows.length !== targets.size) throw new Error("重开目标必须属于指定父任务；本次未写入。");
    const laterStages = new Set(targetRows.flatMap(row => this.stageIdsAfter(stages, asNullableString(row.step_id))));
    const affected = new Set<string>();
    let frontier = children.filter(row => laterStages.has(asString(row.step_id))).map(row => asString(row.id))
      .concat([...targets]);
    for (const id of frontier) if (!targets.has(id)) affected.add(id);
    const visited = new Set(frontier);
    while (frontier.length) {
      const next: string[] = [];
      for (const id of frontier) {
        const dependents = await tx.execute({
          sql: "SELECT task_id FROM task_dependencies WHERE depends_on_task_id = ?", args: [id],
        });
        for (const row of dependents.rows) {
          const dependent = asString(row.task_id);
          if (visited.has(dependent)) continue;
          visited.add(dependent);
          affected.add(dependent);
          next.push(dependent);
        }
      }
      frontier = next;
    }
    return [...affected].sort();
  }

  private async claimReopenFlowInTx(tx: Transaction, input: WorkflowReopenInput, now: string): Promise<number> {
    const actual = await this.affectedDownstreamInTx(tx, input.parentTaskId, input.targetTaskIds);
    const provided = [...new Set(input.affectedTaskIds)].sort();
    if (actual.length !== provided.length || actual.some((id, index) => id !== provided[index])) {
      throw new Error("下游任务范围已变化；请重新读取后再重开，本次未写入。");
    }
    const claimed = await tx.execute({
      sql: "UPDATE tasks SET flow_version = flow_version + 1, updated_at = ? WHERE id = ? AND flow_version = ?",
      args: [now, input.parentTaskId, input.expectedFlowVersion],
    });
    if ((claimed.rowsAffected ?? 0) !== 1) throw new Error("父任务流程版本已变化；请重新读取，本次未写入。");
    return input.expectedFlowVersion + 1;
  }

  private async recordReopenEventInTx(
    tx: Transaction, taskId: string, kind: "pause" | "reopen" | "change",
    input: WorkflowReopenInput, fields: Record<string, unknown>, now: string,
  ): Promise<void> {
    const row = (await tx.execute({
      sql: "SELECT revision, definition_version FROM task_collaboration WHERE task_id = ?", args: [taskId],
    })).rows[0];
    if (!row) return;
    const operationId = `${input.operationId}:${kind}:${taskId}`;
    const event: TaskCollaborationEventRecord = {
      id: newId("tce"), taskId, seq: asNumber(row.revision), definitionVersion: asNumber(row.definition_version),
      kind, actor: input.actor, createdAt: now, operationId, requestDigest: input.requestDigest,
      partnerJobId: null, relatedEventId: null,
      payload: { schemaVersion: 1, fields: { ...fields, parentTaskId: input.parentTaskId, reopenOperationId: input.operationId } },
    };
    await tx.execute({ sql: insertCollaborationEventSql, args: collaborationEventArgs(event) });
  }

  private async replayReopenInTx(
    tx: Transaction, input: WorkflowReopenInput, kind: "change" | "reopen",
  ): Promise<{ readonly flowVersion: number } | null> {
    const marker = [...new Set(input.targetTaskIds)].sort()[0];
    if (!marker) throw new Error("请指定要重开的上游任务；本次未写入。");
    const row = (await tx.execute({
      sql: "SELECT request_digest, payload_json FROM task_collaboration_events WHERE task_id = ? AND operation_id = ?",
      args: [marker, `${input.operationId}:${kind}:${marker}`],
    })).rows[0];
    if (!row) return null;
    if (asString(row.request_digest) !== input.requestDigest) throw new Error("重开操作内容与先前记录不同；本次未写入。");
    const fields = parseCollaborationPayloadJson(asString(row.payload_json), marker, "reopen").fields;
    if (!fields || typeof fields !== "object" || !("flowVersion" in fields) || !Number.isSafeInteger(fields.flowVersion)) {
      throw new Error("重开操作记录缺少流程版本；请核对后重试。");
    }
    return { flowVersion: Number(fields.flowVersion) };
  }

  /** Freeze every affected card before any cancellation is attempted outside the transaction. */
  async pauseTasksForReopenAtomic(input: WorkflowReopenInput): Promise<{ readonly flowVersion: number }> {
    assertCollaborationWriteKey(input.parentTaskId, input.operationId, input.requestDigest);
    readCollaborationSubject(input.actor, "操作者", input.parentTaskId);
    const now = new Date().toISOString();
    return withSqliteWriteRetry(async () => {
      const tx = await this.client.transaction("write");
      try {
        const replay = await this.replayReopenInTx(tx, input, "change");
        if (replay) return replay;
        const flowVersion = await this.claimReopenFlowInTx(tx, input, now);
        const marker = [...new Set(input.targetTaskIds)].sort()[0]!;
        const marked = await tx.execute({
          sql: "UPDATE task_collaboration SET revision = revision + 1, updated_at = ? WHERE task_id = ?",
          args: [now, marker],
        });
        if ((marked.rowsAffected ?? 0) !== 1) throw new Error("重开目标缺少协作卡；本次未写入。");
        await this.recordReopenEventInTx(tx, marker, "change", input, { action: "pause_downstream", flowVersion }, now);
        for (const taskId of input.affectedTaskIds) {
          const updated = await tx.execute({
            sql: `UPDATE task_collaboration SET hold = 'paused', hold_reason = ?, revision = revision + 1, updated_at = ?
                  WHERE task_id = ? AND hold IN ('none', 'paused')`,
            args: [input.operationId, now, taskId],
          });
          if ((updated.rowsAffected ?? 0) === 0) {
            const card = await tx.execute({ sql: "SELECT 1 FROM task_collaboration WHERE task_id = ?", args: [taskId] });
            if (card.rows.length) throw new Error(`任务 ${taskId} 正等待人工核对；本次未写入。`);
          }
          if ((updated.rowsAffected ?? 0) === 1) await this.recordReopenEventInTx(tx, taskId, "pause", input, {}, now);
        }
        await tx.commit();
        return { flowVersion };
      } catch (error) {
        await tx.rollback().catch(() => undefined);
        throw error;
      } finally {
        tx.close();
      }
    });
  }

  /** Reopen and invalidate every affected conclusion together, after confirming all work has exited. */
  async reopenUpstreamAtomic(input: ReopenUpstreamInput): Promise<{ readonly flowVersion: number }> {
    assertCollaborationWriteKey(input.parentTaskId, input.operationId, input.requestDigest);
    readCollaborationSubject(input.actor, "操作者", input.parentTaskId);
    if (!input.feedback.trim()) throw new Error("重开需要具体反馈；本次未写入。");
    const now = new Date().toISOString();
    return withSqliteWriteRetry(async () => {
      const tx = await this.client.transaction("write");
      try {
        const replay = await this.replayReopenInTx(tx, input, "reopen");
        if (replay) return replay;
        const flowVersion = await this.claimReopenFlowInTx(tx, input, now);
        const allIds = [...new Set([...input.targetTaskIds, ...input.affectedTaskIds])];
        for (const taskId of input.targetTaskIds) {
          const row = (await tx.execute({ sql: "SELECT step_id FROM tasks WHERE id = ?", args: [taskId] })).rows[0];
          await this.assertNoDownstreamInFlightInTx(tx, input.parentTaskId, asNullableString(row?.step_id));
        }
        for (const taskId of allIds) {
          const state = (await tx.execute({
            sql: `SELECT t.status, c.hold, c.active_job_id FROM tasks t
                  LEFT JOIN task_collaboration c ON c.task_id = t.id WHERE t.id = ?`, args: [taskId],
          })).rows[0];
          if (!state || asNullableString(state.active_job_id) !== null || asString(state.hold) === "reconcile" ||
              asString(state.status) === "running") {
            throw new Error(`任务 ${taskId} 仍在执行或等待核对；本次未重开。`);
          }
          if (input.targetTaskIds.includes(taskId) &&
              (state.hold === null || !["done", "cancelled", "blocked", "pending"].includes(asString(state.status)))) {
            throw new Error(`上游任务 ${taskId} 缺少协作卡或当前状态不能重开；本次未写入。`);
          }
          const live = await tx.execute({
            sql: `SELECT 1 FROM run_telemetry WHERE task_id = ? AND status = 'running'
                  UNION ALL
                  SELECT 1 FROM tasks t JOIN partner_jobs j ON j.id = t.partner_job_id
                  WHERE t.id = ? AND j.status IN ('queued', 'running')
                  UNION ALL
                  SELECT 1 FROM task_collaboration_events e JOIN resource_leases l ON l.owner_id = e.partner_job_id
                  WHERE e.task_id = ? AND e.kind = 'dispatch' AND l.owner_kind IN ('collaboration_job', 'partner_job')
                    AND l.state <> 'released' LIMIT 1`, args: [taskId, taskId, taskId],
          });
          if (live.rows.length) throw new Error(`任务 ${taskId} 仍有执行或租约；本次未重开。`);
          if (input.affectedTaskIds.includes(taskId) && state.hold !== null && asString(state.hold) !== "paused") {
            throw new Error(`下游任务 ${taskId} 尚未暂停；本次未重开。`);
          }
        }
        for (const taskId of allIds) {
          const target = input.targetTaskIds.includes(taskId);
          await tx.execute({
            sql: `UPDATE tasks SET status = 'pending', completed_at = NULL, completed_by = NULL,
                    completion_note = NULL, blocked_reason = NULL, next_action = NULL, partner_job_id = NULL,
                    progress_summary = '', trigger_state = CASE WHEN ? = 1 AND start_mode <> 'on_dependencies'
                      THEN 'idle' ELSE 'waiting_deps' END, trigger_key = NULL, last_triggered_at = NULL,
                    updated_at = ? WHERE id = ?`,
            args: [target ? 1 : 0, now, taskId],
          });
          const card = await tx.execute({
            sql: `UPDATE task_collaboration SET definition_version = definition_version + 1,
                    revision = revision + 1, phase = CASE WHEN ? = 0 AND started_event_id IS NULL
                      THEN 'plan' ELSE 'execute' END, hold = 'none', hold_reason = NULL,
                    active_job_id = NULL, delivery_event_id = NULL, verdict_event_id = NULL, updated_at = ?
                  WHERE task_id = ?`, args: [target ? 1 : 0, now, taskId],
          });
          if ((card.rowsAffected ?? 0) === 1) {
            await this.recordReopenEventInTx(tx, taskId, target ? "reopen" : "change", input,
              { feedback: input.feedback, evidenceRefs: input.evidenceRefs, flowVersion }, now);
          }
        }
        const parent = (await tx.execute({ sql: "SELECT stages_json FROM tasks WHERE id = ?", args: [input.parentTaskId] })).rows[0];
        const stages = readTaskFlowStages(parent?.stages_json);
        if (stages) {
          const targetSteps = (await tx.execute({
            sql: `SELECT step_id FROM tasks WHERE parent_task_id = ? AND id IN (${input.targetTaskIds.map(() => "?").join(",")})`,
            args: [input.parentTaskId, ...input.targetTaskIds],
          })).rows.map(row => asNullableString(row.step_id));
          const relock = new Set(targetSteps.flatMap(step => this.stageIdsAfter(stages.items, step)));
          const next = { ...stages, items: stages.items.map(stage => relock.has(stage.id)
            ? { ...stage, round: stage.round + 1, unlockStatus: "locked" as const, unlockKey: null, unlockedAt: null }
            : stage) };
          await tx.execute({ sql: "UPDATE tasks SET stages_json = ? WHERE id = ?", args: [JSON.stringify(next), input.parentTaskId] });
        }
        await tx.commit();
        return { flowVersion };
      } catch (error) {
        await tx.rollback().catch(() => undefined);
        throw error;
      } finally {
        tx.close();
      }
    });
  }

  async listDueTasks(now: string): Promise<readonly TaskRecord[]> {
    const res = await this.client.execute({
      sql: `SELECT * FROM tasks
            WHERE status IN ('pending', 'waiting', 'blocked')
              AND due_at IS NOT NULL
              AND due_at <= ?
            ORDER BY due_at ASC, id ASC`,
      args: [now],
    });
    return res.rows.map(rowToTask);
  }

  async listChildren(parentTaskId: string): Promise<readonly TaskRecord[]> {
    const res = await this.client.execute({
      sql: "SELECT * FROM tasks WHERE parent_task_id = ? ORDER BY sort_order ASC, created_at ASC, id ASC",
      args: [parentTaskId],
    });
    return res.rows.map(rowToTask);
  }

  async findPartnerJobRef(jobId: string): Promise<{ readonly id: string; readonly status: string; readonly partnerId: string } | null> {
    const res = await this.client.execute({
      sql: "SELECT id, status, partner_id FROM partner_jobs WHERE id = ?",
      args: [jobId],
    });
    const row = res.rows[0];
    return row ? { id: asString(row.id), status: asString(row.status), partnerId: asString(row.partner_id) } : null;
  }

  private whereFor(filter: TaskListFilter): { readonly sql: string; readonly args: Array<string | number> } {
    const clauses: string[] = [];
    const args: Array<string | number> = [];
    if (filter.goalId) {
      clauses.push("goal_id = ?");
      args.push(filter.goalId);
    }
    if (filter.threadId) {
      clauses.push("thread_id = ?");
      args.push(filter.threadId);
    }
    if (filter.parentTaskId) {
      clauses.push("parent_task_id = ?");
      args.push(filter.parentTaskId);
    }
    if (filter.stepId) {
      clauses.push("step_id = ?");
      args.push(filter.stepId);
    }
    if (filter.rootOnly) {
      clauses.push("parent_task_id IS NULL");
    }
    if (filter.priority !== undefined) {
      clauses.push("priority = ?");
      args.push(Math.max(1, Math.min(3, Math.floor(filter.priority))));
    }
    if (filter.partnerId?.trim()) {
      // Match executor, reviewer, or active/linked partner job so clicking any busy partner in the
      // live collaborator rail (whether executing or blind-reviewing) finds its real tasks.
      const pid = filter.partnerId.trim();
      clauses.push(
        `(EXISTS (SELECT 1 FROM task_collaboration c
           WHERE c.task_id = tasks.id
             AND (
               (json_extract(c.roles_json, '$.executor.kind') = 'partner' AND json_extract(c.roles_json, '$.executor.id') = ?)
               OR (json_extract(c.roles_json, '$.reviewer.kind') = 'partner' AND json_extract(c.roles_json, '$.reviewer.id') = ?)
               OR (c.active_job_id IS NOT NULL AND c.active_job_id IN (SELECT id FROM partner_jobs WHERE partner_id = ?))
             ))
          OR partner_job_id IN (SELECT id FROM partner_jobs WHERE partner_id = ?))`,
      );
      args.push(pid, pid, pid, pid);
    }
    if (filter.boardBucket) {
      // Server-side bucket projection (V2.1 §5.1) — the same ordering as `boardBucketOf`:
      // done first, then review, then active, then plan. `cancelled` matches no bucket.
      clauses.push(this.boardBucketClause(filter.boardBucket));
    }
    if (typeof filter.completedWithinDays === "number" && Number.isFinite(filter.completedWithinDays) && filter.completedWithinDays > 0) {
      // Calendar-day window matching sidebar `最近 3 天` (`threadGrouping.ts`): today + previous (days - 1) local days.
      const wholeDays = Math.max(1, Math.floor(filter.completedWithinDays));
      const now = new Date();
      const cutoff = new Date(now.getFullYear(), now.getMonth(), now.getDate() - (wholeDays - 1)).toISOString();
      clauses.push("COALESCE(completed_at, updated_at) >= ?");
      args.push(cutoff);
    }
    if (filter.status) {
      clauses.push("status = ?");
      args.push(filter.status);
    } else if (filter.openOnly) {
      clauses.push("status NOT IN ('done', 'cancelled')");
    }
    const needle = filter.search?.trim();
    if (needle) {
      clauses.push("(LOWER(title) LIKE ? ESCAPE '\\' OR LOWER(description) LIKE ? ESCAPE '\\' OR LOWER(progress_summary) LIKE ? ESCAPE '\\' OR id = ?)");
      const pattern = `%${escapeLike(needle.toLocaleLowerCase())}%`;
      args.push(pattern, pattern, pattern, needle);
    }
    if (filter.needsMe) {
      // The user's verdict is due: reviewer = user, delivery waiting, nothing held. Derived only
      // from the collaboration tables, so approvals living in a conversation are never counted
      // into any card (S6: 同对话两卡一审批，零误归属).
      clauses.push(`EXISTS (
        SELECT 1 FROM task_collaboration c
        WHERE c.task_id = tasks.id
          AND c.phase = 'review'
          AND c.hold = 'none'
          AND c.delivery_event_id IS NOT NULL
          AND c.verdict_event_id IS NULL
          AND json_extract(c.roles_json, '$.reviewer.kind') = 'user'
      )`);
    }
    return { sql: clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "", args };
  }

  /**
   * The SQL side of `boardBucketOf` (shared/taskIpc.ts), kept strictly mutually exclusive in the
   * same precedence order: done, review, active (status / started card), plan. One derivation,
   * two spellings — the focused tests assert they agree across every bucket including `review`.
   */
  private boardBucketClause(bucket: TaskBoardBucket): string {
    const startedCard = "EXISTS (SELECT 1 FROM task_collaboration c WHERE c.task_id = tasks.id AND c.started_event_id IS NOT NULL)";
    const inReviewBucket = `EXISTS (SELECT 1 FROM task_collaboration c
      WHERE c.task_id = tasks.id AND c.phase = 'review'
        AND json_extract(c.roles_json, '$.reviewer') IS NOT NULL)`;
    switch (bucket) {
      case "done":
        return "tasks.status = 'done'";
      case "review":
        return `tasks.status NOT IN ('done', 'cancelled') AND ${inReviewBucket}`;
      case "active":
        return `tasks.status NOT IN ('done', 'cancelled') AND NOT ${inReviewBucket} AND (
          tasks.status IN ('running', 'waiting', 'blocked')
          OR (${startedCard} AND tasks.status <> 'done')
        )`;
      case "plan":
        return `tasks.status = 'pending' AND NOT ${inReviewBucket} AND NOT ${startedCard}`;
    }
  }

  async listPage(filter: TaskListFilter = {}): Promise<CursorPage<TaskRecord>> {
    const limit = pageLimit(filter.limit, 50, 200);
    const sortBy = resolveSortBy(filter.sortBy);
    const where = this.whereFor(filter);
    const countRes = await this.client.execute({
      sql: `SELECT COUNT(*) AS total FROM tasks ${where.sql}`,
      args: where.args,
    });
    const total = asNumber(countRes.rows[0]?.total);

    const args = [...where.args];
    let cursorClause = "";
    if (filter.cursor) {
      const cursor = decodeCursor<TaskCursor>(filter.cursor);
      const cursorSort = cursor?.sortBy === "priority" || cursor?.sortBy === "updated" || cursor?.sortBy === "created" || cursor?.sortBy === "due"
        ? cursor.sortBy
        : "default";
      if (!cursor || cursorSort !== sortBy) {
        throw new Error("任务列表游标无法识别；请刷新列表后再试，任务本身未改动。");
      }
      const prefix = where.sql ? "AND" : "WHERE";
      if (cursor.sortBy === "priority") {
        const curOrder = typeof cursor.sortOrder === "number" ? cursor.sortOrder : 0;
        cursorClause = `${prefix} (
          ${CLOSED_EXPR} > ? OR (${CLOSED_EXPR} = ? AND (
            priority > ? OR (priority = ? AND (
              sort_order > ? OR (sort_order = ? AND (
                updated_at < ? OR (updated_at = ? AND id > ?)
              ))
            ))
          ))
        )`;
        args.push(
          cursor.closed, cursor.closed,
          cursor.priority, cursor.priority,
          curOrder, curOrder,
          cursor.updatedAt, cursor.updatedAt, cursor.id,
        );
      } else if (cursor.sortBy === "updated") {
        cursorClause = `${prefix} (updated_at < ? OR (updated_at = ? AND id > ?))`;
        args.push(cursor.updatedAt, cursor.updatedAt, cursor.id);
      } else if (cursor.sortBy === "created") {
        cursorClause = `${prefix} (created_at < ? OR (created_at = ? AND id > ?))`;
        args.push(cursor.createdAt, cursor.createdAt, cursor.id);
      } else if (cursor.sortBy === "due") {
        cursorClause = `${prefix} (
          ${NO_DUE_EXPR} > ? OR (${NO_DUE_EXPR} = ? AND (
            COALESCE(due_at, '') > ? OR (COALESCE(due_at, '') = ? AND (
              priority > ? OR (priority = ? AND id > ?)
            ))
          ))
        )`;
        args.push(
          cursor.noDue, cursor.noDue,
          cursor.dueAt, cursor.dueAt,
          cursor.priority, cursor.priority, cursor.id,
        );
      } else {
        const curOrder = typeof cursor.sortOrder === "number" ? cursor.sortOrder : 0;
        cursorClause = `${prefix} (
          ${CLOSED_EXPR} > ? OR (${CLOSED_EXPR} = ? AND (
            sort_order > ? OR (sort_order = ? AND (
              priority > ? OR (priority = ? AND (
                updated_at < ? OR (updated_at = ? AND id > ?)
              ))
            ))
          ))
        )`;
        args.push(
          cursor.closed, cursor.closed,
          curOrder, curOrder,
          cursor.priority, cursor.priority,
          cursor.updatedAt, cursor.updatedAt, cursor.id,
        );
      }
    }
    args.push(limit + 1);
    const rows = await this.client.execute({
      sql: `SELECT * FROM tasks ${where.sql} ${cursorClause} ORDER BY ${orderByFor(sortBy)} LIMIT ?`,
      args,
    });
    const items = rows.rows.slice(0, limit).map(rowToTask);
    const hasMore = rows.rows.length > limit;
    const last = items[items.length - 1];
    let nextCursor: string | null = null;
    if (hasMore && last) {
      if (sortBy === "priority") {
        nextCursor = encodeCursor({
          sortBy: "priority",
          closed: last.status === "done" || last.status === "cancelled" ? 1 : 0,
          priority: last.priority,
          sortOrder: last.sortOrder ?? 0,
          updatedAt: last.updatedAt,
          id: last.id,
        });
      } else if (sortBy === "updated") {
        nextCursor = encodeCursor({ sortBy: "updated", updatedAt: last.updatedAt, id: last.id });
      } else if (sortBy === "created") {
        nextCursor = encodeCursor({ sortBy: "created", createdAt: last.createdAt, id: last.id });
      } else if (sortBy === "due") {
        nextCursor = encodeCursor({
          sortBy: "due",
          noDue: last.dueAt === null ? 1 : 0,
          dueAt: last.dueAt ?? "",
          priority: last.priority,
          id: last.id,
        });
      } else {
        nextCursor = encodeCursor({
          closed: last.status === "done" || last.status === "cancelled" ? 1 : 0,
          sortOrder: last.sortOrder ?? 0,
          priority: last.priority,
          updatedAt: last.updatedAt,
          id: last.id,
        });
      }
    }
    return { items, total, limit, hasMore, nextCursor };
  }

  /**
   * The collaboration snapshot of a whole page in ONE query (C06b: 列表批量投影，禁止 N+1).
   * `deliveryCount` counts the card's CURRENT definition's deliveries; a related subquery over
   * the small IN list keeps it a single round trip.
   */
  async listCollaborationSummaries(taskIds: readonly string[]): Promise<readonly {
    readonly taskId: string;
    readonly phase: CollaborationPhase;
    readonly hold: CollaborationHold;
    readonly holdReason: string | null;
    readonly rolesJson: string;
    readonly activeJobId: string | null;
    readonly deliveryEventId: string | null;
    readonly verdictEventId: string | null;
    readonly startedEventId: string | null;
    readonly deliveryCount: number;
  }[]> {
    if (taskIds.length === 0) return [];
    const placeholders = taskIds.map(() => "?").join(", ");
    const res = await this.client.execute({
      sql: `SELECT c.task_id, c.phase, c.hold, c.hold_reason, c.roles_json, c.active_job_id, c.delivery_event_id, c.verdict_event_id, c.started_event_id, c.definition_version,
              (SELECT COUNT(*) FROM task_collaboration_events e
               WHERE e.task_id = c.task_id AND e.kind = 'delivery' AND e.definition_version = c.definition_version) AS delivery_count
            FROM task_collaboration c WHERE c.task_id IN (${placeholders})`,
      args: [...taskIds],
    });
    return res.rows.map((row) => ({
      taskId: asString(row.task_id),
      phase: readCollaborationEnum(asString(row.phase), COLLABORATION_PHASES, "阶段", asString(row.task_id)) as CollaborationPhase,
      hold: readCollaborationEnum(asString(row.hold), COLLABORATION_HOLDS, "暂停原因", asString(row.task_id)) as CollaborationHold,
      holdReason: asNullableString(row.hold_reason),
      rolesJson: asString(row.roles_json),
      activeJobId: asNullableString(row.active_job_id),
      deliveryEventId: asNullableString(row.delivery_event_id),
      verdictEventId: asNullableString(row.verdict_event_id),
      startedEventId: asNullableString(row.started_event_id),
      deliveryCount: asNumber(row.delivery_count),
    }));
  }

  /**
   * Direct children's done/total for a whole page of parents in ONE grouped query (V2.1 §5.2
   * pageTasks 批量投影, zero N+1). `cancelled` children count as not done — they never unlock a
   * stage (F3), so the progress line must not read them as finished either.
   */
  async listChildProgress(parentIds: readonly string[]): Promise<readonly {
    readonly parentId: string;
    readonly total: number;
    readonly done: number;
    readonly blocked: number;
    readonly running: number;
    readonly waiting: number;
    readonly pending: number;
    readonly cancelled: number;
  }[]> {
    if (parentIds.length === 0) return [];
    const placeholders = parentIds.map(() => "?").join(", ");
    const res = await this.client.execute({
      sql: `SELECT parent_task_id,
              COUNT(*) AS total,
              SUM(CASE WHEN status = 'done' THEN 1 ELSE 0 END) AS done,
              SUM(CASE WHEN status = 'blocked' THEN 1 ELSE 0 END) AS blocked,
              SUM(CASE WHEN status = 'running' THEN 1 ELSE 0 END) AS running,
              SUM(CASE WHEN status = 'waiting' THEN 1 ELSE 0 END) AS waiting,
              SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending,
              SUM(CASE WHEN status = 'cancelled' THEN 1 ELSE 0 END) AS cancelled
            FROM tasks WHERE parent_task_id IN (${placeholders}) GROUP BY parent_task_id`,
      args: [...parentIds],
    });
    return res.rows.map((row) => ({
      parentId: asString(row.parent_task_id),
      total: asNumber(row.total),
      done: asNumber(row.done),
      blocked: asNumber(row.blocked),
      running: asNumber(row.running),
      waiting: asNumber(row.waiting),
      pending: asNumber(row.pending),
      cancelled: asNumber(row.cancelled),
    }));
  }

  /** Children of many parents in one query — the workbench detail's child level (batched, not a
   * query per parent). */
  async listChildrenOfMany(parentIds: readonly string[]): Promise<readonly TaskRecord[]> {
    if (parentIds.length === 0) return [];
    const placeholders = parentIds.map(() => "?").join(", ");
    const res = await this.client.execute({
      sql: `SELECT * FROM tasks WHERE parent_task_id IN (${placeholders}) ORDER BY created_at ASC, id ASC`,
      args: [...parentIds],
    });
    return res.rows.map(rowToTask);
  }

  /**
   * Rewrites ONLY the input-reference column (V2.1 §4.2): refs and provenance metadata, never
   * content and never a resolved path. A dedicated door — the ordinary upsert passes `input_refs`
   * through untouched, so checklist writes can never clobber provenance.
   *
   * The write is a CAS (V2.1 §5.2): it advances the EDITED task's own `flow_version` exactly +1
   * under `WHERE flow_version = ?`, so two concurrent editors (UI and Agent) conflict instead of
   * whole-group overwriting each other. It never touches the PARENT's flow (refs affect no stage
   * membership, order, unlock eligibility or conclusion — F1), and child rows' own version column
   * is otherwise only ever written by this door, so the bump stays collision-free.
   */
  async updateInputRefs(taskId: string, entries: readonly TaskInputRefEntry[], expectedFlowVersion: number): Promise<TaskRecord> {
    const payload = entries.length > 0 ? JSON.stringify(entries) : null;
    const now = new Date().toISOString();
    const res = await withSqliteWriteRetry(() => this.client.execute({
      sql: "UPDATE tasks SET input_refs_json = ?, updated_at = ?, flow_version = flow_version + 1 WHERE id = ? AND flow_version = ?",
      args: [payload, now, taskId, expectedFlowVersion],
    }));
    if ((res.rowsAffected ?? 0) !== 1) {
      const current = await this.get(taskId);
      if (!current) throw new Error(`任务 ${taskId} 已被删除；引用未写入。`);
      throw new Error(
        `任务 ${taskId} 的流程版本已推进到第 ${current.flowVersion} 版（提交依据是第 ${expectedFlowVersion} 版）；请重新读取后再提交，引用未改动。`,
      );
    }
    const saved = await this.get(taskId);
    if (!saved) throw new Error(`任务 ${taskId} 的引用已写入，但读取回执失败；请重新查询。`);
    return saved;
  }

  async list(filter: TaskListFilter = {}): Promise<readonly TaskRecord[]> {
    const page = await this.listPage({ ...filter, cursor: null, limit: Math.min(filter.limit ?? 50, 200) });
    return page.items;
  }

  /**
   * Tasks associated with a set of already-matched canonical project scopes: the task's own thread
   * or its goal. The caller resolved the exact canonical roots before asking; this only reads the
   * matching rows, most recently updated first, and never scans run history.
   */
  async listForContext(query: {
    readonly threadIds: readonly string[];
    readonly goalIds: readonly string[];
    readonly limit?: number;
  }): Promise<readonly TaskRecord[]> {
    const threadIds = [...new Set(query.threadIds.filter(Boolean))].slice(0, 200);
    const goalIds = [...new Set(query.goalIds.filter(Boolean))].slice(0, 200);
    const clauses: string[] = [];
    const args: Array<string | number> = [];
    if (threadIds.length > 0) {
      clauses.push(`thread_id IN (${threadIds.map(() => "?").join(", ")})`);
      args.push(...threadIds);
    }
    if (goalIds.length > 0) {
      clauses.push(`goal_id IN (${goalIds.map(() => "?").join(", ")})`);
      args.push(...goalIds);
    }
    if (clauses.length === 0) return [];
    const limit = Math.max(1, Math.min(Math.floor(query.limit ?? 20), 100));
    args.push(limit);
    const res = await this.client.execute({
      sql: `SELECT * FROM tasks WHERE ${clauses.join(" OR ")} ORDER BY updated_at DESC, id ASC LIMIT ?`,
      args,
    });
    return res.rows.map(rowToTask);
  }

  async upsert(input: TaskUpsertInput, completion?: TaskCompletionInput): Promise<TaskRecord> {
    const now = new Date().toISOString();
    const existing = input.id ? await this.get(input.id) : null;
    const title = (input.title ?? existing?.title ?? "").trim();
    if (!title) throw new Error("任务标题不能为空。");

    const nextStatus: TaskStatus = input.status ?? existing?.status ?? "pending";
    // 协作卡护栏（W00 旁路必修项 1b）：仓储层兜底拒绝协作流专属写——此前普通写入与协作卡
    // 仅靠「协作卡任务 partner_job_id 恒 NULL」的约定不相交隔离（如 reconcilePartnerJobFinished
    // 直调本方法），这里把约定变成约束。普通检查点（进度、blocked、pending/running 等非终态）
    // 照常放行，普通任务的完成/取消也不受影响。父级协调写事务内还会在写锁下复核一次。
    if (existing) {
      const owned = collaborationOwnedWriteFields(input, existing, nextStatus);
      if (owned.length > 0 && (await this.hasCollaboration(existing.id))) {
        throw new Error(
          `任务 ${existing.id} 已在协作中：${owned.join("、")}由协作流专属写入（结算/派发/卡内取消的原子路径），普通写入拒绝；本次未改动。`,
        );
      }
    }
    if (!VALID_STATUSES.has(nextStatus)) throw new Error(`无效的任务状态：${String(nextStatus)}。`);
    const rawPriority = input.priority ?? existing?.priority ?? 2;
    const priority = Math.max(1, Math.min(3, Math.floor(Number.isFinite(rawPriority) ? rawPriority : 2)));
    const completedAt = nextStatus === "done" ? (existing?.status === "done" ? (existing.completedAt ?? now) : now) : null;
    const completedBy = nextStatus === "done"
      ? (existing?.status === "done"
          ? (existing.completedBy ?? completion?.actor ?? null)
          : (completion?.actor ?? null))
      : null;
    const completionNote = nextStatus === "done"
      ? (input.completionNote !== undefined
          ? (input.completionNote?.trim() || null)
          : (existing?.status === "done" ? (existing.completionNote ?? null) : null))
      : null;

    const sortOrder =
      input.sortOrder !== undefined && Number.isFinite(input.sortOrder)
        ? input.sortOrder
        : (existing?.sortOrder ?? 0);
    const startMode: TaskStartMode =
      input.startMode !== undefined && VALID_START_MODES.has(input.startMode)
        ? input.startMode
        : (existing?.startMode ?? "manual");
    let triggerState: TaskTriggerState = existing?.triggerState ?? "idle";
    let triggerKey: string | null = existing?.triggerKey ?? null;
    const lastTriggeredAt: string | null = existing?.lastTriggeredAt ?? null;
    const taskId = existing?.id ?? input.id?.trim() ?? newId("tsk");
    const modeChanged = input.startMode !== undefined && input.startMode !== existing?.startMode;

    if (nextStatus === "cancelled" || nextStatus === "done") {
      triggerState = triggerState === "triggered" ? "triggered" : "idle";
      triggerKey = null;
    } else if (startMode === "immediate") {
      // Pure creation / mode switch to `immediate` ONLY writes a durable `pending_wake` marker;
      // the resident 10-second system Task Tick sweeps and starts it — creation never starts turns.
      if (nextStatus === "pending") {
        if (!existing || modeChanged || triggerState === "idle" || triggerState === "waiting_deps") {
          triggerState = "pending_wake";
          triggerKey = `task-immediate:${taskId}:${randomUUID().slice(0, 8)}`;
        }
      } else {
        triggerState = triggerState === "triggered" ? "triggered" : "idle";
        triggerKey = null;
      }
    } else if (startMode === "on_dependencies") {
      if (nextStatus === "pending") {
        if (!existing || modeChanged || triggerState === "idle") {
          triggerState = "waiting_deps";
          triggerKey = null;
        }
      } else {
        triggerState = triggerState === "triggered" ? "triggered" : "idle";
        triggerKey = null;
      }
    } else {
      // A manually requested workflow wake must survive conversation binding and checkpoints.
      if (modeChanged || triggerState === "waiting_deps") {
        triggerState = triggerState === "triggered" ? "triggered" : "idle";
        triggerKey = null;
      }
    }

    const record: TaskRecord = {
      id: taskId,
      goalId: input.goalId !== undefined ? input.goalId : (existing?.goalId ?? null),
      parentTaskId: input.parentTaskId !== undefined ? input.parentTaskId : (existing?.parentTaskId ?? null),
      // Stage identity, flow version and input refs are written only by the parent-coordination
      // path (V2.1 W01c): an ordinary upsert passes them through untouched, never resets them.
      stepId: existing?.stepId ?? null,
      flowVersion: existing?.flowVersion ?? 1,
      stages: existing?.stages ?? null,
      inputRefs: existing?.inputRefs ?? null,
      title,
      description: input.description !== undefined ? input.description.trim() : (existing?.description ?? ""),
      boundaries: input.boundaries !== undefined ? input.boundaries.trim() : (existing?.boundaries ?? ""),
      acceptanceCriteria: input.acceptanceCriteria !== undefined ? input.acceptanceCriteria.trim() : (existing?.acceptanceCriteria ?? ""),
      progressSummary: input.progressSummary !== undefined ? input.progressSummary.trim() : (existing?.progressSummary ?? ""),
      status: nextStatus,
      priority,
      sortOrder,
      startMode,
      triggerState,
      triggerKey,
      lastTriggeredAt,
      blockedReason:
        input.blockedReason !== undefined
          ? (input.blockedReason?.trim() || null)
          : (existing?.blockedReason ?? null),
      nextAction:
        input.nextAction !== undefined
          ? (input.nextAction?.trim() || null)
          : (existing?.nextAction ?? null),
      threadId: input.threadId !== undefined ? input.threadId : (existing?.threadId ?? null),
      partnerJobId: input.partnerJobId !== undefined ? input.partnerJobId : (existing?.partnerJobId ?? null),
      dueAt: input.dueAt !== undefined ? input.dueAt : (existing?.dueAt ?? null),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      completedAt,
      completedBy,
      completionNote,
      executionCwd: input.executionCwd !== undefined ? (input.executionCwd?.trim() || null) : (existing?.executionCwd ?? null),
    };

    // Children of a parent task write inside the parent-coordination transaction (V2.1 F2/F3):
    // a semantic transition (complete / cancel / reopen, creation under a parent, or a move to a
    // different parent) CASes the parent's flow version and re-evaluates stage eligibility in the
    // same commit. Plain rows and non-semantic checkpoints keep the original single-statement path.
    const parentChanged = existing !== null && input.parentTaskId !== undefined &&
      input.parentTaskId !== existing.parentTaskId;
    const coordinatesParent = parentChanged ||
      (existing !== null && existing.parentTaskId !== null) ||
      (existing === null && input.parentTaskId !== undefined && input.parentTaskId !== null && input.parentTaskId !== "");
    if (!coordinatesParent) {
      await withSqliteWriteRetry(() => this.client.execute({ sql: UPSERT_TASK_SQL, args: upsertTaskArgs(record) }));
      return record;
    }
    const semantic: ParentFlowSemantic | null = existing === null
      ? "created"
      : parentChanged
        ? "attach_or_move"
        : nextStatus !== existing.status &&
            (nextStatus === "done" || nextStatus === "cancelled" ||
              existing.status === "done" || existing.status === "cancelled")
          ? nextStatus === "done" ? "complete" : nextStatus === "cancelled" ? "cancel" : "reopen"
          : null;
    // V2.1 §3.2 cancel row: a cancelled member must not silently re-enter the stage's done-ness —
    // the way back runs through an explicit reopen (with its guards and invalidation) first.
    if (existing !== null && existing.status === "cancelled" && nextStatus === "done") {
      throw new Error(
        "已取消的子任务不能直接标记完成；请先重开为待处理，核验后再次完成，或移除该子任务。任务未改动。",
      );
    }
    return withSqliteWriteRetry(async () => {
      const tx = await this.client.transaction("write");
      try {
        let freshStepId: string | null = null;
        if (existing) {
          // Re-verified under the write lock: the row and its parent link must still be what the
          // outer read saw, and a collaboration card must not have appeared meanwhile.
          const fresh = await tx.execute({
            sql: "SELECT parent_task_id, step_id FROM tasks WHERE id = ?",
            args: [record.id],
          });
          const freshRow = fresh.rows[0];
          if (!freshRow) throw new Error(`任务 ${record.id} 已被删除；请刷新后重试，本次未写入。`);
          if (asString(freshRow.parent_task_id) !== (existing.parentTaskId ?? "")) {
            throw new Error(`任务 ${record.id} 的父任务关系刚被其他修改移动；请重新读取后再提交，本次未写入。`);
          }
          freshStepId = asNullableString(freshRow.step_id);
          const owned = collaborationOwnedWriteFields(input, existing, nextStatus);
          if (owned.length > 0) {
            const card = await tx.execute({
              sql: "SELECT 1 AS present FROM task_collaboration WHERE task_id = ? LIMIT 1",
              args: [record.id],
            });
            if (card.rows.length > 0) {
              throw new Error(
                `任务 ${record.id} 已在协作中：${owned.join("、")}由协作流专属写入（结算/派发/卡内取消的原子路径），普通写入拒绝；本次未改动。`,
              );
            }
          }
        }
        // Fail-closed BEFORE anything is written: cancelling or reopening a stage member refuses
        // while a downstream stage still holds an in-flight delegation or an unresolved
        // reconciliation (V2.1 §3.2 — pause/resolve those first). The whole transaction rolls back.
        if ((semantic === "cancel" || semantic === "reopen") && existing !== null && existing.parentTaskId !== null) {
          await this.assertNoDownstreamInFlightInTx(tx, existing.parentTaskId, freshStepId ?? existing.stepId);
        }
        await tx.execute({ sql: UPSERT_TASK_SQL, args: upsertTaskArgs(record) });
        if (semantic !== null) {
          let previousParentId: string | null | undefined;
          let explicitParentId: string | undefined;
          if (parentChanged && existing !== null) {
            previousParentId = existing.parentTaskId;
            // The old parent's stage no longer owns this child: drop the stale step reference in
            // the same transaction so no ghost member survives in the old flow.
            await tx.execute({ sql: "UPDATE tasks SET step_id = NULL WHERE id = ?", args: [record.id] });
            // A full detach leaves no parent on the child row: coordinate on the OLD parent.
            if (record.parentTaskId === null && existing.parentTaskId !== null) {
              explicitParentId = existing.parentTaskId;
            }
          }
          await this.coordinateParentFlowInTx(tx, {
            childTaskId: record.id,
            semantic,
            expectedFlowVersion: input.expectedFlowVersion,
            ...(explicitParentId !== undefined ? { parentId: explicitParentId } : {}),
            ...(previousParentId !== undefined ? { previousParentId } : {}),
            now,
          });
        }
        await tx.commit();
        return record;
      } catch (error) {
        await tx.rollback().catch(() => undefined);
        throw error;
      } finally {
        tx.close();
      }
    });
  }

  /** Puts a Task back only while it is still the running row we wrote; a newer decision is kept. */
  async restoreStatus(
    id: string,
    status: TaskStatus,
    completedAt: string | null,
    completion?: { readonly completedBy?: TaskCompletionActor | null; readonly completionNote?: string | null },
  ): Promise<boolean> {
    const completedBy = status === "done" ? (completion?.completedBy ?? null) : null;
    const completionNote = status === "done" ? (completion?.completionNote ?? null) : null;
    const res = await this.client.execute({
      sql: "UPDATE tasks SET status = ?, updated_at = ?, completed_at = ?, completed_by = ?, completion_note = ? WHERE id = ? AND status = 'running'",
      args: [status, new Date().toISOString(), completedAt, completedBy, completionNote, id],
    });
    return (res.rowsAffected ?? 0) > 0;
  }

  /**
   * Atomically settles a non-terminal ordinary Task with concrete completion evidence:
   * - If `running`, requires unambiguous ownership by the sole running telemetry record on `threadId`.
   * - If `pending` / `waiting` / `blocked`, allows settling directly when no active run currently holds the task.
   * Terminal tasks (`done` / `cancelled`) and collaborated tasks are refused.
   */
  async completeCurrentTask(id: string, threadId: string, note: string): Promise<boolean> {
    // 协作任务在 SQL 层排除：只有协作专用结算写事务能完成协作卡（架构 §3.1）。
    const row = await this.client.execute({
      sql: "SELECT parent_task_id FROM tasks WHERE id = ?",
      args: [id],
    });
    if (!row.rows[0]) return false;
    const parentId = asNullableString(row.rows[0].parent_task_id);
    // A stage member completes inside the parent-coordination transaction (V2.1 F3): the same
    // ownership gates, then the parent's flow version CAS and stage evaluation, in one commit.
    if (parentId !== null) {
      return withSqliteWriteRetry(async () => {
        const tx = await this.client.transaction("write");
        try {
          const result = await this.completeCurrentTaskStatement(tx, id, threadId, note);
          if ((result.rowsAffected ?? 0) !== 1) {
            await tx.rollback().catch(() => undefined);
            return false;
          }
          await this.coordinateParentFlowInTx(tx, { childTaskId: id, semantic: "complete", now: new Date().toISOString() });
          await tx.commit();
          return true;
        } catch (error) {
          await tx.rollback().catch(() => undefined);
          throw error;
        } finally {
          tx.close();
        }
      });
    }
    const result = await this.completeCurrentTaskStatement(this.client, id, threadId, note);
    return result.rowsAffected === 1;
  }

  async findByPartnerJobId(partnerJobId: string): Promise<readonly TaskRecord[]> {
    const res = await this.client.execute({
      sql: "SELECT * FROM tasks WHERE partner_job_id = ? ORDER BY updated_at DESC",
      args: [partnerJobId],
    });
    return res.rows.map(rowToTask);
  }

  /** Batched reverse lookup from partner job IDs to linked ordinary task IDs. */
  async findTaskIdsByPartnerJobIds(jobIds: readonly string[]): Promise<ReadonlyMap<string, readonly string[]>> {
    const unique = [...new Set(jobIds.filter(Boolean))];
    if (unique.length === 0) return new Map();
    const placeholders = unique.map(() => "?").join(", ");
    const res = await this.client.execute({
      sql: `SELECT id, partner_job_id FROM tasks WHERE partner_job_id IN (${placeholders})`,
      args: unique,
    });
    const out = new Map<string, string[]>();
    for (const row of res.rows) {
      const jobId = asNullableString(row.partner_job_id);
      if (!jobId) continue;
      const list = out.get(jobId) ?? [];
      list.push(asString(row.id));
      out.set(jobId, list);
    }
    return out;
  }

  async remove(id: string): Promise<boolean> {
    const res = await this.client.execute({ sql: "DELETE FROM tasks WHERE id = ?", args: [id] });
    return (res.rowsAffected ?? 0) > 0;
  }

  /** Atomically removes a task subtree while verifying in-transaction against new children, live runs, and active partner jobs. */
  async removeBatch(ids: readonly string[]): Promise<number> {
    const uniqueIds = [...new Set(ids.filter(Boolean))];
    if (uniqueIds.length === 0) return 0;
    const placeholders = uniqueIds.map(() => "?").join(", ");
    return withSqliteWriteRetry(async () => {
      const tx = await this.client.transaction("write");
      try {
        // Membership snapshot BEFORE anything goes: each affected parent's flow version bumps and
        // its stages re-evaluate in this same transaction (V2.1 F1/F2 — stage membership changed).
        const memberRows = await tx.execute({
          sql: `SELECT id, parent_task_id, step_id, status FROM tasks WHERE id IN (${placeholders})`,
          args: uniqueIds,
        });
        const removed = memberRows.rows.map((row) => ({
          id: asString(row.id),
          parentId: asNullableString(row.parent_task_id),
          stepId: asNullableString(row.step_id),
          done: asString(row.status) === "done",
        }));
        // Fail-closed before anything goes: deleting a stage member re-evaluates its stage, so a
        // downstream stage holding in-flight work refuses the delete — the same guard cancel and
        // reopen run (V2.1 §3.2, defense in depth on every membership-changing write).
        const guardedStages = [...new Set(removed
          .filter((member) => member.parentId !== null && member.stepId !== null)
          .map((member) => `${member.parentId!}\u0000${member.stepId!}`))]
          .map((key) => {
            const [parentId, stepId] = key.split("\u0000");
            return { parentId: parentId!, stepId: stepId! };
          });
        for (const entry of guardedStages) {
          await this.assertNoDownstreamInFlightInTx(tx, entry.parentId, entry.stepId);
        }
        // Collaboration cards go out with their tasks in this same transaction: an unknown outcome
        // (hold=reconcile) or an in-flight delegation refuses the delete; otherwise the card's
        // history and snapshot are cleared here, before any task row goes, so no orphan can remain.
        const collabRows = await tx.execute({
          sql: `SELECT task_id, hold, active_job_id FROM task_collaboration WHERE task_id IN (${placeholders})`,
          args: uniqueIds,
        });
        for (const row of collabRows.rows) {
          const taskId = asString(row.task_id);
          if (asString(row.hold) === "reconcile") {
            throw new Error(`不能删除：任务 ${taskId} 的协作卡处于待核对（reconcile）状态；未知结果须先核对。`);
          }
          if (asNullableString(row.active_job_id) !== null) {
            throw new Error(`不能删除：任务 ${taskId} 的协作卡仍有在途委派（${String(row.active_job_id)}）；请先等待或取消它。`);
          }
        }
        const extraChild = await tx.execute({
          sql: `SELECT id, title FROM tasks WHERE parent_task_id IN (${placeholders}) AND id NOT IN (${placeholders}) LIMIT 1`,
          args: [...uniqueIds, ...uniqueIds],
        });
        if (extraChild.rows.length > 0) {
          throw new Error(
            `不能删除：检测到新增子任务「${String(extraChild.rows[0]?.title ?? extraChild.rows[0]?.id ?? "")}」，请刷新后重试。任务保持原状。`,
          );
        }
        const liveRun = await tx.execute({
          sql: `SELECT t.title FROM run_telemetry r JOIN tasks t ON t.id = r.task_id
                WHERE r.task_id IN (${placeholders}) AND r.status = 'running' LIMIT 1`,
          args: uniqueIds,
        });
        if (liveRun.rows.length > 0) {
          throw new Error(`不能删除：任务「${String(liveRun.rows[0]?.title ?? "")}」正被一次执行持有。`);
        }
        const activeJob = await tx.execute({
          sql: `SELECT t.title, p.id AS job_id FROM tasks t JOIN partner_jobs p ON p.id = t.partner_job_id
                WHERE t.id IN (${placeholders}) AND p.status IN ('queued', 'running') LIMIT 1`,
          args: uniqueIds,
        });
        if (activeJob.rows.length > 0) {
          throw new Error(
            `不能删除：任务「${String(activeJob.rows[0]?.title ?? "")}」关联的伙伴任务 ${String(activeJob.rows[0]?.job_id ?? "")} 仍在运行；请先等待或取消它。`,
          );
        }
        await tx.execute({
          sql: `UPDATE artifacts SET task_id = NULL WHERE task_id IN (${placeholders})`,
          args: uniqueIds,
        });
        await tx.execute({
          sql: `DELETE FROM task_dependencies WHERE task_id IN (${placeholders}) OR depends_on_task_id IN (${placeholders})`,
          args: [...uniqueIds, ...uniqueIds],
        });
        await tx.execute({
          sql: `DELETE FROM rhythms WHERE target_ref IN (${uniqueIds.map(() => "?").join(", ")})`,
          args: uniqueIds.map((id) => `task:${id}`),
        });
        if (collabRows.rows.length > 0) {
          await tx.execute({
            sql: `DELETE FROM task_collaboration_events WHERE task_id IN (${placeholders})`,
            args: uniqueIds,
          });
          await tx.execute({
            sql: `DELETE FROM task_collaboration WHERE task_id IN (${placeholders})`,
            args: uniqueIds,
          });
        }
        const res = await tx.execute({
          sql: `DELETE FROM tasks WHERE id IN (${placeholders})`,
          args: uniqueIds,
        });
        // Per affected parent: stage membership changed → one flow-version increment and a full
        // stage re-evaluation. Ancestor conclusions are invalidated ONCE in a combined walk over
        // all affected chains when a done member went away (V2.1 F1/F6; W00 旁路必修项 3 —
        // deletion no longer bypasses ancestor invalidation).
        const byParent = new Map<string, { readonly removedDone: boolean }>();
        for (const member of removed) {
          if (member.parentId === null) continue;
          const existing = byParent.get(member.parentId);
          byParent.set(member.parentId, { removedDone: (existing?.removedDone ?? false) || member.done });
        }
        const now = new Date().toISOString();
        for (const [parentId, info] of byParent) {
          await this.coordinateParentFlowInTx(tx, {
            childTaskId: parentId,
            // The members are already deleted: coordinate targets the parent directly.
            parentId,
            semantic: "member_removed",
            removedDone: info.removedDone,
            skipInvalidation: true, // the combined walk below covers every chain exactly once
            now,
          });
        }
        const anyDoneRemoved = [...byParent.values()].some((info) => info.removedDone);
        if (anyDoneRemoved) {
          const removedIds = removed.map((member) => member.id);
          const parentIds = [...byParent.keys()];
          await this.invalidateAncestorConclusionsInTx(tx, removedIds, parentIds, now);
        }
        await tx.commit();
        return res.rowsAffected ?? 0;
      } catch (error) {
        await tx.rollback().catch(() => undefined);
        throw error;
      } finally {
        tx.close();
      }
    });
  }

  // -----------------------------------------------------------------------
  // Parent-coordination stage flow (V2.1 §3, W01c). Every semantic write on a
  // flow parent — stage CRUD, child attach/move, child complete/cancel/reopen,
  // member removal — runs in ONE write transaction that CASes the parent's
  // `flow_version` (exactly +1), re-evaluates stage eligibility and, when the
  // parent's own conclusions are affected, invalidates every ancestor card in
  // the same transaction (F2/F6). Unlock-state transitions ride these
  // transactions without touching the version (F1).
  // -----------------------------------------------------------------------

  /** Runs the plain completion statement through any SQL runner (client or open transaction). */
  private completeCurrentTaskStatement(
    runner: Pick<Transaction, "execute">,
    id: string,
    threadId: string,
    note: string,
  ): Promise<{ rowsAffected?: number }> {
    const now = new Date().toISOString();
    // 协作任务在 SQL 层排除：只有协作专用结算写事务能完成协作卡（架构 §3.1）。
    return runner.execute({
      sql: `UPDATE tasks SET status = 'done', completed_at = ?, completed_by = 'agent',
              completion_note = ?, updated_at = ?, blocked_reason = NULL, next_action = NULL
            WHERE id = ?
              AND NOT EXISTS (SELECT 1 FROM task_collaboration WHERE task_id = ?)
              AND (
                (
                  status = 'running'
                  AND thread_id = ?
                  AND (SELECT COUNT(*) FROM run_telemetry WHERE task_id = ? AND status = 'running') = 1
                  AND (SELECT COUNT(*) FROM run_telemetry WHERE thread_id = ? AND status = 'running') = 1
                  AND EXISTS (SELECT 1 FROM run_telemetry WHERE task_id = ? AND thread_id = ? AND status = 'running')
                )
                OR (
                  status IN ('pending', 'waiting', 'blocked')
                  AND NOT EXISTS (SELECT 1 FROM run_telemetry WHERE task_id = ? AND status = 'running')
                )
              )`,
      args: [now, note, now, id, id, threadId, id, threadId, id, threadId, id],
    });
  }

  /**
   * CASes the parent flow version (+1 exactly once) inside the caller's transaction, re-evaluates
   * stage eligibility after the child's own row already changed, and invalidates affected ancestor
   * conclusions. `expectedFlowVersion` is the caller's optimistic lock; absent, the transaction's
   * own read is the expectation (the SQLite write lock serializes everyone else).
   */
  private async coordinateParentFlowInTx(
    tx: Transaction,
    ctx: {
      readonly childTaskId: string;
      readonly semantic: ParentFlowSemantic;
      /** When given, coordination targets THIS parent directly (membership removal: the members
       * are already deleted, so there is no child row left to read the parent from). */
      readonly parentId?: string;
      readonly expectedFlowVersion?: number;
      /** Cross-parent moves bump and re-evaluate the OLD parent too, then invalidate both chains
       * with one deduplicated walk (V2.1 §3.2 moveTaskToStage row / F1 阶段归属变更). */
      readonly previousParentId?: string | null;
      /** Member removal invalidates ancestor conclusions only when a done member went away. */
      readonly removedDone?: boolean;
      /** Member-removal coordination runs after the rows are gone; the exclusion set is the
       * removed members themselves, NOT the parent (which is where the walk starts). */
      readonly removedMemberIds?: readonly string[];
      /** Attach/move into a still-unfinished stage bumps the version but keeps conclusions (§3.2). */
      readonly invalidates?: boolean;
      /** Caller runs the combined invalidation walk itself (removeBatch: one walk for all parents). */
      readonly skipInvalidation?: boolean;
      readonly now: string;
    },
  ): Promise<StageFlowWriteResultShape> {
    let primaryParent = ctx.parentId ?? null;
    if (primaryParent === null) {
      const childRow = await tx.execute({
        sql: "SELECT parent_task_id FROM tasks WHERE id = ?",
        args: [ctx.childTaskId],
      });
      primaryParent = childRow.rows[0] ? asNullableString(childRow.rows[0].parent_task_id) : null;
    }
    // A cross-parent move coordinates BOTH parents: the child row already names the new one, the
    // old one comes in through `previousParentId`. Each gets exactly one version increment and a
    // full stage re-evaluation; the invalidation walk below dedupes their shared ancestors.
    const parents = [...new Set(
      [primaryParent, ctx.previousParentId ?? null].filter((id): id is string => typeof id === "string" && id.length > 0),
    )];
    if (parents.length === 0) return NO_STAGE_WAKE;
    const woke: { stageId: string; unlockKey: string }[] = [];
    for (const parentId of parents) {
      const parentRow = await tx.execute({
        sql: "SELECT id, flow_version, stages_json, status FROM tasks WHERE id = ?",
        args: [parentId],
      });
      const parent = parentRow.rows[0];
      if (!parent) continue;
      const currentVersion = Math.max(1, Math.floor(asNumber(parent.flow_version, 1)));
      if (ctx.expectedFlowVersion !== undefined && ctx.expectedFlowVersion !== currentVersion) {
        throw new Error(
          `父任务 ${parentId} 的流程版本已推进到第 ${currentVersion} 版（提交依据是第 ${ctx.expectedFlowVersion} 版）；请重新读取后再提交，本次未写入。`,
        );
      }
      const stages = readTaskFlowStages(parent.stages_json);
      if (stages !== null && ctx.semantic !== "created") {
        const evaluated = evaluateStageFlow({
          items: stages.items,
          stageState: await this.stageStateMapInTx(tx, parentId, stages.items),
          keyVersion: currentVersion + 1,
          promote: { mode: "all" },
          parentStarted: ["running", "waiting", "blocked"].includes(asString(parent.status)),
          parentId,
          now: ctx.now,
        });
        const nextStages: TaskFlowStages = { schemaVersion: 1, items: evaluated.items };
        const claimed = await tx.execute({
          sql: "UPDATE tasks SET flow_version = flow_version + 1, stages_json = ?, updated_at = ? WHERE id = ? AND flow_version = ?",
          args: [JSON.stringify(nextStages), ctx.now, parentId, currentVersion],
        });
        if ((claimed.rowsAffected ?? 0) !== 1) {
          throw new Error(`父任务 ${parentId} 的流程版本已变化；请重新读取后再提交，本次未写入。`);
        }
        woke.push(...evaluated.woke);
      } else {
        const claimed = await tx.execute({
          sql: "UPDATE tasks SET flow_version = flow_version + 1, updated_at = ? WHERE id = ? AND flow_version = ?",
          args: [ctx.now, parentId, currentVersion],
        });
        if ((claimed.rowsAffected ?? 0) !== 1) {
          throw new Error(`父任务 ${parentId} 的流程版本已变化；请重新读取后再提交，本次未写入。`);
        }
      }
    }
    if (!ctx.skipInvalidation) {
      const invalidates =
        ctx.invalidates !== undefined
          ? ctx.invalidates
          : ctx.semantic === "member_removed"
            ? ctx.removedDone === true
            : ctx.semantic !== "complete";
      if (invalidates) {
        await this.invalidateAncestorConclusionsInTx(tx,
          ctx.removedMemberIds ?? [ctx.childTaskId], parents, ctx.now);
      }
    }
    return { woke };
  }

  /** Per-stage member facts: done-ness (vacuous for empty stages) and the member count. */
  private async stageStateMapInTx(
    tx: Transaction,
    parentId: string,
    stages: readonly TaskFlowStage[],
  ): Promise<Map<string, StageMemberState>> {
    const rows = await tx.execute({
      sql: "SELECT step_id, status FROM tasks WHERE parent_task_id = ?",
      args: [parentId],
    });
    const known = new Set(stages.map((stage) => stage.id));
    const memberCount = new Map<string, number>();
    const openCount = new Map<string, number>();
    for (const row of rows.rows) {
      const stepId = asNullableString(row.step_id);
      if (stepId === null || !known.has(stepId)) continue;
      memberCount.set(stepId, (memberCount.get(stepId) ?? 0) + 1);
      if (asString(row.status) !== "done") openCount.set(stepId, (openCount.get(stepId) ?? 0) + 1);
    }
    return new Map(stages.map((stage) => [stage.id, {
      done: (openCount.get(stage.id) ?? 0) === 0,
      members: memberCount.get(stage.id) ?? 0,
    }]));
  }

  /** Fail-closed guard: children of the named stages still hold an in-flight delegation or an
   * unresolved reconciliation (V2.1 §3.2 — pause/resolve those first). */
  private async assertNoInFlightOnStages(
    tx: Transaction,
    parentId: string,
    stageIds: readonly string[],
  ): Promise<void> {
    if (stageIds.length === 0) return;
    const placeholders = stageIds.map(() => "?").join(", ");
    const rows = await tx.execute({
      sql: `SELECT t.step_id, c.task_id, c.active_job_id FROM task_collaboration c
            JOIN tasks t ON t.id = c.task_id
            WHERE t.parent_task_id = ? AND t.step_id IN (${placeholders})
              AND (c.active_job_id IS NOT NULL OR c.hold = 'reconcile')
            LIMIT 1`,
      args: [parentId, ...stageIds],
    });
    const row = rows.rows[0];
    if (row) {
      throw new Error(
        `不能变更：阶段「${asString(row.step_id)}」的子任务 ${asString(row.task_id)} 仍有在途伙伴作业（${asString(row.active_job_id)}）或待核对（reconcile）状态；请先暂停或核对，再执行本次变更。`,
      );
    }
  }

  /** Stages strictly AFTER the given stage id, in execution order. */
  private stageIdsAfter(stages: readonly TaskFlowStage[], stageId: string | null): readonly string[] {
    if (stageId === null) return [];
    const index = stages.findIndex((stage) => stage.id === stageId);
    if (index < 0) return [];
    return stages.slice(index + 1).map((stage) => stage.id);
  }

  /** Cancel / reopen of a stage member: downstream stages must not hold in-flight work. */
  private async assertNoDownstreamInFlightInTx(
    tx: Transaction,
    parentId: string,
    childStepId: string | null,
  ): Promise<void> {
    if (childStepId === null) return;
    const parentRow = await tx.execute({
      sql: "SELECT stages_json FROM tasks WHERE id = ?",
      args: [parentId],
    });
    const stages = parentRow.rows[0] ? readTaskFlowStages(parentRow.rows[0].stages_json) : null;
    if (!stages) return;
    await this.assertNoInFlightOnStages(tx, parentId, this.stageIdsAfter(stages.items, childStepId));
  }

  /**
   * Every collaborating ancestor above the changed child loses its delivery and verdict pointers
   * (definition bumped once), and a finished ancestor task row is explicitly reopened first — all
   * inside the caller's transaction, so a mid-walk failure rolls the whole write back instead of
   * leaving half-invalidated conclusions (W00 旁路必修项 4). Deterministic operation ids keep the
   * event history idempotent; an ancestor visited through two chains is invalidated once.
   */
  private async invalidateAncestorConclusionsInTx(
    tx: Transaction,
    /** The rows whose change drives this walk — excluded from re-visiting so a cycle cannot loop.
     * For membership removal these are the REMOVED member ids (the parent row that starts each
     * chain must itself be visited, or the walk would be a no-op). */
    excludeIds: readonly string[],
    startParentIds: readonly (string | null | undefined)[],
    now: string,
  ): Promise<readonly string[]> {
    const starts = [...new Set(startParentIds.filter((id): id is string => typeof id === "string" && id.length > 0))];
    const invalidated: string[] = [];
    const visited = new Set<string>(excludeIds);
    for (const start of starts) {
      let ancestorId: string | null = start;
      while (ancestorId && !visited.has(ancestorId)) {
        visited.add(ancestorId);
        const cardRow = await tx.execute({
          sql: "SELECT revision, definition_version FROM task_collaboration WHERE task_id = ?",
          args: [ancestorId],
        });
        const card = cardRow.rows[0];
        if (card) {
          const taskId = ancestorId;
          const revision = asNumber(card.revision);
          const nextDefinitionVersion = asNumber(card.definition_version) + 1;
          // Deterministic per (driver set, ancestor, next version): the version is consumed by
          // the first write, so a retry or a duplicate walk replay is impossible to double-count.
          const driverKey = excludeIds.length > 0 ? excludeIds.map((id) => id.slice(0, 24)).sort().join("+") : "flow";
          const operationId = `invalidate:${driverKey}:${taskId}:v${nextDefinitionVersion}`;
          const replay = await tx.execute({
            sql: "SELECT 1 AS present FROM task_collaboration_events WHERE task_id = ? AND operation_id = ? LIMIT 1",
            args: [taskId, operationId],
          });
          if (replay.rows.length === 0) {
            const ancestorStatusRow = await tx.execute({
              sql: "SELECT status FROM tasks WHERE id = ?",
              args: [taskId],
            });
            const ancestorStatus = ancestorStatusRow.rows[0] ? asString(ancestorStatusRow.rows[0].status) : "";
            const claimed = await tx.execute({
              sql: `UPDATE task_collaboration SET revision = revision + 1, definition_version = ?,
                      delivery_event_id = NULL, verdict_event_id = NULL, updated_at = ?
                    WHERE task_id = ? AND revision = ?`,
              args: [nextDefinitionVersion, now, taskId, revision],
            });
            if ((claimed.rowsAffected ?? 0) !== 1) {
              throw new Error(`祖先任务 ${taskId} 的协作版本已变化；本次父级协调未写入，请重试。`);
            }
            if (ancestorStatus === "done" || ancestorStatus === "cancelled") {
              // V2.1 F6: a terminal ancestor must be explicitly reopened — never left terminal
              // with conclusions it no longer has.
              await tx.execute({
                sql: "UPDATE tasks SET status = 'pending', completed_at = NULL, completed_by = NULL, updated_at = ? WHERE id = ?",
                args: [now, taskId],
              });
            }
            const event: TaskCollaborationEventRecord = {
              id: newId("tce"),
              taskId,
              seq: revision + 1,
              definitionVersion: nextDefinitionVersion,
              kind: "change",
              actor: { kind: "system", id: "jinn-host", displayName: "Jinn" },
              createdAt: now,
              operationId,
              requestDigest: createHash("sha256").update(operationId).digest("hex"),
              partnerJobId: null,
              relatedEventId: null,
              payload: { schemaVersion: 1, fields: { reason: "子成果变动，旧交付与验收结论失效。" } },
            };
            await tx.execute({ sql: insertCollaborationEventSql, args: collaborationEventArgs(event) });
            invalidated.push(taskId);
          }
        }
        const parentOfAncestor = await tx.execute({
          sql: "SELECT parent_task_id FROM tasks WHERE id = ?",
          args: [ancestorId],
        });
        ancestorId = parentOfAncestor.rows[0] ? asNullableString(parentOfAncestor.rows[0].parent_task_id) : null;
      }
    }
    return invalidated;
  }

  /**
   * Stage CRUD on one parent (V2.1 §3.2): add / rename / reorder / remove in one parent-coordination
   * transaction. Renaming is a pure description write: no version bump, no evaluation (F1). Adding,
   * reordering and removing are semantic writes: exactly one version increment plus a full
   * eligibility re-evaluation; removing requires an EMPTY stage (non-empty stages are refused).
   */
  async applyTaskFlowStages(input: ApplyTaskFlowStagesInput): Promise<TaskFlowWriteResult> {
    const now = input.createdAt ?? new Date().toISOString();
    return withSqliteWriteRetry(async () => {
      const tx = await this.client.transaction("write");
      try {
        const parentRow = await tx.execute({
          sql: "SELECT id, flow_version, stages_json, status FROM tasks WHERE id = ?",
          args: [input.taskId],
        });
        const parent = parentRow.rows[0];
        if (!parent) throw new Error(`任务 ${input.taskId} 不存在；阶段未改动。`);
        const currentVersion = Math.max(1, Math.floor(asNumber(parent.flow_version, 1)));
        if (input.expectedFlowVersion !== currentVersion) {
          throw new Error(
            `任务 ${input.taskId} 的流程版本已推进到第 ${currentVersion} 版（提交依据是第 ${input.expectedFlowVersion} 版）；请重新读取后再提交，阶段未改动。`,
          );
        }
        const existingStages = readTaskFlowStages(parent.stages_json) ?? { schemaVersion: 1, items: [] as TaskFlowStage[] };
        const parentStarted = ["running", "waiting", "blocked"].includes(asString(parent.status));
        const operation = input.operation;
        let items = [...existingStages.items];
        let promote: StagePromotePolicy = { mode: "all" };
        let bump = true;
        switch (operation.kind) {
          case "add_stage": {
            const label = operation.label.trim();
            if (!label) throw new Error("阶段名称不能为空；阶段未改动。");
            const stage: TaskFlowStage = {
              id: newId("stg"),
              label,
              round: 1,
              unlockStatus: "locked",
              unlockKey: null,
              unlockedAt: null,
            };
            items.push(stage);
            // V2.1 §3.2 add_stage: only the NEW stage may wake here, and only when the parent has
            // started; a stage appended to a dormant plan stays locked until the plan starts.
            promote = { mode: "only", stageId: stage.id, parentStarted };
            break;
          }
          case "rename_stage": {
            const label = operation.label.trim();
            if (!label) throw new Error("阶段名称不能为空；阶段未改动。");
            const index = items.findIndex((stage) => stage.id === operation.stageId);
            if (index < 0) throw new Error(`阶段 ${operation.stageId} 不存在；阶段未改动。`);
            items[index] = { ...items[index]!, label };
            bump = false;
            promote = { mode: "none" };
            break;
          }
          case "reorder_stages": {
            const wanted = operation.orderedStageIds;
            if (wanted.length !== items.length || new Set(wanted).size !== items.length ||
              !wanted.every((id) => items.some((stage) => stage.id === id))) {
              throw new Error("重排必须给出全部阶段的完整新顺序；阶段未改动。");
            }
            items = wanted.map((id) => items.find((stage) => stage.id === id)!);
            await this.assertNoInFlightOnStages(tx, input.taskId, items.map((stage) => stage.id));
            break;
          }
          case "remove_stage": {
            const index = items.findIndex((stage) => stage.id === operation.stageId);
            if (index < 0) throw new Error(`阶段 ${operation.stageId} 不存在；阶段未改动。`);
            const memberCount = await tx.execute({
              sql: "SELECT COUNT(*) AS total FROM tasks WHERE parent_task_id = ? AND step_id = ?",
              args: [input.taskId, operation.stageId],
            });
            if (asNumber(memberCount.rows[0]?.total) > 0) {
              throw new Error(`不能删除：阶段仍有子任务；请先移动或移除它们，阶段未改动。`);
            }
            items = items.filter((stage) => stage.id !== operation.stageId);
            break;
          }
          // The write gate is a version bump; an unknown kind must refuse, never bump emptily.
          default:
            throw new Error(`未知的阶段操作（${String((operation as { readonly kind?: unknown }).kind)}）；阶段未改动。`);
        }
        const keyVersion = bump ? currentVersion + 1 : currentVersion;
        const evaluated = evaluateStageFlow({
          items,
          stageState: await this.stageStateMapInTx(tx, input.taskId, items),
          keyVersion,
          promote,
          parentStarted,
          parentId: input.taskId,
          now,
        });
        const nextStages: TaskFlowStages = { schemaVersion: 1, items: evaluated.items };
        const claimed = await tx.execute({
          sql: `UPDATE tasks SET stages_json = ?, updated_at = ?${bump ? ", flow_version = flow_version + 1" : ""}
                WHERE id = ? AND flow_version = ?`,
          args: [JSON.stringify(nextStages), now, input.taskId, currentVersion],
        });
        if ((claimed.rowsAffected ?? 0) !== 1) {
          throw new Error(`任务 ${input.taskId} 的流程版本已变化；请重新读取后再提交，阶段未改动。`);
        }
        await tx.commit();
        return {
          flowVersion: bump ? currentVersion + 1 : currentVersion,
          stages: nextStages,
          wokeStages: evaluated.woke,
        };
      } catch (error) {
        await tx.rollback().catch(() => undefined);
        throw error;
      } finally {
        tx.close();
      }
    });
  }

  /**
   * First attach / cross-stage move of a child onto one of its parent's stages (V2.1 §3.2). A
   * source or target stage that is already fully done refuses a MOVE but lets a first ATTACH
   * through as the "insert into a finished stage" case (downstream re-locks); any affected stage
   * with an in-flight delegation fails closed.
   */
  async moveTaskToStage(input: MoveTaskToStageInput): Promise<TaskFlowWriteResult> {
    const now = input.createdAt ?? new Date().toISOString();
    return withSqliteWriteRetry(async () => {
      const tx = await this.client.transaction("write");
      try {
        const childRow = await tx.execute({
          sql: "SELECT id, parent_task_id, step_id FROM tasks WHERE id = ?",
          args: [input.taskId],
        });
        const child = childRow.rows[0];
        if (!child) throw new Error(`未找到任务 ${input.taskId}；挂接未改动。`);
        const parentId = asNullableString(child.parent_task_id);
        if (parentId === null) throw new Error(`任务 ${input.taskId} 还没有父任务；请先挂到父任务，再选择阶段。挂接未改动。`);
        const parentRow = await tx.execute({
          sql: "SELECT id, flow_version, stages_json FROM tasks WHERE id = ?",
          args: [parentId],
        });
        const parent = parentRow.rows[0];
        const stages = parent ? readTaskFlowStages(parent.stages_json) : null;
        if (!parent || !stages) throw new Error(`父任务 ${parentId} 还没有阶段；请先在父任务上创建阶段。挂接未改动。`);
        const currentVersion = Math.max(1, Math.floor(asNumber(parent.flow_version, 1)));
        if (input.expectedFlowVersion !== currentVersion) {
          throw new Error(
            `父任务 ${parentId} 的流程版本已推进到第 ${currentVersion} 版（提交依据是第 ${input.expectedFlowVersion} 版）；请重新读取后再提交，挂接未改动。`,
          );
        }
        const fromStepId = asNullableString(child.step_id);
        const targetIndex = stages.items.findIndex((stage) => stage.id === input.toStepId);
        if (targetIndex < 0) throw new Error(`阶段 ${input.toStepId} 不属于父任务 ${parentId}；挂接未改动。`);
        if (fromStepId === input.toStepId) throw new Error(`任务 ${input.taskId} 已在阶段 ${input.toStepId}；挂接未改动。`);
        const stageState = await this.stageStateMapInTx(tx, parentId, stages.items);
        const sourceIndex = fromStepId === null ? -1 : stages.items.findIndex((stage) => stage.id === fromStepId);
        const sourceDone = fromStepId !== null && (stageState.get(fromStepId)?.done ?? false);
        const targetDone = stageState.get(input.toStepId)?.done ?? false;
        if (sourceDone) {
          throw new Error("不能移动：来源阶段已全部完成；如需返工请重开对应子任务，挂接未改动。");
        }
        if (fromStepId !== null && targetDone) {
          throw new Error("不能移动：目标阶段已全部完成；请使用插入流程或先重开该阶段，挂接未改动。");
        }
        // In-flight guard: a first attach only endangers stages after the target; a move endangers
        // everything from the earlier of source/target onward (including both stages themselves).
        const guardedIds = fromStepId === null
          ? stages.items.slice(targetIndex + 1).map((stage) => stage.id)
          : stages.items.slice(Math.min(sourceIndex < 0 ? targetIndex : sourceIndex, targetIndex)).map((stage) => stage.id);
        await this.assertNoInFlightOnStages(tx, parentId, guardedIds);
        await tx.execute({
          sql: "UPDATE tasks SET step_id = ?, updated_at = ? WHERE id = ?",
          args: [input.toStepId, now, input.taskId],
        });
        const coordinated = await this.coordinateParentFlowInTx(tx, {
          childTaskId: input.taskId,
          semantic: "attach_or_move",
          expectedFlowVersion: undefined, // the CAS above already ran against the same in-tx read
          invalidates: targetDone,
          now,
        });
        const nextVersion = currentVersion + 1;
        const freshRow = await tx.execute({
          sql: "SELECT stages_json, flow_version FROM tasks WHERE id = ?",
          args: [parentId],
        });
        const nextStages = freshRow.rows[0] ? readTaskFlowStages(freshRow.rows[0].stages_json) : null;
        if (!nextStages) throw new Error("挂接已提交，但阶段快照读取失败；请重新查询。");
        await tx.commit();
        return {
          flowVersion: Math.max(1, Math.floor(asNumber(freshRow.rows[0]?.flow_version, nextVersion))),
          stages: nextStages,
          wokeStages: coordinated.woke,
        };
      } catch (error) {
        await tx.rollback().catch(() => undefined);
        throw error;
      } finally {
        tx.close();
      }
    });
  }

  /**
   * Unlock-state re-evaluation WITHOUT a flow-version bump (V2.1 F1): stages whose predecessors
   * are all done and that are still locked enter `pending_wake` when the parent has started.
   * Used by the parent-start transition and by dispatch's fresh start.
   */
  private async evaluateStageUnlockEligibilityInTx(
    tx: Transaction,
    parentId: string,
    now: string,
  ): Promise<StageFlowWriteResultShape> {
    const parentRow = await tx.execute({
      sql: "SELECT id, flow_version, stages_json, status FROM tasks WHERE id = ?",
      args: [parentId],
    });
    const parent = parentRow.rows[0];
    if (!parent) return NO_STAGE_WAKE;
    const stages = readTaskFlowStages(parent.stages_json);
    const currentVersion = Math.max(1, Math.floor(asNumber(parent.flow_version, 1)));
    if (!stages || stages.items.length === 0) return NO_STAGE_WAKE;
    const parentStarted = ["running", "waiting", "blocked"].includes(asString(parent.status));
    const evaluated = evaluateStageFlow({
      items: stages.items,
      stageState: await this.stageStateMapInTx(tx, parentId, stages.items),
      keyVersion: currentVersion,
      promote: { mode: "all" },
      parentStarted,
      parentId,
      now,
    });
    if (!evaluated.changed) return NO_STAGE_WAKE;
    const nextStages: TaskFlowStages = { schemaVersion: 1, items: evaluated.items };
    const claimed = await tx.execute({
      sql: "UPDATE tasks SET stages_json = ?, updated_at = ? WHERE id = ? AND flow_version = ?",
      args: [JSON.stringify(nextStages), now, parentId, currentVersion],
    });
    if ((claimed.rowsAffected ?? 0) !== 1) {
      throw new Error(`任务 ${parentId} 的流程版本已变化；解锁评估未写入，请重试。`);
    }
    return { woke: evaluated.woke };
  }

  /** The public door over the in-transaction evaluation (a parent-start transition uses it). */
  async evaluateStageUnlockEligibility(parentId: string): Promise<TaskFlowWriteResult | null> {
    return withSqliteWriteRetry(async () => {
      const tx = await this.client.transaction("write");
      try {
        const before = await tx.execute({
          sql: "SELECT flow_version, stages_json FROM tasks WHERE id = ?",
          args: [parentId],
        });
        const versionBefore = before.rows[0] ? Math.max(1, Math.floor(asNumber(before.rows[0].flow_version, 1))) : null;
        const stagesBefore = before.rows[0] ? readTaskFlowStages(before.rows[0].stages_json) : null;
        const woke = await this.evaluateStageUnlockEligibilityInTx(tx, parentId, new Date().toISOString());
        const fresh = await tx.execute({
          sql: "SELECT flow_version, stages_json FROM tasks WHERE id = ?",
          args: [parentId],
        });
        const stages = fresh.rows[0] ? readTaskFlowStages(fresh.rows[0].stages_json) : null;
        await tx.commit();
        if (!stages || versionBefore === null) return null;
        return {
          flowVersion: Math.max(1, Math.floor(asNumber(fresh.rows[0]?.flow_version, versionBefore))),
          stages,
          wokeStages: woke.woke,
        };
      } catch (error) {
        await tx.rollback().catch(() => undefined);
        throw error;
      } finally {
        tx.close();
      }
    });
  }

  /**
   * Startup/tick compensation sweep: every STARTED parent that owns a flow gets one eligibility
   * evaluation (no version bump, idempotent). Closes the crash window between a parent-start
   * commit and its unlock evaluation — `listPendingStageUnlocks` alone cannot see a parent whose
   * stages are all still locked — and covers any start path that bypasses the service hook
   * (e.g. an autonomous run claiming its task via runLifecycle).
   */
  async evaluateStartedFlows(): Promise<number> {
    const rows = await this.client.execute(
      `SELECT id FROM tasks
       WHERE stages_json IS NOT NULL AND status IN ('running', 'waiting', 'blocked')`,
    );
    let woke = 0;
    for (const row of rows.rows) {
      const result = await this.evaluateStageUnlockEligibility(asString(row.id)).catch((error: unknown) => {
        console.warn(
          `[Jinn StageUnlock] eligibility sweep failed for ${asString(row.id)}: ${error instanceof Error ? error.message : String(error)}`,
        );
        return null;
      });
      woke += result?.wokeStages.length ?? 0;
    }
    return woke;
  }

  /** Every pending_wake stage across active parents: the unlock drain's work list. */
  async listPendingStageUnlocks(): Promise<readonly PendingStageUnlockEntry[]> {
    const res = await this.client.execute(
      `SELECT id, stages_json FROM tasks
       WHERE stages_json LIKE '%pending_wake%' AND status NOT IN ('done', 'cancelled')`,
    );
    const entries: PendingStageUnlockEntry[] = [];
    for (const row of res.rows) {
      const parentId = asString(row.id);
      const stages = readTaskFlowStages(row.stages_json);
      if (!stages) continue;
      for (const stage of stages.items) {
        if (stage.unlockStatus === "pending_wake" && stage.unlockKey) {
          entries.push({ parentId, stageId: stage.id, unlockKey: stage.unlockKey });
        }
      }
    }
    return entries;
  }

  /**
   * Accept-CAS after the wake was delivered: `pending_wake → unlocked` with the SAME key, no
   * flow-version change (F1). Returns false when the stage has moved on (re-keyed or re-locked) —
   * the newer state wins and this drain attempt was stale.
   */
  async markStageUnlocked(input: StageUnlockStateInput & { readonly unlockedAt: string }): Promise<boolean> {
    return withSqliteWriteRetry(async () => {
      const tx = await this.client.transaction("write");
      try {
        const parentRow = await tx.execute({
          sql: "SELECT stages_json FROM tasks WHERE id = ?",
          args: [input.parentId],
        });
        const stages = parentRow.rows[0] ? readTaskFlowStages(parentRow.rows[0].stages_json) : null;
        if (!stages) {
          await tx.commit();
          return false;
        }
        const index = stages.items.findIndex((stage) => stage.id === input.stageId);
        const stage = index >= 0 ? stages.items[index] : null;
        if (!stage || stage.unlockStatus !== "pending_wake" || stage.unlockKey !== input.unlockKey) {
          await tx.commit();
          return false;
        }
        const items = [...stages.items];
        items[index] = { ...stage, unlockStatus: "unlocked", unlockedAt: input.unlockedAt };
        await tx.execute({
          sql: "UPDATE tasks SET stages_json = ? WHERE id = ?",
          args: [JSON.stringify({ schemaVersion: 1, items }), input.parentId],
        });
        await tx.commit();
        return true;
      } catch (error) {
        await tx.rollback().catch(() => undefined);
        throw error;
      } finally {
        tx.close();
      }
    });
  }

  /**
   * Defensive repair for a stale pending_wake (parent cancelled, predecessors unmet): back to
   * `locked` with `round += 1` and no key — never a flow-version change (F1).
   */
  async rollbackStaleStageUnlock(input: StageUnlockStateInput): Promise<boolean> {
    return withSqliteWriteRetry(async () => {
      const tx = await this.client.transaction("write");
      try {
        const parentRow = await tx.execute({
          sql: "SELECT stages_json FROM tasks WHERE id = ?",
          args: [input.parentId],
        });
        const stages = parentRow.rows[0] ? readTaskFlowStages(parentRow.rows[0].stages_json) : null;
        if (!stages) {
          await tx.commit();
          return false;
        }
        const index = stages.items.findIndex((stage) => stage.id === input.stageId);
        const stage = index >= 0 ? stages.items[index] : null;
        if (!stage || stage.unlockStatus !== "pending_wake" || stage.unlockKey !== input.unlockKey) {
          await tx.commit();
          return false;
        }
        const items = [...stages.items];
        items[index] = { ...stage, unlockStatus: "locked", round: stage.round + 1, unlockKey: null, unlockedAt: null };
        await tx.execute({
          sql: "UPDATE tasks SET stages_json = ? WHERE id = ?",
          args: [JSON.stringify({ schemaVersion: 1, items }), input.parentId],
        });
        await tx.commit();
        return true;
      } catch (error) {
        await tx.rollback().catch(() => undefined);
        throw error;
      } finally {
        tx.close();
      }
    });
  }

  // -----------------------------------------------------------------------
  // Task collaboration storage (v18, architecture §2.1). The store holds the
  // atomic invariants — one in-flight delegation per card, one dispatch and one
  // receipt per partner job, `last seq === revision` — inside single write
  // transactions; callers pass already-validated input and orchestrate policy.
  // -----------------------------------------------------------------------

  async getCollaboration(taskId: string): Promise<TaskCollaborationRecord | null> {
    const res = await this.client.execute({ sql: "SELECT * FROM task_collaboration WHERE task_id = ?", args: [taskId] });
    return res.rows[0] ? rowToCollaboration(res.rows[0]) : null;
  }

  async hasCollaboration(taskId: string): Promise<boolean> {
    const res = await this.client.execute({
      sql: "SELECT 1 AS present FROM task_collaboration WHERE task_id = ? LIMIT 1",
      args: [taskId],
    });
    return res.rows.length > 0;
  }

  async findCollaborationByActiveJob(jobId: string): Promise<TaskCollaborationRecord | null> {
    const res = await this.client.execute({
      sql: "SELECT * FROM task_collaboration WHERE active_job_id = ? LIMIT 1",
      args: [jobId],
    });
    return res.rows[0] ? rowToCollaboration(res.rows[0]) : null;
  }

  /** Cards parked under a hold, for recovery scans and the pending-work list. */
  async listCollaborationsByHold(hold: CollaborationHold): Promise<readonly TaskCollaborationRecord[]> {
    const res = await this.client.execute({
      sql: "SELECT * FROM task_collaboration WHERE hold = ? ORDER BY task_id ASC",
      args: [hold],
    });
    return res.rows.map(rowToCollaboration);
  }

  /** The card's history, newest first, keyset-paginated by `seq`. */
  async listCollaborationEvents(
    taskId: string,
    filter: { readonly limit?: number; readonly cursor?: string | null } = {},
  ): Promise<CursorPage<TaskCollaborationEventRecord>> {
    const limit = pageLimit(filter.limit, 50, 200);
    const countRes = await this.client.execute({
      sql: "SELECT COUNT(*) AS total FROM task_collaboration_events WHERE task_id = ?",
      args: [taskId],
    });
    const total = asNumber(countRes.rows[0]?.total);
    const args: Array<string | number> = [taskId];
    let cursorClause = "";
    if (filter.cursor) {
      const cursor = decodeCursor<CollaborationEventCursor>(filter.cursor);
      if (!cursor || !Number.isSafeInteger(cursor.seq) || cursor.seq < 1) {
        throw new Error("协作履历游标无法识别；请重新读取第一页。");
      }
      cursorClause = " AND seq < ?";
      args.push(cursor.seq);
    }
    args.push(limit + 1);
    const res = await this.client.execute({
      sql: `SELECT * FROM task_collaboration_events WHERE task_id = ?${cursorClause} ORDER BY seq DESC LIMIT ?`,
      args,
    });
    const items = res.rows.slice(0, limit).map(rowToCollaborationEvent);
    const hasMore = res.rows.length > limit;
    const last = items[items.length - 1];
    return {
      items,
      total,
      limit,
      hasMore,
      nextCursor: hasMore && last ? encodeCursor({ seq: last.seq }) : null,
    };
  }

  /** The card's history, oldest first, for rebuilding the full timeline past one page. */
  async listCollaborationEventsAscending(
    taskId: string,
    options: { readonly afterSeq?: number; readonly limit?: number } = {},
  ): Promise<CursorPage<TaskCollaborationEventRecord>> {
    const limit = pageLimit(options.limit, 50, 200);
    const afterSeq = options.afterSeq ?? 0;
    if (!Number.isSafeInteger(afterSeq) || afterSeq < 0) throw new Error("协作履历续读位置无效。");
    const countRes = await this.client.execute({
      sql: "SELECT COUNT(*) AS total FROM task_collaboration_events WHERE task_id = ?",
      args: [taskId],
    });
    const total = asNumber(countRes.rows[0]?.total);
    const res = await this.client.execute({
      sql: "SELECT * FROM task_collaboration_events WHERE task_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?",
      args: [taskId, afterSeq, limit + 1],
    });
    const items = res.rows.slice(0, limit).map(rowToCollaborationEvent);
    const hasMore = res.rows.length > limit;
    const last = items[items.length - 1];
    return {
      items,
      total,
      limit,
      hasMore,
      nextCursor: hasMore && last ? encodeCursor({ seq: last.seq }) : null,
    };
  }

  /** One event row by id (the delivery manifest and verdict chains read their payloads here). */
  /** The newest verdict of ONE definition version; older definitions never leak into the checklist. */
  async latestVerdictEvent(taskId: string, definitionVersion: number): Promise<TaskCollaborationEventRecord | null> {
    const res = await this.client.execute({
      sql: "SELECT * FROM task_collaboration_events WHERE task_id = ? AND kind = 'verdict' AND definition_version = ? ORDER BY seq DESC LIMIT 1",
      args: [taskId, definitionVersion],
    });
    return res.rows[0] ? rowToCollaborationEvent(res.rows[0]) : null;
  }

  async getCollaborationEventById(eventId: string): Promise<TaskCollaborationEventRecord | null> {
    const res = await this.client.execute({
      sql: "SELECT * FROM task_collaboration_events WHERE id = ?",
      args: [eventId],
    });
    return res.rows[0] ? rowToCollaborationEvent(res.rows[0]) : null;
  }

  /** The fast-path replay check for a dispatch key, before any preflight work is done. */
  async findCollaborationEventByOperation(taskId: string, operationId: string): Promise<TaskCollaborationEventRecord | null> {
    const res = await this.client.execute({
      sql: "SELECT * FROM task_collaboration_events WHERE task_id = ? AND operation_id = ? LIMIT 1",
      args: [taskId, operationId],
    });
    return res.rows[0] ? rowToCollaborationEvent(res.rows[0]) : null;
  }

  async findDispatchEventByJob(jobId: string): Promise<TaskCollaborationEventRecord | null> {
    const res = await this.client.execute({
      sql: "SELECT * FROM task_collaboration_events WHERE partner_job_id = ? AND kind = 'dispatch' LIMIT 1",
      args: [jobId],
    });
    return res.rows[0] ? rowToCollaborationEvent(res.rows[0]) : null;
  }

  async latestCollaborationReceipt(taskId: string): Promise<TaskCollaborationEventRecord | null> {
    const result = await this.client.execute({
      sql: "SELECT * FROM task_collaboration_events WHERE task_id = ? AND kind = 'receipt' ORDER BY seq DESC LIMIT 1",
      args: [taskId],
    });
    return result.rows[0] ? rowToCollaborationEvent(result.rows[0]) : null;
  }

  async findReceiptEventByJob(jobId: string): Promise<TaskCollaborationEventRecord | null> {
    const res = await this.client.execute({
      sql: "SELECT * FROM task_collaboration_events WHERE partner_job_id = ? AND kind = 'receipt' LIMIT 1",
      args: [jobId],
    });
    return res.rows[0] ? rowToCollaborationEvent(res.rows[0]) : null;
  }

  /**
   * Creates a card and its first `arrange` event in one transaction. Replaying the same operation
   * key with the same digest returns the stored event; a different digest behind the same key is
   * refused; a task that is already collaborated is refused outright.
   */
  async createCollaboration(input: CreateCollaborationInput): Promise<CollaborationAppendResult> {
    assertCollaborationPayloadInput(input.payload);
    assertCollaborationWriteKey(input.taskId, input.operationId, input.requestDigest);
    const writer = readCollaborationSubject(input.actor, "操作者", input.taskId);
    assertCollaborationRolesInput(input.roles, input.taskId);
    assertCollaborationCriteriaInput(input.criteria, input.taskId);
    const now = input.createdAt ?? new Date().toISOString();
    return withSqliteWriteRetry(async () => {
      const tx = await this.client.transaction("write");
      try {
        const replay = await tx.execute({
          sql: "SELECT * FROM task_collaboration_events WHERE task_id = ? AND operation_id = ?",
          args: [input.taskId, input.operationId],
        });
        if (replay.rows[0]) {
          const event = rowToCollaborationEvent(replay.rows[0]);
          if (event.requestDigest !== input.requestDigest) {
            throw new Error(`协作操作 ${input.operationId} 之前以不同内容执行过；请换新的操作键，本次未写入。`);
          }
          return { outcome: "duplicate", event };
        }
        const existing = await tx.execute({
          sql: "SELECT 1 AS present FROM task_collaboration WHERE task_id = ? LIMIT 1",
          args: [input.taskId],
        });
        if (existing.rows.length > 0) throw new Error(`任务 ${input.taskId} 已在协作中；不能重复建卡，本次未写入。`);
        const taskRow = await tx.execute({
          sql: "SELECT status, thread_id, partner_job_id FROM tasks WHERE id = ?",
          args: [input.taskId],
        });
        const task = taskRow.rows[0];
        if (!task) {
          throw new Error(`任务 ${input.taskId} 不存在；不能为不存在的任务建协作卡，本次未写入。`);
        }
        const taskStatus = asString(task.status);
        const taskThreadId = asNullableString(task.thread_id);
        const taskPartnerJobId = asNullableString(task.partner_job_id);
        if (taskPartnerJobId !== null) {
          throw new Error(`任务 ${input.taskId} 已关联伙伴作业，不能转入协作；本次未写入。`);
        }
        let releaseSelfRunThread: string | null = null;
        if (taskStatus === "running") {
          const callerThread = input.allowSameThreadRunning?.trim() || "";
          if (!callerThread || taskThreadId !== callerThread) {
            throw new Error("任务正被一次执行持有；请先停止或等待执行结束，未转入协作。");
          }
          const ownership = await tx.execute({
            sql: `SELECT
                    (SELECT COUNT(*) FROM run_telemetry WHERE task_id = ? AND status = 'running') AS task_runs,
                    (SELECT COUNT(*) FROM run_telemetry WHERE thread_id = ? AND status = 'running') AS thread_runs,
                    (SELECT COUNT(*) FROM run_telemetry WHERE task_id = ? AND thread_id = ? AND status = 'running') AS owned_runs`,
            args: [input.taskId, callerThread, input.taskId, callerThread],
          });
          const row = ownership.rows[0];
          const taskRuns = Number(row?.task_runs ?? 0);
          const threadRuns = Number(row?.thread_runs ?? 0);
          const ownedRuns = Number(row?.owned_runs ?? 0);
          if (taskRuns === 1 && threadRuns === 1 && ownedRuns === 1) {
            releaseSelfRunThread = callerThread;
          } else {
            throw new Error("任务正被一次执行持有；请先停止或等待执行结束，未转入协作。");
          }
        } else if (taskStatus !== "pending") {
          throw new Error(`只有空闲待处理任务可以转入协作（当前：${taskStatus}）；本次未写入。`);
        }
        const event: TaskCollaborationEventRecord = {
          id: newId("tce"),
          taskId: input.taskId,
          seq: 1,
          definitionVersion: 1,
          kind: "arrange",
          actor: writer,
          createdAt: now,
          operationId: input.operationId,
          requestDigest: input.requestDigest,
          partnerJobId: null,
          relatedEventId: null,
          payload: { schemaVersion: 1, fields: input.payload.fields },
        };
        if (releaseSelfRunThread !== null) {
          await tx.execute({
            sql: "UPDATE run_telemetry SET task_id = NULL WHERE task_id = ? AND thread_id = ? AND status = 'running'",
            args: [input.taskId, releaseSelfRunThread],
          });
        }
        await tx.execute({
          sql: `INSERT INTO task_collaboration (
                  task_id, revision, definition_version, phase, started_event_id, hold, hold_reason,
                  roles_json, criteria_json, active_job_id, delivery_event_id, verdict_event_id,
                  created_at, updated_at
                ) VALUES (?, 1, 1, ?, NULL, 'none', NULL, ?, ?, NULL, NULL, NULL, ?, ?)`,
          args: [
            input.taskId,
            input.phase,
            JSON.stringify(input.roles),
            JSON.stringify(input.criteria),
            now,
            now,
          ],
        });
        // From here on criteria_json is the only editable standard; the legacy column becomes a
        // read-only projection generated in the same transaction, never written by the old doors.
        await tx.execute({
          sql: releaseSelfRunThread !== null
            ? "UPDATE tasks SET status = 'pending', acceptance_criteria = ?, updated_at = ? WHERE id = ?"
            : "UPDATE tasks SET acceptance_criteria = ?, updated_at = ? WHERE id = ?",
          args: [criteriaProjection(input.criteria), now, input.taskId],
        });
        await tx.execute({ sql: insertCollaborationEventSql, args: collaborationEventArgs(event) });
        await tx.commit();
        return { outcome: "appended", event };
      } catch (error) {
        await tx.rollback().catch(() => undefined);
        throw error;
      } finally {
        tx.close();
      }
    });
  }

  /**
   * Appends one history event and bumps the snapshot revision once, in one transaction. The same
   * operation key replays its stored event; `expectedRevision` is the optimistic lock; `dispatch`
   * and `receipt` must go through their dedicated methods so the occupancy and dedup invariants
   * cannot be bypassed. `relatedEventId` must belong to this card; `snapshotPatch` updates the
   * snapshot's columns under the same revision bump (`"self"` points a pointer at this event).
   */
  async appendCollaborationEvent(input: AppendCollaborationEventInput): Promise<CollaborationAppendResult> {
    assertCollaborationPayloadInput(input.payload);
    assertCollaborationWriteKey(input.taskId, input.operationId, input.requestDigest);
    const writer = readCollaborationSubject(input.actor, "操作者", input.taskId);
    if (input.snapshotPatch?.roles !== undefined) assertCollaborationRolesInput(input.snapshotPatch.roles, input.taskId);
    if (input.snapshotPatch?.criteria !== undefined) assertCollaborationCriteriaInput(input.snapshotPatch.criteria, input.taskId);
    if (input.kind === "dispatch" || input.kind === "receipt") {
      throw new Error("派发与回执事件必须走专用入口以保持占用与去重不变量；本次未写入。");
    }
    const now = input.createdAt ?? new Date().toISOString();
    return withSqliteWriteRetry(async () => {
      const tx = await this.client.transaction("write");
      try {
        const replay = await tx.execute({
          sql: "SELECT * FROM task_collaboration_events WHERE task_id = ? AND operation_id = ?",
          args: [input.taskId, input.operationId],
        });
        if (replay.rows[0]) {
          const event = rowToCollaborationEvent(replay.rows[0]);
          if (event.requestDigest !== input.requestDigest) {
            throw new Error(`协作操作 ${input.operationId} 之前以不同内容执行过；请换新的操作键，本次未写入。`);
          }
          return { outcome: "duplicate", event };
        }
        if (input.relatedEventId !== undefined && input.relatedEventId !== null) {
          // The chain is intra-card by contract: a reference pointing anywhere else is corruption
          // in the making, not a missing row to tolerate.
          const related = await tx.execute({
            sql: "SELECT task_id FROM task_collaboration_events WHERE id = ?",
            args: [input.relatedEventId],
          });
          const relatedRow = related.rows[0];
          if (!relatedRow || asString(relatedRow.task_id) !== input.taskId) {
            throw new Error(`引用的事件 ${input.relatedEventId} 不属于任务 ${input.taskId}；关联必须留在同一张卡内，本次未写入。`);
          }
        }
        const snapshot = await tx.execute({
          sql: "SELECT revision, definition_version, delivery_event_id FROM task_collaboration WHERE task_id = ?",
          args: [input.taskId],
        });
        const row = snapshot.rows[0];
        if (!row) throw new Error(`任务 ${input.taskId} 尚未转入协作；请先建卡，本次未写入。`);
        const currentRevision = asNumber(row.revision);
        if (currentRevision !== input.expectedRevision) {
          throw new Error(`任务 ${input.taskId} 的协作已推进到第 ${currentRevision} 轮；请重新读取后再提交，本次未写入。`);
        }
        // A verdict is structurally an answer to the card's current delivery: the chain is
        // enforced here, so no caller can store an unlinked or stale-linked verdict.
        if (input.kind === "verdict") {
          const currentDelivery = asNullableString(row.delivery_event_id);
          if (currentDelivery === null || input.relatedEventId !== currentDelivery) {
            throw new Error("验收结论必须指向当前有效交付事件；请先交付再验收，本次未写入。");
          }
        }
        const eventId = newId("tce");
        const currentDefinitionVersion = asNumber(row.definition_version);
        const patch = resolveSnapshotPatch(input.snapshotPatch, {
          taskId: input.taskId,
          currentDefinitionVersion,
          eventId,
        });
        const event: TaskCollaborationEventRecord = {
          id: eventId,
          taskId: input.taskId,
          seq: currentRevision + 1,
          definitionVersion: patch.definitionVersion ?? currentDefinitionVersion,
          kind: input.kind,
          actor: writer,
          createdAt: now,
          operationId: input.operationId,
          requestDigest: input.requestDigest,
          partnerJobId: input.partnerJobId ?? null,
          relatedEventId: input.relatedEventId ?? null,
          payload: { schemaVersion: 1, fields: input.payload.fields },
        };
        const setClauses = ["revision = revision + 1", "updated_at = ?"];
        const updateArgs: Array<string | number | null> = [now, ...patch.setArgs];
        setClauses.push(...patch.setClauses);
        updateArgs.push(input.taskId, currentRevision);
        const claimed = await tx.execute({
          sql: `UPDATE task_collaboration SET ${setClauses.join(", ")} WHERE task_id = ? AND revision = ?`,
          args: updateArgs,
        });
        if ((claimed.rowsAffected ?? 0) !== 1) {
          throw new Error(`任务 ${input.taskId} 的协作版本已变化；请重新读取后再提交，本次未写入。`);
        }
        if (patch.criteriaProjectionText !== null) {
          // The legacy column follows the card's criteria in the same transaction: a read-only
          // projection, never a second editable standard.
          await tx.execute({
            sql: "UPDATE tasks SET acceptance_criteria = ?, updated_at = ? WHERE id = ?",
            args: [patch.criteriaProjectionText, now, input.taskId],
          });
        }
        if (input.kind === "start" && input.wakeManualTask) {
          await tx.execute({
            sql: `UPDATE tasks SET trigger_state = 'pending_wake', trigger_key = ?, updated_at = ?
                  WHERE id = ? AND start_mode = 'manual' AND status = 'pending'`,
            args: [`workflow-start:${input.taskId}:v${currentDefinitionVersion}`, now, input.taskId],
          });
        }
        if (input.kind === "resume") {
          // Dispatch owns waiting, and its failed receipt owns blocked. Never clear a
          // separate blocker or resume over a still-active job.
          await tx.execute({
            sql: `UPDATE tasks SET status = 'pending', blocked_reason = NULL, updated_at = ?
                  WHERE id = ? AND (status = 'waiting' OR (status = 'blocked' AND blocked_reason = ?))
                  AND EXISTS (SELECT 1 FROM task_collaboration c WHERE c.task_id = tasks.id AND c.active_job_id IS NULL)`,
            args: [now, input.taskId, input.resumeBlockedReason ?? null],
          });
        }
        if (input.taskPatch !== undefined) {
          const taskSets: string[] = [];
          const taskArgs: Array<string | null> = [];
          if (input.taskPatch.status !== undefined) {
            if (!VALID_STATUSES.has(input.taskPatch.status)) {
              throw new Error(`无效的任务状态：${String(input.taskPatch.status)}；本次未写入。`);
            }
            taskSets.push("status = ?");
            taskArgs.push(input.taskPatch.status);
            if (input.taskPatch.status === "cancelled") {
              taskSets.push("completed_at = ?", "completed_by = ?");
              taskArgs.push(now, null);
            }
            if (input.taskPatch.status === "pending") {
              taskSets.push("completed_at = NULL", "completed_by = NULL");
            }
          }
          for (const field of ["title", "description", "boundaries"] as const) {
            const value = input.taskPatch[field];
            if (value !== undefined) {
              const trimmed = value.trim();
              if (!trimmed) throw new Error(`${field === "title" ? "标题" : field === "description" ? "描述" : "边界"}不能为空；本次未写入。`);
              taskSets.push(`${field === "title" ? "title" : field === "description" ? "description" : "boundaries"} = ?`);
              taskArgs.push(trimmed);
            }
          }
          if (input.taskPatch.blockedReason !== undefined) {
            taskSets.push("blocked_reason = ?");
            taskArgs.push(input.taskPatch.blockedReason?.trim() ? input.taskPatch.blockedReason : null);
          }
          if (taskSets.length > 0) {
            taskSets.push("updated_at = ?");
            taskArgs.push(now);
            taskArgs.push(input.taskId);
            await tx.execute({ sql: `UPDATE tasks SET ${taskSets.join(", ")} WHERE id = ?`, args: taskArgs });
          }
        }
        // V2.1 F3: a card-driven cancel / reopen of a stage member is a semantic child write —
        // the parent's flow version CAS, the downstream re-lock and the ancestor invalidation run
        // in THIS same transaction, before it commits. Card cancels fail closed while a
        // downstream stage holds in-flight work.
        if (input.taskPatch?.status === "cancelled" || input.taskPatch?.status === "pending") {
          const parentOfTask = await tx.execute({
            sql: "SELECT parent_task_id, step_id FROM tasks WHERE id = ?",
            args: [input.taskId],
          });
          const parentOfTaskRow = parentOfTask.rows[0];
          const parentId = parentOfTaskRow ? asNullableString(parentOfTaskRow.parent_task_id) : null;
          if (parentId !== null) {
            const childStepId = asNullableString(parentOfTaskRow?.step_id);
            // Cancel AND reopen both break the stage's done-ness: either refuses while a
            // downstream stage holds in-flight work (V2.1 §3.2 cancel / reopen rows).
            await this.assertNoDownstreamInFlightInTx(tx, parentId, childStepId);
            await this.coordinateParentFlowInTx(tx, {
              childTaskId: input.taskId,
              semantic: input.taskPatch.status === "cancelled" ? "cancel" : "reopen",
              expectedFlowVersion: input.expectedFlowVersion,
              now,
            });
          }
        }
        await tx.execute({ sql: insertCollaborationEventSql, args: collaborationEventArgs(event) });
        await tx.commit();
        return { outcome: "appended", event };
      } catch (error) {
        await tx.rollback().catch(() => undefined);
        throw error;
      } finally {
        tx.close();
      }
    });
  }

  /**
   * The atomic begin of one delegation: writes the `dispatch` event and takes the card's single
   * `active_job_id` slot in one transaction. A concurrent begin of the same card loses the
   * conditional update (and so rolls back whole); the same operation key replays; the same job
   * dispatched again on any card is refused by the dispatch uniqueness.
   */
  async beginCollaborationDispatch(input: BeginCollaborationDispatchInput): Promise<CollaborationAppendResult> {
    assertCollaborationPayloadInput(input.payload);
    assertCollaborationWriteKey(input.taskId, input.operationId, input.requestDigest);
    const writer = readCollaborationSubject(input.actor, "操作者", input.taskId);
    const now = input.createdAt ?? new Date().toISOString();
    return withSqliteWriteRetry(async () => {
      const tx = await this.client.transaction("write");
      try {
        const replay = await tx.execute({
          sql: "SELECT * FROM task_collaboration_events WHERE task_id = ? AND operation_id = ?",
          args: [input.taskId, input.operationId],
        });
        if (replay.rows[0]) {
          const event = rowToCollaborationEvent(replay.rows[0]);
          if (event.requestDigest !== input.requestDigest) {
            throw new Error(`协作操作 ${input.operationId} 之前以不同内容执行过；请换新的操作键，本次未写入。`);
          }
          return { outcome: "duplicate", event };
        }
        const alreadyDispatched = await tx.execute({
          sql: "SELECT id, task_id FROM task_collaboration_events WHERE partner_job_id = ? AND kind = 'dispatch' LIMIT 1",
          args: [input.jobId],
        });
        if (alreadyDispatched.rows[0]) {
          throw new Error(`伙伴作业 ${input.jobId} 已在任务 ${String(alreadyDispatched.rows[0]?.task_id)} 上派发过；不能重复派发，本次未写入。`);
        }
        const snapshot = await tx.execute({
          sql: "SELECT revision, definition_version, active_job_id FROM task_collaboration WHERE task_id = ?",
          args: [input.taskId],
        });
        const row = snapshot.rows[0];
        if (!row) throw new Error(`任务 ${input.taskId} 尚未转入协作；请先建卡，本次未写入。`);
        const currentRevision = asNumber(row.revision);
        const currentJob = asNullableString(row.active_job_id);
        if (currentJob !== null) {
          throw new Error(`任务 ${input.taskId} 已有在途委派（${currentJob}）；同一时刻只允许一份在途委派，本次未写入。`);
        }
        if (currentRevision !== input.expectedRevision) {
          throw new Error(`任务 ${input.taskId} 的协作已推进到第 ${currentRevision} 轮；请重新读取后再提交，本次未写入。`);
        }
        const event: TaskCollaborationEventRecord = {
          id: newId("tce"),
          taskId: input.taskId,
          seq: currentRevision + 1,
          definitionVersion: asNumber(row.definition_version),
          kind: "dispatch",
          actor: writer,
          createdAt: now,
          operationId: input.operationId,
          requestDigest: input.requestDigest,
          partnerJobId: input.jobId,
          relatedEventId: null,
          payload: { schemaVersion: 1, fields: input.payload.fields },
        };
        const claimed = await tx.execute({
          sql: "UPDATE task_collaboration SET active_job_id = ?, revision = revision + 1, updated_at = ? WHERE task_id = ? AND revision = ? AND active_job_id IS NULL",
          args: [input.jobId, now, input.taskId, currentRevision],
        });
        if ((claimed.rowsAffected ?? 0) !== 1) {
          throw new Error(`任务 ${input.taskId} 的委派占用已被另一入口取得；本次未写入。`);
        }
        await tx.execute({ sql: insertCollaborationEventSql, args: collaborationEventArgs(event) });
        await tx.commit();
        return { outcome: "appended", event };
      } catch (error) {
        await tx.rollback().catch(() => undefined);
        throw error;
      } finally {
        tx.close();
      }
    });
  }

  /**
   * The atomic collaboration dispatch (architecture §4, 原子登记): one transaction creates the
   * `queued` partner job (host-pre-generated id, no external session — every collaboration round
   * is a fresh session), the `dispatch` event, the card's `active_job_id` occupancy and the task
   * row's `waiting` state. Same key + same digest replays to the SAME job; a different digest
   * behind the key is refused; any failure rolls the whole transaction back, and the adapter is
   * never called from here.
   */
  async beginCollaborationDelegation(input: BeginCollaborationDelegationInput): Promise<CollaborationDelegationResult> {
    assertCollaborationPayloadInput(input.payload);
    assertCollaborationWriteKey(input.taskId, input.operationId, input.requestDigest);
    const writer = readCollaborationSubject(input.actor, "操作者", input.taskId);
    if (!input.jobId.trim()) throw new Error(`任务 ${input.taskId} 的协作派发缺少作业编号；本次未写入。`);
    const now = input.createdAt ?? new Date().toISOString();
    return withSqliteWriteRetry(async () => {
      const tx = await this.client.transaction("write");
      const readJob = async (jobId: string): Promise<PartnerJobRecord> => {
        const row = await tx.execute({ sql: "SELECT * FROM partner_jobs WHERE id = ?", args: [jobId] });
        if (!row.rows[0]) throw new Error(`协作作业 ${jobId} 登记后无法读取；请重新查询。`);
        return rowToPartnerJob(row.rows[0]!);
      };
      try {
        const replay = await tx.execute({
          sql: "SELECT * FROM task_collaboration_events WHERE task_id = ? AND operation_id = ?",
          args: [input.taskId, input.operationId],
        });
        if (replay.rows[0]) {
          const event = rowToCollaborationEvent(replay.rows[0]);
          if (event.requestDigest !== input.requestDigest) {
            throw new Error(`协作操作 ${input.operationId} 之前以不同内容执行过；请换新的操作键，本次未写入。`);
          }
          const job = event.partnerJobId === null
            ? null
            : await tx.execute({ sql: "SELECT * FROM partner_jobs WHERE id = ?", args: [event.partnerJobId] }).then((r) => r.rows[0] ? rowToPartnerJob(r.rows[0]) : null);
          if (!job) throw new Error(`协作操作 ${input.operationId} 的原作业记录缺失；请核对后重试。`);
          return { outcome: "duplicate", event, job };
        }
        const jobCollision = await tx.execute({
          sql: "SELECT id FROM partner_jobs WHERE id = ? LIMIT 1",
          args: [input.jobId],
        });
        if (jobCollision.rows.length > 0) {
          throw new Error(`作业编号 ${input.jobId} 已存在；协作派发的编号由宿主生成，请重试新编号，本次未写入。`);
        }
        const crossCard = await tx.execute({
          sql: "SELECT task_id FROM task_collaboration_events WHERE partner_job_id = ? AND kind = 'dispatch' LIMIT 1",
          args: [input.jobId],
        });
        if (crossCard.rows.length > 0) {
          throw new Error(`伙伴作业 ${input.jobId} 已在任务 ${String(crossCard.rows[0]?.task_id)} 上派发过；不能重复派发，本次未写入。`);
        }
        const snapshot = await tx.execute({
          sql: "SELECT revision, definition_version, phase, started_event_id, hold, active_job_id, roles_json FROM task_collaboration WHERE task_id = ?",
          args: [input.taskId],
        });
        const row = snapshot.rows[0];
        if (!row) throw new Error(`任务 ${input.taskId} 尚未转入协作；请先建卡，本次未写入。`);
        const currentRevision = asNumber(row.revision);
        if (asString(row.hold) !== "none") {
          throw new Error(`任务 ${input.taskId} 的协作卡处于暂停（${asString(row.hold)}）状态，不能派发；本次未写入。`);
        }
        if (asNullableString(row.started_event_id) === null) {
          throw new Error(`任务 ${input.taskId} 的协作卡尚未开始；明确开始后才能派发，本次未写入。`);
        }
        // The dispatching phase names which role may receive the job: plan work goes to the
        // planning partner, execute work to the executor, review work to the reviewing partner,
        // and a settling card dispatches nothing. The structured roles decide — never the prompt.
        const phase = asString(row.phase);
        const roles = readCollaborationRoles(asString(row.roles_json), input.taskId);
        const phaseSubject: CollaborationSubject | null =
          phase === "plan" ? roles.planner : phase === "execute" ? roles.executor : phase === "review" ? roles.reviewer : null;
        if (phase === "settle") {
          throw new Error(`任务 ${input.taskId} 已在结算阶段，不能派发新作业；本次未写入。`);
        }
        if (phaseSubject === null || phaseSubject.kind !== "partner") {
          throw new Error(`任务 ${input.taskId} 的 ${phase} 阶段没有可派发的伙伴角色；本次未写入。`);
        }
        if (phaseSubject.id !== input.job.partnerId) {
          throw new Error(`任务 ${input.taskId} 的 ${phase} 阶段应派给 ${phaseSubject.id}，而非 ${input.job.partnerId}；本次未写入。`);
        }
        const currentJob = asNullableString(row.active_job_id);
        if (currentJob !== null) {
          throw new Error(`任务 ${input.taskId} 已有在途委派（${currentJob}）；同一时刻只允许一份在途委派，本次未写入。`);
        }
        if (currentRevision !== input.expectedRevision) {
          throw new Error(`任务 ${input.taskId} 的协作已推进到第 ${currentRevision} 轮；请重新读取后再提交，本次未写入。`);
        }
        await tx.execute({
          sql: `INSERT INTO partner_jobs (
                  id, parent_thread_id, partner_id, runtime, prompt, cwd, expected_output,
                  context_refs_json, dispatch_manifest_json, external_session_id,
                  status, result_summary, artifacts_json, token_usage_json, created_at, finished_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'queued', NULL, '[]', NULL, ?, NULL)`,
          args: [
            input.jobId,
            input.job.parentThreadId,
            input.job.partnerId,
            input.job.runtime,
            input.job.prompt,
            input.job.cwd,
            input.job.expectedOutput ?? null,
            JSON.stringify(input.job.contextRefs ?? []),
            input.job.dispatchManifestJson ?? null,
            now,
          ],
        });
        const event: TaskCollaborationEventRecord = {
          id: newId("tce"),
          taskId: input.taskId,
          seq: currentRevision + 1,
          definitionVersion: asNumber(row.definition_version),
          kind: "dispatch",
          actor: writer,
          createdAt: now,
          operationId: input.operationId,
          requestDigest: input.requestDigest,
          partnerJobId: input.jobId,
          relatedEventId: null,
          payload: { schemaVersion: 1, fields: input.payload.fields },
        };
        const claimed = await tx.execute({
          sql: "UPDATE task_collaboration SET active_job_id = ?, revision = revision + 1, updated_at = ? WHERE task_id = ? AND revision = ? AND active_job_id IS NULL",
          args: [input.jobId, now, input.taskId, currentRevision],
        });
        if ((claimed.rowsAffected ?? 0) !== 1) {
          throw new Error(`任务 ${input.taskId} 的委派占用已被另一入口取得；本次未写入。`);
        }
        // Dispatch owns the waiting state for a collaboration task (Owner ruling): a card coming
        // back from blocked/input or fresh from pending all legitimately enter waiting here.
        const previousStatusRow = await tx.execute({
          sql: "SELECT status, stages_json FROM tasks WHERE id = ?",
          args: [input.taskId],
        });
        const wasFreshStart = previousStatusRow.rows[0]
          ? asString(previousStatusRow.rows[0].status) === "pending" &&
            readTaskFlowStages(previousStatusRow.rows[0].stages_json) !== null
          : false;
        const waiting = await tx.execute({
          sql: "UPDATE tasks SET status = 'waiting', updated_at = ?, blocked_reason = NULL WHERE id = ? AND status IN ('pending', 'waiting', 'blocked')",
          args: [now, input.taskId],
        });
        if ((waiting.rowsAffected ?? 0) !== 1) {
          throw new Error(`任务 ${input.taskId} 当前状态不能进入等待；请核验后再派发，本次未写入。`);
        }
        // A fresh start (pending → waiting) of a task that owns a flow opens its first eligible
        // stage; an unlock-status migration only — never a flow-version change (V2.1 F1).
        if (wasFreshStart) {
          await this.evaluateStageUnlockEligibilityInTx(tx, input.taskId, now);
        }
        await tx.execute({ sql: insertCollaborationEventSql, args: collaborationEventArgs(event) });
        const job = await readJob(input.jobId);
        await tx.commit();
        return { outcome: "appended", event, job };
      } catch (error) {
        await tx.rollback().catch(() => undefined);
        throw error;
      } finally {
        tx.close();
      }
    });
  }

  /**
   * The atomic end of one delegation: writes the `receipt` event pointing at its `dispatch` and
   * releases the card's `active_job_id` slot in one transaction. A job can be receipted once,
   * ever, across every card.
   */
  async recordCollaborationReceipt(input: RecordCollaborationReceiptInput): Promise<CollaborationAppendResult> {
    assertCollaborationPayloadInput(input.payload);
    assertCollaborationWriteKey(input.taskId, input.operationId, input.requestDigest);
    const writer = readCollaborationSubject(input.actor, "操作者", input.taskId);
    const releaseSlot = input.releaseActiveJob !== false;
    // `hold` rides on the KEPT slot; `holdAfterRelease` rides on the FREED slot. They are mutually
    // exclusive, and a bare holdReason without either is ambiguous.
    if (input.hold !== undefined && input.holdAfterRelease !== undefined) {
      throw new Error("hold 与 holdAfterRelease 不能同时给出；本次未写入。");
    }
    if (input.holdAfterRelease !== undefined && !releaseSlot) {
      throw new Error("holdAfterRelease 只能与释放占用的回执同事务写入；本次未写入。");
    }
    if (releaseSlot && input.holdAfterRelease === undefined && (input.hold !== undefined || input.holdReason !== undefined)) {
      throw new Error("hold 只能与保留占用的回执（releaseActiveJob: false）或 holdAfterRelease 同事务写入；本次未写入。");
    }
    if (input.hold !== undefined) {
      if (!COLLABORATION_HOLDS.has(input.hold)) {
        throw new Error(`无效的暂停原因：${String(input.hold)}；本次未写入。`);
      }
    }
    const now = input.createdAt ?? new Date().toISOString();
    return withSqliteWriteRetry(async () => {
      const tx = await this.client.transaction("write");
      try {
        const replay = await tx.execute({
          sql: "SELECT * FROM task_collaboration_events WHERE task_id = ? AND operation_id = ?",
          args: [input.taskId, input.operationId],
        });
        if (replay.rows[0]) {
          const event = rowToCollaborationEvent(replay.rows[0]);
          if (event.requestDigest !== input.requestDigest) {
            throw new Error(`协作操作 ${input.operationId} 之前以不同内容执行过；请换新的操作键，本次未写入。`);
          }
          return { outcome: "duplicate", event };
        }
        const dispatched = await tx.execute({
          sql: "SELECT id, kind, partner_job_id FROM task_collaboration_events WHERE id = ? AND task_id = ?",
          args: [input.relatedEventId, input.taskId],
        });
        const dispatchRow = dispatched.rows[0];
        if (!dispatchRow || asString(dispatchRow.kind) !== "dispatch" || asString(dispatchRow.partner_job_id) !== input.jobId) {
          throw new Error(`回执必须指向同一任务、同一作业（${input.jobId}）的派发事件；本次未写入。`);
        }
        const existingReceipt = await tx.execute({
          sql: "SELECT id, operation_id FROM task_collaboration_events WHERE partner_job_id = ? AND kind = 'receipt' LIMIT 1",
          args: [input.jobId],
        });
        if (existingReceipt.rows[0] && asString(existingReceipt.rows[0]?.operation_id) !== input.operationId) {
          throw new Error(`伙伴作业 ${input.jobId} 已登记过回执（${String(existingReceipt.rows[0]?.id)}）；不能重复登记，本次未写入。`);
        }
        const snapshot = await tx.execute({
          sql: "SELECT revision, definition_version, active_job_id FROM task_collaboration WHERE task_id = ?",
          args: [input.taskId],
        });
        const row = snapshot.rows[0];
        if (!row) throw new Error(`任务 ${input.taskId} 尚未转入协作；请先建卡，本次未写入。`);
        const currentRevision = asNumber(row.revision);
        const currentJob = asNullableString(row.active_job_id);
        if (currentJob !== input.jobId) {
          throw new Error(`任务 ${input.taskId} 的在途委派不是 ${input.jobId}（当前：${currentJob ?? "无"}）；本次未写入。`);
        }
        if (currentRevision !== input.expectedRevision) {
          throw new Error(`任务 ${input.taskId} 的协作已推进到第 ${currentRevision} 轮；请重新读取后再提交，本次未写入。`);
        }
        const event: TaskCollaborationEventRecord = {
          id: newId("tce"),
          taskId: input.taskId,
          seq: currentRevision + 1,
          definitionVersion: asNumber(row.definition_version),
          kind: "receipt",
          actor: writer,
          createdAt: now,
          operationId: input.operationId,
          requestDigest: input.requestDigest,
          partnerJobId: input.jobId,
          relatedEventId: input.relatedEventId,
          payload: { schemaVersion: 1, fields: input.payload.fields },
        };
        const setClauses = ["revision = revision + 1", "updated_at = ?"];
        const updateArgs: Array<string | number | null> = [now];
        if (releaseSlot) {
          setClauses.push("active_job_id = NULL");
          // A hold that takes effect on the FREED slot (failed/needs-user parks the card on input
          // without keeping the directory lock).
          if (input.holdAfterRelease !== undefined) {
            if (!COLLABORATION_HOLDS.has(input.holdAfterRelease)) {
              throw new Error(`无效的暂停原因：${String(input.holdAfterRelease)}；本次未写入。`);
            }
            setClauses.push("hold = ?");
            updateArgs.push(input.holdAfterRelease);
            if (input.holdReason !== undefined) {
              setClauses.push("hold_reason = ?");
              updateArgs.push(input.holdReason?.trim() ? input.holdReason : null);
            }
          }
        } else {
          // The slot stays with the job; the hold records why the card is not advancing.
          if (input.hold !== undefined) {
            setClauses.push("hold = ?");
            updateArgs.push(input.hold);
          }
          if (input.holdReason !== undefined) {
            setClauses.push("hold_reason = ?");
            updateArgs.push(input.holdReason?.trim() ? input.holdReason : null);
          }
        }
        updateArgs.push(input.taskId, currentRevision, input.jobId);
        const released = await tx.execute({
          sql: `UPDATE task_collaboration SET ${setClauses.join(", ")} WHERE task_id = ? AND revision = ? AND active_job_id = ?`,
          args: updateArgs,
        });
        if ((released.rowsAffected ?? 0) !== 1) {
          throw new Error(`任务 ${input.taskId} 的委派占用已变化；请重新读取后再提交，本次未写入。`);
        }
        if (input.taskPatch !== undefined) {
          const taskSets: string[] = [];
          const taskArgs: Array<string | null> = [];
          if (input.taskPatch.status !== undefined) {
            if (!VALID_STATUSES.has(input.taskPatch.status)) {
              throw new Error(`无效的任务状态：${String(input.taskPatch.status)}；本次未写入。`);
            }
            taskSets.push("status = ?");
            taskArgs.push(input.taskPatch.status);
          }
          if (input.taskPatch.blockedReason !== undefined) {
            taskSets.push("blocked_reason = ?");
            taskArgs.push(input.taskPatch.blockedReason?.trim() ? input.taskPatch.blockedReason : null);
          }
          if (input.taskPatch.status === "pending" || input.taskPatch.status === "blocked") {
            taskSets.push("next_action = COALESCE(?, next_action)");
            taskArgs.push(null);
          }
          if (taskSets.length > 0) {
            taskSets.push("updated_at = ?");
            taskArgs.push(now);
            taskArgs.push(input.taskId);
            const taskWrite = await tx.execute({
              sql: `UPDATE tasks SET ${taskSets.join(", ")} WHERE id = ?`,
              args: taskArgs,
            });
            if ((taskWrite.rowsAffected ?? 0) !== 1) {
              throw new Error(`任务 ${input.taskId} 行不存在；本次未写入。`);
            }
          }
        }
        await tx.execute({ sql: insertCollaborationEventSql, args: collaborationEventArgs(event) });
        await tx.commit();
        return { outcome: "appended", event };
      } catch (error) {
        await tx.rollback().catch(() => undefined);
        throw error;
      } finally {
        tx.close();
      }
    });
  }

  /**
   * The only door that finishes a collaborated task. One transaction verifies the card's own
   * state (no hold, no in-flight job, a delivery of the current definition), then branches:
   * a card WITH a reviewer also needs the verdict chain — issued by that reviewer, bound to the
   * current delivery, covering every criterion; a reviewer-less card (V2.1 免验收) settles
   * direct-no-review on a real, successful partner receipt instead. Every child outcome must be
   * done (a cancelled one is not a pass); the closing event and the Task row land together.
   */
  async settleCollaboration(input: SettleCollaborationInput): Promise<CollaborationSettleResult> {
    assertCollaborationPayloadInput(input.payload);
    assertCollaborationWriteKey(input.taskId, input.operationId, input.requestDigest);
    const writer = readCollaborationSubject(input.actor, "操作者", input.taskId);
    const note = input.completedNote.trim();
    if (!note) throw new Error(`任务 ${input.taskId} 的结算需要具体完成说明；本次未写入。`);
    const now = input.createdAt ?? new Date().toISOString();
    return withSqliteWriteRetry(async () => {
      const tx = await this.client.transaction("write");
      try {
        const replay = await tx.execute({
          sql: "SELECT * FROM task_collaboration_events WHERE task_id = ? AND operation_id = ?",
          args: [input.taskId, input.operationId],
        });
        const readTask = async (): Promise<TaskRecord> => {
          const row = await tx.execute({ sql: "SELECT * FROM tasks WHERE id = ?", args: [input.taskId] });
          if (!row.rows[0]) throw new Error(`任务 ${input.taskId} 不存在。`);
          return rowToTask(row.rows[0]!);
        };
        if (replay.rows[0]) {
          const event = rowToCollaborationEvent(replay.rows[0]);
          if (event.requestDigest !== input.requestDigest) {
            throw new Error(`协作操作 ${input.operationId} 之前以不同内容执行过；请换新的操作键，本次未写入。`);
          }
          return { outcome: "duplicate", event, task: await readTask() };
        }
        const snapshot = await tx.execute({
          sql: `SELECT revision, definition_version, hold, active_job_id, delivery_event_id,
                       verdict_event_id, roles_json, criteria_json
                FROM task_collaboration WHERE task_id = ?`,
          args: [input.taskId],
        });
        const row = snapshot.rows[0];
        if (!row) throw new Error(`任务 ${input.taskId} 尚未转入协作；请先建卡，本次未写入。`);
        const currentRevision = asNumber(row.revision);
        if (currentRevision !== input.expectedRevision) {
          throw new Error(`任务 ${input.taskId} 的协作已推进到第 ${currentRevision} 轮；请重新读取后再提交，本次未写入。`);
        }
        if (asString(row.hold) !== "none") {
          throw new Error(`任务 ${input.taskId} 的协作卡处于暂停（${asString(row.hold)}）状态，不能结算；本次未写入。`);
        }
        if (asNullableString(row.active_job_id) !== null) {
          throw new Error(`任务 ${input.taskId} 仍有在途委派（${String(row.active_job_id)}），不能结算；本次未写入。`);
        }
        const deliveryEventId = asNullableString(row.delivery_event_id);
        const verdictEventId = asNullableString(row.verdict_event_id);
        if (!deliveryEventId) throw new Error(`任务 ${input.taskId} 还没有有效交付，不能结算；本次未写入。`);
        const roles = readCollaborationRoles(asString(row.roles_json), input.taskId);
        const criteria = readCollaborationCriteria(asString(row.criteria_json), input.taskId);
        const currentDefinitionVersion = asNumber(row.definition_version);
        // The delivery pointer must name a real delivery of THIS definition version.
        const deliveryRows = await tx.execute({
          sql: "SELECT kind, definition_version FROM task_collaboration_events WHERE id = ? AND task_id = ?",
          args: [deliveryEventId, input.taskId],
        });
        const delivery = deliveryRows.rows[0];
        if (!delivery || asString(delivery.kind) !== "delivery") {
          throw new Error(`任务 ${input.taskId} 的交付指针指向的不是交付事件；请重新核对，本次未写入。`);
        }
        if (asNumber(delivery.definition_version) !== currentDefinitionVersion) {
          throw new Error(`任务 ${input.taskId} 的交付事件属于旧定义版本（事件 ${asNumber(delivery.definition_version)}，当前 ${currentDefinitionVersion}）；请重新交付，本次未写入。`);
        }
        // V2.1 §2: `reviewer: null` is the 免验收 mode — it settles through the direct-no-review
        // branch below. No reviewer means no verdict may ever exist (a forged one fails closed),
        // and a partner executor's delivery must ride a real, successful receipt. The cards WITH a
        // reviewer keep every C05 verdict judgment unchanged, in the same order as before. The
        // receipt gate runs AFTER the delivery-pointer checks so a broken pointer reports itself.
        if (roles.reviewer === null) {
          if (verdictEventId) {
            throw new Error(`任务 ${input.taskId} 未安排独立验收者，不应存在验收结论（${verdictEventId}）；请先核对该卡数据，本次未写入。`);
          }
          await this.assertDirectNoReviewReceipt(tx, input.taskId, deliveryEventId, roles);
        }
        if (roles.reviewer !== null) {
          if (!verdictEventId) throw new Error(`任务 ${input.taskId} 还没有验收结论，不能结算；本次未写入。`);
          const verdictRows = await tx.execute({
            sql: "SELECT kind, definition_version, related_event_id, actor_json, payload_json FROM task_collaboration_events WHERE id = ? AND task_id = ?",
            args: [verdictEventId, input.taskId],
          });
          const verdict = verdictRows.rows[0];
          if (!verdict || asString(verdict.kind) !== "verdict") {
            throw new Error(`任务 ${input.taskId} 的验收指针指向的不是验收事件；请重新核对，本次未写入。`);
          }
          if (asNumber(verdict.definition_version) !== currentDefinitionVersion) {
            throw new Error(`任务 ${input.taskId} 的验收结论属于旧定义版本（事件 ${asNumber(verdict.definition_version)}，当前 ${currentDefinitionVersion}）；请重新验收，本次未写入。`);
          }
          if (asString(verdict.related_event_id) !== deliveryEventId) {
            throw new Error(`任务 ${input.taskId} 的验收结论没有指向本次交付事件；请重新验收，本次未写入。`);
          }
          const verdictActor = readCollaborationActorJson(asString(verdict.actor_json), "验收事件的操作者", input.taskId);
          if (verdictActor.kind !== roles.reviewer.kind || verdictActor.id !== roles.reviewer.id) {
            throw new Error(`验收结论的出具者（${verdictActor.kind}:${verdictActor.id}）不是本卡指定的验收者（${roles.reviewer.kind}:${roles.reviewer.id}）；本次未写入。`);
          }
          if (roles.reviewer.sourceFingerprint !== undefined &&
            (verdictActor.sourceFingerprint === undefined || verdictActor.sourceFingerprint !== roles.reviewer.sourceFingerprint)) {
            throw new Error("验收结论的出具者来源身份与指定验收者不符；别名不得替代独立验收，本次未写入。");
          }
          const verdictPayload = parseCollaborationPayloadJson(asString(verdict.payload_json), input.taskId, verdictEventId);
          if (verdictPayload.schemaVersion !== 1) {
            throw new Error(`任务 ${input.taskId} 的验收结论版本不受支持；本次未写入。`);
          }
          assertVerdictCoversCriteria(verdictPayload.fields, criteria, input.taskId);
        }
        const openChildren = await tx.execute({
          sql: "SELECT COUNT(*) AS open FROM tasks WHERE parent_task_id = ? AND status <> 'done'",
          args: [input.taskId],
        });
        const openCount = asNumber(openChildren.rows[0]?.open);
        if (openCount > 0) {
          throw new Error(`任务 ${input.taskId} 还有 ${openCount} 个子成果未完成（取消不算通过）；请先处理，本次未写入。`);
        }
        // 免验收结算的 close 事件锚定当前交付并显式标记结算模式（V2.1 §2 第 9 项）；
        // 有验收者的卡沿用 C05 行为：close 指向验收结论，载荷原样。
        const closeRelatedEventId = roles.reviewer === null ? deliveryEventId : verdictEventId;
        const closePayloadFields = roles.reviewer === null
          ? directNoReviewSettlementFields(input.payload.fields)
          : input.payload.fields;
        const event: TaskCollaborationEventRecord = {
          id: newId("tce"),
          taskId: input.taskId,
          seq: currentRevision + 1,
          definitionVersion: asNumber(row.definition_version),
          kind: "close",
          actor: writer,
          createdAt: now,
          operationId: input.operationId,
          requestDigest: input.requestDigest,
          partnerJobId: null,
          relatedEventId: closeRelatedEventId,
          payload: { schemaVersion: 1, fields: closePayloadFields },
        };
        const claimed = await tx.execute({
          sql: `UPDATE task_collaboration SET phase = 'settle', revision = revision + 1, updated_at = ?
                WHERE task_id = ? AND revision = ?`,
          args: [now, input.taskId, currentRevision],
        });
        if ((claimed.rowsAffected ?? 0) !== 1) {
          throw new Error(`任务 ${input.taskId} 的协作版本已变化；请重新读取后再提交，本次未写入。`);
        }
        // The settle's live-run guard closes the TOCTOU window of the service-layer pre-check
        // (W00 旁路必修项 5): a run that started between the pre-check and this transaction
        // refuses the completion write here, inside the same transaction.
        const finished = await tx.execute({
          sql: `UPDATE tasks SET status = 'done', completed_at = ?, completed_by = 'agent',
                  completion_note = ?, updated_at = ?, blocked_reason = NULL, next_action = NULL
                WHERE id = ? AND status NOT IN ('done', 'cancelled')
                  AND NOT EXISTS (SELECT 1 FROM run_telemetry WHERE task_id = ? AND status = 'running')`,
          args: [now, note, now, input.taskId, input.taskId],
        });
        if ((finished.rowsAffected ?? 0) !== 1) {
          const liveRun = await tx.execute({
            sql: "SELECT COUNT(*) AS live FROM run_telemetry WHERE task_id = ? AND status = 'running'",
            args: [input.taskId],
          });
          if (asNumber(liveRun.rows[0]?.live) > 0) {
            throw new Error(`任务 ${input.taskId} 正被一次执行持有；请先停止或等待执行结束，再结算；本次未写入。`);
          }
          throw new Error(`任务 ${input.taskId} 已是终态，不能结算；本次未写入。`);
        }
        // V2.1 §2 第 7 项 / F3: a settled stage member completes under the same parent-coordination
        // transaction — flow-version CAS, stage eligibility (the next stage's pending_wake) and
        // parent state, all before this transaction commits.
        const parentOfSettled = await tx.execute({
          sql: "SELECT parent_task_id FROM tasks WHERE id = ?",
          args: [input.taskId],
        });
        const settledParentId = parentOfSettled.rows[0] ? asNullableString(parentOfSettled.rows[0].parent_task_id) : null;
        if (settledParentId !== null) {
          await this.coordinateParentFlowInTx(tx, {
            childTaskId: input.taskId,
            semantic: "complete",
            expectedFlowVersion: input.expectedFlowVersion,
            now,
          });
        }
        await tx.execute({ sql: insertCollaborationEventSql, args: collaborationEventArgs(event) });
        const settledTask = await readTask();
        await tx.commit();
        return { outcome: "appended", event, task: settledTask };
      } catch (error) {
        await tx.rollback().catch(() => undefined);
        throw error;
      } finally {
        tx.close();
      }
    });
  }

  /**
   * 免验收结算的回执核对（V2.1 §2 第 5 项，同一结算事务内执行）：伙伴执行者的交付必须锚定
   * 在一个真实登记过回执（`operation_id = receipt:<jobId>`）、终态为真实成功（completed）且
   * 没有待核对标记（无 reconciliation_required 未知信号）的伙伴作业上——免验收绝不跳过回执
   * 核对。作业按「当前交付事件之前、派给当前执行者的最近一次派发」确定（改派后旧执行者或
   * 历史验收派发不能顶替当前执行者的作业）；agent/user 执行者没有伙伴作业可核，直接放行
   * （回执之外的门禁照常核验）。
   */
  private async assertDirectNoReviewReceipt(
    tx: Transaction,
    taskId: string,
    deliveryEventId: string,
    roles: CollaborationRoles,
  ): Promise<void> {
    if (roles.executor.kind !== "partner") return;
    const deliverySeqRow = await tx.execute({
      sql: "SELECT seq FROM task_collaboration_events WHERE id = ? AND task_id = ?",
      args: [deliveryEventId, taskId],
    });
    const deliverySeq = deliverySeqRow.rows[0] ? asNumber(deliverySeqRow.rows[0].seq) : -1;
    const dispatchRows = await tx.execute({
      sql: `SELECT e.partner_job_id FROM task_collaboration_events e
            JOIN partner_jobs j ON j.id = e.partner_job_id
            WHERE e.task_id = ? AND e.kind = 'dispatch' AND e.seq < ? AND j.partner_id = ?
            ORDER BY e.seq DESC LIMIT 1`,
      args: [taskId, deliverySeq, roles.executor.id],
    });
    const jobId = dispatchRows.rows[0] ? asNullableString(dispatchRows.rows[0].partner_job_id) : null;
    if (!jobId) {
      throw new Error(`任务 ${taskId} 的执行者 ${roles.executor.id} 在当前交付之前没有已派发的伙伴作业；免验收结算必须核对该执行者的作业回执，本次未写入。`);
    }
    const receiptRow = await tx.execute({
      sql: "SELECT id FROM task_collaboration_events WHERE task_id = ? AND kind = 'receipt' AND partner_job_id = ? AND operation_id = ? LIMIT 1",
      args: [taskId, jobId, `receipt:${jobId}`],
    });
    if (!receiptRow.rows[0]) {
      throw new Error(`任务 ${taskId} 的伙伴作业 ${jobId} 没有真实回执；免验收结算不跳过回执核对，本次未写入。`);
    }
    const jobRow = await tx.execute({
      sql: "SELECT status FROM partner_jobs WHERE id = ?",
      args: [jobId],
    });
    const jobStatus = jobRow.rows[0] ? asString(jobRow.rows[0].status) : "";
    if (jobStatus !== "completed") {
      throw new Error(`任务 ${taskId} 的伙伴作业 ${jobId} 终态为「${jobStatus || "未知"}」，不是真实成功；免验收结算拒绝，本次未写入。`);
    }
    const unknownRow = await tx.execute({
      sql: "SELECT 1 AS present FROM partner_job_events WHERE job_id = ? AND event_type = 'reconciliation_required' LIMIT 1",
      args: [jobId],
    });
    if (unknownRow.rows.length > 0) {
      throw new Error(`任务 ${taskId} 的伙伴作业 ${jobId} 最终结果未知（存在待核对标记）；请先核对，免验收结算拒绝，本次未写入。`);
    }
  }

  /**
   * Archives a receipt without touching any pointer: for a late arrival (the card already moved
   * on) or a paused card, the outcome is recorded so the history is complete, but nothing is
   * advanced, released or overwritten. Still one transaction and one revision bump.
   */
  async archiveCollaborationReceipt(input: {
    readonly taskId: string;
    readonly jobId: string;
    readonly relatedEventId: string;
    readonly actor: CollaborationSubject;
    readonly operationId: string;
    readonly requestDigest: string;
    readonly payload: CollaborationEventPayloadInput;
    readonly createdAt?: string;
  }): Promise<CollaborationAppendResult> {
    assertCollaborationPayloadInput(input.payload);
    assertCollaborationWriteKey(input.taskId, input.operationId, input.requestDigest);
    const writer = readCollaborationSubject(input.actor, "操作者", input.taskId);
    const now = input.createdAt ?? new Date().toISOString();
    return withSqliteWriteRetry(async () => {
      const tx = await this.client.transaction("write");
      try {
        const replay = await tx.execute({
          sql: "SELECT * FROM task_collaboration_events WHERE task_id = ? AND operation_id = ?",
          args: [input.taskId, input.operationId],
        });
        if (replay.rows[0]) {
          const event = rowToCollaborationEvent(replay.rows[0]);
          if (event.requestDigest !== input.requestDigest) {
            throw new Error(`协作操作 ${input.operationId} 之前以不同内容执行过；请换新的操作键，本次未写入。`);
          }
          return { outcome: "duplicate", event };
        }
        const dispatched = await tx.execute({
          sql: "SELECT id, kind, partner_job_id FROM task_collaboration_events WHERE id = ? AND task_id = ?",
          args: [input.relatedEventId, input.taskId],
        });
        const dispatchRow = dispatched.rows[0];
        if (!dispatchRow || asString(dispatchRow.kind) !== "dispatch" || asString(dispatchRow.partner_job_id) !== input.jobId) {
          throw new Error(`回执必须指向同一任务、同一作业（${input.jobId}）的派发事件；本次未写入。`);
        }
        const existingReceipt = await tx.execute({
          sql: "SELECT id, operation_id FROM task_collaboration_events WHERE partner_job_id = ? AND kind = 'receipt' LIMIT 1",
          args: [input.jobId],
        });
        if (existingReceipt.rows[0] && asString(existingReceipt.rows[0]?.operation_id) !== input.operationId) {
          throw new Error(`伙伴作业 ${input.jobId} 已登记过回执（${String(existingReceipt.rows[0]?.id)}）；不能重复登记，本次未写入。`);
        }
        const snapshot = await tx.execute({
          sql: "SELECT revision, definition_version FROM task_collaboration WHERE task_id = ?",
          args: [input.taskId],
        });
        const row = snapshot.rows[0];
        if (!row) throw new Error(`任务 ${input.taskId} 尚未转入协作；请先建卡，本次未写入。`);
        const currentRevision = asNumber(row.revision);
        const event: TaskCollaborationEventRecord = {
          id: newId("tce"),
          taskId: input.taskId,
          seq: currentRevision + 1,
          definitionVersion: asNumber(row.definition_version),
          kind: "receipt",
          actor: writer,
          createdAt: now,
          operationId: input.operationId,
          requestDigest: input.requestDigest,
          partnerJobId: input.jobId,
          relatedEventId: input.relatedEventId,
          payload: { schemaVersion: 1, fields: input.payload.fields },
        };
        const claimed = await tx.execute({
          sql: "UPDATE task_collaboration SET revision = revision + 1, updated_at = ? WHERE task_id = ? AND revision = ?",
          args: [now, input.taskId, currentRevision],
        });
        if ((claimed.rowsAffected ?? 0) !== 1) {
          throw new Error(`任务 ${input.taskId} 的协作版本已变化；请重新读取后再提交，本次未写入。`);
        }
        await tx.execute({ sql: insertCollaborationEventSql, args: collaborationEventArgs(event) });
        await tx.commit();
        return { outcome: "appended", event };
      } catch (error) {
        await tx.rollback().catch(() => undefined);
        throw error;
      } finally {
        tx.close();
      }
    });
  }

  /**
   * Explicitly resolves a `hold = 'reconcile'` collaboration card after the caller verified the
   * external execution outcome. Atomically records the `reconcile` resolution event, clears `hold`,
   * `hold_reason`, and `active_job_id`, transitions a still-active stuck `partner_jobs` row to
   * `cancelled`, and moves a `blocked`/`waiting` task row back to `pending`. Idempotent by
   * `(task_id, operation_id)`.
   */
  async resolveCollaborationReconcile(
    input: ResolveCollaborationReconcileInput,
  ): Promise<CollaborationReconcileResult> {
    assertCollaborationPayloadInput(input.payload);
    assertCollaborationWriteKey(input.taskId, input.operationId, input.requestDigest);
    const writer = readCollaborationSubject(input.actor, "操作者", input.taskId);
    const now = input.createdAt ?? new Date().toISOString();
    return withSqliteWriteRetry(async () => {
      const tx = await this.client.transaction("write");
      try {
        const replay = await tx.execute({
          sql: "SELECT * FROM task_collaboration_events WHERE task_id = ? AND operation_id = ?",
          args: [input.taskId, input.operationId],
        });
        if (replay.rows[0]) {
          const event = rowToCollaborationEvent(replay.rows[0]);
          if (event.requestDigest !== input.requestDigest) {
            throw new Error(`协作操作 ${input.operationId} 之前以不同内容执行过；请换新的操作键，本次未写入。`);
          }
          return { outcome: "duplicate", event, releasedJobId: event.partnerJobId };
        }
        const snapshot = await tx.execute({
          sql: "SELECT revision, definition_version, hold, active_job_id FROM task_collaboration WHERE task_id = ?",
          args: [input.taskId],
        });
        const row = snapshot.rows[0];
        if (!row) throw new Error(`任务 ${input.taskId} 尚未转入协作；请先建卡，本次未写入。`);
        const currentRevision = asNumber(row.revision);
        if (currentRevision !== input.expectedRevision) {
          throw new Error(`任务 ${input.taskId} 的协作已推进到第 ${currentRevision} 轮；请重新读取后再提交，本次未写入。`);
        }
        const currentHold = asString(row.hold);
        if (currentHold !== "reconcile") {
          throw new Error(`任务 ${input.taskId} 当前不处于待核对（reconcile）状态（当前：${currentHold}）；无需核对解除，本次未写入。`);
        }
        const activeJobId = asNullableString(row.active_job_id);
        const eventId = newId("tce");
        const event: TaskCollaborationEventRecord = {
          id: eventId,
          taskId: input.taskId,
          seq: currentRevision + 1,
          definitionVersion: asNumber(row.definition_version),
          kind: "reconcile",
          actor: writer,
          createdAt: now,
          operationId: input.operationId,
          requestDigest: input.requestDigest,
          partnerJobId: activeJobId,
          relatedEventId: null,
          payload: { schemaVersion: 1, fields: input.payload.fields },
        };
        const updated = await tx.execute({
          sql: `UPDATE task_collaboration
                SET hold = 'none', hold_reason = NULL, active_job_id = NULL, revision = revision + 1, updated_at = ?
                WHERE task_id = ? AND revision = ? AND hold = 'reconcile'`,
          args: [now, input.taskId, currentRevision],
        });
        if ((updated.rowsAffected ?? 0) !== 1) {
          throw new Error(`任务 ${input.taskId} 的协作版本已变化；请重新读取后再提交，本次未写入。`);
        }
        await tx.execute({
          sql: `UPDATE tasks
                SET status = CASE WHEN status IN ('blocked', 'waiting') THEN 'pending' ELSE status END,
                    blocked_reason = NULL,
                    updated_at = ?
                WHERE id = ? AND status NOT IN ('done', 'cancelled')`,
          args: [now, input.taskId],
        });
        if (activeJobId !== null) {
          const note = input.reason?.trim()
            ? `已人工核对并解除待核对占用：${input.reason.trim()}`
            : "已确认核对结果并解除待核对占用。";
          await tx.execute({
            sql: `UPDATE partner_jobs
                  SET status = 'cancelled',
                      result_summary = CASE WHEN result_summary IS NULL OR result_summary = '' THEN ? ELSE result_summary END,
                      finished_at = COALESCE(finished_at, ?)
                  WHERE id = ? AND status IN ('queued', 'running')`,
            args: [note, now, activeJobId],
          });
        }
        await tx.execute({ sql: insertCollaborationEventSql, args: collaborationEventArgs(event) });
        await tx.commit();
        return { outcome: "appended", event, releasedJobId: activeJobId };
      } catch (error) {
        await tx.rollback().catch(() => undefined);
        throw error;
      } finally {
        tx.close();
      }
    });
  }

  /** Structured unknown-outcome check for the reconciliation paths — never a summary parse. */
  async hasPartnerJobEvent(jobId: string, eventType: string): Promise<boolean> {
    const res = await this.client.execute({
      sql: "SELECT 1 AS present FROM partner_job_events WHERE job_id = ? AND event_type = ? LIMIT 1",
      args: [jobId, eventType],
    });
    return res.rows.length > 0;
  }

  /** The full partner-job row (the collaboration reconciler reads its artifacts and summary). */
  async getPartnerJobRecord(jobId: string): Promise<PartnerJobRecord | null> {
    const res = await this.client.execute({ sql: "SELECT * FROM partner_jobs WHERE id = ?", args: [jobId] });
    return res.rows[0] ? rowToPartnerJob(res.rows[0]) : null;
  }

  /** Dispatched jobs still queued or running: the recovery scan's occupancy list — and, with the
   * card's executor identity, the workbench's partner live states (V2.1 F4: only REAL jobs count;
   * a stage's unlock state is never consulted). LEFT JOIN on purpose: a dispatch whose card row is
   * gone (backup-restore orphan shape) must stay in the recovery scan, not silently drop out —
   * live states just skips it (no executor to name). */
  async listActiveCollaborationJobs(): Promise<readonly {
    readonly jobId: string;
    readonly taskId: string;
    readonly partnerId: string;
    readonly status: string;
    readonly executorJson: string | null;
  }[]> {
    const res = await this.client.execute(
      `SELECT e.partner_job_id AS job_id, e.task_id, p.partner_id, p.status, c.roles_json
       FROM task_collaboration_events e
       JOIN partner_jobs p ON p.id = e.partner_job_id
       LEFT JOIN task_collaboration c ON c.task_id = e.task_id
       WHERE e.kind = 'dispatch' AND e.partner_job_id IS NOT NULL AND p.status IN ('queued', 'running')`,
    );
    return res.rows.map((row) => ({
      jobId: asString(row.job_id),
      taskId: asString(row.task_id),
      partnerId: asString(row.partner_id),
      status: asString(row.status),
      executorJson: asNullableString(row.roles_json),
    }));
  }

  /** Terminal dispatched jobs whose receipt event has not been written yet: the recovery scan's
   * backlog (shutdown-suppressed callbacks, timeout-written cancellations, missing receipts). */
  async listUnreceivedCollaborationJobs(): Promise<readonly { readonly jobId: string; readonly taskId: string }[]> {
    const res = await this.client.execute(
      `SELECT e.partner_job_id AS job_id, e.task_id
       FROM task_collaboration_events e
       JOIN partner_jobs p ON p.id = e.partner_job_id
       WHERE e.kind = 'dispatch' AND e.partner_job_id IS NOT NULL
         AND p.status IN ('completed', 'failed', 'cancelled', 'needs_user')
         AND NOT EXISTS (
           SELECT 1 FROM task_collaboration_events r
           WHERE r.task_id = e.task_id AND r.kind = 'receipt' AND r.partner_job_id = e.partner_job_id
         )`,
    );
    return res.rows.map((row) => ({ jobId: asString(row.job_id), taskId: asString(row.task_id) }));
  }

  /**
   * Deletes a whole card — its history first, then the snapshot — in one transaction, so a torn
   * card (events without a snapshot) can never exist between the two statements.
   */
  async removeCollaborationCard(taskId: string): Promise<boolean> {
    return withSqliteWriteRetry(async () => {
      const tx = await this.client.transaction("write");
      try {
        await tx.execute({ sql: "DELETE FROM task_collaboration_events WHERE task_id = ?", args: [taskId] });
        const res = await tx.execute({ sql: "DELETE FROM task_collaboration WHERE task_id = ?", args: [taskId] });
        await tx.commit();
        return (res.rowsAffected ?? 0) > 0;
      } catch (error) {
        await tx.rollback().catch(() => undefined);
        throw error;
      } finally {
        tx.close();
      }
    });
  }

  /** The logical-reference health check the backup restore and the deletion rules rely on. */
  async findCollaborationOrphans(): Promise<CollaborationOrphans> {
    const eventsRes = await this.client.execute(
      "SELECT DISTINCT task_id FROM task_collaboration_events WHERE task_id NOT IN (SELECT task_id FROM task_collaboration) LIMIT 20",
    );
    const snapshotsRes = await this.client.execute(
      "SELECT task_id FROM task_collaboration WHERE task_id NOT IN (SELECT id FROM tasks) LIMIT 20",
    );
    return {
      eventsWithoutSnapshot: eventsRes.rows.map((row) => asString(row.task_id)),
      snapshotsWithoutTask: snapshotsRes.rows.map((row) => asString(row.task_id)),
    };
  }

  // -------------------------------------------------------------------------
  // v21: Manual execution order (`sort_order`), peer dependencies (`blocked_by`),
  // and durable schedule / dependency auto-trigger transitions.
  // -------------------------------------------------------------------------

  /** Persists explicit manual order (`1000, 2000, ...`) for an ordered slice of task IDs in one write tx. */
  async reorderTasks(orderedIds: readonly string[]): Promise<void> {
    const unique = [...new Set(orderedIds.map((id) => id.trim()).filter(Boolean))];
    if (unique.length === 0) return;
    await withSqliteWriteRetry(async () => {
      const tx = await this.client.transaction("write");
      try {
        for (let idx = 0; idx < unique.length; idx += 1) {
          await tx.execute({
            sql: "UPDATE tasks SET sort_order = ? WHERE id = ?",
            args: [(idx + 1) * 1000, unique[idx]!],
          });
        }
        await tx.commit();
      } catch (error) {
        await tx.rollback().catch(() => undefined);
        throw error;
      } finally {
        tx.close();
      }
    });
  }

  /** Moves one task ahead of every other task in the manual queue. */
  async moveTaskToTop(taskId: string): Promise<void> {
    await withSqliteWriteRetry(async () => {
      const tx = await this.client.transaction("write");
      try {
        const minRes = await tx.execute({
          sql: "SELECT MIN(sort_order) AS min_order FROM tasks WHERE id <> ?",
          args: [taskId],
        });
        const minOrder = minRes.rows[0]?.min_order !== null && minRes.rows[0]?.min_order !== undefined
          ? asNumber(minRes.rows[0].min_order, 0)
          : 0;
        await tx.execute({
          sql: "UPDATE tasks SET sort_order = ? WHERE id = ?",
          args: [minOrder - 1000, taskId],
        });
        await tx.commit();
      } catch (error) {
        await tx.rollback().catch(() => undefined);
        throw error;
      } finally {
        tx.close();
      }
    });
  }

  /** Direct upstream dependencies (`blocked by`) of one task. */
  async listDependenciesOf(taskId: string): Promise<readonly TaskDependencySummary[]> {
    const res = await this.client.execute({
      sql: `SELECT t.id, t.title, t.status, t.priority
            FROM task_dependencies td
            JOIN tasks t ON t.id = td.depends_on_task_id
            WHERE td.task_id = ?
            ORDER BY t.priority ASC, t.sort_order ASC, t.created_at ASC`,
      args: [taskId],
    });
    return res.rows.map((row) => ({
      id: asString(row.id),
      title: asString(row.title),
      status: (VALID_STATUSES.has(asString(row.status)) ? asString(row.status) : "pending") as TaskStatus,
      priority: Math.max(1, Math.min(3, Math.floor(asNumber(row.priority, 2)))),
    }));
  }

  /** Direct downstream dependents (`blocks`) waiting on one task. */
  async listDependentsOf(taskId: string): Promise<readonly TaskDependencySummary[]> {
    const res = await this.client.execute({
      sql: `SELECT t.id, t.title, t.status, t.priority
            FROM task_dependencies td
            JOIN tasks t ON t.id = td.task_id
            WHERE td.depends_on_task_id = ?
            ORDER BY t.priority ASC, t.sort_order ASC, t.created_at ASC`,
      args: [taskId],
    });
    return res.rows.map((row) => ({
      id: asString(row.id),
      title: asString(row.title),
      status: (VALID_STATUSES.has(asString(row.status)) ? asString(row.status) : "pending") as TaskStatus,
      priority: Math.max(1, Math.min(3, Math.floor(asNumber(row.priority, 2)))),
    }));
  }

  /** Batched dependency counts for a list page — single query, zero N+1. */
  async listDependencySummaryMap(taskIds: readonly string[]): Promise<ReadonlyMap<string, TaskDependencyCountSummary>> {
    const unique = [...new Set(taskIds.filter(Boolean))];
    if (unique.length === 0) return new Map();
    const placeholders = unique.map(() => "?").join(", ");
    const [blockedByRes, blocksRes] = await Promise.all([
      this.client.execute({
        sql: `SELECT td.task_id,
                     COUNT(*) AS total,
                     SUM(CASE WHEN dep.status <> 'done' THEN 1 ELSE 0 END) AS unfinished
              FROM task_dependencies td
              JOIN tasks dep ON dep.id = td.depends_on_task_id
              WHERE td.task_id IN (${placeholders})
              GROUP BY td.task_id`,
        args: unique,
      }),
      this.client.execute({
        sql: `SELECT td.depends_on_task_id AS task_id, COUNT(*) AS total
              FROM task_dependencies td
              JOIN tasks child ON child.id = td.task_id
              WHERE td.depends_on_task_id IN (${placeholders})
              GROUP BY td.depends_on_task_id`,
        args: unique,
      }),
    ]);
    const map = new Map<string, { blockedByTotal: number; blockedByUnfinished: number; blocksTotal: number }>();
    for (const row of blockedByRes.rows) {
      const id = asString(row.task_id);
      map.set(id, {
        blockedByTotal: asNumber(row.total),
        blockedByUnfinished: asNumber(row.unfinished),
        blocksTotal: 0,
      });
    }
    for (const row of blocksRes.rows) {
      const id = asString(row.task_id);
      const prev = map.get(id) ?? { blockedByTotal: 0, blockedByUnfinished: 0, blocksTotal: 0 };
      map.set(id, { ...prev, blocksTotal: asNumber(row.total) });
    }
    return map;
  }

  /**
   * Replaces the peer dependency set (`blocked by`) for one task atomically:
   * - rejects self-dependency, missing targets, and any cycle in `task_dependencies`;
   * - updates `trigger_state` when `start_mode === 'on_dependencies'` and `status === 'pending'`.
   */
  async setDependencies(
    taskId: string,
    dependsOnTaskIds: readonly string[],
    now = new Date().toISOString(),
  ): Promise<{ readonly dependencies: readonly TaskDependencySummary[]; readonly woke: boolean }> {
    const depIds = [...new Set(dependsOnTaskIds.map((id) => id.trim()).filter(Boolean))];
    if (depIds.includes(taskId)) {
      throw new Error("任务不能依赖自身；依赖未改动。");
    }
    return withSqliteWriteRetry(async () => {
      const tx = await this.client.transaction("write");
      try {
        const selfRes = await tx.execute({ sql: "SELECT id, status, start_mode FROM tasks WHERE id = ?", args: [taskId] });
        const selfRow = selfRes.rows[0];
        if (!selfRow) throw new Error(`任务 ${taskId} 不存在；依赖未改动。`);

        if (depIds.length > 0) {
          const placeholders = depIds.map(() => "?").join(", ");
          const targetRes = await tx.execute({
            sql: `SELECT id, title, status FROM tasks WHERE id IN (${placeholders})`,
            args: depIds,
          });
          const found = new Set(targetRes.rows.map((row) => asString(row.id)));
          const missing = depIds.find((id) => !found.has(id));
          if (missing) throw new Error(`前置任务 ${missing} 不存在；依赖未改动。`);

          // Cycle check: walk upstream from every candidate dependency; reaching `taskId` = cycle.
          const edgeRows = await tx.execute("SELECT task_id, depends_on_task_id FROM task_dependencies");
          const adj = new Map<string, string[]>();
          for (const edge of edgeRows.rows) {
            const from = asString(edge.task_id);
            const to = asString(edge.depends_on_task_id);
            if (from === taskId) continue;
            const list = adj.get(from) ?? [];
            list.push(to);
            adj.set(from, list);
          }
          const visited = new Set<string>();
          const stack = [...depIds];
          while (stack.length > 0) {
            const cur = stack.pop()!;
            if (cur === taskId) {
              throw new Error("不能设置循环依赖（前置任务链已经依赖了当前任务）；依赖未改动。");
            }
            if (visited.has(cur)) continue;
            visited.add(cur);
            for (const next of adj.get(cur) ?? []) stack.push(next);
          }
        }

        await tx.execute({ sql: "DELETE FROM task_dependencies WHERE task_id = ?", args: [taskId] });
        for (const depId of depIds) {
          await tx.execute({
            sql: "INSERT INTO task_dependencies (task_id, depends_on_task_id, created_at) VALUES (?, ?, ?)",
            args: [taskId, depId, now],
          });
        }

        let woke = false;
        const status = asString(selfRow.status);
        const startMode = asString(selfRow.start_mode, "manual");
        if (status === "pending" && startMode === "on_dependencies") {
          if (depIds.length === 0) {
            await tx.execute({
              sql: "UPDATE tasks SET trigger_state = 'idle', trigger_key = NULL WHERE id = ?",
              args: [taskId],
            });
          } else {
            const unfinishedRes = await tx.execute({
              sql: `SELECT COUNT(*) AS total
                    FROM task_dependencies td
                    JOIN tasks dep ON dep.id = td.depends_on_task_id
                    WHERE td.task_id = ? AND dep.status <> 'done'`,
              args: [taskId],
            });
            if (asNumber(unfinishedRes.rows[0]?.total) > 0) {
              await tx.execute({
                sql: "UPDATE tasks SET trigger_state = 'waiting_deps', trigger_key = NULL WHERE id = ?",
                args: [taskId],
              });
            } else {
              const triggerKey = `task_trigger:${taskId}:deps:${now}`;
              await tx.execute({
                sql: "UPDATE tasks SET trigger_state = 'pending_wake', trigger_key = ? WHERE id = ?",
                args: [triggerKey, taskId],
              });
              woke = true;
            }
          }
        }

        const depsRes = await tx.execute({
          sql: `SELECT t.id, t.title, t.status, t.priority
                FROM task_dependencies td
                JOIN tasks t ON t.id = td.depends_on_task_id
                WHERE td.task_id = ?
                ORDER BY t.priority ASC, t.sort_order ASC, t.created_at ASC`,
          args: [taskId],
        });
        await tx.commit();
        return {
          dependencies: depsRes.rows.map((row) => ({
            id: asString(row.id),
            title: asString(row.title),
            status: (VALID_STATUSES.has(asString(row.status)) ? asString(row.status) : "pending") as TaskStatus,
            priority: Math.max(1, Math.min(3, Math.floor(asNumber(row.priority, 2)))),
          })),
          woke,
        };
      } catch (error) {
        await tx.rollback().catch(() => undefined);
        throw error;
      } finally {
        tx.close();
      }
    });
  }

  /**
   * Called after any task reaches `done`: promotes every downstream `on_dependencies` task whose
   * upstream set is now 100% `done` (`cancelled` NEVER counts as done) to `pending_wake`.
   */
  async evaluateDependentTriggers(completedTaskId: string, now = new Date().toISOString()): Promise<readonly string[]> {
    return withSqliteWriteRetry(async () => {
      const tx = await this.client.transaction("write");
      try {
        const candidates = await tx.execute({
          sql: `SELECT t.id
                FROM task_dependencies td
                JOIN tasks t ON t.id = td.task_id
                WHERE td.depends_on_task_id = ?
                  AND t.status = 'pending'
                  AND t.start_mode = 'on_dependencies'
                  AND t.trigger_state = 'waiting_deps'`,
          args: [completedTaskId],
        });
        const woke: string[] = [];
        for (const row of candidates.rows) {
          const downstreamId = asString(row.id);
          const unfinishedRes = await tx.execute({
            sql: `SELECT COUNT(*) AS total
                  FROM task_dependencies td
                  JOIN tasks dep ON dep.id = td.depends_on_task_id
                  WHERE td.task_id = ? AND dep.status <> 'done'`,
            args: [downstreamId],
          });
          if (asNumber(unfinishedRes.rows[0]?.total) === 0) {
            const triggerKey = `task_trigger:${downstreamId}:deps:${completedTaskId}:${now}`;
            const updated = await tx.execute({
              sql: `UPDATE tasks
                    SET trigger_state = 'pending_wake', trigger_key = ?
                    WHERE id = ? AND status = 'pending' AND trigger_state = 'waiting_deps'`,
              args: [triggerKey, downstreamId],
            });
            if ((updated.rowsAffected ?? 0) > 0) woke.push(downstreamId);
          }
        }
        await tx.commit();
        return woke;
      } catch (error) {
        await tx.rollback().catch(() => undefined);
        throw error;
      } finally {
        tx.close();
      }
    });
  }

  /** If a `done` task is reopened, pull back any downstream `pending_wake` task that hasn't fired yet. */
  async reblockDependentTriggersIfReopened(reopenedTaskId: string): Promise<void> {
    await withSqliteWriteRetry(async () => {
      await this.client.execute({
        sql: `UPDATE tasks
              SET trigger_state = 'waiting_deps', trigger_key = NULL
              WHERE id IN (SELECT task_id FROM task_dependencies WHERE depends_on_task_id = ?)
                AND status = 'pending'
                AND start_mode = 'on_dependencies'
                AND trigger_state = 'pending_wake'`,
        args: [reopenedTaskId],
      });
    });
  }

  /** Batched read-only projection of bound Ticks (`rhythms.target_ref = 'task:<id>'`) — zero N+1. */
  async listTaskSchedulesMap(taskIds: readonly string[]): Promise<ReadonlyMap<string, TaskScheduleSummary>> {
    const unique = [...new Set(taskIds.filter(Boolean))];
    if (unique.length === 0) return new Map();
    const refs = unique.map((id) => `task:${id}`);
    const placeholders = refs.map(() => "?").join(", ");
    const res = await this.client.execute({
      sql: `SELECT id, target_ref, enabled, run_once, run_at, cron_expr, timezone, next_run_at, last_run_at, last_status
            FROM rhythms
            WHERE target_ref IN (${placeholders})
            ORDER BY enabled DESC, rowid ASC`,
      args: refs,
    });
    const map = new Map<string, TaskScheduleSummary>();
    for (const row of res.rows) {
      const targetRef = asNullableString(row.target_ref);
      if (!targetRef || !targetRef.startsWith("task:")) continue;
      const taskId = targetRef.slice("task:".length);
      if (map.has(taskId)) continue;
      map.set(taskId, {
        rhythmId: asString(row.id),
        enabled: asNumber(row.enabled) === 1,
        runOnce: asNumber(row.run_once, 0) === 1,
        runAt: asNullableString(row.run_at),
        cronExpr: asString(row.cron_expr),
        timezone: asNullableString(row.timezone),
        nextRunAt: asNullableString(row.next_run_at),
        lastRunAt: asNullableString(row.last_run_at),
        lastStatus: asNullableString(row.last_status) as RhythmLastStatus | null,
      });
    }
    return map;
  }

  /**
   * Self-healing sweep called by the resident 10s Task Dispatch Tick: promotes any pending
   * `on_dependencies` task stuck in `waiting_deps` whose upstream dependencies are all `done`
   * (e.g. after a crash between upstream completion and trigger evaluation).
   */
  async promoteSatisfiedWaitingTasks(now = new Date().toISOString()): Promise<number> {
    return withSqliteWriteRetry(async () => {
      const tx = await this.client.transaction("write");
      try {
        const candidates = await tx.execute(
          `SELECT t.id
           FROM tasks t
           WHERE t.status = 'pending'
             AND t.start_mode = 'on_dependencies'
             AND t.trigger_state = 'waiting_deps'
             AND NOT EXISTS (
               SELECT 1
               FROM task_dependencies d
               LEFT JOIN tasks up ON up.id = d.depends_on_task_id
               WHERE d.task_id = t.id AND (up.id IS NULL OR up.status <> 'done')
             )`,
        );
        let promoted = 0;
        for (const row of candidates.rows) {
          const id = asString(row.id);
          const triggerKey = `task-dep:${id}:${randomUUID().slice(0, 8)}`;
          const res = await tx.execute({
            sql: `UPDATE tasks
                  SET trigger_state = 'pending_wake', trigger_key = ?, updated_at = ?
                  WHERE id = ? AND status = 'pending' AND trigger_state = 'waiting_deps'`,
            args: [triggerKey, now, id],
          });
          if ((res.rowsAffected ?? 0) > 0) promoted += 1;
        }
        await tx.commit();
        return promoted;
      } catch (error) {
        await tx.rollback().catch(() => undefined);
        throw error;
      } finally {
        tx.close();
      }
    });
  }

  /** Lists all tasks currently holding a durable `pending_wake` marker in manual execution order. */
  async listPendingTaskTriggers(): Promise<readonly TaskRecord[]> {
    const res = await this.client.execute(
      `SELECT * FROM tasks
       WHERE trigger_state = 'pending_wake' AND trigger_key IS NOT NULL
       ORDER BY sort_order ASC, priority ASC, created_at ASC`,
    );
    return res.rows.map(rowToTask);
  }

  async bindPendingTaskThread(taskId: string, triggerKey: string, previous: string | null, threadId: string): Promise<boolean> {
    return withSqliteWriteRetry(async () => {
      const result = await this.client.execute({
        sql: `UPDATE tasks SET thread_id = ?, updated_at = ?
              WHERE id = ? AND thread_id IS ? AND status = 'pending'
                AND trigger_state = 'pending_wake' AND trigger_key = ?
                AND NOT EXISTS (SELECT 1 FROM task_collaboration WHERE task_id = tasks.id)`,
        args: [threadId, new Date().toISOString(), taskId, previous, triggerKey],
      });
      return result.rowsAffected === 1;
    });
  }

  /** CAS-finalizes a delivered dependency-relay wake. */
  async completeTaskTriggerWake(input: {
    readonly taskId: string;
    readonly triggerKey: string;
    readonly now: string;
    readonly threadId?: string | null;
  }): Promise<boolean> {
    return withSqliteWriteRetry(async () => {
      const res = await this.client.execute({
        sql: `UPDATE tasks
              SET trigger_state = 'triggered',
                  trigger_key = NULL,
                  last_triggered_at = ?,
                  thread_id = COALESCE(thread_id, ?),
                  updated_at = ?
              WHERE id = ? AND trigger_state = 'pending_wake' AND trigger_key = ?`,
        args: [
          input.now,
          input.threadId ?? null,
          input.now,
          input.taskId,
          input.triggerKey,
        ],
      });
      return (res.rowsAffected ?? 0) > 0;
    });
  }

  /** Rolls back a stale `pending_wake` dependency-relay trigger (e.g. upstream reopened or task cancelled). */
  async rollbackStaleTaskTrigger(
    taskId: string,
    triggerKey: string,
    nextState: "idle" | "waiting_deps",
  ): Promise<boolean> {
    return withSqliteWriteRetry(async () => {
      const res = await this.client.execute({
        sql: `UPDATE tasks
              SET trigger_state = ?, trigger_key = NULL
              WHERE id = ? AND trigger_state = 'pending_wake' AND trigger_key = ?`,
        args: [nextState, taskId, triggerKey],
      });
      return (res.rowsAffected ?? 0) > 0;
    });
  }

  /** Returns unfinished upstream dependencies for one task (empty when ready to start). */
  async listUnfinishedDependencies(taskId: string): Promise<readonly TaskDependencySummary[]> {
    const res = await this.client.execute({
      sql: `SELECT t.id, t.title, t.status, t.priority
            FROM task_dependencies td
            JOIN tasks t ON t.id = td.depends_on_task_id
            WHERE td.task_id = ? AND t.status <> 'done'
            ORDER BY t.priority ASC, t.sort_order ASC`,
      args: [taskId],
    });
    return res.rows.map((row) => ({
      id: asString(row.id),
      title: asString(row.title),
      status: (VALID_STATUSES.has(asString(row.status)) ? asString(row.status) : "pending") as TaskStatus,
      priority: Math.max(1, Math.min(3, Math.floor(asNumber(row.priority, 2)))),
    }));
  }
}

/** Result of an idempotent collaboration write: the stored event either way. */
export type CollaborationAppendResult =
  | { readonly outcome: "appended"; readonly event: TaskCollaborationEventRecord }
  | { readonly outcome: "duplicate"; readonly event: TaskCollaborationEventRecord };

export interface CreateCollaborationInput {
  readonly taskId: string;
  readonly phase: CollaborationPhase;
  readonly roles: CollaborationRoles;
  readonly criteria: CollaborationCriteria;
  readonly actor: CollaborationSubject;
  readonly operationId: string;
  readonly requestDigest: string;
  readonly payload: CollaborationEventPayloadInput;
  /** When set, permits atomically upgrading a task held solely by this calling thread's active run. */
  readonly allowSameThreadRunning?: string;
  /** Tests pin the clock; production callers omit it. */
  readonly createdAt?: string;
}

export interface AppendCollaborationEventInput {
  readonly wakeManualTask?: boolean;
  readonly resumeBlockedReason?: string;
  readonly taskId: string;
  readonly expectedRevision: number;
  /**
   * Parent-coordination flow-version CAS (V2.1 F2/F3): checked when this event's `taskPatch`
   * moves a stage member's status (card cancel / reopen). Absent → the coordinating
   * transaction's own read of the parent is the expectation.
   */
  readonly expectedFlowVersion?: number;
  /** The full kind domain is accepted and `dispatch` / `receipt` are refused at runtime, so the
   * dedicated occupancy paths cannot be bypassed while the type stays honest. */
  readonly kind: CollaborationEventKind;
  readonly actor: CollaborationSubject;
  readonly operationId: string;
  readonly requestDigest: string;
  readonly partnerJobId?: string | null;
  /** Must belong to this card when given; a cross-card or missing reference is refused. */
  readonly relatedEventId?: string | null;
  readonly payload: CollaborationEventPayloadInput;
  /** Snapshot columns updated atomically with the event, under the same revision bump. */
  readonly snapshotPatch?: CollaborationSnapshotPatch;
  /** Task-row columns updated in the same transaction, so a card transition and the Task row it
   * drives (cancel, reopen, ancestor reopen) can never land as two separate writes. */
  readonly taskPatch?: CollaborationTaskPatch;
  readonly createdAt?: string;
}

/** The Task-row columns a collaboration transition may move alongside its event. */
export interface CollaborationTaskPatch {
  readonly status?: TaskStatus;
  readonly title?: string;
  readonly description?: string;
  readonly boundaries?: string;
  readonly blockedReason?: string | null;
}

/**
 * Snapshot columns one event may update in its own write transaction. `"self"` points a snapshot
 * pointer at the event being written in that same transaction. `activeJobId` is deliberately
 * absent — the occupancy slot moves only through the dedicated dispatch/receipt paths.
 */
export interface ResolveCollaborationReconcileInput {
  readonly taskId: string;
  readonly expectedRevision: number;
  readonly actor: CollaborationSubject;
  readonly operationId: string;
  readonly requestDigest: string;
  readonly payload: CollaborationEventPayloadInput;
  readonly reason?: string;
  readonly createdAt?: string;
}

export interface CollaborationReconcileResult {
  readonly outcome: "appended" | "duplicate";
  readonly event: TaskCollaborationEventRecord;
  readonly releasedJobId: string | null;
}

export interface CollaborationSnapshotPatch {
  readonly phase?: CollaborationPhase;
  /** Must be strictly greater than the current value; the event itself then records the new version. */
  readonly definitionVersion?: number;
  readonly startedEventId?: string | null | "self";
  readonly hold?: CollaborationHold;
  readonly holdReason?: string | null;
  readonly roles?: CollaborationRoles;
  readonly criteria?: CollaborationCriteria;
  readonly deliveryEventId?: string | null | "self";
  readonly verdictEventId?: string | null | "self";
}

export interface BeginCollaborationDelegationInput {
  readonly taskId: string;
  /** The host pre-generates the job id before the transaction (owner ruling, C00). */
  readonly jobId: string;
  readonly job: {
    readonly parentThreadId: string;
    readonly partnerId: string;
    readonly runtime: PartnerRuntimeKind;
    readonly prompt: string;
    readonly cwd: string;
    readonly expectedOutput?: string | null;
    readonly contextRefs?: readonly string[];
    readonly dispatchManifestJson?: string | null;
  };
  readonly expectedRevision: number;
  readonly actor: CollaborationSubject;
  readonly operationId: string;
  readonly requestDigest: string;
  readonly payload: CollaborationEventPayloadInput;
  readonly createdAt?: string;
}

export type CollaborationDelegationResult =
  | { readonly outcome: "appended"; readonly event: TaskCollaborationEventRecord; readonly job: PartnerJobRecord }
  | { readonly outcome: "duplicate"; readonly event: TaskCollaborationEventRecord; readonly job: PartnerJobRecord };

export interface BeginCollaborationDispatchInput {
  readonly taskId: string;
  readonly jobId: string;
  readonly expectedRevision: number;
  readonly actor: CollaborationSubject;
  readonly operationId: string;
  readonly requestDigest: string;
  readonly payload: CollaborationEventPayloadInput;
  readonly createdAt?: string;
}

export interface RecordCollaborationReceiptInput {
  readonly taskId: string;
  readonly jobId: string;
  readonly expectedRevision: number;
  /** The dispatch event this receipt answers; must be the same card and the same job. */
  readonly relatedEventId: string;
  readonly actor: CollaborationSubject;
  readonly operationId: string;
  readonly requestDigest: string;
  readonly payload: CollaborationEventPayloadInput;
  /**
   * Default true: the receipt ends the job, so the card's slot is released. When false the slot
   * stays taken and `hold` / `holdReason` may be written in the same transaction — the shape a
   * receipt that arrived while the outcome is unknown needs, so recovery can hold the card for
   * reconciliation without losing the occupancy.
   */
  /** Default true. When false the slot stays taken and `hold` may be written in-transaction. */
  readonly releaseActiveJob?: boolean;
  /** Snapshot hold written while the active job remains occupied (unknown outcome). */
  readonly hold?: CollaborationHold;
  /** Snapshot hold written in the same transaction AFTER the slot is released — the shape the
   * failed/needs-user reconciliation needs (slot free, card parked on input). */
  readonly holdAfterRelease?: CollaborationHold;
  readonly holdReason?: string | null;
  /** Task-row columns moved in the same transaction as the receipt (blocked, back to pending). */
  readonly taskPatch?: CollaborationTaskPatch;
  readonly createdAt?: string;
}

/** Broken logical references inside the collaboration domain, capped per list. */
export interface CollaborationOrphans {
  readonly eventsWithoutSnapshot: readonly string[];
  readonly snapshotsWithoutTask: readonly string[];
}

// -------------------------------------------------------------------------
// Parent-coordination stage flow API (V2.1 §3, W01c)
// -------------------------------------------------------------------------

/** Which child semantic write is being coordinated; it picks the evaluation policy. */
type ParentFlowSemantic =
  | "complete"
  | "cancel"
  | "reopen"
  | "attach_or_move"
  | "created"
  | "member_removed";

/** One stage-list change on a parent. The union lives in `@shared/domain`; re-exported for the
 * storage-layer callers that predate the shared contract (W02). */
export type { TaskFlowOperation };

export interface ApplyTaskFlowStagesInput {
  /** The parent task that owns the stage list. */
  readonly taskId: string;
  /** Optimistic lock (F2): must equal the parent's current `flow_version` or the write is refused. */
  readonly expectedFlowVersion: number;
  readonly operation: TaskFlowOperation;
  /** Tests pin the clock; production callers omit it. */
  readonly createdAt?: string;
}

export interface MoveTaskToStageInput {
  /** The child being attached (first `step_id`) or moved between stages of the SAME parent. */
  readonly taskId: string;
  /** Optimistic lock on the PARENT's `flow_version` (F2). */
  readonly expectedFlowVersion: number;
  readonly toStepId: string;
  /** Tests pin the clock; production callers omit it. */
  readonly createdAt?: string;
}

export interface TaskFlowWriteResult {
  /** The parent's `flow_version` AFTER this write. */
  readonly flowVersion: number;
  readonly stages: TaskFlowStages;
  /** EVERY stage that entered `pending_wake` in this write, with its persistent key — one pass
   * may wake several stages (e.g. a chain of empty ones). Consumers must read the whole list,
   * never treat a single entry as "the" unlocked stage. */
  readonly wokeStages: readonly { readonly stageId: string; readonly unlockKey: string }[];
}

/** One pending_wake stage flattened for the unlock drain (F5). */
export interface PendingStageUnlockEntry {
  readonly parentId: string;
  readonly stageId: string;
  readonly unlockKey: string;
}

/** The key is the optimistic token: state transitions only apply while the stage still holds it. */
export interface StageUnlockStateInput {
  readonly parentId: string;
  readonly stageId: string;
  readonly unlockKey: string;
}

export interface SettleCollaborationInput {
  readonly taskId: string;
  readonly expectedRevision: number;
  /**
   * Parent-coordination flow-version CAS (V2.1 F2): when the settled task hangs on a parent
   * stage, the parent's `flow_version` must still equal it at commit time. Absent → the
   * coordinating transaction's own read is the expectation.
   */
  readonly expectedFlowVersion?: number;
  /** The settling coordinator (the main Agent, by construction of the first version). */
  readonly actor: CollaborationSubject;
  readonly operationId: string;
  readonly requestDigest: string;
  readonly payload: CollaborationEventPayloadInput;
  readonly completedNote: string;
  readonly createdAt?: string;
}

export type CollaborationSettleResult =
  | { readonly outcome: "appended"; readonly event: TaskCollaborationEventRecord; readonly task: TaskRecord }
  | { readonly outcome: "duplicate"; readonly event: TaskCollaborationEventRecord; readonly task: TaskRecord };

interface CollaborationEventCursor {
  readonly seq: number;
}

const COLLABORATION_EVENT_KINDS: ReadonlySet<string> = new Set([
  "arrange", "start", "change", "dispatch", "receipt", "delivery", "verdict",
  "pause", "resume", "reconcile", "close", "reopen",
]);
const COLLABORATION_PHASES: ReadonlySet<string> = new Set(["plan", "execute", "review", "settle"]);
const COLLABORATION_HOLDS: ReadonlySet<string> = new Set(["none", "paused", "input", "reconcile"]);
const COLLABORATION_SUBJECT_KINDS: ReadonlySet<string> = new Set(["user", "agent", "partner", "system"]);

const insertCollaborationEventSql =
  `INSERT INTO task_collaboration_events (
     id, task_id, seq, definition_version, kind, actor_json, created_at,
     operation_id, request_digest, partner_job_id, related_event_id, payload_json
   ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

function collaborationEventArgs(event: TaskCollaborationEventRecord): Array<string | number | null> {
  return [
    event.id, event.taskId, event.seq, event.definitionVersion, event.kind,
    serializeCollaborationSubject(event.actor), event.createdAt, event.operationId,
    event.requestDigest, event.partnerJobId, event.relatedEventId, JSON.stringify(event.payload),
  ];
}

function serializeCollaborationSubject(subject: CollaborationSubject): string {
  return JSON.stringify(subject);
}

function readCollaborationEnum(raw: string, allowed: ReadonlySet<string>, what: string, taskId: string): string {
  if (!allowed.has(raw)) throw new Error(`任务 ${taskId} 的协作${what}数据无法识别：${raw}。数据库记录可能被外部改动。`);
  return raw;
}

function readCollaborationSubject(raw: unknown, what: string, taskId: string): CollaborationSubject {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`任务 ${taskId} 的协作${what}主体数据损坏，无法读取。`);
  }
  const record = raw as Record<string, unknown>;
  const kind = typeof record.kind === "string" ? record.kind : "";
  const id = typeof record.id === "string" ? record.id : "";
  const displayName = typeof record.displayName === "string" ? record.displayName : "";
  if (!COLLABORATION_SUBJECT_KINDS.has(kind) || !id.trim() || !displayName.trim()) {
    throw new Error(`任务 ${taskId} 的协作${what}主体缺少类别、稳定 ID 或显示名，无法读取。`);
  }
  const fingerprint = typeof record.sourceFingerprint === "string" && record.sourceFingerprint.trim() ? record.sourceFingerprint : undefined;
  return {
    kind: kind as CollaborationSubject["kind"],
    id,
    displayName,
    ...(fingerprint !== undefined ? { sourceFingerprint: fingerprint } : {}),
  };
}

function readCollaborationRoles(raw: string, taskId: string): CollaborationRoles {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`任务 ${taskId} 的协作角色数据损坏，无法读取。`);
  }
  if (!parsed || typeof parsed !== "object") throw new Error(`任务 ${taskId} 的协作角色数据损坏，无法读取。`);
  const record = parsed as Record<string, unknown>;
  if (record.schemaVersion !== 1) {
    throw new Error(`任务 ${taskId} 的协作角色数据是未知版本 ${String(record.schemaVersion)}；请升级应用后读取。`);
  }
  const optional = (value: unknown, what: string): CollaborationSubject | null =>
    value === null ? null : readCollaborationSubject(value, what, taskId);
  return {
    schemaVersion: 1,
    proposer: optional(record.proposer, "提出者"),
    registeredBy: readCollaborationSubject(record.registeredBy, "登记者", taskId),
    planner: optional(record.planner, "规划者"),
    executor: readCollaborationSubject(record.executor, "执行者", taskId),
    // V2.1 §2: `reviewer: null` is the 免验收 mode; every consumer branches on it explicitly.
    // Historical rows (C01–C06c) always carry a subject here and keep parsing unchanged.
    reviewer: optional(record.reviewer, "验收者"),
  };
}

function readCollaborationCriteria(raw: string, taskId: string): CollaborationCriteria {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`任务 ${taskId} 的协作标准数据损坏，无法读取。`);
  }
  if (!parsed || typeof parsed !== "object") throw new Error(`任务 ${taskId} 的协作标准数据损坏，无法读取。`);
  const record = parsed as Record<string, unknown>;
  if (record.schemaVersion !== 1) {
    throw new Error(`任务 ${taskId} 的协作标准数据是未知版本 ${String(record.schemaVersion)}；请升级应用后读取。`);
  }
  if (!Array.isArray(record.items)) throw new Error(`任务 ${taskId} 的协作标准清单损坏，无法读取。`);
  const items = record.items.map((entry, index): CollaborationCriteria["items"][number] => {
    if (!entry || typeof entry !== "object") throw new Error(`任务 ${taskId} 的协作标准第 ${index + 1} 项损坏。`);
    const item = entry as Record<string, unknown>;
    const id = typeof item.id === "string" ? item.id : "";
    const text = typeof item.text === "string" ? item.text.trim() : "";
    if (!id.trim() || !text) throw new Error(`任务 ${taskId} 的协作标准第 ${index + 1} 项缺少稳定 ID 或内容为空。`);
    return { id, text };
  });
  return { schemaVersion: 1, items };
}

function parseCollaborationPayloadJson(raw: string, taskId: string, eventId: string): CollaborationEventPayload {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`任务 ${taskId} 的协作事件 ${eventId} 载荷损坏，无法读取。`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`任务 ${taskId} 的协作事件 ${eventId} 载荷损坏，无法读取。`);
  }
  const record = parsed as Record<string, unknown>;
  if (record.schemaVersion === 1) {
    return { schemaVersion: 1, fields: "fields" in record ? record.fields : null };
  }
  // Unknown versions stay readable as basic information; the store just never writes one.
  const version = typeof record.schemaVersion === "number" ? record.schemaVersion : 0;
  return { schemaVersion: version, fields: null };
}

/** The legacy `acceptance_criteria` column's generated text: the card's criteria, one line each. */
function criteriaProjection(criteria: CollaborationCriteria): string {
  return criteria.items.map((item) => `- [${item.id}] ${item.text}`).join("\n");
}

/**
 * The verdict stored behind `verdict_event_id` must decide every criterion of the current
 * definition, exactly once, and every decision must be a pass; anything else refuses the settle.
 */
function assertVerdictCoversCriteria(fields: unknown, criteria: CollaborationCriteria, taskId: string): void {
  if (!fields || typeof fields !== "object") {
    throw new Error(`任务 ${taskId} 的验收结论载荷损坏；本次未写入。`);
  }
  const items = (fields as { items?: unknown }).items;
  if (!Array.isArray(items) || items.length === 0) {
    throw new Error(`任务 ${taskId} 的验收结论没有逐项判定；本次未写入。`);
  }
  const decisions = new Map<string, string>();
  for (const item of items) {
    const criterionId = typeof (item as { criterionId?: unknown })?.criterionId === "string"
      ? (item as { criterionId: string }).criterionId : "";
    const decision = typeof (item as { decision?: unknown })?.decision === "string"
      ? (item as { decision: string }).decision : "";
    if (!criterionId || !decision) {
      throw new Error(`任务 ${taskId} 的验收结论存在缺少标准 ID 或判定的条目；本次未写入。`);
    }
    if (decisions.has(criterionId)) {
      throw new Error(`任务 ${taskId} 的验收结论对标准 ${criterionId} 重复判定；本次未写入。`);
    }
    decisions.set(criterionId, decision);
  }
  for (const criterion of criteria.items) {
    const decision = decisions.get(criterion.id);
    if (decision === undefined) {
      throw new Error(`任务 ${taskId} 的验收结论缺少标准 ${criterion.id} 的判定；本次未写入。`);
    }
    if (decision !== "pass") {
      throw new Error(`任务 ${taskId} 的标准 ${criterion.id} 未通过（${decision}），不能结算；本次未写入。`);
    }
  }
}

function assertCollaborationPayloadInput(payload: CollaborationEventPayloadInput): void {
  if (!payload || typeof payload !== "object" || Array.isArray(payload) || payload.schemaVersion !== 1) {
    throw new Error("协作事件载荷必须是 schemaVersion 1 的对象；本次未写入。");
  }
}

/**
 * 免验收结算（V2.1 §2 第 9 项）的 close 事件载荷：在调用方载荷之上显式标记
 * `settlementMode: "direct_no_review"`，让历史与审计无需推断即可区分免验收结算。
 */
function directNoReviewSettlementFields(fields: unknown): Record<string, unknown> {
  const base = fields !== null && typeof fields === "object" && !Array.isArray(fields)
    ? { ...(fields as Record<string, unknown>) }
    : {};
  return { ...base, settlementMode: "direct_no_review" };
}

/** Every write names its idempotency key and the content it carries; a blank one cannot replay. */
function assertCollaborationWriteKey(taskId: string, operationId: string, requestDigest: string): void {
  if (typeof operationId !== "string" || !operationId.trim()) {
    throw new Error(`任务 ${taskId} 的协作操作缺少非空 operationId；本次未写入。`);
  }
  if (typeof requestDigest !== "string" || !requestDigest.trim()) {
    throw new Error(`任务 ${taskId} 的协作操作缺少非空 requestDigest；本次未写入。`);
  }
}

function assertCollaborationRolesInput(roles: CollaborationRoles, taskId: string): void {
  if (!roles || typeof roles !== "object" || roles.schemaVersion !== 1) {
    throw new Error(`任务 ${taskId} 的协作角色必须是 schemaVersion 1 的对象；本次未写入。`);
  }
  readCollaborationSubject(roles.registeredBy, "登记者", taskId);
  readCollaborationSubject(roles.executor, "执行者", taskId);
  if (roles.reviewer !== null) readCollaborationSubject(roles.reviewer, "验收者", taskId);
  if (roles.proposer !== null) readCollaborationSubject(roles.proposer, "提出者", taskId);
  if (roles.planner !== null) readCollaborationSubject(roles.planner, "规划者", taskId);
}

/** Criteria IDs are stable forever once written, so a duplicate or blank one is refused up front. */
function assertCollaborationCriteriaInput(criteria: CollaborationCriteria, taskId: string): void {
  if (!criteria || typeof criteria !== "object" || criteria.schemaVersion !== 1) {
    throw new Error(`任务 ${taskId} 的协作标准必须是 schemaVersion 1 的对象；本次未写入。`);
  }
  if (!Array.isArray(criteria.items)) {
    throw new Error(`任务 ${taskId} 的协作标准清单必须是数组；本次未写入。`);
  }
  const seen = new Set<string>();
  for (const [index, item] of criteria.items.entries()) {
    const id = typeof item?.id === "string" ? item.id.trim() : "";
    const text = typeof item?.text === "string" ? item.text.trim() : "";
    if (!id) throw new Error(`任务 ${taskId} 的协作标准第 ${index + 1} 项缺少稳定 ID；本次未写入。`);
    if (!text) throw new Error(`任务 ${taskId} 的协作标准 ${id} 内容为空；本次未写入。`);
    if (seen.has(id)) throw new Error(`任务 ${taskId} 的协作标准 ID 重复：${id}；本次未写入。`);
    seen.add(id);
  }
}

/** A `"self"` pointer resolves to the event being written; enums and versions are checked here. */
function resolveSnapshotPatch(
  patch: CollaborationSnapshotPatch | undefined,
  context: { readonly taskId: string; readonly currentDefinitionVersion: number; readonly eventId: string },
): { readonly setClauses: readonly string[]; readonly setArgs: readonly (string | number | null)[]; readonly definitionVersion: number | null; readonly criteriaProjectionText: string | null } {
  if (!patch) return { setClauses: [], setArgs: [], definitionVersion: null, criteriaProjectionText: null };
  const setClauses: string[] = [];
  const setArgs: Array<string | number | null> = [];
  let definitionVersion: number | null = null;
  const pointer = (value: string | null): string | null => (value === "self" ? context.eventId : value);
  if (patch.phase !== undefined) {
    if (!COLLABORATION_PHASES.has(patch.phase)) throw new Error(`无效的协作阶段：${String(patch.phase)}；本次未写入。`);
    setClauses.push("phase = ?");
    setArgs.push(patch.phase);
  }
  if (patch.definitionVersion !== undefined) {
    if (!Number.isSafeInteger(patch.definitionVersion) || patch.definitionVersion < 1) {
      throw new Error(`无效的协作定义版本：${String(patch.definitionVersion)}；本次未写入。`);
    }
    if (patch.definitionVersion <= context.currentDefinitionVersion) {
      throw new Error(`协作定义版本只能递增（当前 ${context.currentDefinitionVersion}）；本次未写入。`);
    }
    definitionVersion = patch.definitionVersion;
    setClauses.push("definition_version = ?");
    setArgs.push(patch.definitionVersion);
  }
  if (patch.startedEventId !== undefined) {
    setClauses.push("started_event_id = ?");
    setArgs.push(pointer(patch.startedEventId));
  }
  if (patch.hold !== undefined) {
    if (!COLLABORATION_HOLDS.has(patch.hold)) throw new Error(`无效的暂停原因：${String(patch.hold)}；本次未写入。`);
    setClauses.push("hold = ?");
    setArgs.push(patch.hold);
  }
  if (patch.holdReason !== undefined) {
    setClauses.push("hold_reason = ?");
    setArgs.push(patch.holdReason?.trim() ? patch.holdReason : null);
  }
  if (patch.roles !== undefined) {
    setClauses.push("roles_json = ?");
    setArgs.push(JSON.stringify(patch.roles));
  }
  if (patch.criteria !== undefined) {
    setClauses.push("criteria_json = ?");
    setArgs.push(JSON.stringify(patch.criteria));
  }
  const criteriaProjectionText = patch.criteria !== undefined ? criteriaProjection(patch.criteria) : null;
  if (patch.deliveryEventId !== undefined) {
    setClauses.push("delivery_event_id = ?");
    setArgs.push(pointer(patch.deliveryEventId));
  }
  if (patch.verdictEventId !== undefined) {
    setClauses.push("verdict_event_id = ?");
    setArgs.push(pointer(patch.verdictEventId));
  }
  return { setClauses, setArgs, definitionVersion, criteriaProjectionText };
}

function rowToCollaboration(row: Row): TaskCollaborationRecord {
  const taskId = asString(row.task_id);
  return {
    taskId,
    revision: asNumber(row.revision),
    definitionVersion: asNumber(row.definition_version),
    phase: readCollaborationEnum(asString(row.phase), COLLABORATION_PHASES, "阶段", taskId) as CollaborationPhase,
    startedEventId: asNullableString(row.started_event_id),
    hold: readCollaborationEnum(asString(row.hold), COLLABORATION_HOLDS, "暂停原因", taskId) as CollaborationHold,
    holdReason: asNullableString(row.hold_reason),
    roles: readCollaborationRoles(asString(row.roles_json), taskId),
    criteria: readCollaborationCriteria(asString(row.criteria_json), taskId),
    activeJobId: asNullableString(row.active_job_id),
    deliveryEventId: asNullableString(row.delivery_event_id),
    verdictEventId: asNullableString(row.verdict_event_id),
    createdAt: asString(row.created_at),
    updatedAt: asString(row.updated_at),
  };
}

function readCollaborationActorJson(raw: string, what: string, taskId: string): CollaborationSubject {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`任务 ${taskId} 的${what}数据损坏，无法读取。`);
  }
  return readCollaborationSubject(parsed, what, taskId);
}

function rowToCollaborationEvent(row: Row): TaskCollaborationEventRecord {
  const taskId = asString(row.task_id);
  const id = asString(row.id);
  const kind = readCollaborationEnum(asString(row.kind), COLLABORATION_EVENT_KINDS, "事件类型", taskId);
  return {
    id,
    taskId,
    seq: asNumber(row.seq),
    definitionVersion: asNumber(row.definition_version),
    kind: kind as CollaborationEventKind,
    actor: readCollaborationActorJson(asString(row.actor_json), `事件 ${id} 的操作者`, taskId),
    createdAt: asString(row.created_at),
    operationId: asString(row.operation_id),
    requestDigest: asString(row.request_digest),
    partnerJobId: asNullableString(row.partner_job_id),
    relatedEventId: asNullableString(row.related_event_id),
    payload: parseCollaborationPayloadJson(asString(row.payload_json), taskId, id),
  };
}
