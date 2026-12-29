import type { HeldStep } from "@shared/chatStream";
import type { ApprovalDecisionResult } from "@shared/hostBridge";
import { NOT_DONE_LEAD, UNATTENDED_NOTE } from "@jinn/host-sdk";
import { PROPOSAL_OFFERED_LEAD } from "./approvalNotes";
import type { ToolStopKind } from "./toolStops";

/**
 * Every sentence that says a call was held back starts with this; the timeline reads it as
 * "not done", not "failed". The words are the SDK's, so that a package reports a held-back call
 * with the same lead.
 */
export { NOT_DONE_LEAD };

/**
 * What the model is told when an outward action was not approved — the same words the person reads
 * in the timeline. A bare note would read as if the action had run and the person commented
 * afterwards.
 */
export function notDoneReason(decision: ApprovalDecisionResult): string {
  if (decision.decidedByPerson) {
    return decision.note
      ? `${NOT_DONE_LEAD}被打回了，修改意见是「${decision.note}」。没有任何外部改动。`
      : `${NOT_DONE_LEAD}没有得到批准。没有任何外部改动。`;
  }
  // Nobody was watching this run: the step was handed back to be parked, not refused by anyone.
  if (decision.status === "deferred") {
    return `${NOT_DONE_LEAD}${decision.note ?? "当前运行无人值守，不会停下来等待人工审批。这一步没有执行，也没有任何外部改动。"}`;
  }
  // A card nobody answered — left too long, or its run ended — is not a refusal and not a tool that
  // broke: the step was not let through, and is said with the same lead as one that was turned down.
  // Until 2026-12-13 a card that timed out was shown as a failed call.
  if (decision.status === "expired") {
    return `${NOT_DONE_LEAD}${decision.note ?? "这个决定没有完成。没有任何外部改动。"}`;
  }
  return decision.note ?? `${NOT_DONE_LEAD}没有得到批准。没有任何外部改动。`;
}

/**
 * How the turn's counters take a call that was not let through. A refusal is the person's, and only
 * that: when nobody decided anything — a card nobody answered in time, the app holding the action
 * back — the call is the host's stop and is not counted against the person. Nobody watching the run
 * is its own outcome — the step waits for the person — and is kept apart from a rule's stop, which
 * is what an action is while the outward records of the last sitting are not settled yet.
 * Until 2026-12-13 a card that timed out was counted as a refusal, and a rhythm's record read
 * "1 次未批准" for a run in which nobody had said anything.
 */
export function stopKindOf(decision: ApprovalDecisionResult): ToolStopKind {
  if (decision.status === "deferred") return "deferred";
  return decision.decidedByPerson === true ? "rejected" : "blocked";
}

/**
 * The words of a tool's result, whatever shape they were kept in: Pi hands a result back as
 * `{ content, details }`, a conversation file keeps the list of blocks alone, and a plain string is
 * read as itself. Reading one shape and being given another is how a step comes back as failed.
 */
export function resultTextOf(value: unknown): string {
  if (typeof value === "string") return value;
  if (!value || typeof value !== "object") return "";
  const blocks = Array.isArray(value) ? value : (value as { content?: unknown }).content;
  if (!Array.isArray(blocks)) return "";
  return blocks
    .filter(
      (block): block is { type: "text"; text: string } =>
        typeof block === "object" && block !== null && (block as { type?: unknown }).type === "text" && typeof (block as { text?: unknown }).text === "string",
    )
    .map((block) => block.text)
    .join("\n");
}

/**
 * Which kind of held-back call a result is, read from the sentence the host wrote for it. A
 * conversation is shown again from its saved results, when the reason it was stopped is long gone;
 * the sentence is the one thing that is always there, so it carries the kind.
 *
 * `parked`: nobody was watching the run, so the step was handed back and waits for the person.
 * `not-run`: it was not let through while a decision was being waited for — the person turned it
 * down, did not answer in time, or the page they approved had changed by the time they answered.
 *
 * Only a result worded with the not-done sentence is one of these. A call a rule stopped — by the
 * workspace boundary, by the lock on an action already sent, or while the last sitting's outward
 * records are not settled — carries its own sentence and stays a failed call.
 */
