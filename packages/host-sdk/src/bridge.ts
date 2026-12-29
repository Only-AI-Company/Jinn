/** The bridge interface and its request/result shapes; separate so runtime helpers need only the type. */

import type {
  AssetDiscovery,
  AssetInput,
  AssetLinkRecord,
  AssetPatch,
  AssetRecord,
  AssetSchema,
  AssetSearchInput,
  AssetType,
  AssetTypeDefinition,
  AssetWriteResult,
  RegisterAssetTypeInput,
} from "./assetContract";
import type {
  InboxConnectField,
  InboxSourceFreshness,
  InboxSourceScheduleView,
  InboxSourceStatus,
  InboxSourceSyncStatus,
} from "./inboxSchedule";
import type {
  HostActionAuditRecord,
  HostApprovalRecord,
  HostApprovalStatus,
  HostBrowserState,
  HostExtensionCursorRecord,
  HostInboxItemRecord,
  HostInboxItemStatus,
  HostInboxPart,
  HostManagedExtensionInfo,
  HostDiscoveredLocalAgent,
  HostPartnerConfig,
  HostPartnerJobRecord,
  HostPartnerJobListQuery,
  HostPartnerJobPage,
  HostPartnerRuntimeInfo,
  HostPartnerUpsert,
  HostRhythmRecord,
  HostRunTelemetryRecord,
  HostSessionScope,
  HostSkillInfo,
  HostTaskRecord,
  HostToolMetadata,
  MemoryChangeReceipt,
  MemoryEntry,
  MemoryEntryKind,
  MemorySearchHit,
} from "./records";
import type {
  BrowserActivePageSummary,
  BrowserHandoffResult,
  BrowserIdentitySwitchResult,
  BrowserSiteBindResult,
} from "./browserBridge";
export * from "./browserBridge";
import type { BrowserStepFacts } from "./browserIntent";
import type { BrowserScopeDecision, BrowserScopeRequest } from "./browserScope";
import type {
  HostTerminalReadInput,
  HostTerminalReadResult,
  HostTerminalSessionView,
  HostTerminalStartInput,
  HostTerminalStopResult,
  HostTerminalWaitInput,
  HostTerminalWaitResult,
  HostTerminalWriteInput,
} from "./terminalBridge";
export * from "./terminalBridge";
import type { ExtensionConfigRegistration, ExtensionLifecycle, ExtensionLifecycleAction, ExtensionConfigActionResult } from "./extensionConfig";
import type { HostChannelsFacet } from "./channelBridge";
export * from "./channelBridge";
import type { HostGoalsFacet } from "./goalsBridge";
export * from "./goalsBridge";
import type {
  ApprovalDecisionResult,
  ApprovalGrantScope,
  ApprovalRequestInput,
  SafetyToolEvaluationInput,
  SafetyToolEvaluationResult,
  ToolPreApprovalChecker,
  ToolRiskClassifier,
} from "./safetyBridge";
export * from "./safetyBridge";

/** Where a tool return too large for the model was saved whole. What the model is shown is `toolResultBudget.ts`'s to say. */
export interface BlobSpillResult {
  readonly blobPath: string;
  readonly totalBytes: number;
}

export interface PartnerDelegateInput {
  readonly parentThreadId: string;
  readonly partnerId: string;
  /** The concrete objective and task instructions. */
  readonly prompt: string;
  /** Explicit deliverable contract; helps the worker and reviewer distinguish execution from acceptance. */
  readonly expectedOutput?: string;
  /** Explicitly selected resource refs only (attachment/file/artifact/url). Never infer all thread attachments. */
  readonly contextRefs?: readonly string[];
  /** Target directory; omitted uses the partner's configured default working directory. */
  readonly cwd?: string;
  /**
   * Explicit continuation seed (S1): continue THIS job's session — same partner, same directory,
   * already terminal, carrying a persisted session reference. Omitted (the default) always starts
   * a fresh session; anything that fails validation refuses the dispatch rather than degrading.
   */
  readonly continueJobId?: string;
  /** Calling Pi session id for host-side owner tool enforcement. */
  readonly sessionId?: string;
  /**
   * The whole collaboration binding as ONE group: binds the dispatched job to a collaborated
   * Task under its current revision. The host derives phase/role and injects the acceptance
   * contract itself; both source grants (task_manage + partner_delegate) are verified host-side.
   * Omitted → a plain independent delegation, exactly as before.
   */
  readonly collaboration?: {
    readonly taskId: string;
    readonly expectedRevision: number;
    readonly operationId: string;
    readonly requestDigest?: string;
  };
}

