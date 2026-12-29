import type { BrowserProfileConfig } from "@shared/domain";
import type { BrowserLiveState, TerminalEvent, TerminalOwnerKind } from "@shared/ipc";
import { isLightAppTabId } from "@shared/browser";

export interface BrowserWorkbenchTabLike {
  readonly id: string;
  readonly kind: "browser" | "terminal" | "files" | "changes" | "live";
  readonly title: string;
  readonly profileId?: string;
  readonly terminalSessionId?: string;
  readonly terminalOwner?: TerminalOwnerKind;
  readonly terminalSandboxed?: boolean;
  readonly terminalStatus?: "running" | "exited";
  readonly cwd?: string;
}

/**
 * Pure tab-strip reconciliation for `jinn:browser:state` updates:
 * 1. Prunes dead `chrome-*` tabs whose Chrome page no longer exists (zero zombie blank tabs).
 * 2. Surfaces every newly opened live Chrome tab (ignoring any tab currently being closed).
 * 3. Preserves the user's selected tab unless it was closed/pruned or the agent opened a brand-new tab.
 */
export function reconcileWorkbenchBrowserTabs<T extends BrowserWorkbenchTabLike>(input: {
  readonly currentTabs: readonly T[];
  readonly currentActiveTabId: string | null;
  readonly priorBrowserActiveTabId: string | null;
  readonly workbenchOpen: boolean;
  readonly browserState: BrowserLiveState;
  readonly browserProfiles: readonly BrowserProfileConfig[];
  readonly closingTabIds?: ReadonlySet<string>;
  readonly claimedTabIds?: ReadonlySet<string>;
  /** Browser tabs previously seen live; if they vanish from the host, their workbench tab is a zombie and pruned. */
  readonly knownLiveTabIds?: ReadonlySet<string>;
  readonly makeBrowserTab: (tab: { readonly id: string; readonly profileId: string; readonly title: string }) => T;
}): { readonly workbenchTabs: T[]; readonly activeWorkbenchTabId: string | null } {
  const liveTabs = input.browserState.tabs ?? {};
  const closing = input.closingTabIds;
  const claimed = input.claimedTabIds;
  const priorIds = new Set(input.currentTabs.map((t) => t.id));

  let nextTabs = input.currentTabs
    .filter((tab) => {
      if (closing?.has(tab.id)) return false;
      if (tab.kind !== "browser" || liveTabs[tab.id]) return true;
      return !(tab.id.startsWith("chrome-") || input.knownLiveTabIds?.has(tab.id));
    })
    .map((tab) => {
      if (tab.kind !== "browser") return tab;
      const snap = liveTabs[tab.id];
      if (!snap) return tab;
      return {
        ...tab,
        profileId: snap.profileId,
        title: snap.title?.trim() ? snap.title.slice(0, 24) : tab.title,
      };
    });

  const existingIds = new Set(nextTabs.map((t) => t.id));
  for (const snap of Object.values(liveTabs)) {
    if (isLightAppTabId(snap.tabId) || existingIds.has(snap.tabId) || closing?.has(snap.tabId) || claimed?.has(snap.tabId)) continue;
    const profile = input.browserProfiles.find((p) => p.id === snap.profileId);
    nextTabs = [
      ...nextTabs,
      input.makeBrowserTab({
        id: snap.tabId,
        profileId: snap.profileId,
        title: snap.title?.trim()?.slice(0, 24) || profile?.name || "浏览器",
      }),
    ];
    existingIds.add(snap.tabId);
  }

  const currentStillExists = Boolean(
    input.currentActiveTabId && nextTabs.some((t) => t.id === input.currentActiveTabId),
  );
  const hostActive = input.browserState.activeTabId;
  const hostFocusedNewTab = Boolean(
    hostActive &&
      hostActive !== input.priorBrowserActiveTabId &&
      !priorIds.has(hostActive) &&
      existingIds.has(hostActive),
  );

  const activeWorkbenchTabId = !currentStillExists
    ? hostActive && existingIds.has(hostActive)
      ? hostActive
      : (nextTabs[0]?.id ?? null)
    : hostFocusedNewTab && input.workbenchOpen
      ? hostActive
      : input.currentActiveTabId;

  return { workbenchTabs: nextTabs, activeWorkbenchTabId };
}

