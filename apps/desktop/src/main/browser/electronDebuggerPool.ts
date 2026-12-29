import type { ElectronBrowserViewHost, NativeBrowserTab } from "./electronBrowserView";
import type { CdpTargetDescriptor } from "./electronCdpSession";

export interface TabDebuggerBinding {
  readonly tab: NativeBrowserTab;
  readonly targetId: string;
  attached: boolean;
  focusEmulated: boolean;
  readonly frameSessions: Map<string, string>;
  readonly onMessage: (event: Electron.Event, method: string, params: unknown, sessionId: string) => void;
  readonly onDetach: () => void;
}

export interface DebuggerPoolCallbacks {
  readonly viewHost: ElectronBrowserViewHost;
  readonly isFocusDesiredForProfile: (profileId: string) => boolean;
  readonly onTabDebuggerEvent: (
    tab: NativeBrowserTab,
    method: string,
    params: unknown,
    childSessionId?: string,
  ) => void;
}

export function browserContextIdFor(profileId: string): string {
  return `jinn-ctx-${profileId}`;
}

export function waitUntilFirstCommitReady(tab: NativeBrowserTab, timeoutMs = 3_000): Promise<void> {
  const wc = tab.webContents;
  if (wc.isDestroyed() || !wc.isLoadingMainFrame()) return Promise.resolve();
  return new Promise<void>((resolve) => {
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      wc.off("dom-ready", finish);
      wc.off("did-stop-loading", finish);
      wc.off("did-fail-load", onFail);
      wc.off("destroyed", finish);
      resolve();
    };
    const onFail = (_e: Electron.Event, code: number, _d: string, _u: string, isMain: boolean): void => {
      if (isMain && code !== -3) finish();
    };
    const timer = setTimeout(finish, timeoutMs);
    wc.on("dom-ready", finish);
    wc.on("did-stop-loading", finish);
    wc.on("did-fail-load", onFail);
    wc.on("destroyed", finish);
  });
}

/**
 * Manages the single Electron `webContents.debugger` attachment per browser tab, tracking
 * real Chromium `targetId`s, cross-site iframe sessions, focus emulation, and download GUIDs.
 */
/** Dedicated fullscreen light-app stage tabs must never be exposed to or navigated by Playwright MCP. */
export function isProtectedLightAppTab(tabId: string): boolean {
  return tabId.startsWith("light-app:");
}

export class ElectronDebuggerPool {
  private readonly bindings = new Map<string, TabDebuggerBinding>();
  private readonly attaching = new Map<string, Promise<TabDebuggerBinding>>();

  constructor(private readonly cb: DebuggerPoolCallbacks) {}

  getBinding(tabId: string): TabDebuggerBinding | undefined {
    return this.bindings.get(tabId);
  }

  getTargetIdForTab(tabId: string): string | null {
    return this.bindings.get(tabId)?.targetId ?? null;
  }

  findTabByTargetId(profileId: string, targetId: string): NativeBrowserTab | undefined {
    for (const binding of this.bindings.values()) {
      if (binding.targetId === targetId && binding.tab.profileId === profileId) return binding.tab;
    }
    return undefined;
  }

  findAnyBindingByTargetId(targetId: string): TabDebuggerBinding | undefined {
    for (const binding of this.bindings.values()) {
      if (binding.targetId === targetId && !binding.tab.webContents.isDestroyed()) return binding;
    }
    return undefined;
  }

  syncFocusEmulation(profileId: string): void {
    const enabled = this.cb.isFocusDesiredForProfile(profileId);
    for (const binding of this.bindings.values()) {
      if (binding.tab.profileId === profileId) this.applyFocusEmulation(binding, enabled);
    }
  }

  async listProfileTargets(profileId: string, threadId?: string): Promise<readonly CdpTargetDescriptor[]> {
    const tabs = this.cb.viewHost
      .listTabsForProfile(profileId)
      .filter((t) => (!threadId || t.threadId === threadId) && !t.webContents.isDestroyed() && !isProtectedLightAppTab(t.tabId));
    return this.describeTabs(tabs);
  }

  async listAllTargets(preferredProfileId?: string): Promise<readonly CdpTargetDescriptor[]> {
    const tabs = this.cb.viewHost
      .listTabs()
      .filter((t) => !t.webContents.isDestroyed() && !isProtectedLightAppTab(t.tabId));
    const ordered = preferredProfileId
      ? [
          ...tabs.filter((t) => t.profileId === preferredProfileId),
          ...tabs.filter((t) => t.profileId !== preferredProfileId),
        ]
      : tabs;
    return this.describeTabs(ordered);
  }

  toDescriptor(binding: TabDebuggerBinding): CdpTargetDescriptor {
    const wc = binding.tab.webContents;
    return {
      tabId: binding.tab.tabId,
      targetId: binding.targetId,
      url: wc.isDestroyed() ? binding.tab.url : wc.getURL() || binding.tab.url || "about:blank",
      title: wc.isDestroyed() ? binding.tab.title : wc.getTitle() || binding.tab.title,
      browserContextId: browserContextIdFor(binding.tab.profileId),
    };
  }

