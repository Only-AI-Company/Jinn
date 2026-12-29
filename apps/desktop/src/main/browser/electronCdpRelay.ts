import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";
import { applyAppWideNativeBrowserUserAgent } from "./electronBrowserSessions";
import type { ElectronBrowserViewHost, NativeBrowserTab } from "./electronBrowserView";
import { BrowserCdpClientSession, type CdpTargetDescriptor } from "./electronCdpSession";
import {
  ElectronDebuggerPool,
  isProtectedLightAppTab,
  waitUntilFirstCommitReady,
  type TabDebuggerBinding,
} from "./electronDebuggerPool";
import { dispatchGuestPageCommand } from "./electronGuestInput";
import { PageDriveLog } from "./browserPageDrive";
import { toElectronPrintOptions } from "./electronPrintToPdf";

interface ActiveBrowserClient {
  readonly threadId?: string;
  readonly profileId: string;
  readonly ws: WebSocket;
  readonly session: BrowserCdpClientSession;
}

interface ActivePageClient {
  readonly tabId: string;
  readonly targetId: string;
  readonly ws: WebSocket;
}

export interface UnsupportedCdpCommand {
  readonly scope: "browser" | "page";
  readonly method: string;
  readonly profileId: string;
  readonly toolName: string | null;
  readonly at: string;
}

export interface ElectronCdpRelayHost {
  readonly viewHost: ElectronBrowserViewHost;
  readonly getActiveProfileId: () => string;
  readonly createTabForProfile: (profileId: string, url?: string, threadId?: string) => Promise<NativeBrowserTab>;
  readonly activateTab: (tabId: string) => void;
  readonly closeTab: (tabId: string) => boolean;
  readonly onUnsupportedCommand?: (event: UnsupportedCdpCommand) => void;
}

function browserProductString(): string {
  return `Chrome/${process.versions.chrome || "146.0.0.0"}`;
}

/**
 * Loopback HTTP + WebSocket CDP relay exposing each browser identity's native Electron
 * `WebContentsView` tabs to Microsoft's official `@playwright/mcp` via `webContents.debugger`.
 *
 * Strictly isolates per-profile endpoints (`/p/<profileId>/*`) and NEVER exposes Jinn's main UI window.
 *
 * ## Chrome CDP commands absent or different on Electron `WebContentsView`, and how the relay bridges them
 *
 * 1. **Browser-target commands** (Electron has no Chrome browser-level CDP endpoint; synthesized in
 *    `BrowserCdpClientSession.handleBrowserCommand`):
 *    - `Browser.getVersion` / `Browser.getWindowForTarget` / `Browser.getWindowBounds`: answered from Electron metadata and nominal pane bounds.
 *    - `Browser.setDownloadBehavior`: acknowledged; actual downloads are captured by Electron's `session.on("will-download")` and reported in `shapeToolReply`.
 *    - `Target.getBrowserContexts` / `Target.getTargetInfo` / `Target.getTargets` / `Target.attachToBrowserTarget` /
 *      `Target.setAutoAttach` / `Target.createTarget` / `Target.closeTarget` / `Target.activateTarget` /
 *      `Target.attachToTarget` / `Target.detachFromTarget`: backed by `ElectronBrowserViewHost` + `ElectronDebuggerPool`
 *      with per-profile `browserContextId` isolation and Playwright 1.66 attach-before-reply wire order.
 *    - `Storage.getCookies` / `Storage.setCookies` / `Storage.clearCookies`: proxied onto an attached tab's debugger in the same profile partition.
 * 2. **Acknowledged no-ops** (desktop-window / browser-chrome commands with no meaning on an embedded view):
 *    - `Target.setDiscoverTargets`, `Browser.grantPermissions`, `Browser.resetPermissions`, `Browser.cancelDownload`,
 *      `Browser.setWindowBounds`, `Browser.setDockTile`, `Emulation.setFocusEmulationEnabled`, `Runtime.runIfWaitingForDebugger`.
 * 3. **Page-level overrides** (where Electron's `webContents.debugger` differs from standalone Chrome):
 *    - `Page.printToPDF` + `IO.read` / `IO.close`: Electron omits CDP `Page.printToPDF`; answered via `webContents.printToPDF()` + `RelayByteStreams`.
 *    - `Page.close` / `Page.bringToFront`: routed through `ElectronBrowserViewHost`.
 *    - `Page.reload` / `Page.stopLoading`: routed through `webContents.reload()` / `stop()` so Electron never reloads the embedder window.
 *    - `Page.captureScreenshot`: serialized + nudges hidden views with a `webContents.capturePage()` fallback.
 *    - `Input.insertText` / `Input.dispatchKeyEvent`: routed directly into unfocused `webContents` so background runs never type into Jinn's chat composer.
 *    - `Input.dispatchMouseEvent` / `Input.dispatchTouchEvent`: cross-site iframe hit-testing when the pane is hidden.
 *    - `Runtime.enable`: preceded by one-shot `Runtime.disable` so existing execution contexts re-emit.
 *    - `Page.addScriptToEvaluateOnNewDocument` (empty utility world): injects `runImmediately: true`.
 *    - `Inspector.targetCrashed` event: suppressed from Playwright so `TabCrashRecovery` reopens the page in the same tab.
 *
 * Any command not handled here and rejected as unsupported is logged with the active MCP tool name and
 * recorded in `unsupportedCommands()` so Playwright upgrades surface gaps immediately.
 */
