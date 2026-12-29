/**
 * Jinn v2 Preload / IPC Contract (lean namespaces, zero legacy bloat).
 */

import type {
  BrowserIdentitySnapshot,
  BrowserProfileUpsertInput,
  BrowserSiteUpsertInput,
  ChromeSyncOptions,
  ChromeSyncResult,
} from "./browser";
import type { BrowserAlwaysAskRule } from "./hostBridge";
import type { BrowserMandate } from "./browserMandate";
import type { WorkspaceApi } from "./workspace";
import type { SideChatApi } from "./sideChat";
import type { PartnerJobProgressSnapshot } from "./partnerProgress";
import type { GitWorkspaceDiffResult, WorkspaceDirListing } from "./workspaceFiles";
import type {
  ActionAuditListQuery,
  ActionAuditRecord,
  ActionAuditVerificationInput,
  AppConfig,
  ApprovalRecord,
  ApprovedToolGrant,
  BrowserProfileConfig,
  ArtifactRecord,
  GoalProgressReadingInput,
  GoalRecord,
  GoalUpsertInput,
  InboxItemRecord,
  InboxItemStatus,
  InboxListQuery,
  InboxPart,
  InboxStatusCounts,
  ManagedExtensionInfo,
  ModelSelection,
  PartnerConfig,
  PartnerJobRecord,
  PartnerRuntimeKind,
  PermissionPolicy,
  ConversationPermissionView,
  ConversationPermissionPreset,
  RhythmRecord,
  RunTelemetryListQuery,
  RunTelemetryRecord,
  TaskRecord,
  ThreadGravityState,
  ThreadRecord,
} from "./domain";
import type { AcpAgentProbe, AcpProbeCacheSnapshot } from "./acpSessionConfig";
import type {
  ExtensionConfigActionResult,
  ExtensionConfigPanelSnapshot,
  HostDiscoveredLocalAgent,
  HostPartnerRuntimeConnectionStatus,
  HostPartnerRuntimeInfo,
  HostToolMetadata,
  InboxSourceConnectResult,
  InboxSourceScheduleView,
  InboxSourceStatus,
  InboxSourceSyncResult,
  MemoryMainView,
  SelfUpdateView,
} from "./hostBridge";
import type { McpServerInput, McpServerView } from "./mcpPresets";
import type { SkillDraft } from "./skills";
export type { McpServerInput, McpServerView } from "./mcpPresets";
import type {
  ModelInput,
  ModelRef,
  ProviderDetail,
  ProviderInput,
  ProviderListItem,
  ProviderOAuthSessionState,
  ProviderRefreshResult,
  ProviderTestResult,
  VaultStatusView,
} from "./providers";
import type { ChatUntrustedBlock, ChatImageAttachment, ChatFileAttachment, ChatResourceText } from "./chatResource";
import type { MessageAcceptance, ChatHistoryMessage, ChatStreamEvent } from "./chatStream";
import type { PluginManagementApi } from "./pluginManagement";
import type {
  BackupArchiveInspection,
  BackupArchiveSummary,
  BackupExportSummary,
  BackupRestorePreparation,
  BackupRestoreStatus,
} from "./backup";
export type {
  BackupArchiveInspection,
  BackupArchiveSummary,
  BackupExportSummary,
  BackupRestorePreparation,
  BackupRestoreResult,
  BackupRestoreStatus,
} from "./backup";
import type { ResourceApi } from "./resourceIpc";
export type { ArtifactDetailView, ArtifactLocationState, TaskDetailView } from "./resourceIpc";
import type { CursorPage } from "./pagination";
import type { SkillDeleteImpact, SkillDetailView, SkillResourcePreview } from "./skills";
export type { SkillDeleteImpact, SkillDetailView, SkillResourcePreview, SkillEntryView, SkillFrontmatterView, SkillResourceNode } from "./skills";
import type { TaskApi } from "./taskIpc";
import type { NotificationDesktopApi } from "./notifications";
import type { ProposalApi } from "./proposalStatus";
import type { LightAppsApi } from "./lightApps";
export type { LightAppKind, LightAppManifest, LightAppStatus, LightAppView, LightAppsApi } from "./lightApps";
export interface BrowserTabSnapshot {
  readonly threadId?: string;
  readonly tabId: string;
  readonly profileId: string;
  readonly url: string;
  readonly title: string;
  /** The page is still loading. */
  readonly loading: boolean;
  /** The page's process died and the page is being reopened in this tab. */
  readonly crashRecovering?: boolean;
  readonly canGoBack?: boolean;
  readonly canGoForward?: boolean;
  readonly favicon?: string | null;
  /** Legacy Electron only: this tab currently lives in its own standalone window. */
  readonly poppedOut?: boolean;
  /** Navigation failure recorded on this tab, so one tab's error does not appear on another. */
  readonly lastLoadError?: string;
}
import type { SkillEntryView } from "./skills";
/** The skills other tools keep on this machine: how many there are, and whether the boss is offered them. */
export interface GlobalSkillsSetting {
  readonly enabled: boolean;
  readonly available: number;
}
export type BrowserControlMode = "idle" | "acting" | "user_control" | "handoff";

