/**
 * In-app notifications: what waits for the person or finished while they were elsewhere.
 *
 * A notification is a small address, not a copy of the thing: `source` and `target.ref` are
 * canonical `kind:target` references, and the UI resolves their labels through the same resource
 * layer as every other page. Nothing here stores a mail body, an error log or a second inbox.
 */

import type { ResourcePage } from "./resourceIpc";

/** Every kind of row there is; the union is read off it, so a new kind is added in one place. */
export const NOTIFICATION_KINDS = [
  "source_batch",
  "approval",
  // A step a run nobody was watching handed back: it waits for the person's decision.
  "needs_user",
  "action_unknown",
  "rhythm_failed",
  "source_failed",
  "partner_failed",
  "extension_failed",
  "task_due",
  // A scheduled run nobody watched ran through to its end: what it says about itself, and where.
  "result_ready",
  // A dynamic task stage opened (V2.1 §3.3): the person was told, or the main Agent was woken —
  // the row is also the persistent wake mark keyed by the stage's unlockKey (F5).
  "stage_unlocked",
] as const;

export type NotificationKind = (typeof NOTIFICATION_KINDS)[number];

export interface NotificationRecord {
  /** `ntf-000042`; stable for the life of the record. */
  readonly id: string;
  /** Records with the same key merge while unread. */
  readonly groupKey: string;
  readonly kind: NotificationKind;
  /** Canonical `kind:target`; the source's label is read fresh, never stored. */
  readonly source: string;
  readonly title: string;
  /** One line of context, such as the error or the earliest time; omitted when there is none. */
  readonly detail?: string;
  /** How many events this record stands for; 1 for a single event. */
  readonly count: number;
  /** The page the person goes to, and the reference the page focuses. */
  readonly target: { readonly page: ResourcePage; readonly ref?: string };
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly status: "unread" | "dismissed";
  /** When the row was dismissed; retention uses this, while `updatedAt` stays the event time. */
  readonly dismissedAt?: string;
  /** The underlying event settled while the row was dismissed; an undo must not revive it. */
  readonly settled?: true;
}

export interface NotificationPage {
  readonly items: readonly NotificationRecord[];
  /** Unread records in total, not only this page. */
  readonly total: number;
  readonly unreadCount: number;
}

/** What a producer hands the service; the service owns the id, timestamps and status. */
export interface NotificationInput {
  readonly groupKey: string;
  readonly kind: NotificationKind;
  readonly source: string;
  readonly title: string;
  readonly detail?: string;
  readonly count?: number;
  readonly target: { readonly page: ResourcePage; readonly ref?: string };
}

export interface NotificationApi {
  page(limit?: number, offset?: number): Promise<NotificationPage>;
  dismiss(id: string): Promise<void>;
  /** Dismisses every unread row and returns the ids, so the person can undo the whole sweep. */
  dismissAll(): Promise<readonly string[]>;
  /** Puts rows back after a dismissal, keeping their original order and timestamps. */
  restore(ids: readonly string[]): Promise<void>;
  /** The conversations with unread rows of these kinds. */
  threadsUnread(kinds: readonly NotificationKind[]): Promise<readonly string[]>;
  /** The person opened the conversation: its rows of these kinds only asked to be looked at, and were. */
  markSeen(threadId: string, kinds: readonly NotificationKind[]): Promise<void>;
  /** Fires after any write, including a producer's new record. */
  onChanged(listener: () => void): () => void;
}

/** Mixed into the desktop API; the renderer reaches it as `api.notifications`. */
export interface NotificationDesktopApi {
  readonly notifications: NotificationApi;
}