export interface InboxIngestInput {
  readonly sourceExtensionId: string;
  readonly externalId: string | null;
  readonly title: string;
  readonly parts: readonly HostInboxPart[];
  readonly snapshotText?: string | null;
}

export interface InboxSourceSyncResult {
  readonly sourceId: string;
  readonly ingestedCount: number;
  readonly deduplicatedCount: number;
  readonly summary: string;
}

export interface InboxSourceConnectResult {
  readonly connected: boolean;
  readonly accountSummary: string | null;
  readonly message: string;
}

export interface InboxSourceRegistration {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly extensionId: string;
  getStatus(): Promise<Omit<InboxSourceStatus, "id" | "name" | "description" | "extensionId" | "sourceExtensionId" | "connectFields" | "available">>;
  syncNow(options?: { readonly maxResults?: number }): Promise<Omit<InboxSourceSyncResult, "sourceId">>;
  /** `connectFields` say what `options` holds, key for key; the page draws them and nothing else. */
  connectFields?: readonly InboxConnectField[];
  connect?(options?: Readonly<Record<string, string>>): Promise<InboxSourceConnectResult>;
  disconnect?(accountKey?: string): Promise<{ readonly disconnected: boolean; readonly message: string }>;
}

export interface OAuthProviderSpec {
  readonly slotKey: string;
  readonly authorizationEndpoint: string;
  readonly tokenEndpoint: string;
  readonly clientId: string;
  readonly clientSecret?: string;
  readonly scopes: readonly string[];
  readonly extraAuthParams?: Readonly<Record<string, string>>;
  readonly callbackPath?: string;
  readonly label?: string;
  readonly timeoutMs?: number;
  /** Aborting it ends the wait for the browser and nothing is stored; the loopback listener closes at once. */
  readonly signal?: AbortSignal;
}

export interface OAuthAccountSummary {
  readonly slotKey: string;
  readonly expires: number;
  readonly scope?: string;
  readonly label?: string;
}

export interface OAuthRefreshSpec {
  readonly tokenEndpoint: string;
  readonly clientId: string;
  readonly clientSecret?: string;
}

export interface HostAttachmentParser {
  readonly id: string;
  readonly label: string;
  supports(fileName: string, mimeType: string): boolean;
  extractText(filePath: string, bytes: Uint8Array): Promise<string>;
  /** Security validation failures must reject intake; ordinary extraction failures remain non-fatal. */
  isFatalError?(error: unknown): boolean;
}

export interface HostMcpServerConfig {
  readonly command?: string;
  readonly args?: readonly string[];
  readonly url?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly headers?: Readonly<Record<string, string>>;
  /** Prevent provider-native tools from being offered to the Agent when Host uses the server internally. */
  readonly exposure?: "direct" | "deferred" | "codemode" | "hidden";
  readonly enabled: boolean;
}

/** A Pi package can provision only an HTTP MCP server in its own namespace. */
export interface HostOwnedMcpServerConfig {
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly exposure?: "direct" | "deferred" | "codemode" | "hidden";
  readonly enabled: boolean;
}

export interface JinnHostBridge {
  readonly protocolVersion: 1;
  /** MCP broker plus an owner-scoped operation for configuring this package’s own server. */
  readonly mcp: import("./runtimeExtension").RuntimeMcpClient & {
    /** Configure only the caller package’s own MCP server, under its Host-assigned extension ID. */
    configureServer?(serverId: string, config: HostOwnedMcpServerConfig): Promise<readonly HostManagedExtensionInfo[]>;
  };

  readonly resolveThreadId: (sessionIdOrThreadId: string, sessionFile?: string | null) => string;