export interface BrowserAgentStatus {
  readonly threadId?: string;
  readonly mode: BrowserControlMode;
  readonly tabId: string | null;
  readonly actionLabel: string | null;
  readonly reason: string | null;
}

export type BrowserChromeMode = "idle" | "embedded" | "headed";

export type BrowserRuntimeKind = "chrome-profile" | "electron-legacy";
export type BrowserRuntimeState = "idle" | "headless" | "login_window" | "user_control";

/** In-memory preview of the current viewport, never saved as an artifact. */
export interface BrowserPreviewFrame {
  readonly dataUrl: string;
  readonly width: number;
  readonly height: number;
}

export type BrowserManualInput =
  | { readonly type: "click"; readonly x: number; readonly y: number; readonly button?: "left" | "right"; readonly clickCount?: number }
  | { readonly type: "wheel"; readonly x: number; readonly y: number; readonly deltaX: number; readonly deltaY: number }
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "key"; readonly key: string; readonly code: string; readonly keyCode: number; readonly modifiers: number };

export interface BrowserLiveState {
  readonly activeTabId: string | null;
  readonly activeProfileId: string | null;
  readonly url: string;
  readonly title: string;
  readonly overlaySnapshotUrl: string | null;
  readonly chromeMode?: BrowserChromeMode;
  /** Which page engine this app is running: real Chrome profiles or the Electron embedded view. */
  readonly runtime?: BrowserRuntimeKind;
  /** For the real-Chrome runtime: what its process/control state is right now. */
  readonly browserRuntimeState?: BrowserRuntimeState;
  /** Per-identity Chrome process state, so a freshly opened Workbench tab shows the right state. */
  readonly runtimeProfiles?: Readonly<Record<string, BrowserRuntimeState>>;
  /** Per-identity error text for the real-Chrome runtime, so one identity's failure does not cover another. */
  readonly runtimeErrors?: Readonly<Record<string, string>>;
  /** Identities whose handoff is still waiting; lets the UI keep one card per pending identity. */
  readonly pendingHandoffProfiles?: readonly string[];
  /** Identities currently controlled by the person inside the existing headless process. */
  readonly inlineControlOwners?: Readonly<Record<string, string>>;
  readonly inlineControlProfiles?: readonly string[];
  readonly inlineControlPendingProfiles?: readonly string[];
  readonly cdpEndpoint?: string | null;
  readonly tabs: Readonly<Record<string, BrowserTabSnapshot>>;
  readonly agentStatus?: BrowserAgentStatus;
  readonly lastDownload?: {
    readonly fileName: string;
    readonly savePath: string;
    readonly at: string;
  } | null;
  readonly lastAutoBoundSite?: {
    readonly siteId: string;
    readonly domain: string;
    readonly profileId: string;
    readonly profileName: string;
    readonly at: string;
  } | null;
  readonly lastError?: string | null;
}

export type TerminalOwnerKind = "user" | "agent";

export interface TerminalSessionInfo {
  readonly id: string;
  readonly cwd: string;
  readonly title: string;
  readonly shell: string;
  readonly owner: TerminalOwnerKind;
  readonly sandboxed: boolean;
  readonly threadId?: string | null;
  readonly command?: string | null;
  readonly status: "running" | "exited";
  readonly exitCode: number | null;
  readonly createdAt: string;
}

export type TerminalEvent =
  | { readonly type: "created"; readonly session: TerminalSessionInfo }
  | { readonly type: "data"; readonly sessionId: string; readonly data: string }
  | { readonly type: "exit"; readonly sessionId: string; readonly exitCode: number | null }
  | { readonly type: "closed"; readonly sessionId: string };

export interface BrowserViewportRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface ModelSummary {
  readonly provider: string;
  readonly providerName: string;
  readonly modelId: string;
  readonly name: string;
  readonly contextWindow?: number;
  readonly maxTokens?: number;
  readonly hasAuth: boolean;
  readonly enabled: boolean;
  readonly isLoopback: boolean;
  /**
   * Whether the model's provider is switched on. Absent means on. A model whose provider is off is
   * left out of the pickers — except where it is the model already in use, which is never taken away.
   */
  readonly providerEnabled?: boolean;
  /** The thinking levels this model itself supports; absent for a model without reasoning. */
  readonly thinkingLevels?: readonly string[];
}

