import type { HostRhythmLastStatus, HostRhythmRecord } from "./records";

/**
 * "立刻巡检": a run of a scheduled task asked for by hand, from its page or by the boss's own tool.
 * What it is told afterwards is read here, once, from the rhythm's record.
 */

/** After this many runs in a row that failed, the host switches a rhythm off. The scheduler counts on the same number. */
export const FAILURES_BEFORE_PAUSE = 3;

/** What is read of a rhythm's record to tell how such a run went. */
export type HandTriggerRecord = Pick<
  HostRhythmRecord,
  "id" | "title" | "lastRunAt" | "lastStatus" | "lastError" | "lastThreadId" | "enabled" | "consecutiveFailures" | "runningSince"
>;

/** Whether the rhythm will run again on its own after this run. */
export type HandTriggerSchedule =
  | "continues"
  /** Off before the run asked for, or switched off earlier: this run did not switch it off. */
  | "paused"
  /** This run was one failure too many: the host switched the rhythm off. */
  | "paused-after-failures";

/** Said of a rhythm this run switched off; the page and the boss's tool each finish the sentence their own way. */
export const PAUSED_AFTER_FAILURES = "已连续失败多次，这条定时任务已自动停用";

export type HandTriggerOutcome =
  /** The run was asked for and ended this way. `error` is what the record says of it: why it failed, or what to look at. */
  | {
      readonly kind: "ended";
      readonly title: string;
      readonly status: HostRhythmLastStatus;
      readonly error: string | null;
      readonly schedule: HandTriggerSchedule;
      /** The conversation the run wrote to, where there is one. */
      readonly conversationId: string | null;
    }
  /**
   * A run is asked for, but how it ended is not in the record: the outcome could not be written, or
   * the record cannot be read. `said` is what the request reported, where it reported something.
   */
  | { readonly kind: "unrecorded"; readonly title: string; readonly said: string | null; readonly conversationId: string | null }
  /** It never started: the rhythm was running already, the app was at its limit, or it does not exist. */
  | { readonly kind: "refused"; readonly title: string; readonly reason: string };

/** What asking for a run needs of the host: the records, the request itself, and whether schedules run at all. */
export interface HandTriggerRhythms {
  list(): Promise<readonly HandTriggerRecord[]>;
  triggerNow(id: string): Promise<void>;
  /**
   * Whether the host is running schedules at all. When it is not, no rhythm runs again on its own,
   * whatever its own switch says. Left out by a host that always does.
   */
  scheduled?(): Promise<boolean> | boolean;
}

/**
 * Whether the rhythm will run again on its own. Off is read two ways, and only the record before
 * the run tells them apart: this run switched it off when it was on before and is one failure too
 * many. Until 2026-12-14 only the switch and the count were read, so a rhythm switched off long
 * before was said to have been switched off by this run; and a rhythm that is on promised another
 * run while the host was running no schedules at all.
 */
function scheduleOf(
  before: HandTriggerRecord | undefined,
  after: HandTriggerRecord,
  status: HostRhythmLastStatus,
  scheduled: boolean,
): HandTriggerSchedule {
  if (!after.enabled) {
    const tripped =
      before?.enabled === true && (status === "failed" || status === "timeout") && after.consecutiveFailures >= FAILURES_BEFORE_PAUSE;
    return tripped ? "paused-after-failures" : "paused";
  }
  return scheduled ? "continues" : "paused";
}

/**
 * Asks for a run and reads how it went.
 *
 * The request refuses both when the run could not start and when it ran and ended other than well,
 * and the two need different words: the first is a reason nothing happened, the second is how a run
 * went. They are told apart by the record: a run writes when it ends, whatever way it ended, and a
 * request that could not start writes nothing. Until 2026-12-13 both came back as one bare error.
 *
 * A run is claimed to have run only where the record says so. A run whose outcome was not written
 * leaves the record saying it is still going; its status, or the one of the run before it, is never
 * read as how this run ended.
 */
export async function triggerByHand(
  id: string,
  rhythms: HandTriggerRhythms,
  options: { readonly describeRefusal?: (error: unknown) => string } = {},
): Promise<HandTriggerOutcome> {
  // Nothing has been asked for yet: a record that cannot be read is the caller's error to have.
  const before = (await rhythms.list()).find((rhythm) => rhythm.id === id);
  let refusal: unknown;
  try {
    await rhythms.triggerNow(id);
  } catch (error) {
    refusal = error;
  }
  let after: HandTriggerRecord | undefined;
  try {
    after = (await rhythms.list()).find((rhythm) => rhythm.id === id);
  } catch {
    // The run was asked for, so how it went is not known either way; that is said below, not thrown away.
  }
  const title = (after ?? before)?.title ?? id;
  const said = refusal === undefined ? null : withoutName(describe(refusal, options), title);
  if (after === undefined) {
    // A rhythm that was there before the request is not there to be read after it: whether the
    // request was refused first, or ran, is not in what is left.
    return before === undefined ? { kind: "refused", title, reason: said ?? "没有读到这次运行的记录。" } : { kind: "unrecorded", title, said, conversationId: null };
  }
  const ran = after.lastRunAt !== null && after.lastRunAt !== before?.lastRunAt;
  if (!ran) return { kind: "refused", title, reason: said ?? "没有读到这次运行的记录。" };
  const conversationId = after.lastThreadId ?? null;
  // The request has settled and the record still says the run is going: its outcome was not written.
  // (The schedule's own run, claimed while this request was on its way, reads the same, and is told the same way.)
  if (after.runningSince != null) return { kind: "unrecorded", title, said, conversationId };
  // Whether schedules run at all is read after the run, as the rest is; a host that cannot say is one that does.
  const scheduled = (await Promise.resolve(rhythms.scheduled?.()).catch(() => true)) ?? true;
  return {
    kind: "ended",
    title,
    status: after.lastStatus ?? "needs_verification",
    error: after.lastError ?? (after.lastStatus ? null : "没有读到这次运行的结局。"),
    schedule: scheduleOf(before, after, after.lastStatus ?? "needs_verification", scheduled),
    conversationId,
  };
}

function describe(error: unknown, options: { readonly describeRefusal?: (error: unknown) => string }): string {
  return options.describeRefusal?.(error) ?? (error instanceof Error ? error.message : String(error));
}

/** The host's refusals name the rhythm, and the outcome names it already: the reason says "它" instead of saying it twice. */
function withoutName(reason: string, title: string): string {
  const name = `定时任务「${title}」`;
  return title !== "" && reason.startsWith(name) ? `它${reason.slice(name.length)}` : reason;
}
