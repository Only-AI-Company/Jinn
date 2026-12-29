import type { ActionAuditRecord, ActionProposalRecord, ProposalStatus } from "@shared/domain";
import { PROPOSAL_OPEN } from "@shared/proposalStatus";
import type { JinnRepositories } from "../storage/repositories";
import type { PiSessionHost } from "../pi/sessionHost";
import { hostOwnBridge } from "../pi/hostOwnBridge";
import { proposalAlreadyExecutedNote, proposalApprovedNote, proposalOfferedNote, proposalRefusedNote } from "./approvalNotes";

export type ProposalSessionHost = Pick<
  PiSessionHost,
  "enqueueMessage" | "isQueueIdle" | "onQueueIdle" | "queueState" | "removeQueuedMessage"
>;

export interface ProposalOfferInput {
  readonly threadId: string;
  readonly partnerId: string;
  readonly toolName: string;
  readonly actionSummary: string;
  /** The call as the card shows it, secrets already redacted. */
  readonly payloadJson: string;
  readonly inputDigest: string;
  /** The call's arguments as the model gave them. */
  readonly rawInputJson: string;
}

export type ProposalOfferResult =
  /** Put before the person for the first time. */
  | { readonly kind: "offered"; readonly proposal: ActionProposalRecord; readonly note: string }
  /** A proposal for this very call already stands; nothing new is put before the person. */
  | { readonly kind: "joined"; readonly proposal: ActionProposalRecord; readonly note: string }
  /** The person's word on this very call already exists and it was no: nothing is put before them again. */
  | { readonly kind: "not_offered"; readonly note: string }
  /** The arguments cannot be replayed as given, so the step is only parked, as it was before proposals. */
  | { readonly kind: "unsafe"; readonly reason: string };

export interface ProposalTaken {
  readonly approvalId: string;
  readonly note: string;
}

/** What the service tells when it finishes a schedule's run for it, so a page showing it reads it again. */
export interface ProposalChanges {
  notify(domain: "rhythms"): void;
}

/**
 * How long a step the person already let through is not put before them again, arguments and all.
 * The audit's duplicate lock is per run, so without this a daily run could offer yesterday's sent
 * letter again today.
 */
export const PROPOSAL_EXECUTED_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/** A placeholder the redactor left in some earlier output; replayed as an argument it would be sent as those words. */
const REDACTED_PLACEHOLDER = /\[REDACTED:[A-Z_]+_[a-z2-7]{8}\]/;

const STALE_NOTE = "你批准了这一步，但接着的运行结束了，它没有被执行。上面的对话说明了原因；要再做，重新批准。";

/** The words a queued resume is found by when the person takes their approval back. */
const resumeMarker = (proposalId: string): string => `[proposal ${proposalId}]`;

/** What the run that takes an approved step is told. The arguments are repeated so it replays them exactly. */
export function buildExecuteResumeText(proposal: ActionProposalRecord): string {
  return [
    `${resumeMarker(proposal.id)} 本人批准了你之前交出的这一步，现在执行它：${proposal.toolName}。`,
    "只做这一件事：用下面这组参数原样再调用一次，它会直接放行，并照常留下审计。参数一个字都不要改；也不要顺带做别的需要本人批准的事。",
    `参数：${proposal.rawInputJson}`,
    "执行完用一句话说明结果。如果它没有放行，照实说明原因，不要换一种方式再试。",
  ].join("\n");
}

/** What the run is told when the person turned a step down and said how it should change. */
export function buildReviseResumeText(proposal: ActionProposalRecord, note: string): string {
  return [
    `${resumeMarker(proposal.id)} 本人打回了你交出的这一步（${proposal.toolName}），要求修改后再交。修改意见：「${note}」`,
    "请按修改意见改好，然后重新发起同样的操作，把它交给本人批准；它不会直接发出。不要自行用别的方式发出，也不要交出一份没有改动的。",
  ].join("\n");
}

