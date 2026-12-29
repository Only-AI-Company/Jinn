/**
 * Records the host hands to extensions, in the host's own shape. Part of the contract `index.ts`
 * re-exports; nothing here has a runtime footprint.
 */

import type { GoalProgressInput, GoalProgressRecord } from "./goalProgress";

export type HostApprovalStatus = "pending" | "approved" | "denied" | "expired";
export type HostActionAuditStatus = "pending" | "committed" | "failed" | "unknown";
export type HostInboxItemStatus = "unread" | "processed" | "archived";
export type HostInboxSnapshotStatus = "none" | "ok" | "partial" | "failed";
export type HostGoalStatus = "active" | "paused" | "achieved" | "archived";
export type HostPartnerRole = "boss" | "worker";
/** Built-in runtime IDs plus open IDs contributed by enabled Partner extensions. */
export type HostPartnerRuntimeKind = "pi-session" | "acp" | "cli" | (string & {});
export type HostPartnerCapability = string;
export type HostPartnerJobStatus =
  | "queued"
  | "running"
  | "completed"
  | "failed"
  | "cancelled"
  | "needs_user";
export type HostTelemetryTriggerSource = "user" | "rhythm" | "worker_callback" | "inbox";
export type HostTelemetryRunStatus = "completed" | "failed" | "cancelled";
export type HostExtensionSourceKind =
  | "jinn-builtin"
  | "official-optional"
  | "community-package"
  | "local-extension"
  | "mcp-server";

export interface HostModelSelection {
  readonly provider: string;
  readonly modelId: string;
}

export interface HostApprovalRecord {
  readonly id: string;
  readonly threadId: string;
  readonly partnerId: string;
  readonly toolName: string;
  readonly actionSummary: string;
  readonly payloadJson: string;
  readonly idempotencyKey: string;
  readonly status: HostApprovalStatus;
  readonly createdAt: string;
  readonly resolvedAt: string | null;
}

export interface HostActionAuditRecord {
  readonly id: string;
  readonly idempotencyKey: string;
  readonly approvalId: string | null;
  readonly threadId: string;
  readonly toolName: string;
  readonly targetSummary: string;
  readonly status: HostActionAuditStatus;
  readonly externalReceiptJson: string | null;
  readonly createdAt: string;
}

/** One open tab of the embedded browser, as the model is told about it. */
export interface HostBrowserTab {
  readonly tabId: string;
  readonly profileId: string;
  readonly profileName: string;
  readonly url: string;
  readonly title: string;
  /** The tab the user is looking at in the workbench right now. */
  readonly visible: boolean;
  readonly loading: boolean;
  /** False until a page was opened in it: there is nothing to read yet. */
  readonly opened: boolean;
}

/** The one browser state the model is told: every open tab, and which one the user sees. */
export interface HostBrowserState {
  readonly activeTabId: string | null;
  readonly tabs: readonly HostBrowserTab[];
}

export interface HostExtensionCursorRecord {
  readonly extensionId: string;
  readonly cursorKey: string;
  readonly cursorValue: string;
  readonly watchedRefs: readonly string[];
  readonly updatedAt: string;
  readonly lastError: string | null;
  readonly failCount: number;
}

export interface HostGoalAssetRef {
  readonly label: string;
  readonly kind: string;
  readonly target: string;
}

