import type { Row } from "@libsql/client";
import { parseGoalProgressRecord } from "@shared/domain";
import type {
  ActionAuditRecord,
  ActionAuditStatus,
  ActionAuditVerification,
  ApprovalRecord,
  ApprovalStatus,
  ArtifactKind,
  ArtifactRecord,
  ArtifactStatus,
  ExtensionCursorRecord,
  GoalAssetRef,
  GoalDefinitionField,
  GoalRecord,
  GoalStatus,
  GoalWorkingState,
  InboxItemRecord,
  InboxItemStatus,
  InboxPart,
  InboxSnapshotStatus,
  ModelSelection,
  PartnerJobRecord,
  PartnerJobStatus,
  PartnerRuntimeKind,
  RhythmAction,
  RhythmLastStatus,
  RhythmRecord,
  RunTelemetryRecord,
  TelemetryRunStatus,
  TelemetryTriggerSource,
  ThreadGravityState,
  ThreadRecord,
} from "@shared/domain";

export function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

export function asNullableString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

export function asNumber(value: unknown, fallback = 0): number {
  return typeof value === "number" ? value : Number(value ?? fallback) || fallback;
}

export function parseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== "string" || !raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

/**
 * Every directory a conversation may use. A row from before the list existed holds one path in
 * `workspace_path`; it reads as a list of one, so nothing has to be rewritten in place.
 */
function workspacePathsOf(row: Row): readonly string[] {
  const stored = parseJson<unknown>(row.workspace_paths_json, null);
  if (Array.isArray(stored)) {
    return stored.filter((path): path is string => typeof path === "string" && path.trim() !== "");
  }
  const single = asNullableString(row.workspace_path);
  return single ? [single] : [];
}

export function rowToThread(row: Row): ThreadRecord {
  const workspacePaths = workspacePathsOf(row);
  return {
    id: asString(row.id),
    title: asString(row.title),
    partnerId: asString(row.partner_id),
    goalId: asNullableString(row.goal_id),
    rhythmId: asNullableString(row.rhythm_id),
    // The first directory is the one the session runs in; the list is what it may write to.
    workspacePath: workspacePaths[0] ?? null,
    workspacePaths,
    piSessionPath: asString(row.pi_session_path),
    sessionStatus: asString(row.session_status, "ready") as ThreadRecord["sessionStatus"],
    sessionGeneration: asNumber(row.session_generation),
    state: asString(row.state, "idle") as ThreadGravityState,
    pinned: asNumber(row.pinned) === 1,
    // v26: 后台系统线程（如 workflow_arbitration）跨重启保持非交互与侧栏隐藏；普通行为 NULL。
    systemKind: asNullableString(row.system_kind),
    updatedAt: asString(row.updated_at),
  };
}

export function rowToGoal(row: Row): GoalRecord {
  const raw = parseJson<unknown>(row.definition_sources_json, {});
  const definitionSources: Partial<Record<GoalDefinitionField, "owner" | "agent" | "unknown">> = {};
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    for (const key of ["title", "objective", "successCriteria", "boundaries", "progress"] as const) {
      const value = (raw as Record<string, unknown>)[key];
      if (value === "owner" || value === "agent" || value === "unknown") definitionSources[key] = value;
    }
  }
  const progressRaw = row.progress_json ? parseJson<unknown>(row.progress_json, null) : null;
  const progress = parseGoalProgressRecord(progressRaw);
  const workingState = parseGoalWorkingState(row.working_state_json);
  return {
    definitionSources,
    id: asString(row.id),
    title: asString(row.title),
    objective: asString(row.objective),
    successCriteria: asString(row.success_criteria),
    boundaries: asString(row.boundaries),
    stage: asString(row.stage),
    status: asString(row.status, "active") as GoalStatus,
    workspacePath: asNullableString(row.workspace_path),
    threadId: asString(row.thread_id),
    assets: parseJson<readonly GoalAssetRef[]>(row.assets_json, []),
    progress,
    workingState,
    updatedAt: asString(row.updated_at),
  };
}