export function heldStepOfText(text: string): HeldStep | undefined {
  if (!text.startsWith(NOT_DONE_LEAD)) return undefined;
  return text.startsWith(`${NOT_DONE_LEAD}${UNATTENDED_NOTE}`) || proposedStepOfText(text) ? "parked" : "not-run";
}

/** Whether a held-back call's words say the step was put before the person as a proposal. */
export function proposedStepOfText(text: string): boolean {
  return text.startsWith(`${NOT_DONE_LEAD}${PROPOSAL_OFFERED_LEAD}`);
}

/** The kind of a held-back call, read from its result in any shape it was kept. */
export function heldStepOf(result: unknown): HeldStep | undefined {
  return heldStepOfText(resultTextOf(result));
}

/** Whether a saved result is a step that waits for the person as a proposal. */
export function proposedStepOf(result: unknown): boolean {
  return proposedStepOfText(resultTextOf(result));
}

/**
 * A step held back, as a run's record notes where it stopped; nothing for a call that is not one.
 * Until 2026-12-13 one that was not let through — a card nobody answered, a page that moved under
 * it, a refusal — was written down as a call that failed, where the conversation says it was not run.
 */
export function heldStepRecord(toolName: string, result: unknown): string | null {
  const held = heldStepOf(result);
  if (held === "parked") return parkedStepRecord(toolName);
  return held === "not-run" ? `${toolName} 未执行` : null;
}

/**
 * The events of calls the run's stop cut off. Marked by the turn's counters — the one reader that
 * is told when the host asks the engine to stop — and read off the same event by the conversation
 * and the run's record, which see only the result. Keyed by the event itself, so nothing outlives
 * the moment it is handed around. Until 2026-12-14 each reader looked for `AbortError` or
 * `Command aborted` in the result's words: a test run whose failure mentioned `AbortError` was
 * passed over as stopped, and a call the engine skipped after Stop ("Operation aborted") was
 * counted as a tool that failed.
 */
const cutByStop = new WeakSet<object>();

export function noteCutByStop(event: object): void {
  cutByStop.add(event);
}

/** Whether the turn's counters found this call cut by the run's stop. */
export function cutByStopOf(event: object): boolean {
  return cutByStop.has(event);
}

/**
 * The sentences the engine, its shell and the host leave when the run's stop cut a call off. Read
 * only where nothing else is left — a conversation opened again from its file — and whole: a word
 * of them inside a failure is a failure.
 */
const CUT_SENTENCES: ReadonlySet<string> = new Set([
  "Operation aborted",
  "Command aborted",
  "这次调用已取消：用户停止了这一轮，宿主不再等待它的结果。",
  "等待伙伴的过程中这一轮被停止了；伙伴的任务没有被取消。",
  "这一轮已经停止：等待交还浏览器已取消，这次操作没有执行。",
]);

/** Whether a saved result is one of those sentences — alone, or, for a command's, as its last line. */
export function cutByStopSentence(text: string): boolean {
  const lines = text.trim().split("\n");
  const last = lines.at(-1)?.trim() ?? "";
  return CUT_SENTENCES.has(last) && (lines.length === 1 || last === "Command aborted");
}

/**
 * A step parked for the person, as a conversation shows it — while the run goes on and when it is
 * opened again. The result's own words after the lead are written for the model, what to put in its
 * report, and are not for the person. Said to someone who may well be sitting there: a run started
 * by hand parks steps too, so this does not claim nobody was watching (until 2026-12-13 it did).
 */
export function parkedStepRow(toolName: string): string {
  return `${toolName} 等你决定：这一步没有执行；要做的话，在这里回复一句`;
}

/** The same step as a proposal shows it: nothing to type — it runs on the person's word alone. */
export function proposedStepRow(toolName: string): string {
  return `${toolName} 等你决定：这一步没有执行；批准后它会自己执行`;
}

/**
 * The same step as a run's record notes where it stopped. A record is read back by the model as
 * much as by the person, so it names the one who decides instead of speaking to them.
 */
export function parkedStepRecord(toolName: string): string {
  return `${toolName} 等用户决定：这一步没有执行`;
}
