/**
 * Jinn v2 Core Domain Contracts
 *
 * Core domain objects, model-agnostic and external-service agnostic.
 * Zero `any`. All timestamps are ISO-8601 UTC strings.
 */

import type { GoalProgressInput, GoalProgressRecord } from "@jinn/host-sdk";
export {
  MAX_GOAL_PROGRESS_HISTORY,
  applyGoalProgressReading,
  durationUnitToMinutes,
  evaluateGoalProgress,
  formatDurationMinutes,
  formatGoalProgressSummaryLine,
  formatGoalReadingDelta,
  isIsoCalendarDate,
  parseGoalProgressRecord,
  validateGoalProgressRecord,
  validateGoalProgressSpec,
  type GoalCurrencyPeriod,
  type GoalDurationUnit,
  type GoalMetricDirection,
  type GoalProgressActor,
  type GoalProgressEvaluation,
  type GoalProgressInput,
  type GoalProgressLogEntry,
  type GoalProgressPacing,
  type GoalProgressPacingStatus,
  type GoalProgressReadingInput,
  type GoalProgressRecord,
  type GoalProgressSpec,
  type GoalTaskCountSnapshot,
} from "@jinn/host-sdk";

export type ThreadGravityState = "waiting" | "active" | "idle" | "archived";

export type ThreadSessionStatus = "ready" | "rotating";

/** External channel provenance derived from ChannelRegistry bindings (never stored in SQLite threads table). */
export interface ThreadChannelBindingInfo {
  /** Human-readable extension-provided channel name; internal identifiers stay out of the UI. */
  readonly channelName?: string;
  readonly channelId: string;
  readonly bindingKey: string;
}

export interface ThreadRecord {
  readonly room?: boolean;
  readonly id: string;
  readonly title: string;
  readonly partnerId: string;
  readonly goalId: string | null;
  /** The rhythm whose dedicated lane this conversation is, or null for every human conversation.
   *  The relation lives here — never in the id text. */
  readonly rhythmId?: string | null;
  /** The directory the session runs in: the first of `workspacePaths`, kept for the working directory. */
  readonly workspacePath: string | null;
  /** Every directory this conversation may read and write, in the person's order. */
  readonly workspacePaths: readonly string[];
  readonly piSessionPath: string;
  /** Jinn-owned lifecycle state for the active Pi session file. */
  readonly sessionStatus?: ThreadSessionStatus;
  /** Monotonic active-session generation used to reject stale Pi file callbacks. */
  readonly sessionGeneration?: number;
  readonly state: ThreadGravityState;
  readonly pinned: boolean;
  /** v26: 后台系统线程（如 'workflow_arbitration'）恒非交互且默认不在普通对话列表曝光；普通行为 NULL。 */
  readonly systemKind?: string | null;
  readonly updatedAt: string;
  readonly channelBinding?: ThreadChannelBindingInfo;
  /** True when the thread's Pi session file exists — at least one message has landed in it. Computed
   *  at read time in the chat list projection from the session file on disk; never persisted. */
  readonly hasMessages?: boolean;
  /** The last human-readable sentence of the conversation (sidebar row line 2). Computed at read
   *  time from a bounded tail of the session file; never persisted. */
  readonly preview?: string;
}

export type GoalStatus = "active" | "paused" | "achieved" | "archived";

export interface GoalAssetRef {
  readonly label: string;
  /** Standard ResourceRef kind (`asset`, `file`, `note`, `skill`, `app`, `goal`, `task`, `thread`, `inbox`, `artifact`) or legacy `url`. */
  readonly kind: string;
  readonly target: string;
}

export type GoalDefinitionField = "title" | "objective" | "successCriteria" | "boundaries" | "progress";

export type GoalRunOutcomeVerdict = "world_changed" | "proposal_queued" | "deliverable_built" | "blocker_escalated" | "no_progress";
export type GoalWorkingLaneStatus = "active" | "waiting_owner" | "waiting_external" | "deferred" | "validated" | "falsified";

export interface GoalWorkingLane {
  readonly id: string;
  readonly title: string;
  readonly hypothesis: string;
  readonly status: GoalWorkingLaneStatus;
  readonly expectedTimeToSignal?: string | null;
  readonly nextCommit?: string | null;
  readonly evidenceRefs?: readonly string[];
  readonly falsifiedReason?: string | null;
  readonly updatedAt: string;
}

export interface GoalWorkingBlocker {
  readonly id: string;
  readonly summary: string;
  readonly ownerAction: string;
  readonly severity: "hard_stop" | "degraded";
  readonly raisedAt: string;
}

export interface GoalLastRunOutcome {
  readonly runId: string;
  readonly at: string;
  readonly verdict: GoalRunOutcomeVerdict;
  readonly summary: string;
}

export interface GoalWorkingState {
  readonly schemaVersion: 1;
  readonly lanes: readonly GoalWorkingLane[];
  readonly blockers: readonly GoalWorkingBlocker[];
  readonly lastRunOutcome?: GoalLastRunOutcome | null;
  readonly consecutiveNoProgressRuns: number;
  readonly updatedAt: string;
}

export type GoalWorkingLanePatch = Omit<GoalWorkingLane, "updatedAt"> & { readonly updatedAt?: string };
export type GoalWorkingBlockerPatch = Omit<GoalWorkingBlocker, "raisedAt"> & { readonly raisedAt?: string };

export interface GoalWorkingStatePatch {
  readonly lanes?: readonly GoalWorkingLanePatch[];
  readonly blockers?: readonly GoalWorkingBlockerPatch[];
  readonly removeLaneIds?: readonly string[];
  readonly removeBlockerIds?: readonly string[];
  readonly lastRunOutcome?: GoalLastRunOutcome | null;
  readonly consecutiveNoProgressRuns?: number;
}

