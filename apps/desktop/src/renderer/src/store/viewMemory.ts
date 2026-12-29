import type { InboxItemStatus } from "@shared/domain";
import type { NoteDraft } from "@/pages/memory/types";

/**
 * Bounded, in-memory view state preserved across page unmounts (chat ↔ settings/inbox/memory).
 *
 * Never persisted to disk and never replays writes: only visual anchors, filters, scroll offsets,
 * and unsaved form drafts so returning to a page resumes where the person left off.
 */

export interface ChatViewSnapshot {
  readonly scrollTop: number;
  readonly pinned: boolean;
  readonly selectionStart: number | null;
  readonly selectionEnd: number | null;
  /** Only restore textarea focus if the composer actually held focus when leaving. */
  readonly composerFocused: boolean;
}

export interface InboxViewSnapshot {
  readonly statusFilter: "all" | InboxItemStatus;
  readonly title: string;
  readonly body: string;
  /** Scroll ratio in [0, 1] so a resized window still lands near the same section. */
  readonly scrollRatio: number;
}

export interface MemoryViewSnapshot {
  readonly tab: "memory" | "notes" | "learning";
  readonly searchQuery: string;
  /** Non-null only when the person left with unsaved edits in MEMORY.md. */
  readonly unsavedContent: string | null;
  readonly activeNote: NoteDraft | null;
  readonly scrollRatio: number;
}

const MAX_CHAT_SNAPSHOTS = 32;
const chatViews = new Map<string, ChatViewSnapshot>();
let inboxView: InboxViewSnapshot | null = null;
let memoryView: MemoryViewSnapshot | null = null;

export function saveChatView(threadId: string, snapshot: ChatViewSnapshot): void {
  if (!threadId) return;
  // Refresh insertion order so LRU eviction always drops the oldest untouched thread.
  chatViews.delete(threadId);
  chatViews.set(threadId, snapshot);
  while (chatViews.size > MAX_CHAT_SNAPSHOTS) {
    const oldest = chatViews.keys().next().value;
    if (oldest === undefined) break;
    chatViews.delete(oldest);
  }
}

export function getChatView(threadId: string): ChatViewSnapshot | null {
  return chatViews.get(threadId) ?? null;
}

export function dropChatView(threadId: string): void {
  chatViews.delete(threadId);
}

export function saveInboxView(snapshot: InboxViewSnapshot): void {
  inboxView = snapshot;
}

export function getInboxView(): InboxViewSnapshot | null {
  return inboxView;
}

export function saveMemoryView(snapshot: MemoryViewSnapshot): void {
  memoryView = snapshot;
}

export function getMemoryView(): MemoryViewSnapshot | null {
  return memoryView;
}

/**
 * Rollout rework: takes the memory snapshot and strips everything unsaved (the MEMORY.md draft, an
 * open note, the scroll target) so a stale draft can be restored at most ONCE. `getMemoryView`
 * alone never expires, so a consumer that re-reads it on every render would keep resurrecting a
 * draft the person has since edited or saved over — the content-loss bug from the review.
 * Tab and search survive: they are view preferences, not unsaved work.
 */
export function consumeMemoryView(): MemoryViewSnapshot | null {
  const snapshot = memoryView;
  if (snapshot) {
    memoryView = { ...snapshot, unsavedContent: null, activeNote: null, scrollRatio: 0 };
  }
  return snapshot;
}

/**
 * The inbox twin of `consumeMemoryView`: the half-typed capture and scroll target expire on first
 * read; the filter is a view preference and stays.
 */
export function consumeInboxView(): InboxViewSnapshot | null {
  const snapshot = inboxView;
  if (snapshot) {
    inboxView = { ...snapshot, title: "", body: "", scrollRatio: 0 };
  }
  return snapshot;
}

/** Test-only reset for isolated unit runs. */
export function resetViewMemory(): void {
  chatViews.clear();
  inboxView = null;
  memoryView = null;
}