  readonly safety: {
    getAuthorizedWorkspaces(threadId: string): Promise<readonly string[]>;
    evaluateToolCall(input: SafetyToolEvaluationInput): Promise<SafetyToolEvaluationResult>;
    finishApprovedToolCall(input: {
      readonly sessionId: string;
      readonly sessionFile?: string | null;
      readonly toolCallId: string;
      readonly toolName: string;
      readonly approvalId: string;
      readonly idempotencyKey: string;
      readonly targetSummary: string;
      readonly isError: boolean;
      readonly receiptPreview: string;
    }): Promise<void>;
    /**
     * A run of this session is over — it finished, was stopped, or was ended by the host. Nothing it
     * had approved can run any more, so its place is given back; nothing it still waits for can be
     * approved into a running action, so that is taken back too.
     */
    endRun(input: { readonly sessionId: string; readonly sessionFile?: string | null }): Promise<void>;
    /** Classifies calls of `toolName` made by one session, which keeps the classifier until it is retired. */
    registerRiskClassifier(sessionId: string, toolName: string, classifier: ToolRiskClassifier): void;
    /** Registers an optional pre-approval check for `toolName`; its note is shown on the approval/proposal card without altering replay arguments. */
    registerPreApprovalCheck?(toolName: string, checker: ToolPreApprovalChecker): void;
    /** Names the partner a worker session works for, so its approvals are recorded under it. */
    registerSessionPartner(sessionId: string, partnerId: string): void;
    requestApproval(input: ApprovalRequestInput): Promise<ApprovalDecisionResult>;
    listPendingApprovals(threadId?: string): Promise<readonly HostApprovalRecord[]>;
    checkIdempotency(idempotencyKey: string): Promise<HostActionAuditRecord | null>;
    recordActionAudit(record: Omit<HostActionAuditRecord, "id" | "createdAt">): Promise<HostActionAuditRecord>;
    redactSecrets(text: string, scopeId?: string): Promise<string>;
    /**
     * Restores scoped `[REDACTED:<KIND>_<id>]` placeholders back to plaintext inside tool arguments
     * for authorized local execution boundaries (`write`/`edit` and trusted/approved local shell).
     * Never restores into outbound/network/browser/memory tools; returns `null` when unchanged or disallowed.
     */
    restoreToolInput?(input: {
      readonly sessionId: string;
      readonly sessionFile?: string | null;
      readonly toolName: string;
      readonly input: Record<string, unknown>;
      readonly approvedByOwner?: boolean;
    }): Promise<Record<string, unknown> | null>;
    spillLargeOutput(label: string, content: string): Promise<BlobSpillResult>;
    recordRunTelemetry(record: Omit<HostRunTelemetryRecord, "id" | "createdAt">): Promise<void>;
  };

  /**
   * Lean browser orchestration boundary. Actual browser automation tools come directly from
   * official `@playwright/mcp` via Pi 1.8.0's native MCP extension against Jinn's isolated Chrome
   * CDP endpoint; the host owns only identity isolation, takeover gating, and live Workbench sync.
   */
  readonly browser: {
    describeState(sessionId?: string): Promise<HostBrowserState>;
    getIdentityPrompt(threadId?: string): Promise<string>;
    getActivePage(threadId?: string): Promise<BrowserActivePageSummary>;
    /** Switches the active Chrome identity (`profileId` or domain routing for `url`), scoped to `threadId` when provided. */
    switchIdentity(profileId?: string, url?: string, threadId?: string): Promise<BrowserIdentitySwitchResult>;
    /** Persists a domain-to-identity routing rule in `browser-identities.json` so future navigations auto-route. */
    bindSite(input: {
      readonly profileId: string;
      readonly url: string;
      readonly name?: string;
      readonly purpose?: string;
    }, sessionId?: string): Promise<BrowserSiteBindResult>;
    /** F-24: all persisted site→identity bindings (bookmark-only entries excluded). */
    listSiteBindings(sessionId?: string): Promise<ReadonlyArray<{ readonly siteId: string; readonly domain: string; readonly url: string; readonly profileId: string; readonly profileName: string; readonly name: string; readonly purpose: string }>>;
    /** F-24: removes a persisted binding by site id. */
    unbindSite(siteId: string, sessionId?: string): Promise<void>;
    /** Prepares non-blocking per-call routing/UI metadata before Playwright MCP serializes execution. */
    beginAgentTool(
      toolName: string,
      actionLabel: string,
      navigateUrl?: string,
      signal?: AbortSignal,
      threadId?: string,
      toolCallId?: string,
    ): Promise<number>;
    /** Completes Workbench status tracking and refreshes live UI state after a browser tool finishes. */
    endAgentTool(token: number): Promise<void>;
    /** Clears per-run explicit identity pins and releases orphaned handoffs/tokens for `threadId`. */
    endAgentRun(threadId?: string): Promise<void>;
    /** True when the person said to always be asked about a browser step like this one. */
    alwaysAskMatches(facts: BrowserStepFacts): Promise<boolean>;
  /**
   * Asks the person, on one card, whether the session may handle kinds of action on a site without
   * confirming each; answers with what they said. Kinds allowed already are not asked about again.
   * `toolCallId` is the call that asks: a request handed back because nobody is watching the run is
   * remembered against it, as any call the host stops is, so the run ends as waiting for the person.
   * It may be left out by a package written before 2026-12-14: the answer is the same, only nothing
   * is remembered against the call, and the tool's own report of the handed-back request remains.
   */
  requestScope(sessionId: string, request: BrowserScopeRequest, toolCallId?: string): Promise<BrowserScopeDecision>;
    requestHandoff(
      target: string | undefined,
      threadId: string,
      reason: string,
      signal?: AbortSignal,
    ): Promise<BrowserHandoffResult>;
  };