export interface GoalRecord {
  /** Actual last writer of definition fields, not proof of authorization. Legacy values are unknown. */
  readonly definitionSources?: Readonly<Partial<Record<GoalDefinitionField, "owner" | "agent" | "unknown">>>;
  readonly id: string;
  readonly title: string;
  readonly objective: string;
  readonly successCriteria: string;
  readonly boundaries: string;
  /** @deprecated Legacy free-text stage label kept for backward compatibility; execution stages live on Tasks. */
  readonly stage: string;
  readonly status: GoalStatus;
  readonly workspacePath: string | null;
  readonly threadId: string;
  readonly assets: readonly GoalAssetRef[];
  /** Structured measurable progress (currency / number / duration / date / tasks). Null falls back to task counts. */
  readonly progress?: GoalProgressRecord | null;
  readonly workingState?: GoalWorkingState | null;
  readonly updatedAt: string;
}

export type GoalUpsertInput = Partial<Omit<GoalRecord, "updatedAt" | "definitionSources" | "progress">> & {
  readonly id?: string;
  readonly expectedUpdatedAt?: string;
  readonly progress?: GoalProgressInput | GoalProgressRecord | null;
  readonly workingState?: GoalWorkingState | null;
};

/** `needs_user`: the run reached its end, and a step of it waits for the person's decision. */
export type RhythmLastStatus =
  | "completed"
  | "failed"
  | "cancelled"
  | "timeout"
  | "needs_verification"
  | "skipped"
  | "needs_user"
  | "no_progress";

/** The intervals the source card offers; the closed set the action contract accepts. */
export type RhythmIntervalMinutes = 5 | 15 | 30 | 60 | 180;

/**
 * What a host action rhythm does when it fires. A closed set: one kind today. This is not a
 * capability catalog — the scheduler knows the kind, and a new kind is a code change plus an
 * executor, never a registry or a search.
 */
export type RhythmAction = {
  readonly kind: "inbox_sync";
  /** The inbox source's own id (`InboxSourceStatus.id`), never a package name. */
  readonly sourceId: string;
  /** The one interval the source card chose; cron is derived from it, never parsed back. */
  readonly intervalMinutes: RhythmIntervalMinutes;
  /** Optional cap for one pull; the source decides what it means. */
  readonly maxResults?: number;
};

export type RhythmSessionMode = "dedicated" | "fresh" | "goal";

export interface RhythmRecord {
  readonly id: string;
  readonly goalId: string | null;
  /** Null for an action rhythm: it runs as the host, with no partner and no conversation. */
  readonly partnerId: string | null;
  readonly title: string;
  readonly cronExpr: string;
  readonly prompt: string;
  readonly enabled: boolean;
  readonly lastRunAt: string | null;
  readonly nextRunAt: string | null;
  readonly consecutiveFailures: number;
  readonly lastError: string | null;
  readonly dedupeKey: string;
  /** Standard IANA timezone (e.g. `Asia/Shanghai`); null/omitted inherits the host's local timezone. */
  readonly timezone?: string | null;
  /** Optional wall-clock limit in minutes for a single execution (defaults to 20). */
  readonly timeoutMinutes?: number | null;
  /** Optional per-rhythm model override; null/omitted uses the partner/active model. */
  readonly model?: ModelSelection | null;
  /** Non-null while an execution slot is actively in flight; used for crash/restart reconciliation. */
  readonly runningSince?: string | null;
  /** Outcome of the latest execution attempt. */
  readonly lastStatus?: RhythmLastStatus | null;
  /** Thread that ran (or is running) this rhythm so the user can inspect logs and deliverables. */
  readonly lastThreadId?: string | null;
  /** Session isolation strategy: dedicated thread, fresh Pi session per run, or reuse goal thread. */
  readonly sessionMode?: RhythmSessionMode | null;
  /** What a host action rhythm does; null for a conversational rhythm. */
  readonly action?: RhythmAction | null;
  /** True when action_json existed but could not be parsed; never run as a prompt rhythm. */
  readonly actionInvalid?: boolean;
  /**
   * Pure Tick target (`kind:target`, v21): `task:<id>`, `goal:<id>`, or `inbox_source:<id>`.
   * Decouples timing (Tick) from work content (Task / Goal / Inbox Source); null for legacy prompt rhythms.
   */
  readonly targetRef?: string | null;
  /** True for one-shot scheduled triggers that automatically disable after firing (`runAt`). */
  readonly runOnce?: boolean;
  /** ISO timestamp for one-shot triggers (`runOnce: true`). */
  readonly runAt?: string | null;
  /**
   * When a run last ran through to its end (completed, or ended waiting for the person). Skipped,
   * failed and cancelled attempts move `lastRunAt` but never this, so "it has not really run since
   * …" can be told from "it fired".
   */
  readonly lastCompletedAt?: string | null;
}

/** Read-only projection of a Task's bound Tick (`rhythms.target_ref = 'task:<id>'`). */
export interface TaskScheduleSummary {
  readonly rhythmId: string;
  readonly enabled: boolean;
  readonly runOnce: boolean;
  readonly runAt: string | null;
  readonly cronExpr: string;
  readonly timezone: string | null;
  readonly nextRunAt: string | null;
  readonly lastRunAt: string | null;
  readonly lastStatus: RhythmLastStatus | null;
}

export type InboxItemStatus = "unread" | "processed" | "archived";
export type InboxSnapshotStatus = "none" | "ok" | "partial" | "failed";

export type InboxPart =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "url"; readonly url: string; readonly title?: string }
  | { readonly kind: "image"; readonly blobPath: string; readonly mimeType: string; readonly alt?: string }
  | { readonly kind: "file"; readonly blobPath: string; readonly fileName: string; readonly mimeType: string };

