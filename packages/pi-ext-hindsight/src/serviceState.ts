/**
 * What this process knows about the Hindsight service, kept once for every session in it.
 *
 * The engine loads a package afresh for each session, so anything a module holds belongs to one
 * session. The service is one: whether it answers is the same for every conversation, and the write
 * the settings panel reports is the last one anywhere. So this lives on the process, under a key of
 * this package's own.
 */
import { logWarning } from "./log";

/**
 * `queued`: the turn is kept in the pending sync cursor and not sent yet. `submitted`: the service
 * accepted the batch and extracts in its own time — not confirmed complete. `completed`: every
 * operation of the batch reported terminal success. `skipped`: nothing was sent. `failed`: the
 * write or a retry failed and is retained.
 */
export type WriteOutcome = "queued" | "submitted" | "completed" | "unknown" | "skipped" | "failed";

export interface LastWrite {
  /** When the write was settled, as `Date.now()` gives it. */
  readonly at: number;
  readonly outcome: WriteOutcome;
  /** Why it was skipped or failed; absent when the write was handed over. */
  readonly reason?: string;
}

interface ServiceState {
  lastWrite: LastWrite | null;
  consecutiveFailures: number;
  /** Until when nothing is asked of the service, as `Date.now()` gives it; `0` when it is asked. */
  skipUntil: number;
  lastError: string | null;
}

/** Failures in a row before the service is left alone for a while, and how long that while is. */
export const OFFLINE_BACKOFF_AFTER_FAILURES = 2;
export const OFFLINE_BACKOFF_MS = 30_000;

const STATE_KEY = Symbol.for("jinn.pi-ext-hindsight.serviceState");

function serviceState(): ServiceState {
  const holder = globalThis as unknown as Record<PropertyKey, ServiceState | undefined>;
  const existing = holder[STATE_KEY];
  if (existing) return existing;
  const created: ServiceState = { lastWrite: null, consecutiveFailures: 0, skipUntil: 0, lastError: null };
  holder[STATE_KEY] = created;
  return created;
}

/** Forgets everything recorded so far. A test starts each case from nothing. */
export function resetServiceState(): void {
  const state = serviceState();
  state.lastWrite = null;
  state.consecutiveFailures = 0;
  state.skipUntil = 0;
  state.lastError = null;
}

/** How much longer nothing should be asked of the service; `0` when it should be asked. */
export function probeBackoffRemainingMs(now: number = Date.now()): number {
  return Math.max(0, serviceState().skipUntil - now);
}

export function lastProbeError(): string | null {
  return serviceState().lastError;
}

export function noteProbeSuccess(): void {
  const state = serviceState();
  state.consecutiveFailures = 0;
  state.skipUntil = 0;
  state.lastError = null;
}

/**
 * Counts a failure to reach the service. After `OFFLINE_BACKOFF_AFTER_FAILURES` in a row nothing is
 * asked of it for `OFFLINE_BACKOFF_MS`, and each later failure starts that again, so a service that
 * is down costs a conversation its wait at most once in that while.
 */
export function noteProbeFailure(reason: string, options: { readonly log?: boolean } = {}): void {
  const state = serviceState();
  state.consecutiveFailures += 1;
  state.lastError = reason;
  if (state.consecutiveFailures < OFFLINE_BACKOFF_AFTER_FAILURES) return;
  state.skipUntil = Date.now() + OFFLINE_BACKOFF_MS;
  if (options.log !== false) {
    logWarning(
      `the service was not reached ${state.consecutiveFailures} times in a row (${reason}); ` +
        `nothing is asked of it for ${OFFLINE_BACKOFF_MS / 1000} seconds.`,
    );
  }
}

export function recordWrite(record: LastWrite): void {
  serviceState().lastWrite = record;
}

export function readLastWrite(): LastWrite | null {
  return serviceState().lastWrite;
}

function clockTime(at: number): string {
  const stamp = new Date(at);
  return [stamp.getHours(), stamp.getMinutes(), stamp.getSeconds()].map((part) => String(part).padStart(2, "0")).join(":");
}

/** The last automatic write in a few words, for the settings panel. */
export function describeLastWrite(record: LastWrite | null): string {
  if (!record) return "本次启动尚无自动写入活动";
  const at = clockTime(record.at);
  if (record.outcome === "completed") {
    return `最近一次自动写入：服务已确认完成${record.reason ? `（${record.reason}）` : ""}（${at}）`;
  }
  if (record.outcome === "submitted") return `最近一次自动写入：已提交，由服务在后台处理（${at}）`;
  if (record.outcome === "queued") return `最近一轮已记入待同步：${record.reason ?? "尚未发送"}（${at}）`;
  if (record.outcome === "unknown") return `最近一次自动写入：状态未知——${record.reason ?? "原因未知"}（${at}）`;
  if (record.outcome === "failed") return `最近一次自动写入：失败——${record.reason ?? "原因未知"}（${at}）`;
  return `最近一轮没有自动写入：${record.reason ?? "原因未知"}（${at}）`;
}