  /**
   * Seatbelt-sandboxed long-running / interactive PTY terminals owned by Agent sessions.
   * User-opened personal terminals are strictly excluded from this facet.
   */
  readonly terminal: {
    start(input: HostTerminalStartInput): Promise<HostTerminalSessionView>;
    list(sessionId: string): Promise<readonly HostTerminalSessionView[]>;
    read(input: HostTerminalReadInput): Promise<HostTerminalReadResult>;
    wait(input: HostTerminalWaitInput, signal?: AbortSignal): Promise<HostTerminalWaitResult>;
    write(input: HostTerminalWriteInput): Promise<HostTerminalSessionView>;
    stop(sessionId: string, terminalId: string): Promise<HostTerminalStopResult>;
  };

  readonly partners: {
    list(sessionId?: string): Promise<readonly HostPartnerConfig[]>;
    listRuntimes(sessionId?: string): Promise<readonly HostPartnerRuntimeInfo[]>;
    /** Scans local PATH / app bundles against built-in ACP & CLI presets (read-only, never launches agents). */
    discoverAgents?(sessionId?: string): Promise<readonly HostDiscoveredLocalAgent[]>;
    /** Running jobs per configured resource pool id, so the boss avoids overloading one quota pool. */
    resourcePoolLoad(sessionId?: string): Promise<Readonly<Record<string, number>>>;
    /** Independently measured live handles per partner; absent on older hosts, never infer from pool load. */
    activePartnerLoad?(sessionId?: string):Promise<Readonly<Record<string,number>>>;
    /** Configuration preflight only, not a guarantee that a real model invocation succeeds. */
    probeSessionConfig?(partnerId: string, force?: boolean, sessionId?: string): Promise<unknown>;
    checkHealth?(partnerId:string, sessionId?: string):Promise<{readonly ok:boolean;readonly detail:string}>;
    /** Global job history requires the actual calling owner session. */
    listJobsPage?(sessionId:string,query:HostPartnerJobListQuery):Promise<HostPartnerJobPage>;
    delegate(input: PartnerDelegateInput): Promise<HostPartnerJobRecord>;
    getJobStatus(jobId: string, sessionId?: string): Promise<HostPartnerJobRecord | null>;
    /** Bounded live progress snapshot (recent steps, plan, output tail) for an active or recently finished job. */
    getJobProgress?(jobId: string, sessionId?: string): Promise<unknown>;
    /** True when the host process holds a live execution handle for this job; false on a running row indicates an unmonitored/stale job. */
    isJobMonitored?(jobId: string, sessionId?: string): Promise<boolean>;
    /**
     * Resolves with the job once it is no longer running — at once when it already is not — and
     * rejects when `signal` ends the wait first.
     */
    waitJob(jobId: string, signal?: AbortSignal, sessionId?: string): Promise<HostPartnerJobRecord | null>;
    cancelJob(jobId: string, sessionId?: string): Promise<boolean>;
    /** Creates a partner or changes the given fields of one. `promptMarkdown` left out leaves its prompt as it is. */
    /**
     * A prompt changed from a run (`options`) is kept as a version with a card in the conversation
     * when the run is the person's own, and held as a proposal for the person when it is not.
     */
    upsertPartner(
      upsert: HostPartnerUpsert,
      promptMarkdown?: string,
      options?: { readonly sessionId: string; readonly reason?: string },
    ): Promise<HostPartnerConfig>;
  };

