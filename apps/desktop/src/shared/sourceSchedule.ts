import type { RhythmIntervalMinutes } from "./domain";

/** The intervals a source card offers; the closed set the action contract accepts. */
export const RHYTHM_INTERVALS: readonly RhythmIntervalMinutes[] = [5, 15, 30, 60, 180];

export function isRhythmInterval(value: unknown): value is RhythmIntervalMinutes {
  return typeof value === "number" && (RHYTHM_INTERVALS as readonly number[]).includes(value);
}

/** The cron an interval means; the interval itself is stored, cron is never parsed back. */
export function intervalToCron(interval: RhythmIntervalMinutes): string {
  switch (interval) {
    case 5:
      return "*/5 * * * *";
    case 15:
      return "*/15 * * * *";
    case 30:
      return "*/30 * * * *";
    case 60:
      return "0 * * * *";
    case 180:
      return "0 */3 * * *";
  }
}

/** One source, one action rhythm: the key both the row and its schedule lookup use. */
export function inboxSyncDedupeKey(sourceId: string): string {
  return `inbox_sync:${sourceId}`;
}

/** The source a plan's dedupe key names; null when the key is not an inbox-sync key. */
export function sourceIdFromInboxSyncKey(dedupeKey: string): string | null {
  const prefix = "inbox_sync:";
  if (!dedupeKey.startsWith(prefix)) return null;
  const sourceId = dedupeKey.slice(prefix.length).trim();
  return sourceId === "" ? null : sourceId;
}

/** The host-owned cursor key a source's sync status lives under. */
export function syncStatusCursorKey(sourceId: string): string {
  return `sync_status:${sourceId}`;
}