export type HostGoalDefinitionField = "title" | "objective" | "successCriteria" | "boundaries" | "progress";
export type HostGoalRunOutcomeVerdict = "world_changed" | "proposal_queued" | "deliverable_built" | "blocker_escalated" | "no_progress";
export type HostGoalWorkingLaneStatus = "active" | "waiting_owner" | "waiting_external" | "deferred" | "validated" | "falsified";
export interface HostGoalWorkingLane {
  readonly id: string;
  readonly title: string;
  readonly hypothesis: string;
  readonly status: HostGoalWorkingLaneStatus;
  readonly expectedTimeToSignal?: string | null;
  readonly nextCommit?: string | null;
  readonly evidenceRefs?: readonly string[];
  readonly falsifiedReason?: string | null;
  readonly updatedAt: string;
}
export interface HostGoalWorkingBlocker {
  readonly id: string;
  readonly summary: string;
  readonly ownerAction: string;
  readonly severity: "hard_stop" | "degraded";
  readonly raisedAt: string;
}
export interface HostGoalLastRunOutcome {
  readonly runId: string;
  readonly at: string;
  readonly verdict: HostGoalRunOutcomeVerdict;
  readonly summary: string;
}
export interface HostGoalWorkingState {
  readonly schemaVersion: 1;
  readonly lanes: readonly HostGoalWorkingLane[];
  readonly blockers: readonly HostGoalWorkingBlocker[];
  readonly lastRunOutcome?: HostGoalLastRunOutcome | null;
  readonly consecutiveNoProgressRuns: number;
  readonly updatedAt: string;
}
export interface HostGoalWorkingStatePatch {
  readonly lanes?: readonly (Omit<HostGoalWorkingLane, "updatedAt"> & { readonly updatedAt?: string })[];
  readonly blockers?: readonly (Omit<HostGoalWorkingBlocker, "raisedAt"> & { readonly raisedAt?: string })[];
  readonly removeLaneIds?: readonly string[];
  readonly removeBlockerIds?: readonly string[];
}

export interface HostGoalRecord {
  /** Actual last writer of definition fields, not proof of authorization. Legacy values are unknown. */
  readonly definitionSources?: Readonly<Partial<Record<HostGoalDefinitionField, "owner" | "agent" | "unknown">>>;
  readonly id: string;
  readonly title: string;
  readonly objective: string;
  readonly successCriteria: string;
  readonly boundaries: string;
  /** @deprecated Legacy free-text stage label kept for backward compatibility; execution stages live on Tasks. */
  readonly stage: string;
  readonly status: HostGoalStatus;
  readonly workspacePath: string | null;
  readonly threadId: string;
  readonly assets: readonly HostGoalAssetRef[];
  /** Structured measurable progress (currency / number / duration / date / tasks). Null falls back to task counts. */
  readonly progress?: GoalProgressRecord | null;
  readonly workingState?: HostGoalWorkingState | null;
  readonly updatedAt: string;
}

export type HostGoalUpsertInput = Partial<Omit<HostGoalRecord, "updatedAt" | "definitionSources" | "progress">> & {
  readonly id?: string;
  readonly progress?: GoalProgressInput | GoalProgressRecord | null;
};

export type HostTaskStatus = "pending" | "running" | "waiting" | "blocked" | "done" | "cancelled";

/** Execution eligibility of one stage (V2.1 F4): `unlocked` never means dispatched or started. */
export type HostTaskStageUnlockStatus = "locked" | "pending_wake" | "unlocked";

export interface HostTaskFlowStage {
  readonly id: string;
  readonly label: string;
  readonly round: number;
  readonly unlockStatus: HostTaskStageUnlockStatus;
  readonly unlockKey: string | null;
  readonly unlockedAt: string | null;
}

export interface HostTaskFlowStages {
  readonly schemaVersion: 1;
  readonly items: readonly HostTaskFlowStage[];
}

/** One structured input reference on a task (V2.1 §4.2): ref + provenance only, never content. */
export interface HostTaskInputRefEntry {
  readonly ref: string;
  readonly label?: string;
  readonly addedBy: "user" | "agent";
  readonly originThreadId: string | null;
  readonly addedAt: string;
}

