import type { RunTelemetryInput } from "../storage/telemetryInput";

/**
 * Writes a run's telemetry row, with what happened around the model calls added to it: the browser's
 * own account of the run (tools, waits, handoffs, crashes) and how the person answered the approvals
 * the run opened. Both are looked up by the run's thread and its own window, so a row never carries
 * another run's numbers, and a run that touched neither writes the same row it always did.
 */
export interface RunTelemetryContextDeps {
  readonly approvalsSince: (threadId: string, since: string) => Promise<Record<string, number>>;
  /** The browser's account of the run in a thread since a moment, as JSON ('' when it did nothing). */
  readonly browserAccount?: (threadId: string, since: string) => string;
}

/**
 * Computes the merged `browserJson` (browser run metrics + approval summary) for one settled turn.
 * Shared by both direct telemetry recording and pluggable `RunLifecycleObserver` settlement.
 */
export async function enrichRunTelemetry(
  deps: RunTelemetryContextDeps,
  threadId: string,
  record: RunTelemetryInput,
): Promise<RunTelemetryInput> {
  // The window opens a few seconds before the turn did: an approval may be opened by the first tool call.
  const since = new Date(Date.now() - Math.max(0, record.durationMs) - 5_000).toISOString();
  const approvals = await deps.approvalsSince(threadId, since).catch(() => ({}));
  const browserJson = deps.browserAccount?.(threadId, since) ?? "";
  let merged = browserJson;
  if (Object.keys(approvals).length > 0) {
    const base = browserJson ? (JSON.parse(browserJson) as Record<string, unknown>) : {};
    merged = JSON.stringify({ ...base, approvals });
  }
  return merged ? { ...record, browserJson: merged } : record;
}

export async function recordRunTelemetryWithContext(
  deps: RunTelemetryContextDeps & { readonly record: (record: RunTelemetryInput) => Promise<unknown> },
  threadId: string,
  record: RunTelemetryInput,
): Promise<unknown> {
  return deps.record(await enrichRunTelemetry(deps, threadId, record));
}