/** Computes remaining tabs & next active tab when closing `tabId` (never disturbs active tab when closing another). */
export function removeWorkbenchTab<T extends { readonly id: string }>(
  tabs: readonly T[],
  activeTabId: string | null,
  closingTabId: string,
): { readonly workbenchTabs: T[]; readonly activeWorkbenchTabId: string | null } {
  const idx = tabs.findIndex((t) => t.id === closingTabId);
  if (idx < 0) return { workbenchTabs: [...tabs], activeWorkbenchTabId: activeTabId };
  const remaining = tabs.filter((t) => t.id !== closingTabId);
  const nextActive =
    activeTabId === closingTabId
      ? (remaining[Math.min(idx, remaining.length - 1)] ?? null)
      : (remaining.find((t) => t.id === activeTabId) ?? remaining[0] ?? null);
  return {
    workbenchTabs: remaining,
    activeWorkbenchTabId: nextActive?.id ?? null,
  };
}

/** Returns true on transitions where Agent starts browsing, opens a new live tab, or requests handoff. */
export function shouldAutoOpenWorkbenchForBrowser(
  prevState: BrowserLiveState,
  nextState: BrowserLiveState,
  claimedTabIds?: ReadonlySet<string>,
  activeThreadId?: string | null,
): boolean {
  const prevMode = prevState.agentStatus?.mode ?? "idle";
  const nextMode = nextState.agentStatus?.mode ?? "idle";
  const owner = nextState.agentStatus?.threadId;
  if ((!owner || owner === activeThreadId) && (nextMode === "acting" || nextMode === "handoff")
    && (prevMode !== nextMode || prevState.agentStatus?.threadId !== owner)) return true;
  const prevTabs = prevState.tabs ?? {};
  for (const tabId of Object.keys(nextState.tabs ?? {})) {
    if (tabId.startsWith("chrome-") && !prevTabs[tabId] && !claimedTabIds?.has(tabId)) return true;
  }
  return false;
}

/**
 * Pure tab-strip reconciliation for `jinn:terminal:event` updates:
 * - Surfaces newly started Agent-managed sandbox terminals automatically (never stealing user focus if
 *   another tab is already selected).
 * - Updates running/exited status badges and removes closed Agent tabs cleanly.
 */
export function reconcileWorkbenchTerminalEvent<T extends BrowserWorkbenchTabLike>(input: {
  readonly currentTabs: readonly T[];
  readonly currentActiveTabId: string | null;
  readonly event: TerminalEvent;
  readonly makeTerminalTab: (tab: {
    readonly id: string;
    readonly title: string;
    readonly terminalSessionId: string;
    readonly terminalOwner: TerminalOwnerKind;
    readonly terminalSandboxed: boolean;
    readonly terminalStatus: "running" | "exited";
    readonly cwd: string;
  }) => T;
}): { readonly workbenchTabs: T[]; readonly activeWorkbenchTabId: string | null } | null {
  const { event, currentTabs, currentActiveTabId } = input;
  if (event.type === "created") {
    const { session } = event;
    if (session.owner !== "agent") return null;
    if (currentTabs.some((t) => t.terminalSessionId === session.id)) return null;
    const id = `tab-term-${session.id}`;
    const created = input.makeTerminalTab({
      id,
      title: session.title,
      terminalSessionId: session.id,
      terminalOwner: session.owner,
      terminalSandboxed: session.sandboxed,
      terminalStatus: session.status,
      cwd: session.cwd,
    });
    return {
      workbenchTabs: [...currentTabs, created],
      activeWorkbenchTabId: currentActiveTabId ?? id,
    };
  }
  if (event.type === "exit") {
    const hasMatch = currentTabs.some((t) => t.terminalSessionId === event.sessionId);
    if (!hasMatch) return null;
    return {
      workbenchTabs: currentTabs.map((t) =>
        t.terminalSessionId === event.sessionId ? { ...t, terminalStatus: "exited" as const } : t,
      ),
      activeWorkbenchTabId: currentActiveTabId,
    };
  }
  if (event.type === "closed") {
    const target = currentTabs.find((t) => t.terminalSessionId === event.sessionId);
    if (!target) return null;
    return removeWorkbenchTab(currentTabs, currentActiveTabId, target.id);
  }
  return null;
}
