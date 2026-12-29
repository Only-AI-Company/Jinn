import type {
  ActionAuditListQuery,
  ActionAuditRecord,
  ActionAuditStatus,
  ActionAuditVerificationInput,
  ApprovalRecord,
  ApprovalStatus,
} from "@shared/domain";
import type { CursorPage } from "@shared/pagination";
import type {
  ApprovalDecisionResult,
  ApprovalGrantScope,
  ApprovalRequestInput,
  ToolPreApprovalChecker,
  ToolPreApprovalCheckResult,
} from "@shared/hostBridge";
import type { EnvelopeSource } from "../pi/envelope";
import { hostOwnBridge } from "../pi/hostOwnBridge";
import type { JinnRepositories } from "../storage/repositories";
import { NOT_DONE_LEAD } from "@jinn/host-sdk";
import { AUDIT_RECEIPT_UNREDACTABLE_PLACEHOLDER, AUDIT_SUMMARY_UNREDACTABLE_PLACEHOLDER, CONFIRMED_EXECUTED_PRIOR_NOTE, grantKey, OUTWARD_HELD_NOTE, PARTNER_ENDED_NOTE, RUN_ENDED_NOTE, UNATTENDED_NOTE, withPrecheckNote, withUnconfirmedNote } from "./approvalNotes";
import { markDestructiveTool } from "./toolGrants";
import { OutwardHold } from "./outwardHold";
import type { ApprovalFinishedEvent, ApprovalParkedEvent } from "./approvalEvents";
import type { ProposalOfferInput, ProposalOfferResult, ProposalTaken } from "./proposalService";

export { UNATTENDED_NOTE };

/**
 * What the coordinator needs from the proposals of a run nobody watched. Bound by the host once at
 * startup; with none bound, such a run parks its steps as it did before proposals existed.
 */
export interface ProposalSink {
  /** The run that resumes takes the step the person approved — once. Null when none stands for this call. */
  consumeApproved(threadId: string, toolName: string, inputDigest: string): Promise<ProposalTaken | null>;
  /** Puts the step before the person, or says why it is not put before them again. */
  offer(input: ProposalOfferInput): Promise<ProposalOfferResult>;
  /** A card in the conversation stands for a step already waiting as a proposal. */
  linkApproval(threadId: string, toolName: string, inputDigest: string, approvalId: string): Promise<void>;
}

interface PendingResolver {
  readonly resolve: (result: ApprovalDecisionResult) => void;
  /** The session that asked, and what it may be allowed to repeat on the person's word. */
  readonly sessionId?: string;
  readonly grant?: ApprovalGrantScope;
  /** What approving gives outright: the card is itself a request for scope, not a call to be let through. */
  readonly grantsOnApprove?: readonly ApprovalGrantScope[];
}

/**
 * Single authoritative approval coordinator with:
 *   - SQLite crash cold-recovery (`approvals` table)
 *   - Scoped `action_audit` idempotency lock preventing duplicate replay of the same action
 *   - Concurrent in-flight fingerprint lock preventing simultaneous duplicate outward calls
 *   - Write-boundary secret redaction (fail-closed: an unredactable approval is denied, an
 *     unredactable audit receipt is replaced by a safe placeholder)
 */
