import type { NativeBrowserTab } from "./electronBrowserView";

export interface RendererGoneDetail {
  readonly reason: string;
  readonly exitCode: number;
}

export type CrashOutcome = "reopened" | "stopped" | "failed";

/** How one renderer crash ended for a tab. */
export interface TabCrashEvent extends RendererGoneDetail {
  /** The page's address when it died. */
  readonly url: string;
  /** `reopened`: back in the same tab. `stopped`: it keeps crashing, reopening was not attempted. `failed`: reopening did not work. */
  readonly outcome: CrashOutcome;
}

/** A crash the agent has not been told about, with the tab it happened to. */
export interface TabCrashReport {
  readonly tab: NativeBrowserTab;
  readonly event: TabCrashEvent;
}

/**
 * Reopening a crashed page is a courtesy, not a loop: a page that dies on load must not be reloaded forever.
 * A tab reopens itself at most `MAX_AUTO_REOPENS` times inside `CRASH_LOOP_WINDOW_MS`.
 */
const MAX_AUTO_REOPENS = 2;
const CRASH_LOOP_WINDOW_MS = 5 * 60_000;
const REOPEN_TIMEOUT_MS = 15_000;
const ERR_ABORTED = -3;

const REASON_TEXT: Readonly<Record<string, string>> = {
  oom: "内存不足",
  killed: "被系统结束",
  "memory-eviction": "系统回收内存",
  crashed: "网页自身出错",
  "abnormal-exit": "异常退出",
  "launch-failed": "启动失败",
  "integrity-failure": "完整性校验失败",
  "clean-exit": "意外退出",
};

export function crashReasonText(reason: string): string {
  return REASON_TEXT[reason] ?? "原因未知";
}

/** `earlierCrashTimes` holds the crashes before the one being decided on. */
export function withinReopenLimit(earlierCrashTimes: readonly number[], now: number): boolean {
  return earlierCrashTimes.filter((t) => now - t < CRASH_LOOP_WINDOW_MS).length < MAX_AUTO_REOPENS;
}

const RETRY_HINT = "可以点「重新加载」再试一次，或打开别的网页。";

export function crashStoppedMessage(reason: string): string {
  return `网页崩溃了（${crashReasonText(reason)}），并且反复崩溃，没有再自动重新打开。${RETRY_HINT}`;
}

export function crashReopenFailedMessage(reason: string): string {
  return `网页崩溃了（${crashReasonText(reason)}），重新打开没有成功。${RETRY_HINT}`;
}

interface Reopening {
  readonly tab: NativeBrowserTab;
  readonly event: TabCrashEvent;
  readonly resolvers: Set<(reopened: boolean) => void>;
  /** Takes back the attempt's listeners and timer, so a crash under it is not answered by the old attempt. */
  teardown?: () => void;
}

/**
 * Reopens a page in its own tab when its renderer process dies.
 *
 * Electron keeps the tab (and the DevTools attachment) when a renderer crashes; only the page is gone. Without
 * this, the tab shows a blank page, the agent's calls run against nothing, and Playwright's own recovery would
 * close the tab and open an empty one, taking the page away from the person who was looking at it.
 */
export class TabCrashRecovery {
  private readonly history = new Map<string, number[]>();
  private readonly reopening = new Map<string, Reopening>();

  constructor(
    private readonly cb: {
      /** At once, for every crash, before anything is done about it. */
      readonly onCrashed: (tab: NativeBrowserTab, detail: RendererGoneDetail) => void;
      /** Once the outcome is known: reopened, or not going to be. */
      readonly onSettled: (tab: NativeBrowserTab, event: TabCrashEvent) => void;
      /** Whenever the tab's visible state moved on. */
      readonly onChanged: (tab: NativeBrowserTab) => void;
    },
  ) {}

  /** True while the page is being brought back; such a tab is kept out of the pane so it does not flash blank. */
  isReopening(tab: NativeBrowserTab): boolean {
    return this.reopening.has(tab.tabId);
  }