/** The first words of a tool's receipt, for a person: what went wrong, not the whole record. */
function receiptPreview(audit: ActionAuditRecord): string {
  const raw = audit.externalReceiptJson;
  if (!raw) return "没有回执";
  try {
    const parsed: unknown = JSON.parse(raw);
    const preview = parsed && typeof parsed === "object" ? (parsed as { preview?: unknown }).preview : undefined;
    if (typeof preview === "string" && preview.trim() !== "") return preview.trim().slice(0, 200);
  } catch {
    // Not JSON: the record is shown as it is, cut to a length a person reads.
  }
  return raw.slice(0, 200);
}

function failureNote(audit: ActionAuditRecord): string {
  return `执行失败：${receiptPreview(audit)}`;
}

/**
 * Outward actions a run nobody watched could not take, kept for the person's word.
 *
 * Approving is not executing. The click queues one more unattended run in the same conversation,
 * and the one call that matches the proposal — same conversation, same tool, same arguments — is
 * let through and audited like any approved call. Nothing is ever dispatched from the click itself,
 * so a proposal cannot send anything the person has not read, and nothing goes out twice: taking
 * a step is a compare-and-set on its status.
 *
 * Every status change is written in exactly one place, and what the person is told follows the
 * record, never the other way round.
 */
export class ProposalService {
  private readonly changeListeners = new Set<(proposal: ActionProposalRecord) => void>();
  /** Proposals whose resume run is queued or going, by conversation: settled when the queue runs dry. */
  private readonly awaitingRun = new Map<string, Set<string>>();
  /** Proposals whose resume run is being queued right now. */
  private readonly queueing = new Set<string>();
  private readonly unlinkQueueIdle: () => void;
  private readonly repos: JinnRepositories;
  private readonly sessionHost: ProposalSessionHost;
  private readonly redactOf: () => ((text: string) => Promise<string>) | undefined;
  private readonly changes: ProposalChanges;

  private async notifyProposalSettled(proposal: ActionProposalRecord): Promise<void> {
    try {
      await this.onProposalSettled?.(proposal);
    } catch (error) {
      console.warn(`[Jinn Proposals] could not sync settled proposal ${proposal.id} to its goal: ${String(error)}`);
    }
  }

  constructor(
    repos: JinnRepositories,
    sessionHost: ProposalSessionHost,
    redactOf: () => ((text: string) => Promise<string>) | undefined = () => hostOwnBridge()?.safety.redactSecrets,
    changes: ProposalChanges,
    private readonly onProposalSettled?: (proposal: ActionProposalRecord) => Promise<void> | void,
  ) {
    this.repos = repos;
    this.sessionHost = sessionHost;
    this.redactOf = redactOf;
    this.changes = changes;
    this.unlinkQueueIdle = sessionHost.onQueueIdle((threadId) => {
      this.settleThread(threadId).catch((error: unknown) => {
        console.warn(`[Jinn Proposals] could not settle the proposals of ${threadId}: ${String(error)}`);
      });
    });
  }

  dispose(): void {
    this.unlinkQueueIdle();
    this.changeListeners.clear();
    this.awaitingRun.clear();
    this.queueing.clear();
  }

  onChange(listener: (proposal: ActionProposalRecord) => void): () => void {
    this.changeListeners.add(listener);
    return () => {
      this.changeListeners.delete(listener);
    };
  }

  private emitChange(proposal: ActionProposalRecord): void {
    for (const listener of this.changeListeners) listener(proposal);
  }

  listByThread(threadId: string): Promise<readonly ActionProposalRecord[]> {
    return this.repos.proposals.listByThread(threadId);
  }

  /** What is still open — waiting, taken, not taken or failed: what the person is still owed. */
  listOpen(): Promise<readonly ActionProposalRecord[]> {
    return this.repos.proposals.listOpen();
  }

  countByStatus(status: ProposalStatus, threadId?: string): Promise<number> {
    return this.repos.proposals.countByStatus(status, threadId);
  }

