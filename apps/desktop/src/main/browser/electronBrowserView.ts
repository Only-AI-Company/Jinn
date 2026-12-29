import { newId } from "@shared/ids";
import { BrowserWindow, WebContentsView, type WebContents } from "electron";
import type { BrowserProfileView } from "@shared/browser";
import type { BrowserViewportRect } from "@shared/ipc";
import { isAllowedBrowserUrl } from "./browserUrl";
import { ElectronBrowserSessionRegistry } from "./electronBrowserSessions";
import { TabCrashRecovery, type RendererGoneDetail, type TabCrashEvent, type TabCrashReport } from "./electronTabCrash";
import {
  closeZeroRestartPopoutWindow,
  installNativeWindowOpenHandler,
  openZeroRestartPopoutWindow,
} from "./electronWindowHelpers";

const DEFAULT_OFFSCREEN_BOUNDS: BrowserViewportRect = { x: 0, y: 0, width: 1280, height: 820 };
const ERR_ABORTED = -3;

export interface NativeBrowserTab {
  readonly threadId?: string;
  readonly tabId: string;
  readonly profileId: string;
  readonly view: WebContentsView;
  readonly webContents: WebContents;
  readonly popupWindows: Set<BrowserWindow>;
  popoutWindow: BrowserWindow | null;
  hostWindow: BrowserWindow | null;
  url: string;
  title: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  favicon: string | null;
  hasOpenedPage: boolean;
  lastLoadError: string | null;
  visibleInPane: boolean;
  /** The page is being reopened in this tab after its renderer process died. */
  crashRecovering: boolean;
  /** A crash the agent has not been told about yet; the next browser call on this identity reports it once. */
  crashOutcome: { readonly event: TabCrashEvent; readonly at: number } | null;
}

export interface ElectronBrowserViewHostCallbacks {
  readonly sessions: ElectronBrowserSessionRegistry;
  readonly onTabChanged: (tab: NativeBrowserTab) => void;
  readonly onTabCreated: (tab: NativeBrowserTab) => void;
  readonly onTabClosed: (tabId: string, profileId: string) => void;
  readonly onTabNavigated: (tab: NativeBrowserTab) => void;
  /** A page's renderer process died. Sent at once, before anything is done about it. */
  readonly onTabCrashed: (tab: NativeBrowserTab, detail: RendererGoneDetail) => void;
  readonly onPopupClosed: (profileId: string) => void;
  readonly onPopoutClosed: (tabId: string, profileId: string) => void;
  readonly onNewTabFromLink: (profileId: string, url: string, foreground: boolean, threadId?: string) => void;
}

/**
 * Owns native Electron `WebContentsView` tabs, per-profile partition sessions, OAuth child popups,
 * Overlay Guard freeze-frame hiding, and zero-restart popout windows.
 */
export class ElectronBrowserViewHost {
  private readonly tabs = new Map<string, NativeBrowserTab>();
  private mainWindow: BrowserWindow | null = null;
  private hiddenHostWindow: BrowserWindow | null = null;
  private viewportTabId: string | null = null;
  private viewportBounds: BrowserViewportRect | null = null;
  private overlayActive = false;
  private overlaySnapshotUrl: string | null = null;
  private disposed = false;
  private readonly crashes: TabCrashRecovery;

  constructor(private readonly cb: ElectronBrowserViewHostCallbacks) {
    this.crashes = new TabCrashRecovery({
      onCrashed: (tab, detail) => this.cb.onTabCrashed(tab, detail),
      onSettled: (tab, event) => { tab.crashOutcome = { event, at: Date.now() }; },
      onChanged: (tab) => { this.syncPlacement(); this.cb.onTabChanged(tab); },
    });
  }