  /** The tab is gone: forget its history and let nobody wait for it any longer. */
  forget(tab: NativeBrowserTab): void {
    this.history.delete(tab.tabId);
    const current = this.reopening.get(tab.tabId);
    if (!current) return;
    this.reopening.delete(tab.tabId);
    for (const resolve of current.resolvers) resolve(false);
  }

  /** A reload by hand is the person's own decision and starts with a clean record. */
  clearHistory(tabId: string): void {
    this.history.delete(tabId);
  }

  handle(tab: NativeBrowserTab, detail: RendererGoneDetail): void {
    const now = Date.now();
    const earlier = (this.history.get(tab.tabId) ?? []).filter((t) => now - t < CRASH_LOOP_WINDOW_MS);
    this.history.set(tab.tabId, [...earlier, now]);
    tab.loading = false;
    this.cb.onCrashed(tab, detail);

    if (!withinReopenLimit(earlier, now)) {
      tab.crashRecovering = false;
      tab.lastLoadError = crashStoppedMessage(detail.reason);
      this.cb.onSettled(tab, { ...detail, url: tab.url, outcome: "stopped" });
      this.cb.onChanged(tab);
      return;
    }

    tab.crashRecovering = true;
    tab.lastLoadError = null;
    // A crash while an earlier reopening is still waiting: that attempt is ended where it stands, and
    // whoever was waiting on it waits on this one instead.
    const previous = this.reopening.get(tab.tabId);
    previous?.teardown?.();
    this.reopening.set(tab.tabId, {
      tab,
      event: { ...detail, url: tab.url, outcome: "failed" },
      resolvers: new Set(previous?.resolvers),
    });
    this.cb.onChanged(tab);
    this.reopen(tab);
  }

  /** Resolves once the page has committed again, or once reopening has failed. */
  waitUntilReopened(tab: NativeBrowserTab): Promise<boolean> {
    const current = this.reopening.get(tab.tabId);
    if (!current) return Promise.resolve(!tab.webContents.isCrashed());
    return new Promise((resolve) => { current.resolvers.add(resolve); });
  }

  private reopen(tab: NativeBrowserTab): void {
    const wc = tab.webContents;
    let ended = false;
    const takeBack = (): void => {
      wc.off("did-navigate", onNavigate);
      wc.off("did-fail-load", onFail);
      wc.off("destroyed", onDestroyed);
      clearTimeout(timer);
      const current = this.reopening.get(tab.tabId);
      if (current && current.teardown === takeBack) current.teardown = undefined;
    };
    const finish = (reopened: boolean): void => {
      if (ended) return;
      ended = true;
      takeBack();
      this.settle(tab, reopened);
    };
    const onNavigate = (): void => finish(true);
    // Only the page itself failing to load counts. A frame inside it failing — an ad, an embed —
    // is not the page's crash; and ERR_ABORTED is a load that was replaced, not one that failed.
    const onFail = (_event: Electron.Event, code: number, _description: string, _url: string, isMainFrame: boolean): void => {
      if (isMainFrame && code !== ERR_ABORTED) finish(false);
    };
    const onDestroyed = (): void => finish(false);
    const timer = setTimeout(() => finish(false), REOPEN_TIMEOUT_MS);
    wc.on("did-navigate", onNavigate);
    wc.on("did-fail-load", onFail);
    wc.on("destroyed", onDestroyed);
    this.reopening.get(tab.tabId)!.teardown = takeBack;
    tab.loading = true;
    this.cb.onChanged(tab);
    try {
      wc.reload();
    } catch {
      finish(false);
    }
  }

  private settle(tab: NativeBrowserTab, reopened: boolean): void {
    const current = this.reopening.get(tab.tabId);
    if (!current) return;
    this.reopening.delete(tab.tabId);
    current.teardown?.();
    tab.crashRecovering = false;
    tab.loading = !tab.webContents.isDestroyed() && tab.webContents.isLoading();
    if (!reopened) tab.lastLoadError = crashReopenFailedMessage(current.event.reason);
    this.cb.onSettled(tab, { ...current.event, outcome: reopened ? "reopened" : "failed" });
    this.cb.onChanged(tab);
    for (const resolve of current.resolvers) resolve(reopened);
  }
}