  /**
   * Puts a step before the person. The person's latest word on this very call comes first: a step
   * they let through lately is not offered again, and one they refused is not offered again either.
   * What is kept for replay is the arguments as the model gave them, so they are kept only when
   * they can be replayed as given.
   */
  async offer(input: ProposalOfferInput): Promise<ProposalOfferResult> {
    const latest = await this.repos.proposals.findLatest(input.threadId, input.toolName, input.inputDigest);
    if (latest?.status === "executed") {
      const executedAt = Date.parse(latest.executedAt ?? "");
      if (!Number.isNaN(executedAt) && Date.now() - executedAt < PROPOSAL_EXECUTED_WINDOW_MS) {
        return { kind: "not_offered", note: proposalAlreadyExecutedNote(latest.executedAt) };
      }
    }
    if (latest?.status === "denied") {
      return { kind: "not_offered", note: proposalRefusedNote(latest.decidedAt, latest.note) };
    }
    if (latest && this.repos.proposals.isLive(latest.status)) {
      return { kind: "joined", proposal: latest, note: proposalOfferedNote(latest.id, latest.status === "approved" ? "approved" : "waiting") };
    }

    const replayable = await this.replayableVerbatim(input.rawInputJson);
    if (replayable !== true) return { kind: "unsafe", reason: replayable };

    const thread = await this.repos.getThread(input.threadId);
    try {
      const proposal = await this.repos.proposals.insert({
        threadId: input.threadId,
        partnerId: input.partnerId,
        goalId: thread?.goalId ?? null,
        rhythmId: thread?.rhythmId ?? null,
        toolName: input.toolName,
        actionSummary: input.actionSummary,
        payloadJson: input.payloadJson,
        inputDigest: input.inputDigest,
        rawInputJson: input.rawInputJson,
      });
      this.emitChange(proposal);
      return { kind: "offered", proposal, note: proposalOfferedNote(proposal.id, "waiting") };
    } catch (error) {
      // Another call offered this very step first: the unique index leaves exactly one standing.
      const raced = await this.repos.proposals.findLive(input.threadId, input.toolName, input.inputDigest);
      if (raced) return { kind: "joined", proposal: raced, note: proposalOfferedNote(raced.id, "waiting") };
      throw error;
    }
  }

  /**
   * Whether the arguments can be kept and replayed as given. A redacted placeholder would be sent
   * as those literal words; arguments the redactor rewrites could not be replayed as approved.
   * No redactor at all is no answer, and the step is not kept.
   */
  private async replayableVerbatim(raw: string): Promise<true | string> {
    if (REDACTED_PLACEHOLDER.test(raw)) return "参数里带着已脱敏的占位符，没法原样重放。";
    const redact = this.redactOf();
    if (!redact) return "凭据脱敏现在不可用，没法确认参数里没有密钥。";
    let shown: string;
    try {
      shown = await redact(raw);
    } catch (error) {
      return `凭据脱敏没有完成（${error instanceof Error ? error.message : String(error)}）。`;
    }
    return shown === raw ? true : "参数里有会被当作密钥脱敏的内容，没法原样重放。";
  }

  /**
   * The run that resumes takes the step the person approved — once. Nothing is returned when no
   * approved step stands for this call, and then the call goes on to be offered like any other.
   */
  async consumeApproved(threadId: string, toolName: string, inputDigest: string): Promise<ProposalTaken | null> {
    const live = await this.repos.proposals.findLive(threadId, toolName, inputDigest);
    if (!live || live.status !== "approved") return null;
    const approvalId = `proposal:${live.id}`;
    const taken = await this.repos.proposals.transition(live.id, ["approved"], "executing", { approvalId, note: null });
    if (!taken) return null;
    this.emitChange(taken);
    return { approvalId, note: proposalApprovedNote(live.decidedAt) };
  }