  ensureTabAttached(tab: NativeBrowserTab): Promise<TabDebuggerBinding> {
    const existing = this.bindings.get(tab.tabId);
    if (existing && existing.attached && !tab.webContents.isDestroyed() && tab.webContents.debugger.isAttached()) {
      return Promise.resolve(existing);
    }
    const inFlight = this.attaching.get(tab.tabId);
    if (inFlight) return inFlight;

    const promise = (async (): Promise<TabDebuggerBinding> => {
      const wc = tab.webContents;
      if (wc.isDestroyed()) throw new Error("Target page has been closed");
      if (!wc.getURL() && !wc.isLoadingMainFrame()) {
        await wc.loadURL("about:blank").catch(() => undefined);
      }
      if (wc.isDestroyed()) throw new Error("Target page has been closed");
      if (existing) this.cleanupBinding(existing);
      if (!wc.debugger.isAttached()) wc.debugger.attach("1.3");
      const info = (await wc.debugger.sendCommand("Target.getTargetInfo")) as {
        readonly targetInfo?: { readonly targetId?: string };
      };
      const targetId = info.targetInfo?.targetId || tab.tabId;
      const frameSessions = new Map<string, string>();

      const binding: TabDebuggerBinding = {
        tab,
        targetId,
        attached: true,
        focusEmulated: false,
        frameSessions,
        onMessage: (_event, method, params, sessionId) => {
          if (method === "Target.attachedToTarget") {
            const p = params as {
              readonly sessionId?: string;
              readonly targetInfo?: { readonly targetId?: string; readonly type?: string };
            };
            if (p.targetInfo?.type === "iframe" && p.targetInfo.targetId && p.sessionId) {
              binding.frameSessions.set(p.targetInfo.targetId, p.sessionId);
            }
          } else if (method === "Target.detachedFromTarget") {
            const p = params as { readonly sessionId?: string };
            if (p.sessionId) {
              for (const [frameId, sid] of Array.from(binding.frameSessions.entries())) {
                if (sid === p.sessionId) binding.frameSessions.delete(frameId);
              }
            }
          }
          this.cb.onTabDebuggerEvent(tab, method, params, sessionId || undefined);
        },
        onDetach: () => {
          binding.attached = false;
          binding.focusEmulated = false;
          binding.frameSessions.clear();
          if (!wc.isDestroyed()) {
            wc.once("devtools-closed", () => {
              if (!wc.isDestroyed() && this.cb.viewHost.getTab(tab.tabId) === tab) {
                void this.ensureTabAttached(tab).catch(() => undefined);
              }
            });
          }
        },
      };

      wc.debugger.on("message", binding.onMessage);
      wc.debugger.on("detach", binding.onDetach);
      this.bindings.set(tab.tabId, binding);
      this.applyFocusEmulation(binding, this.cb.isFocusDesiredForProfile(tab.profileId));
      return binding;
    })().finally(() => {
      this.attaching.delete(tab.tabId);
    });

    this.attaching.set(tab.tabId, promise);
    return promise;
  }

  releaseTab(tabId: string): string {
    const binding = this.bindings.get(tabId);
    const targetId = binding?.targetId ?? tabId;
    if (binding) this.cleanupBinding(binding);
    return targetId;
  }

  disposeAll(): void {
    for (const binding of Array.from(this.bindings.values())) this.cleanupBinding(binding);
    this.bindings.clear();
  }

  private async describeTabs(tabs: readonly NativeBrowserTab[]): Promise<readonly CdpTargetDescriptor[]> {
    const out: CdpTargetDescriptor[] = [];
    for (const tab of tabs) {
      try {
        out.push(this.toDescriptor(await this.ensureTabAttached(tab)));
      } catch {
        // Tab closed concurrently
      }
    }
    return out;
  }

  private applyFocusEmulation(binding: TabDebuggerBinding, enabled: boolean): void {
    if (!binding.attached || binding.tab.webContents.isDestroyed() || binding.focusEmulated === enabled) return;
    binding.focusEmulated = enabled;
    void binding.tab.webContents.debugger
      .sendCommand("Emulation.setFocusEmulationEnabled", { enabled })
      .catch(() => undefined);
  }

  private cleanupBinding(binding: TabDebuggerBinding): void {
    this.bindings.delete(binding.tab.tabId);
    binding.attached = false;
    binding.frameSessions.clear();
    const wc = binding.tab.webContents;
    if (!wc.isDestroyed()) {
      wc.debugger.off("message", binding.onMessage);
      wc.debugger.off("detach", binding.onDetach);
      if (wc.debugger.isAttached()) {
        try { wc.debugger.detach(); } catch { /* ignore */ }
      }
    }
  }
}