export interface TelemetrySummary {
  readonly totalRuns: number;
  readonly failedRuns: number;
  readonly totalToolCalls: number;
  readonly totalToolErrors: number;
  readonly totalBlockedToolCalls: number;
  readonly totalRejectedToolCalls: number;
  readonly toolErrorRate: number;
  readonly runFailureRate: number;
  readonly medianStartContextTokens: number;
  readonly totalCostUsd?: number;
  readonly todayCostUsd?: number;
  readonly weekCostUsd?: number;
  readonly goalSummaries: readonly TelemetryGroupSummary[];
  readonly rhythmSummaries: readonly TelemetryGroupSummary[];
  readonly recentRuns: readonly RunTelemetryRecord[];
}

export interface TelemetryGroupSummary {
  readonly id: string;
  readonly label: string;
  readonly runs: number;
  readonly failedRuns: number;
  readonly totalTokens: number;
  readonly costUsd: number;
  readonly successRate: number;
}

/** What may be written to a conversation as it is shown: its name, pin, bound directories, and archiving. */
export interface ChatThreadPatch {
  readonly title?: string;
  readonly partnerId?: string;
  readonly pinned?: boolean;
  readonly archived?: boolean;
  /** The whole authorized list, in the person's order; the first is the working directory. */
  readonly workspacePaths?: readonly string[];
  /** One directory: replaces the list with it, or clears it when null. */
  readonly workspacePath?: string | null;
}

/** Something the host has to tell the person, shown as a card they can dismiss or act on. */
export interface AppNotice {
  readonly id: string;
  readonly title: string;
  readonly body: string;
  /** What the card's one button does; no button when absent. */
  readonly action: "open-data-dir" | "continue-thread" | "open-telemetry" | "open-goals" | null;
  readonly actionLabel: string | null;
  /** Target conversation when `action === "continue-thread"`. */
  readonly threadId?: string | null;
}

/** What the app holds that pages show. A change to one is told to every page, whoever made it. */
export type Domain = "goals" | "rhythms" | "inbox" | "partners" | "extensions" | "memory" | "apps";

/** What a decision did: the settled approval, and whether "always allow this tool" really took. */
export interface ApprovalResolution {
  readonly approval: ApprovalRecord;
  /** False means the grant was not stored (a destructive tool, or a server the config no longer has). */
  readonly toolGrantApplied: boolean;
}

