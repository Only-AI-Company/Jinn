import { dirname, join } from "node:path";
import { newId } from "@shared/ids";
import { shell, type BrowserWindow } from "electron";
import { isLightAppTabId, type BrowserIdentitySnapshot, type BrowserProfileUpsertInput, type BrowserProfileView, type BrowserSiteUpsertInput, type ChromeSyncOptions, type ChromeSyncResult } from "@shared/browser";
import type { BlobStore } from "../storage/blobStore";
import type { BrowserAlwaysAskRule, BrowserStepFacts } from "@jinn/host-sdk";
import type { BrowserProfileConfig } from "@shared/domain";
import type { BrowserActivePageSummary, BrowserHandoffResult, BrowserIdentitySwitchResult, BrowserSiteBindResult, HostBrowserState } from "@shared/hostBridge";
import type { BrowserLiveState, BrowserManualInput, BrowserPreviewFrame, BrowserViewportRect } from "@shared/ipc";
import type { PiLoadedMcpServerEntry } from "../pi/mcpConfigLoader";
import { BrowserControlGate } from "./browserControlGate";
import { BrowserHandoffs, type HandoffExpired, type HandoffOutcome, type HandoffRequested } from "./browserHandoff";
import { BrowserAlwaysAskStore } from "./browserAlwaysAsk";
import { BrowserArtifacts, openSavedArtifact, profileArtifactDir, RecentArtifacts, revealSavedArtifact } from "./browserArtifacts";
import { BrowserRunMetricsRecorder } from "./browserRunMetrics";
import { BrowserIdentityStore, type AutoBoundSiteReceipt } from "./browserIdentityStore";
import * as ops from "./browserManagerOps";
import { BrowserSessionContexts } from "./browserSessionLock";
import { BrowserToolCalls } from "./browserToolCalls";
import * as tabSync from "./browserTabSync";
import type { BrowserDownloadReceipt } from "./browserTabSync";
import { ElectronBrowserSessionRegistry } from "./electronBrowserSessions";
import { ElectronBrowserViewHost, type NativeBrowserTab } from "./electronBrowserView";
import { ElectronCdpRelay } from "./electronCdpRelay";
import { PlaywrightMcpHost } from "./playwrightMcpServer";
import { ChromeProfileManager } from "./chromeProfileManager";
import { ChromeProfileRuntime } from "./chromeBrowserRuntime";
import { browserSessionKey, type BrowserRuntimeMode, type BrowserToolRuntime } from "./browserRuntime";
import type { BrowserTabLike } from "./browserTabTypes";
import type { BrowserRuntimeState } from "@shared/ipc";

/** Browser Orchestrator: Electron embedded view + relay (legacy) or real Chrome profiles + official `@playwright/mcp`. */
export class DualProfileBrowserManager {
  private readonly sessions: ElectronBrowserSessionRegistry;
  private readonly viewHost: ElectronBrowserViewHost;
  private readonly cdpRelay: ElectronCdpRelay;
  private readonly runtimeMode: BrowserRuntimeMode;
  private readonly chromeProfileManager: ChromeProfileManager | null = null;
  private readonly chromeRuntime: ChromeProfileRuntime | null = null;
  private readonly toolRuntime: BrowserToolRuntime;
  private readonly loginTransitions = new Map<string, Promise<void>>();
  /** Window launch work in flight per identity; hand-back waits so it never races a half-open window. */
  private readonly loginWindowStarts = new Map<string, Promise<void>>();
  /** A real-Chrome handoff still opening its login window; hand-back waits until the wait is registered. */
  private readonly handoffSetups = new Map<string, Promise<void>>();
  /** Where a login window was opened and which workbench tab it belongs to, for restoring after login. */
  private readonly loginWindowStartUrls = new Map<string, string>();
  private readonly loginWindowOwners = new Map<string, string>();
  private readonly loginWindowTabIds = new Map<string, string>();
  private mcpHost: PlaywrightMcpHost | null = null;
  private readonly controlGate: BrowserControlGate;
  private readonly handoffs = new BrowserHandoffs();
  private readonly stateListeners = new Set<(state: BrowserLiveState) => void>();
  private activeProfileId: string;
  private readonly sessionContexts = new BrowserSessionContexts();
  private readonly toolCalls: BrowserToolCalls;
  private readonly tabOwners = new WeakMap<BrowserTabLike, string | null>();
  private readonly switchingThreads = new Map<string, string>();
  /** UI-active tab may be a light-app view; browser operations only use activeBrowserTabId/map. */
  private activeTabId: string | null = null;
  private activeBrowserTabId: string | null = null;
  private readonly activeBrowserTabByProfile = new Map<string, string>();
  private readonly userControlProfiles = new Set<string>();
  private readonly inlineOwners = new Map<string, string>();
  private readonly inlineControlProfiles = new Set<string>();
  private readonly inlineControlPendingProfiles = new Set<string>();
  private readonly userControlReasons = new Map<string, string>();
  private readonly manualLoginProfiles = new Set<string>();
  private readonly userDataDir: string;
  private lastDownload: BrowserDownloadReceipt | null = null;
  private readonly recentArtifacts = new RecentArtifacts();
  private lastAutoBoundSite: AutoBoundSiteReceipt | null = null;
  private lastError: string | null = null;
  private readonly lastErrorByProfile = new Map<string, string>();
  private readonly processExitNotices = new Map<string, string>();
  private readonly artifacts: BrowserArtifacts;
  private readonly metrics = new BrowserRunMetricsRecorder();
  private readonly outputDir: string;
  private readonly alwaysAsk: BrowserAlwaysAskStore;

  constructor(
    private readonly identityStore: BrowserIdentityStore,
    storageRootDir: string,
    spillText?: BlobStore["spillText"],
    runtimeOptions: { readonly runtime?: BrowserRuntimeMode; readonly chromePath?: string } = {},
  ) {
    this.runtimeMode = runtimeOptions.runtime ?? "electron-legacy";
    this.controlGate = new BrowserControlGate(
      (profileId, threadId) => this.isProfileControlled(profileId, threadId),
    );
    this.activeProfileId = this.identityStore.snapshot().defaultProfileId;
    this.userDataDir = dirname(storageRootDir);
    // One directory per day under `artifacts/`; the tools' own saves land in the day this run started.
    this.artifacts = new BrowserArtifacts(join(storageRootDir, "artifacts"));
    this.outputDir = this.artifacts.dirFor();
    this.alwaysAsk = new BrowserAlwaysAskStore(join(storageRootDir, "browser-always-ask.json"));
    this.sessions = new ElectronBrowserSessionRegistry({
      userDataDir: this.userDataDir,
      // A download is dated by the day it arrives, not the day the app started.
      outputDir: scope => scope ? profileArtifactDir(this.artifacts.dirFor(), scope) : this.artifacts.dirFor(),
      downloadScope: contents => {
        const tab = this.viewHost.listTabs().find(t => t.webContents === contents);
        return tab && browserSessionKey(tab.profileId, tab.threadId);
      },
      onDownloadStarted: (fileName, savePath, scope) => this.toolCalls.downloadStarted(savePath, fileName, scope),
      onDownloadFinished: (receipt, savePath, scope) => {
        if (receipt) this.lastDownload = receipt;
        if (receipt) this.recentArtifacts.note(receipt.savePath);
        this.toolCalls.downloadFinished(receipt, savePath, scope);
        this.emitState();
      },
    });
    this.viewHost = new ElectronBrowserViewHost({
      sessions: this.sessions,
      onTabChanged: () => this.emitState(),
      onTabCreated: (tab) => { this.cdpRelay.notifyTabCreated(tab); this.emitState(); },
      onTabClosed: (tabId, profileId) => {
        this.cdpRelay.notifyTabClosed(tabId, profileId);
        this.handleTabClosed(tabId, profileId);
        this.emitState();
      },
      onTabNavigated: () => undefined,
      onTabCrashed: (tab) => this.toolCalls.pageCrashed(tab.profileId, tab.threadId),
      onPopupClosed: () => undefined,
      onPopoutClosed: () => this.emitState(),
      onNewTabFromLink: (profileId, url, foreground, threadId) => {
        const profile = tabSync.resolveProfileOrDefault(this.identityStore, profileId);
        const tab = this.viewHost.createTab(newId("chrome"), profile, threadId);
        if (foreground) this.activateTab(tab.tabId);
        void this.viewHost.navigateTab(tab.tabId, url).catch(() => undefined);
      },
    });
    this.cdpRelay = new ElectronCdpRelay({
      viewHost: this.viewHost,
      getActiveProfileId: () => this.activeProfileId,
      createTabForProfile: async (profileId, url, threadId) => this.createAgentManagedTab(profileId, url, threadId),
      activateTab: (tabId) => {
        const tab = this.viewHost.getTab(tabId);
        if (!tab) return;
        this.activeProfileId = tab.profileId;
        this.activateTab(tab.tabId);
        this.emitState();
      },
      closeTab: (tabId) => this.viewHost.closeTab(tabId),
    });
    if (this.runtimeMode === "chrome-profile") {
      const manager = new ChromeProfileManager({
        userDataDir: dirname(storageRootDir),
        ...(runtimeOptions.chromePath?.trim() ? { chromePath: runtimeOptions.chromePath.trim() } : {}),
        onStateChanged: () => this.emitState(),
        onProcessExit: (identityId, mode, exit) => {
          if (exit.expected) return;
          if (mode === "headless") {
            this.chromeRuntime?.handleProcessExit(identityId);
            this.toolCalls.pageCrashed(identityId);
            void this.mcpHost?.evictProfileBackend(identityId).catch(() => undefined);
            this.inlineOwners.delete(identityId);
            const inlinePending = this.inlineControlPendingProfiles.delete(identityId);
            if (this.inlineControlProfiles.delete(identityId) || inlinePending) {
              this.userControlProfiles.delete(identityId);
              this.userControlReasons.delete(identityId);
              this.syncControlGate();
            }
            const exitDetail = exit.signal ? `signal=${exit.signal}` : `exitCode=${exit.code ?? "unknown"}`;
            console.warn("[Jinn Browser] Unexpected Chrome exit", { identityId, mode, code: exit.code, signal: exit.signal });
            const message =
              `独立 Chrome 无窗口进程意外退出（可能崩溃或被关闭；${exitDetail}）。页面标签已清理；再次打开网页或让 Agent 重试会自动重启同一个身份的 Chrome。`;
            this.processExitNotices.set(identityId, message);
            this.setProfileError(identityId, message);
          } else if (mode === "login") {
            this.handleUnexpectedLoginExit(identityId);
          }
          this.emitState();
        },
      });
      this.chromeProfileManager = manager;
      this.chromeRuntime = new ChromeProfileRuntime({
        profileManager: manager,
        canReuseBlank: tab => !this.tabOwners.get(tab),
        outputDir: (profileId) => profileArtifactDir(this.artifacts.dirFor(), profileId),
        onChanged: () => this.emitState(),
        onDownloadStarted: (fileName, savePath, profileId) => this.toolCalls.downloadStarted(savePath, fileName, profileId),
        onDownloadFinished: (receipt, savePath, profileId) => {
          if (receipt) this.lastDownload = receipt;
          if (receipt) this.recentArtifacts.note(receipt.savePath);
          this.toolCalls.downloadFinished(receipt, savePath, profileId);
          this.emitState();
        },
      });
    }
    this.toolRuntime = this.createToolRuntime();
    this.controlGate.onChanged(() => this.emitState());
    this.toolCalls = new BrowserToolCalls({
      identityStore: this.identityStore,
      runtime: this.toolRuntime,
      controlGate: this.controlGate,
      sessionContexts: this.sessionContexts,
      outputDir: this.outputDir,
      profileOutputDir: scope => profileArtifactDir(this.outputDir, scope),
      mcpHost: () => this.mcpHost,
      currentRouting: (threadId) => {
        const profileId = this.profileForThread(threadId);
        return {
          activeProfileId: this.activeProfileId,
          activeTabId: this.activeForThread(profileId, threadId),
          threadId,
        };
      },
      onProfileChanged: (profileId) => {
        if (!this.chromeRuntime || !this.controlGate.isUserInControl()) this.activeProfileId = profileId;
        this.emitState();
      },
      onActivity: ({ focusedTabId, savedFile }) => {
        if (focusedTabId) {
          const focused = this.allTabs().find((tab) => tab.tabId === focusedTabId);
          if (this.chromeRuntime && focused && this.controlGate.isUserInControl()) {
            this.activeBrowserTabByProfile.set(browserSessionKey(focused.profileId, focused.threadId), focusedTabId);
          } else {
            this.activateTab(focusedTabId);
          }
          if (this.chromeRuntime && focused) {
            void this.chromeRuntime.syncActiveTabNavigationHistory(focused.profileId, focusedTabId).catch(() => undefined);
          }
        }
        if (savedFile && (savedFile.savePath !== this.lastDownload?.savePath || savedFile.at !== this.lastDownload?.at)) {
          this.lastDownload = savedFile;
        }
        if (savedFile) this.recentArtifacts.note(savedFile.savePath);
        this.emitState();
      },
      spillText,
      metrics: this.metrics,
    });
  }