  /**
   * A card in the conversation stands for a step already waiting as a proposal: the audit the
   * call writes under that card is read as the proposal's own, so the person's word on it settles
   * both and the step is never asked for twice.
   */
  async linkApproval(threadId: string, toolName: string, inputDigest: string, approvalId: string): Promise<void> {
    const live = await this.repos.proposals.findLive(threadId, toolName, inputDigest);
    if (!live || live.status === "executing" || live.approvalId === approvalId) return;
    const linked = await this.repos.proposals.transition(live.id, [live.status], live.status, { approvalId });
    if (linked) this.emitChange(linked);
  }

  /** The person approves: the step is marked theirs, and the run that is to take it is queued. */
  async approve(id: string): Promise<ActionProposalRecord> {
    const current = await this.repos.proposals.findById(id);
    if (!current) throw new Error("没有找到这一步的提案；它可能已经不在了。");
    if (current.status === "executing") throw new Error("这一步正在执行，不用再批准。");
    if (current.status === "executed") throw new Error("这一步已经执行过了。");
    if (current.status === "denied") throw new Error("这一步你已经拒绝过；要再做，请在对话里说一声。");
    if (current.status === "approved") {
      // Approved already, so its run is being queued, queued or going — or, when nothing is left of
      // it, gone: then, and only then, it is queued again.
      const gone = !this.queueing.has(id) && !this.awaitingRun.get(current.threadId)?.has(id);
      if (!gone && (this.queueing.has(id) || !this.sessionHost.isQueueIdle(current.threadId))) return current;
      return this.queueRun(current, "approved", buildExecuteResumeText(current));
    }
    const approved = await this.repos.proposals.transition(id, [current.status], "approved", {
      note: null,
      decidedAt: new Date().toISOString(),
    });
    if (!approved) {
      // A second click, in before this one's write: the step is approved either way, and its run is being queued.
      const raced = await this.repos.proposals.findById(id);
      if (raced?.status !== "approved") throw new Error("这一步的状态刚变了，没有批准成；刷新后再看。");
      return raced;
    }
    this.emitChange(approved);
    return this.queueRun(approved, current.status, buildExecuteResumeText(approved));
  }

  /**
   * The person turns the step down. With a note it is sent back to be changed and offered again:
   * the run is queued at once, so a reworded step does not wait for the next scheduled run.
   */
  async deny(id: string, options: { readonly note?: string; readonly revise: boolean }): Promise<ActionProposalRecord> {
    const current = await this.repos.proposals.findById(id);
    if (!current) throw new Error("没有找到这一步的提案；它可能已经不在了。");
    if (current.status === "executing" || current.status === "executed") {
      throw new Error("这一步已经在执行或已经执行，拒绝不了；要补救请到目标平台处理。");
    }
    const note = options.note?.trim() || null;
    if (options.revise && !note) throw new Error("打回修改需要写一句修改意见。");
    this.takeBackQueuedRun(current);
    const denied = await this.repos.proposals.transition(id, [current.status], "denied", {
      note,
      reviseRequested: options.revise,
      decidedAt: new Date().toISOString(),
    });
    if (!denied) throw new Error("这一步的状态刚变了，没有拒绝成；刷新后再看。");
    this.emitChange(denied);
    await this.notifyProposalSettled(denied);
    await this.finishSchedulesWaitingOn(denied.threadId);
    if (options.revise && note) {
      await this.queueRun(denied, "denied", buildReviseResumeText(denied, note));
    }
    return denied;
  }

  /**
   * A schedule whose last run ended waiting for the person is said to wait only while something
   * does: when the last step handed back in that conversation is done with — sent or refused — its
   * run is finished. Until 2026-12-26 it went on saying so until its next run, days after the
   * person had answered. A step that failed still waits (it may be approved again), so it holds.
   */
  private async finishSchedulesWaitingOn(threadId: string): Promise<void> {
    const open = (await this.repos.proposals.listByThread(threadId)).filter((proposal) => PROPOSAL_OPEN.has(proposal.status));
    if (open.length > 0) return;
    const waiting = (await this.repos.listRhythms()).filter(
      (rhythm) => rhythm.lastStatus === "needs_user" && rhythm.lastThreadId === threadId,
    );
    if (waiting.length === 0) return;
    const lastCompletedAt = new Date().toISOString();
    for (const rhythm of waiting) {
      await this.repos.updateRhythmRunState(rhythm.id, { lastStatus: "completed", lastError: null, lastCompletedAt });
    }
    this.changes.notify("rhythms");
  }