  attachMainWindow(window: BrowserWindow | null): void {
    if (this.mainWindow === window) return;
    const previous = this.mainWindow;
    this.mainWindow = window;
    if (previous && !previous.isDestroyed()) {
      for (const tab of this.tabs.values()) {
        if (tab.hostWindow === previous && !tab.popoutWindow) this.detachFromHost(tab);
      }
    }
    if (window && !window.isDestroyed()) {
      window.once("closed", () => {
        if (this.mainWindow !== window) return;
        this.mainWindow = null;
        for (const tab of this.tabs.values()) {
          if (tab.hostWindow === window) tab.hostWindow = null;
        }
        this.syncPlacement();
      });
    }
    this.syncPlacement();
  }

  getTab(tabId: string): NativeBrowserTab | undefined { return this.tabs.get(tabId); }
  listTabs(): readonly NativeBrowserTab[] { return Array.from(this.tabs.values()); }
  listTabsForProfile(profileId: string): readonly NativeBrowserTab[] {
    return Array.from(this.tabs.values()).filter((t) => t.profileId === profileId);
  }
  getOverlaySnapshotUrl(): string | null { return this.overlayActive ? this.overlaySnapshotUrl : null; }
  isOverlayActive(): boolean { return this.overlayActive; }
  isViewportVisible(): boolean { return Boolean(this.viewportTabId && this.viewportBounds && !this.overlayActive); }

  /**
   * Resolves when no page of `profileId` is being reopened after a crash, or when `timeoutMs` has passed.
   * A browser call waits here so it does not run against a page that is not back yet.
   */
  async waitForCrashRecovery(profileId: string, timeoutMs: number): Promise<void> {
    const reopening = this.listTabsForProfile(profileId).filter((t) => this.crashes.isReopening(t));
    if (reopening.length === 0) return;
    await Promise.race([
      Promise.all(reopening.map((t) => this.crashes.waitUntilReopened(t))),
      new Promise<void>((resolve) => setTimeout(resolve, timeoutMs)),
    ]);
  }

  /** Crashes on `profileId` the agent has not been told about yet, oldest first. Each is told exactly once. */
  takeCrashOutcomes(profileId: string, maxAgeMs: number, threadId?: string): TabCrashReport[] {
    const now = Date.now();
    const reports: TabCrashReport[] = [];
    for (const tab of this.listTabsForProfile(profileId)) {
      if (threadId && tab.threadId !== threadId) continue;
      const outcome = tab.crashOutcome;
      if (!outcome) continue;
      tab.crashOutcome = null;
      if (now - outcome.at <= maxAgeMs) reports.push({ tab, event: outcome.event });
    }
    return reports;
  }

  clearCrashHistory(tabId: string): void { this.crashes.clearHistory(tabId); }

  hasPopout(profileId?: string): boolean {
    for (const tab of this.tabs.values()) {
      if (profileId && tab.profileId !== profileId) continue;
      if (tab.popoutWindow && !tab.popoutWindow.isDestroyed()) return true;
    }
    return false;
  }

  isTabPoppedOut(tabId: string): boolean {
    const tab = this.tabs.get(tabId);
    return Boolean(tab?.popoutWindow && !tab.popoutWindow.isDestroyed());
  }

  createTab(tabId: string | undefined, profile: Pick<BrowserProfileView, "id" | "name" | "mode">, threadId?: string): NativeBrowserTab {
    const resolvedId = tabId?.trim() || newId("tab");
    const existing = this.tabs.get(resolvedId);
    if (existing && existing.threadId !== threadId) throw new Error("标签页不属于当前对话，请新建标签页。");
    if (existing && existing.profileId === profile.id && !existing.webContents.isDestroyed()) return existing;
    if (existing) this.closeTab(resolvedId);

    const ses = this.cb.sessions.ensureSession(profile, threadId);
    const view = new WebContentsView({
      webPreferences: {
        session: ses,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        backgroundThrottling: false,
      },
    });
    const tab: NativeBrowserTab = {
      tabId: resolvedId,
      threadId,
      profileId: profile.id,
      view,
      webContents: view.webContents,
      popupWindows: new Set(),
      popoutWindow: null,
      hostWindow: null,
      url: "",
      title: profile.name,
      loading: false,
      canGoBack: false,
      canGoForward: false,
      favicon: null,
      hasOpenedPage: false,
      lastLoadError: null,
      visibleInPane: false,
      crashRecovering: false,
      crashOutcome: null,
    };

    this.tabs.set(resolvedId, tab);
    this.wireWebContents(tab, ses);
    this.mountToHost(tab, this.ensureHiddenHostWindow());
    view.setBounds(this.offscreenBounds());
    view.setVisible(true);
    // Boot Chromium's renderer & main frame immediately so CDP `Page.getFrameTree` never stalls on an uninitialized view.
    void view.webContents.loadURL("about:blank").catch(() => undefined);
    this.cb.onTabCreated(tab);
    return tab;
  }

