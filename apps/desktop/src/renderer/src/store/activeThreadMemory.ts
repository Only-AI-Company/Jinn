import type { ThreadRecord } from "@shared/domain";

/**
 * Which conversation the person was last looking at, so reopening the app resumes there instead of
 * jumping to whichever thread happens to sort first (a pinned goal thread, for instance).
 * View preference only — never a write, persisted in renderer localStorage.
 */
const LAST_ACTIVE_THREAD_KEY = "jinn.lastActiveThreadId";

export function readLastActiveThread(): string | null {
  try {
    return window.localStorage.getItem(LAST_ACTIVE_THREAD_KEY);
  } catch {
    return null;
  }
}

export function rememberActiveThread(threadId: string | null): void {
  if (!threadId) return;
  try {
    window.localStorage.setItem(LAST_ACTIVE_THREAD_KEY, threadId);
  } catch {
    // Storage unavailable: the next launch falls back to the most recently updated thread.
  }
}

/** The conversation to open on launch: the last one used, else the most recently updated one. */
export function pickLaunchThread(threads: readonly ThreadRecord[], current: string | null): string | null {
  if (current) return current;
  const usable = threads.filter((t) => t.state !== "archived");
  const remembered = readLastActiveThread();
  const rememberedThread = remembered ? usable.find((t) => t.id === remembered) : undefined;
  if (rememberedThread) return rememberedThread.id;
  const mostRecent = [...usable].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))[0];
  return mostRecent?.id ?? threads[0]?.id ?? null;
}