export interface JinnDesktopApi extends NotificationDesktopApi {
  readonly assets?: import("../../../../packages/host-sdk/src/assetContract").AssetApi;
  /** Told whenever something a page shows has changed — by the person elsewhere, or by the model in a run. */
  onDomainChanged(listener: (domain: Domain) => void): () => void;
  /** A notice the host has for the person, as a card in the app. */
  onAppNotice(listener: (notice: AppNotice) => void): () => void;
  /** The host asks the page to bring one reference into view — a system notice about it was clicked. */
  onFocusResource(listener: (target: { readonly ref: string; readonly page?: string }) => void): () => void;
  readonly resources: Omit<ResourceApi, "listDir"> & {
    listDir(dirPath: string, options?: { readonly includeHidden?: boolean }): Promise<WorkspaceDirListing>;
  };
  /** Named directory groups, and the individual directories used before. */
  readonly workspaces: WorkspaceApi;
  /** Local light apps under `~/.jinn/apps`: what they are, and starting and stopping them. */
  readonly apps: LightAppsApi;
  readonly sideChat: SideChatApi;
  readonly room: (id:string,input:import("./room").RoomRequest)=>Promise<import("./room").RoomView>;
  readonly onRoomChanged: (listener:(event:{id:string;seq:number})=>void)=>()=>void;
  readonly chat: {
    listThreads(): Promise<readonly ThreadRecord[]>;
    loadMessages(threadId: string): Promise<readonly ChatHistoryMessage[]>;
    createThread(input: { readonly partnerId?: string; readonly goalId?: string; readonly workspacePath?: string | null; readonly title?: string }): Promise<ThreadRecord>;
    updateThread(threadId: string, patch: ChatThreadPatch): Promise<ThreadRecord>;
    deleteThread(threadId: string): Promise<boolean>;
    stageAttachment(input: { readonly fileName: string; readonly mimeType: string; readonly dataBase64: string }): Promise<ChatFileAttachment>;
    /**
     * Resolves as soon as the message is accepted (handed to a running turn, or a new turn started) —
     * never waits for the model. Progress arrives as `onEvent` stream events.
     */
    sendMessage(input: {
      readonly threadId: string;
      readonly text: string;
      readonly model?: ModelSelection;
      /** Optional session-level mode override for direct-chat partners (e.g. ACP session mode). */
      readonly modeOverride?: string | null;
      /** This turn's thinking level, chosen in the composer; absent follows the model and task. */
      readonly thinkingLevel?: string;
      /** Legacy session-history resend only; new image intake uses opaque handles. */
      readonly images?: readonly ChatImageAttachment[];
      /** Opaque image attachment handles; bytes are resolved in the main process at the model boundary. */
      readonly imageAttachmentIds?: readonly string[];
      readonly attachmentIds?: readonly string[];
      readonly untrustedBlocks?: readonly ChatUntrustedBlock[];
    }): Promise<MessageAcceptance>;
    /** Head of a file resource's readable text (fails with a three-part message if it is gone). */
    readResource(attachmentId: string): Promise<ChatResourceText>;
    /** Loads image bytes only while rendering an explicit preview. */
    readImageResource(attachmentId: string): Promise<string>;
    /** Opens a disposable copy of the file with its original name in the default app. */
    openResource(attachmentId: string): Promise<void>;
    revealResource(attachmentId: string): Promise<void>;
    stop(threadId: string): Promise<void>;
    getContextSummary(threadId: string): Promise<import("./contextSummary").ThreadContextSummaryView | null>;
    onExternalMessageAccepted?(listener: (threadId: string) => void): () => void;
    onEvent(listener: (event: ChatStreamEvent) => void): () => void;
  };
  readonly browser: {
    listProfiles(): Promise<readonly BrowserProfileConfig[]>;
    getIdentitySnapshot(): Promise<BrowserIdentitySnapshot>;
    upsertProfile(input: BrowserProfileUpsertInput): Promise<BrowserIdentitySnapshot>;
    setDefaultProfile(profileId: string): Promise<BrowserIdentitySnapshot>;
    deleteProfile(profileId: string): Promise<BrowserIdentitySnapshot>;
    upsertSite(input: BrowserSiteUpsertInput): Promise<BrowserIdentitySnapshot>;
    deleteSite(siteId: string): Promise<BrowserIdentitySnapshot>;
    reorderProfiles(orderedProfileIds: readonly string[]): Promise<BrowserIdentitySnapshot>;
    setSiteRoutingEnabled(siteId: string, enabled: boolean): Promise<BrowserIdentitySnapshot>;
    /** The browser steps the person said to always be asked about. */
    listAlwaysAskRules(): Promise<readonly BrowserAlwaysAskRule[]>;
    addAlwaysAskRule(rule: BrowserAlwaysAskRule): Promise<readonly BrowserAlwaysAskRule[]>;
    removeAlwaysAskRule(rule: BrowserAlwaysAskRule): Promise<readonly BrowserAlwaysAskRule[]>;
    listMandates(threadId?: string): Promise<readonly BrowserMandate[]>;
    revokeMandate(threadId: string, site?: string, scopeId?: string, profileId?: string): Promise<readonly BrowserMandate[]>;
    pickChromeDirectory(): Promise<string | null>;
    syncFromChrome(options?: ChromeSyncOptions): Promise<ChromeSyncResult>;
    openTab(tabId: string, profileId: string, url?: string, threadId?: string): Promise<void>;
    closeTab(tabId: string): Promise<void>;
    /** Tells the host which rendered browser tab is active, so approval sites match what the person sees. */
    setActiveTab(tabId: string): Promise<void>;
    getLiveState(): Promise<BrowserLiveState>;
    getPreview(profileId: string, tabId: string): Promise<BrowserPreviewFrame | null>;
    sendManualInput(profileId: string, tabId: string, input: BrowserManualInput): Promise<void>;
    setViewport(tabId: string | null, bounds: BrowserViewportRect | null, profileId?: string): Promise<void>;
    goBack(tabIdOrProfileId: string): Promise<void>;
    goForward(tabIdOrProfileId: string): Promise<void>;
    reload(tabIdOrProfileId: string): Promise<void>;
    stopLoading(tabIdOrProfileId: string): Promise<void>;
    openDevTools(tabIdOrProfileId: string): Promise<void>;
    openExternal(url: string): Promise<void>;
    takeOver(tabIdOrProfileId?: string, reason?: string): Promise<void>;
    handBack(tabIdOrProfileId?: string): Promise<boolean>;
    /** Opens the identity's dedicated visible Chrome login window (real-Chrome runtime only). */
    loginIdentity(profileId?: string, url?: string): Promise<void>;
    /** Shows the page in a standalone window; who controls it does not change. */
    popOut(tabIdOrProfileId?: string): Promise<boolean>;
    /** Brings the page back into the pane; who controls it does not change. */
    dock(tabIdOrProfileId?: string): Promise<boolean>;
    /** Ends the wait for the person because they chose not to do what the agent asked. */
    declineHandoff(threadId?: string): Promise<boolean>;
    clearSession(profileId: string): Promise<void>;
    completeHandoff(profileId: string): Promise<boolean>;
    /** Opens a file a browser call saved (screenshot, PDF, download): only paths under the artifacts directory. */
    openArtifact(path: string): Promise<void>;
    /** Shows that file in the Finder. */
    revealArtifact(path: string): Promise<void>;
    setOverlayActive(active: boolean): Promise<string | null>;
    onState(listener: (state: BrowserLiveState) => void): () => void;
  };
  readonly terminal: {
    create(input: {
      readonly cwd: string;
      readonly cols?: number;
      readonly rows?: number;
      readonly title?: string;
    }): Promise<TerminalSessionInfo>;
    list(): Promise<readonly TerminalSessionInfo[]>;
    write(sessionId: string, data: string): Promise<void>;
    resize(sessionId: string, cols: number, rows: number): Promise<void>;
    close(sessionId: string): Promise<boolean>;
    getSnapshot(sessionId: string): Promise<string>;
    getCleanTail(sessionId: string, maxLines?: number): Promise<string>;
    onEvent(listener: (event: TerminalEvent) => void): () => void;
  };
  readonly providers: {
    list(): Promise<readonly ProviderListItem[]>;
    detail(providerId: string): Promise<ProviderDetail | null>;
    create(input: ProviderInput): Promise<ProviderDetail>;
    update(providerId: string, patch: Partial<Omit<ProviderInput, "id">>): Promise<ProviderDetail>;
    delete(providerId: string): Promise<void>;
    setKey(providerId: string, apiKey: string): Promise<void>;
    clearKey(providerId: string): Promise<void>;
    listEnabled(): Promise<readonly ModelRef[]>;
    enableModel(ref: ModelRef): Promise<readonly ModelRef[]>;
    disableModel(ref: ModelRef): Promise<readonly ModelRef[]>;
    /**
     * Switches a provider off for the model picker or back on, built-in or custom alike. Its key,
     * models and the conversations running on it are left exactly as they are.
     */
    setProviderEnabled(providerId: string, enabled: boolean): Promise<void>;
    addModel(providerId: string, input: ModelInput): Promise<ProviderDetail>;
    deleteModel(providerId: string, modelId: string): Promise<ProviderDetail>;
    /**
     * Says whether a model takes images, where its service did not say. A model nobody said so for
     * never receives an image.
     */
    setModelAcceptsImage(providerId: string, modelId: string, acceptsImage: boolean): Promise<ProviderDetail>;
    refreshModels(providerId: string): Promise<ProviderRefreshResult>;
    test(providerId: string): Promise<ProviderTestResult>;
    startOAuth(providerId: string): Promise<ProviderOAuthSessionState>;
    submitOAuthPrompt(sessionId: string, promptId: string, value: string): Promise<void>;
    cancelOAuth(providerId: string): Promise<void>;
    getOAuthState(providerId: string): Promise<ProviderOAuthSessionState | null>;
    logout(providerId: string): Promise<void>;
    openOAuthUrl(url: string): Promise<void>;
    onOAuthState(listener: (state: ProviderOAuthSessionState) => void): () => void;
    vaultStatus(): Promise<VaultStatusView>;
    retryVaultUnlock(): Promise<VaultStatusView>;
  };
  readonly inbox: {
    list(status?: InboxItemStatus): Promise<readonly InboxItemRecord[]>;
    /** Complete keyset list with status/source/date/search and total count. */
    page(query?: InboxListQuery): Promise<CursorPage<InboxItemRecord>>;
    countByStatus(query?: Pick<InboxListQuery, "sourceExtensionId" | "search" | "from" | "to">): Promise<InboxStatusCounts>;
    /** Rollout rework #7: one conversation's items across all statuses — what the session detail shows. */
    listByThread(threadId: string): Promise<readonly InboxItemRecord[]>;
    /** Review recheck #5: fetches one item by id, even when it sits beyond the listing window. */
    readItem(itemId: string): Promise<InboxItemRecord | null>;
    capture(input: { readonly title: string; readonly parts: readonly InboxPart[] }): Promise<InboxItemRecord>;
    updateStatus(itemId: string, status: InboxItemStatus, threadId?: string): Promise<InboxItemRecord>;
    convertToTask(input: {
      readonly itemId: string;
      readonly goalId?: string | null;
      readonly title?: string;
      readonly description?: string;
      readonly nextAction?: string | null;
      readonly priority?: number;
      readonly dueAt?: string | null;
      readonly markProcessed?: boolean;
      readonly threadId?: string | null;
    }): Promise<{ readonly task: TaskRecord; readonly item: InboxItemRecord }>;
    deleteItem(itemId: string): Promise<boolean>;
    listSources(): Promise<readonly InboxSourceStatus[]>;
    /** The source card is the only editor of its one automatic sync plan. */
    setSourceSchedule(sourceId: string, input: { readonly enabled: boolean; readonly intervalMinutes: 5 | 15 | 30 | 60 | 180 }): Promise<InboxSourceScheduleView | undefined>;
    clearSourceSchedule(sourceId: string): Promise<boolean>;
    syncSource(sourceId: string, options?: { readonly maxResults?: number }): Promise<InboxSourceSyncResult>;
    connectSource(sourceId: string, options?: Readonly<Record<string, string>>): Promise<InboxSourceConnectResult>;
    disconnectSource(sourceId: string, accountKey?: string): Promise<{ readonly disconnected: boolean; readonly message: string }>;
  };
  readonly goals: {
    listGoals(): Promise<readonly GoalRecord[]>;
    listTasks(goalId: string): Promise<readonly TaskRecord[]>;
    listArtifacts(goalId: string): Promise<readonly ArtifactRecord[]>;
    /** Fields left out keep their values. */
    upsertGoal(goal: GoalUpsertInput): Promise<GoalRecord>;
    /** Records one measured progress reading (`set` or `delta`) without changing the goal's target or closing status. */
    recordGoalProgress(goalId: string, input: GoalProgressReadingInput): Promise<GoalRecord>;
    deleteGoal(goalId: string): Promise<boolean>;
    listRhythms(): Promise<readonly RhythmRecord[]>;
    /** Fields left out keep their values; the page sends what the person edited, never run state. */
    upsertRhythm(rhythm: Partial<RhythmRecord> & { readonly id?: string }): Promise<RhythmRecord>;
    deleteRhythm(rhythmId: string): Promise<boolean>;
    toggleRhythm(rhythmId: string, enabled: boolean): Promise<RhythmRecord>;
    /** Starts a scheduled run and returns once its running state is persisted. */
    startRhythmNow(rhythmId: string): Promise<void>;
    triggerRhythmNow(rhythmId: string): Promise<void>;
    listRunningRhythms(): Promise<readonly string[]>;
    cancelRhythm(rhythmId: string): Promise<boolean>;
  } & TaskApi;
  readonly partners: {
    list(): Promise<readonly PartnerConfig[]>;
    listRuntimes(): Promise<readonly HostPartnerRuntimeInfo[]>;
    setupRuntime(runtimeId: PartnerRuntimeKind, values: Readonly<Record<string, string>>): Promise<HostPartnerRuntimeConnectionStatus>;
    discoverAgents(): Promise<readonly HostDiscoveredLocalAgent[]>;
    readPrompt(partnerId: string): Promise<string>;
    upsert(config: PartnerConfig, promptMarkdown?: string): Promise<PartnerConfig>;
    /** The person's word on a persona change the model proposed: apply it or drop it. */
    decidePersonaProposal(input: { readonly threadId: string; readonly changeId: string; readonly apply: boolean }): Promise<void>;
    remove(partnerId: string): Promise<boolean>;
    listJobs(parentThreadId?: string): Promise<readonly PartnerJobRecord[]>;
    listArtifacts(jobId: string): Promise<ArtifactRecord[]>;
    cancelJob(jobId: string): Promise<boolean>;
    /** Bounded in-memory live progress snapshot for a partner job; null when unavailable. */
    getJobProgress(jobId: string): Promise<PartnerJobProgressSnapshot | null>;
    /** Throttled live progress stream pushed while partner jobs execute. */
    onJobProgress(listener: (snapshot: PartnerJobProgressSnapshot) => void): () => void;
    checkHealth(partnerId: string): Promise<{ readonly ok: boolean; readonly detail: string }>;
    /**
     * What the partner's own agent offers on a session — the model list above all — read from the
     * agent over the protocol it speaks (only ACP agents can answer). Cached briefly; `force` re-asks.
     */
    probeSessionConfig(partnerId: string | PartnerConfig, force?: boolean): Promise<AcpAgentProbe>;
    /**
     * The partner's persisted probe answer, read from the cache file only — this never spawns a
     * process. Null when there is no stored answer under the partner's current launch configuration.
     */
    getCachedSessionConfig(partnerId: string): Promise<AcpProbeCacheSnapshot | null>;
  };
  readonly memory: {
    /** `MEMORY.md` with its kept versions and the candidates waiting for the person. */
    view(): Promise<MemoryMainView>;
    search(query: string, limit?: number, scope?: "all" | "knowledge"): Promise<readonly import("./hostBridge").MemorySearchHit[]>;
    knowledgeStatus(): Promise<{ readonly total: number; readonly configuredRoots: number; readonly unavailableRoots: readonly string[]; readonly omitted: number; readonly complete: boolean }>;
    listArchivedKnowledge(): Promise<{
      readonly items: readonly {
        readonly archivePath: string;
        readonly root: string;
        readonly archivedAt: string;
        readonly originalRelativePath: string;
        readonly originalRef: string;
        readonly sizeBytes: number;
        readonly mtimeMs: number;
        readonly format: string;
        readonly parseStatus: string;
      }[];
      readonly total: number;
      readonly configuredRoots: number;
      readonly unavailableRoots: readonly string[];
      readonly omitted: number;
      readonly complete: boolean;
      readonly revision: string;
    }>;
    restoreArchivedKnowledge(input: {
      readonly archivePath: string;
      readonly targetRelativePath?: string;
      readonly overwrite?: boolean;
    }): Promise<{
      readonly ref: string;
      readonly path: string;
      readonly title: string;
      readonly restoredFromPath: string;
      readonly format: string;
      readonly parseStatus: string;
      readonly sizeBytes: number;
    }>;
    /** Saves `MEMORY.md` as the person edited it; kept as a new version. */
    saveMain(content: string): Promise<MemoryMainView>;
    /** Puts a kept version back as a new version; fails when it is no longer kept. */
    restoreVersion(versionId: string): Promise<MemoryMainView>;
    /** Takes in the candidates seen in enough conversations; each is shown as a card with undo. */
    consolidate(): Promise<MemoryMainView>;
    /** Puts back what a card's change replaced; the card then says it was undone. */
    undoSelfUpdate(input: { readonly threadId: string; readonly update: SelfUpdateView }): Promise<void>;
    adoptCandidate(input: { readonly entryId: string; readonly supersedesId?: string }): Promise<MemoryMainView>;
    reviseFromUi(input: { readonly entryId: string; readonly expectedContent: string; readonly expectedStatus: "active" | "candidate"; readonly replacement?: string }): Promise<MemoryMainView>;
    listTopicNotes(): Promise<
      readonly {
        readonly topic: string;
        readonly path: string;
        readonly updatedAt: string;
        readonly preview: string;
      }[]
    >;
    readTopicNote(topic: string): Promise<string | null>;
    writeTopicNote(topic: string, content: string): Promise<string>;
    deleteTopicNote(topic: string): Promise<boolean>;
    /** The entries currently in force (review #3): what the session detail can name and link. */
    activeEntries(): Promise<readonly import("@jinn/host-sdk").MemoryEntry[]>;
    listSkills(): Promise<readonly SkillEntryView[]>;
    /** Diagnostics Pi's loader reported, including unlisted malformed skills. */
    listSkillDiagnostics(): Promise<readonly import("./skills").SkillDiagnosticView[]>;
    /** The skills other tools keep on this machine: how many, and whether the boss is offered them. */
    globalSkills(): Promise<GlobalSkillsSetting>;
    /** Offers those skills, or stops offering them. In force from the person's next message. */
    setGlobalSkills(enabled: boolean): Promise<GlobalSkillsSetting & { readonly skills: readonly SkillEntryView[] }>;
    readSkill(filePath: string): Promise<{ readonly content: string; readonly editable: boolean; readonly revision: string }>;
    /** Full discovered-skill detail: metadata, frontmatter, safe resource tree and delete impact. */
    getSkillDetail(filePath: string): Promise<SkillDetailView>;
    /** Reads one file from the discovered skill directory by safe relative path. */
    readSkillResource(filePath: string, relativePath: string): Promise<SkillResourcePreview>;
    saveSkill(name: string, content: string): Promise<{ readonly path: string; readonly skills: readonly SkillEntryView[] }>;
    /** Installs one verified Skill from a public GitHub repository or skill subdirectory. */
    installExternalSkill(source: string): Promise<{ readonly path: string; readonly name: string; readonly description: string; readonly source: string; readonly skills: readonly SkillEntryView[] }>;

    listSkillDrafts(): Promise<readonly SkillDraft[]>;
    approveSkillDraft(id: string): Promise<{ readonly path: string; readonly skills: readonly SkillEntryView[]; readonly reloadError?: string }>;
    discardSkillDraft(id: string): Promise<boolean>;
    /** Updates a personal skill; a supplied revision prevents overwriting a concurrent edit. */
    updateSkill(filePath: string, content: string, revision?: string): Promise<{ readonly path: string; readonly revision: string; readonly skills: readonly SkillEntryView[] }>;
    getSkillDeleteImpact(filePath: string): Promise<SkillDeleteImpact>;
    /** Deletes a personal skill by moving its directory to ~/.jinn/.trash/skills; requires explicit confirmation. */
    deleteSkill(filePath: string, options?: { readonly confirmed?: boolean }): Promise<{ readonly deleted: boolean; readonly trashPath: string | null; readonly skills: readonly SkillEntryView[] }>;
    restoreSkill(trashPath: string): Promise<{ readonly path: string; readonly skills: readonly SkillEntryView[] }>;
    openHomeDir(): Promise<void>;
  };
  readonly approvals: {
    listPending(): Promise<readonly ApprovalRecord[]>;
    resolve(approvalId: string, decision: "approved" | "denied", note?: string, alwaysAllowTool?: boolean, allowSameSite?: boolean): Promise<ApprovalResolution>;
    listToolGrants(): Promise<readonly ApprovedToolGrant[]>;
    revokeToolGrant(toolName: string): Promise<readonly ApprovedToolGrant[]>;
    getPermissionPolicy(): Promise<PermissionPolicy>;
    getConversationPermission(threadId: string): Promise<ConversationPermissionView>;
    setConversationPermission(threadId: string, preset: ConversationPermissionPreset): Promise<ConversationPermissionView>;
    updatePermissionPolicy(patch: Partial<Omit<PermissionPolicy, "schemaVersion">>): Promise<PermissionPolicy>;
  };
  /** Steps runs nobody watched handed to the person; each waits for their word. */
  readonly proposals: ProposalApi;
  readonly settings: {
    getConfig(): Promise<AppConfig>;
    updateConfig(patch: Partial<AppConfig>): Promise<AppConfig>;
    listModels(): Promise<readonly ModelSummary[]>;
    listExtensions(): Promise<readonly ManagedExtensionInfo[]>;
    listToolMetadata(): Promise<readonly HostToolMetadata[]>;
    listExtensionConfigs(): Promise<readonly ExtensionConfigPanelSnapshot[]>;
    saveExtensionConfig(
      extensionId: string,
      values: Readonly<Record<string, string | boolean>>,
    ): Promise<ExtensionConfigActionResult>;
    runExtensionAction(
      extensionId: string,
      actionId: string,
      values?: Readonly<Record<string, string | boolean>>,
    ): Promise<ExtensionConfigActionResult>;
    createLocalExtension(
      slug: string,
      code: string,
    ): Promise<{ readonly path: string; readonly extensions: readonly ManagedExtensionInfo[] }>;
    reloadExtensions(): Promise<readonly ManagedExtensionInfo[]>;
    toggleExtension(id: string, enabled: boolean): Promise<readonly ManagedExtensionInfo[]>;
    addPackage(packageSource: string): Promise<readonly ManagedExtensionInfo[]>;
    /** Takes a package out of the configuration; nothing on disk is removed. */
    removePackage(id: string): Promise<readonly ManagedExtensionInfo[]>;
    upsertMcpServer(serverId: string, config: McpServerInput): Promise<readonly ManagedExtensionInfo[]>;
    removeMcpServer(serverId: string): Promise<readonly ManagedExtensionInfo[]>;
    /** Every configured MCP server as it is stored — secrets only as `keychain:` references where they were saved that way. */
    listMcpServers(): Promise<readonly McpServerView[]>;
    /** Keeps one key for an MCP server in the Keychain; an empty value removes it. */
    saveMcpSecret(name: string, value: string): Promise<void>;
    getTelemetrySummary(): Promise<TelemetrySummary>;
    /** The complete run history with a server filter and stable keyset pagination. */
    pageRunTelemetry(query?: RunTelemetryListQuery): Promise<CursorPage<RunTelemetryRecord>>;
    pickDirectory(): Promise<string | null>;
    /** Asks where, then writes one file with the settings, the knowledge and every row; `null` when cancelled. */
    exportBackup(): Promise<BackupExportSummary | null>;
    /** The latest outward actions and how each ended: committed, failed, or of unknown outcome. */
    listActionAudits(limit?: number): Promise<readonly ActionAuditRecord[]>;
    /** Complete history with server filter, unresolved count and stable pagination. */
    pageActionAudits(query?: ActionAuditListQuery): Promise<CursorPage<ActionAuditRecord>>;
    countUnresolvedActionAudits(): Promise<number>;
    /** Records the person's verification of an unknown outcome; never rewrites execution status. */
    verifyActionAudit(input: ActionAuditVerificationInput): Promise<ActionAuditRecord>;
    exportBackupArchive(targetDir?: string): Promise<BackupArchiveSummary | null>;
    inspectBackupArchive(archiveDir: string): Promise<BackupArchiveInspection>;
    chooseBackupArchivePath(kind: "export" | "restore"): Promise<string | null>;
    /** Validates and stages an archive, then hands off to the next launch for the switch. */
    prepareBackupRestore(archiveDir: string): Promise<BackupRestorePreparation>;
    getBackupRestoreStatus(): Promise<BackupRestoreStatus>;
    cancelPendingBackupRestore(): Promise<boolean>;
    clearBackupRestoreResult(): Promise<void>;
    /** Said once the page can hear notices; what the host held for it is sent right after. */
    rendererReady(): Promise<void>;
    openDataDir(): Promise<void>;
    getGitDiff(cwd: string): Promise<GitWorkspaceDiffResult>;
  } & PluginManagementApi;
}
