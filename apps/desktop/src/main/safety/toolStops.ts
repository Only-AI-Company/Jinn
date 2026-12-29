/**
 * Tool calls the host itself stopped before they ran: a redline, a card nobody answered in time,
 * the person's refusal, or a step handed back because nobody was watching the run to decide it.
 *
 * Pi reports a stopped call the same way as a tool that failed (`isError: true`), so the evaluator
 * notes the call id here and the turn's counters take it back: a refusal is a decision that worked,
 * never a tool that broke. Entries are held only until a turn's counter reads them.
 */

export type ToolStopKind = "blocked" | "rejected" | "deferred";

/** Far more calls than one turn makes; only a counter that never runs leaves entries behind. */
const MAX_REMEMBERED = 1000;

const stopped = new Map<string, ToolStopKind>();

export function noteToolCallStopped(toolCallId: string, kind: ToolStopKind): void {
  if (stopped.size >= MAX_REMEMBERED) {
    const oldest = stopped.keys().next().value;
    if (oldest !== undefined) stopped.delete(oldest);
  }
  stopped.set(toolCallId, kind);
}

export function takeToolCallStop(toolCallId: string): ToolStopKind | undefined {
  const kind = stopped.get(toolCallId);
  stopped.delete(toolCallId);
  return kind;
}
