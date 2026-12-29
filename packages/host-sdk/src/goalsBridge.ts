/** Goals & lightweight multi-day Task coordination facet on `JinnHostBridge`. */

import type { GoalProgressReadingInput } from "./goalProgress";
import type {
  HostGoalContextView,
  HostGoalRecord,
  HostGoalWorkingStatePatch,
  HostGoalUpsertInput,
  HostTaskFlowStages,
  HostTaskInputRefEntry,
  HostTaskRecord,
  HostTaskStatus,
  HostTaskUpsertInput,
} from "./records";

export type HostArtifactKind = string;
export type HostArtifactStatus = "produced" | "verified" | "superseded" | "missing" | "archived";

export interface HostArtifactRecord {
  readonly id: string;
  readonly runId: string | null;
  readonly threadId: string;
  readonly goalId: string | null;
  readonly taskId?: string | null;
  readonly partnerJobId: string | null;
  readonly kind: HostArtifactKind;
  readonly title: string;
  readonly location: string;
  readonly mimeType: string | null;
  readonly sizeBytes: number | null;
  readonly producer: string;
  readonly status: HostArtifactStatus;
  readonly summary: string;
  readonly createdAt: string;
}

export interface HostArtifactPage { readonly items: readonly HostArtifactRecord[]; readonly total: number; readonly limit: number; readonly hasMore: boolean; readonly nextCursor: string | null; }

export interface HostArtifactListFilter {
  readonly runId?: string;
  readonly cursor?: string | null;
  readonly threadId?: string;
  readonly goalId?: string;
  readonly taskId?: string;
  readonly partnerJobId?: string;
  readonly status?: HostArtifactStatus;
  readonly search?: string;
  readonly limit?: number;
}

export interface HostTaskPage { readonly items: readonly HostTaskRecord[]; readonly total: number; readonly limit: number; readonly hasMore: boolean; readonly nextCursor: string | null; }

export interface HostTaskListFilter {
  readonly threadId?: string;
  readonly parentTaskId?: string;
  readonly search?: string;
  readonly cursor?: string | null;
  readonly goalId?: string;
  readonly status?: HostTaskStatus;
  readonly openOnly?: boolean;
  readonly sortBy?: "default" | "manual" | "priority" | "updated" | "created" | "due";
  readonly limit?: number;
}

export interface HostTaskDependencyRef {
  readonly id: string;
  readonly title: string;
  readonly status: HostTaskStatus;
}

export interface HostTaskScheduleRef {
  readonly rhythmId: string;
  readonly enabled: boolean;
  readonly runOnce: boolean;
  readonly runAt: string | null;
  readonly cronExpr: string;
  readonly timezone: string | null;
  readonly nextRunAt: string | null;
  readonly lastRunAt: string | null;
  readonly lastStatus: string | null;
}

/** Enriched single-task read returned to the Agent so it can inspect dependencies, schedule, and collaboration. */
export interface HostTaskRichDetail {
  readonly task: HostTaskRecord;
  readonly dependencies: readonly HostTaskDependencyRef[];
  readonly dependents: readonly HostTaskDependencyRef[];
  readonly schedule: HostTaskScheduleRef | null;
  readonly collaboration: HostCollaborationCard | null;
}

export interface HostTaskPlanItemInput {
  /** Caller-chosen local key inside this plan (e.g. "design", "impl-a"), usable in `parentKey` and `dependsOn`. */
  readonly key: string;
  readonly title: string;
  readonly description?: string;
  readonly boundaries?: string;
  readonly acceptanceCriteria?: string;
  readonly priority?: number;
  readonly sortOrder?: number;
  /** Local `key` of another item in THIS plan to nest under as a subtask. */
  readonly parentKey?: string;
  /** Stage label on the root parent task (resolved to its stable stage id automatically). */
  readonly stage?: string;
  /** Upstream tasks that must finish first: each entry may be a local `key` from THIS plan OR an existing `tsk-...` id. */
  readonly dependsOn?: readonly string[];
  readonly startMode?: "manual" | "immediate" | "on_dependencies";
  readonly executionCwd?: string | null;
  readonly dueAt?: string | null;
  readonly inputRefs?: readonly { readonly ref: string; readonly label?: string }[];
  readonly collaboration?: {
    readonly executorPartnerId: string;
    readonly reviewerPartnerId?: string;
    readonly reviewerIsUser?: boolean;
    readonly reviewFree?: boolean;
    readonly criteria?: readonly HostCollaborationCriteriaItem[];
    readonly startNow?: boolean;
    readonly reworkLimit?: number;
  };
  readonly schedule?: {
    readonly cronExpr?: string | null;
    readonly runOnce?: boolean;
    readonly runAt?: string | null;
    readonly timezone?: string | null;
    readonly title?: string;
  };
}