  async navigateTab(tabId: string, url: string): Promise<void> {
    const tab = this.tabs.get(tabId);
    if (!tab || tab.webContents.isDestroyed()) throw new Error("目标浏览器标签不存在，请重新打开。");
    const checked = isAllowedBrowserUrl(url);
    if (!checked.ok || !checked.normalized) throw new Error(checked.reason ?? `网址格式无效：${url}`);
    tab.hasOpenedPage = true;
    tab.lastLoadError = null;
    tab.loading = true;
    tab.url = checked.normalized;
    this.syncPlacement();
    this.cb.onTabChanged(tab);
    try {
      await tab.webContents.loadURL(checked.normalized);
    } catch (error) {
      const code = (error as { readonly errno?: number; readonly code?: string } | null)?.errno;
      const errCode = (error as { readonly code?: string } | null)?.code;
      if (code === ERR_ABORTED || errCode === "ERR_ABORTED") return;
      const reason = error instanceof Error ? error.message : String(error);
      tab.lastLoadError = reason;
      tab.loading = false;
      this.syncPlacement();
      this.cb.onTabChanged(tab);
      throw new Error(
        `网页没有打开（${reason}）。请检查网址是否写对、网络是否可用，或稍后再试；地址栏里的网址已保留。`,
      );
    }
  }

  setViewport(tabId: string | null, bounds: BrowserViewportRect | null): void {
    const valid = Boolean(tabId && bounds && bounds.width >= 20 && bounds.height >= 20);
    this.viewportTabId = valid ? tabId : null;
    this.viewportBounds =
      valid && bounds
        ? {
            x: Math.round(bounds.x),
            y: Math.round(bounds.y),
            width: Math.round(bounds.width),
            height: Math.round(bounds.height),
          }
        : null;
    this.syncPlacement();
  }

  /** Overlay Guard: freezes a snapshot and hides the native view while menus/dialogs are open. */
  async setOverlayActive(active: boolean): Promise<string | null> {
    if (active === this.overlayActive) return this.getOverlaySnapshotUrl();
    if (active) {
      let snapshot: string | null = null;
      const visibleTab = this.viewportTabId ? this.tabs.get(this.viewportTabId) : undefined;
      if (visibleTab && visibleTab.visibleInPane && !visibleTab.webContents.isDestroyed()) {
        try {
          snapshot = await Promise.race([
            visibleTab.webContents.capturePage().then((img) => (img.isEmpty() ? null : img.toDataURL())),
            new Promise<null>((resolve) => setTimeout(() => resolve(null), 350)),
          ]);
        } catch {
          snapshot = null;
        }
      }
      this.overlayActive = true;
      this.overlaySnapshotUrl = snapshot;
      this.syncPlacement();
      return snapshot;
    }
    this.overlayActive = false;
    this.overlaySnapshotUrl = null;
    this.syncPlacement();
    return null;
  }

  popOutTab(tabId: string, title?: string): boolean {
    const tab = this.tabs.get(tabId);
    if (!tab) return false;
    return openZeroRestartPopoutWindow({
      tab,
      title,
      detachFromHost: (t) => this.detachFromHost(t),
      onTabChanged: (t) => this.cb.onTabChanged(t),
      onWindowClosed: (t) => {
        if (!this.disposed && this.tabs.has(t.tabId) && !t.webContents.isDestroyed()) {
          this.mountToHost(t, this.ensureHiddenHostWindow());
          this.syncPlacement();
          this.cb.onPopoutClosed(t.tabId, t.profileId);
        }
      },
    });
  }

