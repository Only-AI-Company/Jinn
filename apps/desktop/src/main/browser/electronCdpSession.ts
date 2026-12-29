/**
 * Browser-level CDP protocol session state machine bridging `@playwright/mcp` (`connectOverCDP`)
 * onto Electron `WebContentsView` tabs attached via `webContents.debugger`.
 *
 * Implements the exact wire-order and Chromium/Electron invariants required by Playwright 1.66:
 * - `Target.attachedToTarget` emitted BEFORE `Target.setAutoAttach` / `Target.createTarget` replies.
 * - Non-empty `browserContextId` on every page target so Playwright binds pages to its default context.
 * - `Page.getFrameTree` event barrier so early `Page.*`/`Runtime.*` events arrive after Playwright mounts listeners.
 * - One-shot `Runtime.disable` before `Runtime.enable` so existing execution contexts are re-reported.
 * - `runImmediately: true` on Playwright's empty utility-world `Page.addScriptToEvaluateOnNewDocument`.
 * - Full child iframe/worker session multiplexing (`childSessionToTab`).
 * - `Page.printToPDF` answered from Electron's own `webContents.printToPDF()`, drained through the relay's streams.
 */

import { RelayByteStreams } from "./electronPrintToPdf";

export interface CdpTargetDescriptor {
  readonly tabId: string;
  readonly targetId: string;
  readonly url: string;
  readonly title: string;
  readonly browserContextId: string;
}

export interface CdpCommandMessage {
  readonly id: number;
  readonly method: string;
  readonly params?: Readonly<Record<string, unknown>>;
  readonly sessionId?: string;
}

export interface BrowserCdpRelayDelegate {
  readonly profileId: string;
  readonly browserProduct: string;
  readonly userAgent: string;
  readonly listTargets: () => Promise<readonly CdpTargetDescriptor[]>;
  readonly ensureAtLeastOneTarget: () => Promise<readonly CdpTargetDescriptor[]>;
  readonly createTarget: (url: string) => Promise<CdpTargetDescriptor>;
  readonly closeTarget: (targetId: string) => Promise<boolean>;
  readonly activateTarget: (targetId: string) => Promise<void>;
  readonly setDownloadBehavior: (directory: string | null, behavior: string) => Promise<void>;
  readonly sendToTab: (
    tabId: string,
    method: string,
    params: Readonly<Record<string, unknown>>,
    childSessionId?: string,
  ) => Promise<unknown>;
  /** Prints the page of `tabId` to PDF from the CDP `Page.printToPDF` parameters. */
  readonly printToPdf: (tabId: string, params: Readonly<Record<string, unknown>>) => Promise<Buffer>;
  /** Told of each command Playwright sends to a page, as it passes: the record of which tab a call worked on. */
  readonly onPageCommand: (tabId: string, method: string, params: Readonly<Record<string, unknown>>) => void;
  /** Told whenever Playwright sends a CDP command that neither the relay nor Electron's debugger implements. */
  readonly onUnsupportedCommand?: (event: { readonly scope: "browser" | "page"; readonly method: string; readonly profileId: string }) => void;
  readonly sendStorageCommand: (method: string, params: Readonly<Record<string, unknown>>) => Promise<unknown>;
}

const UNSUPPORTED_PAGE_CMD_RE = /wasn't found|not implemented|unknown command|unsupported/iu;

interface PageSessionState {
  readonly sessionId: string;
  readonly tabId: string;
  readonly targetId: string;
  initialized: boolean;
  initPromise: Promise<void> | null;
  releaseInit: (() => void) | null;
  bufferedEvents: string[] | null;
  runtimeReset: Promise<void> | null;
}

const ACKNOWLEDGED_NOOPS = new Set([
  "Target.setDiscoverTargets",
  "Browser.grantPermissions",
  "Browser.resetPermissions",
  "Browser.cancelDownload",
  "Browser.setWindowBounds",
  "Browser.setDockTile",
  "Emulation.setFocusEmulationEnabled",
]);

