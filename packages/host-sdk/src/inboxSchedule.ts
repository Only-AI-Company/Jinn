/**
 * What the host records about one inbox source's syncs and its automatic plan. Kept apart from the
 * bridge surface so the status and schedule shapes can be read on their own.
 */

/** One thing a source asks for to connect an account; the page draws the field from this. */
export interface InboxConnectField {
  readonly key: string;
  readonly label: string;
  /** Shown as a password and kept out of what the page logs. */
  readonly secret?: boolean;
  readonly required?: boolean;
  readonly placeholder?: string;
}

export interface InboxSourceStatus {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  /** The package the source belongs to, as its own settings are kept. */
  readonly extensionId: string;
  /** What the source's items are stored under; what a page matches an item's source by. */
  readonly sourceExtensionId: string;
  readonly connected: boolean;
  readonly accountSummary: string | null;
  readonly lastSyncAt: string | null;
  readonly errorMessage: string | null;
  /** What connecting asks for; empty when connecting needs no input. */
  readonly connectFields: readonly InboxConnectField[];
  /** The owning package is loaded now; false keeps a remembered channel visible but unsyncable. */
  readonly available: boolean;
  /** Canonical `extension:<listing id>` for links and notifications; absent on old hosts. */
  readonly extensionRef?: string;
  /** The host's record of the last sync attempt, whatever started it. */
  readonly syncStatus?: InboxSourceSyncStatus;
  /** The automatic sync plan, when the person made one; absent otherwise. */
  readonly schedule?: InboxSourceScheduleView;
}

/** What the host knows about one source's last sync; counters and errors only, never content. */
export interface InboxSourceSyncStatus {
  readonly lastAttemptAt: string | null;
  readonly lastSuccessAt: string | null;
  readonly lastResult: "ok" | "partial" | "failed" | "skipped" | null;
  readonly ingested: number;
  readonly deduplicated: number;
  readonly error: string | null;
  readonly consecutiveFailures: number;
}

/** The one automatic sync plan a source may have, as its card shows it. */
export interface InboxSourceScheduleView {
  readonly rhythmId: string;
  readonly intervalMinutes: 5 | 15 | 30 | 60 | 180;
  readonly nextRunAt: string | null;
  readonly enabled: boolean;
  /** Last action-run outcome, for the card's status line. */
  readonly lastStatus: string | null;
  readonly lastError: string | null;
  /** Auto-run failures only; the pause decision uses this, not the manual-sync counter. */
  readonly consecutiveFailures: number;
}

/**
 * How one inbox source stands, for anyone about to read what is recorded under it: whether its
 * items are still arriving. An empty or short list from a source that stopped syncing is not
 * "nothing new" — until 2026-12-26 nothing said so, and runs reported an empty inbox as fact.
 */
export type InboxSourceStanding =
  /** Synced within the last day by a plan that is on. */
  | "ok"
  /** A plan is on, but no sync ever succeeded. */
  | "never"
  /** A plan is on, but a day or more has passed without a sync that succeeded. */
  | "stale"
  /** A plan is on, and its recent runs failed. */
  | "failing"
  /** No plan, or the plan is off: only a sync by hand brings anything in. */
  | "off"
  /** No account is connected to it. */
  | "disconnected"
  /** The package it belongs to is not loaded. */
  | "unavailable";

export interface InboxSourceFreshness {
  readonly sourceId: string;
  readonly sourceExtensionId: string;
  readonly name: string;
  readonly standing: InboxSourceStanding;
  /** When a sync last brought its data up to date; null when that never happened. */
  readonly lastSyncedAt: string | null;
  /** Why it stands as it does, in one sentence; absent when it stands well. */
  readonly note?: string;
  /**
   * It is meant to be bringing items in — a plan is on, or it used to work — and is not. A source
   * nobody set up, or a plan the person did not make, is not stalled and is not to be nagged about.
   */
  readonly stalled: boolean;
}

/** How long without a successful sync a source with a plan on counts as stale. */
export const INBOX_STALE_AFTER_MS = 24 * 60 * 60 * 1000;

/** Reads a source's standing from what the host already records; it never syncs and never guesses. */
export function inboxSourceFreshness(source: InboxSourceStatus, now: number): InboxSourceFreshness {
  const { id: sourceId, name, sourceExtensionId } = source;
  const synced = source.syncStatus?.lastSuccessAt ?? source.lastSyncAt;
  const lastSyncedAt = synced ?? null;
  const workedBefore = lastSyncedAt !== null;
  const of = (standing: InboxSourceStanding, note?: string, stalled = workedBefore): InboxSourceFreshness => ({
    sourceId,
    sourceExtensionId,
    name,
    standing,
    lastSyncedAt,
    ...(note ? { note } : {}),
    stalled,
  });
  if (!source.available) return of("unavailable", "来源所属的插件没有加载。");
  if (!source.connected) return of("disconnected", "账号没有连接。");
  const schedule = source.schedule;
  // No plan at all is a choice, not a stall.
  if (!schedule) return of("off", "没有自动同步，只在手动同步时更新。", false);
  // A plan switched off by hand is the person's own doing; one that went off after failures is not.
  if (!schedule.enabled) return of("off", `自动同步已暂停${schedule.lastError ? `：${schedule.lastError}` : "。"}`, Boolean(schedule.lastError));
  if (schedule.consecutiveFailures > 0 || schedule.lastStatus === "failed") {
    return of("failing", schedule.lastError ?? `最近 ${schedule.consecutiveFailures} 次自动同步没有成功。`, true);
  }
  const syncedAt = synced ? Date.parse(synced) : Number.NaN;
  if (Number.isNaN(syncedAt)) return of("never", "还没有同步成功过。", true);
  const silentMs = now - syncedAt;
  if (silentMs < INBOX_STALE_AFTER_MS) return of("ok", undefined, false);
  const days = Math.floor(silentMs / INBOX_STALE_AFTER_MS);
  return of("stale", `已经${days > 1 ? ` ${days} 天` : "一天"}没有同步成功。`, true);
}