export class ElectronCdpRelay {
  /**
   * The relay speaks full CDP: whoever reaches it drives every tab. Loopback alone does not keep
   * it private — any local process can, and a web page can through a WebSocket, which carries no
   * CORS preflight. So every route sits under a per-launch secret; a browser page cannot know it,
   * and a request that names an origin is refused whatever it knows.
   */
  private readonly accessToken = randomBytes(24).toString("hex");
  private httpServer: HttpServer | null = null;
  private wss: WebSocketServer | null = null;
  private listenPort = 0;
  private readonly pool: ElectronDebuggerPool;
  private readonly browserClients = new Set<ActiveBrowserClient>();
  private readonly pageClients = new Set<ActivePageClient>();
  /** What Playwright did to which tab, so a call can be told which one it worked on. */
  private readonly driveLog = new PageDriveLog();
  private readonly activeToolByProfile = new Map<string, string>();
  private readonly unsupportedLog: UnsupportedCdpCommand[] = [];

  constructor(private readonly host: ElectronCdpRelayHost) {
    this.pool = new ElectronDebuggerPool({
      viewHost: host.viewHost,
      isFocusDesiredForProfile: (profileId) => this.hasBrowserClientsFor(profileId),
      onTabDebuggerEvent: (tab, method, params, childSid) => {
        // The host reopens a crashed page in the same tab (TabCrashRecovery). Playwright's own reaction to this
        // event is to close the tab and move to an empty one, which would take the page away from the person.
        if (method === "Inspector.targetCrashed") return;
        for (const client of this.browserClients) {
          if (client.profileId === tab.profileId && (!client.threadId || client.threadId === tab.threadId)) {
            client.session.handleTabDebuggerEvent(tab.tabId, method, params, childSid);
          }
        }
        if (!childSid) {
          const payload = JSON.stringify({ method, params });
          for (const client of this.pageClients) {
            if (client.tabId === tab.tabId && client.ws.readyState === WebSocket.OPEN) {
              client.ws.send(payload);
            }
          }
        }
      },
    });
  }