export interface HostTaskRecord {
  readonly executionCwd?: string | null;
  readonly id: string;
  readonly goalId: string | null;
  readonly parentTaskId: string | null;
  /** This child's stable stage id inside the parent's flow; null until linked. */
  readonly stepId?: string | null;
  /** Parent-coordination flow version (V2.1 F1–F3): the CAS anchor for stage writes. */
  readonly flowVersion?: number;
  /** This task's own ordered stages; null on tasks without a flow. */
  readonly stages?: HostTaskFlowStages | null;
  /** Structured input references; null when none were attached. */
  readonly inputRefs?: readonly HostTaskInputRefEntry[] | null;
  readonly title: string;
  readonly description: string;
  readonly boundaries: string;
  readonly acceptanceCriteria: string;
  readonly progressSummary: string;
  readonly status: HostTaskStatus;
  readonly priority: number;
  readonly sortOrder?: number;
  readonly startMode?: "manual" | "immediate" | "on_dependencies";
  readonly triggerState?: "idle" | "waiting_deps" | "pending_wake" | "triggered";
  readonly lastTriggeredAt?: string | null;
  readonly blockedReason: string | null;
  readonly nextAction: string | null;
  readonly threadId: string | null;
  readonly partnerJobId: string | null;
  readonly dueAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly completedAt: string | null;
  readonly completedBy?: "user" | "agent" | "run" | null;
  readonly completionNote?: string | null;
}

export interface HostTaskUpsertInput {
  readonly executionCwd?: string | null;
  readonly id?: string;
  readonly goalId?: string | null;
  readonly parentTaskId?: string | null;
  readonly title?: string;
  readonly description?: string;
  readonly boundaries?: string;
  readonly acceptanceCriteria?: string;
  readonly progressSummary?: string;
  readonly status?: HostTaskStatus;
  readonly priority?: number;
  readonly sortOrder?: number;
  readonly startMode?: "manual" | "immediate" | "on_dependencies";
  readonly dependsOnTaskIds?: readonly string[];
  readonly blockedReason?: string | null;
  readonly nextAction?: string | null;
  readonly threadId?: string | null;
  readonly partnerJobId?: string | null;
  readonly dueAt?: string | null;
}

export interface HostGoalContextView {
  readonly goal: HostGoalRecord;
  readonly openTasks: readonly HostTaskRecord[];
  readonly pendingInbox?: readonly {
    readonly id: string;
    readonly title: string;
    readonly status: "unread" | "processed" | "archived";
    readonly threadId: string | null;
  }[];
}

/**
 * Which goal and explicit project root a session belongs to. The root is canonical and only set
 * when the session is plainly bound to a project: a temporary execution directory, the home
 * directory itself or a full-machine grant is not a project.
 */
export interface HostSessionScope {
  readonly goalId: string | null;
  readonly projectRoot: string | null;
}

/** `needs_user`: the last run reached its end, and a step of it waits for the person's decision. */
export type HostRhythmLastStatus = "completed" | "failed" | "cancelled" | "timeout" | "needs_verification" | "skipped" | "needs_user" | "no_progress";

export interface HostRhythmRecord {
  readonly id: string;
  readonly goalId: string | null;
  readonly partnerId: string;
  readonly title: string;
  readonly cronExpr: string;
  readonly prompt: string;
  readonly enabled: boolean;
  readonly lastRunAt: string | null;
  readonly nextRunAt: string | null;
  readonly consecutiveFailures: number;
  readonly lastError: string | null;
  readonly dedupeKey: string;
  readonly timezone?: string | null;
  readonly timeoutMinutes?: number | null;
  readonly model?: HostModelSelection | null;
  readonly runningSince?: string | null;
  readonly lastStatus?: HostRhythmLastStatus | null;
  readonly lastThreadId?: string | null;
  readonly sessionMode?: "dedicated" | "fresh" | "goal" | null;
  /** Pure Tick target (`task:<id>` | `goal:<id>` | `inbox_source:<id>` | null for legacy prompt rows). */
  readonly targetRef?: string | null;
  /** True for one-shot scheduled triggers that auto-disable after firing. */
  readonly runOnce?: boolean;
  /** ISO timestamp for one-shot triggers (`runOnce: true`). */
  readonly runAt?: string | null;
}