  readonly inbox: {
    list(status?: HostInboxItemStatus, limit?: number, sessionId?: string): Promise<readonly HostInboxItemRecord[]>;
    listPage?(query: {readonly status?:HostInboxItemStatus;readonly sourceExtensionId?:string;readonly search?:string;readonly from?:string;readonly to?:string;readonly limit?:number;readonly cursor?:string|null}, sessionId?: string):Promise<{readonly items:readonly HostInboxItemRecord[];readonly total:number;readonly limit:number;readonly hasMore:boolean;readonly nextCursor:string|null}>;
    /** How each source's data stands — when it was last synced, and what is stalled; absent on older hosts. */
    freshness?(sessionId?: string): Promise<{ readonly sources: readonly InboxSourceFreshness[] }>;

    read(itemId: string, sessionId?: string): Promise<HostInboxItemRecord | null>;
    ingest(input: InboxIngestInput, sessionId?: string): Promise<{ readonly item: HostInboxItemRecord; readonly deduplicated: boolean }>;
    updateStatus(itemId: string, status: HostInboxItemStatus, threadId?: string, preserveLinkedThread?:boolean, sessionId?: string): Promise<HostInboxItemRecord>;
    convertToTask?(
      input: {
        readonly itemId: string;
        readonly goalId?: string | null;
        readonly title?: string;
        readonly description?: string;
        readonly nextAction?: string | null;
        readonly priority?: number;
        readonly dueAt?: string | null;
        readonly markProcessed?: boolean;
        readonly threadId?: string | null;
      },
      sessionId?: string,
    ): Promise<{ readonly task: HostTaskRecord; readonly item: HostInboxItemRecord }>;
    remove(itemId: string, sessionId?: string): Promise<boolean>;
    /** Registers and returns the entry as stored: a source may refine what connecting asks for afterwards. */
    registerSource(source: InboxSourceRegistration, ownerExtensionId?: string): InboxSourceRegistration;
    unregisterSource(sourceId: string, ownerExtensionId?: string): void;
  };

  /**
   * Keeps what a package took from outside and must not put in a conversation whole: an
   * attachment, a downloaded file. It lands under the host's blob directory, readable by the
   * person and by tools; where exactly is the host's to say.
   */
  readonly blobs: {
    save(label: string, bytes: Uint8Array, fileExtension?: string): Promise<BlobSpillResult>;
  };

  readonly secrets: {
    get(name: string): Promise<string | null>;
    set(name: string, value: string): Promise<void>;
    listNames(): Promise<readonly string[]>;
    delete(name: string): Promise<boolean>;
  };

  readonly oauth: {
    startLogin(spec: OAuthProviderSpec): Promise<{
      readonly slotKey: string;
      readonly expires: number;
      readonly scope?: string;
    }>;
    /**
     * `forceRefresh` asks for a new access token even when the stored one has not expired — for a
     * service that has just refused the stored one. Refresh failure is that call's error to report.
     */
    getValidAccessToken(
      slotKey: string,
      refreshSpec?: OAuthRefreshSpec,
      options?: { readonly forceRefresh?: boolean },
    ): Promise<string | null>;
    listAccounts(prefix?: string): Promise<readonly OAuthAccountSummary[]>;
    logout(slotKey: string): Promise<boolean>;
    /** Stores the account under a new slot and forgets the old one, replacing an older grant of that account. `false` when nothing is stored under the old slot. */
    moveAccount(fromSlotKey: string, toSlotKey: string): Promise<boolean>;
  };

  readonly cursors: {
    get(extensionId: string, cursorKey: string): Promise<HostExtensionCursorRecord | null>;
    set(
      extensionId: string,
      cursorKey: string,
      cursorValue: string,
      watchedRefs?: readonly string[],
    ): Promise<HostExtensionCursorRecord>;
  };

  readonly apps?: import("./lightAppContract").HostLightAppsFacet;