  async start(): Promise<string> {
    if (this.httpServer && this.listenPort > 0) return this.rootEndpoint();
    const server = createServer((req, res) => { void this.handleHttp(req, res); });
    const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 * 1024 });
    server.on("upgrade", (req, socket, head) => { void this.handleUpgrade(req, socket, head, wss); });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); });
    });
    const addr = server.address();
    if (!addr || typeof addr === "string") {
      server.close();
      wss.close();
      throw new Error("无法启动内置浏览器 CDP 中继服务。");
    }
    this.httpServer = server;
    this.wss = wss;
    this.listenPort = addr.port;
    return this.rootEndpoint();
  }

  rootEndpoint(): string {
    if (!this.listenPort) throw new Error("内置浏览器 CDP 中继服务尚未启动。");
    return `http://127.0.0.1:${this.listenPort}${this.tokenPrefix()}`;
  }

  private tokenPrefix(): string {
    return `/t/${this.accessToken}`;
  }

  profileEndpoint(profileId: string, threadId?: string): string {
    return `${this.rootEndpoint()}/p/${encodeURIComponent(profileId)}` + (threadId ? "/thread/" + encodeURIComponent(threadId) : "");
  }

  getTargetIdForTab(tabId: string): string | null { return this.pool.getTargetIdForTab(tabId); }

  /** To be taken when a browser call begins: the tabs it drove are the ones recorded after this. */
  driveMark(): number {
    return this.driveLog.mark();
  }

  /** The tabs of `profileId` that took a command from Playwright after `mark`, the most surely driven first. */
  drivenTabs(profileId: string, sinceMark: number): string[] {
    return this.driveLog.drivenTabs(profileId, sinceMark);
  }

  /** Associates the currently running MCP tool with `profileId` so unsupported CDP commands name their caller. */
  setActiveTool(profileId: string, toolName: string | null): void {
    if (toolName) this.activeToolByProfile.set(profileId, toolName);
    else this.activeToolByProfile.delete(profileId);
  }

  /** Unsupported CDP commands observed since startup (newest last, capped at 200). */
  unsupportedCommands(): readonly UnsupportedCdpCommand[] {
    return [...this.unsupportedLog];
  }

  private recordUnsupportedCommand(event: { readonly scope: "browser" | "page"; readonly method: string; readonly profileId: string }): void {
    const record: UnsupportedCdpCommand = {
      scope: event.scope,
      method: event.method,
      profileId: event.profileId,
      toolName: this.activeToolByProfile.get(event.profileId) ?? null,
      at: new Date().toISOString(),
    };
    this.unsupportedLog.push(record);
    if (this.unsupportedLog.length > 200) this.unsupportedLog.splice(0, this.unsupportedLog.length - 200);
    console.warn(
      `[Jinn Browser CDP] unsupported ${record.scope} command: ${record.method} (tool=${record.toolName ?? "unknown"}, profile=${record.profileId})`,
    );
    this.host.onUnsupportedCommand?.(record);
  }

  notifyTabCreated(tab: NativeBrowserTab): void {
    if (!this.hasBrowserClientsFor(tab.profileId)) return;
    void (async () => {
      try {
        await waitUntilFirstCommitReady(tab);
        if (tab.webContents.isDestroyed()) return;
        const desc = this.pool.toDescriptor(await this.pool.ensureTabAttached(tab));
        for (const client of this.browserClients) {
          if (client.profileId === tab.profileId && (!client.threadId || client.threadId === tab.threadId)) client.session.notifyTargetAttached(desc);
        }
      } catch {
        // Tab closed before attach completed
      }
    })();
  }

  notifyTabClosed(tabId: string, profileId: string): void {
    const targetId = this.pool.releaseTab(tabId);
    for (const client of this.browserClients) {
      if (client.profileId === profileId) client.session.notifyTargetDetached(targetId, tabId);
    }
    for (const client of Array.from(this.pageClients)) {
      if (client.tabId === tabId) {
        this.pageClients.delete(client);
        try { client.ws.close(); } catch { /* ignore */ }
      }
    }
  }

  dropProfileClients(profileId: string, threadId?: string): void {
    for (const client of Array.from(this.browserClients)) {
      if (client.profileId !== profileId || (threadId && client.threadId !== threadId)) continue;
      this.browserClients.delete(client);
      client.session.close();
      try { client.ws.terminate(); } catch { /* ignore */ }
    }
    this.pool.syncFocusEmulation(profileId);
  }

  async close(): Promise<void> {
    for (const client of Array.from(this.browserClients)) {
      client.session.close();
      try { client.ws.terminate(); } catch { /* ignore */ }
    }
    this.browserClients.clear();
    for (const client of Array.from(this.pageClients)) {
      try { client.ws.terminate(); } catch { /* ignore */ }
    }
    this.pageClients.clear();
    this.pool.disposeAll();
    this.wss?.close();
    this.wss = null;
    const server = this.httpServer;
    this.httpServer = null;
    this.listenPort = 0;
    if (!server) return;
    await new Promise<void>((resolve) => { server.close(() => resolve()); });
  }

  /** `null` for a request without the launch's secret in its path. */
  private parseRoute(rawUrl: string): { readonly scopedProfileId: string | null; readonly threadId?: string; readonly profileId: string; readonly subPath: string } | null {
    const pathname = (rawUrl.split("?")[0] || "/").replace(/\/+$/u, "") || "/";
    if (!pathname.startsWith(`${this.tokenPrefix()}/`)) return null;
    const rest = pathname.slice(this.tokenPrefix().length);
    const match = /^\/p\/([^/]+)(?:\/thread\/([^/]+))?(\/.*)?$/u.exec(rest);
    if (match?.[1]) {
      const id = decodeURIComponent(match[1]);
      return { scopedProfileId: id, profileId: id, threadId: match[2] ? decodeURIComponent(match[2]) : undefined, subPath: (match[3] || "/").replace(/\/+$/u, "") || "/" };
    }
    return { scopedProfileId: null, profileId: this.host.getActiveProfileId(), subPath: rest };
  }

  /** A request that names an origin comes from a web page; Playwright's client names none. */
  private static fromWebPage(req: IncomingMessage): boolean {
    return Boolean(req.headers.origin);
  }

  private async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const route = this.parseRoute(req.url || "/");
    if (!route || ElectronCdpRelay.fromWebPage(req)) {
      res.writeHead(403, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Forbidden" }));
      return;
    }
    const { scopedProfileId, profileId, subPath, threadId } = route;
    const basePrefix = `/p/${encodeURIComponent(profileId)}` + (threadId ? "/thread/" + encodeURIComponent(threadId) : "");
    // The body is built before anything is written, so an error in it is still reported as one.
    const json = (status: number, value: unknown): void => {
      res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(value));
    };
    try {
      if (subPath === "/json/version") {
        json(200, {
          Browser: browserProductString(),
          "Protocol-Version": "1.3",
          "User-Agent": applyAppWideNativeBrowserUserAgent(),
          "V8-Version": process.versions.v8 || "",
          "WebKit-Version": "537.36",
          webSocketDebuggerUrl: `ws://127.0.0.1:${this.listenPort}${this.tokenPrefix()}${basePrefix}/devtools/browser`,
        });
        return;
      }
      if (subPath === "/json/list" || subPath === "/json") {
        const descriptors = scopedProfileId
          // Without a profile in the route, the tabs listed are the active profile's — never every identity's.
          ? await this.pool.listProfileTargets(scopedProfileId, threadId)
          : await this.pool.listProfileTargets(profileId, threadId);
        const list = descriptors.map((d) => ({
          description: "",
          id: d.targetId,
          title: d.title,
          type: "page",
          url: d.url || "about:blank",
          webSocketDebuggerUrl: `ws://127.0.0.1:${this.listenPort}${this.tokenPrefix()}${basePrefix}/devtools/page/${encodeURIComponent(d.targetId)}`,
        }));
        json(200, list);
        return;
      }
      json(404, { error: "Not Found" });
    } catch (error) {
      // Already answered if the failure came after the headers went out.
      if (res.headersSent) { res.end(); return; }
      json(500, { error: error instanceof Error ? error.message : String(error) });
    }
  }

  private async handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, wss: WebSocketServer): Promise<void> {
    const route = this.parseRoute(req.url || "/");
    if (!route || ElectronCdpRelay.fromWebPage(req)) {
      socket.destroy();
      return;
    }
    const { scopedProfileId, profileId, subPath, threadId } = route;
    if (subPath === "/devtools/browser" || subPath.startsWith("/devtools/browser/")) {
      wss.handleUpgrade(req, socket, head, (ws) => { this.attachBrowserClient(profileId, ws, threadId); });
      return;
    }
    const pageMatch = /^\/devtools\/page\/([^/]+)$/u.exec(subPath);
    if (pageMatch?.[1]) {
      const targetId = decodeURIComponent(pageMatch[1]);
      if (scopedProfileId) await this.pool.listProfileTargets(scopedProfileId, threadId);
      else await this.pool.listAllTargets(profileId);
      const binding = this.pool.findAnyBindingByTargetId(targetId);
      if (!binding || (threadId && binding.tab.threadId !== threadId) || (scopedProfileId && binding.tab.profileId !== scopedProfileId)) {
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => { this.attachDirectPageClient(binding, ws); });
      return;
    }
    socket.destroy();
  }

  private attachBrowserClient(profileId: string, ws: WebSocket, threadId?: string): void {
    const session = new BrowserCdpClientSession(
      {
        profileId,
        browserProduct: browserProductString(),
        userAgent: applyAppWideNativeBrowserUserAgent(),
        listTargets: () => this.pool.listProfileTargets(profileId, threadId),
        ensureAtLeastOneTarget: async () => {
          let tabs = this.host.viewHost
            .listTabsForProfile(profileId)
            .filter((t) => (!threadId || t.threadId === threadId) && !t.webContents.isDestroyed() && !isProtectedLightAppTab(t.tabId));
          if (tabs.length === 0) tabs = [await this.host.createTabForProfile(profileId, undefined, threadId)];
          const descriptors: CdpTargetDescriptor[] = [];
          for (const tab of tabs) {
            await waitUntilFirstCommitReady(tab);
            if (!tab.webContents.isDestroyed()) descriptors.push(this.pool.toDescriptor(await this.pool.ensureTabAttached(tab)));
          }
          return descriptors;
        },
        createTarget: async (url) => {
          const tab = await this.host.createTabForProfile(profileId, url && url !== "about:blank" ? url : undefined, threadId);
          await waitUntilFirstCommitReady(tab);
          return this.pool.toDescriptor(await this.pool.ensureTabAttached(tab));
        },
        closeTarget: async (targetId) => {
          const tab = this.pool.findTabByTargetId(profileId, targetId);
          return tab && (!threadId || tab.threadId === threadId) ? this.host.closeTab(tab.tabId) : false;
        },
        activateTarget: async (targetId) => {
          const tab = this.pool.findTabByTargetId(profileId, targetId);
          if (tab && (!threadId || tab.threadId === threadId)) this.host.activateTab(tab.tabId);
        },
        // Electron routes every download through the session's `will-download`, which saves the file itself.
        // The directory and mode Playwright asks for belong to a browser it launched; here they mean nothing.
        setDownloadBehavior: async () => undefined,
        sendToTab: async (tabId, method, params, childSessionId) => {
          const tab = this.host.viewHost.getTab(tabId);
          if (!tab || (threadId && tab.threadId !== threadId) || tab.webContents.isDestroyed()) throw new Error("Target page has been closed");
          const binding = await this.pool.ensureTabAttached(tab);
          const isVisible = tab.visibleInPane || Boolean(tab.popoutWindow && !tab.popoutWindow.isDestroyed());
          return dispatchGuestPageCommand({
            webContents: tab.webContents,
            debuggee: tab.webContents.debugger,
            isVisible,
            method,
            params,
            childSessionId,
            frameSessions: binding.frameSessions,
          });
        },
        printToPdf: async (tabId, params) => {
          const tab = this.host.viewHost.getTab(tabId);
          if (!tab || (threadId && tab.threadId !== threadId) || tab.webContents.isDestroyed()) throw new Error("Target page has been closed");
          return tab.webContents.printToPDF(toElectronPrintOptions(params));
        },
        onPageCommand: (tabId, method, params) => this.driveLog.record(profileId, tabId, method, params),
        onUnsupportedCommand: (event) => this.recordUnsupportedCommand(event),
        sendStorageCommand: async (method, params) => {
          let tabs = this.host.viewHost
            .listTabsForProfile(profileId)
            .filter((t) => (!threadId || t.threadId === threadId) && !t.webContents.isDestroyed() && !isProtectedLightAppTab(t.tabId));
          if (tabs.length === 0) tabs = [await this.host.createTabForProfile(profileId, undefined, threadId)];
          const binding = await this.pool.ensureTabAttached(tabs[0]!);
          const { browserContextId: _ignored, ...rest } = params;
          return binding.tab.webContents.debugger.sendCommand(method, rest);
        },
      },
      (encoded) => { if (ws.readyState === WebSocket.OPEN) ws.send(encoded); },
    );

    const client: ActiveBrowserClient = { profileId, threadId, ws, session };
    this.browserClients.add(client);
    this.pool.syncFocusEmulation(profileId);
    ws.on("message", (data) => session.receive(typeof data === "string" ? data : data.toString("utf8")));
    const cleanup = (): void => {
      if (!this.browserClients.delete(client)) return;
      session.close();
      this.pool.syncFocusEmulation(profileId);
    };
    ws.on("close", cleanup);
    ws.on("error", cleanup);
  }

  private attachDirectPageClient(binding: TabDebuggerBinding, ws: WebSocket): void {
    const client: ActivePageClient = { tabId: binding.tab.tabId, targetId: binding.targetId, ws };
    this.pageClients.add(client);
    ws.on("message", (rawData) => {
      let msg: { readonly id?: number; readonly method?: string; readonly params?: Record<string, unknown> };
      try { msg = JSON.parse(typeof rawData === "string" ? rawData : rawData.toString("utf8")) as typeof msg; } catch { return; }
      if (typeof msg.id !== "number" || typeof msg.method !== "string") return;
      const { id, method } = msg;
      const params = msg.params ?? {};
      this.driveLog.record(binding.tab.profileId, binding.tab.tabId, method, params);
      void (async () => {
        try {
          if (method === "Page.close") {
            this.host.closeTab(binding.tab.tabId);
            if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ id, result: {} }));
            return;
          }
          const active = await this.pool.ensureTabAttached(binding.tab);
          const isVisible = active.tab.visibleInPane || Boolean(active.tab.popoutWindow && !active.tab.popoutWindow.isDestroyed());
          const result = await dispatchGuestPageCommand({
            webContents: active.tab.webContents,
            debuggee: active.tab.webContents.debugger,
            isVisible,
            method,
            params,
            frameSessions: active.frameSessions,
          });
          if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ id, result: result ?? {} }));
        } catch (error) {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ id, error: { code: -32000, message: error instanceof Error ? error.message : String(error) } }));
          }
        }
      })();
    });
    const cleanup = (): void => { this.pageClients.delete(client); };
    ws.on("close", cleanup);
    ws.on("error", cleanup);
  }

  private hasBrowserClientsFor(profileId: string): boolean {
    for (const client of this.browserClients) {
      if (client.profileId === profileId) return true;
    }
    return false;
  }
}