function parseGoalWorkingState(raw: unknown): GoalWorkingState | null {
  const value = parseJson<unknown>(raw, null);
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const state = value as Record<string, unknown>;
  if (state.schemaVersion !== 1 || !Array.isArray(state.lanes) || !Array.isArray(state.blockers)) return null;
  if (typeof state.consecutiveNoProgressRuns !== "number" || !Number.isFinite(state.consecutiveNoProgressRuns) || typeof state.updatedAt !== "string") return null;
  const laneStatuses = new Set(["active", "waiting_owner", "waiting_external", "deferred", "validated", "falsified"]);
  if (!state.lanes.every((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return false;
    const lane = item as Record<string, unknown>;
    return typeof lane.id === "string" && typeof lane.title === "string" && typeof lane.hypothesis === "string" &&
      typeof lane.status === "string" && laneStatuses.has(lane.status) && typeof lane.updatedAt === "string" &&
      (lane.evidenceRefs === undefined || (Array.isArray(lane.evidenceRefs) && lane.evidenceRefs.every((ref: unknown) => typeof ref === "string")));
  })) return null;
  if (!state.blockers.every((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return false;
    const blocker = item as Record<string, unknown>;
    return typeof blocker.id === "string" && typeof blocker.summary === "string" && typeof blocker.ownerAction === "string" &&
      (blocker.severity === "hard_stop" || blocker.severity === "degraded") && typeof blocker.raisedAt === "string";
  })) return null;
  const outcomeRaw = state.lastRunOutcome;
  const outcome: unknown = outcomeRaw;
  const verdicts = new Set(["world_changed", "proposal_queued", "deliverable_built", "blocker_escalated", "no_progress"]);
  if (outcome != null) {
    if (!outcome || typeof outcome !== "object" || Array.isArray(outcome)) return null;
    const last = outcome as Record<string, unknown>;
    if (typeof last.runId !== "string" || typeof last.at !== "string" || typeof last.summary !== "string" ||
      typeof last.verdict !== "string" || !verdicts.has(last.verdict)) return null;
  }
  return value as GoalWorkingState;
}

const RHYTHM_INTERVALS: readonly number[] = [5, 15, 30, 60, 180];

/** The closed action set, validated here so a damaged row can never run as something else. */
function parseRhythmAction(raw: unknown): RhythmAction | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const row = raw as Record<string, unknown>;
  if (row.kind !== "inbox_sync") return null;
  if (typeof row.sourceId !== "string" || row.sourceId.trim() === "") return null;
  if (typeof row.intervalMinutes !== "number" || !RHYTHM_INTERVALS.includes(row.intervalMinutes)) return null;
  if (
    row.maxResults !== undefined &&
    (typeof row.maxResults !== "number" || !Number.isInteger(row.maxResults) || row.maxResults <= 0)
  ) {
    return null;
  }
  return {
    kind: "inbox_sync",
    sourceId: row.sourceId,
    intervalMinutes: row.intervalMinutes as RhythmAction["intervalMinutes"],
    ...(row.maxResults !== undefined ? { maxResults: row.maxResults as number } : {}),
  };
}