export class ApprovalService {
  private readonly waiters = new Map<string, PendingResolver>();
  /** Approvals each Pi session is waiting for, by session: a run that ends takes back what it asked for. */
  private readonly waitingBySession = new Map<string, Set<string>>();
  /** Monotonic generation incremented on every `expireApprovalsOfSession` so an approval created mid-stop never becomes a live waiter. */
  private readonly sessionEndGen = new Map<string, number>();
  private readonly inflightFingerprints = new Set<string>();
  private readonly listeners = new Set<(approval: ApprovalRecord) => void>();
  private readonly stateChangeListeners = new Set<(threadId: string) => void>();
  private readonly finishedListeners = new Set<(event: ApprovalFinishedEvent) => void>();
  private readonly auditListeners = new Set<(audit: ActionAuditRecord) => void>();
  private readonly parkedListeners = new Set<(step: ApprovalParkedEvent) => void>();
  /**
   * What the person allowed a session to repeat without asking: a kind of action on one site, for
   * as long as the app runs. Kept in memory on purpose — it is the person's word for this sitting,
   * not a setting, and it is gone when the app is.
   */
  private readonly grants = new Map<string, Set<string>>();
  /** Keeps outward actions in until the app knows what became of the ones it was doing when it last quit. */
  private readonly outwardHold = new OutwardHold();
  /**
   * How a session's current run was started: a run nobody is watching never waits for a card.
   * Absent means every run is treated as one a person may be watching.
   */
  private runSourceOf?: (sessionId: string) => EnvelopeSource | undefined;
  /** Keeps the steps of unattended runs for the person's word; absent in a host without proposals. */
  private proposalSink?: ProposalSink;
  /** Optional extension-contributed pre-approval checks (e.g. Gmail Sent dedupe) shown on cards without altering replay args. */
  private readonly preApprovalChecks = new Map<string, ToolPreApprovalChecker>();

  constructor(
    private readonly repos: JinnRepositories,
  ) {}

  /** Binds where a run nobody watched hands the steps it could not take. */
  useProposalSink(sink: ProposalSink): void {
    this.proposalSink = sink;
  }

  /** Registers an optional pre-approval check for `toolName`; replaces any prior check for the same tool. */
  registerPreApprovalCheck(toolName: string, checker: ToolPreApprovalChecker): void {
    this.preApprovalChecks.set(toolName, checker);
  }

