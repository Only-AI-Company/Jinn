import type { BrowserLiveState, TerminalEvent, TerminalOwnerKind } from "@shared/ipc";
import {
  reconcileWorkbenchTerminalEvent,
  type BrowserWorkbenchTabLike,
} from "./browserTabsSync";

export interface ThreadWorkbenchSnapshot<T extends BrowserWorkbenchTabLike = BrowserWorkbenchTabLike> {
  readonly open: boolean;
  readonly tabs: readonly T[];
  readonly activeTabId: string | null;
}

export const EMPTY_WORKBENCH: ThreadWorkbenchSnapshot<never> = {
  open: false,
  tabs: [],
  activeTabId: null,
};

export interface ThreadWorkbenchHostState<T extends BrowserWorkbenchTabLike> {
  readonly activeThreadId: string | null;
  readonly workbenchOpen: boolean;
  readonly workbenchTabs: readonly T[];
  readonly activeWorkbenchTabId: string | null;
  readonly workbenchByThread: Readonly<Record<string, ThreadWorkbenchSnapshot<T>>>;
}

export interface ThreadWorkbenchPatch<T extends BrowserWorkbenchTabLike> {
  readonly workbenchByThread: Readonly<Record<string, ThreadWorkbenchSnapshot<T>>>;
  readonly workbenchOpen: boolean;
  readonly workbenchTabs: readonly T[];
  readonly activeWorkbenchTabId: string | null;
}

/** Saves the departing thread's workbench view and restores the incoming thread's snapshot (closed by default). */
export function switchThreadWorkbench<T extends BrowserWorkbenchTabLike>(
  state: ThreadWorkbenchHostState<T>,
  nextThreadId: string | null,
): ThreadWorkbenchPatch<T> {
  if (state.activeThreadId === nextThreadId) {
    return {
      workbenchByThread: state.workbenchByThread,
      workbenchOpen: state.workbenchOpen,
      workbenchTabs: state.workbenchTabs,
      activeWorkbenchTabId: state.activeWorkbenchTabId,
    };
  }
  const nextMap: Record<string, ThreadWorkbenchSnapshot<T>> = { ...state.workbenchByThread };
  if (state.activeThreadId) {
    nextMap[state.activeThreadId] = {
      open: state.workbenchOpen,
      tabs: state.workbenchTabs,
      activeTabId: state.activeWorkbenchTabId,
    };
  }
  const restored: ThreadWorkbenchSnapshot<T> = nextThreadId
    ? (nextMap[nextThreadId] ?? EMPTY_WORKBENCH)
    : EMPTY_WORKBENCH;
  return {
    workbenchByThread: nextMap,
    workbenchOpen: restored.open,
    workbenchTabs: restored.tabs,
    activeWorkbenchTabId: restored.activeTabId,
  };
}

/** Drops a deleted thread's workbench snapshot, returns its browser tab IDs for disposal, and restores nextActive. */
export function dropThreadWorkbench<T extends BrowserWorkbenchTabLike>(
  state: ThreadWorkbenchHostState<T>,
  deletedThreadId: string,
  nextActiveThreadId: string | null,
): { readonly patch: ThreadWorkbenchPatch<T>; readonly browserTabIdsToClose: readonly string[] } {
  const isDeletingActive = state.activeThreadId === deletedThreadId;
  const ownedTabs = isDeletingActive
    ? state.workbenchTabs
    : (state.workbenchByThread[deletedThreadId]?.tabs ?? []);
  const browserTabIdsToClose = ownedTabs.filter((t) => t.kind === "browser").map((t) => t.id);

  const nextMap: Record<string, ThreadWorkbenchSnapshot<T>> = { ...state.workbenchByThread };
  delete nextMap[deletedThreadId];

  if (!isDeletingActive) {
    return {
      patch: {
        workbenchByThread: nextMap,
        workbenchOpen: state.workbenchOpen,
        workbenchTabs: state.workbenchTabs,
        activeWorkbenchTabId: state.activeWorkbenchTabId,
      },
      browserTabIdsToClose,
    };
  }

  const restored: ThreadWorkbenchSnapshot<T> = nextActiveThreadId
    ? (nextMap[nextActiveThreadId] ?? EMPTY_WORKBENCH)
    : EMPTY_WORKBENCH;
  return {
    patch: {
      workbenchByThread: nextMap,
      workbenchOpen: restored.open,
      workbenchTabs: restored.tabs,
      activeWorkbenchTabId: restored.activeTabId,
    },
    browserTabIdsToClose,
  };
}