  dockTab(tabId: string): boolean {
    const tab = this.tabs.get(tabId);
    if (!tab) return false;
    const docked = closeZeroRestartPopoutWindow(tab, (t) => {
      this.mountToHost(t, this.ensureHiddenHostWindow());
      this.syncPlacement();
    });
    if (docked) this.cb.onTabChanged(tab);
    return docked;
  }

  dockAllForProfile(profileId: string): boolean {
    let dockedAny = false;
    for (const tab of this.tabs.values()) {
      if (tab.profileId === profileId && this.dockTab(tab.tabId)) dockedAny = true;
    }
    return dockedAny;
  }

  closeTab(tabId: string): boolean {
    const tab = this.tabs.get(tabId);
    if (!tab) return false;
    this.tabs.delete(tabId);
    if (this.viewportTabId === tabId) this.viewportTabId = null;
    this.crashes.forget(tab);
    tab.crashOutcome = null;

    for (const popup of Array.from(tab.popupWindows)) {
      if (!popup.isDestroyed()) popup.destroy();
    }
    tab.popupWindows.clear();
    if (tab.popoutWindow && !tab.popoutWindow.isDestroyed()) {
      const pop = tab.popoutWindow;
      tab.popoutWindow = null;
      try { pop.contentView.removeChildView(tab.view); } catch { /* ignore */ }
      pop.destroy();
    }
    this.detachFromHost(tab);
    if (!tab.webContents.isDestroyed()) {
      try { tab.webContents.close({ waitForBeforeUnload: false }); } catch { /* ignore */ }
    }
    this.cb.onTabClosed(tabId, tab.profileId);
    this.syncPlacement();
    return true;
  }

  closeAllForProfile(profileId: string): void {
    for (const tab of this.listTabsForProfile(profileId)) this.closeTab(tab.tabId);
  }

  dispose(): void {
    this.disposed = true;
    for (const tabId of Array.from(this.tabs.keys())) this.closeTab(tabId);
    if (this.hiddenHostWindow && !this.hiddenHostWindow.isDestroyed()) this.hiddenHostWindow.destroy();
    this.hiddenHostWindow = null;
    this.mainWindow = null;
  }

  private wireWebContents(tab: NativeBrowserTab, ses: Electron.Session): void {
    const wc = tab.webContents;
    const syncMeta = (url?: string): void => {
      if (wc.isDestroyed()) return;
      const liveUrl = url ?? wc.getURL();
      if (liveUrl && liveUrl !== "about:blank" && !liveUrl.startsWith("chrome-error://")) {
        tab.hasOpenedPage = true;
        tab.url = liveUrl;
      }
      tab.canGoBack = wc.navigationHistory.canGoBack();
      tab.canGoForward = wc.navigationHistory.canGoForward();
      const liveTitle = wc.getTitle();
      if (liveTitle && !liveUrl.startsWith("chrome-error://")) tab.title = liveTitle;
    };

    wc.on("did-start-loading", () => { tab.loading = true; this.cb.onTabChanged(tab); });
    wc.on("did-stop-loading", () => {
      tab.loading = false;
      syncMeta();
      this.syncPlacement();
      this.cb.onTabChanged(tab);
      this.cb.onTabNavigated(tab);
    });
    wc.on("did-navigate", (_e, url) => {
      tab.lastLoadError = null;
      syncMeta(url);
      this.syncPlacement();
      this.cb.onTabChanged(tab);
      this.cb.onTabNavigated(tab);
    });
    wc.on("did-navigate-in-page", (_e, url) => {
      syncMeta(url);
      this.cb.onTabChanged(tab);
      this.cb.onTabNavigated(tab);
    });
    wc.on("page-title-updated", (_e, title) => {
      if (title.trim()) tab.title = title.trim();
      this.cb.onTabChanged(tab);
    });
    wc.on("page-favicon-updated", (_e, favicons) => {
      if (favicons[0]) { tab.favicon = favicons[0]; this.cb.onTabChanged(tab); }
    });
    wc.on("did-fail-load", (_e, code, description, _u, isMain) => {
      if (!isMain || code === ERR_ABORTED) return;
      tab.loading = false;
      tab.lastLoadError = description || `ERR_${code}`;
      this.syncPlacement();
      this.cb.onTabChanged(tab);
    });
    wc.on("destroyed", () => {
      if (this.tabs.delete(tab.tabId)) this.cb.onTabClosed(tab.tabId, tab.profileId);
    });
    wc.on("render-process-gone", (_event, details) => this.crashes.handle(tab, details));

    installNativeWindowOpenHandler(wc, tab, ses, {
      getMainWindow: () => this.mainWindow,
      onPopupClosed: (pid) => this.cb.onPopupClosed(pid),
      onNewTabFromLink: (pid, url, fg) => this.cb.onNewTabFromLink(pid, url, fg, tab.threadId),
    });
  }