export function rowToRhythm(row: Row): RhythmRecord {
  const timeoutRaw = row.timeout_minutes;
  const timeoutMinutes =
    typeof timeoutRaw === "number" && Number.isFinite(timeoutRaw) && timeoutRaw > 0
      ? Math.floor(timeoutRaw)
      : typeof timeoutRaw === "string" && timeoutRaw.trim() !== "" && Number.isFinite(Number(timeoutRaw))
        ? Math.floor(Number(timeoutRaw))
        : null;
  const model = parseJson<ModelSelection | null>(row.model_json, null);
  const actionRaw = row.action_json;
  let action: RhythmAction | null = null;
  let actionInvalid = false;
  if (typeof actionRaw === "string" && actionRaw.trim() !== "") {
    try {
      action = parseRhythmAction(JSON.parse(actionRaw));
      if (!action) actionInvalid = true;
    } catch {
      actionInvalid = true;
    }
  }
  const rawMode = asNullableString(row.session_mode);
  const sessionMode = rawMode === "dedicated" || rawMode === "fresh" || rawMode === "goal" ? rawMode : null;
  return {
    id: asString(row.id),
    goalId: asNullableString(row.goal_id),
    partnerId: asNullableString(row.partner_id),
    title: asString(row.title),
    cronExpr: asString(row.cron_expr),
    prompt: asString(row.prompt),
    enabled: asNumber(row.enabled) === 1,
    lastRunAt: asNullableString(row.last_run_at),
    nextRunAt: asNullableString(row.next_run_at),
    consecutiveFailures: asNumber(row.consecutive_failures),
    lastError: asNullableString(row.last_error),
    dedupeKey: asString(row.dedupe_key),
    timezone: asNullableString(row.timezone),
    timeoutMinutes,
    model,
    runningSince: asNullableString(row.running_since),
    lastStatus: asNullableString(row.last_status) as RhythmLastStatus | null,
    lastThreadId: asNullableString(row.last_thread_id),
    sessionMode,
    action,
    ...(actionInvalid ? { actionInvalid: true } : {}),
    targetRef: asNullableString(row.target_ref),
    runOnce: asNumber(row.run_once, 0) === 1,
    runAt: asNullableString(row.run_at),
    lastCompletedAt: asNullableString(row.last_completed_at),
  };
}

export function rowToInbox(row: Row): InboxItemRecord {
  return {
    id: asString(row.id),
    sourceExtensionId: asString(row.source_extension_id),
    externalId: asNullableString(row.external_id),
    title: asString(row.title),
    parts: parseJson<readonly InboxPart[]>(row.parts_json, []),
    snapshotText: asNullableString(row.snapshot_text),
    snapshotStatus: asString(row.snapshot_status, "none") as InboxSnapshotStatus,
    status: asString(row.status, "unread") as InboxItemStatus,
    threadId: asNullableString(row.thread_id),
    createdAt: asString(row.created_at),
    updatedAt: asString(row.updated_at),
  };
}

export function rowToCursor(row: Row): ExtensionCursorRecord {
  return {
    extensionId: asString(row.extension_id),
    cursorKey: asString(row.cursor_key),
    cursorValue: asString(row.cursor_value),
    watchedRefs: parseJson<readonly string[]>(row.watched_refs_json, []),
    updatedAt: asString(row.updated_at),
    lastError: asNullableString(row.last_error),
    failCount: asNumber(row.fail_count),
  };
}

export function rowToApproval(row: Row): ApprovalRecord {
  return {
    id: asString(row.id),
    threadId: asString(row.thread_id),
    partnerId: asString(row.partner_id),
    toolName: asString(row.tool_name),
    actionSummary: asString(row.action_summary),
    payloadJson: asString(row.payload_json),
    idempotencyKey: asString(row.idempotency_key),
    status: asString(row.status, "pending") as ApprovalStatus,
    createdAt: asString(row.created_at),
    resolvedAt: asNullableString(row.resolved_at),
    ...(asNumber(row.destructive) === 1 ? { destructive: true } : {}),
  };
}

function parseAuditVerification(raw: unknown): ActionAuditVerification | null {
  const parsed = parseJson<unknown>(raw, null);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const value = parsed as Record<string, unknown>;
  const outcome = value.outcome;
  if (outcome !== "confirmed_executed" && outcome !== "confirmed_not_executed" && outcome !== "still_unknown") return null;
  if (typeof value.evidence !== "string" || typeof value.verifiedAt !== "string") return null;
  return {
    outcome,
    evidence: value.evidence,
    ...(typeof value.note === "string" && value.note ? { note: value.note } : {}),
    verifiedAt: value.verifiedAt,
    operator: "user",
    source: "manual_verification",
  };
}