/** Returns all tab IDs owned by non-active threads so global browser sync never bleeds them into the active thread. */
export function collectClaimedTabIds<T extends BrowserWorkbenchTabLike>(
  workbenchByThread: Readonly<Record<string, ThreadWorkbenchSnapshot<T>>>,
  activeThreadId: string | null,
): ReadonlySet<string> {
  const claimed = new Set<string>();
  for (const [threadId, snap] of Object.entries(workbenchByThread)) {
    if (threadId === activeThreadId) continue;
    for (const tab of snap.tabs) claimed.add(tab.id);
  }
  return claimed;
}

/** Keeps background thread browser snapshots pruned of closed `chrome-*` tabs and up-to-date on titles. */
export function syncBackgroundBrowserTabs<T extends BrowserWorkbenchTabLike>(
  workbenchByThread: Readonly<Record<string, ThreadWorkbenchSnapshot<T>>>,
  activeThreadId: string | null,
  browserState: BrowserLiveState,
  closingTabIds: ReadonlySet<string>,
  previousActiveTabId: string | null,
  makeBrowserTab: (tab: { id: string; profileId: string; title: string }) => T,
): Readonly<Record<string, ThreadWorkbenchSnapshot<T>>> {
  const liveTabs = browserState.tabs ?? {};
  let changed = false;
  const nextMap: Record<string, ThreadWorkbenchSnapshot<T>> = { ...workbenchByThread };
  for (const [threadId, snap] of Object.entries(workbenchByThread)) {
    if (threadId === activeThreadId || snap.tabs.length === 0) continue;
    let snapChanged = false;
    const nextTabs: T[] = [];
    for (const tab of snap.tabs) {
      if (closingTabIds.has(tab.id)) {
        snapChanged = true;
        continue;
      }
      if (tab.kind === "browser" && tab.id.startsWith("chrome-") && !liveTabs[tab.id]) {
        snapChanged = true;
        continue;
      }
      if (tab.kind === "browser") {
        const live = liveTabs[tab.id];
        const nextTitle = live?.title?.trim() ? live.title.slice(0, 24) : tab.title;
        if (live && (live.profileId !== tab.profileId || nextTitle !== tab.title)) {
          snapChanged = true;
          nextTabs.push({ ...tab, profileId: live.profileId, title: nextTitle });
          continue;
        }
      }
      nextTabs.push(tab);
    }
    if (snapChanged) {
      changed = true;
      const activeStillExists = snap.activeTabId ? nextTabs.some((t) => t.id === snap.activeTabId) : false;
      nextMap[threadId] = {
        ...snap,
        tabs: nextTabs,
        activeTabId: activeStillExists ? snap.activeTabId : (nextTabs[0]?.id ?? null),
      };
    }
  }
  // An agent may open its first tab after the user has already switched away.
  for (const live of Object.values(liveTabs)) {
    const owner = live.threadId;
    if (!owner || owner === activeThreadId || closingTabIds.has(live.tabId)) continue;
    const snap = nextMap[owner] ?? EMPTY_WORKBENCH;
    const followFocus = live.tabId === browserState.activeTabId && live.tabId !== previousActiveTabId
      && snap.tabs.find(tab => tab.id === snap.activeTabId)?.kind === "browser";
    if (snap.tabs.some(tab => tab.id === live.tabId)) {
      // Chrome reports new targets before Playwright identifies the focused page.
      if (followFocus && snap.activeTabId !== live.tabId) {
        nextMap[owner] = { ...snap, activeTabId: live.tabId };
        changed = true;
      }
      continue;
    }
    const tab = makeBrowserTab({
      id: live.tabId, profileId: live.profileId, title: live.title.trim().slice(0, 24) || "浏览器",
    });
    nextMap[owner] = {
      open: true,
      tabs: [...snap.tabs, tab],
      activeTabId: followFocus ? live.tabId : snap.activeTabId ?? live.tabId,
    };
    changed = true;
  }
  return changed ? nextMap : workbenchByThread;
}

