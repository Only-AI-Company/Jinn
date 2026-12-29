import { existsSync, statSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { SessionManager, type AgentSession, type ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { ConversationPermissionPreset, ConversationPermissionView, ThreadGravityState, ThreadRecord } from "@shared/domain";
import type { ChatHistoryMessage, ChatStreamEvent } from "@shared/chatStream";
import type { ModelSummary } from "@shared/ipc";
import { mainAgentName } from "@shared/agentName";
import { resolveThreadExecution, threadWorkspacePaths } from "./threadPaths";
import { conversationPermissionPreset, effectivePermissionPolicy, hasFullLocalExecution, loadPermissionPolicy, permissionExecutionRevision, permissionPolicyFilePath, setConversationPermissionPreset } from "../safety/permissionPolicy";
import { listModelCatalog } from "../providers/modelCatalog";
import {
  createModelRecoveryPolicy,
  ModelResolver,
  resolveThinkingLevelForTier,
  type ModelRecoveryPolicy,
  type ResolvedTurnModelPlan,
} from "../providers/modelPolicy";
import type { ModelTier } from "@shared/domain";
import { recordRunTelemetryWithContext } from "./runTelemetry";
import type { ProviderManager } from "../providers/providerManager";
import { ConfigStore } from "../storage/configStore";
import { estimateApproxTokens } from "../storage/configDefaults";
import type { JinnPaths } from "../storage/paths";
import type { JinnRepositories } from "../storage/repositories";
import { evaluateContextPreflight } from "./contextPreflight";
import { ContextSummaryService } from "./contextSummary";
import type { IndependentInferenceService } from "./independentInference";
import { encodePromptEnvelope } from "./envelope";
import type { ExtensionManager } from "./extensionManager";
import { loadChatHistoryFromSessionFile } from "./sessionHistory";
import { SessionFactory, type RuntimeModel } from "./sessionFactory";
import { retireSession } from "./sessionRetire";
import { hostOwnBridge } from "./hostOwnBridge";
import { recordOutsideMaterial, sessionSawOutsideMaterial, TurnTrustRegistry } from "./turnTrust";
import { SessionThreadMap } from "./sessionThreadMap";
import { isInteractiveTurn } from "./interactiveTurn";
import { hasThreadActiveWork } from "./needsAction";
import { buildSessionHandoff, SESSION_HANDOFF_MARKER, sessionFileNeedsRotation } from "./sessionRotation";
import { buildActiveWorkAnchor } from "./projectContext";
import {
  createThreadRecord,
  deleteThreadOwnedFiles,
  reconcileThreadState,
  setThreadArchived,
  type CreateThreadInput,
  type ThreadStateSource,
} from "./threadLifecycle";
import type { RunningTurn, TurnObserver } from "./turnRunner";
import { createTurnIncidentObserver, type IncidentSink } from "../lifecycle/incidentBundle";
import type { TurnSecretDisplay } from "./turnEvents";
import { startThreadTurn, stopThreadTurn, type TurnStartInput } from "./threadTurn";
import {
  imagesAcceptedBy,
  toTurnImages,
  type ImageCapableModel,
  type IncomingMessage,
  type MessageAcceptance,
} from "./turnInput";
import { WarmSessionPool, type ActiveThreadSession } from "./warmSessionPool";

/** Said to a message sent into a turn that is stopping; the draft stays as typed. */
const STOPPING_REFUSAL = "这一轮正在停止，等它停下后再发。这条消息没有发出，你的输入已保留。";

/**
 * Single model-agnostic Pi Session Host.
 *
 * - Maintains canonical `piSessionId / piSessionFile -> jinnThreadId` registry so extensions never leak Pi UUIDs.
 * - Builds every thread session through `SessionFactory`: per-session extensions, the sandboxed shell,
 *   the redlines asserted before the first turn.
 * - Injects the partner prompt via Pi's native `before_agent_start` systemPrompt hook.
 * - Delegates compaction natively to Pi's window-aware auto-compaction (no synthetic 50k cap).
 * - Keeps exactly one session and at most one turn per thread: a message that arrives during a turn is a steer.
 * - Separates acceptance from execution: `acceptMessage` returns once a message is handed to the
 *   thread; progress flows out as stream events; `sendMessage` additionally awaits the turn's end.
 * - Guarantees that a turn ends: `stop` aborts, and force-ends a turn whose tool never returns. A steer
 *   that never reached the model is counted and handed back, never dropped with the turn.
 * - Keeps at most `MAX_WARM_SESSIONS` idle sessions built (`WarmSessionPool`), and drops cached
 *   sessions when extensions/skills/MCP reload so changes apply from the next message.
 */
export type TurnObserverFactory = (
  active: ActiveThreadSession,
  turnId: string,
  input: TurnStartInput,
) => readonly TurnObserver[];

export class PiSessionHost {
  /** Share a build only between callers using the same interactive/background execution mode. */
  private readonly buildingSessions = new Map<string, { interactive: boolean; work: Promise<ActiveThreadSession> }>();
  private readonly threadMetadataCache = new Map<string, ThreadRecord>();
  private readonly sessionThreads = new SessionThreadMap();
  private readonly sessions: WarmSessionPool;
  private readonly eventListeners = new Set<(event: ChatStreamEvent) => void>();
  private readonly unsubReload: () => void;
  private readonly modelResolver: ModelResolver;
  /** The model tier each Pi session last ran a turn on, for loopback gateway tracing headers. */
  private readonly sessionTiers = new Map<string, ModelTier>();
  /** Stable host turn id per active Pi session, preserved across mid-turn model failover. */
  private readonly activeTurnIds = new Map<string, string>();
  private readonly turnSettledListeners = new Set<(threadId: string) => void>();
  private readonly queuedMessagesByThread = new Map<string, IncomingMessage[]>();
  private readonly drainingQueues = new Set<string>();
  private readonly queueIdleListeners = new Set<(threadId: string) => void>();
  private readonly rotationBarriers = new Map<string, Promise<void>>();
  private readonly turnSettlementBarriers = new Map<string, { readonly promise: Promise<void>; readonly resolve: () => void }>();
  private readonly retiredSessionIds = new Set<string>();
  private turnObserverFactory?: TurnObserverFactory;
  private incidentSink?: IncidentSink;
  private reloadGeneration = 0;
  private turnCounter = 0;
  private disposed = false;
  readonly contextSummaries: ContextSummaryService;
  readonly sessionFactory: SessionFactory;

  constructor(
    private readonly paths: JinnPaths,
    private readonly configStore: ConfigStore,
    private readonly repos: JinnRepositories,
    private readonly providerManager: ProviderManager,
    private readonly extensionManager: ExtensionManager,
    /** What the browser did in a run that just ended, as JSON ('' when it did nothing). */
    private readonly browserRunMetrics?: (threadId: string, since: string) => string,
    private readonly turnTrust = new TurnTrustRegistry(),
    private readonly onThreadSteered?: (threadId: string) => void,
    independentInference?: IndependentInferenceService,
    readAssetCounts?: import("./ownerResources").ReadAssetCounts,
    private readonly secretDisplay?: TurnSecretDisplay,
    /** S3（F-03/F-36）: boot-derived providers for the runtime overview and the recovery hint. */
    private readonly contextBoosts?: {
      readonly interruptedRunHint?: (threadId: string) => import("./interruptRecovery").InterruptedRunHint | null;
      readonly injectedInterruptedRunIds?: Set<string>;
      readonly runtimeOverviewCounts?: (excludeThreadId: string) => Promise<import("./runtimeOverview").RuntimeOverviewCounts | null>;
    },
  ) {
    this.contextSummaries = new ContextSummaryService({
      isDebugEnabled: () =>
        this.configStore.getConfig().debugContextInspector === true ||
        process.env.JINN_DEBUG_CONTEXT_INSPECTOR === "1",
      ...(secretDisplay ? { redact: (text, threadId) => secretDisplay.redactPreview(text, threadId) } : {}),
    });
    this.sessions = new WarmSessionPool(async (threadId) => (await this.repos.listPendingApprovals(threadId)).length > 0);
    this.extensionManager.setLiveResources(() => this.sessions.entries()
      .filter(entry => !entry.disposeAfterTurn)
      .map(entry => entry.session.resourceLoader));
    this.modelResolver = new ModelResolver(configStore, providerManager);
    this.sessionFactory = new SessionFactory({
      paths,
      configStore,
      providerManager,
      extensionManager,
      registerMapping: (sessionId, threadId, sessionFile, roots, access) =>
        this.sessionThreads.register(sessionId, threadId, sessionFile, roots, access),
      repos,
      contextSummaries: this.contextSummaries,
      independentInference,
      readAssetCounts,
      interruptedRunHint: this.contextBoosts?.interruptedRunHint,
      runtimeOverviewCounts: this.contextBoosts?.runtimeOverviewCounts,
    });
    this.unsubReload = this.extensionManager.onReload(() => {
      this.reloadGeneration += 1;
      for (const threadId of this.sessions.threadIds()) this.sessions.dropWhenPossible(threadId);
    });
  }

  /** Pluggable turn observer factory wired by the host without coupling `PiSessionHost` to observers. */
  setTurnObserverFactory(factory: TurnObserverFactory | undefined): void {
    this.turnObserverFactory = factory;
  }

  /** Wires an optional runtime tripwire sink to observe repeated stream retries and forced stops. */
  setIncidentSink(sink: IncidentSink | undefined): void {
    this.incidentSink = sink;
  }

  /** Stops every turn in flight and retires the cached sessions: what is done before the host is taken apart. */
  async quiesce(): Promise<void> {
    const retiring: Promise<void>[] = [];
    for (const active of this.sessions.entries()) {
      if (active.running) active.turn?.requestStop();
      active.turn?.forceEnd();
      retiring.push(retireSession(active.session));
    }
    this.sessions.clear();
    this.activeTurnIds.clear();
    await Promise.all(retiring);
  }

  /** Stable host turn id for an active Pi session; survives mid-turn model failover. */
  activeTurnIdOf(sessionId: string): string | undefined {
    return this.activeTurnIds.get(sessionId);
  }

  /** True when at least one non-rhythm interactive conversation currently has a turn in flight. */
  hasActiveInteractiveTurn(): boolean {
    for (const active of this.sessions.entries()) {
      if (!active.running) continue;
      const threadId = this.sessionThreads.threadIdFor(active.session.sessionId);
      // Only a session built as the person's own conversation counts: a running background or
      // rhythm turn is nobody watching.
      if (threadId && this.sessionThreads.isInteractive(active.session.sessionId)) return true;
    }
    return false;
  }

  /** Notifies listeners whenever any thread turn finishes settling (used by RhythmScheduler yielding). */
  onTurnSettled(listener: (threadId: string) => void): () => void {
    this.turnSettledListeners.add(listener);
    return () => {
      this.turnSettledListeners.delete(listener);
    };
  }

  /**
   * True when nothing of a conversation's queue is waiting, starting or running: every message
   * queued for it has been taken, run and settled — or taken back out.
   */
  isQueueIdle(threadId: string): boolean {
    return (
      !this.isTurnRunning(threadId) &&
      !this.drainingQueues.has(threadId) &&
      (this.queuedMessagesByThread.get(threadId)?.length ?? 0) === 0
    );
  }

  /**
   * Tells a listener when a conversation's queue runs dry. Work queued for a conversation that is
   * busy has no result of its own to await, so what sent it learns here that its turn has come and
   * gone. Fires only when the queue is truly idle: not while a turn runs, and not in the moment
   * between one queued message being taken and its turn starting.
   */
  onQueueIdle(listener: (threadId: string) => void): () => void {
    this.queueIdleListeners.add(listener);
    return () => {
      this.queueIdleListeners.delete(listener);
    };
  }

  private notifyQueueIdle(threadId: string): void {
    if (!this.isQueueIdle(threadId)) return;
    for (const listener of this.queueIdleListeners) {
      try {
        listener(threadId);
      } catch {
        // Listener failure must not block queue drain.
      }
    }
  }

  registerSessionThreadMapping(sessionId: string, threadId: string, sessionFile?: string | null): void {
    this.sessionThreads.register(sessionId, threadId, sessionFile);
  }

  resolveThreadId(sessionIdOrThreadId: string, sessionFile?: string | null): string {
    return this.sessionThreads.resolve(sessionIdOrThreadId, sessionFile);
  }

  getSessionExecutionRoots(sessionId: string): readonly string[] | undefined {
    return this.sessionThreads.rootsFor(sessionId);
  }

  sessionHasFullLocalExecution(sessionId: string): boolean {
    const path = permissionPolicyFilePath(this.paths.homeDir);
    const threadId = this.sessionThreads.threadIdFor(sessionId);
    return !!threadId && this.sessionThreads.hasFullLocalExecution(sessionId, permissionExecutionRevision(path, threadId))
      && hasFullLocalExecution(effectivePermissionPolicy(path, threadId));
  }

  sessionPermissionPolicy(sessionId: string, threadId: string) {
    const path = permissionPolicyFilePath(this.paths.homeDir);
    // Do not extend an interactive session's relaxed approval preset to its delegated workers.
    return this.sessionThreads.isInteractive(sessionId) ? effectivePermissionPolicy(path, threadId) : loadPermissionPolicy(path);
  }

  async getConversationPermission(threadId: string): Promise<ConversationPermissionView> {
    const thread = await this.repos.getThread(threadId);
    if (!thread) throw new Error("对话不存在");
    const path = permissionPolicyFilePath(this.paths.homeDir);
    const canFullAccess = (this.configStore.getPartner(thread.partnerId)?.role ?? "boss") === "boss" && !thread.rhythmId;
    const policy = effectivePermissionPolicy(path, threadId);
    return { preset: conversationPermissionPreset(path, threadId), policy: canFullAccess ? policy : { ...policy, localExecution: "sandboxed" }, canFullAccess };
  }

  async setConversationPermission(threadId: string, preset: ConversationPermissionPreset): Promise<ConversationPermissionView> {
    const before = await this.getConversationPermission(threadId);
    if (preset === "full" && !before.canFullAccess) throw new Error("完全访问仅适用于主 Agent 对话");
    setConversationPermissionPreset(permissionPolicyFilePath(this.paths.homeDir), threadId, preset);
    this.invalidateThreadSession(threadId);
    return this.getConversationPermission(threadId);
  }

  forgetSessionExecutionRoots(sessionId: string): void {
    this.sessionThreads.forgetRoots(sessionId);
  }

  sessionSkillPaths(sessionId: string): readonly string[] { return this.sessionThreads.offeredSkillPaths(sessionId); }

  sessionCanUseOwnerTool(sessionId: string, toolName: string): boolean { return this.sessionThreads.canUseOwnerTool(sessionId,toolName); }

  sessionCanUseTool(sessionId: string, toolName: string): boolean { return this.sessionThreads.canUseTool(sessionId, toolName); }

  sessionIsDelegatedWorker(sessionId: string): boolean { return this.sessionThreads.isDelegatedWorker(sessionId); }

  hasRegisteredSession(sessionId: string): boolean { return this.sessionThreads.hasRegisteredSession(sessionId); }

  /** Whether a built Pi session may read the person's private prompt context; undefined for direct thread ids. */
  sessionCanReadPromptContext(sessionIdOrThreadId: string, sessionFile?: string | null): boolean | undefined {
    return this.sessionThreads.canReadPromptContext(sessionIdOrThreadId, sessionFile);
  }

  /** Drops the thread's session now, or as soon as its running turn ends, so the next message rebuilds it. */
  invalidateThreadSession(threadId: string): void {
    this.sessions.dropWhenPossible(threadId);
  }

  private get threadStateSource(): ThreadStateSource {
    return {
      repos: this.repos,
      isBossRunning: (threadId) => this.sessions.get(threadId)?.running === true,
    };
  }

  reconcileThreadState(threadId: string): Promise<ThreadGravityState> {
    return reconcileThreadState(this.threadStateSource, threadId);
  }

  /**
   * After a restart no turn is running, whatever the database says: a quit or a crash while a turn
   * was open leaves its thread `active`. Call once at boot.
   */
  async recoverInterruptedThreads(): Promise<void> {
    for (const thread of await this.repos.listThreads({ includeSystem: true })) {
      if (thread.state === "active") await this.reconcileThreadState(thread.id);
    }
  }

  setThreadArchived(threadId: string, archived: boolean): Promise<ThreadRecord | null> {
    return setThreadArchived(this.threadStateSource, threadId, archived);
  }

  /** Deletes the thread's owned files (attachments, session file) and then its SQLite row. */
  async deleteThread(threadId: string): Promise<boolean> {
    const thread = await this.repos.getThread(threadId);
    this.queuedMessagesByThread.delete(threadId);
    const entry = this.sessions.get(threadId);
    if (entry?.running) {
      await stopThreadTurn(entry);
    } else if (entry) {
      await hostOwnBridge()?.safety.endRun({ sessionId: entry.session.sessionId }).catch(() => undefined);
    }
    if (entry) {
      this.sessionTiers.delete(entry.session.sessionId);
      this.activeTurnIds.delete(entry.session.sessionId);
    }
    this.invalidateThreadSession(threadId);
    this.queuedMessagesByThread.delete(threadId);
    this.threadMetadataCache.delete(threadId);
    this.contextSummaries.drop(threadId);
    this.secretDisplay?.clearScope?.(threadId);
    if (thread) deleteThreadOwnedFiles(this.paths, thread);
    return this.repos.deleteThread(threadId);
  }

  onChatEvent(listener: (event: ChatStreamEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  /** The session built for a conversation, when it has one. */
  builtSession(threadId: string): ActiveThreadSession["session"] | undefined {
    return this.sessions.get(threadId)?.session;
  }

  emitEvent(event: ChatStreamEvent): void {
    for (const listener of this.eventListeners) {
      try {
        listener(event);
      } catch (err) {
        // One broken listener must neither skip the others nor end the turn without its `turn_end`.
        console.warn(`[Jinn Pi Event] listener failed for ${event.type}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  ensureModelRuntime(): Promise<ModelRuntime> {
    return this.providerManager.ensureRuntime();
  }

  /**
   * Loopback gateway tracing: the Jinn thread (and the active tier) behind a Pi session id.
   * Unknown Pi ids resolve to nothing, so no UUID ever leaks as a session header.
   */
  resolveModelTracing(sessionId: string | undefined): { readonly threadId: string; readonly tier?: ModelTier } | undefined {
    if (!sessionId) return undefined;
    const threadId = this.sessionThreads.threadIdFor(sessionId);
    if (!threadId) return undefined;
    const tier = this.sessionTiers.get(sessionId);
    return tier ? { threadId, tier } : { threadId };
  }

  listAvailableModels(): Promise<readonly ModelSummary[]> {
    return listModelCatalog(this.providerManager);
  }

  async loadThreadMessages(threadId: string, strict=false): Promise<readonly ChatHistoryMessage[]> {
    const thread = await this.repos.getThread(threadId);
    if (!thread) return [];
    this.threadMetadataCache.set(thread.id, thread);
    const partner = this.configStore.getPartner(thread.partnerId);
    const authorName = partner?.name ?? mainAgentName(this.configStore.listPartners());
    const segments = await this.repos.listThreadSessionSegments(threadId);
    return [...segments.flatMap((segment) => loadChatHistoryFromSessionFile(segment.sessionPath, authorName, strict)), ...loadChatHistoryFromSessionFile(thread.piSessionPath, authorName, strict)];
  }

  /** The directory a thread's session runs in: its own when it has one, else the neutral scratch directory. */
  private async getOrCreateSession(
    thread: ThreadRecord,
    model: RuntimeModel,
    interactive = true,
    thinkingLevel?: AgentSession["thinkingLevel"],
  ): Promise<ActiveThreadSession> {
    this.threadMetadataCache.set(thread.id, thread);
    const building = this.buildingSessions.get(thread.id);
    if (building) {
      if (building.interactive !== interactive) throw new Error("对话正在准备其他执行模式；本次未启动，请稍后重试。");
      return building.work;
    }
    const created = { interactive, work: this.createSession(thread, model, interactive, thinkingLevel) };
    this.buildingSessions.set(thread.id, created);
    try {
      return await created.work;
    } finally {
      if (this.buildingSessions.get(thread.id) === created) this.buildingSessions.delete(thread.id);
    }
  }

  private async createSession(
    thread: ThreadRecord,
    model: RuntimeModel,
    interactive = true,
    thinkingLevel?: AgentSession["thinkingLevel"],
  ): Promise<ActiveThreadSession> {
    const existing = this.sessions.get(thread.id);
    // A thread that is mid-turn keeps its session, whatever else changed: a second session beside a
    // running turn would interleave two turns in one thread.
    if (existing?.running) return existing;

    const partner = this.configStore.getPartner(thread.partnerId);
    const role = partner?.role ?? "boss";
    const permissionPath = permissionPolicyFilePath(this.paths.homeDir);
    const policy = interactive ? effectivePermissionPolicy(permissionPath, thread.id) : loadPermissionPolicy(permissionPath);
    const { cwd: targetCwd, workspaces, scratch } = await resolveThreadExecution(this.paths, this.repos, thread, policy);
    const fullLocal = interactive && role === "boss" && hasFullLocalExecution(policy);
    const accessKey = JSON.stringify([
      partner?.role,
      partner?.allowedTools,
      this.configStore.partnerSources(thread.partnerId),
      threadWorkspacePaths(thread),
      thread.systemKind ?? null,
      partner?.allowMcp,
      partner?.defaultSkills,
      partner?.readOnlyWorkspace,
      interactive,
      permissionExecutionRevision(permissionPath, thread.id),
      fullLocal,
    ]);
    // The set of directories is part of what a session is: adding or removing one while the working
    // directory stays the same still needs a session built with the new set.
    const workspaceKey = [...workspaces].sort().join("\n");
    if (
      existing &&
      !existing.disposeAfterTurn &&
      existing.cwd === targetCwd &&
      existing.accessKey === accessKey &&
      [...(existing.workspaces ?? [])].sort().join("\n") === workspaceKey &&
      (!existing.session.sessionFile || existing.session.sessionFile === thread.piSessionPath)
    ) {
      // In use from here: the warm pool gives up its least recently used sessions, and must not count
      // this one among them while its model is being switched.
      existing.lastUsedAt = Date.now();
      const current = existing.session.model;
      if (current?.provider === model.provider && current.id === model.id) {
        if (thinkingLevel && existing.session.thinkingLevel !== thinkingLevel) {
          existing.session.setThinkingLevel(thinkingLevel);
        }
        return existing;
      }
      await existing.session.setModel(model);
      if (thinkingLevel && existing.session.thinkingLevel !== thinkingLevel) {
        existing.session.setThinkingLevel(thinkingLevel);
      }
      // Reloaded extensions overtook the switch: the session is of the old ones, and a new one is built.
      if (existing.disposeAfterTurn) this.sessions.retire(thread.id, existing);
      // Given up by the pool meanwhile: it is disposed, and a new one is built.
      else if (this.sessions.get(thread.id) === existing) return existing;
    }
    if (existing) this.sessions.retire(thread.id, existing);

    const buildGeneration = this.reloadGeneration;
    // Interactive conversations (including named partners) use the owner's conversational
    // capability context; unattended rhythm runs stay non-interactive and sandboxed.
    const sessionFile = thread.piSessionPath;
    const sessionManager = existsSync(sessionFile)
      ? SessionManager.open(sessionFile, this.paths.sessionsDir)
      : SessionManager.create(targetCwd, this.paths.sessionsDir);
    const session = await this.sessionFactory.create({
      role,
      partnerId: thread.partnerId,
      threadId: thread.id,
      rhythmId: thread.rhythmId ?? null,
      systemKind: thread.systemKind ?? null,
      cwd: targetCwd,
      interactive,
      scratch,
      boundWorkspaces: threadWorkspacePaths(thread),
      workspaces,
      model: { provider: model.provider, modelId: model.id },
      ...(thinkingLevel ? { thinkingLevel } : {}),
      sessionManager,
      allowedTools: partner?.allowedTools,
      allowMcp: partner?.allowMcp,
      readOnlyWorkspace: partner?.readOnlyWorkspace === true,
    });
    // Persist the real Pi session path before the first turn starts so an abrupt crash or kill
    // mid-turn never leaves the thread pointing at the non-existent placeholder `${id}.jsonl`.
    await this.bindSessionFile(thread.id, session.sessionId, session.sessionFile);
    const entry: ActiveThreadSession = {
      session,
      cwd: targetCwd,
      workspaces,
      accessKey,
      running: false,
      disposeAfterTurn: buildGeneration !== this.reloadGeneration,
      lastUsedAt: Date.now(),
    };
    this.sessions.park(thread.id, entry);
    void this.sessions.trim();
    return entry;
  }

  private hasExternalInput(input: IncomingMessage): boolean {
    return (
      (input.untrustedBlocks?.length ?? 0) > 0 ||
      (input.attachments?.length ?? 0) > 0 ||
      (input.images?.length ?? 0) > 0
    );
  }

  /** Queues the message into the turn that is running on `active`; Pi delivers it before the next model round. */
  private async steer(
    active: ActiveThreadSession,
    input: IncomingMessage,
    model: ImageCapableModel | undefined,
  ): Promise<void> {
    // A stopping turn takes no more steers: one queued now could only be lost with the turn.
    if (active.turn?.stopping) throw new Error(STOPPING_REFUSAL);
    imagesAcceptedBy(model, input.images);
    if (this.hasExternalInput(input)) recordOutsideMaterial(active.session.sessionManager);
    this.turnTrust.addSteer(active.session.sessionId, input.text, this.carriesOutside(active, input));
    await active.session.steer(
      encodePromptEnvelope({
        source: "steer",
        text: input.text,
        threadId: input.threadId,
        authorLabel: input.authorLabel,
        attachments: input.attachments,
        untrustedBlocks: input.untrustedBlocks,
        images: input.images,
      }),
      toTurnImages(input.images),
    );
    this.onThreadSteered?.(input.threadId);
  }

  /** Whether this message's run carries outside material: in what it sends, or already in the conversation. */
  private carriesOutside(active: ActiveThreadSession, input: IncomingMessage): boolean {
    return this.hasExternalInput(input) || sessionSawOutsideMaterial(active.session.sessionManager);
  }

  /**
   * Input-side consistency check. Rotation is never recovered at boot: a stale persisted `rotating`
   * flag means the previous process ended before the atomic pointer swap, so the old path is still
   * authoritative and can be used. The next completed turn may rotate it again if it is still large.
   */
  private async waitForSessionRotation(threadId: string): Promise<void> {
    while (true) {
      const settling = this.turnSettlementBarriers.get(threadId);
      if (settling) {
        await settling.promise;
        continue;
      }
      const activeRotation = this.rotationBarriers.get(threadId);
      if (activeRotation) {
        await activeRotation;
        continue;
      }
      break;
    }
    const thread = await this.repos.getThread(threadId);
    if (thread?.sessionStatus === "rotating" && thread.piSessionPath) {
      const recovered = await this.repos.recoverThreadSessionRotation(
        thread.id,
        thread.piSessionPath,
        thread.sessionGeneration ?? 0,
      );
      if (recovered) this.emitEvent({ type: "session_rotation", threadId, status: "ready" });
    }
  }

  /** Rotates an idle thread after a completed turn when its Pi JSONL exceeds the soft size limit. */
  private async rotateSessionAfterTurn(threadId: string, active: ActiveThreadSession): Promise<void> {
    let candidate: AgentSession | undefined;
    let rotationStarted = false;
    const oldPath = active.session.sessionFile;
    let generation = 0;
    try {
      const thread = await this.repos.getThread(threadId);
      if (!thread || active.running || active.disposeAfterTurn || !oldPath || oldPath !== thread.piSessionPath) return;
      let sizeBytes = 0;
      try { sizeBytes = statSync(oldPath).size; } catch { return; }
      if (!sessionFileNeedsRotation(sizeBytes)) return;
      generation = thread.sessionGeneration ?? 0;
      rotationStarted = await this.repos.beginThreadSessionRotation(thread.id, oldPath, generation);
      if (!rotationStarted) return;
      this.emitEvent({ type: "session_rotation", threadId, status: "rotating" });

      const compacted = await active.session.compact("为 Jinn 新建的独立 Pi Session 生成完整交接摘要。覆盖目标、约束、已完成与未完成工作、已做决定和重要事实；保留必要来源。不要执行任务。");
      // 压缩/轮转时活跃任务从 SQLite 实时读取（S0）：摘要可能丢掉「还欠着什么」，锚点不会。
      const activeWork = await buildActiveWorkAnchor(this.repos, threadId).catch(() => "");
      const handoff = buildSessionHandoff(compacted.summary, active.session.sessionManager, compacted.firstKeptEntryId ?? null, 12, activeWork);
      const manager = SessionManager.create(active.cwd, this.paths.sessionsDir);
      manager.appendMessage({ role: "user", content: handoff, timestamp: Date.now() });

      const partner = this.configStore.getPartner(thread.partnerId);
      const role = partner?.role ?? "boss";
      const interactive = isInteractiveTurn(thread);
      const policyPath = permissionPolicyFilePath(this.paths.homeDir);
      const policy = interactive ? effectivePermissionPolicy(policyPath, thread.id) : loadPermissionPolicy(policyPath);
      const execution = await resolveThreadExecution(this.paths, this.repos, thread, policy);
      const model = active.session.model;
      if (!model) throw new Error("当前 Pi Session 没有关联模型，无法建立安全的候选 Session。");
      candidate = await this.sessionFactory.create({
        role,
        partnerId: thread.partnerId,
        threadId: thread.id,
        rhythmId: thread.rhythmId ?? null,
        systemKind: thread.systemKind ?? null,
        cwd: active.cwd,
        interactive,
        scratch: execution.scratch,
        boundWorkspaces: threadWorkspacePaths(thread),
        workspaces: active.workspaces ?? execution.workspaces,
        model: { provider: model.provider, modelId: model.id },
        ...(active.session.thinkingLevel ? { thinkingLevel: active.session.thinkingLevel } : {}),
        sessionManager: manager,
        allowedTools: partner?.allowedTools,
        allowMcp: partner?.allowMcp,
        readOnlyWorkspace: partner?.readOnlyWorkspace === true,
      });
      const nextPath = candidate.sessionFile;
      if (!nextPath || !existsSync(nextPath) || statSync(nextPath).size === 0) {
        throw new Error("候选 Pi Session 尚未可靠落盘，保留旧 Session。");
      }

      this.retiredSessionIds.add(active.session.sessionId);
      await this.sessions.retire(threadId, active);
      const now = new Date().toISOString();
      const committed = await this.repos.commitThreadSessionRotation({
        threadId,
        oldPath,
        newPath: nextPath,
        oldGeneration: generation,
        newGeneration: generation + 1,
        archivedAt: now,
      });
      if (!committed) throw new Error("Thread Session 版本已变化，拒绝提交候选 Session。");
      this.sessions.park(threadId, {
        session: candidate,
        cwd: active.cwd,
        workspaces: active.workspaces,
        accessKey: active.accessKey,
        running: false,
        disposeAfterTurn: false,
        lastUsedAt: Date.now(),
      });
      this.threadMetadataCache.set(threadId, { ...thread, piSessionPath: nextPath, sessionStatus: "ready", sessionGeneration: generation + 1, updatedAt: now });
      candidate = undefined;
      this.emitEvent({ type: "session_rotation", threadId, status: "ready" });
    } catch (error) {
      if (candidate) await retireSession(candidate).catch(() => undefined);
      if (rotationStarted && oldPath) await this.repos.abortThreadSessionRotation(threadId, oldPath, generation).catch(() => undefined);
      this.emitEvent({ type: "session_rotation", threadId, status: "ready" });
      console.warn(`[Jinn Pi Session Rotation] ${threadId}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * Validates a message and hands it to the thread. Returns as soon as the message is accepted —
   * a running turn takes interactive messages as steers, an idle thread starts a new turn in the background — so the
   * caller never waits for the model. Validation failures still throw, with the draft left intact.
   */
  roomBlocked?: (id:string)=>boolean;
  private readonly accepting = new Map<string, number>();
  directBusy(id:string):boolean {
    return this.isTurnRunning(id) || !!this.accepting.get(id) || !!this.queuedMessagesByThread.get(id)?.length;
  }
  async acceptMessage(input: IncomingMessage): Promise<MessageAcceptance> {
    const id = input.threadId;
    if(this.roomBlocked?.(id)) throw Error("请在群聊中点名发送。原记录仍保留。");
    this.accepting.set(id,(this.accepting.get(id)??0)+1);
    try {return await this.acceptDirect(input)}
    finally {
      const n=(this.accepting.get(id)??1)-1;
      if(n)this.accepting.set(id,n);else this.accepting.delete(id);
    }
  }
  private async acceptDirect(input: IncomingMessage): Promise<MessageAcceptance> {
    await this.waitForSessionRotation(input.threadId);
    const thread = await this.repos.getThread(input.threadId);
    if (!thread) {
      throw new Error("未找到对应对话，请新建对话后重试；现有数据未受影响。");
    }

    // Scheduled work must own a new turn. It must never become instructions in another running turn.
    const running = this.sessions.get(thread.id);
    if (running?.running) {
      if (input.triggerSource === "rhythm") throw new Error("任务关联对话正在执行其他工作；本次未启动，也未插入其他任务。");
      running.lastUsedAt = Date.now();
      await this.steer(running, input, running.session.model);
      return { kind: "steered" };
    }

    const plan: ResolvedTurnModelPlan = await this.modelResolver.resolveTurnPlan({
      thread,
      explicit: input.model,
      images: input.images,
      triggerSource: input.triggerSource,
      // History is compactable. A character estimate cannot disqualify a model.
    });
    const model = plan.primaryModel;
    // The person's own pick wins when the model supports it; otherwise the tier's own order decides.
    const thinkingLevel = resolveThinkingLevelForTier(model, plan.tier, input.thinkingLevel ?? null);
    const interactive = isInteractiveTurn(thread, input.triggerSource ?? "user");
    const active = await this.getOrCreateSession(thread, model, interactive, thinkingLevel);
    active.lastUsedAt = Date.now();
    // A turn may have started while the session was being built.
    if (active.running) {
      if (input.triggerSource === "rhythm") throw new Error("任务关联对话正在执行其他工作；本次未启动，也未插入其他任务。");
      await this.steer(active, input, model);
      return { kind: "steered" };
    }

    imagesAcceptedBy(model, input.images);
    if (this.hasExternalInput(input)) recordOutsideMaterial(active.session.sessionManager);
    this.turnTrust.begin(active.session.sessionId, input.triggerSource ?? "user", input.text, this.carriesOutside(active, input));
    const promptText = encodePromptEnvelope({
      source: input.triggerSource ?? "user",
      text: input.text,
      threadId: thread.id,
      authorLabel: input.authorLabel,
      attachments: input.attachments,
      untrustedBlocks: input.untrustedBlocks,
      images: input.images,
    });

    const estimatedInputTokens = estimateApproxTokens(promptText);
    const existingTokens = active.session.getContextUsage()?.tokens ?? 0;
    // The final provider payload also contains dynamic hooks and multimodal data.
    // This early estimate can inform compaction, but cannot prove overflow.
    const schemas = active.session.state.tools.map(({ name, description, parameters }) => ({ name, description, parameters }));
    const nonCompactableTokens = estimateApproxTokens(active.session.systemPrompt)
      + estimateApproxTokens(JSON.stringify(schemas)) + estimatedInputTokens;
    const lastRequest = this.contextSummaries.get(thread.id)?.request;
    const usage = lastRequest?.model === model.id ? lastRequest.usage : undefined;
    const observed = usage ? usage.input + usage.cacheRead + usage.cacheWrite + usage.output : 0;
    const estimatedBaseTokens = Math.max(nonCompactableTokens, (existingTokens || observed) + estimatedInputTokens);
    const preflight = evaluateContextPreflight({
      estimatedBaseTokens,
      nonCompactableTokens,
      approximate: true,
      contextWindow: model.contextWindow > 0 ? model.contextWindow : undefined,
      modelLabel: `${model.provider}/${model.id}`,
    });
    if (!preflight.ok) {
      this.turnTrust.end(active.session.sessionId);
      throw new Error(preflight.message);
    }

    active.running = true;
    try {
      await this.reconcileThreadState(thread.id);
    } catch (error) {
      active.running = false;
      this.turnTrust.end(active.session.sessionId);
      throw error;
    }
    let runtime: Awaited<ReturnType<typeof this.providerManager.ensureRuntime>>;
    try {
      runtime = await this.providerManager.ensureRuntime();
    } catch (error) {
      active.running = false;
      this.turnTrust.end(active.session.sessionId);
      await this.reconcileThreadState(thread.id);
      throw error;
    }
    const modelRecovery: ModelRecoveryPolicy = createModelRecoveryPolicy({
      runtime,
      tier: plan.tier,
      allowQualityDowngrade: plan.allowQualityDowngrade,
      fallbackCandidates: plan.fallbacks,
      requiresImage: (input.images?.length ?? 0) > 0,
    });
    this.sessionTiers.set(active.session.sessionId, plan.tier);
    this.turnCounter += 1;
    const turnId = `${thread.id}:${Date.now().toString(36)}.${this.turnCounter}`;
    this.activeTurnIds.set(active.session.sessionId, turnId);
    this.emitEvent({
      type: "turn_start",
      threadId: thread.id,
      turnId,
      partnerId: thread.partnerId,
      triggerSource: input.triggerSource ?? "user",
    });
    active.turn = this.runTurn(active, turnId, {
      thread,
      modelId: `${plan.primary.provider}/${plan.primary.modelId}`,
      triggerSource: input.triggerSource ?? "user",
      startContextTokens: existingTokens > 0 ? existingTokens : estimatedBaseTokens,
      rhythmId: input.rhythmId ?? null,
      goalId: input.goalId ?? thread.goalId ?? null,
      ...(input.checkGoalProgress ? { checkGoalProgress: input.checkGoalProgress } : {}),
      timeoutMs: input.timeoutMs,
      text: promptText,
      images: toTurnImages(input.images),
      modelRecovery,
    });
    return { kind: "started", outcome: active.turn.outcome };
  }

  private runTurn(active: ActiveThreadSession, turnId: string, input: TurnStartInput): RunningTurn {
    return startThreadTurn(
      {
        sessions: this.sessions,
        turnTrust: this.turnTrust,
        emitEvent: (event) => this.emitEvent(event),
        reconcileThreadState: (threadId) => this.reconcileThreadState(threadId),
        // Anti-stall probe (S0): whether this thread still owes active work. Read fresh from
        // SQLite every time it is asked; a probe failure means "no", never a false continue.
        hasActiveWork: () =>
          hasThreadActiveWork(this.repos, input.thread.id).catch(() => false),
        recordTelemetry: (threadId, record) =>
          recordRunTelemetryWithContext(
            {
              record: (row) => this.repos.recordRunTelemetry(row),
              approvalsSince: (id, since) => this.repos.countApprovalsSince(id, since),
              ...(this.browserRunMetrics ? { browserAccount: this.browserRunMetrics } : {}),
            },
            threadId,
            record,
          ),
        bindSessionFile: (threadId, sessionId, sessionFile) => this.bindSessionFile(threadId, sessionId, sessionFile),
        observers: [
          ...(this.turnObserverFactory?.(active, turnId, input) ?? []),
          ...(this.incidentSink
            ? [createTurnIncidentObserver(this.incidentSink, { threadId: input.thread.id, partnerId: input.thread.partnerId })]
            : []),
        ],
        ...(this.secretDisplay ? { secretDisplay: this.secretDisplay } : {}),
        onTurnSettling: (settlingThreadId) => {
          let resolve!: () => void;
          const promise = new Promise<void>((done) => { resolve = done; });
          this.turnSettlementBarriers.set(settlingThreadId, { promise, resolve });
        },
        onTurnSettled: (settledThreadId) => {
          if (this.activeTurnIds.get(active.session.sessionId) === turnId) {
            this.activeTurnIds.delete(active.session.sessionId);
          }
          if (!this.disposed) {
            const rotation = this.rotateSessionAfterTurn(settledThreadId, active);
            const barrier = rotation.finally(() => {
              if (this.rotationBarriers.get(settledThreadId) === barrier) this.rotationBarriers.delete(settledThreadId);
              void this.sessions.trim().catch((error: unknown) => console.warn(`[Jinn Pi Session Pool] trim failed: ${String(error)}`));
            });
            this.rotationBarriers.set(settledThreadId, barrier);
          }
          const settling = this.turnSettlementBarriers.get(settledThreadId);
          this.turnSettlementBarriers.delete(settledThreadId);
          settling?.resolve();
          for (const listener of this.turnSettledListeners) {
            try {
              listener(settledThreadId);
            } catch {
              // Listener failure must not block queue drain.
            }
          }
          if (!this.disposed && (this.queuedMessagesByThread.get(settledThreadId)?.length ?? 0) > 0) {
            void this.drainQueuedMessages(settledThreadId).catch((error: unknown) => {
              if (!this.disposed) {
                console.warn(`[Jinn Pi Queue] drain failed for ${settledThreadId}: ${error instanceof Error ? error.message : String(error)}`);
              }
            });
          }
        },
      },
      active,
      turnId,
      input,
    );
  }

  queueState(threadId: string): readonly IncomingMessage[] {
    return [...(this.queuedMessagesByThread.get(threadId) ?? [])];
  }

  async enqueueMessage(input: IncomingMessage): Promise<{ readonly kind: "started" | "queued"; readonly queueSize: number; readonly outcome?: Promise<import("./turnRunner").TurnOutcome> }> {
    if(this.roomBlocked?.(input.threadId)) throw Error("请在群聊中发送。");
    const thread = await this.repos.getThread(input.threadId);
    if (!thread) {
      throw new Error("未找到对应对话，请新建对话后重试；现有数据未受影响。");
    }
    const running = this.sessions.get(thread.id);
    if (running?.running) {
      if (input.triggerSource === "rhythm") {
        throw new Error("任务关联对话正在执行其他工作；本次未启动，也未插入其他任务。");
      }
      const list = this.queuedMessagesByThread.get(thread.id) ?? [];
      list.push({ ...input, images: input.images ? [...input.images] : undefined, attachments: input.attachments ? [...input.attachments] : undefined });
      this.queuedMessagesByThread.set(thread.id, list);
      return { kind: "queued", queueSize: list.length };
    }
    const accepted = await this.acceptMessage(input);
    return {
      kind: accepted.kind === "steered" ? "queued" : "started",
      queueSize: this.queuedMessagesByThread.get(thread.id)?.length ?? 0,
      ...(accepted.kind === "started" ? { outcome: accepted.outcome } : {}),
    };
  }

  removeQueuedMessage(threadId: string, index: number): boolean {
    const list = this.queuedMessagesByThread.get(threadId);
    if (!list || index < 0 || index >= list.length) return false;
    list.splice(index, 1);
    if (list.length === 0) {
      this.queuedMessagesByThread.delete(threadId);
      this.notifyQueueIdle(threadId);
    }
    return true;
  }

  promoteQueuedMessage(threadId: string, index: number): boolean {
    const list = this.queuedMessagesByThread.get(threadId);
    if (!list || index <= 0 || index >= list.length) return false;
    const [item] = list.splice(index, 1);
    if (!item) return false;
    list.unshift(item);
    return true;
  }

  private async drainQueuedMessages(threadId: string): Promise<void> {
    if (this.disposed || this.drainingQueues.has(threadId)) return;
    this.drainingQueues.add(threadId);
    try {
      while (!this.disposed && !this.isTurnRunning(threadId)) {
        const queued = this.queuedMessagesByThread.get(threadId);
        if (!queued || queued.length === 0) {
          this.queuedMessagesByThread.delete(threadId);
          break;
        }
        await this.waitForSessionRotation(threadId);
        if (this.disposed) break;
        const list = this.queuedMessagesByThread.get(threadId);
        if (!list || list.length === 0) {
          this.queuedMessagesByThread.delete(threadId);
          break;
        }
        const next = list.shift();
        if (!next) break;
        if (list.length === 0) this.queuedMessagesByThread.delete(threadId);
        try {
          const accepted = await this.acceptMessage({
            ...next,
            triggerSource: next.triggerSource ?? "user",
          });
          if (accepted.kind === "started") {
            await accepted.outcome;
          }
        } catch (error) {
          this.emitEvent({
            type: "turn_end",
            threadId,
            turnId: `${threadId}:queue:${randomUUID().slice(0, 8)}`,
            status: "failed",
            finishedAt: new Date().toISOString(),
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    } finally {
      this.drainingQueues.delete(threadId);
      this.notifyQueueIdle(threadId);
    }
  }

  async sendMessage(input: IncomingMessage): Promise<void> {
    const accepted = await this.acceptMessage(input);
    const isRhythm = (input.triggerSource ?? "user") === "rhythm";
    if (accepted.kind === "steered") {
      if (isRhythm) {
        throw new Error("定时任务触发目标对话正在运行上一轮任务，已拒绝注入以避免误报完成。");
      }
      return;
    }
    const outcome = await accepted.outcome;
    if (isRhythm && outcome.status !== "completed") {
      throw new Error(
        outcome.error ??
          (outcome.status === "truncated"
            ? "定时任务执行未完成：模型输出被截断。"
            : outcome.status === "cancelled"
              ? "定时任务执行已中止。"
              : "定时任务执行失败：模型服务返回错误。"),
      );
    }
  }

  async stop(threadId: string): Promise<void> {
    await stopThreadTurn(this.sessions.get(threadId));
  }

  private async bindSessionFile(threadId: string, sessionId: string, sessionFile: string | undefined): Promise<void> {
    if (!sessionFile || this.retiredSessionIds.has(sessionId)) return;
    const latestThread = await this.repos.getThread(threadId);
    // A thread deleted while its turn ran must stay deleted, whatever its session file did since.
    if (!latestThread || sessionFile === latestThread.piSessionPath) return;
    this.registerSessionThreadMapping(sessionId, threadId, sessionFile);
    const updated: ThreadRecord = { ...latestThread, piSessionPath: sessionFile, updatedAt: new Date().toISOString() };
    await this.repos.upsertThread(updated);
    this.threadMetadataCache.set(threadId, updated);
  }

  isTurnRunning(threadId: string): boolean {
    return this.sessions.get(threadId)?.running === true;
  }

  warmSessionCount(): number {
    return this.sessions.size;
  }

  createThread(input: CreateThreadInput): Promise<ThreadRecord> {
    const defaultCwd = input.partnerId ? this.configStore.getPartner(input.partnerId)?.defaultCwd : null;
    // Only new direct conversations inherit an explicitly configured partner directory.
    // Explicit null or a goal binding takes precedence; old threads are not silently rebound.
    const withDefault = input.workspacePath === undefined && !input.goalId && defaultCwd
      ? { ...input, workspacePath: defaultCwd }
      : input;
    return createThreadRecord(this.paths, this.repos, withDefault);
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.queuedMessagesByThread.clear();
    this.unsubReload();
    await this.quiesce();
    await Promise.allSettled([...this.rotationBarriers.values()]);
  }
}