export interface InboxItemRecord {
  readonly id: string;
  readonly sourceExtensionId: string;
  readonly externalId: string | null;
  readonly title: string;
  readonly parts: readonly InboxPart[];
  readonly snapshotText: string | null;
  readonly snapshotStatus: InboxSnapshotStatus;
  readonly status: InboxItemStatus;
  readonly threadId: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface InboxListQuery {
  readonly status?: InboxItemStatus;
  readonly sourceExtensionId?: string;
  readonly search?: string;
  readonly from?: string | null;
  readonly to?: string | null;
  readonly limit?: number;
  readonly cursor?: string | null;
}

export interface InboxStatusCounts {
  readonly unread: number;
  readonly processed: number;
  readonly archived: number;
  readonly all: number;
}

export interface ExtensionCursorRecord {
  readonly extensionId: string;
  readonly cursorKey: string;
  readonly cursorValue: string;
  readonly watchedRefs: readonly string[];
  readonly updatedAt: string;
  readonly lastError: string | null;
  readonly failCount: number;
}

export type ApprovalStatus = "pending" | "approved" | "denied" | "expired";

export interface ApprovalRecord {
  readonly id: string;
  readonly threadId: string;
  readonly partnerId: string;
  readonly toolName: string;
  readonly actionSummary: string;
  readonly payloadJson: string;
  readonly idempotencyKey: string;
  readonly status: ApprovalStatus;
  readonly createdAt: string;
  readonly resolvedAt: string | null;
  /** The tool declared itself destructive (an MCP `destructiveHint`): "always allow" is never offered for it. */
  readonly destructive?: boolean;
}

export type ActionAuditStatus = "pending" | "committed" | "failed" | "unknown";

export type ActionAuditVerificationOutcome = "confirmed_executed" | "confirmed_not_executed" | "still_unknown";

/** A person's later check of an execution whose outward outcome was unknown. Kept apart from the execution status. */
export interface ActionAuditVerification {
  readonly outcome: ActionAuditVerificationOutcome;
  readonly evidence: string;
  readonly note?: string;
  readonly verifiedAt: string;
  readonly operator: "user";
  readonly source: "manual_verification";
}

export interface ActionAuditRecord {
  readonly id: string;
  readonly idempotencyKey: string;
  readonly approvalId: string | null;
  readonly threadId: string;
  readonly toolName: string;
  readonly targetSummary: string;
  readonly status: ActionAuditStatus;
  readonly externalReceiptJson: string | null;
  readonly createdAt: string;
  /** Present once the person verified an `unknown` action; execution `status` is never rewritten by it. */
  readonly verification?: ActionAuditVerification | null;
  readonly verifiedAt?: string | null;
}

export interface ActionAuditListQuery {
  readonly status?: ActionAuditStatus;
  /** `unresolved`: unknown rows with no verification or a still-unknown one. Default: newest first. */
  readonly filter?: "all" | "unresolved" | "verified";
  readonly limit?: number;
  readonly cursor?: string | null;
}

export interface ActionAuditVerificationInput {
  readonly auditId: string;
  readonly outcome: ActionAuditVerificationOutcome;
  readonly evidence: string;
  readonly note?: string;
}

/**
 * An outward action a run nobody watched could not take, kept until the person's word.
 * Approving is not executing: it queues one more unattended run in the same conversation, and the
 * one call that matches — same conversation, same tool, same arguments — goes through the usual
 * audit. Nothing is ever dispatched from the click itself.
 */
export type ProposalStatus =
  | "pending"
  /** The person approved; the run that is to take the step is queued or going. */
  | "approved"
  /** That run took the step; its outcome is not in yet. */
  | "executing"
  | "executed"
  /** The person turned it down, with what they said. */
  | "denied"
  /** Approved, but the run that was to take it ended without taking it. */
  | "stale"
  /** Taken and failed; the receipt says why. */
  | "failed";

export interface ActionProposalRecord {
  readonly id: string;
  readonly threadId: string;
  readonly partnerId: string;
  readonly goalId: string | null;
  readonly rhythmId: string | null;
  readonly toolName: string;
  readonly actionSummary: string;
  /** What the card shows: the call's arguments with the fields the surface adds, secrets redacted. */
  readonly payloadJson: string;
  /** `sha256(toolName + canonical arguments)`: the run that resumes must match it exactly. */
  readonly inputDigest: string;
  /** The arguments as the model gave them, checked to carry nothing secret; replayed verbatim. */
  readonly rawInputJson: string;
  readonly status: ProposalStatus;
  /** A refusal that asked for a change: the run was told to hand the step back again, revised. */
  readonly reviseRequested: boolean;
  /** What the person said, or why the step is in its status. */
  readonly note: string | null;
  /** `proposal:<id>` when the resume run took the step; an approval's id when the same call was sent from the conversation. */
  readonly approvalId: string | null;
  readonly createdAt: string;
  readonly decidedAt: string | null;
  readonly executedAt: string | null;
}

export type PartnerRole = "boss" | "worker";
/** Built-in runtime IDs plus open IDs contributed by enabled Partner extensions. */
export type PartnerRuntimeKind = "pi-session" | "acp" | "cli" | (string & {});

/** What a partner is good at: built-in presets plus any open domain capability label. */
export type BuiltinPartnerCapability = "design" | "review" | "implement" | "research";
export type PartnerCapability = string;

export const PARTNER_CAPABILITIES: readonly BuiltinPartnerCapability[] = [
  "design",
  "review",
  "implement",
  "research",
];

export interface ModelSelection {
  readonly provider: string;
  readonly modelId: string;
}

/** The four reasoning tiers the main agent routes by: rules only, never an extra model call. */
export type ModelTier = "fast" | "reasoning" | "critical" | "vision";

export interface ModelTierPolicy {
  readonly primary: ModelSelection;
  /** Ordered same-tier backups used when the primary is rate-limited or its stream is cut. */
  readonly fallback?: readonly ModelSelection[];
  /**
   * Whether the tier may fall back to a weaker/other model when the primary fails or is unavailable.
   * Defaults to true for fast/reasoning/vision and false for critical (never silently downgrade).
   */
  readonly allowQualityDowngrade?: boolean;
}

export interface ModelPolicyConfig {
  readonly fast?: ModelTierPolicy;
  readonly reasoning?: ModelTierPolicy;
  readonly critical?: ModelTierPolicy;
  readonly vision?: ModelTierPolicy;
}

export interface PartnerConfig {
  readonly id: string;
  readonly name: string;
  readonly role: PartnerRole;
  readonly runtime: PartnerRuntimeKind;
  readonly description: string;
  readonly model: ModelSelection | null;
  readonly promptFile: string;
  readonly allowedTools: readonly string[] | null;
  /**
   * D2 worker 只读背景授权（仅 pi-session worker）：knowledge / assets / artifacts 三类。
   * 缺省 = 三类全开（Owner 2026-12-20 拍板「内部可读」）；`[]` = 显式全关。桥接层按
   * 白名单类 ∩ 会话工具判权把关，写类与管理类不受此影响、恒禁。
   */
  readonly workerReadGrants?: readonly ("knowledge" | "assets" | "artifacts")[];
  readonly defaultSkills: readonly string[];
  readonly defaultCwd: string | null;
  readonly acpCommand?: string | null;
  readonly acpArgs?: readonly string[];
  /** For an ACP/CLI worker: sign-in files under the home directory that are its own and it may read (none by default). */
  readonly acpSignInPaths?: readonly string[];
  /** For a CLI worker: references a preset in `CLI_RUNTIME_PRESETS` (e.g. "claude-cli", "codex-cli"). */
  readonly cliPresetId?: string | null;
  /** Optional opaque connection selector consumed only by the selected Partner extension. */
  readonly runtimeServerId?: string | null;
  /**
   * For an ACP worker: the agent's own session mode (its permission posture, e.g. yolo/auto/acceptEdits),
   * matched against what the agent advertises. null follows the agent's default.
   */
  readonly acpMode?: string | null;
  readonly avatar?: string | null;
  /** What this partner is good at (design / review / implement / research). */
  readonly capabilities?: readonly PartnerCapability[];
  /** Subscription or quota pool this partner consumes (e.g. "openai-sub", "glm-coding-plan"). */
  readonly resourcePoolId?: string | null;
  /** Read-only design/review partner: the kernel sandbox forbids modifying workspace files. Defaults to false. */
  readonly readOnlyWorkspace?: boolean;
  /** Whether the partner may use configured MCP servers. Default available; explicit false disables. Action-level safety still applies. */
  readonly allowMcp?: boolean;
  readonly enabled: boolean;
}

export type PartnerJobStatus =
  | "queued"
  | "running"
  | "completed"
  | "failed"
  | "cancelled"
  | "needs_user";

/** Pure read-only UI projection for session-scoped partner job focus (zero business logic). */
export interface ThreadJobFocus {
  readonly activeJobs: readonly PartnerJobRecord[];
  readonly latestActiveJob: PartnerJobRecord | null;
  readonly needsUserCount: number;
  readonly hasActiveJobs: boolean;
}

const JOB_STATUS_RANK: Readonly<Record<PartnerJobStatus, number>> = {
  needs_user: 0,
  running: 1,
  queued: 2,
  failed: 3,
  cancelled: 4,
  completed: 5,
};

function isLiveJobStatus(status: PartnerJobStatus): boolean {
  return status === "queued" || status === "running" || status === "needs_user";
}

function compareJobsByLatest(a: PartnerJobRecord, b: PartnerJobRecord): number {
  const rankDiff = JOB_STATUS_RANK[a.status] - JOB_STATUS_RANK[b.status];
  if (rankDiff !== 0) return rankDiff;
  const timeDiff = Date.parse(b.createdAt) - Date.parse(a.createdAt);
  if (!Number.isNaN(timeDiff) && timeDiff !== 0) return timeDiff;
  return b.id.localeCompare(a.id);
}

/**
 * Selects only the currently in-flight / awaiting-user jobs belonging to `threadId`,
 * ordered so the latest round leads without coupling UI components to task/approval state.
 */
export function selectThreadJobFocus(
  jobs: readonly PartnerJobRecord[],
  threadId: string,
): ThreadJobFocus {
  const activeJobs = jobs
    .filter((job) => job.parentThreadId === threadId && isLiveJobStatus(job.status))
    .sort(compareJobsByLatest);
  const needsUserCount = activeJobs.filter((job) => job.status === "needs_user").length;
  return {
    activeJobs,
    latestActiveJob: activeJobs[0] ?? null,
    needsUserCount,
    hasActiveJobs: activeJobs.length > 0,
  };
}

/** Pure UI summary of a partner job's actionable blocker / headline (zero business logic). */
export interface PartnerJobHeadline {
  readonly statusLabel: string;
  readonly headline: string;
  readonly isAttention: boolean;
  readonly canCancel: boolean;
}

/**
 * Derives a compact, zero-noise control-plane headline for a partner job from its
 * persisted status and summary, keeping task/approval state machines out of views.
 */
export function describePartnerJobHeadline(
  job: Pick<PartnerJobRecord, "status" | "prompt" | "resultSummary">,
): PartnerJobHeadline {
  const summary = job.resultSummary?.trim() ?? "";
  const firstLine = summary.split(/\r?\n/u)[0]?.trim() ?? "";
  const promptLine = job.prompt.trim().split(/\r?\n/u)[0]?.trim() ?? "";
  switch (job.status) {
    case "needs_user":
      return {
        statusLabel: "待处理",
        headline: firstLine || "需要用户确认、登录或授权后继续",
        isAttention: true,
        canCancel: true,
      };
    case "running":
      return {
        statusLabel: "运行中",
        headline: firstLine || promptLine || "正在执行",
        isAttention: false,
        canCancel: true,
      };
    case "queued":
      return {
        statusLabel: "排队中",
        headline: firstLine || promptLine || "等待调度",
        isAttention: false,
        canCancel: true,
      };
    case "completed":
      return {
        statusLabel: "已完成",
        headline: firstLine || "已完成",
        isAttention: false,
        canCancel: false,
      };
    case "failed":
      return {
        statusLabel: "执行失败",
        headline: firstLine || "执行失败，请查看详情或核对",
        isAttention: true,
        canCancel: false,
      };
    case "cancelled":
      return {
        statusLabel: "已取消",
        headline: firstLine || "已取消",
        isAttention: false,
        canCancel: false,
      };
  }
}

export type PartnerTerminalStatus = "completed" | "failed" | "cancelled" | "needs_user";

export interface PartnerJobRecord {
  readonly id: string;
  readonly parentThreadId: string;
  readonly partnerId: string;
  readonly runtime: PartnerRuntimeKind;
  readonly prompt: string;
  readonly cwd: string;
  readonly expectedOutput?: string | null;
  readonly contextRefs?: readonly string[];
  /** Versioned, path-free dispatch manifest JSON. Ephemeral local paths are created only at run time. */
  readonly dispatchManifestJson?: string | null;
  readonly externalSessionId: string | null;
  readonly status: PartnerJobStatus;
  readonly resultSummary: string | null;
  readonly artifacts: readonly string[];
  readonly tokenUsageJson: string | null;
  readonly createdAt: string;
  readonly finishedAt: string | null;
}

/** Meaningful lifecycle transitions of one partner job; facts only, no secrets or full payloads. */
export type PartnerJobEventType =
  | "created"
  | "dispatch_sent"
  | "external_thread_linked"
  | "running"
  | "needs_user"
  | "resumed"
  | "completed"
  | "failed"
  | "cancelled"
  | "reconciliation_required"
  | "reconciled"
  | "tool_evidence"
  | "output_stored";

export interface PartnerJobEventRecord {
  readonly id: string;
  readonly jobId: string;
  readonly eventType: PartnerJobEventType;
  /** One short human line; bounded by the writer. */
  readonly summary: string;
  /** Small structured context (external ids, status); never secrets, prompts or transcripts. */
  readonly metadataJson: string | null;
  readonly createdAt: string;
}

export type TelemetryRunStatus = "running" | "completed" | "failed" | "cancelled" | "interrupted";
/** What the person is looking for in the run history; blocked means the host stopped a call. */
export type TelemetryRunFilter = "all" | "failed" | "blocked";

export interface RunTelemetryRecord {
  readonly id: string;
  readonly threadId: string;
  readonly partnerId: string;
  readonly triggerSource: TelemetryTriggerSource;
  readonly rhythmId?: string | null;
  readonly goalId?: string | null;
  /** Optional persistent work item this execution advances. */
  readonly taskId?: string | null;
  readonly modelId: string;
  readonly startContextTokens: number;
  readonly totalInputTokens: number;
  readonly totalOutputTokens: number;
  readonly toolCalls: number;
  /** Tools that ran and failed; a call the host stopped is not among them. */
  readonly toolErrors: number;
  /** Calls the host stopped where nobody refused: a redline, the workspace boundary, a duplicate of one already done, a card nobody answered in time. */
  readonly blockedToolCalls: number;
  /** Calls the person refused — and only those: a decision nobody made is not counted here. */
  readonly rejectedToolCalls: number;
  readonly errorBreakdownJson: string;
  /** What the built-in browser did during the run, as JSON: tool counts and time, approvals, handoffs, crashes. */
  readonly browserJson: string;
  readonly status: TelemetryRunStatus;
  readonly durationMs: number;
  readonly createdAt: string;
  /** Optional turn id correlating this run with chat stream events. */
  readonly turnId?: string | null;
  /** ISO timestamp when the run began executing. */
  readonly startedAt?: string | null;
  /** ISO timestamp when the run settled (null while running). */
  readonly finishedAt?: string | null;
  /** Compact summary of the latest tool step or interruption reason (<= 200 chars). */
  readonly lastStepSummary?: string | null;
  /** Estimated USD cost for this run (0 when model pricing is unconfigured). */
  readonly costUsd?: number;
}

export interface RunTelemetryListQuery {
  readonly threadId?: string;
  readonly taskId?: string;
  readonly rhythmId?: string;
  readonly runId?: string;
  /** `failed`: runs that ended in failure. `blocked`: runs where the host stopped at least one call. */
  readonly filter?: TelemetryRunFilter;
  readonly triggerSource?: TelemetryTriggerSource;
  readonly limit?: number;
  readonly cursor?: string | null;
}

export const BUILTIN_ARTIFACT_KINDS = ["file", "url", "report", "code_diff", "attachment"] as const;
export type BuiltinArtifactKind = (typeof BUILTIN_ARTIFACT_KINDS)[number];
export type ArtifactKind = string;

export type ArtifactStatus = "produced" | "verified" | "superseded" | "missing" | "archived";

export type TaskStatus = "pending" | "running" | "waiting" | "blocked" | "done" | "cancelled";
export type TaskCompletionActor = "user" | "agent" | "run";
/** How a task starts execution (time-based scheduling lives strictly on Tick/rhythms via targetRef). */
export type TaskStartMode = "manual" | "immediate" | "on_dependencies";
/** Durable wake/trigger state for dependency-driven tasks (`on_dependencies`). */
export type TaskTriggerState = "idle" | "waiting_deps" | "pending_wake" | "triggered";

export interface TaskDependencySummary {
  readonly id: string;
  readonly title: string;
  readonly status: TaskStatus;
  readonly priority: number;
}

export interface TaskDeleteImpact {
  readonly task: TaskRecord;
  readonly children: readonly { readonly id: string; readonly title: string; readonly status: TaskStatus }[];
  readonly hasLiveRun: boolean;
  readonly linkedJob: { readonly id: string; readonly status: PartnerJobStatus; readonly partnerId: string } | null;
  /** Present when the task carries a collaboration card: its hold and occupancy decide deletion. */
  readonly collaboration: { readonly hold: CollaborationHold; readonly activeJobId: string | null } | null;
  readonly canDelete: boolean;
  readonly reason: string | null;
}

/**
 * Execution eligibility of one stage (V2.1 F4): `unlocked` only means the right to work has opened —
 * never that anything was dispatched or started. Busy state derives from subtasks, collaboration
 * cards and real partner jobs, never from this.
 */
export type TaskStageUnlockStatus = "locked" | "pending_wake" | "unlocked";

/** One stage of a parent task's dynamic flow; the array it lives in is the execution order. */
export interface TaskFlowStage {
  /** Stable primary key ("stg-…"): reordering or inserting stages never changes it. */
  readonly id: string;
  /** User- or Agent-chosen name; a pure description, renaming never bumps the flow version. */
  readonly label: string;
  /** >= 1; bumped when the stage is re-locked/reset, distinguishing a new unlock key's domain. */
  readonly round: number;
  readonly unlockStatus: TaskStageUnlockStatus;
  /** Persistent idempotent unlock key for wake and startup recovery (F5); null while locked. */
  readonly unlockKey: string | null;
  readonly unlockedAt: string | null;
}

export interface TaskFlowStages {
  readonly schemaVersion: 1;
  readonly items: readonly TaskFlowStage[];
}

/** One stage-list change on a parent task (V2.1 §3.2). Renaming never bumps the flow version (F1). */
export type TaskFlowOperation =
  | { readonly kind: "add_stage"; readonly label: string }
  | { readonly kind: "rename_stage"; readonly stageId: string; readonly label: string }
  | { readonly kind: "reorder_stages"; readonly orderedStageIds: readonly string[] }
  | { readonly kind: "remove_stage"; readonly stageId: string };

/**
 * One structured input reference stored on a task (V2.1 §4.2): a `kind:target` ref plus provenance
 * metadata only — never the resource's content, and never a second, resolved copy of the address
 * outside `ref` itself. For `file:` the target IS the address and follows the kind registry's
 * own spelling (`resourceRefs.ts`: `~/…`, `/…`, or a workspace-relative path); parsing this ref is
 * a syntax gate, never a read authorization — reads re-authorize per kind through the resolver.
 */
export interface TaskInputRefEntry {
  readonly ref: string;
  readonly label?: string;
  readonly addedBy: "user" | "agent";
  readonly originThreadId: string | null;
  readonly addedAt: string;
}

export interface TaskRecord {
  readonly id: string;
  readonly goalId: string | null;
  readonly parentTaskId: string | null;
  /** The parent stage (stable id) this child hangs from; null until linked to a stage. */
  readonly stepId: string | null;
  /** Parent-coordination flow version (V2.1 F1–F3): +1 per semantic write; plain rows carry 1. */
  readonly flowVersion: number;
  /** This task's own ordered dynamic stages; null on tasks without a flow. */
  readonly stages: TaskFlowStages | null;
  /** Structured input references; null when none were attached. */
  readonly inputRefs: readonly TaskInputRefEntry[] | null;
  readonly title: string;
  /** Concrete work to perform; unlike a Goal, this is an actionable unit of work. */
  readonly description: string;
  /** Constraints, exclusions, and execution boundaries for this task. */
  readonly boundaries: string;
  /** Observable conditions the Agent uses to decide whether the work is complete. */
  readonly acceptanceCriteria: string;
  /** Durable checkpoint across Runs: completed work, decisions, open issues, and current state. */
  readonly progressSummary: string;
  readonly status: TaskStatus;
  /** 1 = highest priority, 2 = normal (default), 3 = low. */
  readonly priority: number;
  /** Manual execution order (smaller runs first within same priority / manual queue). */
  readonly sortOrder?: number;
  /** How this task starts (v21; time schedules live on Tick/rhythms via `targetRef`). */
  readonly startMode?: TaskStartMode;
  /** Durable dependency-relay wake state (v21). */
  readonly triggerState?: TaskTriggerState;
  /** Persistent idempotent wake key used by dependency auto-relay + NotificationService. */
  readonly triggerKey?: string | null;
  /** Timestamp of the last dependency-relay trigger wake. */
  readonly lastTriggeredAt?: string | null;
  readonly blockedReason: string | null;
  readonly nextAction: string | null;
  readonly threadId: string | null;
  readonly partnerJobId: string | null;
  readonly dueAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly completedAt: string | null;
  /** Who confirmed completion: the person, the Agent, or a run. Null unless done. */
  readonly completedBy: TaskCompletionActor | null;
  readonly completionNote?: string | null;
  /** v26: 宿主直派任务的目录归属；空则回退 goal.workspacePath / 线程工作区。 */
  readonly executionCwd?: string | null;
}

export interface TaskUpsertInput {
  readonly id?: string;
  readonly goalId?: string | null;
  readonly parentTaskId?: string | null;
  /**
   * Parent-coordination flow-version CAS (V2.1 F2): when given on a semantic child write
   * (complete / cancel / reopen), the parent's `flow_version` must still equal it or the write
   * is refused with the current version. Absent → the coordinating transaction's own read of
   * the parent is the expectation (serialized by the SQLite write lock).
   */
  readonly expectedFlowVersion?: number;
  readonly title?: string;
  readonly description?: string;
  readonly boundaries?: string;
  readonly acceptanceCriteria?: string;
  readonly progressSummary?: string;
  readonly status?: TaskStatus;
  readonly priority?: number;
  /** Manual execution order (v21). */
  readonly sortOrder?: number;
  /** Execution start mode (v21; time schedules are bound via Tick/rhythms). */
  readonly startMode?: TaskStartMode;
  /** Optional peer dependency task IDs (`blocked by`) to set atomically with upsert. */
  readonly dependsOnTaskIds?: readonly string[];
  readonly blockedReason?: string | null;
  readonly nextAction?: string | null;
  readonly threadId?: string | null;
  readonly partnerJobId?: string | null;
  readonly dueAt?: string | null;
  readonly completionNote?: string | null;
  /** v26: 宿主直派任务的目录归属；未传时保持既有值（新建为 NULL）。 */
  readonly executionCwd?: string | null;
}

export interface ArtifactRecord {
  readonly id: string;
  readonly runId: string | null;
  readonly threadId: string;
  readonly goalId: string | null;
  readonly taskId?: string | null;
  readonly partnerJobId: string | null;
  readonly kind: ArtifactKind;
  readonly title: string;
  readonly location: string;
  readonly mimeType: string | null;
  readonly sizeBytes: number | null;
  readonly producer: string;
  readonly status: ArtifactStatus;
  readonly summary: string;
  readonly createdAt: string;
}

export interface ArtifactCreateInput {
  readonly runId?: string | null;
  readonly threadId: string;
  readonly goalId?: string | null;
  readonly taskId?: string | null;
  readonly partnerJobId?: string | null;
  readonly kind: ArtifactKind;
  readonly title: string;
  readonly location: string;
  readonly mimeType?: string | null;
  readonly sizeBytes?: number | null;
  readonly producer: string;
  readonly status?: ArtifactStatus;
  readonly summary?: string;
}

export interface BrowserProfileConfig {
  readonly id: string;
  readonly name: string;
  readonly purpose: string;
  readonly partition: string;
  readonly defaultUrl: string;
}

export type ThemePreference = "dark" | "light" | "system";

export interface ApprovedToolGrant {
  readonly toolName: string;
  readonly serverName: string;
  readonly serverSignature: string;
  readonly grantedAt: string;
}

export interface BudgetConfig {
  /** Retained for display/back-compat only. Since S1 (2026-12-19) spend is recorded and shown, never enforced — no cap stops or pauses anything. */
  readonly dailyHardCapUsd?: number | null;
  /** Retained for display/back-compat only; no enforcement since S1. */
  readonly perRunHardCapUsd?: number | null;
  /** Retained for display/back-compat only. */
  readonly warnRatio?: number;
  /** Retained for display/back-compat only; nothing pauses rhythms on spend since S1. */
  readonly onDailyCapExceeded?: "warn_only" | "pause_rhythms";
}

export type McpExposureMode = "direct" | "deferred" | "codemode" | "hidden";

/**
 * How an MCP server's calls are judged: `standard` (the person added it; only irreversibly outward
 * actions ask) or `strict` (every non-read-only call asks). Absent or unreadable = standard, except
 * that a server whose configuration cannot be resolved at all is treated as strict (fail-closed).
 */
export type McpServerTrust = "standard" | "strict";
export type PermissionMode = "auto" | "manual" | "skip";

/** Ordinary local filesystem writes, independent of conversation context and action approvals.
 * "context" preserves pre-existing directory grants; "directories" uses only explicit roots
 * (empty = no persistent ordinary-file writes); "full" requires a user's explicit grant. */
export type FileWriteAccess =
  | { readonly mode: "context" }
  | { readonly mode: "directories"; readonly roots: readonly string[] }
  | { readonly mode: "full" };

export interface PermissionPolicy {
  readonly schemaVersion: 1;
  readonly mode: PermissionMode;
  readonly fileWriteAccess?: FileWriteAccess;
  /** Explicit owner opt-in; never inferred from ordinary full file grants. */
  readonly localExecution?: "sandboxed" | "full";
  readonly allowSites: readonly string[];
  readonly allowTools: readonly string[];
  /**
   * Capabilities the person allowed for good, so the gate that asks for one does not (today: `scripts`,
   * for page scripts). It covers that gate only: an outward action is never allowed by it.
   */
  readonly allowCapabilities: readonly string[];
  readonly ask: readonly string[];
  readonly deny: readonly string[];
}

export type ConversationPermissionPreset = "inherit" | "default" | "full";
export interface ConversationPermissionView {
  readonly preset: ConversationPermissionPreset;
  readonly policy: PermissionPolicy;
  readonly canFullAccess: boolean;
}

export interface AppConfig {
  /** Owner-selected directories of original reference documents; never writable through knowledge tools. */
  readonly knowledgeRoots?: readonly string[];
  /** User-selected local light apps to launch on APP startup. Missing means on demand. */
  readonly autoStartLightAppIds?: readonly string[];
  readonly schemaVersion: 1;
  readonly theme: ThemePreference;
  readonly locale: "zh-CN" | "en-US";
  readonly defaultWorkspacePath: string | null;
  readonly activeModel: ModelSelection | null;
  /** Optional four-tier routing policy; when no tier is configured, model selection keeps its existing precedence. */
  readonly modelPolicy?: ModelPolicyConfig;
  readonly rhythmsEnabled: boolean;
  /** Global ceiling on simultaneously running rhythms (defaults to 3 since S1 2026-12-19). */
  readonly maxConcurrentRhythms?: number;
  /** One-shot marker: the pre-S1 default of 1 has already been lifted on this install. Host-written only. */
  readonly legacyRhythmConcurrencyMigrated?: boolean;
  /** Launch Jinn automatically when signing into macOS. */
  readonly openAtLogin?: boolean;
  readonly memoryTokenBudgetWarning: number;
  /** Server-signature-bound non-destructive MCP tool grants ("always allow this tool"). */
  readonly approvedToolGrants?: readonly ApprovedToolGrant[];
  /** Optional soft/hard spending guardrails for autonomous commercial runs. */
  readonly budget?: BudgetConfig;
  /** ISO timestamp when the user dismissed the one-time MCP deferred-loadout notice. */
  readonly mcpLoadoutNoticeAcknowledgedAt?: string;
  /** Browser page engine: real per-identity Chrome profiles (new) or the Electron embedded view (legacy). */
  readonly browserRuntime?: "chrome-profile" | "electron-legacy";
  /** Optional local debug mode for Context Inspector: captures redacted full request/prompt/tool/execution details in RAM. */
  readonly debugContextInspector?: boolean;
}

export type ExtensionSourceKind =
  | "jinn-builtin"
  | "official-optional"
  | "community-package"
  | "local-extension"
  | "mcp-server";

export interface ManagedExtensionInfo {
  readonly id: string;
  readonly name: string;
  /** Human-readable display name from `package.json` (`jinn.displayName` or `displayName`), separate from the system package name. */
  readonly displayName?: string | null;
  readonly sourceKind: ExtensionSourceKind;
  readonly enabled: boolean;
  /** Named in the configuration — a built-in, or an entry in the package list — so it can be taken out of it. */
  readonly configured: boolean;
  readonly locked: boolean;
  readonly version: string | null;
  readonly tools: readonly string[];
  readonly skills: readonly string[];
  readonly status: "ready" | "configured" | "disabled" | "error";
  readonly errorMessage: string | null;
  /** With `status: "error"`: whether the package could not be installed, or was installed and failed to load. */
  readonly errorKind?: "install" | "load";
  /** Loaded and usable, but Pi said something about it the person should know (a misplaced dependency, a replaced built-in). */
  readonly warningMessage?: string | null;
  /** `package.json` description; empty when the package has none. */
  readonly description?: string;
  readonly author?: string | null;
  readonly homepage?: string | null;
  readonly license?: string | null;
  /** The package directory, or a local extension's file path. */
  readonly installedPath?: string | null;
  /** The configured source this package was installed from, when it came from npm or Git. */
  readonly installSource?: string | null;
  /** HostBridge facets the package may use; empty for third-party code, which the host grants nothing. */
  readonly hostFacets?: readonly string[];
}

/** Who started a run: a person, a schedule, a worker's return, an inbox batch — or the run is itself a worker's job. */
export type TelemetryTriggerSource = "user" | "rhythm" | "worker_callback" | "inbox" | "partner_job";
/** The sources that start a turn on a thread through a prompt. */
export type TurnTriggerSource = Exclude<TelemetryTriggerSource, "partner_job">;

// ---------------------------------------------------------------------------
// Task collaboration (v18):
// one snapshot row per collaborated Task plus its append-only event history.
// Ordinary Tasks keep working without any of this; the SQL lives in TaskRepository.
// ---------------------------------------------------------------------------

/** Which stage a collaboration card is in. */
export type CollaborationPhase = "plan" | "execute" | "review" | "settle";

/** Why a card is not advancing; `none` means it is. */
export type CollaborationHold = "none" | "paused" | "input" | "reconcile";

/** The append-only event kinds of a collaboration card. */
export type CollaborationEventKind =
  | "arrange"
  | "start"
  | "change"
  | "dispatch"
  | "receipt"
  | "delivery"
  | "verdict"
  | "pause"
  | "resume"
  | "reconcile"
  | "close"
  | "reopen";

/** A person, the Agent, a partner or the host itself, with the identity the trusted entry produced. */
export interface CollaborationSubject {
  readonly kind: "user" | "agent" | "partner" | "system";
  readonly id: string;
  readonly displayName: string;
  /** Identity provenance from the trusted entry; opaque to the store, recorded verbatim. */
  readonly sourceFingerprint?: string;
}

/**
 * The five roles a card carries (proposal unknown stays null — history is never guessed).
 * `reviewer: null` is the V2.1 免验收 mode (dynamic-flow §2): no independent reviewer, the card
 * settles through the direct-no-review branch — every review/verdict door refuses such cards.
 */
export interface CollaborationRoles {
  readonly schemaVersion: 1;
  readonly proposer: CollaborationSubject | null;
  readonly registeredBy: CollaborationSubject;
  readonly planner: CollaborationSubject | null;
  readonly executor: CollaborationSubject;
  readonly reviewer: CollaborationSubject | null;
}

/** One acceptance criterion: a stable id and non-empty text; text changes make a new id. */
export interface CollaborationCriterion {
  readonly id: string;
  readonly text: string;
}

export interface CollaborationCriteria {
  readonly schemaVersion: 1;
  readonly items: readonly CollaborationCriterion[];
}

/** The authoritative state of one collaborated Task; `revision` is the optimistic-lock version. */
export interface TaskCollaborationRecord {
  readonly taskId: string;
  readonly revision: number;
  readonly definitionVersion: number;
  readonly phase: CollaborationPhase;
  readonly startedEventId: string | null;
  readonly hold: CollaborationHold;
  readonly holdReason: string | null;
  readonly roles: CollaborationRoles;
  readonly criteria: CollaborationCriteria;
  readonly activeJobId: string | null;
  readonly deliveryEventId: string | null;
  readonly verdictEventId: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** One immutable entry of a card's history; the last `seq` always equals the snapshot `revision`. */
export interface TaskCollaborationEventRecord {
  readonly id: string;
  readonly taskId: string;
  readonly seq: number;
  readonly definitionVersion: number;
  readonly kind: CollaborationEventKind;
  readonly actor: CollaborationSubject;
  readonly createdAt: string;
  /** Idempotency key inside the card (deterministic ones like `receipt:<jobId>` included). */
  readonly operationId: string;
  /** Digest of the request the operation carried; same key with a different digest is refused. */
  readonly requestDigest: string;
  readonly partnerJobId: string | null;
  readonly relatedEventId: string | null;
  readonly payload: CollaborationEventPayload;
}

/**
 * The versioned envelope every payload is written in. Version 1 carries its fields; an unknown
 * version stays readable as basic information but is refused for new writes.
 */
export type CollaborationEventPayload =
  | { readonly schemaVersion: 1; readonly fields: unknown }
  | { readonly schemaVersion: number; readonly fields: null };

/** What a writer may submit: version 1 only. */
export interface CollaborationEventPayloadInput {
  readonly schemaVersion: 1;
  readonly fields: unknown;
}