  /**
   * Queues the run that takes the step. A queue that cannot take it puts the proposal back where it
   * was — the person's word is not spent on a run that never began — and says why.
   */
  private async queueRun(proposal: ActionProposalRecord, fallback: ProposalStatus, text: string): Promise<ActionProposalRecord> {
    // One queueing at a time: a run asked for twice in the same breath is asked for once.
    if (this.queueing.has(proposal.id)) return (await this.repos.proposals.findById(proposal.id)) ?? proposal;
    this.queueing.add(proposal.id);
    try {
      const accepted = await this.sessionHost.enqueueMessage({
        threadId: proposal.threadId,
        text,
        triggerSource: "worker_callback",
      });
      this.track(proposal.id, proposal.threadId);
      if (accepted.outcome) {
        // A run that started at once is settled by its own outcome; one put in a queue when the queue runs dry.
        const settle = (): void => {
          this.settleThread(proposal.threadId).catch((error: unknown) => {
            console.warn(`[Jinn Proposals] could not settle the proposals of ${proposal.threadId}: ${String(error)}`);
          });
        };
        void accepted.outcome.then(settle, settle);
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      const restored = await this.repos.proposals.transition(proposal.id, ["approved"], fallback, {
        note: `续跑没能启动（${reason}）。可以再批准一次。`,
      });
      if (restored) this.emitChange(restored);
      throw new Error(`批准记下了，但续跑没能启动：${reason} 这一步保留着，可以再点一次批准。`, { cause: error });
    } finally {
      this.queueing.delete(proposal.id);
    }
    return (await this.repos.proposals.findById(proposal.id)) ?? proposal;
  }

  private track(proposalId: string, threadId: string): void {
    const ids = this.awaitingRun.get(threadId) ?? new Set<string>();
    ids.add(proposalId);
    this.awaitingRun.set(threadId, ids);
  }

  /** Takes a queued resume out of the conversation's queue, when it has not started yet. */
  private takeBackQueuedRun(proposal: ActionProposalRecord): void {
    const marker = resumeMarker(proposal.id);
    const queued = this.sessionHost.queueState(proposal.threadId);
    for (let index = 0; index < queued.length; index += 1) {
      const item = queued[index];
      if (item && item.text.startsWith(marker)) this.sessionHost.removeQueuedMessage(proposal.threadId, index);
    }
    this.awaitingRun.get(proposal.threadId)?.delete(proposal.id);
  }

  /**
   * A conversation's queue ran dry: every run queued for it has come and gone. A proposal still
   * `approved` was not taken by the run that was to take it — the model did not make the call, or
   * could not — and is set down as that, instead of waiting for a run that will never come.
   */
  private async settleThread(threadId: string): Promise<void> {
    if (!this.sessionHost.isQueueIdle(threadId)) return;
    const ids = this.awaitingRun.get(threadId);
    if (!ids || ids.size === 0) return;
    this.awaitingRun.delete(threadId);
    for (const id of ids) {
      const stale = await this.repos.proposals.transition(id, ["approved"], "stale", {
        note: STALE_NOTE,
        decidedAt: new Date().toISOString(),
      });
      if (stale) this.emitChange(stale);
    }
  }

  /**
   * What became of a call, from its audit row. The audit is the fact and the proposal follows it:
   * a row written under a proposal's approval — or under a card that stands for it — settles it,
   * whichever of the two paths the call came by.
   */
  async onAudit(audit: ActionAuditRecord): Promise<void> {
    if (!audit.approvalId) return;
    const proposal = await this.repos.proposals.findByApprovalId(audit.approvalId);
    if (!proposal || proposal.status === "executed" || proposal.status === "denied") return;
    const now = new Date().toISOString();
    const verification = audit.verification?.outcome;
    let next: ActionProposalRecord | null = null;
    if (audit.status === "committed" || verification === "confirmed_executed") {
      next = await this.repos.proposals.transition(proposal.id, ["pending", "approved", "executing", "failed"], "executed", {
        executedAt: now,
        note: verification === "confirmed_executed" && audit.status !== "committed" ? "结果曾未知，本人已核验：确已执行。" : null,
      });
    } else if (verification === "confirmed_not_executed") {
      next = await this.repos.proposals.transition(proposal.id, ["executing", "failed"], "failed", {
        note: "结果曾未知，本人已核验：没有执行。要再做可以重新批准。",
      });
    } else if (audit.status === "failed") {
      if (proposal.status !== "executing") return;
      next = await this.repos.proposals.transition(proposal.id, ["executing"], "failed", { note: failureNote(audit) });
    } else if (audit.status === "unknown") {
      if (proposal.status !== "executing") return;
      next = await this.repos.proposals.transition(proposal.id, ["executing"], "executing", {
        note: "结果未知：没法确认它有没有发出去。到目标平台核对后，在审计记录里标明。",
      });
    } else {
      // `pending`: the call is going out under this approval. A proposal it was only linked to is now taken.
      if (proposal.status === "executing") return;
      next = await this.repos.proposals.transition(proposal.id, ["pending", "approved"], "executing", {
        decidedAt: proposal.decidedAt ?? now,
        note: proposal.status === "pending" ? "本人在对话里发起了同样的操作，并批准了它。" : null,
      });
    }
    if (next) this.emitChange(next);
    if (next && (next.status === "executed" || next.status === "denied")) await this.notifyProposalSettled(next);
    if (next?.status === "executed") await this.finishSchedulesWaitingOn(next.threadId);
  }

  /**
   * Accounts for what the last app session left in the middle. A step being taken when the app
   * quit is settled by its audit — sent, or not sent — and an approved step whose run never began
   * is put back before the person, since the queue it was in is gone with the app.
   */
  async reconcileOnStartup(): Promise<number> {
    const open = await this.repos.proposals.listOpen();
    const now = new Date().toISOString();
    let accounted = 0;
    for (const proposal of open) {
      if (proposal.status === "executing") {
        const audit = proposal.approvalId ? await this.repos.findLatestActionAuditByApprovalId(proposal.approvalId) : null;
        const sent = audit?.status === "committed" || audit?.verification?.outcome === "confirmed_executed";
        const note = !audit
          ? "应用在执行途中退出，这一步没有发出的记录。可以重新批准。"
          : audit.status === "unknown" || audit.status === "pending"
            ? "应用在执行途中退出，结果未知。先到目标平台核对它有没有发出去，再决定要不要重新批准。"
            : failureNote(audit);
        const settled = sent
          ? await this.repos.proposals.transition(proposal.id, ["executing"], "executed", { executedAt: now, note: null })
          : await this.repos.proposals.transition(proposal.id, ["executing"], "failed", { note });
        if (settled) {
          accounted += 1;
          this.emitChange(settled);
          if (settled.status === "executed" || settled.status === "denied") await this.notifyProposalSettled(settled);
          if (settled.status === "executed") await this.finishSchedulesWaitingOn(settled.threadId);
        }
      } else if (proposal.status === "approved") {
        const back = await this.repos.proposals.transition(proposal.id, ["approved"], "pending", {
          decidedAt: null,
          note: "应用重启，批准后的续跑没有开始。可以重新批准。",
        });
        if (back) {
          accounted += 1;
          this.emitChange(back);
        }
      }
    }
    return accounted;
  }
}