export type HostInboxPart =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "url"; readonly url: string; readonly title?: string }
  | { readonly kind: "image"; readonly blobPath: string; readonly mimeType: string; readonly alt?: string }
  | { readonly kind: "file"; readonly blobPath: string; readonly fileName: string; readonly mimeType: string };

export interface HostInboxItemRecord {
  readonly id: string;
  readonly sourceExtensionId: string;
  readonly externalId: string | null;
  readonly title: string;
  readonly parts: readonly HostInboxPart[];
  readonly snapshotText: string | null;
  readonly snapshotStatus: HostInboxSnapshotStatus;
  readonly status: HostInboxItemStatus;
  readonly threadId: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface HostPartnerConfig {
  readonly id: string;
  readonly name: string;
  readonly role: HostPartnerRole;
  readonly runtime: HostPartnerRuntimeKind;
  readonly description: string;
  readonly model: HostModelSelection | null;
  readonly promptFile: string;
  readonly allowedTools: readonly string[] | null;
  readonly defaultSkills: readonly string[];
  readonly defaultCwd: string | null;
  readonly acpCommand?: string | null;
  readonly acpArgs?: readonly string[];
  readonly acpSignInPaths?: readonly string[];
  readonly cliPresetId?: string | null;
  /** Optional opaque connection selector consumed only by the selected Partner extension. */
  readonly runtimeServerId?: string | null;
  readonly avatar?: string | null;
  readonly capabilities?: readonly HostPartnerCapability[];
  readonly resourcePoolId?: string | null;
  readonly readOnlyWorkspace?: boolean;
  readonly enabled: boolean;
}

/** A partner as written: the id and the fields to set. Fields left out keep their value on an existing partner. */
export type HostPartnerUpsert = Readonly<Partial<Omit<HostPartnerConfig, "id">> & { readonly id: string }>;

export interface HostPartnerJobRecord {
  readonly id: string;
  readonly parentThreadId: string;
  readonly partnerId: string;
  readonly runtime: HostPartnerRuntimeKind;
  readonly prompt: string;
  readonly cwd: string;
  readonly expectedOutput?: string | null;
  readonly contextRefs?: readonly string[];
  readonly dispatchManifestJson?: string | null;
  readonly externalSessionId: string | null;
  readonly status: HostPartnerJobStatus;
  readonly resultSummary: string | null;
  readonly artifacts: readonly string[];
  readonly tokenUsageJson: string | null;
  readonly createdAt: string;
  readonly finishedAt: string | null;
}

/** Filter first in the authoritative job store, then use its stable keyset cursor. */
export interface HostPartnerJobListQuery {
  readonly partnerId?:string;
  readonly parentThreadId?:string;
  readonly status?:HostPartnerJobStatus;
  readonly limit?:number;
  readonly cursor?:string|null;
}
export interface HostPartnerJobPage {
  readonly items:readonly HostPartnerJobRecord[];
  readonly total:number;
  readonly limit:number;
  readonly hasMore:boolean;
  readonly nextCursor:string|null;
}

export interface HostRunTelemetryRecord {
  readonly id: string;
  readonly threadId: string;
  readonly partnerId: string;
  readonly triggerSource: HostTelemetryTriggerSource;
  readonly modelId: string;
  readonly startContextTokens: number;
  readonly totalInputTokens: number;
  readonly totalOutputTokens: number;
  readonly toolCalls: number;
  readonly toolErrors: number;
  readonly errorBreakdownJson: string;
  readonly status: HostTelemetryRunStatus;
  readonly durationMs: number;
  readonly createdAt: string;
}

export interface HostManagedExtensionInfo {
  readonly id: string;
  readonly name: string;
  readonly sourceKind: HostExtensionSourceKind;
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
  /** Loaded and usable, but something about it should be known (a misplaced dependency, a replaced built-in). */
  readonly warningMessage?: string | null;
}

export interface HostToolAnnotations {
  readonly readOnlyHint?: boolean;
  readonly destructiveHint?: boolean;
  readonly idempotentHint?: boolean;
  readonly openWorldHint?: boolean;
}

export interface HostToolMetadata {
  readonly name: string;
  readonly label: string;
  readonly description: string;
  readonly extensionId: string | null;
  /** Actual registered input schema (JSON Schema data), bounded; absent when nothing was declared. */
  readonly inputSchema?: Readonly<Record<string, unknown>>;
  /** True when the real schema exists but exceeded the projection size limit and is not shown. */
  readonly inputSchemaTruncated?: boolean;
  readonly exposure?: string;
  readonly namespace?: string;
  /** Registry/agent annotations as declared; hints, not invented risk levels. */
  readonly annotations?: HostToolAnnotations;
}

export interface HostSkillInfo {
  readonly name: string;
  readonly source: string;
  readonly path: string;
  readonly description: string;
}

export type HostPartnerConnectionState = "not_configured" | "needs_login" | "connected" | "unavailable" | "unknown";

export interface HostPartnerRuntimeSetupField {
  readonly key: string;
  readonly label: string;
  readonly type: "text" | "password";
  readonly required: boolean;
  readonly description?: string;
  readonly placeholder?: string;
}

export interface HostPartnerRuntimeConnectionStatus {
  readonly state: HostPartnerConnectionState;
  readonly detail: string;
  readonly accountLabel?: string;
}

/** Normalized operations declared by a Partner Runtime extension; false means the extension does not offer them. */
export interface HostPartnerRuntimeCapabilities {
  readonly discoverAgents: boolean;
  readonly discoverModels: boolean;
  readonly launch: boolean;
  readonly send: boolean;
  readonly read: boolean;
  readonly wait: boolean;
  readonly cancel: boolean;
  readonly attachments: boolean;
  readonly approvalHandoff: boolean;
  readonly streamingEvents: boolean;
}

export interface HostPartnerRuntimeInfo {
  readonly id: HostPartnerRuntimeKind;
  readonly name: string;
  readonly description: string;
  readonly available: boolean;
  readonly detail: string;
  /** Provider-neutral operations declared by this extension; omitted for built-in runtimes without this contract. */
  readonly capabilities?: HostPartnerRuntimeCapabilities;
  readonly setupFields?: readonly HostPartnerRuntimeSetupField[];
  readonly connectionStatus?: HostPartnerRuntimeConnectionStatus;
  readonly supportsCustomCommand?: boolean;
}

export interface HostDiscoveredLocalAgent {
  readonly presetId: string;
  readonly name: string;
  readonly description: string;
  readonly runtime: "acp" | "cli";
  readonly command: string;
  readonly args: readonly string[];
  readonly signInPaths: readonly string[];
  readonly installed: boolean;
  readonly resolvedPath: string | null;
  readonly signInDetected: boolean;
  readonly installUrl?: string;
  readonly installCommand?: string;
  readonly loginCommand?: string;
}

/**
 * One atomic memory. A single fact or rule, never a page: the model adds entries one at a time, and
 * `MEMORY.md` is rendered from the active ones.
 */
export type MemoryEntryKind = "preference" | "rule" | "fact" | "workflow" | "contact";
export type MemoryEntrySource = "explicit_user" | "inferred" | "external_untrusted";
export type MemoryEntryStatus = "active" | "candidate" | "superseded" | "retracted";

export interface MemoryEntry {
  readonly id: string;
  readonly kind: MemoryEntryKind;
  /** One fact or rule, at most 200 characters. */
  readonly content: string;
  /** `global`, or a goal id or workspace path the entry holds for. */
  readonly scope: string;
  readonly source: MemoryEntrySource;
  readonly status: MemoryEntryStatus;
  /** Why it is kept — the person reads this on the change card. */
  readonly reason: string;
  readonly evidenceThreadId: string;
  readonly evidenceQuote?: string;
  /** In how many runs it was observed; the same run counts once. */
  readonly evidenceCount: number;
  readonly evidenceRunIds?: readonly string[];
  readonly supersedesId?: string;
  /** Kept in a topic note instead of `MEMORY.md`, with one index line left behind. */
  readonly archived?: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** What one change to the memory or the boss persona did, for the card and for undo. */
export interface MemoryChangeReceipt {
  readonly changeId: string;
  /** The conversation the change was made in; empty when it was made from a page. */
  readonly threadId: string;
  readonly target: "memory" | "boss_persona";
  /** `deferred_external`: an authorized long-term learning engine handles ordinary observations; no local candidate was created. */
  readonly mode: "applied" | "candidate_queued" | "deferred_external";
  readonly reason: string;
  readonly added: readonly MemoryEntry[];
  readonly superseded: readonly { readonly oldEntry: MemoryEntry; readonly newEntry: MemoryEntry }[];
  readonly retracted: readonly MemoryEntry[];
  /** The version to put back to undo this change; null when there is none left to go to. */
  readonly previousVersionId: string | null;
}

/**
 * What a change to the boss persona or the memory shows the person, on the card in the
 * conversation and in the memory page. The card is kept with the conversation, so it is this
 * small and self-contained: what changed, why, and whether it can still be undone.
 */
export interface SelfUpdateView {
  readonly changeId: string;
  readonly target: "memory" | "boss_persona";
  readonly reason: string;
  /** Lines added and lines removed, each at most a handful; `+N` lines more are summed up. */
  readonly added: readonly string[];
  readonly removed: readonly string[];
  /** `applied` once written; `proposal_open` while it waits for the person; then `undone` or `proposal_discarded`. */
  readonly status: "applied" | "proposal_open" | "undone" | "proposal_discarded";
  /** The kept version this change can be undone to; null when there is none left. */
  readonly previousVersionId: string | null;
  readonly at: string;
}

/** One kept version of the memory: what `MEMORY.md` and the entries were at that moment. */
export interface MemoryVersion {
  readonly versionId: string;
  readonly at: string;
  readonly reason: string;
  /** The version that was newest when this one was written: what undo goes back to. */
  readonly previousVersionId: string | null;
  /**
   * The version whose content this one follows. The same as `previousVersionId` for an ordinary
   * change; for a restore it is the version before the one restored, so "previous version" keeps
   * walking back however many restores are made in a row.
   */
  readonly priorContentVersionId: string | null;
}

export interface MemoryMainView {
  readonly content: string;
  /** Existing user-written memory outside the structured managed section. */
  readonly handwrittenContent?: string;
  readonly approxTokens: number;
  readonly versions: readonly MemoryVersion[];
  readonly candidates: readonly MemoryEntry[];
}

/** Where a knowledge search hit came from across local files and domain stores. */
export type MemorySearchSourceKind =
  | "memory"
  | "knowledge"
  | "note"
  | "skill"
  | "inbox"
  | "artifact"
  | "thread"
  | "task"
  | "goal"
  | "asset"
  | "partner"
  | "rhythm"
  | "app";

/** One file or record the search index matched, with a short excerpt around the match. */
export interface MemorySearchHit {
  /** File path (for memory/note/skill) or canonical ResourceRef (`inbox:id`, `artifact:id`, `thread:id`, `app:id`). */
  readonly path: string;
  /**
   * The canonical `kind:target` reference for this hit, when the kind has one (`note:topic`,
   * `skill:name`, `inbox:id`, …). Absent for MEMORY.md (a whole file, opened by path). Review #4:
   * jumping by file path left the person on the wrong page; this is what the click routes by.
   */
  readonly ref?: string;
  /** A readable name: the note's topic, the skill's name, the main memory, or the record's title. */
  readonly title: string;
  readonly kind: MemorySearchSourceKind;
  /** A short plain-text excerpt around the first match. */
  readonly snippet: string;
}
