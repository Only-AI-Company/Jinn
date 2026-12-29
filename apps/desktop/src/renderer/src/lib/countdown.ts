/** Default timeout shared by approval cards and browser handoff gates (10 minutes). */
export const DEFAULT_WAIT_TIMEOUT_MS = 10 * 60 * 1000;
/** Threshold below which the countdown highlights in warning color (2 minutes). */
export const URGENT_REMAINING_MS = 2 * 60 * 1000;

export interface CountdownState {
  readonly remainingMs: number;
  readonly label: string;
  readonly urgent: boolean;
  readonly expired: boolean;
}

export function parseStartTimeMs(startedAt: string | number | null | undefined): number | null {
  if (typeof startedAt === "number" && Number.isFinite(startedAt)) return startedAt;
  if (typeof startedAt === "string" && startedAt.trim().length > 0) {
    const parsed = Date.parse(startedAt);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/** Computes a compact `剩余 M:SS` countdown from a start timestamp and fixed timeout window. */
export function remainingCountdown(
  startedAtMs: number,
  nowMs: number,
  timeoutMs: number = DEFAULT_WAIT_TIMEOUT_MS,
): CountdownState {
  const remainingMs = Math.max(0, startedAtMs + timeoutMs - nowMs);
  if (remainingMs <= 0) {
    return { remainingMs: 0, label: "已超时", urgent: true, expired: true };
  }
  const totalSecs = Math.ceil(remainingMs / 1000);
  const mins = Math.floor(totalSecs / 60);
  const secs = totalSecs % 60;
  return {
    remainingMs,
    label: `剩余 ${mins}:${String(secs).padStart(2, "0")}`,
    urgent: remainingMs <= URGENT_REMAINING_MS,
    expired: false,
  };
}