export interface HostTaskPlanInput {
  readonly goalId?: string | null;
  readonly parentTaskId?: string | null;
  /** Optional new root task to create together with its ordered stages before attaching `tasks`. */
  readonly parent?: {
    readonly title: string;
    readonly description?: string;
    readonly boundaries?: string;
    readonly acceptanceCriteria?: string;
    readonly priority?: number;
    readonly dueAt?: string | null;
    readonly stages?: readonly string[];
  };
  /** Ordered stage labels to append on the parent task. */
  readonly stages?: readonly string[];
  readonly tasks: readonly HostTaskPlanItemInput[];
}

export interface HostTaskPlanResult {
  readonly parentTaskId: string | null;
  readonly stageIds: Readonly<Record<string, string>>;
  readonly keyToId: Readonly<Record<string, string>>;
  readonly tasks: readonly {
    readonly key: string;
    readonly id: string;
    readonly ref: string;
    readonly title: string;
    readonly parentTaskId: string | null;
    readonly stage: string | null;
    readonly status: HostTaskStatus;
    readonly startMode: "manual" | "immediate" | "on_dependencies";
    readonly triggerState: "idle" | "waiting_deps" | "pending_wake" | "triggered";
    readonly dependsOn: readonly string[];
    readonly collaborationArranged: boolean;
    readonly scheduleBound: boolean;
  }[];
}

/** Collaboration subjects: a person, the Agent, a partner or the host itself. */
export interface HostCollaborationSubject {
  readonly kind: "user" | "agent" | "partner" | "system";
  readonly id: string;
  readonly displayName: string;
  readonly sourceFingerprint?: string;
}

export interface HostCollaborationCriteriaItem { readonly id: string; readonly text: string }