  readonly assets?: {
    listTypeDefinitions(scope: { readonly sessionId: string; readonly sessionFile?: string | null }): Promise<readonly AssetTypeDefinition[]>;
    registerType(scope: { readonly sessionId: string; readonly sessionFile?: string | null }, input: RegisterAssetTypeInput): Promise<AssetTypeDefinition>;
    mergeTypes(
      scope: { readonly sessionId: string; readonly sessionFile?: string | null },
      input: { readonly fromTypeKey: string; readonly intoTypeKey: string },
    ): Promise<{ readonly mergedCount: number; readonly target: AssetTypeDefinition }>;
    discover(scope: { readonly sessionId: string; readonly sessionFile?: string | null }, input: AssetSearchInput): Promise<AssetDiscovery>;
    schema(scope: { readonly sessionId: string; readonly sessionFile?: string | null }, type: AssetType): Promise<AssetSchema>;
    patch(scope: { readonly sessionId: string; readonly sessionFile?: string | null }, input: AssetPatch): Promise<AssetRecord>;
    patchCandidate(scope: { readonly sessionId: string; readonly sessionFile?: string | null }, input: AssetPatch): Promise<AssetRecord>;
    search(scope: { readonly sessionId: string; readonly sessionFile?: string | null }, input: AssetSearchInput): Promise<readonly AssetRecord[]>;
    get(scope: { readonly sessionId: string; readonly sessionFile?: string | null }, typeOrId: string, id?: string): Promise<AssetRecord | null>;
    getById(scope: { readonly sessionId: string; readonly sessionFile?: string | null }, id: string): Promise<AssetRecord | null>;
    getByKey(scope: { readonly sessionId: string; readonly sessionFile?: string | null }, key: string): Promise<AssetRecord | null>;
    add(scope: { readonly sessionId: string; readonly sessionFile?: string | null }, input: AssetInput): Promise<AssetWriteResult>;
    remove(
      scope: { readonly sessionId: string; readonly sessionFile?: string | null },
      input: { readonly id: string; readonly expectedRevision?: string },
    ): Promise<boolean>;
    link(
      scope: { readonly sessionId: string; readonly sessionFile?: string | null },
      input: { readonly fromAssetId: string; readonly toAssetId: string; readonly relation: string; readonly note?: string },
    ): Promise<AssetLinkRecord>;
    unlink(
      scope: { readonly sessionId: string; readonly sessionFile?: string | null },
      input: { readonly linkId?: string; readonly fromAssetId?: string; readonly toAssetId?: string; readonly relation?: string },
    ): Promise<boolean>;
    listLinks(scope: { readonly sessionId: string; readonly sessionFile?: string | null }, assetId: string): Promise<readonly AssetLinkRecord[]>;
  };