  private async runPreApprovalCheck(
    toolName: string,
    rawPayloadJson: string,
    redact?: (text: string) => Promise<string>,
  ): Promise<ToolPreApprovalCheckResult | null> {
    const checker = this.preApprovalChecks.get(toolName);
    if (!checker) return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawPayloadJson);
    } catch {
      return null;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const PRECHECK_TIMEOUT_MS = 4_000;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error("pre-approval check timeout")), PRECHECK_TIMEOUT_MS);
    timer.unref();
    let result: ToolPreApprovalCheckResult | null;
    try {
      result = await Promise.race([
        Promise.resolve(checker(parsed as Readonly<Record<string, unknown>>, controller.signal)),
        new Promise<never>((_resolve, reject) => {
          controller.signal.addEventListener("abort", () => reject(new Error("pre-approval check timeout")), { once: true });
        }),
      ]);
    } catch {
      return { level: "warn", note: "未能自动核查外部记录（超时或接口异常），请手动确认未重复操作。" };
    } finally {
      clearTimeout(timer);
    }
    if (!result || !result.note.trim()) return null;
    if (!redact) return result;
    try {
      return { level: result.level, note: await redact(result.note) };
    } catch {
      return { level: "warn", note: "自动核查结果无法完成脱敏，原文未展示，请手动确认。" };
    }
  }

  onApprovalRequested(listener: (approval: ApprovalRecord) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  onThreadStateMaybeChanged(listener: (threadId: string) => void): () => void {
    this.stateChangeListeners.add(listener);
    return () => {
      this.stateChangeListeners.delete(listener);
    };
  }

  /** Fires once per approval with its final record, whatever way it ended (person, run/partner end, restart expiry). */
  onApprovalFinished(listener: (event: ApprovalFinishedEvent) => void): () => void {
    this.finishedListeners.add(listener);
    return () => {
      this.finishedListeners.delete(listener);
    };
  }

  /** Fires when an outward action's audit row is written or settled as unknown. */
  onActionAudit(listener: (audit: ActionAuditRecord) => void): () => void {
    this.auditListeners.add(listener);
    return () => this.auditListeners.delete(listener);
  }

  /** Fires when a run nobody is watching hands a step back for the person instead of asking for a card. */
  onApprovalDeferred(listener: (step: ApprovalParkedEvent) => void): () => void {
    this.parkedListeners.add(listener);
    return () => this.parkedListeners.delete(listener);
  }

  private emitAudit(audit: ActionAuditRecord): ActionAuditRecord {
    for (const listener of this.auditListeners) listener(audit);
    return audit;
  }

  private emitFinished(approval: ApprovalRecord, note: string | null, decidedByPerson?: boolean): void {
    if (approval.status === "pending") return;
    for (const listener of this.finishedListeners) listener({ approval, note, decidedByPerson });
  }

  private notifyStateMaybeChanged(threadId: string): void {
    for (const listener of this.stateChangeListeners) listener(threadId);
  }

  /** Whether the person already let this session do this kind of action on this site unasked. */
  hasGrant(sessionId: string | undefined, scope: ApprovalGrantScope): boolean {
    return sessionId !== undefined && (this.grants.get(sessionId)?.has(grantKey(scope)) ?? false);
  }

  /** Binds how each session's current run was started; unattended runs never wait for a person. */
  useRunSource(resolve: (sessionId: string) => EnvelopeSource | undefined): void {
    this.runSourceOf = resolve;
  }

  /** A run a person is not watching: a schedule, a worker's return, an inbox batch, a partner job. */
  private isUnattendedRun(sessionId: string | undefined): boolean {
    if (!sessionId || !this.runSourceOf) return false;
    const source = this.runSourceOf(sessionId);
    return source !== undefined && source !== "user" && source !== "steer";
  }

  /** Clears session-scoped in-memory grants when a session retires so memory never leaks. */
  clearSessionGrants(sessionId: string): void {
    this.grants.delete(sessionId);
  }

  acquireInflightLock(fingerprint: string): boolean {
    if (this.inflightFingerprints.has(fingerprint)) {
      return false;
    }
    this.inflightFingerprints.add(fingerprint);
    return true;
  }

  releaseInflightLock(fingerprint: string): void {
    this.inflightFingerprints.delete(fingerprint);
  }

  async listPending(threadId?: string): Promise<readonly ApprovalRecord[]> {
    return this.repos.listPendingApprovals(threadId);
  }

  async checkIdempotency(idempotencyKey: string): Promise<ActionAuditRecord | null> {
    return this.repos.findActionAuditByKey(idempotencyKey);
  }

  async listActionAudits(limit = 50, status?: ActionAuditStatus): Promise<readonly ActionAuditRecord[]> {
    return this.repos.listActionAudits(limit, status);
  }

  async listActionAuditsPage(query: ActionAuditListQuery): Promise<CursorPage<ActionAuditRecord>> {
    return this.repos.listActionAuditsPage(query);
  }

  async countUnresolvedActionAudits(): Promise<number> {
    return this.repos.countUnresolvedActionAudits();
  }

  /** Records the person's verification of an unknown outward action; never changes the execution status. */
  async verifyActionAudit(input: ActionAuditVerificationInput): Promise<ActionAuditRecord> {
    const resolved = await this.repos.resolveActionAudit(input);
    return this.emitAudit(resolved);
  }

  async markPendingAuditUnknown(idempotencyKey: string, reason: string): Promise<boolean> {
    const changed = await this.repos.markPendingActionAuditUnknown(
      idempotencyKey,
      JSON.stringify({ phase: "aborted_before_receipt", reason }),
    );
    if (changed) {
      const audit = await this.repos.findActionAuditByKey(idempotencyKey);
      if (audit) this.emitAudit(audit);
    }
    return changed;
  }

  async reconcilePendingActionAuditsOnStartup(): Promise<number> {
    return this.repos.reconcilePendingActionAudits(
      "应用在上次执行外发操作期间退出，目标平台结果未知；请先核验目标平台状态，切勿盲目重发。",
    );
  }

  async recordActionAudit(
    record: Omit<ActionAuditRecord, "id" | "createdAt">,
  ): Promise<ActionAuditRecord> {
    const redact = hostOwnBridge()?.safety.redactSecrets;
    let externalReceiptJson = record.externalReceiptJson;
    let targetSummary = record.targetSummary;
    if (redact) {
      try {
        targetSummary = await redact(targetSummary);
      } catch {
        targetSummary = AUDIT_SUMMARY_UNREDACTABLE_PLACEHOLDER;
      }
      if (externalReceiptJson) {
        try {
          externalReceiptJson = await redact(externalReceiptJson);
        } catch {
          externalReceiptJson = AUDIT_RECEIPT_UNREDACTABLE_PLACEHOLDER;
        }
      }
    }
    return this.emitAudit(await this.repos.recordActionAudit({ ...record, externalReceiptJson, targetSummary }));
  }

  /**
   * Persists a pending approval in SQLite (survives crashes), broadcasts to UI,
   * and suspends the tool call until the person approves or denies it (no timer: it waits as long as the run lives).
   * Fail-closed: when secrets cannot be redacted before the row lands (vault locked),
   * the request is denied outright — no approval card with unredacted content is ever stored.
   * `grant` is what the person may also allow for the rest of the run; `grantsOnApprove` is what
   * approving gives outright.
   */
  async requestApproval(
    input: ApprovalRequestInput,
    options?: {
      readonly destructive?: boolean;
      readonly grant?: ApprovalGrantScope;
      readonly grantsOnApprove?: readonly ApprovalGrantScope[];
      /** The caller knows nobody is watching this run (an ACP job has no Pi session to ask it from). */
      readonly unattended?: boolean;
      /**
       * This call can be kept and replayed as given, so a run nobody watched may put it before the
       * person as a proposal. Only the one gate for irreversible calls says so: a card for a wider
       * allowance, a scope request or a worker's ask describes no call there is to take later.
       */
      readonly proposal?: { readonly inputDigest: string; readonly rawInputJson: string };
    },
  ): Promise<ApprovalDecisionResult> {
    const startEndGen = input.sessionId ? (this.sessionEndGen.get(input.sessionId) ?? 0) : 0;
    if (await this.outwardHold.held()) {
      return { approvalId: "", status: "held", note: OUTWARD_HELD_NOTE };
    }
    const isSessionEnded = (): boolean =>
      input.sessionId !== undefined && (this.sessionEndGen.get(input.sessionId) ?? 0) !== startEndGen;

    const existingAudit = await this.repos.findActionAuditByKey(input.idempotencyKey);
    if (existingAudit && existingAudit.status === "committed") {
      return {
        approvalId: existingAudit.approvalId ?? existingAudit.id,
        status: "denied",
        note: `幂等锁已阻止重复外发操作 (${input.idempotencyKey})；该操作已于 ${existingAudit.createdAt} 执行成功。`,
      };
    }
    if (existingAudit && (existingAudit.status === "pending" || existingAudit.status === "unknown")) {
      return {
        approvalId: existingAudit.approvalId ?? existingAudit.id,
        status: "denied",
        note: `幂等锁已阻止盲目重发 (${input.idempotencyKey}，状态：${existingAudit.status === "pending" ? "执行中" : "结果未知"})；该操作已于 ${existingAudit.createdAt} 发出但结果未确认，请先核验目标平台状态再决定是否重试。`,
      };
    }

    let payloadJson = input.payloadJson;
    let actionSummary = input.actionSummary;
    const redact = hostOwnBridge()?.safety.redactSecrets;
    if (redact) {
      try {
        payloadJson = await redact(payloadJson);
        actionSummary = await redact(actionSummary);
      } catch {
        return {
          approvalId: "",
          status: "denied",
          note: "凭据金库处于锁定状态，无法在落盘前完成密钥脱敏：本次不可逆外发操作已被拒绝，未执行、未写入任何记录。请先在设置中解锁凭据金库，再重新发起该操作；没有任何外部改动。",
        };
      }
    }

    if (isSessionEnded()) {
      return { approvalId: "", status: "expired", note: RUN_ENDED_NOTE };
    }

    // Nobody is there to answer a card: park the step instead of holding the run for an answer
    // that may never come (unattended runs have no timeout by Owner ruling, S1).
    // Nothing is written here — no approval row, no audit — because nothing was dispatched or
    // decided. That it waits for the person is told, so that it is on record somewhere else.
    // A call that can be kept is first matched against what the person already approved: the run
    // that resumes takes it here, through the same audit an approved call always writes.
    if (options?.unattended === true || this.isUnattendedRun(input.sessionId)) {
      const park = (note: string): ApprovalDecisionResult => {
        for (const listener of this.parkedListeners) listener({ threadId: input.threadId, toolName: input.toolName, actionSummary, payloadJson });
        return { approvalId: "", status: "deferred", note };
      };
      const proposal = options?.proposal;
      const sink = this.proposalSink;
      if (!proposal || !sink) return park(UNATTENDED_NOTE);
      // The run that resumes takes the step the person approved here, through the same audit an approved call always writes.
      const taken = await sink.consumeApproved(input.threadId, input.toolName, proposal.inputDigest);
      if (taken) return { approvalId: taken.approvalId, status: "approved", decidedByPerson: true, note: taken.note };
      const precheck = await this.runPreApprovalCheck(input.toolName, proposal.rawInputJson, redact);
      const offeredPayloadJson = precheck ? withPrecheckNote(payloadJson, precheck) : payloadJson;
      const offered = await sink.offer({
        threadId: input.threadId,
        partnerId: input.partnerId,
        toolName: input.toolName,
        actionSummary,
        payloadJson: offeredPayloadJson,
        inputDigest: proposal.inputDigest,
        rawInputJson: proposal.rawInputJson,
      });
      // A step put before the person as a proposal is told of there; one only parked is told of here.
      if (offered.kind === "unsafe") return park(UNATTENDED_NOTE);
      // The person's own earlier word on this very call, said with the not-done lead: a refusal nobody has to answer is.
      if (offered.kind === "not_offered") return { approvalId: "", status: "denied", note: `${NOT_DONE_LEAD}${offered.note}` };
      return { approvalId: "", status: "deferred", note: offered.note };
    }

    // The same action earlier in this conversation never reported how it ended — the app quit while
    // it ran. A new run is the person's to approve, but not without knowing that: said on the card,
    // beside the command, as a field the card reads and strips from the arguments.
    const priorUnknown = await this.repos.findUnknownActionAudit(input.threadId, input.toolName, actionSummary);
    if (priorUnknown) {
      payloadJson = withUnconfirmedNote(
        payloadJson,
        priorUnknown.verification?.outcome === "confirmed_executed" ? CONFIRMED_EXECUTED_PRIOR_NOTE : undefined,
      );
    }

    const precheck = await this.runPreApprovalCheck(
      input.toolName,
      options?.proposal?.rawInputJson ?? input.payloadJson,
      redact,
    );
    if (precheck) {
      payloadJson = withPrecheckNote(payloadJson, precheck);
    }
    if (isSessionEnded()) {
      return { approvalId: "", status: "expired", note: RUN_ENDED_NOTE };
    }

    const approval = await this.repos.createApproval({
      threadId: input.threadId,
      partnerId: input.partnerId,
      toolName: input.toolName,
      actionSummary,
      payloadJson,
      idempotencyKey: input.idempotencyKey,
      ...(options?.destructive === true ? { destructive: true } : {}),
    });
    if (options?.destructive === true) {
      markDestructiveTool(input.toolName);
    }

    if (isSessionEnded()) {
      const expired = await this.repos.resolveApproval(approval.id, "expired").catch(() => null);
      if (expired) this.emitFinished(expired, RUN_ENDED_NOTE);
      return { approvalId: approval.id, status: "expired", note: RUN_ENDED_NOTE };
    }

    // The same call may already wait as a proposal: the person's word on this card is then its word
    // on that too, and the call's audit settles both.
    if (options?.proposal) {
      await this.proposalSink?.linkApproval(input.threadId, input.toolName, options.proposal.inputDigest, approval.id);
    }

    this.notifyStateMaybeChanged(input.threadId);
    for (const listener of this.listeners) {
      listener(approval);
    }

    // S1 松绑（Owner 2026-12-19）：审批不再有 10 分钟硬超时——外发审批挂起，等人决定；
    // 结束路径只剩三个：本人决定、所在运行结束（RUN_ENDED）、应用重启后上下文失效。
    return new Promise<ApprovalDecisionResult>((resolvePromise) => {
      this.waiters.set(approval.id, {
        resolve: resolvePromise,
        sessionId: input.sessionId,
        grant: options?.grant,
        grantsOnApprove: options?.grantsOnApprove,
      });
      if (input.sessionId) {
        const waiting = this.waitingBySession.get(input.sessionId) ?? new Set<string>();
        waiting.add(approval.id);
        this.waitingBySession.set(input.sessionId, waiting);
      }
    });
  }

  /**
   * Marks an approval expired and answers whoever is waiting for it. An approval nobody waits for any
   * more — it was decided — is left alone: its record says what the person decided.
   */
  private async expireApproval(approvalId: string, note: string): Promise<ApprovalRecord | null> {
    const waiter = this.waiters.get(approvalId);
    if (!waiter) return null;
    this.waiters.delete(approvalId);
    if (waiter.sessionId) {
      this.waitingBySession.get(waiter.sessionId)?.delete(approvalId);
    }
    waiter.resolve({ approvalId, status: "expired", note });
    const expired = await this.repos.resolveApproval(approvalId, "expired").catch(() => null);
    if (expired) this.emitFinished(expired, note);
    return expired;
  }

  /**
   * Holds every outward action until `ready` resolves: the app does not let one go out before it
   * knows what became of the ones it was doing when it last quit. A check that fails keeps them
   * held — each is then refused with why, and nothing is sent.
   */
  holdOutwardUntil(ready: Promise<void>): void {
    this.outwardHold.until(ready);
  }

  /** Asked by the evaluator for an outward action that takes no card because it was allowed beforehand. */
  outwardHeld(): Promise<boolean> {
    return this.outwardHold.held();
  }

  /**
   * Reconciles any `pending` approvals left over from a previous app session.
   * Because tool execution waiters are in-memory, a post-restart approval can never
   * actually execute the tool — expiring them honestly prevents "fake approved" illusions.
   */
  async reconcileStaleApprovalsOnStartup(): Promise<number> {
    const stale = await this.repos.listPendingApprovals();
    const touchedThreads = new Set<string>();
    for (const item of stale) {
      if (this.waiters.has(item.id)) continue;
      const expired = await this.repos.resolveApproval(item.id, "expired").catch(() => null);
      if (expired) {
        this.emitFinished(expired, "应用重启后审批上下文已失效，已自动过期；未产生任何外部副作用。");
        touchedThreads.add(expired.threadId);
      }
    }
    for (const tid of touchedThreads) {
      this.notifyStateMaybeChanged(tid);
    }
    return stale.length;
  }

  /**
   * Expires any pending approvals belonging to a specific partner job/partner on a thread
   * (e.g. when a running ACP worker is cancelled or fails while waiting for permission).
   */
  async expireApprovalsForPartner(threadId: string, partnerId: string): Promise<number> {
    const pending = await this.repos.listPendingApprovals(threadId);
    const matching = pending.filter((a) => a.partnerId === partnerId);
    for (const item of matching) {
      await this.expireApproval(item.id, PARTNER_ENDED_NOTE);
    }
    if (matching.length > 0) {
      this.notifyStateMaybeChanged(threadId);
    }
    return matching.length;
  }

  /**
   * Takes back what a run of `sessionId` still waits for. A run that ended — it finished, was stopped,
   * or was ended by the host — can no longer execute what it asked for: a card left on screen would
   * promise otherwise, and an approval given late would be taken for one that will run. Only waits
   * still open are touched. Returns how many were taken back.
   */
  async expireApprovalsOfSession(sessionId: string): Promise<number> {
    this.sessionEndGen.set(sessionId, (this.sessionEndGen.get(sessionId) ?? 0) + 1);
    const waiting = this.waitingBySession.get(sessionId);
    this.waitingBySession.delete(sessionId);
    let takenBack = 0;
    for (const approvalId of waiting ?? []) {
      if (!this.waiters.has(approvalId)) continue;
      const expired = await this.expireApproval(approvalId, RUN_ENDED_NOTE);
      if (!expired) continue;
      takenBack += 1;
      this.notifyStateMaybeChanged(expired.threadId);
    }
    return takenBack;
  }

  /**
   * Resolves an active in-memory approval. If the approval has no live execution waiter
   * (e.g. left over from a prior process), refuses fake "approved" execution and expires it.
   */
  /** `allowSameSite`: the person approved and said the same kind of action on this site may go unasked from now on. */
  async resolve(
    approvalId: string,
    decision: "approved" | "denied",
    note?: string,
    allowSameSite?: boolean,
  ): Promise<ApprovalRecord> {
    const waiter = this.waiters.get(approvalId);
    if (decision === "approved" && !waiter) {
      const expired = await this.repos.resolveApproval(approvalId, "expired");
      this.notifyStateMaybeChanged(expired.threadId);
      this.emitFinished(expired, "该审批对应的执行上下文已随上次会话结束，已自动标记为过期。");
      throw new Error(
        "该审批对应的执行上下文已随上次会话结束，已自动标记为过期；未产生任何外部副作用，请在对话中重新发起操作。",
      );
    }

    // Atomically detach the waiter BEFORE awaiting SQLite so a concurrent session-expiry
    // cannot split-brain resolve the tool promise as "expired" while returning "approved" to UI.
    if (waiter) {
      this.waiters.delete(approvalId);
      if (waiter.sessionId) {
        this.waitingBySession.get(waiter.sessionId)?.delete(approvalId);
      }
    }

    let updated: ApprovalRecord;
    try {
      updated = await this.repos.resolveApproval(approvalId, decision);
    } catch (error) {
      if (waiter) {
        // A refusal is the person's even when the record of it could not be written.
        waiter.resolve({ approvalId, status: "expired", ...(decision === "denied" ? { decidedByPerson: true } : {}), note: "写入审批结果失败，本次操作未执行。" });
      }
      throw error;
    }

    this.notifyStateMaybeChanged(updated.threadId);
    if (updated.destructive === true) {
      markDestructiveTool(updated.toolName);
    }
    this.emitFinished(updated, note ?? null, true);
    if (waiter) {
      // On the person's word only: the checkbox on a call's card, or the approval of a card that
      // asks for scope. Nothing is remembered for a call merely let through.
      const allowed = decision === "approved" && waiter.sessionId
        ? [...(allowSameSite === true && waiter.grant ? [waiter.grant] : []), ...(waiter.grantsOnApprove ?? [])]
        : [];
      if (allowed.length > 0 && waiter.sessionId) {
        const granted = this.grants.get(waiter.sessionId) ?? new Set<string>();
        for (const scope of allowed) granted.add(grantKey(scope));
        this.grants.set(waiter.sessionId, granted);
      }
      waiter.resolve({
        approvalId: updated.id,
        status: decision,
        note: note ?? null,
        decidedByPerson: true,
      });
    }
    return updated;
  }

  dispose(): void {
    const disposeNote = "应用正在关闭，未确认的审批已自动过期；未产生任何外部副作用。";
    for (const [id, waiter] of this.waiters.entries()) {
      void this.repos
        .resolveApproval(id, "expired")
        .then((record) => this.emitFinished(record, disposeNote))
        .catch(() => undefined);
      waiter.resolve({
        approvalId: id,
        status: "expired",
        note: disposeNote,
      });
    }
    this.waiters.clear();
    this.waitingBySession.clear();
    this.sessionEndGen.clear();
    this.inflightFingerprints.clear();
  }
}