/** The authoritative state of one collaborated Task. */
export interface HostCollaborationCard {
  readonly taskId: string;
  readonly revision: number;
  readonly definitionVersion: number;
  readonly phase: "plan" | "execute" | "review" | "settle";
  readonly startedEventId: string | null;
  readonly hold: "none" | "paused" | "input" | "reconcile";
  readonly holdReason: string | null;
  readonly activeJobId: string | null;
  readonly deliveryEventId: string | null;
  readonly verdictEventId: string | null;
  readonly roles: {
    readonly proposer: HostCollaborationSubject | null;
    readonly registeredBy: HostCollaborationSubject;
    readonly planner: HostCollaborationSubject | null;
    readonly executor: HostCollaborationSubject;
    /** `null` is the V2.1 免验收 mode (no independent reviewer; settles directly). */
    readonly reviewer: HostCollaborationSubject | null;
  };
  readonly criteria: readonly HostCollaborationCriteriaItem[];
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** One immutable entry of a card's history; `payload` is the versioned envelope. */
export interface HostCollaborationEventRecord {
  readonly id: string;
  readonly taskId: string;
  readonly seq: number;
  readonly definitionVersion: number;
  readonly kind: string;
  readonly actor: HostCollaborationSubject;
  readonly createdAt: string;
  readonly operationId: string;
  readonly requestDigest: string;
  readonly partnerJobId: string | null;
  readonly relatedEventId: string | null;
  readonly payload: { readonly schemaVersion: number; readonly fields: unknown };
}

export interface HostCollaborationEventPage { readonly items: readonly HostCollaborationEventRecord[]; readonly total: number; readonly limit: number; readonly hasMore: boolean; readonly nextCursor: string | null }

/** One collaboration write: optimistic revision plus an idempotent operation key. */
export interface HostCollaborationActorInput {
  readonly taskId: string;
  readonly expectedRevision: number;
  readonly operationId: string;
  readonly requestDigest: string;
}

export interface HostCollaborationDeliveryItem {
  readonly purpose: string;
  /** Reviewer-facing reference (relative path, `file:` ref or display name). */
  readonly ref: string;
  /** Files only: the real path to hash (never shown as the ref). */
  readonly absPath?: string;
  /** Text items: full UTF-8 content (≤16KB inline; larger spills to a controlled blob). */
  readonly text?: string;
}

/**
 * The collaboration facet on `HostGoalsFacet`: the whole arrange → execute → delivery → review →
 * settle chain through the host's single-write services. Every write carries `expectedRevision`
 * and `operationId`; `applyVerdict` reads the review job's stored FULL answer from the host's
 * blob archive itself — the calling model can never paste an answer into the verdict.
 */
export interface HostCollaborationFacet {
  reopenUpstream?(input: {
    readonly parentTaskId: string;
    readonly targetTaskIds: readonly string[];
    readonly operationId: string;
    readonly feedback: string;
    readonly evidenceRefs: readonly string[];
  }, sessionId?: string): Promise<{ readonly status: "reopened" | "input" | "reconcile"; readonly flowVersion?: number }>;
  card?(taskId: string, sessionId?: string): Promise<HostCollaborationCard | null>;
  history?(taskId: string, opts: { readonly cursor?: string | null; readonly limit?: number }, sessionId?: string): Promise<HostCollaborationEventPage>;
  arrange?(input: HostCollaborationActorInput & {
    readonly executorPartnerId: string;
    readonly reviewerPartnerId?: string;
    readonly reviewerIsUser?: boolean;
    /** 免验收 (V2.1 §2): no independent reviewer; settlement gates move into settle. */
    readonly reviewFree?: boolean;
    readonly criteria?: readonly HostCollaborationCriteriaItem[];
  }, sessionId?: string): Promise<HostCollaborationCard>;
  start?(input: HostCollaborationActorInput & { readonly authorizedBoundaries?: readonly string[]; readonly reworkLimit?: number }, sessionId?: string): Promise<HostCollaborationEventRecord>;
  change?(input: HostCollaborationActorInput & {
    readonly criteria?: readonly HostCollaborationCriteriaItem[];
    readonly title?: string;
    readonly description?: string;
    readonly boundaries?: string;
  }, sessionId?: string): Promise<HostCollaborationEventRecord>;
  delivery?(input: HostCollaborationActorInput & { readonly items: readonly HostCollaborationDeliveryItem[]; readonly note?: string }, sessionId?: string): Promise<{ readonly deliveryEventId: string; readonly manifestSha256: string }>;
  requestReview?(input: HostCollaborationActorInput, sessionId?: string): Promise<HostCollaborationEventRecord>;
  /** Reads the review job's stored FULL answer (blob + completeness flag) host-side and applies it. */
  applyVerdict?(taskId: string, jobId: string, sessionId?: string): Promise<{ readonly outcome: { readonly status: "pass" | "reject" | "missing" | "invalid"; readonly reason?: string }; readonly reworkUsed: number; readonly reworkLimit: number | null }>;
  pause?(input: HostCollaborationActorInput & { readonly reason?: string }, sessionId?: string): Promise<HostCollaborationEventRecord>;
  resume?(input: HostCollaborationActorInput & { readonly reason?: string }, sessionId?: string): Promise<HostCollaborationEventRecord>;
  reassign?(input: HostCollaborationActorInput & { readonly executorPartnerId?: string; readonly reviewerPartnerId?: string; readonly reviewerIsUser?: boolean; readonly reviewFree?: boolean; readonly reason?: string }, sessionId?: string): Promise<HostCollaborationEventRecord>;
  reopen?(input: HostCollaborationActorInput & { readonly reason?: string }, sessionId?: string): Promise<HostCollaborationEventRecord>;
  settle?(input: HostCollaborationActorInput & {
    readonly completedNote: string;
    /** REQUIRED for a card hanging on a parent stage (V2.1 F2/§2): the parent flowVersion read. */
    readonly expectedFlowVersion?: number;
  }, sessionId?: string): Promise<{ readonly task: HostTaskRecord }>;
}

/** One stage-list change on a parent task (V2.1 §3.2); renaming never bumps the flow version. */
export type HostTaskFlowOperation =
  | { readonly kind: "add_stage"; readonly label: string }
  | { readonly kind: "rename_stage"; readonly stageId: string; readonly label: string }
  | { readonly kind: "reorder_stages"; readonly orderedStageIds: readonly string[] }
  | { readonly kind: "remove_stage"; readonly stageId: string };

export interface HostTaskFlowWriteResult {
  /** The parent's flow version AFTER this write (the next CAS anchor). */
  readonly flowVersion: number;
  readonly stages: HostTaskFlowStages;
  /** Stages that entered the wake pipeline in this write; never a busy signal (F4). */
  readonly wokeStageIds: readonly string[];
}

/** The input references now on the task, plus the flow version AFTER the write — the next call's
 * CAS anchor (V2.1 §5.2). An unchanged merge replays as a no-op with the version untouched. */
export interface HostTaskInputRefsResult {
  readonly entries: readonly HostTaskInputRefEntry[];
  readonly flowVersion: number;
}

/** Dynamic stage orchestration + structured input references (V2.1 §3.2/§4.2), Agent-facing.
 * Every write carries the parent's `expectedFlowVersion` CAS; input refs store the reference and
 * its provenance only — content never rides along, and reading re-authorizes per kind host-side. */
export interface HostTaskFlowFacet {
  updateTaskFlowStages?(input: {
    readonly taskId: string;
    readonly expectedFlowVersion: number;
    readonly operation: HostTaskFlowOperation;
  }, sessionId?: string): Promise<HostTaskFlowWriteResult>;
  moveTaskToStage?(input: {
    readonly taskId: string;
    readonly expectedFlowVersion: number;
    readonly toStepId: string;
  }, sessionId?: string): Promise<HostTaskFlowWriteResult>;
  updateTaskInputRefs?(input: {
    readonly taskId: string;
    /** Optimistic lock (V2.1 §5.2/F2): the task's own flowVersion as read; the write advances it +1. */
    readonly expectedFlowVersion: number;
    readonly add?: readonly { readonly ref: string; readonly label?: string }[];
    readonly removeRefs?: readonly string[];
  }, sessionId?: string): Promise<HostTaskInputRefsResult>;
}

export interface HostGoalsFacet {
  list(sessionId?: string): Promise<readonly HostGoalRecord[]>;
  /**
   * Creates a goal, or changes one. `threadId` is the conversation asking: for a new goal it is the
   * one the goal is born in, and for an existing one it only says whose directories may be bound —
   * an update never moves a goal to another conversation (that is the person's, from the page).
   */
  upsert(goal: HostGoalUpsertInput, sessionId?: string): Promise<HostGoalRecord>;
  updateWorkingState?(goalId: string, patch: HostGoalWorkingStatePatch, sessionId?: string): Promise<HostGoalRecord>;
  /** Records a measured progress reading (`set` or `delta`) without altering the Goal's target or closing status. */
  recordProgress?(goalId: string, input: GoalProgressReadingInput, sessionId?: string): Promise<HostGoalRecord>;
  remove(goalId: string, sessionId?: string): Promise<boolean>;
  /**
   * The single authority for the goal prompt section (S2 判权统一): the host decides per session by
   * domain tools (goal_manage / task_manage / inbox_list), and a worker non-interactive session
   * gets `null`. Callers consume this answer verbatim — no second predicate on the caller side.
   * `null` when unbound or when the session has no goal-section authority.
   */
  getActiveContext?(sessionId: string, sessionFile?: string | null): Promise<HostGoalContextView | null>;
  listTasks?(filter?: HostTaskListFilter, sessionId?: string): Promise<readonly HostTaskRecord[]>;
  listTasksPage?(filter?: HostTaskListFilter, sessionId?: string): Promise<HostTaskPage>;
  getTask?(id: string, sessionId?: string): Promise<HostTaskRecord | null>;
  /** Enriched single-task read (task + dependencies + dependents + bound tick schedule + collaboration card). */
  getTaskRich?(id: string, sessionId?: string): Promise<HostTaskRichDetail | null>;
  /** Complete the single ordinary Task owned by the current live execution, never an autonomous batch. */
  completeTask?(scope: { readonly sessionId: string }, id: string, completionNote: string): Promise<HostTaskRecord>;
  upsertTask?(task: HostTaskUpsertInput, sessionId?: string): Promise<HostTaskRecord>;
  /** Atomic batch plan compilation: resolves local keys -> real IDs, stages, dependencies, collaborations, and tick schedules in one call. */
  planTasks?(input: HostTaskPlanInput & { readonly threadId?: string | null }, sessionId?: string): Promise<HostTaskPlanResult>;
  /** Persists explicit manual execution order (`1000, 2000, ...`) for an ordered slice of task IDs. */
  reorderTasks?(orderedIds: readonly string[], sessionId?: string): Promise<void>;
  /** Explicitly starts a single pending task right now (bypasses waiting for the next 10s resident tick). */
  startTaskNow?(taskId: string, sessionId?: string): Promise<{ readonly task: HostTaskRecord; readonly threadId: string }>;
  removeTask?(taskId: string, sessionId?: string): Promise<boolean>;
  listArtifacts?(filter?: HostArtifactListFilter, sessionId?: string): Promise<readonly HostArtifactRecord[]>;
  listArtifactsPage?(filter?: HostArtifactListFilter, sessionId?: string): Promise<HostArtifactPage>;
  getArtifact?(artifactId: string, sessionId?: string): Promise<HostArtifactRecord | null>;
  /** Dynamic stages + structured input refs; absent where the host predates V2.1. */
  taskFlow?: HostTaskFlowFacet;
  collaboration?: HostCollaborationFacet;
}
