import { existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { ChromeThreadContexts } from "./chromeThreadContexts";
import { AbortableSerialLock } from "./browserSessionLock";
import { WebSocket } from "ws";
import type { BrowserProfileView } from "@shared/browser";
import type { BrowserManualInput, BrowserPreviewFrame } from "@shared/ipc";
import type { BrowserDownloadReceipt } from "./browserTabSync";
import type { BrowserTabLike, BrowserTabWebContentsLike } from "./browserTabTypes";
import type { ChromeProfileManager, ChromeRuntimeMode } from "./chromeProfileManager";

export interface ChromeRuntimeOptions {
  readonly profileManager: ChromeProfileManager;
  /** Where Chrome downloads should land (the day's artifact directory). */
  readonly outputDir: (profileId: string) => string;
  /** Called when tabs or Chrome process state changed, so the manager can broadcast state. */
  readonly onChanged?: () => void;
  readonly canReuseBlank?: (tab: BrowserTabLike) => boolean;
  /** Called when headless Chrome starts a download (feeds DownloadLedger). */
  readonly onDownloadStarted?: (fileName: string, savePath: string, profileId: string) => void;
  /** Called when headless Chrome finishes or cancels a download (feeds DownloadLedger & UI). */
  readonly onDownloadFinished?: (receipt: BrowserDownloadReceipt | null, savePath: string, profileId: string) => void;
}

interface CdpResponse {
  readonly id?: number;
  readonly method?: string;
  readonly params?: Record<string, unknown>;
  readonly result?: unknown;
  readonly error?: { readonly message?: string };
}

interface ChromeTargetInfo {
  readonly id: string;
  readonly type?: string;
  readonly title?: string;
  readonly url?: string;
  readonly webSocketDebuggerUrl?: string;
}

interface PendingCdp {
  readonly resolve: (result: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface PendingChromeDownload {
  readonly guid: string;
  readonly profileId: string;
  readonly dir: string;
  readonly fileName: string;
  readonly expectedPath: string;
  readonly startedAt: number;
}

export class CdpConnectionLite {
  private nextId = 1;
  private readonly pending = new Map<number, PendingCdp>();
  private closed = false;

  private constructor(
    private readonly socket: WebSocket,
    private readonly onEvent?: (method: string, params: Record<string, unknown>) => void,
    private readonly onClose?: () => void,
  ) {
    socket.on("message", (data: WebSocket.RawData) => {
      let message: CdpResponse;
      try {
        message = JSON.parse(data.toString()) as CdpResponse;
      } catch {
        return;
      }
      if (typeof message.method === "string" && typeof message.id !== "number") {
        this.onEvent?.(message.method, message.params ?? {});
        return;
      }
      if (typeof message.id !== "number") return;
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.error) {
        pending.reject(new Error(message.error.message ?? "Chrome CDP 命令失败"));
      } else {
        pending.resolve(message.result ?? {});
      }
    });
    socket.on("close", () => {
      this.closed = true;
      for (const [id, pending] of this.pending) {
        clearTimeout(pending.timer);
        pending.reject(new Error("Chrome CDP 连接已关闭"));
        this.pending.delete(id);
      }
      this.onClose?.();
    });
    socket.on("error", () => {
      // close handler rejects in-flight commands.
    });
  }

  isOpen(): boolean {
    return !this.closed && this.socket.readyState === WebSocket.OPEN;
  }

  static connect(
    url: string,
    timeoutMs = 10_000,
    handlers?: {
      readonly onEvent?: (method: string, params: Record<string, unknown>) => void;
      readonly onClose?: () => void;
    },
  ): Promise<CdpConnectionLite> {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(url);
      const timer = setTimeout(() => {
        socket.removeAllListeners();
        // ws may emit an error when terminated during the opening handshake.
        socket.on("error", () => undefined);
        socket.terminate();
        reject(new Error("连接 Chrome 调试端口超时"));
      }, timeoutMs);
      socket.once("open", () => {
        clearTimeout(timer);
        resolve(new CdpConnectionLite(socket, handlers?.onEvent, handlers?.onClose));
      });
      socket.once("error", (error: Error) => {
        clearTimeout(timer);
        reject(new Error(`连接 Chrome 调试端口失败：${error.message}`));
      });
    });
  }

  send<T>(method: string, params: Readonly<Record<string, unknown>> = {}, timeoutMs = 15_000): Promise<T> {
    if (!this.isOpen()) {
      return Promise.reject(new Error("Chrome CDP 连接已关闭"));
    }
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Chrome CDP 命令超时：${method}`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (result) => resolve(result as T),
        reject,
        timer,
      });
      this.socket.send(JSON.stringify({ id, method, params }), (error) => {
        if (!error) return;
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      });
    });
  }

  close(): void {
    try { this.socket.close(); } catch { /* already closed */ }
  }
}

class ChromeBrowserTab implements BrowserTabLike {
  readonly webContents: BrowserTabWebContentsLike;
  url: string;
  title: string;
  loading = false;
  canGoBack = false;
  canGoForward = false;
  favicon: string | null = null;
  hasOpenedPage: boolean;
  lastLoadError: string | null = null;
  visibleInPane = true;
  crashRecovering = false;
  wsUrl: string;

  constructor(
    readonly profileId: string,
    public tabId: string,
    readonly targetId: string,
    target: ChromeTargetInfo,
    private readonly runtime: ChromeProfileRuntime,
    readonly threadId?: string,
  ) {
    this.url = target.url ?? "";
    this.title = target.title ?? "";
    this.wsUrl = target.webSocketDebuggerUrl ?? "";
    this.hasOpenedPage = Boolean(this.url && this.url !== "about:blank");
    this.webContents = {
      isDestroyed: () => !this.runtime.hasTarget(this.profileId, this.targetId),
      getURL: () => this.url,
      getTitle: () => this.title,
      stop: () => { void this.runtime.stopLoading(this.profileId, this.tabId).catch(() => undefined); },
      isCrashed: () => false,
      navigationHistory: {
        canGoBack: () => this.canGoBack,
        goBack: () => { void this.runtime.goBack(this.profileId, this.tabId).catch(() => undefined); },
        canGoForward: () => this.canGoForward,
        goForward: () => { void this.runtime.goForward(this.profileId, this.tabId).catch(() => undefined); },
      },
      reload: () => { void this.runtime.reload(this.profileId, this.tabId).catch(() => undefined); },
      openDevTools: () => undefined,
    };
  }

  update(target: ChromeTargetInfo): void {
    this.url = target.url ?? this.url;
    this.title = target.title ?? this.title;
    if (target.webSocketDebuggerUrl) this.wsUrl = target.webSocketDebuggerUrl;
    this.hasOpenedPage = Boolean(this.url && this.url !== "about:blank");
  }
}

/**
 * The real-Chrome side of the browser: one Chrome process per identity (via ChromeProfileManager),
 * a loopback `http://127.0.0.1:<port>` CDP endpoint for Playwright MCP, and a cached view of the
 * Chrome page targets for the host's state/receipts/tab list.
 *
 * Nothing here uses `WebContentsView`, the Electron CDP relay, or the person's own Chrome profile.
 */
export class ChromeProfileRuntime {
  readonly conversations = new ChromeThreadContexts();
  private readonly refreshing = new AbortableSerialLock();
  private readonly starting = new Map<string, Promise<{ readonly cdpHttpUrl: string }>>();
  private readonly tabsByProfile = new Map<string, ChromeBrowserTab[]>();
  private readonly targetToTab = new Map<string, Map<string, string>>();
  private readonly browserWsByProfile = new Map<string, string>();
  private readonly browserConnections = new Map<string, CdpConnectionLite>();
  private readonly downloadDirByProfile = new Map<string, string>();
  private readonly activeDownloads = new Map<string, PendingChromeDownload>();
  private readonly anonymousProfiles = new Set<string>();
  private readonly pendingTabIds = new Map<string, string>();
  private readonly refreshSeq = new Map<string, number>();
  private disposed = false;

  constructor(private readonly options: ChromeRuntimeOptions) {}

  get profileManager(): ChromeProfileManager {
    return this.options.profileManager;
  }

  currentMode(profileId: string): ChromeRuntimeMode {
    return this.options.profileManager.currentMode(profileId);
  }

  getCdpHttpUrl(profileId: string): string | null {
    return this.options.profileManager.getCdpHttpUrl(profileId);
  }

  isHeadlessRunning(profileId: string): boolean {
    return this.options.profileManager.currentMode(profileId) === "headless";
  }

  async ensureHeadless(profile: BrowserProfileView, threadId?: string): Promise<{ readonly cdpHttpUrl: string }> {
    let pending = this.starting.get(profile.id);
    if (!pending) {
      pending = this.launch(profile).finally(() => this.starting.delete(profile.id));
      this.starting.set(profile.id, pending);
    }
    const launched = await pending;
    if (threadId) await this.conversations.ensure(profile.id, launched.cdpHttpUrl, threadId);
    await this.refreshTabs(profile.id, true);
    return launched;
  }

  private async launch(profile: BrowserProfileView): Promise<{ readonly cdpHttpUrl: string }> {
    if (this.disposed) throw new Error("浏览器运行时已关闭，不能启动 Chrome；请重启应用后再试。");
    const anonymous = profile.mode === "anonymous" || profile.id === "anonymous";
    if (anonymous) this.anonymousProfiles.add(profile.id);
    const launched = await this.options.profileManager.launchHeadless(profile.id, { anonymous });
    const existingConn = this.browserConnections.get(profile.id);
    if (!existingConn || !existingConn.isOpen()) {
      this.browserWsByProfile.delete(profile.id);
    }
    await this.configureDownloads(profile.id);
    return { cdpHttpUrl: launched.cdpHttpUrl };
  }

  listTabsForProfile(profileId: string): readonly BrowserTabLike[] {
    return this.tabsByProfile.get(profileId) ?? [];
  }

  listAllTabs(): readonly BrowserTabLike[] {
    return Array.from(this.tabsByProfile.values()).flat();
  }

  hasTarget(profileId: string, targetId: string): boolean {
    return this.targetToTab.get(profileId)?.has(targetId) ?? false;
  }

  hasTab(profileId: string, tabId: string): boolean {
    return (this.tabsByProfile.get(profileId) ?? []).some((tab) => tab.tabId === tabId);
  }

  targetForTab(profileId: string, tabId: string): ChromeBrowserTab | undefined {
    return (this.tabsByProfile.get(profileId) ?? []).find((tab) => tab.tabId === tabId);
  }

  /** Read-only capture of an existing target. Never launches Chrome or saves a file. */
  async capturePreview(profileId: string, tabId: string): Promise<BrowserPreviewFrame> {
    const tab = this.requirePreviewTarget(profileId, tabId);
    const deadline = Date.now() + 2_000;
    const remaining = (): number => Math.max(1, deadline - Date.now());
    const connection = await CdpConnectionLite.connect(tab.wsUrl, remaining());
    try {
      const { width, height } = await this.viewportSize(connection, remaining());
      const result = await connection.send<{ readonly data?: string }>("Page.captureScreenshot", {
        format: "jpeg", quality: 65, fromSurface: true, captureBeyondViewport: false,
      }, remaining());
      if (!result.data) throw new Error("Chrome 未返回页面画面");
      if (this.requirePreviewTarget(profileId, tabId) !== tab) throw new Error("页面目标已改变，请等待新画面");
      return { dataUrl: "data:image/jpeg;base64," + result.data, width, height };
    } finally { connection.close(); }
  }

  /** Only called by the manager under the person's identity lock. No arbitrary CDP commands. */
  async manualInput(profileId: string, tabId: string, input: BrowserManualInput): Promise<void> {
    const tab = this.requirePreviewTarget(profileId, tabId);
    const connection = await CdpConnectionLite.connect(tab.wsUrl, 2_000);
    try {
      if (input.type === "click" || input.type === "wheel") {
        if (![input.x, input.y].every((v) => Number.isFinite(v) && v >= 0 && v <= 1)) throw new Error("页面坐标无效");
        const { width, height } = await this.viewportSize(connection);
        const x = Math.min(width - 1, input.x * width);
        const y = Math.min(height - 1, input.y * height);
        if (input.type === "click") {
          const button = input.button === "right" ? "right" : "left";
          const clickCount = input.clickCount === 2 ? 2 : 1;
          await connection.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button, clickCount }, 3_000);
          await connection.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button, clickCount }, 3_000);
        } else {
          if (![input.deltaX, input.deltaY].every(Number.isFinite)) throw new Error("滚动参数无效");
          await connection.send("Input.dispatchMouseEvent", {
            type: "mouseWheel", x, y, deltaX: Math.max(-4000, Math.min(4000, input.deltaX)), deltaY: Math.max(-4000, Math.min(4000, input.deltaY)),
          }, 3_000);
        }
      } else if (input.type === "text") {
        if (typeof input.text !== "string" || input.text.length > 100_000) throw new Error("输入文本无效或过长");
        await connection.send("Input.insertText", { text: input.text }, 3_000);
      } else if (input.type === "key") {
        if (typeof input.key !== "string" || input.key.length > 40 || typeof input.code !== "string" || input.code.length > 40
          || !Number.isInteger(input.keyCode) || input.keyCode < 0 || input.keyCode > 255
          || !Number.isInteger(input.modifiers) || input.modifiers < 0 || input.modifiers > 15) throw new Error("键盘参数无效");
        const args = { key: input.key, code: input.code, windowsVirtualKeyCode: input.keyCode, modifiers: input.modifiers };
        await connection.send("Input.dispatchKeyEvent", { type: "rawKeyDown", ...args }, 3_000);
        await connection.send("Input.dispatchKeyEvent", { type: "keyUp", ...args }, 3_000);
      } else throw new Error("不支持的手动浏览器操作");
    } finally { connection.close(); }
  }

  private requirePreviewTarget(profileId: string, tabId: string): ChromeBrowserTab {
    const tab = this.targetForTab(profileId, tabId);
    if (this.disposed || !this.isHeadlessRunning(profileId) || !tab?.wsUrl) throw new Error("当前标签页没有可用的 Chrome 画面");
    return tab;
  }

  private async viewportSize(connection: CdpConnectionLite, timeoutMs = 3_000): Promise<{ width: number; height: number }> {
    const result = await connection.send<{ cssVisualViewport?: { clientWidth: number; clientHeight: number } }>("Page.getLayoutMetrics", {}, timeoutMs);
    const width = result.cssVisualViewport?.clientWidth ?? 0;
    const height = result.cssVisualViewport?.clientHeight ?? 0;
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) throw new Error("Chrome 页面尺寸不可用");
    return { width, height };
  }

  /** Fetches Chrome's current page targets and reconciles the host's tab list with them. */
  async refreshTabs(profileId: string, notify = false): Promise<readonly BrowserTabLike[]> {
    if (!this.conversations.has(profileId)) return this.readTabs(profileId, notify);
    // Only the short host snapshot is serialized. Page operations run concurrently.
    const release = await this.refreshing.acquire();
    try { return await this.readTabs(profileId, notify); }
    finally { release(); }
  }

  private async readTabs(profileId: string, notify: boolean): Promise<readonly BrowserTabLike[]> {
    const base = this.options.profileManager.getCdpHttpUrl(profileId);
    if (!base) return this.listTabsForProfile(profileId);
    const seq = (this.refreshSeq.get(profileId) ?? 0) + 1;
    this.refreshSeq.set(profileId, seq);
    let targets: ChromeTargetInfo[];
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 2_500);
      try {
        const res = await fetch(`${base}/json/list`, { signal: controller.signal });
        if (!res.ok) return this.listTabsForProfile(profileId);
        targets = (await res.json()) as ChromeTargetInfo[];
      } finally {
        clearTimeout(timer);
      }
    } catch {
      return this.listTabsForProfile(profileId);
    }
    const owners = await this.conversations.targets(profileId);
    // A slower earlier poll must never overwrite a newer tab table or resurrect closed targets.
    if (this.refreshSeq.get(profileId) !== seq) return this.listTabsForProfile(profileId);
    const scoped = this.conversations.has(profileId);
    const order = new Map([...owners.keys()].map((id, i) => [id, i]));
    const pages = targets.filter(target => target.type === "page" && typeof target.id === "string"
      && (!scoped || owners.has(target.id)));
    if (scoped) pages.sort((a, b) => order.get(a.id)! - order.get(b.id)!);
    const existing = this.tabsByProfile.get(profileId) ?? [];
    const byTarget = new Map(existing.map((tab) => [tab.targetId, tab]));
    const mapping = this.targetToTab.get(profileId) ?? new Map<string, string>();
    const next: ChromeBrowserTab[] = [];
    let changed = false;
    for (const target of pages) {
      let tab = byTarget.get(target.id);
      if (!tab) {
        const pendingKey = `${profileId}:${target.id}`;
        const pendingTabId = this.pendingTabIds.get(pendingKey);
        if (pendingTabId) this.pendingTabIds.delete(pendingKey);
        const tabId = pendingTabId ?? this.uniqueSyntheticTabId(profileId, target.id, existing, next);
        tab = new ChromeBrowserTab(profileId, tabId, target.id, target, this, owners.get(target.id));
        changed = true;
      } else {
        tab.update(target);
      }
      mapping.set(target.id, tab.tabId);
      this.replaceTabIdMapping(profileId, tab);
      next.push(tab);
    }
    if (next.length !== existing.length || existing.some((tab) => !next.includes(tab))) changed = true;
    for (const [targetId] of mapping) {
      if (!pages.some((target) => target.id === targetId)) {
        mapping.delete(targetId);
        changed = true;
      }
    }
    this.targetToTab.set(profileId, mapping);
    this.tabsByProfile.set(profileId, next);
    if (changed && notify) this.options.onChanged?.();
    return next;
  }

  /** Opens or focuses a tab for a workbench tab id, creating a real Chrome target when needed. */
  async openTab(profileId: string, tabId: string, url?: string, threadId?: string): Promise<ChromeBrowserTab> {
    // One workbench tab id belongs to one identity at a time: switching identity moves it, matching legacy.
    for (const [otherProfileId, tabs] of Array.from(this.tabsByProfile.entries())) {
      if (otherProfileId === profileId) continue;
      if (tabs.some((tab) => tab.tabId === tabId)) {
        await this.closeTab(otherProfileId, tabId).catch(() => undefined);
      }
    }
    await this.refreshTabs(profileId);
    const tabs = this.tabsByProfile.get(profileId) ?? [];
    let tab = tabs.find((item) => item.tabId === tabId);
    if (tab && tab.threadId !== threadId) throw new Error("此标签页属于其他对话，未打开网页。请在当前对话新建标签页。");
    if (!tab && !threadId) {
      // Reuse Chrome's initial about:blank target for the first tab opened by the user.
      const blank = tabs.find((item) => item.url === "about:blank" && item.tabId.startsWith("chrome-")
        && (this.options.canReuseBlank?.(item) ?? true));
      if (blank) {
        this.renameTabId(profileId, blank, tabId);
        tab = blank;
      }
    }
    if (!tab) {
      const endpoint = this.getCdpHttpUrl(profileId);
      if (!endpoint) throw new Error("浏览器已关闭，请重新打开网页。");
      const targetId = threadId
        ? await this.conversations.targetId(await (await this.conversations.ensure(profileId, endpoint, threadId)).newPage())
        : await this.createTarget(profileId, "about:blank");
      this.pendingTabIds.set(`${profileId}:${targetId}`, tabId);
      await this.refreshTabs(profileId);
      tab = (this.tabsByProfile.get(profileId) ?? []).find((item) => item.tabId === tabId);
      if (!tab) throw new Error("Chrome 没有返回新标签页，页面没有打开；可重试或检查 Chrome 是否正常。");
      if (url) {
        await this.navigateTab(profileId, tabId, url);
        tab = this.targetForTab(profileId, tabId) ?? tab;
      }
      this.options.onChanged?.();
      return tab;
    } else if (url) {
      await this.navigateTab(profileId, tabId, url);
    }
    this.options.onChanged?.();
    return tab;
  }

  async navigateTab(profileId: string, tabId: string, url: string): Promise<void> {
    const tab = this.targetForTab(profileId, tabId);
    if (!tab) throw new Error("这个浏览器标签页已经不在了，请重新打开；当前没有执行操作。");
    const previousUrl = tab.url;
    tab.lastLoadError = null;
    try {
      const result = await this.sendPageCommand<{ readonly errorText?: string }>(profileId, tab, "Page.navigate", { url });
      if (result.errorText) {
        throw new Error(`网页没有打开：${result.errorText}（${url}）。请检查网址或网络后重试；其他页面与登录状态不受影响。`);
      }
      await this.waitForNavigation(profileId, tab.targetId, url, previousUrl);
      await this.syncTabNavigationHistory(profileId, tab);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      tab.lastLoadError = message;
      this.options.onChanged?.();
      throw error;
    }
    this.options.onChanged?.();
  }

  async closeTab(profileId: string, tabId: string): Promise<void> {
    const tab = this.targetForTab(profileId, tabId);
    if (!tab) return;
    try {
      await this.sendBrowserCommand(profileId, "Target.closeTarget", { targetId: tab.targetId });
    } catch {
      // Target may already be gone.
    }
    const tabs = (this.tabsByProfile.get(profileId) ?? []).filter((item) => item.tabId !== tabId);
    this.tabsByProfile.set(profileId, tabs);
    this.targetToTab.get(profileId)?.delete(tab.targetId);
    this.options.onChanged?.();
  }

  async goBack(profileId: string, tabId: string): Promise<void> {
    await this.navigateHistory(profileId, tabId, -1);
  }

  async goForward(profileId: string, tabId: string): Promise<void> {
    await this.navigateHistory(profileId, tabId, 1);
  }

  async reload(profileId: string, tabId: string): Promise<void> {
    const tab = this.targetForTab(profileId, tabId);
    if (!tab) return;
    await this.sendPageCommand(profileId, tab, "Page.reload", {});
    tab.lastLoadError = null;
    await sleep(120);
    await this.refreshTabs(profileId, true);
    await this.syncTabNavigationHistory(profileId, tab);
    this.options.onChanged?.();
  }

  /** Refreshes `canGoBack`/`canGoForward` for the active tab of `profileId` (best-effort). */
  async syncActiveTabNavigationHistory(profileId: string, preferredTabId?: string | null): Promise<void> {
    const tabs = this.tabsByProfile.get(profileId) ?? [];
    if (tabs.length === 0) return;
    const target =
      (preferredTabId ? tabs.find((tab) => tab.tabId === preferredTabId) : undefined) ??
      tabs.find((tab) => tab.url && tab.url !== "about:blank") ??
      tabs[0];
    if (!target) return;
    const changed = await this.syncTabNavigationHistory(profileId, target);
    if (changed) this.options.onChanged?.();
  }

  async stopLoading(profileId: string, tabId: string): Promise<void> {
    const tab = this.targetForTab(profileId, tabId);
    if (!tab) return;
    await this.sendPageCommand(profileId, tab, "Page.stopLoading", {}).catch(() => undefined);
  }

  async stopAllLoading(profileId: string): Promise<void> {
    const tabs = this.tabsByProfile.get(profileId) ?? [];
    await Promise.all(tabs.map((tab) => this.sendPageCommand(profileId, tab, "Page.stopLoading", {}).catch(() => undefined)));
  }

  /** Stops the Chrome process and clears the cached tabs of this identity. */
  /** Chrome exited unexpectedly: the cached page targets belong to a gone process, so drop them. */
  handleProcessExit(profileId: string): void {
    this.dropProfileState(profileId);
  }

  async stopProfile(profileId: string): Promise<void> {
    await this.options.profileManager.stop(profileId);
    this.dropProfileState(profileId);
    this.options.onChanged?.();
  }

  async clearProfile(profileId: string, anonymousProfile = false): Promise<void> {
    const anonymous = anonymousProfile || this.anonymousProfiles.has(profileId) || profileId === "anonymous";
    await this.options.profileManager.clearProfile(profileId, { anonymous });
    this.anonymousProfiles.delete(profileId);
    this.dropProfileState(profileId);
    this.options.onChanged?.();
  }

  async stopAllProfiles(): Promise<void> {
    for (const profileId of Array.from(this.browserConnections.keys())) {
      this.closeBrowserConnection(profileId);
    }
    this.cancelPendingDownloads();
    await this.options.profileManager.stopAll();
    this.tabsByProfile.clear();
    this.targetToTab.clear();
    this.browserWsByProfile.clear();
    this.downloadDirByProfile.clear();
    this.pendingTabIds.clear();
    this.options.onChanged?.();
  }

  async disposeAll(): Promise<void> {
    this.disposed = true;
    for (const profileId of Array.from(this.browserConnections.keys())) {
      this.closeBrowserConnection(profileId);
    }
    this.cancelPendingDownloads();
    await this.options.profileManager.disposeAll();
    this.tabsByProfile.clear();
    this.targetToTab.clear();
    this.browserWsByProfile.clear();
    this.downloadDirByProfile.clear();
    this.pendingTabIds.clear();
    this.anonymousProfiles.clear();
  }

  private dropProfileState(profileId: string): void {
    this.conversations.forget(profileId);
    this.closeBrowserConnection(profileId);
    this.cancelPendingDownloads(profileId);
    this.refreshSeq.set(profileId, (this.refreshSeq.get(profileId) ?? 0) + 1);
    this.tabsByProfile.delete(profileId);
    this.targetToTab.delete(profileId);
    this.browserWsByProfile.delete(profileId);
    this.downloadDirByProfile.delete(profileId);
    for (const key of Array.from(this.pendingTabIds.keys())) {
      if (key.startsWith(`${profileId}:`)) this.pendingTabIds.delete(key);
    }
  }

  private uniqueSyntheticTabId(
    profileId: string,
    targetId: string,
    existing: readonly ChromeBrowserTab[],
    next: readonly ChromeBrowserTab[],
  ): string {
    const base = `chrome-${targetId.slice(0, 8)}`;
    const used = new Set([...existing, ...next].map((tab) => tab.tabId));
    if (!used.has(base)) return base;
    for (let n = 2; ; n += 1) {
      const candidate = `${base}-${n}`;
      if (!used.has(candidate)) return candidate;
    }
  }

  private replaceTabIdMapping(profileId: string, tab: ChromeBrowserTab): void {
    const mapping = this.targetToTab.get(profileId) ?? new Map<string, string>();
    mapping.set(tab.targetId, tab.tabId);
    this.targetToTab.set(profileId, mapping);
  }

  private renameTabId(profileId: string, tab: ChromeBrowserTab, nextTabId: string): void {
    tab.tabId = nextTabId;
    this.replaceTabIdMapping(profileId, tab);
  }

  private async navigateHistory(profileId: string, tabId: string, delta: -1 | 1): Promise<void> {
    const tab = this.targetForTab(profileId, tabId);
    if (!tab) return;
    const history = await this.sendPageCommand<{
      readonly currentIndex?: number;
      readonly entries?: ReadonlyArray<{ readonly id?: number }>;
    }>(profileId, tab, "Page.getNavigationHistory", {});
    const entries = history.entries ?? [];
    const index = typeof history.currentIndex === "number" ? history.currentIndex + delta : -1;
    const entry = entries[index];
    if (typeof entry?.id !== "number") return;
    await this.sendPageCommand(profileId, tab, "Page.navigateToHistoryEntry", { entryId: entry.id });
    tab.lastLoadError = null;
    await sleep(120);
    await this.refreshTabs(profileId, false);
    tab.canGoBack = index > 0;
    tab.canGoForward = index >= 0 && index < entries.length - 1;
    this.options.onChanged?.();
  }

  private async syncTabNavigationHistory(profileId: string, tab: ChromeBrowserTab): Promise<boolean> {
    if (!tab.url || tab.url === "about:blank") return false;
    try {
      const history = await this.sendPageCommand<{
        readonly currentIndex?: number;
        readonly entries?: ReadonlyArray<{ readonly id?: number }>;
      }>(profileId, tab, "Page.getNavigationHistory", {}, 1_500);
      const entries = history.entries ?? [];
      const currentIndex = typeof history.currentIndex === "number" ? history.currentIndex : -1;
      const nextBack = currentIndex > 0;
      const nextForward = currentIndex >= 0 && currentIndex < entries.length - 1;
      const changed = tab.canGoBack !== nextBack || tab.canGoForward !== nextForward;
      tab.canGoBack = nextBack;
      tab.canGoForward = nextForward;
      return changed;
    } catch {
      return false;
    }
  }

  /** Polls Chrome's target list until the navigation committed (or the timeout expires). */
  private async waitForNavigation(
    profileId: string,
    targetId: string,
    expectedUrl: string,
    previousUrl?: string,
  ): Promise<void> {
    const deadline = Date.now() + 3_500;
    let expectedHost = "";
    try { expectedHost = new URL(expectedUrl).host; } catch { /* about:blank etc. */ }
    const sameHostNavigation = Boolean(previousUrl && previousUrl !== expectedUrl);
    while (Date.now() < deadline) {
      await this.refreshTabs(profileId);
      const tab = this.tabsByProfile.get(profileId)?.find((item) => item.targetId === targetId);
      if (tab) {
        if (tab.url === expectedUrl) break;
        if (
          expectedHost &&
          (!sameHostNavigation || tab.url !== previousUrl) &&
          (() => { try { return new URL(tab.url).host === expectedHost; } catch { return false; } })()
        ) {
          break;
        }
      }
      await sleep(100);
    }
    await this.refreshTabs(profileId, true);
  }

  async configureDownloads(profileId: string): Promise<void> {
    const dir = this.options.outputDir(profileId);
    mkdirSync(dir, { recursive: true });
    const existing = this.browserConnections.get(profileId);
    if (existing?.isOpen() && this.downloadDirByProfile.get(profileId) === dir) return;
    const connection = await this.ensureBrowserConnection(profileId);
    await connection.send("Browser.setDownloadBehavior", {
      behavior: "allow",
      downloadPath: dir,
      eventsEnabled: true,
    });
    this.downloadDirByProfile.set(profileId, dir);
  }

  private async ensureBrowserConnection(profileId: string): Promise<CdpConnectionLite> {
    const existing = this.browserConnections.get(profileId);
    if (existing?.isOpen()) return existing;
    const wsUrl = await this.browserWsUrl(profileId);
    const connection = await CdpConnectionLite.connect(wsUrl, 10_000, {
      onEvent: (method, params) => this.handleBrowserEvent(profileId, method, params),
      onClose: () => {
        if (this.browserConnections.get(profileId) === connection) {
          this.browserConnections.delete(profileId);
          this.downloadDirByProfile.delete(profileId);
          this.cancelPendingDownloads(profileId);
        }
      },
    });
    this.browserConnections.set(profileId, connection);
    return connection;
  }

  private closeBrowserConnection(profileId: string): void {
    const existing = this.browserConnections.get(profileId);
    this.browserConnections.delete(profileId);
    this.downloadDirByProfile.delete(profileId);
    existing?.close();
  }

  private handleBrowserEvent(profileId: string, method: string, params: Record<string, unknown>): void {
    if (method === "Browser.downloadWillBegin") {
      const guid = typeof params.guid === "string" ? params.guid : "";
      if (!guid) return;
      const suggested = typeof params.suggestedFilename === "string" && params.suggestedFilename.trim()
        ? basename(params.suggestedFilename.trim())
        : "";
      const rawName = suggested && suggested !== "." && suggested !== ".."
        ? suggested
        : `download-${guid.slice(0, 8)}`;
      const dir = this.downloadDirByProfile.get(profileId) ?? this.options.outputDir(profileId);
      const expectedPath = join(dir, rawName);
      this.activeDownloads.set(guid, {
        guid,
        profileId,
        dir,
        fileName: rawName,
        expectedPath,
        startedAt: Date.now(),
      });
      this.options.onDownloadStarted?.(rawName, expectedPath, profileId);
      return;
    }
    if (method === "Browser.downloadProgress") {
      const guid = typeof params.guid === "string" ? params.guid : "";
      const state = typeof params.state === "string" ? params.state : "";
      if (!guid || (state !== "completed" && state !== "canceled")) return;
      const pending = this.activeDownloads.get(guid);
      if (!pending || pending.profileId !== profileId) return;
      this.activeDownloads.delete(guid);
      if (state === "canceled") {
        this.options.onDownloadFinished?.(null, pending.expectedPath, pending.profileId);
        return;
      }
      const reportedPath = typeof params.filePath === "string" && params.filePath.trim() ? params.filePath.trim() : "";
      const resolvedPath = this.resolveDownloadedFilePath(pending, reportedPath);
      const receipt: BrowserDownloadReceipt = {
        fileName: basename(resolvedPath),
        savePath: resolvedPath,
        at: new Date().toISOString(),
      };
      this.options.onDownloadFinished?.(receipt, pending.expectedPath, pending.profileId);
    }
  }

  private resolveDownloadedFilePath(pending: PendingChromeDownload, reportedPath: string): string {
    if (reportedPath && existsSync(reportedPath)) return reportedPath;
    if (existsSync(pending.expectedPath)) return pending.expectedPath;
    try {
      let newest: { readonly path: string; readonly mtimeMs: number } | null = null;
      for (const name of readdirSync(pending.dir)) {
        if (name.startsWith(".") || /\.(?:crdownload|part|tmp)$/iu.test(name)) continue;
        const full = join(pending.dir, name);
        const stat = statSync(full);
        if (!stat.isFile() || stat.mtimeMs + 1_000 < pending.startedAt) continue;
        if (!newest || stat.mtimeMs > newest.mtimeMs) newest = { path: full, mtimeMs: stat.mtimeMs };
      }
      if (newest) return newest.path;
    } catch {
      // Fall back to expectedPath below.
    }
    return pending.expectedPath;
  }

  private cancelPendingDownloads(profileId?: string): void {
    for (const [guid, pending] of Array.from(this.activeDownloads.entries())) {
      if (profileId && pending.profileId !== profileId) continue;
      this.activeDownloads.delete(guid);
      this.options.onDownloadFinished?.(null, pending.expectedPath, pending.profileId);
    }
  }

  private async browserWsUrl(profileId: string): Promise<string> {
    const cached = this.browserWsByProfile.get(profileId);
    if (cached) return cached;
    const base = this.options.profileManager.getCdpHttpUrl(profileId);
    if (!base) throw new Error("Chrome 当前没有运行，不能执行浏览器操作；请重试。");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2_500);
    try {
      const res = await fetch(`${base}/json/version`, { signal: controller.signal });
      if (!res.ok) throw new Error(`Chrome 调试接口返回 ${res.status}`);
      const version = (await res.json()) as { readonly webSocketDebuggerUrl?: string };
      if (!version.webSocketDebuggerUrl) throw new Error("Chrome 没有提供调试 WebSocket 地址");
      this.browserWsByProfile.set(profileId, version.webSocketDebuggerUrl);
      return version.webSocketDebuggerUrl;
    } finally {
      clearTimeout(timer);
    }
  }

  private async sendBrowserCommand<T = unknown>(
    profileId: string,
    method: string,
    params: Readonly<Record<string, unknown>> = {},
  ): Promise<T> {
    const connection = await this.ensureBrowserConnection(profileId);
    return connection.send<T>(method, params);
  }

  private async sendPageCommand<T = unknown>(
    profileId: string,
    tab: ChromeBrowserTab,
    method: string,
    params: Readonly<Record<string, unknown>> = {},
    timeoutMs = 15_000,
  ): Promise<T> {
    if (!tab.wsUrl) {
      await this.refreshTabs(profileId);
      if (!tab.wsUrl) throw new Error("这个标签页没有可用的调试连接，请重新加载后再试；当前没有执行操作。");
    }
    const connection = await CdpConnectionLite.connect(tab.wsUrl, Math.min(timeoutMs, 10_000));
    try {
      return await connection.send<T>(method, params, timeoutMs);
    } finally {
      connection.close();
    }
  }

  private async createTarget(profileId: string, url: string): Promise<string> {
    const created = await this.sendBrowserCommand<{ readonly targetId?: string }>(profileId, "Target.createTarget", {
      url,
      background: true,
    }).catch(() =>
      this.sendBrowserCommand<{ readonly targetId?: string }>(profileId, "Target.createTarget", { url }),
    );
    if (!created.targetId) throw new Error("Chrome 没有创建新标签页，页面没有打开；可重试。");
    return created.targetId;
  }
}