  attachMainWindow(window: BrowserWindow | null): void { this.viewHost.attachMainWindow(window); }

  /** The directory this run saves into: what the page tools' own files go to. */
  artifactsDir(): string { return this.outputDir; }

  /**
   * The browser's account of the run in `threadId`, as JSON, taken once: '' when it did nothing.
   * `since` bounds the CDP commands that had no handler to the run's own window.
   */
  takeRunMetrics(threadId: string, since?: string): string {
    const unsupportedCommands = since
      ? this.cdpRelay.unsupportedCommands().filter((event) => event.at >= since).length
      : this.cdpRelay.unsupportedCommands().length;
    return this.metrics.takeJson(threadId, { unsupportedCommands });
  }

  /** A scope request was made in the run of `threadId`. */
  noteScopeRequest(threadId: string | undefined): void { this.metrics.noteScopeRequest(threadId); }

  openArtifact(path: string): Promise<void> {
    return openSavedArtifact(this.artifacts.root(), path, shell);
  }

  revealArtifact(path: string): Promise<void> {
    revealSavedArtifact(this.artifacts.root(), path, shell);
    return Promise.resolve();
  }

  async reconcileOnStartup(): Promise<void> {
    this.artifacts.sweep(new Date(), this.outputDir);
    if (this.chromeProfileManager) await this.chromeProfileManager.reapOrphansOnStartup();
    else {
      try {
        await new ChromeProfileManager({ userDataDir: this.userDataDir }).reapOrphansOnStartup();
      } catch (error) {
        console.warn("[browser] 启动时清理旧版运行时残留的 Chrome 进程或临时配置失败，已继续启动：", error);
      }
    }
    await ops.reconcileBrowserIdentitiesOnStartup(this.identityStore);
    const snap = this.identityStore.snapshot();
    if (!snap.profiles.some((p) => p.id === this.activeProfileId)) this.activeProfileId = snap.defaultProfileId;
    this.emitState();
  }

  async startMcpBridge(): Promise<void> {
    if (this.mcpHost) return;
    const defaultEndpoint = this.runtimeMode === "chrome-profile" ? "" : await this.cdpRelay.start();
    const host = new PlaywrightMcpHost(defaultEndpoint, this.outputDir, this.toolCalls.intercept,
      scope => profileArtifactDir(this.outputDir, scope));
    await host.start(); this.mcpHost = host; this.emitState();
  }

  getBuiltinMcpEntry(): PiLoadedMcpServerEntry | null { return this.mcpHost ? this.mcpHost.toPiMcpEntry() : null; }
  getCdpEndpoint(): string | null {
    if (this.chromeRuntime) return this.chromeRuntime.getCdpHttpUrl(this.activeProfileId);
    try { return this.cdpRelay.rootEndpoint(); } catch { return null; }
  }
  getLiveState(): BrowserLiveState { return this.buildState(); }
  onHandoffRequested(listener: (payload: HandoffRequested) => void): () => void { return this.handoffs.onRequested(listener); }
  onHandoffExpired(listener: (payload: HandoffExpired) => void): () => void { return this.handoffs.onExpired(listener); }
  onStateChanged(listener: (state: BrowserLiveState) => void): () => void {
    this.stateListeners.add(listener); listener(this.buildState());
    return () => { this.stateListeners.delete(listener); };
  }
  /** For the browser package, as it judges a call: the person said to always be asked about a step like this. */
  alwaysAskMatches = async (facts: BrowserStepFacts): Promise<boolean> => this.alwaysAsk.ruleFor(facts) !== null;

  listAlwaysAskRules(): readonly BrowserAlwaysAskRule[] { return this.alwaysAsk.list(); }
  addAlwaysAskRule(rule: BrowserAlwaysAskRule): readonly BrowserAlwaysAskRule[] {
    const rules = this.alwaysAsk.add(rule);
    this.emitState();
    return rules;
  }
  removeAlwaysAskRule(rule: BrowserAlwaysAskRule): readonly BrowserAlwaysAskRule[] {
    const rules = this.alwaysAsk.remove(rule);
    this.emitState();
    return rules;
  }