export function rowToAudit(row: Row): ActionAuditRecord {
  const verification = parseAuditVerification(row.verification_json);
  return {
    id: asString(row.id),
    idempotencyKey: asString(row.idempotency_key),
    approvalId: asNullableString(row.approval_id),
    threadId: asString(row.thread_id),
    toolName: asString(row.tool_name),
    targetSummary: asString(row.target_summary),
    status: asString(row.status, "committed") as ActionAuditStatus,
    externalReceiptJson: asNullableString(row.external_receipt_json),
    createdAt: asString(row.created_at),
    verification,
    verifiedAt: asNullableString(row.verified_at),
  };
}

export function rowToPartnerJob(row: Row): PartnerJobRecord {
  return {
    id: asString(row.id),
    parentThreadId: asString(row.parent_thread_id),
    partnerId: asString(row.partner_id),
    runtime: asString(row.runtime, "pi-session") as PartnerRuntimeKind,
    prompt: asString(row.prompt),
    cwd: asString(row.cwd),
    expectedOutput: asNullableString(row.expected_output),
    contextRefs: parseJson<readonly string[]>(row.context_refs_json, []),
    dispatchManifestJson: asNullableString(row.dispatch_manifest_json),
    externalSessionId: asNullableString(row.external_session_id),
    status: asString(row.status, "queued") as PartnerJobStatus,
    resultSummary: asNullableString(row.result_summary),
    artifacts: parseJson<readonly string[]>(row.artifacts_json, []),
    tokenUsageJson: asNullableString(row.token_usage_json),
    createdAt: asString(row.created_at),
    finishedAt: asNullableString(row.finished_at),
  };
}

export function rowToTelemetry(row: Row): RunTelemetryRecord {
  return {
    id: asString(row.id),
    threadId: asString(row.thread_id),
    partnerId: asString(row.partner_id),
    triggerSource: asString(row.trigger_source, "user") as TelemetryTriggerSource,
    rhythmId: asNullableString(row.rhythm_id),
    goalId: asNullableString(row.goal_id),
    taskId: asNullableString(row.task_id),
    modelId: asString(row.model_id),
    startContextTokens: asNumber(row.start_context_tokens),
    totalInputTokens: asNumber(row.total_input_tokens),
    totalOutputTokens: asNumber(row.total_output_tokens),
    toolCalls: asNumber(row.tool_calls),
    toolErrors: asNumber(row.tool_errors),
    blockedToolCalls: asNumber(row.blocked_tool_calls),
    rejectedToolCalls: asNumber(row.rejected_tool_calls),
    errorBreakdownJson: asString(row.error_breakdown_json, "{}"),
    browserJson: asString(row.browser_json, "{}"),
    status: asString(row.status, "completed") as TelemetryRunStatus,
    durationMs: asNumber(row.duration_ms),
    createdAt: asString(row.created_at),
    turnId: asNullableString(row.turn_id),
    startedAt: asNullableString(row.started_at),
    finishedAt: asNullableString(row.finished_at),
    lastStepSummary: asNullableString(row.last_step_summary),
    costUsd: asNumber(row.cost_usd, 0),
  };
}

export function rowToArtifact(row: Row): ArtifactRecord {
  const rawSize = row.size_bytes;
  const sizeBytes =
    typeof rawSize === "number" && Number.isFinite(rawSize)
      ? rawSize
      : typeof rawSize === "string" && rawSize.trim() !== "" && Number.isFinite(Number(rawSize))
        ? Number(rawSize)
        : null;
  return {
    id: asString(row.id),
    runId: asNullableString(row.run_id),
    threadId: asString(row.thread_id),
    goalId: asNullableString(row.goal_id),
    taskId: asNullableString(row.task_id),
    partnerJobId: asNullableString(row.partner_job_id),
    kind: asString(row.kind, "file") as ArtifactKind,
    title: asString(row.title),
    location: asString(row.location),
    mimeType: asNullableString(row.mime_type),
    sizeBytes,
    producer: asString(row.producer),
    status: asString(row.status, "produced") as ArtifactStatus,
    summary: asString(row.summary),
    createdAt: asString(row.created_at),
  };
}
