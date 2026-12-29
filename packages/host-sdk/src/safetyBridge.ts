import type { HostApprovalStatus } from "./records";

/** What a "the same may go unasked from now on" covers: one kind of action on one site, under one identity. */
export interface ApprovalGrantScope {
  readonly site: string;
  readonly category: string;
  /** The browser identity; absent only for a grant made before identity binding. */
  readonly profileId?: string;
}

export interface ApprovalRequestInput {
  readonly threadId: string;
  readonly partnerId: string;
  readonly toolName: string;
  readonly actionSummary: string;
  readonly payloadJson: string;
  readonly idempotencyKey: string;
  /** The Pi session that asked. When its run ends, what it still waits for is taken back. */
  readonly sessionId?: string;
}

/**
 * A decision on a request: the record's statuses, plus `deferred` — nobody was watching the run,
 * so the step was handed back to be parked instead of waiting for a card — and `held` — the app
 * does not yet know what became of the outward actions it was doing when it last quit, or could
 * not find out, and lets nothing go out until it does. No approval record is created for either,
 * and nothing is dispatched; nobody refused.
 */
export type ApprovalDecisionStatus = HostApprovalStatus | "deferred" | "held";

export interface ApprovalDecisionResult {
  readonly approvalId: string;
  readonly status: ApprovalDecisionStatus;
  readonly note: string | null;
  /** Set when the person decided in the interface; a timeout or a lock speaks for itself in `note`. */
  readonly decidedByPerson?: boolean;
}

export interface SafetyToolAnnotations {
  readonly readOnlyHint?: boolean;
  readonly destructiveHint?: boolean;
  readonly idempotentHint?: boolean;
  readonly openWorldHint?: boolean;
}

export interface ToolRiskClassification {
  readonly irreversibleOutward: boolean;
  readonly labelHint?: string;
  /** What the action lands on, as a person would read it (the name of the button about to be clicked). */
  readonly targetLabel?: string;
  /** What kind of action and where; a task may also be delegated for `send`/`authorize`/`upload`, never a checkpoint. */
  readonly category?: string;
  readonly grantSite?: string;
  readonly grantProfile?: string;
  readonly mandateCategory?: string;
  readonly mandateSite?: string;
  readonly mandateProfile?: string;
  /** A high-privilege capability (`scripts`); asked on its own, never through the outward-action path. */
  readonly capability?: string;
  readonly capabilitySite?: string;
  readonly capabilityProfile?: string;
  /** What the capability's own card calls it when the call names an outward action as well. */
  readonly capabilityLabel?: string;
  /** The page the step was judged on; a different page or identity at dispatch is a new decision. */
  readonly actionSite?: string;
  readonly actionProfile?: string;
  /**
   * Why the person is asked although the call is not an outward one by itself: they said to always
   * be asked about this step. Such a step is never offered to go unasked for the rest of the run.
   */
  readonly alwaysAsk?: boolean;
}

export type ToolRiskClassifier = (
  input: Readonly<Record<string, unknown>>,
) => Promise<ToolRiskClassification> | ToolRiskClassification;

/** Result of an optional host-invoked check run before showing an approval or proposal card. */
export interface ToolPreApprovalCheckResult {
  readonly level: "ok" | "warn";
  readonly note: string;
}

export type ToolPreApprovalChecker = (
  input: Readonly<Record<string, unknown>>,
  signal?: AbortSignal,
) => Promise<ToolPreApprovalCheckResult | null> | ToolPreApprovalCheckResult | null;

/** What a tool call asks the host's safety layer, and what comes back. */
export interface SafetyToolEvaluationInput {
  readonly sessionId: string;
  readonly sessionFile?: string | null;
  readonly toolCallId: string;
  readonly toolName: string;
  readonly input: Readonly<Record<string, unknown>>;
  readonly cwd: string;
  readonly annotations?: SafetyToolAnnotations;
  /**
   * Which run of its session the call belongs to, counting from 0. A run is one prompt seen through to
   * its end. An outward action is a repeat only within one run; the same content in a later run is a
   * new decision the person makes again.
   */
  readonly runKey: string;
}

export interface SafetyToolEvaluationResult {
  readonly allow: boolean;
  readonly reason?: string;
  /**
   * When refused: by a rule (`blocked`), by the person (`rejected`), or because nobody was watching
   * the run and the step waits for the person (`deferred`).
   */
  readonly stopped?: "blocked" | "rejected" | "deferred";
  readonly rewrittenPath?: string;
  readonly approvalId?: string;
  readonly idempotencyKey?: string;
  readonly actionSummary?: string;
  readonly threadId: string;
}