  /**
   * Hidden offscreen host window (`show: false`, `focusable: false`, `skipTaskbar: true`) keeping
   * non-visible `WebContentsView` tabs at a real 1280×820 viewport (`setVisible(true)`) so Playwright
   * click/scroll/screenshot/ProseMirror operations never fail with `element is outside of the viewport`.
   */
  private ensureHiddenHostWindow(): BrowserWindow {
    if (!this.hiddenHostWindow || this.hiddenHostWindow.isDestroyed()) {
      this.hiddenHostWindow = new BrowserWindow({
        show: false,
        width: DEFAULT_OFFSCREEN_BOUNDS.width,
        height: DEFAULT_OFFSCREEN_BOUNDS.height,
        skipTaskbar: true,
        focusable: false,
        paintWhenInitiallyHidden: true,
        backgroundColor: "#ffffff",
      });
    }
    return this.hiddenHostWindow;
  }

  private mountToHost(tab: NativeBrowserTab, host: BrowserWindow): void {
    if (tab.hostWindow === host) return;
    this.detachFromHost(tab);
    if (host.isDestroyed()) return;
    host.contentView.addChildView(tab.view);
    tab.hostWindow = host;
  }

  private detachFromHost(tab: NativeBrowserTab): void {
    const prev = tab.hostWindow;
    tab.hostWindow = null;
    if (!prev || prev.isDestroyed()) return;
    try { prev.contentView.removeChildView(tab.view); } catch { /* ignore */ }
  }

  private offscreenBounds(): BrowserViewportRect {
    return this.viewportBounds
      ? { x: 0, y: 0, width: Math.max(640, this.viewportBounds.width), height: Math.max(480, this.viewportBounds.height) }
      : DEFAULT_OFFSCREEN_BOUNDS;
  }

  private syncPlacement(): void {
    if (this.disposed) return;
    const host = this.mainWindow && !this.mainWindow.isDestroyed() ? this.mainWindow : null;
    for (const tab of this.tabs.values()) {
      if (tab.webContents.isDestroyed()) continue;
      if (tab.popoutWindow && !tab.popoutWindow.isDestroyed()) { tab.visibleInPane = false; continue; }
      const shouldShow =
        Boolean(host) &&
        !this.overlayActive &&
        this.viewportBounds !== null &&
        this.viewportTabId === tab.tabId &&
        tab.hasOpenedPage &&
        !tab.lastLoadError &&
        !tab.crashRecovering;
      if (shouldShow && this.viewportBounds && host) {
        if (tab.hostWindow !== host) this.mountToHost(tab, host);
        else if (!tab.visibleInPane) host.contentView.addChildView(tab.view);
        tab.view.setBounds(this.viewportBounds);
        tab.view.setVisible(true);
        tab.visibleInPane = true;
      } else {
        const hiddenHost = this.ensureHiddenHostWindow();
        if (tab.hostWindow !== hiddenHost) this.mountToHost(tab, hiddenHost);
        tab.view.setBounds(this.offscreenBounds());
        tab.view.setVisible(true);
        tab.visibleInPane = false;
      }
    }
  }
}