/** Routes a terminal lifecycle event belonging to a background thread into that thread's stored snapshot. */
export function applyTerminalEventToBackground<T extends BrowserWorkbenchTabLike>(
  workbenchByThread: Readonly<Record<string, ThreadWorkbenchSnapshot<T>>>,
  activeThreadId: string | null,
  event: TerminalEvent,
  makeTerminalTab: (tab: {
    readonly id: string;
    readonly title: string;
    readonly terminalSessionId: string;
    readonly terminalOwner: TerminalOwnerKind;
    readonly terminalSandboxed: boolean;
    readonly terminalStatus: "running" | "exited";
    readonly cwd: string;
  }) => T,
): Readonly<Record<string, ThreadWorkbenchSnapshot<T>>> | null {
  if (event.type === "created") {
    const tid = event.session.threadId;
    if (!tid || tid === activeThreadId) return null;
    const current = workbenchByThread[tid] ?? EMPTY_WORKBENCH;
    const next = reconcileWorkbenchTerminalEvent({
      currentTabs: current.tabs,
      currentActiveTabId: current.activeTabId,
      event,
      makeTerminalTab,
    });
    if (!next) return null;
    return {
      ...workbenchByThread,
      [tid]: { open: current.open, tabs: next.workbenchTabs, activeTabId: next.activeWorkbenchTabId },
    };
  }
  for (const [tid, snap] of Object.entries(workbenchByThread)) {
    if (tid === activeThreadId) continue;
    const next = reconcileWorkbenchTerminalEvent({
      currentTabs: snap.tabs,
      currentActiveTabId: snap.activeTabId,
      event,
      makeTerminalTab,
    });
    if (next) {
      return {
        ...workbenchByThread,
        [tid]: { open: snap.open, tabs: next.workbenchTabs, activeTabId: next.activeWorkbenchTabId },
      };
    }
  }
  return null;
}

/** Applies a terminal event to either the active thread or its owning background thread snapshot. */
export function reduceTerminalWorkbenchEvent<T extends BrowserWorkbenchTabLike>(
  state: ThreadWorkbenchHostState<T> & { readonly page: string },
  event: TerminalEvent,
  makeTerminalTab: (tab: {
    readonly id: string;
    readonly title: string;
    readonly terminalSessionId: string;
    readonly terminalOwner: TerminalOwnerKind;
    readonly terminalSandboxed: boolean;
    readonly terminalStatus: "running" | "exited";
    readonly cwd: string;
  }) => T,
): Partial<ThreadWorkbenchPatch<T>> | null {
  if (event.type === "created" && event.session.threadId && event.session.threadId !== state.activeThreadId) {
    const bg = applyTerminalEventToBackground(state.workbenchByThread, state.activeThreadId, event, makeTerminalTab);
    return bg ? { workbenchByThread: bg } : null;
  }
  const next = reconcileWorkbenchTerminalEvent({
    currentTabs: state.workbenchTabs,
    currentActiveTabId: state.activeWorkbenchTabId,
    event,
    makeTerminalTab,
  });
  if (!next) {
    const bg = applyTerminalEventToBackground(state.workbenchByThread, state.activeThreadId, event, makeTerminalTab);
    return bg ? { workbenchByThread: bg } : null;
  }
  const autoOpen = state.page === "chat" && !state.workbenchOpen && event.type === "created" && event.session.owner === "agent";
  return {
    ...next,
    ...(autoOpen ? { workbenchOpen: true, activeWorkbenchTabId: `tab-term-${event.session.id}` } : {}),
  };
}