  listProfiles(): readonly BrowserProfileConfig[] { return this.identityStore.toProfileConfigs(); }
  getIdentitySnapshot(): BrowserIdentitySnapshot { return this.identityStore.snapshot(); }
  upsertProfile(input: BrowserProfileUpsertInput): BrowserIdentitySnapshot { return this.identityStore.upsertProfile(input); }
  upsertSite(input: BrowserSiteUpsertInput): BrowserIdentitySnapshot { return this.identityStore.upsertSite(input); }
  deleteSite(siteId: string): BrowserIdentitySnapshot { return this.identityStore.deleteSite(siteId); }
  reorderProfiles(orderedProfileIds: readonly string[]): BrowserIdentitySnapshot { const next = this.identityStore.reorderProfiles(orderedProfileIds); this.emitState(); return next; }
  setSiteRoutingEnabled(siteId: string, enabled: boolean): BrowserIdentitySnapshot { const next = this.identityStore.setSiteRoutingEnabled(siteId, enabled); this.emitState(); return next; }
  setAuthorizedChromeDir(chromeDir: string): void { this.identityStore.setAuthorizedChromeDir(chromeDir); }
  bindSite(input: { readonly profileId: string; readonly url: string; readonly name?: string; readonly purpose?: string }): BrowserSiteBindResult { const r = ops.bindBrowserSiteRule(this.identityStore, input); this.emitState(); return r; }
  /** F-24: all persisted site→identity bindings visible to the model. */
  listSiteBindings(): ReadonlyArray<{ readonly siteId: string; readonly domain: string; readonly url: string; readonly profileId: string; readonly profileName: string; readonly name: string; readonly purpose: string }> {
    const snap = this.identityStore.snapshot();
    const profiles = new Map(snap.profiles.map((p) => [p.id, p.name] as const));
    return snap.sites
      .filter((s) => !s.bookmarkOnly && /^https?:\/\//i.test(s.url))
      .map((s) => ({
        siteId: s.id,
        domain: s.domain,
        url: s.url,
        profileId: s.profileId,
        profileName: profiles.get(s.profileId) ?? s.profileId,
        name: s.name,
        purpose: s.purpose,
      }));
  }

  /** F-24: removes a persisted binding by site id. */
  unbindSite(siteId: string): void {
    this.deleteSite(siteId);
    this.emitState();
  }
  /** The model's view of this browser: identities, and the files it saved lately (newest first). */
  getIdentityPrompt(threadId?: string): string {
    return this.identityStore.formatForModelPrompt(this.profileForThread(threadId));
  }

  setDefaultProfile(profileId: string): BrowserIdentitySnapshot {
    const next = this.identityStore.setDefaultProfile(profileId);
    if (!this.toolCalls.isBusy() && this.controlGate.current().mode === "idle" && next.defaultProfileId !== this.activeProfileId) {
      this.sessionContexts.clearExplicit(); this.activeProfileId = next.defaultProfileId; this.emitState();
    }
    return next;
  }

  async syncFromChrome(options?: ChromeSyncOptions): Promise<ChromeSyncResult> {
    return this.withLock(async () => {
      const result = await ops.runSystemChromeSync({ identityStore: this.identityStore, options });
      if (!result.snapshot.profiles.some((p) => p.id === this.activeProfileId)) {
        this.sessionContexts.reassignDeletedProfile(this.activeProfileId, result.snapshot.defaultProfileId);
        this.activeProfileId = result.snapshot.defaultProfileId;
      }
      this.emitState(); return result;
    });
  }

  async stopAllProfiles(): Promise<void> {
    return this.toolCalls.stopAll(async () => {
      await this.mcpHost?.evictAllProfileBackends();
      let stopError: unknown = null;
      if (this.chromeRuntime) {
        try {
          await this.chromeRuntime.stopAllProfiles();
        } catch (error) {
          stopError = error;
        }
        this.handoffs.release();
        this.loginWindowStartUrls.clear();
        this.loginWindowOwners.clear();
        this.loginWindowTabIds.clear();
      } else {
        this.handoffs.release();
      }
      this.inlineControlProfiles.clear();
      this.inlineOwners.clear();
      this.inlineControlPendingProfiles.clear();
      this.userControlProfiles.clear();
      this.userControlReasons.clear();
      this.manualLoginProfiles.clear();
      this.syncControlGate();
      for (const tab of this.viewHost.listTabs()) { this.cdpRelay.dropProfileClients(tab.profileId); this.viewHost.closeTab(tab.tabId); }
      this.activeTabId = null;
      this.activeBrowserTabId = null;
      this.activeBrowserTabByProfile.clear();
      this.lastErrorByProfile.clear();
      this.processExitNotices.clear();
      this.lastError = null;
      this.emitState();
      if (stopError) throw stopError;
    });
  }

  async deleteProfile(profileId: string): Promise<BrowserIdentitySnapshot> {
    return this.withLock(async () => {
      const profile = this.identityStore.findProfile(profileId);
      if (!profile) throw new Error(`指定的浏览器身份不存在：${profileId}`);
      await this.mcpHost?.evictProfileBackend(profileId);
      const anonymous = profile.mode === "anonymous" || profileId === "anonymous";
      try {
        await this.clearChromeProfileFiles(profileId, anonymous);
        await this.sessions.clearSessionData(profile);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const text = `删除这个身份前清理浏览器数据失败：${message}。身份配置尚未删除，部分浏览器数据可能已清理，请关闭相关 Chrome 窗口后重试。`;
        this.setProfileError(profileId, text);
        this.emitState();
        throw new Error(text);
      }
      this.cdpRelay.dropProfileClients(profileId);
      this.handoffs.declineProfile(profileId);
      this.viewHost.closeAllForProfile(profileId);
      this.loginWindowStartUrls.delete(profileId);
      this.loginWindowOwners.delete(profileId);
      this.loginWindowTabIds.delete(profileId);
      this.inlineOwners.delete(profileId);
      this.inlineControlProfiles.delete(profileId);
      this.inlineControlPendingProfiles.delete(profileId);
      this.userControlProfiles.delete(profileId);
      this.userControlReasons.delete(profileId);
      this.manualLoginProfiles.delete(profileId);
      this.lastErrorByProfile.delete(profileId);
      this.processExitNotices.delete(profileId);
      const next = this.identityStore.deleteProfile(profileId);
      if (this.activeProfileId === profileId) this.activeProfileId = next.defaultProfileId;
      this.sessionContexts.reassignDeletedProfile(profileId, next.defaultProfileId);
      this.activeBrowserTabByProfile.delete(profileId);
      if (this.activeBrowserTabId && !this.browserTabs().some((tab) => tab.tabId === this.activeBrowserTabId)) {
        this.activeBrowserTabId = null;
      }
      this.syncControlGate();
      this.emitState(); return next;
    });
  }

  private tabsForThread(threadId?: string): readonly BrowserTabLike[] {
    if (!threadId) return this.browserTabs();
    return this.browserTabs().filter(tab => (tab.threadId ?? this.tabOwners.get(tab)) === threadId);
  }

  private activeForThread(profileId: string, threadId?: string): string | null {
    if (!threadId) return this.activeBrowserTabForProfile(profileId);
    const tabs = this.tabsForThread(threadId).filter(t => t.profileId === profileId);
    const id = this.activeBrowserTabByProfile.get(browserSessionKey(profileId, threadId));
    return tabs.find(t => t.tabId === id)?.tabId ?? tabs[0]?.tabId ?? null;
  }

  async releaseConversation(threadId: string): Promise<void> {
    await this.withLock(async () => {
      this.toolCalls.forgetConversation(threadId);
      await this.mcpHost?.evictThread(threadId);
      await this.chromeRuntime?.conversations.release(threadId);
      for (const profile of this.identityStore.snapshot().profiles) {
        if (this.inlineOwners.get(profile.id) === threadId) {
          this.inlineOwners.delete(profile.id);
          this.inlineControlProfiles.delete(profile.id);
          this.inlineControlPendingProfiles.delete(profile.id);
          this.userControlProfiles.delete(profile.id);
          this.userControlReasons.delete(profile.id);
          this.syncControlGate();
        }
        this.activeBrowserTabByProfile.delete(browserSessionKey(profile.id, threadId));
      }
    });
  }

  describeState(threadId?: string): Promise<HostBrowserState> {
    return Promise.resolve(
      tabSync.buildHostBrowserState(
        this.tabsForThread(threadId),
        this.identityStore.snapshot().profiles,
        this.activeForThread(this.profileForThread(threadId), threadId),
        this.viewHost.isViewportVisible(),
      ),
    );
  }

  getActivePage(threadId?: string): Promise<BrowserActivePageSummary> {
    const profileId = this.profileForThread(threadId);
    return Promise.resolve(
      ops.pickActivePageForProfile(
        this.tabsForThread(threadId),
        this.activeForThread(profileId, threadId),
        profileId,
      ),
    );
  }

  async switchIdentity(profileId?: string, url?: string, threadId?: string): Promise<BrowserIdentitySwitchResult> {
    return this.withLock(async () => {
      const defaultId = this.identityStore.snapshot().defaultProfileId;
      const targetProfile = tabSync.resolveRouteProfile(this.identityStore, this.profileForThread(threadId), profileId, url);
      this.sessionContexts.recordSwitch(threadId, targetProfile.id, Boolean(profileId?.trim()), defaultId);
      this.identityStore.setThreadProfile(threadId, targetProfile.id);
      this.activeProfileId = targetProfile.id;
      if (this.chromeRuntime) {
        try {
          if (threadId) this.switchingThreads.set(targetProfile.id, threadId);
          const launched = await this.chromeRuntime.ensureHeadless(targetProfile);
          this.clearProfileError(targetProfile.id);
          const tabs = this.tabsForThread(threadId).filter(tab => tab.profileId === targetProfile.id);
          const currentActive = tabs.find(tab => tab.tabId === this.activeForThread(targetProfile.id, threadId));
          this.activateTab(currentActive?.tabId ?? tabs[0]?.tabId ?? null);
          this.emitState();
          return {
            profileId: targetProfile.id, profileName: targetProfile.name, mode: "headless" as const,
            activeUrl: tabs[0]?.url ?? "", cdpEndpoint: launched.cdpHttpUrl,
          };
        } catch (error) {
          this.setProfileError(targetProfile.id, error instanceof Error ? error.message : String(error));
          this.emitState();
          throw error;
        } finally {
          this.switchingThreads.delete(targetProfile.id);
        }
      }
      this.lastError = null;
      this.sessions.ensureSession(targetProfile); await this.cdpRelay.start();
      const existing = this.tabsForThread(threadId).filter((tab) => tab.profileId === targetProfile.id);
      if (existing.length > 0) this.activateTab(existing[0]!.tabId);
      this.emitState();
      const active = existing.find(tab => tab.tabId === this.activeTabId);
      return {
        profileId: targetProfile.id, profileName: targetProfile.name,
        mode: this.viewHost.hasPopout(targetProfile.id) ? "headed" : "embedded",
        activeUrl: active?.url ?? "", cdpEndpoint: this.cdpRelay.profileEndpoint(targetProfile.id, threadId),
      };
    });
  }

  setDispatchGuard(guard: Parameters<BrowserToolCalls["setDispatchGuard"]>[0]): void {
    this.toolCalls.setDispatchGuard(guard);
  }

  beginAgentTool(toolName: string, actionLabel: string, navigateUrl?: string, signal?: AbortSignal, threadId?: string, sessionId?: string, toolCallId?: string): Promise<number> {
    return this.toolCalls.begin({ toolName, actionLabel, navigateUrl, signal, threadId, sessionId, toolCallId });
  }

  endAgentTool(token: number): Promise<void> {
    this.toolCalls.end(token);
    this.emitState();
    return Promise.resolve();
  }

  async endAgentRun(threadId?: string): Promise<void> {
    this.sessionContexts.clearExplicit(threadId);
    if (
      threadId &&
      this.toolCalls.releaseThread(threadId, this.handoffs, { deferControlRelease: Boolean(this.chromeRuntime) })
    ) {
      if (!this.chromeRuntime) this.syncControlGate();
      this.emitState();
    }
  }

  async openTab(tabId: string, profileId: string, url?: string, threadId?: string): Promise<void> {
    const profile = tabSync.resolveProfileOrDefault(this.identityStore, profileId);
    const normalized = url?.trim() ? tabSync.requireAllowedUrl(url.trim()) : "";
    const lightApp = isLightAppTabId(tabId);
    if (this.runtimeMode === "chrome-profile" && !lightApp) {
      await this.withLock(async () => {
        try {
          if (this.controlGate.current().mode === "idle" && this.activeProfileId !== profile.id) {
            this.activeProfileId = profile.id; this.sessionContexts.clearExplicit();
          }
          this.clearProfileError(profile.id);
          const owner = this.browserTabs().find(tab => tab.tabId === tabId)?.threadId;
          if (owner && owner !== threadId) throw new Error("此标签页属于其他对话，请重新打开网页。");
          await this.chromeRuntime!.ensureHeadless(profile, threadId);
          await this.chromeRuntime!.openTab(profile.id, tabId, normalized || undefined, threadId);
          this.activateTab(tabId);
          this.emitState();
        } catch (error) {
          if (!threadId) this.setProfileError(profile.id, error instanceof Error ? error.message : String(error));
          this.emitState(); throw error;
        }
      });
      return;
    }
    const tab = this.viewHost.createTab(tabId, profile, threadId);
    this.activateTab(tab.tabId);
    if (!normalized) { this.emitState(); return; }
    await this.withLock(async () => {
      try {
        if (!lightApp && this.controlGate.current().mode === "idle" && this.activeProfileId !== profile.id) {
          this.activeProfileId = profile.id; this.sessionContexts.clearExplicit();
        }
        this.lastError = null;
        await this.viewHost.navigateTab(tab.tabId, normalized);
      } catch (error) {
        this.lastError = error instanceof Error ? error.message : String(error); this.emitState(); throw error;
      }
    });
  }

  async closeTab(tabId: string): Promise<void> {
    if (this.chromeRuntime && !isLightAppTabId(tabId)) {
      const owner = this.identityStore.snapshot().profiles.find((p) => this.chromeRuntime!.hasTab(p.id, tabId));
      if (owner) {
        await this.withLock(async () => {
          await this.chromeRuntime!.closeTab(owner.id, tabId);
          this.handleTabClosed(tabId, owner.id);
          this.emitState();
        });
        return;
      }
    }
    this.viewHost.closeTab(tabId);
    this.emitState();
  }

  /** Records the UI-selected browser tab without letting light-app views pollute browser/approval state. */
  async setActiveTab(tabId: string): Promise<void> {
    const clean = tabId?.trim();
    if (!clean) return;
    const tab = this.allTabs().find((item) => item.tabId === clean);
    if (!tab) return;
    if (isLightAppTabId(tab.tabId)) {
      this.activeTabId = tab.tabId;
      this.emitState();
      return;
    }
    this.activateTab(tab.tabId);
    if (this.controlGate.current().mode === "idle" && this.activeProfileId !== tab.profileId) {
      this.activeProfileId = tab.profileId;
    }
    this.emitState();
  }

  setViewport(tabId: string | null, bounds: BrowserViewportRect | null, _profileId?: string): void {
    const lightApp = tabId ? isLightAppTabId(tabId) : false;
    if (this.runtimeMode === "chrome-profile" && tabId && !lightApp && !this.viewHost.getTab(tabId)) {
      if (bounds && bounds.width >= 20 && bounds.height >= 20) {
        this.activateTab(tabId);
        this.emitState();
      }
      return;
    }
    if (tabId && bounds && bounds.width >= 20 && bounds.height >= 20) {
      if (lightApp) this.activeTabId = tabId;
      else this.activateTab(tabId);
    }
    this.viewHost.setViewport(tabId, bounds);
  }
  async goBack(tabIdOrProfileId: string): Promise<void> {
    if (this.chromeRuntime) {
      const chromeTarget = this.resolveChromeActionTarget(tabIdOrProfileId);
      if (chromeTarget) { await this.chromeRuntime.goBack(chromeTarget.profile, chromeTarget.tab.tabId); return; }
    }
    const tab = tabSync.resolveNativeTab(this.viewHost.listTabs(), this.activeTabId, tabIdOrProfileId);
    if (tab && !tab.webContents.isDestroyed() && tab.webContents.navigationHistory.canGoBack()) tab.webContents.navigationHistory.goBack();
  }
  async goForward(tabIdOrProfileId: string): Promise<void> {
    if (this.chromeRuntime) {
      const chromeTarget = this.resolveChromeActionTarget(tabIdOrProfileId);
      if (chromeTarget) { await this.chromeRuntime.goForward(chromeTarget.profile, chromeTarget.tab.tabId); return; }
    }
    const tab = tabSync.resolveNativeTab(this.viewHost.listTabs(), this.activeTabId, tabIdOrProfileId);
    if (tab && !tab.webContents.isDestroyed() && tab.webContents.navigationHistory.canGoForward()) tab.webContents.navigationHistory.goForward();
  }
  async reload(tabIdOrProfileId: string): Promise<void> {
    if (this.chromeRuntime) {
      const chromeTarget = this.resolveChromeActionTarget(tabIdOrProfileId);
      if (chromeTarget) { await this.chromeRuntime.reload(chromeTarget.profile, chromeTarget.tab.tabId); return; }
    }
    const tab = tabSync.resolveNativeTab(this.viewHost.listTabs(), this.activeTabId, tabIdOrProfileId);
    if (!tab || tab.webContents.isDestroyed()) return;
    this.viewHost.clearCrashHistory(tab.tabId);
    if (tab.lastLoadError && tab.url && /^https?:\/\//iu.test(tab.url)) { await this.viewHost.navigateTab(tab.tabId, tab.url); return; }
    tab.webContents.reload();
  }
  stopLoading(tabIdOrProfileId: string): Promise<void> {
    if (this.chromeRuntime) {
      const chromeTarget = this.resolveChromeActionTarget(tabIdOrProfileId);
      if (chromeTarget) return this.chromeRuntime.stopLoading(chromeTarget.profile, chromeTarget.tab.tabId);
    }
    const tab = tabSync.resolveNativeTab(this.viewHost.listTabs(), this.activeTabId, tabIdOrProfileId);
    if (tab && !tab.webContents.isDestroyed()) tab.webContents.stop();
    return Promise.resolve();
  }
  openDevTools(tabIdOrProfileId: string): Promise<void> {
    if (this.chromeRuntime && !this.viewHost.getTab(tabIdOrProfileId)) {
      return Promise.reject(new Error("真 Chrome 无窗口模式不支持在面板内打开开发者工具；需要检查页面时可在登录/接管窗口操作。"));
    }
    const tab = tabSync.resolveNativeTab(this.viewHost.listTabs(), this.activeTabId, tabIdOrProfileId);
    if (tab && !tab.webContents.isDestroyed()) tab.webContents.openDevTools({ mode: "detach" });
    return Promise.resolve();
  }
  openExternal(url: string): Promise<void> { return shell.openExternal(tabSync.requireAllowedUrl(url)); }
  completeHandoff(profileId: string): Promise<boolean> { return this.handBack(profileId); }
  async setOverlayActive(active: boolean): Promise<string | null> { const s = await this.viewHost.setOverlayActive(active); this.emitState(); return s; }

  /**
   * Who controls the page changes hands WITHOUT the tool lock: a browser call paused for the person waits
   * before taking the lock, so "hand back" never queues behind the very call it is meant to release.
   * The lock is for the page's own moves only (opening a tab, popping out, docking), done afterwards.
   */
  async takeOver(tabIdOrProfileId?: string, reason?: string): Promise<void> {
    const key = tabIdOrProfileId?.trim() ?? "";
    if (key && isLightAppTabId(key)) return;
    // A pending handoff already owns the login window and the gate; taking over would kill that window
    // and silently downgrade the handoff while its caller is still waiting.
    const { tab: existing, profile } = this.resolveTargetTabAndProfile(tabIdOrProfileId);
    if (this.handoffs.hasPending(this.chromeRuntime ? profile.id : undefined)) return;
    const text = reason?.trim() || "你已接管浏览器，自动操作已暂停。完成后点击下方按钮交还继续。";
    this.activeProfileId = profile.id;
    if (existing) this.activateTab(existing.tabId);
    if (this.chromeRuntime) {
      if (this.chromeProfileManager?.currentMode(profile.id) === "login") return;
      if (!this.chromeRuntime.isHeadlessRunning(profile.id) || !existing) {
        throw new Error("请先打开网页，再接管当前页面；登录请使用「登录此身份」。");
      }
      if (this.inlineControlProfiles.has(profile.id) || this.inlineControlPendingProfiles.has(profile.id)) return;
      if (existing.threadId) this.inlineOwners.set(profile.id, existing.threadId);
      this.inlineControlPendingProfiles.add(profile.id);
      this.userControlProfiles.add(profile.id);
      this.userControlReasons.set(profile.id, text);
      this.syncControlGate();
      try {
        await this.toolCalls.exclusiveProfile(browserSessionKey(profile.id, existing.threadId), async () => {
          if (!this.chromeRuntime!.isHeadlessRunning(profile.id)
            || !this.chromeRuntime!.targetForTab(profile.id, existing.tabId)
            || !this.userControlProfiles.has(profile.id)) throw new Error("页面已关闭或身份状态已变化，请重试");
          this.inlineControlPendingProfiles.delete(profile.id);
          this.inlineControlProfiles.add(profile.id);
          this.emitState();
        });
      } catch (error) {
        this.inlineControlPendingProfiles.delete(profile.id);
        this.inlineOwners.delete(profile.id);
        this.inlineControlProfiles.delete(profile.id);
        this.userControlProfiles.delete(profile.id);
        this.userControlReasons.delete(profile.id);
        this.syncControlGate();
        this.emitState();
        throw error;
      }
      return;
    }
    if (this.userControlProfiles.has(profile.id)) return;
    if (existing?.threadId) this.inlineOwners.set(profile.id, existing.threadId);
    this.userControlProfiles.add(profile.id);
    this.userControlReasons.set(profile.id, text);
    this.syncControlGate();
    await this.withLock(async () => {
      const tab = existing && !existing.webContents.isDestroyed() ? existing : this.viewHost.createTab(undefined, profile);
      this.activateTab(tab.tabId);
      await this.showPageAwaitingHandoff(tab);
      this.userControlProfiles.add(profile.id);
      this.userControlReasons.set(profile.id, text);
      this.syncControlGate();
      this.emitState();
    });
  }

  async getPreview(profileId: string, tabId: string): Promise<BrowserPreviewFrame | null> {
    if (!this.chromeRuntime || !this.identityStore.findProfile(profileId)) throw new Error("当前身份没有 Chrome 预览");
    const runtime = this.chromeRuntime;
    return this.toolCalls.tryPreview(browserSessionKey(profileId, runtime.targetForTab(profileId, tabId)?.threadId), async () => {
      const endpoint = runtime.getCdpHttpUrl(profileId);
      const target = runtime.targetForTab(profileId, tabId);
      const available = (): boolean => Boolean(endpoint && target && runtime.isHeadlessRunning(profileId)
        && runtime.getCdpHttpUrl(profileId) === endpoint
        && runtime.targetForTab(profileId, tabId)?.wsUrl === target.wsUrl);
      if (!available()) return null;
      try {
        const frame = await runtime.capturePreview(profileId, tabId);
        return available() ? frame : null;
      } catch (error) {
        // Closing or restarting a target invalidates a preview, not the user's task.
        if (!available()) return null;
        throw error;
      }
    });
  }

  async sendManualInput(profileId: string, tabId: string, input: BrowserManualInput): Promise<void> {
    if (!this.chromeRuntime || !this.inlineControlProfiles.has(profileId)) throw new Error("请先接管这个身份的浏览器");
    const owner = this.inlineOwners.get(profileId);
    if (owner && this.chromeRuntime.targetForTab(profileId, tabId)?.threadId !== owner) throw new Error("此页面未被接管，本次输入没有执行。");
    await this.toolCalls.exclusiveProfile(browserSessionKey(profileId, owner), async () => {
      if (owner !== this.inlineOwners.get(profileId) || !this.inlineControlProfiles.has(profileId) || !this.userControlProfiles.has(profileId)
        || this.handoffs.hasPending(profileId) || this.loginWindowStarts.has(profileId)
        || this.loginTransitions.has(profileId)) throw new Error("控制权已改变，本次输入没有执行");
      if (!this.chromeRuntime!.targetForTab(profileId, tabId)) throw new Error("标签页不属于当前身份");
      await this.chromeRuntime!.manualInput(profileId, tabId, input);
      // The displayed URL/title can change after a manual click.
      await this.chromeRuntime!.refreshTabs(profileId, true);
    });
  }

  /** Opens the identity's dedicated visible Chrome login window; only called on explicit user action. */
  async loginIdentity(profileId?: string, url?: string): Promise<void> {
    if (!this.chromeRuntime) {
      throw new Error("当前是内置 Electron 浏览器运行时，没有独立 Chrome 登录窗口；切换 browser.runtime 后再试。");
    }
    const profile = tabSync.resolveProfileOrDefault(this.identityStore, profileId ?? this.activeProfileId);
    const normalized = url?.trim() ? tabSync.requireAllowedUrl(url.trim()) : undefined;
    const selected = this.resolveTargetTabAndProfile(profile.id).tab;
    if (this.inlineControlProfiles.has(profile.id) || this.inlineControlPendingProfiles.has(profile.id)
      || this.chromeRuntime.conversations.hasOther(profile.id, selected?.threadId ?? "")) {
      throw new Error("这个身份还有页面正在使用。请先交还控制或关闭其他对话的网页，当前页面未受影响。");
    }
    const current = selected?.url;
    const startUrl = normalized ?? (current && /^https?:\/\//iu.test(current) ? current : undefined);
    const handoffPending = this.handoffs.hasPending(profile.id);
    const text = "已打开这个身份专属的独立 Chrome 登录窗口（不是你的日常 Chrome）。完成登录后点「交给 Agent 继续」。";
    this.activeProfileId = profile.id;
    if (!handoffPending) {
      this.userControlProfiles.add(profile.id);
      this.userControlReasons.set(profile.id, text);
      this.manualLoginProfiles.add(profile.id);
      this.syncControlGate();
    }
    this.emitState();
    try {
      await this.withLock(async () => {
        await this.switchToLoginWindow(profile, startUrl);
      });
    } catch (error) {
      if (!handoffPending) {
        this.userControlProfiles.delete(profile.id);
        this.userControlReasons.delete(profile.id);
        this.manualLoginProfiles.delete(profile.id);
      }
      this.setProfileError(profile.id, error instanceof Error ? error.message : String(error));
      this.syncControlGate();
      this.emitState();
      throw error;
    }
  }

  /** Moves the page into a standalone window. It changes where the page is shown, not who controls it. */
  async popOut(tabIdOrProfileId?: string): Promise<boolean> {
    const key = tabIdOrProfileId?.trim() ?? "";
    if (key && isLightAppTabId(key)) {
      return this.withLock(async () => {
        const lightTab = this.viewHost.getTab(key);
        if (!lightTab) return false;
        const popped = this.viewHost.popOutTab(lightTab.tabId, lightTab.title || "轻应用");
        this.emitState();
        return popped;
      });
    }
    if (this.chromeRuntime) {
      const { profile } = this.resolveTargetTabAndProfile(tabIdOrProfileId);
      if (this.chromeProfileManager?.currentMode(profile.id) === "login") return true;
      return this.withLock(async () => {
        const tab = this.resolveTargetTabAndProfile(profile.id).tab;
        const startUrl = tab && /^https?:\/\//iu.test(tab.url) ? tab.url : undefined;
        try {
          await this.switchToLoginWindow(profile, startUrl);
          return true;
        } catch (error) {
          this.setProfileError(profile.id, error instanceof Error ? error.message : String(error));
          this.emitState();
          throw error;
        }
      });
    }
    return this.withLock(async () => {
      const { tab: existing, profile } = this.resolveTargetTabAndProfile(tabIdOrProfileId);
      const tab = existing && !existing.webContents.isDestroyed() ? existing : this.viewHost.createTab(undefined, profile);
      this.activeProfileId = profile.id; this.activateTab(tab.tabId);
      await this.showPageAwaitingHandoff(tab);
      const popped = this.viewHost.popOutTab(tab.tabId, `${profile.name} — ${tab.title || "Jinn 浏览器"}`);
      this.emitState();
      return popped;
    });
  }

  /** Brings a page back from its standalone window. It changes where the page is shown, not who controls it. */
  async dock(tabIdOrProfileId?: string): Promise<boolean> {
    const key = tabIdOrProfileId?.trim() ?? "";
    if (key && isLightAppTabId(key)) {
      return this.withLock(async () => {
        const docked = this.viewHost.dockTab(key);
        this.emitState();
        return docked;
      });
    }
    if (this.chromeRuntime) return false;
    return this.withLock(async () => {
      const { tab } = this.resolveTargetTabAndProfile(tabIdOrProfileId);
      const docked = tab ? this.viewHost.dockTab(tab.tabId) : false;
      this.emitState();
      return docked;
    });
  }

  async handBack(tabIdOrProfileId?: string): Promise<boolean> {
    const key = tabIdOrProfileId?.trim() ?? "";
    if (key && isLightAppTabId(key)) return false;
    if (this.chromeRuntime) return this.handBackChrome(tabIdOrProfileId);
    const { tab, profile } = this.resolveTargetTabAndProfile(tabIdOrProfileId);
    const hasHandoff = this.handoffs.hasPending(profile.id);
    const wasInControl =
      this.userControlProfiles.has(profile.id) ||
      hasHandoff ||
      this.viewHost.hasPopout(profile.id);
    const owner = this.inlineOwners.get(profile.id) ?? this.handoffs.pendingInfo(profile.id)?.threadId;
    if (owner && tab?.threadId && tab.threadId !== owner) return false;
    if (!wasInControl) return false;
    this.inlineOwners.delete(profile.id);
    const currentUrl = tab?.url || this.handoffs.urlFor(profile.id) || "";
    const wasManualLogin = this.manualLoginProfiles.has(profile.id);
    // Control first: whatever was paused for the person goes on as soon as the lock is free.
    const settled = ops.settleHandBackHandoff({
      identityStore: this.identityStore,
      handoffs: this.handoffs,
      controlGate: this.controlGate,
      profileId: profile.id,
      currentUrl,
      releaseControlGate: false,
    });
    if (settled.autoBound) this.lastAutoBoundSite = settled.autoBound;
    if (wasManualLogin && currentUrl) this.identityStore.recordSignedInDomain(profile.id, currentUrl);
    this.userControlProfiles.delete(profile.id);
    this.userControlReasons.delete(profile.id);
    this.manualLoginProfiles.delete(profile.id);
    this.syncControlGate();
    this.emitState();
    // Pages come back into the pane afterwards.
    await this.withLock(async () => { this.viewHost.dockAllForProfile(profile.id); this.emitState(); });
    return wasInControl || settled.resumed;
  }

  /**
   * Real Chrome hands control back only once its visible login window is closed and headless Chrome
   * is running again: a queued browser call must never meet a still-locked profile directory.
   */
  private async handBackChrome(tabIdOrProfileId?: string): Promise<boolean> {
    let target = this.resolveTargetTabAndProfile(tabIdOrProfileId);
    const profile = target.profile;
    if (this.inlineControlProfiles.has(profile.id) || this.inlineControlPendingProfiles.has(profile.id)) {
      const owner = this.inlineOwners.get(profile.id);
      if (owner && tabIdOrProfileId !== profile.id && target.tab?.threadId !== owner) return false;
      return this.toolCalls.exclusiveProfile(browserSessionKey(profile.id, owner), async () => {
        if (!this.inlineControlProfiles.has(profile.id)) return false;
        await this.chromeRuntime!.refreshTabs(profile.id, true);
        this.toolCalls.invalidatePendingProfile(profile.id, owner);
        this.inlineOwners.delete(profile.id);
        this.inlineControlProfiles.delete(profile.id);
        this.userControlProfiles.delete(profile.id);
        this.userControlReasons.delete(profile.id);
        this.syncControlGate();
        this.emitState();
        return true;
      });
    }
    await this.handoffSetups.get(profile.id)?.catch(() => undefined);
    await this.loginWindowStarts.get(profile.id)?.catch(() => undefined);
    await this.loginTransitions.get(profile.id)?.catch(() => undefined);
    target = this.resolveTargetTabAndProfile(profile.id);
    const tab = target.tab;
    const hasHandoff = this.handoffs.hasPending(profile.id);
    const isManual = this.userControlProfiles.has(profile.id);
    const isLogin = this.chromeProfileManager?.currentMode(profile.id) === "login";
    if (!hasHandoff && !isManual && !isLogin) return false;
    const wasInControl = hasHandoff || isManual || isLogin;
    const currentUrl =
      this.loginWindowStartUrls.get(profile.id) || tab?.url || this.handoffs.urlFor(profile.id) || "";
    const wasManualLogin = this.manualLoginProfiles.has(profile.id);
    try {
      await this.finishLoginWindow(profile, true, currentUrl || undefined);
    } catch (error) {
      this.setProfileError(profile.id, error instanceof Error ? error.message : String(error));
      this.syncControlGate();
      this.emitState();
      throw error;
    }
    if (hasHandoff) {
      const settled = ops.settleHandBackHandoff({
        identityStore: this.identityStore,
        handoffs: this.handoffs,
        controlGate: this.controlGate,
        profileId: profile.id,
        currentUrl,
        releaseControlGate: false,
      });
      if (settled.autoBound) this.lastAutoBoundSite = settled.autoBound;
    } else if (wasManualLogin && currentUrl) {
      this.identityStore.recordSignedInDomain(profile.id, currentUrl);
    }
    this.userControlProfiles.delete(profile.id);
    this.userControlReasons.delete(profile.id);
    this.manualLoginProfiles.delete(profile.id);
    this.syncControlGate();
    this.emitState();
    return wasInControl;
  }

  /** The person will not do what the agent asked for: the wait ends at once and the agent is told so. */
  declineHandoff(threadId?: string): boolean {
    const declined = this.handoffs.decline(threadId);
    // Real Chrome closes its login window before re-opening control; requestHandoff does that, then relaunches.
    if (declined && !this.chromeRuntime) this.syncControlGate();
    this.emitState();
    return declined;
  }

  async clearProfileSession(profileId: string): Promise<void> {
    await this.withLock(async () => {
      const profile = tabSync.resolveProfileOrDefault(this.identityStore, profileId);
      await this.mcpHost?.evictProfileBackend(profile.id);
      const anonymous = profile.mode === "anonymous" || profile.id === "anonymous";
      try {
        await this.clearChromeProfileFiles(profile.id, anonymous);
        await this.sessions.clearSessionData(profile);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const text = `清理这个身份的浏览器数据失败：${message}。身份配置尚未改动，部分浏览器数据可能已清理，请关闭相关 Chrome 窗口后重试。`;
        this.setProfileError(profile.id, text);
        this.emitState();
        throw new Error(text);
      }
      this.loginWindowStartUrls.delete(profile.id);
      this.loginWindowOwners.delete(profile.id);
      this.loginWindowTabIds.delete(profile.id);
      this.userControlProfiles.delete(profile.id);
      this.userControlReasons.delete(profile.id);
      this.manualLoginProfiles.delete(profile.id);
      this.inlineOwners.delete(profile.id);
      this.inlineControlProfiles.delete(profile.id);
      this.inlineControlPendingProfiles.delete(profile.id);
      this.handoffs.declineProfile(profile.id);
      this.lastErrorByProfile.delete(profile.id);
      this.processExitNotices.delete(profile.id);
      this.syncControlGate();
      this.cdpRelay.dropProfileClients(profile.id); this.viewHost.closeAllForProfile(profile.id);
      this.identityStore.clearSignedInDomains(profile.id); this.emitState();
    });
  }

  async requestHandoff(target: string | undefined, threadId: string, reason: string, signal?: AbortSignal): Promise<BrowserHandoffResult> {
    if (target?.trim() && isLightAppTabId(target.trim())) {
      throw new Error("轻应用不是浏览器网页，不能对轻应用发起登录或接管请求；请打开要操作的网页后再试。");
    }
    const resolved = target?.trim() ? this.resolveTargetTabAndProfile(target) : undefined;
    if (resolved && !resolved.explicitProfile && (!resolved.tab || (resolved.tab.threadId && resolved.tab.threadId !== threadId))) {
      throw new Error("当前对话找不到这个标签页。请核对后重试，其他页面未受影响。");
    }
    const { tab, profile, explicitProfile } = resolved && !resolved.explicitProfile
      ? resolved : this.resolveHandoffTargetForThread(threadId, resolved?.profile.id);
    const inlineOwner = this.inlineOwners.get(profile.id);
    const pendingOwner = this.handoffs.pendingInfo(profile.id)?.threadId;
    if ((inlineOwner && inlineOwner !== threadId) || (!this.chromeRuntime && pendingOwner && pendingOwner !== threadId)
      || this.chromeRuntime?.conversations.hasOther(profile.id, threadId)) {
      throw new Error("其他对话也在用这个身份。请在当前页面选择「我来操作」，其他对话的网页仍保持打开。");
    }
    if (explicitProfile && profile.id !== this.activeProfileId) this.activeProfileId = profile.id;
    if (!target?.trim() && profile.id !== this.activeProfileId) this.activeProfileId = profile.id;
    let finishSetup: (() => void) | undefined;
    if (this.chromeRuntime) {
      const requestedUrl = tab?.url && /^https?:\/\//iu.test(tab.url) ? tab.url : undefined;
      let releaseSetup!: () => void;
      const setup = new Promise<void>((resolve) => { releaseSetup = resolve; });
      this.handoffSetups.set(profile.id, setup);
      finishSetup = () => {
        if (this.handoffSetups.get(profile.id) === setup) this.handoffSetups.delete(profile.id);
        releaseSetup();
      };
      try {
        await this.withLock(async () => {
          await this.switchToLoginWindow(profile, requestedUrl, threadId, tab);
        });
      } catch (error) {
        finishSetup();
        this.syncControlGate();
        this.setProfileError(profile.id, error instanceof Error ? error.message : String(error));
        this.emitState();
        throw error;
      }
    }
    let handoffWait: Promise<HandoffOutcome>;
    try {
      handoffWait = this.handoffs.start({ profileId: profile.id, threadId, reason, url: tab?.url ?? "" }, signal);
      this.syncControlGate();
      this.metrics.noteHandoff(threadId, { requested: true, completed: false, declined: false, timedOut: false });
    } finally {
      finishSetup?.();
    }
    const outcome = await handoffWait;
    // A newer handoff for the same identity replaced this one: the old caller must not close
    // the new login window or release the control gate.
    if (this.handoffs.hasPending(profile.id)) {
      this.metrics.noteHandoff(threadId, {
        requested: false,
        completed: false,
        declined: false,
        timedOut: false,
      });
      this.emitState();
      return outcome;
    }
    if (this.chromeRuntime) {
      if (outcome.resumed) {
        const pendingTransition = this.loginTransitions.get(profile.id);
        if (pendingTransition) {
          await pendingTransition.catch((error: unknown) => {
            this.setProfileError(profile.id, error instanceof Error ? error.message : String(error));
          });
        } else if (this.chromeProfileManager?.currentMode(profile.id) === "login") {
          await this.finishLoginWindow(profile, true, outcome.url || undefined).catch((error: unknown) => {
            this.setProfileError(profile.id, error instanceof Error ? error.message : String(error));
          });
        }
      } else {
        await this.finishLoginWindow(profile, false).catch((error: unknown) => {
          this.setProfileError(profile.id, error instanceof Error ? error.message : String(error));
        });
      }
    }
    this.syncControlGate();
    this.metrics.noteHandoff(threadId, {
      requested: false,
      completed: outcome.resumed,
      declined: outcome.declinedByUser === true,
      timedOut: !outcome.resumed && !outcome.declinedByUser && !outcome.interruptedBySteer,
    });
    this.emitState(); return outcome;
  }

  interruptHandoffForSteer(threadId: string): boolean {
    if (!this.handoffs.interruptForSteer(threadId)) return false;
    if (!this.chromeRuntime) this.syncControlGate();
    this.emitState(); return true;
  }

  async dispose(): Promise<void> {
    this.controlGate.dispose(); this.handoffs.release();
    await this.mcpHost?.close(); this.mcpHost = null;
    try {
      await this.chromeRuntime?.disposeAll();
    } catch (error) {
      console.warn("[browser] 退出时关闭真 Chrome 运行时没有完全成功：", error);
    }
    await this.cdpRelay.close(); this.viewHost.dispose();
  }

  /** When the agent asked the person to sign in on a page that was never opened, opens that page first. */
  private async showPageAwaitingHandoff(tab: BrowserTabLike & { readonly popoutWindow?: unknown }): Promise<void> {
    if (tab.hasOpenedPage || tab.popoutWindow) return;
    const requested = this.handoffs.urlFor(tab.profileId);
    if (requested && /^https?:\/\//iu.test(requested)) await this.viewHost.navigateTab(tab.tabId, requested).catch(() => undefined);
  }

  /** Page moves the person asked for (opening, popping out, docking, switching identity) take the same turn as browser calls. */
  private withLock<T>(fn: () => Promise<T>): Promise<T> {
    return this.toolCalls.exclusive(fn);
  }

  private createToolRuntime(): BrowserToolRuntime {
    if (!this.chromeRuntime) {
      return {
        kind: "electron-legacy",
        ensureProfile: async (profile, threadId) => {
          if (!threadId) throw new Error("无法确认浏览器操作所属的对话，未执行操作。");
          this.sessions.ensureSession(profile);
          await this.cdpRelay.start();
          return { profileId: profile.id, threadId, cdpEndpoint: this.cdpRelay.profileEndpoint(profile.id, threadId) };
        },
        listTabsForProfile: (profileId, threadId) => this.viewHost.listTabsForProfile(profileId).filter(tab => tab.threadId === threadId),
        stopTabs: (profileId, threadId) => {
          for (const tab of this.viewHost.listTabsForProfile(profileId)) {
            if (tab.threadId === threadId && !tab.webContents.isDestroyed()) tab.webContents.stop();
          }
        },
        waitForCrashRecovery: (profileId, timeoutMs) => this.viewHost.waitForCrashRecovery(profileId, timeoutMs),
        crashedTab: (profileId, threadId) =>
          this.viewHost.listTabsForProfile(profileId).find((tab) => tab.threadId === threadId && !tab.webContents.isDestroyed() && tab.webContents.isCrashed()),
        takeCrashOutcomes: (profileId, maxAgeMs, threadId) => this.viewHost.takeCrashOutcomes(profileId, maxAgeMs, threadId),
        markDrive: () => this.cdpRelay.driveMark(),
        drivenTabs: (profileId, mark) => this.cdpRelay.drivenTabs(profileId, mark),
        setActiveTool: (profileId, toolName) => this.cdpRelay.setActiveTool(profileId, toolName),
        evictProfile: async (profileId, threadId) => {
          this.cdpRelay.dropProfileClients(profileId, threadId);
          await this.mcpHost?.evictProfileBackend(profileId, threadId);
        },
        afterTool: async () => undefined,
      };
    }
    const runtime = this.chromeRuntime;
    return {
      kind: "chrome-profile",
      ensureProfile: async (profile, threadId) => {
        if (!threadId) throw new Error("无法确认浏览器操作所属的对话，未执行操作。");
        const launched = await runtime.ensureHeadless(profile, threadId);
        this.clearProfileError(profile.id);
        return {
          profileId: profile.id, cdpEndpoint: launched.cdpHttpUrl, threadId,
          contextGetter: () => runtime.conversations.ensure(profile.id, runtime.getCdpHttpUrl(profile.id) ?? launched.cdpHttpUrl, threadId),
        };
      },
      listTabsForProfile: (profileId, threadId) => runtime.listTabsForProfile(profileId).filter(t => t.threadId === threadId),
      stopTabs: (profileId, threadId) => {
        for (const tab of runtime.listTabsForProfile(profileId)) if (tab.threadId === threadId) tab.webContents.stop();
      },
      waitForCrashRecovery: async () => undefined,
      crashedTab: () => undefined,
      takeCrashOutcomes: () => [],
      markDrive: () => 0,
      drivenTabs: () => [],
      setActiveTool: () => undefined,
      evictProfile: async (profileId, threadId) => {
        await this.mcpHost?.evictProfileBackend(profileId, threadId);
      },
      afterTool: async (profile) => {
        await runtime.refreshTabs(profile.id, true);
        await runtime.syncActiveTabNavigationHistory(profile.id, this.activeBrowserTabForProfile(profile.id));
      },
      takeProcessExitNotice: (profileId) => {
        const notice = this.processExitNotices.get(profileId) ?? null;
        this.processExitNotices.delete(profileId);
        return notice;
      },
      redialEndpoint: async (profile, threadId) => {
        const launched = await runtime.ensureHeadless(profile, threadId);
        this.processExitNotices.delete(profile.id);
        this.clearProfileError(profile.id);
        return launched.cdpHttpUrl;
      },
    };
  }

  private resolveChromeActionTarget(tabIdOrProfileId?: string): { readonly profile: string; readonly tab: BrowserTabLike } | null {
    const tabs = this.browserTabs();
    const key = tabIdOrProfileId?.trim() ?? "";
    const exact = key ? tabs.find((tab) => tab.tabId === key) : undefined;
    const activeForBrowser = this.activeTabId && !isLightAppTabId(this.activeTabId) ? this.activeTabId : this.activeBrowserTabId;
    if (key && !exact && !this.identityStore.findProfile(key)) return null;
    const tab = exact ?? tabSync.resolveNativeTab(tabs.filter(t => t.profileId === (key || this.activeProfileId)), activeForBrowser, key || this.activeProfileId);
    if (!tab) return null;
    if (!this.chromeRuntime || !this.identityStore.findProfile(tab.profileId)) return null;
    return { profile: tab.profileId, tab };
  }

  /** Stops the headless process, waits for its profile, then opens the dedicated login Chrome window. */
  private switchToLoginWindow(profile: BrowserProfileView, startUrl?: string, threadId?: string, requestedTab?: BrowserTabLike): Promise<void> {
    if (!this.chromeRuntime || !this.chromeProfileManager) return Promise.resolve();
    const currentTab = threadId ? requestedTab : this.resolveTargetTabAndProfile(profile.id).tab;
    const owner = threadId ?? currentTab?.threadId;
    if (this.chromeRuntime.conversations.hasOther(profile.id, owner ?? "")) {
      throw new Error("其他对话也在用这个身份。请在当前页面选择「我来操作」，其他网页仍保持打开。");
    }
    const work = (async (): Promise<void> => {
      this.inlineOwners.delete(profile.id);
      this.inlineControlProfiles.delete(profile.id);
      this.inlineControlPendingProfiles.delete(profile.id);
      const anonymous = profile.mode === "anonymous" || profile.id === "anonymous";
      if (currentTab?.threadId) this.loginWindowOwners.set(profile.id, currentTab.threadId);
      const restoreUrl =
        startUrl && /^https?:\/\//iu.test(startUrl)
          ? startUrl
          : currentTab && /^https?:\/\//iu.test(currentTab.url)
            ? currentTab.url
            : this.loginWindowStartUrls.get(profile.id) ?? "";
      if (restoreUrl) this.loginWindowStartUrls.set(profile.id, restoreUrl);
      if (currentTab?.tabId) this.loginWindowTabIds.set(profile.id, currentTab.tabId);
      await this.mcpHost?.evictProfileBackend(profile.id);
      await this.chromeRuntime!.stopProfile(profile.id);
      await this.chromeProfileManager!.waitUntilProfileUnlocked(profile.id, 5_000, { anonymous });
      await this.chromeProfileManager!.launchLoginWindow(profile.id, restoreUrl || undefined, { anonymous });
      this.clearProfileError(profile.id);
      this.emitState();
    })();
    const tracked = work.catch(() => undefined);
    this.loginWindowStarts.set(profile.id, tracked);
    void tracked.then(() => {
      if (this.loginWindowStarts.get(profile.id) === tracked) this.loginWindowStarts.delete(profile.id);
    });
    return work;
  }

  /** Closes the login window; optionally relaunches headless Chrome and restores the page for the Agent. */
  private finishLoginWindow(profile: BrowserProfileView, relaunch: boolean, restoreUrl?: string): Promise<void> {
    if (!this.chromeRuntime || !this.chromeProfileManager) return Promise.resolve();
    const existing = this.loginTransitions.get(profile.id);
    if (existing) return existing;
    const work = this.withLock(async (): Promise<void> => {
      const runtime = this.chromeRuntime!;
      const manager = this.chromeProfileManager!;
      const savedUrl = restoreUrl || this.loginWindowStartUrls.get(profile.id) || "";
      const savedTabId = this.loginWindowTabIds.get(profile.id);
      const owner = this.loginWindowOwners.get(profile.id);
      await this.mcpHost?.evictProfileBackend(profile.id);
      if (manager.currentMode(profile.id) === "login") {
        await runtime.stopProfile(profile.id);
      }
      const relaunched = relaunch && manager.currentMode(profile.id) !== "headless";
      if (relaunched) {
        await runtime.ensureHeadless(profile, owner);
      }
      const restorePage = /^https?:\/\//iu.test(savedUrl) ? savedUrl : undefined;
      if (relaunched && (savedTabId || restorePage) && manager.currentMode(profile.id) === "headless") {
        const tabs = runtime.listTabsForProfile(profile.id);
        const tabId = savedTabId ?? tabs[0]?.tabId ?? newId("chrome");
        await runtime.openTab(profile.id, tabId, restorePage, owner);
      }
      this.loginWindowStartUrls.delete(profile.id);
      this.loginWindowOwners.delete(profile.id);
      this.loginWindowTabIds.delete(profile.id);
      if (relaunch) this.clearProfileError(profile.id);
      this.emitState();
    });
    const tracked = work.then(
      () => undefined,
      (error: unknown) => {
        this.setProfileError(profile.id, error instanceof Error ? error.message : String(error));
        this.emitState();
        throw error;
      },
    );
    this.loginTransitions.set(profile.id, tracked);
    void tracked.then(
      () => {
        if (this.loginTransitions.get(profile.id) === tracked) this.loginTransitions.delete(profile.id);
      },
      () => {
        if (this.loginTransitions.get(profile.id) === tracked) this.loginTransitions.delete(profile.id);
      },
    );
    return tracked;
  }

  /** Actual Chrome ownership is per identity; the aggregate gate below remains the UI summary. */
  private isProfileControlled(profileId: string, threadId?: string): boolean {
    const owner = this.inlineOwners.get(profileId);
    return (this.userControlProfiles.has(profileId) && (!owner || !threadId || owner === threadId))
      || (this.handoffs.hasPending(profileId) && (Boolean(this.chromeRuntime) || !threadId || this.handoffs.pendingInfo(profileId)?.threadId === threadId))
      || this.handoffSetups.has(profileId)
      || this.loginWindowStarts.has(profileId)
      || this.loginTransitions.has(profileId)
      || this.chromeProfileManager?.currentMode(profileId) === "login";
  }

  /** Keeps the aggregate UI state in sync and wakes only identities whose control is released. */
  private syncControlGate(): void {
    this.controlGate.refreshWaiters();
    const pending = this.handoffs.pendingInfo();
    if (pending) {
      const tabId = this.activeBrowserTabForProfile(pending.profileId) ?? this.activeTabId;
      const current = this.controlGate.current();
      if (current.mode !== "handoff" || current.reason !== pending.reason || current.threadId !== pending.threadId) {
        this.controlGate.enterHandoff(tabId, pending.reason, pending.threadId);
      }
      return;
    }
    if (this.userControlProfiles.size > 0) {
      const profileId = Array.from(this.userControlProfiles)[0]!;
      const tabId = this.activeBrowserTabForProfile(profileId) ?? this.activeTabId;
      const reason = this.userControlReasons.get(profileId) ?? "你已接管浏览器，自动操作已暂停。完成后点击下方按钮交还继续。";
      const current = this.controlGate.current();
      if (current.mode !== "user_control" || current.reason !== reason) {
        this.controlGate.takeOver(tabId, reason, this.inlineOwners.get(profileId));
      }
      return;
    }
    if (this.controlGate.isUserInControl()) this.controlGate.handBack();
  }

  /** The person closed the visible Chrome window directly instead of clicking "done". */
  private handleUnexpectedLoginExit(identityId: string): void {
    const hadHandoff = this.handoffs.hasPending(identityId);
    const wasManual = this.userControlProfiles.delete(identityId);
    this.userControlReasons.delete(identityId);
    this.manualLoginProfiles.delete(identityId);
    this.loginWindowStartUrls.delete(identityId);
    this.loginWindowOwners.delete(identityId);
    this.loginWindowTabIds.delete(identityId);
    if (hadHandoff) {
      this.handoffs.declineProfile(identityId);
      this.setProfileError(identityId, "独立 Chrome 登录窗口已关闭，本次登录/验证没有完成；Agent 已停止等待。需要时可重新发起。");
    } else if (wasManual) {
      this.setProfileError(identityId, "独立 Chrome 窗口已关闭，本次接管/登录已结束；需要时可重新打开。");
    }
    this.syncControlGate();
  }

  private resolveHandoffTargetForThread(threadId: string, requestedProfile?: string): {
    readonly tab: BrowserTabLike | undefined;
    readonly profile: BrowserProfileView;
    readonly explicitProfile: boolean;
  } {
    const profileId = requestedProfile ?? this.profileForThread(threadId);
    const profile = tabSync.resolveProfileOrDefault(this.identityStore, profileId);
    const tabs = this.tabsForThread(threadId);
    const preferredId = this.activeForThread(profileId, threadId);
    const tab =
      (preferredId ? tabs.find((item) => item.tabId === preferredId) : undefined) ??
      tabs.find((item) => item.profileId === profileId && Boolean(item.url && item.url !== "about:blank")) ??
      tabs.find((item) => item.profileId === profileId);
    return { tab, profile, explicitProfile: Boolean(requestedProfile) };
  }

  private async clearChromeProfileFiles(profileId: string, anonymous: boolean): Promise<void> {
    if (this.chromeRuntime) {
      await this.chromeRuntime.clearProfile(profileId, anonymous);
      return;
    }
    const manager = new ChromeProfileManager({ userDataDir: this.userDataDir });
    await manager.clearProfile(profileId, { anonymous });
  }

  private setProfileError(profileId: string, message: string): void {
    this.lastErrorByProfile.set(profileId, message);
    this.lastError = message;
  }

  private clearProfileError(profileId: string): void {
    this.lastErrorByProfile.delete(profileId);
    this.lastError = null;
  }

  private allTabs(): readonly BrowserTabLike[] {
    const legacy = this.viewHost.listTabs();
    if (!this.chromeRuntime) return legacy;
    return [...legacy, ...this.chromeRuntime.listAllTabs()];
  }

  /** Browser targets only: Electron light-app views never take part in browser actions or approvals. */
  private browserTabs(excludeTabId?: string): readonly BrowserTabLike[] {
    return this.allTabs().filter(
      (tab) => !isLightAppTabId(tab.tabId) && tab.tabId !== excludeTabId && !tab.webContents.isDestroyed(),
    );
  }

  /** Remembers a browser tab as the active target for its own identity; light-app tabs never enter this map. */
  private activateTab(tabId: string | null): void {
    this.activeTabId = tabId;
    if (!tabId) return;
    const tab = this.allTabs().find((item) => item.tabId === tabId);
    if (!tab || isLightAppTabId(tab.tabId)) return;
    const owner = tab.threadId ?? this.tabOwners.get(tab);
    if (owner) this.activeBrowserTabByProfile.set(browserSessionKey(tab.profileId, owner), tab.tabId);
    this.activeBrowserTabId = tab.tabId;
    this.activeBrowserTabByProfile.set(tab.profileId, tab.tabId);
  }

  private activeBrowserTabForProfile(profileId: string): string | null {
    const remembered = this.activeBrowserTabByProfile.get(profileId);
    if (remembered) {
      if (this.browserTabs().some((tab) => tab.tabId === remembered)) return remembered;
      this.activeBrowserTabByProfile.delete(profileId);
    }
    if (!this.activeBrowserTabId) return null;
    const current = this.browserTabs().find((tab) => tab.tabId === this.activeBrowserTabId);
    return current?.profileId === profileId ? current.tabId : null;
  }

  private handleTabClosed(tabId: string, profileId?: string): void {
    for (const [profile, activeId] of Array.from(this.activeBrowserTabByProfile.entries())) {
      if (activeId === tabId) this.activeBrowserTabByProfile.delete(profile);
    }
    if (this.activeBrowserTabId === tabId) {
      const remaining = this.browserTabs(tabId);
      this.activeBrowserTabId = tabSync.pickBestRemainingTab(remaining, profileId ?? "") ?? remaining[0]?.tabId ?? null;
      if (this.activeBrowserTabId) {
        const next = remaining.find((tab) => tab.tabId === this.activeBrowserTabId);
        if (next) this.activeBrowserTabByProfile.set(next.profileId, next.tabId);
      }
    }
    if (this.activeTabId === tabId) {
      const remaining = this.allTabs().filter((tab) => tab.tabId !== tabId && !tab.webContents.isDestroyed());
      this.activeTabId = tabSync.pickBestRemainingTab(remaining, profileId ?? "") ?? remaining[0]?.tabId ?? null;
    }
  }

  private async createAgentManagedTab(profileId: string, url?: string, threadId?: string): Promise<NativeBrowserTab> {
    const profile = tabSync.resolveProfileOrDefault(this.identityStore, profileId);
    const tab = this.viewHost.createTab(newId("chrome"), profile, threadId);
    this.activateTab(tab.tabId);
    if (url && /^https?:\/\//iu.test(url)) await this.viewHost.navigateTab(tab.tabId, url).catch(() => undefined);
    return tab;
  }

  private profileForThread(threadId?: string): string {
    const defaultId = this.identityStore.snapshot().defaultProfileId;
    return this.sessionContexts.profileFor(threadId, this.activeProfileId, defaultId, this.identityStore.getThreadProfile(threadId));
  }

  private resolveTargetTabAndProfile(tabIdOrProfileId?: string) {
    const activeForBrowser = this.activeTabId && !isLightAppTabId(this.activeTabId) ? this.activeTabId : this.activeBrowserTabId;
    return ops.resolveTargetTabAndProfile(
      this.identityStore,
      this.browserTabs(),
      activeForBrowser,
      this.activeProfileId,
      tabIdOrProfileId,
    );
  }

  private buildState(): BrowserLiveState {
    const tabs = this.allTabs();
    const activeTab = this.activeTabId ? tabs.find((tab) => tab.tabId === this.activeTabId) : undefined;
    const viewedProfileId = activeTab?.profileId ?? this.activeProfileId;
    const mode = this.viewHost.hasPopout(viewedProfileId) ? "headed" : tabs.some((t) => t.profileId === viewedProfileId) ? "embedded" : "idle";
    // First observation can precede the tool receipt. Never transfer an existing tab to a later caller.
    for (const tab of tabs) {
      if (tab.threadId || this.tabOwners.has(tab) || !tab.tabId.startsWith("chrome-")) continue;
      const owner = this.switchingThreads.get(tab.profileId);
      this.tabOwners.set(tab, owner ?? null);
    }
    const base = tabSync.buildBrowserLiveState({
      tabOwners: this.tabOwners,
      tabs, activeTabId: this.activeTabId, activeProfileId: this.activeProfileId,
      overlaySnapshotUrl: this.viewHost.getOverlaySnapshotUrl(), chromeMode: mode, cdpEndpoint: this.getCdpEndpoint(),
      agentStatus: this.controlGate.current(), lastDownload: this.lastDownload, lastAutoBoundSite: this.lastAutoBoundSite, lastError: this.lastError,
      isPoppedOut: (tabId) => this.viewHost.isTabPoppedOut(tabId),
    });
    if (!this.chromeRuntime) return { ...base, pendingHandoffProfiles: this.handoffs.pendingProfileIds() };
    const runtimeProfiles: Record<string, BrowserRuntimeState> = {};
    for (const profile of this.identityStore.snapshot().profiles) {
      const mode = this.chromeProfileManager?.currentMode(profile.id) ?? "idle";
      runtimeProfiles[profile.id] =
        this.handoffs.hasPending(profile.id) ? "login_window"
          : this.userControlProfiles.has(profile.id) ? "user_control"
            : mode === "login" ? "login_window"
              : mode === "headless" ? "headless" : "idle";
    }
    const runtimeErrors: Record<string, string> = Object.fromEntries(this.lastErrorByProfile);
    const browserRuntimeState: BrowserRuntimeState = runtimeProfiles[viewedProfileId] ?? "idle";
    return {
      ...base,
      runtime: "chrome-profile",
      browserRuntimeState,
      runtimeProfiles,
      runtimeErrors,
      inlineControlOwners: Object.fromEntries(this.inlineOwners),
      inlineControlProfiles: [...this.inlineControlProfiles],
      inlineControlPendingProfiles: [...this.inlineControlPendingProfiles],
      pendingHandoffProfiles: this.handoffs.pendingProfileIds(),
    };
  }

  private emitState(): void {
    const state = this.buildState();
    for (const listener of this.stateListeners) listener(state);
  }
}
