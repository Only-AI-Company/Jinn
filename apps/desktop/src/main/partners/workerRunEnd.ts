import type { PartnerTerminalStatus } from "@shared/domain";
import type { PromptTurnResult } from "../pi/promptTurn";

/** What the worker wrote when it stopped to ask. Read in one place, for every kind of worker; until 2026-12-14 it was written out three times. */
export const NEEDS_USER_RE = /^\s*(?:NEEDS_USER:|需要用户确认[:：])/im;

export interface WorkerRunEnd {
  readonly status: PartnerTerminalStatus;
  /** Steps handed back because nobody was watching: they wait for the person. */
  readonly parkedSteps: number;
}

/**
 * A worker's ending when nothing stronger came first — time up, a stop, a failure — read the same
 * way for every kind of worker. A step handed back for approval is work waiting on the person
 * whatever the worker's last words say; the words still count when it stops to ask on its own.
 */
export function waitingEnd(parkedSteps: number, lastText: string): WorkerRunEnd {
  return parkedSteps > 0 || NEEDS_USER_RE.test(lastText) ? { status: "needs_user", parkedSteps } : { status: "completed", parkedSteps };
}

/**
 * What the job's report adds to the worker's own words when steps wait for the person — whatever
 * else ended the run (a stronger ending does not un-park a step; until 2026-12-14 a run that was
 * cut off or timed out after a step was handed back came back without a word about it). The report
 * is read by the boss model, so it says who decides, not who is being spoken to.
 */
export function parkedNote(end: WorkerRunEnd): string {
  return end.parkedSteps > 0 ? `\n\n另有 ${end.parkedSteps} 步需要用户决定，没有执行。` : "";
}

/**
 * How a worker's run ended.
 *
 * Time up is not the person's stop, and comes first: the job ended on its own limit, and what was
 * done is uncertain. So is an answer the model's length limit cut off: until 2026-12-14 it came
 * back completed, and what was written up to there was read as the report.
 *
 * A step handed back for approval is work waiting on the person whatever the worker's last words
 * say. Until 2026-12-13 only the words were read, and a worker that wrote "done" after a handed-back
 * `git push` came back `completed`. A step the boundary stopped is not waiting for anyone.
 *
 * Read from the turn's own result, where the steps are counted inside `counters`: taking a looser
 * shape here let the job read a count beside `status` on 2026-12-13, where nothing writes it.
 */
export function workerRunEnd(outcome: PromptTurnResult, lastText: string, timedOut: boolean, cancelled: boolean): WorkerRunEnd {
  const parkedSteps = outcome.counters.deferredToolCalls;
  if (timedOut) return { status: "failed", parkedSteps };
  if (cancelled || outcome.status === "cancelled") return { status: "cancelled", parkedSteps };
  if (outcome.status === "failed" || outcome.status === "truncated") return { status: "failed", parkedSteps };
  return waitingEnd(parkedSteps, lastText);
}

/** What the ACP protocol says of how a run ended. `exitCode` is null when the process was ended by a signal. */
export interface AcpOutcome {
  readonly stopReason: string;
  readonly exitCode: number | null;
  readonly text: string;
  readonly stderr: string;
  /**
   * Said by the host, not the agent: why a configured model or mode was not applied, why a
   * previous session was not carried over, and which session mode the run actually had. They
   * lead the receipt, so a report that reads "done" is never silently the default model on a
   * fresh session, nor a permissive posture left unrecorded.
   */
  readonly hostNotes?: readonly string[];
}

/**
 * How a partner agent's run ended, read from what the protocol says. An answer the agent's own
 * limit cut off is not a report of work that is done, and a refusal to go on is not a completion
 * (until 2026-12-14 both came back completed). The fallbacks claim nothing: an agent that wrote
 * nothing does not come back saying it finished.
 */
export function acpRunEnd(outcome: AcpOutcome, cancelled: boolean, parkedSteps: number): { readonly end: WorkerRunEnd; readonly summary: string } {
  const cutOff = outcome.stopReason === "max_tokens" || outcome.stopReason === "max_turn_requests";
  const end: WorkerRunEnd =
    cancelled || outcome.stopReason === "cancelled"
      ? { status: "cancelled", parkedSteps }
      : outcome.stopReason === "error" || outcome.stopReason === "refusal" || outcome.exitCode !== 0 || cutOff
        ? { status: "failed", parkedSteps }
        : waitingEnd(parkedSteps, outcome.text);
  const written = outcome.text.trim();
  const said =
    end.status === "cancelled"
      ? written || "任务已取消。"
      : end.status === "failed"
        ? cutOff
          ? `模型输出被截断，任务可能没有做完；它写到这里的：${written.slice(0, 1500) || "（没有留下文字）"}`
          : `${outcome.text}\n${outcome.stderr.slice(0, 1_500)}`.trim() || "ACP Agent 执行失败。"
        : written || "（它没有留下文字汇报。）";
  const hostSaid = (outcome.hostNotes ?? []).join(" ");
  // A step handed back stays parked whatever else ended the run; what the host substituted leads,
  // so the report of work is never read as if the configured model and context were there.
  return { end, summary: `${hostSaid ? `${hostSaid}\n` : ""}${said}${parkedNote(end)}` };
}