const INIT_BUFFERED_EVENT_RE = /^(?:(?:Page|Runtime)\.|Target\.(?:attachedToTarget|detachedFromTarget)$)/u;

function isCdpCommand(value: unknown): value is CdpCommandMessage {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { id?: unknown }).id === "number" &&
    typeof (value as { method?: unknown }).method === "string"
  );
}

export class BrowserCdpClientSession {
  private closed = false;
  private autoAttach = false;
  private downloadEventsEnabled = false;
  private seq = 0;
  private readonly browserSessions = new Set<string>();
  private readonly pageSessions = new Map<string, PageSessionState>();
  private readonly primarySessionByTarget = new Map<string, string>();
  private readonly childSessionToTab = new Map<string, string>();
  private readonly relayStreams = new RelayByteStreams();

  constructor(
    private readonly delegate: BrowserCdpRelayDelegate,
    private readonly writeJson: (encoded: string) => void,
  ) {}

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const ps of this.pageSessions.values()) {
      ps.releaseInit?.();
      ps.releaseInit = null;
      ps.bufferedEvents = null;
    }
    this.pageSessions.clear();
    this.primarySessionByTarget.clear();
    this.childSessionToTab.clear();
    this.browserSessions.clear();
    this.relayStreams.dispose();
  }

  /** Announces a newly created tab (e.g. from user click or `target="_blank"`) to an auto-attached Playwright client. */
  notifyTargetAttached(desc: CdpTargetDescriptor): void {
    if (this.closed || !this.autoAttach) return;
    if (this.primarySessionByTarget.has(desc.targetId)) return;
    this.attachAndAnnounce(desc);
  }

  /** Announces that a tab closed so Playwright drops the corresponding Page immediately. */
  notifyTargetDetached(targetId: string, tabId: string): void {
    if (this.closed) return;
    for (const [childId, ownerTabId] of Array.from(this.childSessionToTab.entries())) {
      if (ownerTabId === tabId) this.childSessionToTab.delete(childId);
    }
    for (const [sessionId, ps] of Array.from(this.pageSessions.entries())) {
      if (ps.targetId !== targetId && ps.tabId !== tabId) continue;
      ps.releaseInit?.();
      this.pageSessions.delete(sessionId);
      if (this.primarySessionByTarget.get(ps.targetId) === sessionId) {
        this.primarySessionByTarget.delete(ps.targetId);
      }
      this.emit({ method: "Target.detachedFromTarget", params: { sessionId, targetId: ps.targetId } });
    }
  }

  /** Routes a CDP event coming from a tab's `webContents.debugger` to this Playwright client. */
  handleTabDebuggerEvent(tabId: string, rawMethod: string, params: unknown, childSessionId?: string): void {
    if (this.closed || !this.autoAttach) return;
    let method = rawMethod;
    if (method.startsWith("Page.download")) method = method.replace("Page.", "Browser.");
    if (method.startsWith("Browser.download")) {
      if (this.downloadEventsEnabled) this.emit({ method, params });
      return;
    }

    if (childSessionId) {
      this.childSessionToTab.set(childSessionId, tabId);
      this.emit({ method, params, sessionId: childSessionId });
      return;
    }

    if (method === "Target.attachedToTarget") {
      const p = params as { readonly sessionId?: string } | undefined;
      if (typeof p?.sessionId === "string" && p.sessionId) {
        this.childSessionToTab.set(p.sessionId, tabId);
      }
    } else if (method === "Target.detachedFromTarget") {
      const p = params as { readonly sessionId?: string } | undefined;
      if (typeof p?.sessionId === "string") {
        this.childSessionToTab.delete(p.sessionId);
      }
    }

    for (const ps of this.pageSessions.values()) {
      if (ps.tabId !== tabId) continue;
      this.emitForPageSession(ps, { method, params, sessionId: ps.sessionId });
    }
  }

  receive(raw: string): void {
    if (this.closed) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    if (!isCdpCommand(parsed)) return;
    void this.dispatch(parsed);
  }

  private async dispatch(cmd: CdpCommandMessage): Promise<void> {
    const route = cmd.sessionId === undefined ? {} : { sessionId: cmd.sessionId };
    try {
      if (cmd.sessionId === undefined || this.browserSessions.has(cmd.sessionId)) {
        const result = await this.handleBrowserCommand(cmd);
        this.emit({ id: cmd.id, result: result ?? {}, ...route });
        return;
      }

      const childTabId = this.childSessionToTab.get(cmd.sessionId);
      if (childTabId) {
        try {
          const result = await this.delegate.sendToTab(childTabId, cmd.method, cmd.params ?? {}, cmd.sessionId);
          this.emit({ id: cmd.id, result: result ?? {}, ...route });
        } catch (error) {
          this.noteIfUnsupportedPageCommand(cmd.method, error);
          throw error;
        }
        return;
      }

      const ps = this.pageSessions.get(cmd.sessionId);
      if (!ps) {
        this.emit({ id: cmd.id, error: { code: -32001, message: `Unknown CDP session: ${cmd.sessionId}` }, ...route });
        return;
      }

      await this.handlePageSessionCommand(ps, cmd, route);
    } catch (error) {
      this.emit({
        id: cmd.id,
        error: { code: -32000, message: error instanceof Error ? error.message : String(error) },
        ...route,
      });
    }
  }

  private async handleBrowserCommand(cmd: CdpCommandMessage): Promise<unknown> {
    if (ACKNOWLEDGED_NOOPS.has(cmd.method)) return {};
    const params = cmd.params ?? {};
    switch (cmd.method) {
      case "Browser.getVersion":
        return {
          protocolVersion: "1.3",
          product: this.delegate.browserProduct,
          revision: "",
          userAgent: this.delegate.userAgent,
          jsVersion: "",
        };
      case "Browser.getWindowForTarget":
        return {
          windowId: 1,
          bounds: { left: 0, top: 0, width: 1280, height: 820, windowState: "normal" },
        };
      case "Browser.getWindowBounds":
        return { bounds: { left: 0, top: 0, width: 1280, height: 820, windowState: "normal" } };
      case "Browser.setDownloadBehavior": {
        const behavior = typeof params.behavior === "string" ? params.behavior : "default";
        const directory = behavior !== "deny" && typeof params.downloadPath === "string" ? params.downloadPath : null;
        this.downloadEventsEnabled = params.eventsEnabled === true;
        await this.delegate.setDownloadBehavior(directory, behavior);
        return {};
      }
      case "Target.getBrowserContexts":
        return { browserContextIds: [] };
      case "Target.getTargetInfo": {
        const requested = typeof params.targetId === "string" ? params.targetId : "";
        if (requested && requested !== "browser") {
          const found = (await this.delegate.listTargets()).find((t) => t.targetId === requested);
          if (found) return { targetInfo: this.toTargetInfo(found) };
        }
        return {
          targetInfo: { targetId: "browser", type: "browser", title: "", url: "", attached: true, canAccessOpener: false },
        };
      }
      case "Target.getTargets": {
        const targets = await this.delegate.listTargets();
        return { targetInfos: targets.map((t) => this.toTargetInfo(t)) };
      }
      case "Target.attachToBrowserTarget": {
        const sessionId = `jinn-browser-${++this.seq}`;
        this.browserSessions.add(sessionId);
        return { sessionId };
      }
      case "Target.setAutoAttach": {
        const enable = params.autoAttach !== false;
        this.autoAttach = enable;
        if (!enable) return {};
        const targets = await this.delegate.ensureAtLeastOneTarget();
        for (const desc of targets) {
          if (!this.primarySessionByTarget.has(desc.targetId)) {
            this.attachAndAnnounce(desc);
          }
        }
        return {};
      }
      case "Target.createTarget": {
        const rawUrl = typeof params.url === "string" ? params.url : "about:blank";
        const created = await this.delegate.createTarget(rawUrl);
        if (this.autoAttach && !this.primarySessionByTarget.has(created.targetId)) {
          this.attachAndAnnounce(created);
        }
        return { targetId: created.targetId };
      }
      case "Target.closeTarget": {
        const targetId = typeof params.targetId === "string" ? params.targetId : "";
        const closed = targetId ? await this.delegate.closeTarget(targetId) : false;
        return { success: closed };
      }
      case "Target.activateTarget": {
        const targetId = typeof params.targetId === "string" ? params.targetId : "";
        if (targetId) await this.delegate.activateTarget(targetId);
        return {};
      }
      case "Target.attachToTarget": {
        const targetId = typeof params.targetId === "string" ? params.targetId : "";
        const found = (await this.delegate.listTargets()).find((t) => t.targetId === targetId);
        if (!found) throw new Error(`Target not found: ${targetId}`);
        const ps = this.createPageSession(found);
        this.emit({
          method: "Target.attachedToTarget",
          params: { sessionId: ps.sessionId, targetInfo: this.toTargetInfo(found), waitingForDebugger: false },
        });
        return { sessionId: ps.sessionId };
      }
      case "Target.detachFromTarget": {
        const sessionId = typeof params.sessionId === "string" ? params.sessionId : "";
        if (sessionId) {
          this.browserSessions.delete(sessionId);
          const ps = this.pageSessions.get(sessionId);
          if (ps) {
            this.pageSessions.delete(sessionId);
            if (this.primarySessionByTarget.get(ps.targetId) === sessionId) {
              this.primarySessionByTarget.delete(ps.targetId);
            }
          }
        }
        return {};
      }
      case "Storage.getCookies":
      case "Storage.setCookies":
      case "Storage.clearCookies":
        return this.delegate.sendStorageCommand(cmd.method, params);
      default:
        this.delegate.onUnsupportedCommand?.({ scope: "browser", method: cmd.method, profileId: this.delegate.profileId });
        throw new Error(`Unsupported browser CDP command: ${cmd.method}`);
    }
  }

  private async handlePageSessionCommand(
    ps: PageSessionState,
    cmd: CdpCommandMessage,
    route: Record<string, unknown>,
  ): Promise<void> {
    const initializesPage = !ps.initialized && ps.initPromise === null && cmd.method === "Page.getFrameTree";
    if (initializesPage) {
      ps.bufferedEvents = [];
      ps.initPromise = new Promise<void>((resolve) => {
        ps.releaseInit = resolve;
      });
    } else if (ps.initPromise !== null && cmd.method !== "Inspector.enable") {
      await ps.initPromise;
      if (this.closed || !this.pageSessions.has(ps.sessionId)) {
        throw new Error("Page session closed during initialization.");
      }
    }

    const releaseInit = (flush: boolean): void => {
      if (!initializesPage) return;
      const pending = flush ? (ps.bufferedEvents ?? []) : [];
      ps.initialized = flush;
      ps.bufferedEvents = null;
      ps.initPromise = null;
      const done = ps.releaseInit;
      ps.releaseInit = null;
      for (const encoded of pending) {
        if (!this.closed) this.writeJson(encoded);
      }
      done?.();
    };

    try {
      let result: unknown;
      const params = cmd.params ?? {};
      this.delegate.onPageCommand(ps.tabId, cmd.method, params);
      if (cmd.method === "Runtime.runIfWaitingForDebugger" || cmd.method === "Emulation.setFocusEmulationEnabled") {
        result = {};
      } else if (cmd.method === "Browser.getWindowForTarget") {
        result = { windowId: 1, bounds: { left: 0, top: 0, width: 1280, height: 820, windowState: "normal" } };
      } else if (cmd.method === "Browser.setWindowBounds") {
        result = {};
      } else if (cmd.method === "Page.close") {
        await this.delegate.closeTarget(ps.targetId);
        result = {};
      } else if (cmd.method === "Page.bringToFront") {
        await this.delegate.activateTarget(ps.targetId);
        result = {};
      } else if (cmd.method === "Page.printToPDF") {
        result = await this.printToPdf(ps, params);
      } else if (cmd.method === "IO.read") {
        result = this.relayStreams.read(params.handle);
      } else if (cmd.method === "IO.close") {
        this.relayStreams.close(params.handle);
        result = {};
      } else if (
        cmd.method === "Page.addScriptToEvaluateOnNewDocument" &&
        params.source === "" &&
        typeof params.worldName === "string"
      ) {
        result = await this.delegate.sendToTab(ps.tabId, cmd.method, { ...params, runImmediately: true });
      } else if (cmd.method === "Runtime.enable") {
        ps.runtimeReset ??= this.delegate
          .sendToTab(ps.tabId, "Runtime.disable", {})
          .then(() => undefined, () => undefined);
        await ps.runtimeReset;
        result = await this.delegate.sendToTab(ps.tabId, cmd.method, params);
      } else {
        result = await this.delegate.sendToTab(ps.tabId, cmd.method, params);
      }

      this.emit({ id: cmd.id, result: result ?? {}, ...route });
      releaseInit(true);
    } catch (error) {
      this.noteIfUnsupportedPageCommand(cmd.method, error);
      releaseInit(false);
      throw error;
    }
  }

  private noteIfUnsupportedPageCommand(method: string, error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    if (UNSUPPORTED_PAGE_CMD_RE.test(message)) {
      this.delegate.onUnsupportedCommand?.({ scope: "page", method, profileId: this.delegate.profileId });
    }
  }

  /** Chrome hands the PDF back as a stream; without `transferMode` it is inline base64. */
  private async printToPdf(ps: PageSessionState, params: Readonly<Record<string, unknown>>): Promise<Record<string, unknown>> {
    const pdf = await this.delegate.printToPdf(ps.tabId, params);
    if (params.transferMode === "ReturnAsStream") return { stream: this.relayStreams.put(pdf) };
    return { data: pdf.toString("base64") };
  }

  private createPageSession(desc: CdpTargetDescriptor): PageSessionState {
    const sessionId = `jinn-pg-${++this.seq}`;
    const state: PageSessionState = {
      sessionId,
      tabId: desc.tabId,
      targetId: desc.targetId,
      initialized: false,
      initPromise: null,
      releaseInit: null,
      bufferedEvents: null,
      runtimeReset: null,
    };
    this.pageSessions.set(sessionId, state);
    return state;
  }

  private attachAndAnnounce(desc: CdpTargetDescriptor): void {
    const ps = this.createPageSession(desc);
    this.primarySessionByTarget.set(desc.targetId, ps.sessionId);
    this.emit({
      method: "Target.attachedToTarget",
      params: { sessionId: ps.sessionId, targetInfo: this.toTargetInfo(desc), waitingForDebugger: false },
    });
  }

  private toTargetInfo(desc: CdpTargetDescriptor): Record<string, unknown> {
    return {
      targetId: desc.targetId,
      type: "page",
      title: desc.title,
      url: desc.url || "about:blank",
      attached: true,
      canAccessOpener: false,
      browserContextId: desc.browserContextId,
    };
  }

  private emitForPageSession(ps: PageSessionState, message: Record<string, unknown>): void {
    if (this.closed) return;
    const encoded = JSON.stringify(message);
    if (
      ps.bufferedEvents !== null &&
      typeof message.method === "string" &&
      INIT_BUFFERED_EVENT_RE.test(message.method)
    ) {
      ps.bufferedEvents.push(encoded);
      return;
    }
    this.writeJson(encoded);
  }

  private emit(message: Record<string, unknown>): void {
    if (this.closed) return;
    this.writeJson(JSON.stringify(message));
  }
}