  readonly memory: {
    /** `MEMORY.md` and the active index from one read; promptEntryIds are present only when the managed text matches that index. */
    readMainMemory(sessionId?: string): Promise<{ readonly content: string; readonly approxTokens: number; readonly active: readonly MemoryEntry[]; readonly promptEntryIds?: readonly string[] }>;
    /**
     * Whether this session may read the person's private prompt context (long-term memory, bound
     * goals and tasks). Delegated workers are refused even when they share the parent thread's id;
     * a host without this query leaves the caller to decide from its granted read tools.
     */
    canReadPromptContext?(sessionId: string, sessionFile?: string | null): Promise<boolean>;
    /**
     * Authoritative host check for whether this session's role and allowlist permit an owner-facing
     * memory tool (independent of whether the tool is exposed as `direct` or `deferred`).
     */
    canUseOwnerTool?(sessionId: string, toolName: string): Promise<boolean>;
    /**
     * Generic, vendor-neutral scope read: the goal and explicit project root a session belongs to,
     * for memory isolation. A host that cannot say returns neither.
     */
    resolveSessionScope?(sessionId: string, sessionFile?: string | null): Promise<HostSessionScope>;
    /**
     * Read-only query of the host's per-turn trust verdict for `sessionId`.
     * Used by memory curation tools so authority checks never trust model-supplied flags.
     */
    getTurnTrust?(sessionId: string): Promise<{
      readonly isExplicit: boolean;
      readonly isExplicitRetract: boolean;
      readonly isPersonsOwn: boolean;
    }>;
    /**
     * Reports that an authorized long-term learning engine is handling ordinary observations, so
     * local admission does not queue duplicate candidates. Explicit user memories still apply.
     */
    setOrdinaryLearningDelegated?(delegated: boolean): Promise<void>;
    /**
     * Subscribes an authorized external memory engine to applied local memory changes (retractions,
     * revisions, manual deletions, and undos) so stale rules can be cleaned up or invalidated.
     */
    onMemoryChanged?(listener: (receipt: MemoryChangeReceipt) => void): () => void;
    /**
     * Adds one entry, through admission. Active only when the run is the person's own instruction;
     * otherwise kept as a candidate and the receipt says so.
     */
    recordMemory(input: {
      readonly sessionId: string;
      readonly kind: MemoryEntryKind;
      readonly content: string;
      readonly scope?: string;
      readonly reason?: string;
      readonly quote?: string;
      readonly supersedesId?: string;
    }): Promise<MemoryChangeReceipt>;
    retractMemory(input: { readonly sessionId: string; readonly entryId: string; readonly reason: string }): Promise<MemoryChangeReceipt | null>;
    listMemoryCandidates(sessionId?: string): Promise<readonly MemoryEntry[]>;
    /** Promotes what has been seen in enough runs; one receipt per promotion. */
    consolidateMemory(sessionId?: string): Promise<readonly MemoryChangeReceipt[]>;
    /** Owner-only original knowledge documents across configured roots. */
    listKnowledge?(scope: { readonly sessionId: string; readonly sessionFile?: string | null }, offset?: number, revision?: string, limit?: number): Promise<{
      readonly documents: readonly {
        readonly ref: string;
        readonly title: string;
        readonly path: string;
        readonly sizeBytes: number;
        readonly format?: string;
        readonly parseStatus?: string;
      }[];
      readonly total: number; readonly nextOffset: number | null; readonly revision: string; readonly configuredRoots: number; readonly unavailableRoots: readonly string[]; readonly omitted: number; readonly complete: boolean;
    }>;
    readKnowledge?(scope: { readonly sessionId: string; readonly sessionFile?: string | null }, ref: string, offset?: number, revision?: string): Promise<{
      readonly ref: string; readonly title: string; readonly format?: string; readonly parseStatus?: string; readonly revision: string; readonly offset: number; readonly nextOffset: number | null; readonly totalChars: number; readonly content: string;
    }>;
    writeKnowledge?(scope: { readonly sessionId: string; readonly sessionFile?: string | null }, input: {
      readonly root?: string;
      readonly relativePath: string;
      readonly content: string;
      readonly expectedRevision?: string;
    }): Promise<{
      readonly ref: string;
      readonly path: string;
      readonly title: string;
      readonly format: string;
      readonly parseStatus: string;
      readonly revision: string;
      readonly sizeBytes: number;
      readonly created: boolean;
    }>;
    /** Copies raw input into a knowledge root byte for byte: a file by path, or a message / attachment by reference. */
    importKnowledge?(scope: { readonly sessionId: string; readonly sessionFile?: string | null }, input: {
      /** An authorized local file. Required unless `sourceRef` is given. */
      readonly sourcePath?: string;
      /** `message:<thread>/<digest>` or `attachment:<id>`: the original is read from where the system stored it. */
      readonly sourceRef?: string;
      /** For a message: keep only the part of it between these two lines (either is optional); each is one exact line. */
      readonly startAfterLine?: string;
      readonly endBeforeLine?: string;
      readonly root?: string;
      readonly targetRelativePath?: string;
      readonly overwrite?: boolean;
    }): Promise<{
      readonly ref: string;
      readonly path: string;
      readonly title: string;
      readonly format: string;
      readonly parseStatus: string;
      readonly sha256: string;
      readonly sizeBytes: number;
      /** For a JSON or YAML file: whether it parses, by a parser. Null for other formats. */
      readonly syntax?: { readonly ok: boolean; readonly summary: string } | null;
      /** Set when the source was raw input rather than a path. */
      readonly sourceRef?: string;
      readonly origin?: string;
      readonly lineRange?: { readonly firstLine: number; readonly lastLine: number; readonly totalLines: number } | null;
    }>;
    archiveKnowledge?(scope: { readonly sessionId: string; readonly sessionFile?: string | null }, input: {
      readonly ref: string;
      readonly reason?: string;
    }): Promise<{
      readonly archivedFromRef: string;
      readonly archivedToPath: string;
      readonly title: string;
      readonly recoverable: boolean;
    }>;
    listArchivedKnowledge?(
      scope: { readonly sessionId: string; readonly sessionFile?: string | null },
      offset?: number,
      revision?: string,
      limit?: number,
    ): Promise<{
      readonly items: readonly {
        readonly archivePath: string;
        readonly root: string;
        readonly archivedAt: string;
        readonly originalRelativePath: string;
        readonly originalRef: string;
        readonly sizeBytes: number;
        readonly format?: string;
        readonly parseStatus?: string;
      }[];
      readonly total: number;
      readonly nextOffset: number | null;
      readonly revision: string;
      readonly configuredRoots: number;
      readonly unavailableRoots: readonly string[];
      readonly omitted: number;
      readonly complete: boolean;
    }>;
    restoreArchivedKnowledge?(scope: { readonly sessionId: string; readonly sessionFile?: string | null }, input: {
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
    readTopicNote(topic: string, sessionId?: string): Promise<string | null>;
    listTopicNotes(sessionId?: string): Promise<readonly { readonly topic: string; readonly updatedAt: string; readonly preview: string }[]>;
    writeTopicNote(topic: string, content: string, sessionId?: string): Promise<string>;
    deleteTopicNote(topic: string, sessionId?: string): Promise<boolean>;
    saveSkill(name: string, content: string, sessionId?: string): Promise<string>;
  proposeSkill(name: string, content: string, sourceRef?: string, sessionId?: string): Promise<{ readonly id: string; readonly name: string; readonly createdAt: string }>;
    /**
     * Full-text search over `MEMORY.md`, the topic notes and the skills. A derived index: it holds
     * nothing the files do not, so a hit always points back to the file to read.
     */
    searchMemory(query: string, limit?: number, scope?: "all" | "knowledge", sessionId?: string): Promise<readonly MemorySearchHit[]>;
  };

  /** Goals and lightweight coordination tasks, written one way — the same one the page uses. */
  readonly goals: HostGoalsFacet;
    /** Read-only. Hosts reject a missing session or one without notifications_list. */
    readonly notifications?: {
      readonly page: (limit?: number, offset?: number, sessionId?: string) => Promise<{ items: ReadonlyArray<{ readonly id: string; readonly kind: string; readonly title: string; readonly body: string; readonly status: string; readonly createdAt: string }>; readonly total: number; readonly unreadCount: number }>;
    };

  readonly rhythms: {
    list(sessionId?: string): Promise<readonly HostRhythmRecord[]>;
    upsert(rhythm: Partial<HostRhythmRecord> & { readonly id?: string }, sessionId?: string): Promise<HostRhythmRecord>;
    remove(rhythmId: string, sessionId?: string): Promise<boolean>;
    toggle(rhythmId: string, enabled: boolean, sessionId?: string): Promise<HostRhythmRecord>;
    /** Runs a rhythm once now, outside its schedule. */
    triggerNow(rhythmId: string, sessionId?: string): Promise<void>;
    /** Cancels an in-flight rhythm execution, if one is running. */
    cancel?(rhythmId: string, sessionId?: string): Promise<boolean>;
    /** Bounded read-only diagnostic dump or full-history keyword search of a rhythm or thread. */
    inspectRun?(input: {
      readonly rhythmId?: string;
      readonly threadId?: string;
      readonly taskId?: string;
      readonly runId?: string;
      readonly runsOnly?: boolean;
      readonly cursor?: string;
      readonly maxMessages?: number;
      readonly query?: string;
      /** List recent conversations (with short transcript excerpts, pending approvals, and open tasks) over the last N days without needing a threadId. */
      readonly recentDays?: number;
      /** Read one message whole by its `message:` address instead of listing the conversation. */
      readonly messageRef?: string;
      readonly offset?: number;
    }, sessionId?: string): Promise<string>;
    /** Whether the host is running schedules at all: when it is not, no rhythm runs again on its own. */
    scheduled?(sessionId?: string): Promise<boolean>;
  };

  readonly lifecycle: {
    register(owner: string, service: ExtensionLifecycle): void;
    control(owner: string, action: ExtensionLifecycleAction): Promise<ExtensionConfigActionResult>;
  };

  readonly ui: {
    registerExtensionConfig(config: ExtensionConfigRegistration, ownerExtensionId?: string): void;
    unregisterExtensionConfig(extensionId: string, ownerExtensionId?: string): void;
  };

  readonly attachments: {
    registerParser(parser: HostAttachmentParser, ownerExtensionId?: string): void;
    unregisterParser(parserId: string, ownerExtensionId?: string): void;
  };

  readonly channels: HostChannelsFacet;

  readonly extensions: {
    list(): Promise<readonly HostManagedExtensionInfo[]>;
    listSkills(): Promise<readonly HostSkillInfo[]>;
    listToolMetadata(): Promise<readonly HostToolMetadata[]>;
    toggle(id: string, enabled: boolean): Promise<readonly HostManagedExtensionInfo[]>;
    addPackage(packageSource: string): Promise<readonly HostManagedExtensionInfo[]>;
    /**
     * Takes a package out of the configuration — the way to drop an entry whose install keeps
     * failing. Nothing on disk is removed. Built-in packages can only be switched off.
     */
    removePackage(id: string): Promise<readonly HostManagedExtensionInfo[]>;
    upsertMcpServer(serverId: string, config: HostMcpServerConfig): Promise<readonly HostManagedExtensionInfo[]>;
    removeMcpServer(serverId: string): Promise<readonly HostManagedExtensionInfo[]>;
    createLocalExtension(slug: string, code: string): Promise<{
      readonly path: string;
      readonly extensions: readonly HostManagedExtensionInfo[];
    }>;
    reload(): Promise<readonly HostManagedExtensionInfo[]>;
  };
}
