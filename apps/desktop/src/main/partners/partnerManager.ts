import { supportsBlindReview } from "@shared/taskIpc";
import { PartnerDirectChatService, type SendDirectChatOptions } from "./partnerDirectChatService";
import type { AttachmentService } from "../attachments/attachmentService";
import type { ArtifactRepository } from "../storage/artifactRepository";
import { createHash } from "node:crypto";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { collectWorkflowExecutionEvidence, isWorkflowReadOnlyEvidenceTool } from "../workflow/deliveryExtractor";
import { partnerFingerprint } from "./partnerSubjects";
import { PartnerDispatchService } from "./partnerDispatchService";
import { withSqliteWriteRetry } from "../storage/database";
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  pathsOverlap,
  type ResourceLeaseCoordinator,
  type ResourceLeaseRecord,
  type StartupLeaseLiveness,
} from "../domain/resourceLeaseCoordinator";
import type { AcpStartGate, PoolAdmissionGate } from "../domain/admissionGates";
import type { SessionOpQueue } from "../domain/sessionOpQueue";
import type {
  CollaborationEventPayloadInput,
  CollaborationSubject,
  TaskCollaborationRecord,
  PartnerConfig,
  PartnerJobRecord,
  PartnerRuntimeKind,
  PartnerTerminalStatus,
} from "@shared/domain";
import type { HostPartnerConnectionState, HostPartnerRuntimeConnectionStatus, HostPartnerRuntimeInfo, PartnerDelegateInput, HostPartnerJobListQuery, HostPartnerJobPage } from "@shared/hostBridge";
import type { PiSessionHost } from "../pi/sessionHost";
import { resolveSessionDirective, type ContinueSeed } from "../workflow/sessionPolicy";
import type { SessionDirective } from "../workflow/types";
import type { TurnTrustRegistry } from "../pi/turnTrust";
import type { TaskRepository } from "../storage/taskRepository";
import { buildAcceptanceContract, computeFileIdentity } from "../domain/verdictParser";
import { readFileSync } from "node:fs";
import { resolveThreadExecution } from "../pi/threadPaths";
import { effectivePermissionPolicy, permissionPolicyFilePath } from "../safety/permissionPolicy";
import type { ApprovalService } from "../safety/approvalService";
import { canonicalizeToolPath, isPathInsideWorkspaces } from "../safety/pathPolicy";
import type { ConfigStore, PartnerUpsert } from "../storage/configStore";
import type { JinnPaths } from "../storage/paths";
import { redactLikelySecrets } from "../storage/redaction";
import type { IncidentSink } from "../lifecycle/incidentBundle";
import type { JinnRepositories } from "../storage/repositories";
import type { DiscoveredLocalAgent } from "@shared/runtimePresets";
import { discoverLocalAgents } from "./partnerCliRunner";
import { diffPartnerWorkspaceSnapshot, takePartnerWorkspaceSnapshot } from "./partnerWorkspaceSnapshot";
import type { AcpProbeCacheSnapshot } from "@shared/acpSessionConfig";
import type { PartnerJobProgressSnapshot } from "@shared/partnerProgress";
import { type AcpAgentProbe } from "./acpClient";
import { AcpProbeCacheStore, acpProbeCacheFileOf } from "./acpProbeCache";
import { PartnerJobProgressBuffer } from "./jobProgressBuffer";
import {
  acpProbeCacheKey,
  type PartnerRuntimeAdapter,
  type PartnerRuntimeContext,
  PartnerRuntimeRegistry,
} from "./runtimeRegistry";

interface RunningJobHandle {
  readonly partnerId: string;
  readonly runtime: PartnerRuntimeKind;
  readonly resourcePoolId: string|null;
  readonly readOnlyWorkspace:boolean;
  readonly externalSessionId: string | null;
  readonly cancel: () => void;
  readonly markSettledByShutdown: () => void;
  readonly cleanupConfirmed: () => boolean;
  readonly done: Promise<void>;
}

export interface PartnerHealthCheck {
  readonly ok: boolean;
  readonly detail: string;
  readonly connectionState?: HostPartnerConnectionState;
}

export class PartnerAssignmentError extends Error {}

/**
 * Structured directory-busy refusal (S0): the workspace lease is held by someone the dispatch cannot
 * share with. Carries a machine-readable `code` so automation can branch on it; the message stays for
 * the person. Thrown instead of the former plain Chinese `Error`, whose text was the only signal.
 */
export class PartnerDispatchBusyError extends Error {
  readonly code = "LEASE_BUSY";

  constructor(message: string, options?: { readonly cause?: unknown }) {
    super(message, options);
    this.name = "PartnerDispatchBusyError";
  }
}

/**
 * Runtimes the host itself forces read-only on: the Pi session factory sandbox, and the macOS
 * Seatbelt profile `partnerCliRunner` builds for ACP/CLI workers (`readOnlyWorkspace` excludes the
 * workspace from the writable roots and refuses full-local execution). For these partners
 * `readOnlyWorkspace === true` is a kernel-enforced fact, so overlapping directories may share a
 * `shared_read` lease. Extension-registered runtimes only carry the flag as a configuration claim —
 * the host cannot prove their sandbox — so they stay `exclusive_write`.
 */
const HOST_ENFORCED_READ_ONLY_RUNTIMES: ReadonlySet<PartnerRuntimeKind> = new Set<PartnerRuntimeKind>([
  "pi-session",
  "acp",
  "cli",
]);

export function isHostEnforcedReadOnly(partner: Pick<PartnerConfig, "runtime" | "readOnlyWorkspace">): boolean {
  return partner.readOnlyWorkspace === true && HOST_ENFORCED_READ_ONLY_RUNTIMES.has(partner.runtime);
}

/** Trust the persisted phase, never a tool-supplied session mode. */
function collaborationDirective(
  card: TaskCollaborationRecord, partner: PartnerConfig, requested?: SessionDirective,
): SessionDirective | undefined {
  if (!card.startedEventId) throw new Error("协作卡尚未开始；请先开始协作，未派发。");
  const subject = card.phase === "review" ? card.roles.reviewer
    : card.phase === "plan" ? card.roles.planner : card.roles.executor;
  if (subject?.kind !== "partner" || subject.id !== partner.id ||
      subject.sourceFingerprint !== partnerFingerprint(partner)) {
    throw new PartnerAssignmentError("协作伙伴来源与安排不一致；请重新核对角色，未派发。");
  }
  if (card.phase === "review") {
    if (!supportsBlindReview(partner)) throw new PartnerAssignmentError("独立盲审需要 Pi 伙伴；请选择支持隔离的验收者，未派发。");
    return { mode: "isolated" };
  }
  if (requested?.mode === "isolated") throw new Error("独立盲审仅用于验收阶段，未派发。");
  return requested;
}

/**
 * Strict Boss-Hub Partner & Worker Orchestrator.
 *
 * Supports unified runtimes behind one delegation & direct-chat contract:
 *   - `pi-session`: isolated Pi 1.8.0 specialist session with partner prompt & bound extensions
 *   - `acp`: protocol-driven ACP external agent (e.g. Claude Code ACP, Codex ACP, Antigravity ACP, Gemini ACP)
 *   - `cli`: generic Seatbelt-sandboxed headless CLI agent (e.g. Claude Code CLI, Codex CLI)
 *   - extension-registered runtimes via `registerRuntime`
 *
 * Guarantees startup reconciliation of zombie `running` jobs, graceful shutdown before DB close,
 * real git artifact detection, and 4 deterministic terminal states (`completed`/`failed`/`cancelled`/`needs_user`).
 */
export class PartnerManager {
  private readonly runningJobs = new Map<string, RunningJobHandle>();
  private readonly terminalListeners = new Set<(job: PartnerJobRecord) => void>();
  private readonly progressBuffer = new PartnerJobProgressBuffer();
  private readonly runtimeRegistry = new PartnerRuntimeRegistry();
  private readonly jobLeases = new Map<string, ResourceLeaseRecord>();
  private readonly deletingPartners = new Set<string>();
  private readonly startingPartnerCounts = new Map<string, number>();
  private readonly activeDirectoryRegistrations: Array<{ readonly path: string; readonly done: Promise<void> }> = [];
  private shuttingDown = false;
  private incidentSink: IncidentSink | undefined;
  private readonly directChat: PartnerDirectChatService;
  private readonly dispatchService: PartnerDispatchService | undefined;
  private leaseCoordinator: ResourceLeaseCoordinator | undefined;
  private poolAdmissionGate: PoolAdmissionGate | undefined;
  private acpStartGate: AcpStartGate | undefined;
  private sessionOpQueue: SessionOpQueue | undefined;

  constructor(
    private readonly paths: JinnPaths,
    private readonly configStore: ConfigStore,
    private readonly repos: JinnRepositories,
    private readonly sessionHost: Pick<PiSessionHost, "sessionFactory" | "roomBlocked">,
    private readonly approvalService: ApprovalService | undefined,
    private readonly appVersion: string,
    /** Masks stored secrets in what a worker reports back. */
    private readonly redact: (text: string) => Promise<string> = (text) => Promise.resolve(redactLikelySecrets(text)),
    /** A worker run is nobody's own: approvals asked in it are parked, never waited on. */
    private readonly turnTrust?: TurnTrustRegistry,
    attachmentService?: AttachmentService,
    artifactRepository?: ArtifactRepository,
    /** Collaboration cards: the reconcile-hold directory lock and the atomic dispatch store.
     * Absent (as in old assemblies) the collaboration door stays closed; ordinary delegation
     * is unaffected. */
    private readonly collaborationStore?: Pick<
      TaskRepository,
      | "listCollaborationsByHold"
      | "beginCollaborationDelegation"
      | "getCollaboration"
      | "findCollaborationEventByOperation"
      | "findDispatchEventByJob"
      | "listActiveCollaborationJobs"
      | "appendCollaborationEvent"
      | "hasPartnerJobEvent"
      | "listCollaborationEventsAscending"
      | "getCollaborationEventById"
    > & Partial<Pick<TaskRepository, "get" | "latestVerdictEvent">>,
    /** Full final answers spill here (J03, four-layer storage: no unbounded text in SQLite). */
    private readonly blobStore?: { spillLargeOutput(label: string, content: string, scopeId?: string): { blobPath: string; totalBytes: number } },
    /** Notifies listeners whenever a partner job is created, claimed, or reaches a terminal state. */
    private readonly onJobsChanged?: () => void,
  ) {
    this.directChat = new PartnerDirectChatService(
      paths,
      configStore,
      repos,
      (runtime) => this.runtimeRegistry.get(runtime),
      () => this.runtimeContext(),
      redact,
      // Images an external agent returns with a direct-chat answer stage through the same blob store.
      attachmentService,
    );
    this.dispatchService = attachmentService && artifactRepository
      ? new PartnerDispatchService(paths, attachmentService, artifactRepository)
      : undefined;
  }

  getPartner(partnerId: string): PartnerConfig | null {
    return this.configStore.getPartner(partnerId);
  }

  directRunning(id: string): boolean { return this.directChat.running(id); }
  isDirectChatThread(threadId: string) { return this.directChat.isDirectChatThread(threadId); }
  loadDirectChatMessages(threadId: string) { return this.directChat.loadDirectChatMessages(threadId); }
  sendDirectChatMessage(threadId: string, text: string, options?: SendDirectChatOptions) {
    if(this.sessionHost.roomBlocked?.(threadId)) throw Error("请在群聊中发送。");
    return this.directChat.sendDirectChatMessage(threadId, text, options);
  }
  deleteDirectChat(threadId: string) { this.directChat.deleteDirectChat(threadId); }
  stopDirectChat(threadId: string) { this.directChat.stopDirectChat(threadId); }
  consumeDirectChatCancellation(threadId: string) { return this.directChat.consumeDirectChatCancellation(threadId); }

  /** Wires the shared persistent workspace/worktree lease coordinator (Batch 1 P0). */
  setLeaseCoordinator(coordinator: ResourceLeaseCoordinator | undefined): void {
    this.leaseCoordinator = coordinator;
  }

  setAdmissionGates(poolGate: PoolAdmissionGate | undefined, acpStartGate?: AcpStartGate): void {
    this.poolAdmissionGate = poolGate;
    this.acpStartGate = acpStartGate;
  }

  setSessionOpQueue(queue: SessionOpQueue | undefined): void {
    this.sessionOpQueue = queue;
  }

  /** Wires an optional runtime tripwire sink without coupling PartnerManager to disk storage. */
  setIncidentSink(sink: IncidentSink | undefined): void {
    this.incidentSink = sink;
  }

  runtimeContext(): PartnerRuntimeContext {
    return {
      paths: this.paths,
      configStore: this.configStore,
      repos: this.repos,
      sessionFactory: this.sessionHost.sessionFactory,
      approvalService: this.approvalService,
      turnTrust: this.turnTrust,
      appVersion: this.appVersion,
      redact: (text) => this.redact(text),
      ...(this.incidentSink ? { onIncident: this.incidentSink } : {}),
      ...(this.acpStartGate ? { acpStartGate: this.acpStartGate } : {}),
      ...(this.sessionOpQueue ? { sessionOpQueue: this.sessionOpQueue } : {}),
    };
  }

  private async withPartnerStartGuard<T>(partnerId: string, operation: () => Promise<T>): Promise<T> {
    if (this.deletingPartners.has(partnerId)) {
      throw new Error(`伙伴 '${partnerId}' 正在删除中，无法派发新任务。`);
    }
    this.startingPartnerCounts.set(partnerId, (this.startingPartnerCounts.get(partnerId) ?? 0) + 1);
    try {
      return await operation();
    } finally {
      const remaining = (this.startingPartnerCounts.get(partnerId) ?? 1) - 1;
      if (remaining <= 0) this.startingPartnerCounts.delete(partnerId);
      else this.startingPartnerCounts.set(partnerId, remaining);
    }
  }

  private async resolveDispatchDirectory(
    partnerId: string,
    parentThreadId: string,
    requestedCwd?: string,
  ): Promise<string | null> {
    const partner = this.configStore.getPartner(partnerId);
    // The lease coordinator's committed transactions pin the embedded driver's single connection
    // for a few milliseconds after they close; these launch-time reads retry through that window
    // instead of surfacing a false dispatch failure (same discipline as withSqliteWriteRetry writes).
    const parentThread = await withSqliteWriteRetry(() => this.repos.getThread(parentThreadId));
    if (!partner || !parentThread) return null;
    const execution = await withSqliteWriteRetry(() =>
      resolveThreadExecution(
        this.paths,
        this.repos,
        parentThread,
        effectivePermissionPolicy(permissionPolicyFilePath(this.paths.homeDir), parentThread.id),
      ),
    );
    const raw = (requestedCwd ?? "").trim() || (partner.defaultCwd ?? "").trim() || execution.cwd;
    return canonicalizeToolPath(raw);
  }

  /**
   * Serializes ONLY overlapping-directory dispatch registration (preflight + lease/job creation),
   * never across unrelated directories and never spanning actual job execution.
   */
  private async withOverlappingDirectoryRegistration<T>(
    normalizedCwd: string | null,
    operation: () => Promise<T>,
  ): Promise<T> {
    if (!normalizedCwd) return operation();
    for (;;) {
      const overlapping = this.activeDirectoryRegistrations.find((entry) => pathsOverlap(normalizedCwd, entry.path));
      if (!overlapping) break;
      await overlapping.done.catch(() => undefined);
    }
    let release!: () => void;
    const done = new Promise<void>((resolve) => {
      release = resolve;
    });
    const record = { path: normalizedCwd, done };
    this.activeDirectoryRegistrations.push(record);
    try {
      return await operation();
    } finally {
      const idx = this.activeDirectoryRegistrations.indexOf(record);
      if (idx >= 0) this.activeDirectoryRegistrations.splice(idx, 1);
      release();
    }
  }

  registerRuntime(adapter: PartnerRuntimeAdapter): void {
    this.runtimeRegistry.register(adapter);
  }

  /**
   * Replaces the set of runtime extensions contributed by Pi Packages: registers everything
   * provided and drops previously extension-provided kinds that are gone. Built-in runtimes
   * (pi-session / acp / cli) are never touched.
   */
  syncRuntimeExtensions(adapters: readonly PartnerRuntimeAdapter[]): void {
    this.runtimeRegistry.replaceExtensions(adapters);
  }
  async listRuntimes(): Promise<readonly HostPartnerRuntimeInfo[]> {
    return this.runtimeRegistry.listInfo(this.runtimeContext());
  }

  async setupRuntime(runtimeId: PartnerRuntimeKind, input: unknown): Promise<HostPartnerRuntimeConnectionStatus> {
    const adapter = this.runtimeRegistry.get(runtimeId);
    if (!adapter?.setupConnection || !adapter.setupFields) throw new Error("所选伙伴扩展没有连接设置入口；伙伴配置未修改。");
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("连接设置格式无效；伙伴配置未修改。");
    const values: Record<string, string> = {};
    for (const [key, value] of Object.entries(input)) {
      if (typeof value !== "string") throw new Error("连接设置必须是文本；伙伴配置未修改。");
      if (!adapter.setupFields.some((field) => field.key === key)) throw new Error("连接设置包含扩展未声明的字段；伙伴配置未修改。");
      values[key] = value;
    }
    for (const field of adapter.setupFields) {
      if (field.required && !values[field.key]?.trim()) throw new Error(`请填写${field.label}；伙伴配置未修改。`);
    }
    return adapter.setupConnection(values);
  }

  discoverAgents(): readonly DiscoveredLocalAgent[] {
    return discoverLocalAgents();
  }

  private resolveAdapter(partner: PartnerConfig): PartnerRuntimeAdapter | undefined {
    return this.runtimeRegistry.get(partner.runtime);
  }

  onJobFinished(listener: (job: PartnerJobRecord) => void): () => void {
    this.terminalListeners.add(listener);
    return () => {
      this.terminalListeners.delete(listener);
    };
  }

  /** Returns true when this host process holds a live execution handle for the job. */
  isJobMonitored(jobId: string): boolean {
    return this.runningJobs.has(jobId);
  }

  private async finishJobAtomic(
    id: string,
    status: PartnerTerminalStatus,
    resultSummary: string,
    artifacts: readonly string[] = [],
    externalSessionId?: string | null,
    tokenUsage?: { readonly input: number; readonly output: number } | null,
  ): Promise<{ readonly transitioned: boolean; readonly job: PartnerJobRecord }> {
    // Job settlement interleaves with lease transactions (the directory lock's single source of
    // truth), and the embedded driver's single connection stays pinned briefly after a lease tx
    // commits — so a settle-time write can land in that window. Retry like every other write path;
    // an unguarded miss here would record a job `failed` that actually completed.
    const job = await withSqliteWriteRetry(() =>
      this.repos.finishPartnerJob(id, status, resultSummary, artifacts, externalSessionId, tokenUsage),
    );
    const transitioned = typeof this.repos.didTransitionPartnerJob === "function"
      ? this.repos.didTransitionPartnerJob(job)
      : true;
    return { transitioned, job };
  }

  /** Returns the bounded in-memory live progress snapshot for one job, or null if unavailable. */
  getJobProgress(jobId: string): PartnerJobProgressSnapshot | null {
    return this.progressBuffer.get(jobId);
  }

  /** Subscribes to throttled live progress snapshots emitted while partner jobs run. */
  onJobProgress(listener: (snapshot: PartnerJobProgressSnapshot) => void): () => void {
    return this.progressBuffer.subscribe(listener);
  }

  private notifyFinished(job: PartnerJobRecord): void {
    if (this.shuttingDown) return;
    this.notifyJobsChanged();
    for (const listener of this.terminalListeners) {
      listener(job);
    }
  }

  private notifyJobsChanged(): void {
    if (this.shuttingDown) return;
    try {
      this.onJobsChanged?.();
    } catch {
      // Listener errors must never disrupt job lifecycle transitions.
    }
  }

  /** Lightweight active job states across BOTH collaborated and ordinary delegations. */
  listActiveJobStates(): Promise<readonly Pick<PartnerJobRecord, "id" | "partnerId" | "status">[]> {
    return this.repos.listActivePartnerJobStates();
  }

  /**
   * The stored FULL final answer of a job, read from the output_stored event + blob archive
   * (J03). The acceptance verdict applies ONLY answers read here — the calling model can never
   * paste an answer into the verdict through tool arguments. Null when nothing was archived.
   */
  async readWorkflowExecutionEvidence(jobId: string): Promise<string> {
    const events = await this.repos.listPartnerJobEvents(jobId);
    const evidence = events.find(event => event.eventType === "tool_evidence");
    if (evidence?.metadataJson) {
      try {
        const parsed: unknown = JSON.parse(evidence.metadataJson);
        if (parsed && typeof parsed === "object" && "summary" in parsed && typeof parsed.summary === "string") {
          return parsed.summary.slice(0, 12000);
        }
      } catch (error) {
        console.error("[Jinn] Invalid workflow tool evidence", jobId, error);
      }
    }
    const job = await this.repos.getPartnerJob(jobId);
    const ref = job?.externalSessionId;
    if (!job || job.runtime !== "pi-session" || !ref || !/^pi:[a-zA-Z0-9_-]+\.jsonl$/u.test(ref)) {
      return "没有可核验的 Pi 工具调用记录。";
    }
    try {
      const file = join(this.paths.sessionsDir, ref.slice(3));
      const branch = SessionManager.open(file, this.paths.sessionsDir, job.cwd).getBranch();
      return collectWorkflowExecutionEvidence(branch);
    } catch (error) {
      console.error("[Jinn] Could not read workflow execution evidence", jobId, error);
      return "执行工具记录无法读取，需要独立核验。";
    }
  }

  async readStoredFullAnswer(jobId: string): Promise<{ readonly text: string; readonly outputComplete: boolean } | null> {
    const events = await this.repos.listPartnerJobEvents(jobId);
    const stored = events.find((event) => event.eventType === "output_stored");
    if (!stored) return null;
    let metadata: { blobPath?: string; outputComplete?: boolean } = {};
    try {
      metadata = JSON.parse(stored.metadataJson ?? "{}") as { blobPath?: string; outputComplete?: boolean };
    } catch {
      return { text: "", outputComplete: false };
    }
    if (typeof metadata.blobPath !== "string") return { text: "", outputComplete: false };
    try {
      return { text: readFileSync(metadata.blobPath, "utf8"), outputComplete: metadata.outputComplete === true };
    } catch {
      return { text: "", outputComplete: false };
    }
  }

  /**
   * J03: when the runtime holds the FULL final answer, spill it to a controlled blob and record
   * the structured reference — so the acceptance parser reads the whole answer (a truncated
   * summary is never enough) and an `outputComplete: false` answer can never pass silently.
   */
  private async archiveFullAnswer(job: PartnerJobRecord, fullText: string | undefined, outputComplete: boolean | undefined): Promise<void> {
    if (fullText === undefined || fullText === null || fullText.length === 0) return;
    let spill: { readonly blobPath: string; readonly totalBytes: number } | null = null;
    let spillFailed = false;
    try {
      spill = this.blobStore
        ? this.blobStore.spillLargeOutput(`partner-answer-${job.id}`, fullText, job.id)
        : null;
    } catch (error) {
      spillFailed = true;
      console.warn(`[Jinn] Could not spill full answer blob for ${job.id}: ${error instanceof Error ? error.message : String(error)}`);
      this.incidentSink?.({
        kind: "state_anomaly",
        severity: "error",
        source: "partnerManager.archiveFullAnswer",
        summary: `伙伴任务 ${job.id} 完整最终答复落盘失败，已标记为不完整。`,
        dedupeKey: `archive_spill_fail:${job.id}`,
        threadId: job.parentThreadId,
        jobId: job.id,
        partnerId: job.partnerId,
        error,
      });
    }
    const effectiveComplete = !spillFailed && outputComplete === true;
    const summaryText = spillFailed
      ? `完整最终答复落盘失败（${fullText.length} 字节，outputComplete=false）；无法供独立验收读取。`
      : spill
        ? `完整最终答复已存档（${spill.totalBytes} 字节，outputComplete=${effectiveComplete}）。`
        : `完整最终答复已在内存中（${fullText.length} 字节，outputComplete=${effectiveComplete}）；宿主未装配输出存档，仅记录完整性标记。`;
    await this.repos
      .appendPartnerJobEvent?.(
        job.id,
        "output_stored",
        summaryText,
        {
          ...(spill ? { blobPath: spill.blobPath } : {}),
          bytes: spill ? spill.totalBytes : fullText.length,
          outputComplete: effectiveComplete,
          ...(spillFailed ? { spillFailed: true } : {}),
        },
      )
      .catch((error: unknown) => {
        console.warn(`[Jinn] Could not persist output_stored for ${job.id}: ${error instanceof Error ? error.message : String(error)}`);
        this.incidentSink?.({
          kind: "state_anomaly",
          severity: "error",
          source: "partnerManager.archiveFullAnswer",
          summary: `伙伴任务 ${job.id} 的 output_stored 事件写入数据库失败。`,
          dedupeKey: `archive_event_fail:${job.id}`,
          threadId: job.parentThreadId,
          jobId: job.id,
          partnerId: job.partnerId,
          error,
        });
      });
  }

  /**
   * Reconciles stale `queued` / `running` partner jobs left behind by a previous crash or forced quit
   * so workspace locks never remain stuck permanently.
   */
  async reconcileStaleJobsOnStartup(): Promise<number> {
    const staleJobs = await this.repos.listActivePartnerJobs();
    const fullStaleJobs = await Promise.all(
      staleJobs.map((job) => this.repos.getPartnerJob(job.id).catch(() => null)),
    );
    const staleJobById = new Map(
      fullStaleJobs
        .filter((job): job is PartnerJobRecord => job !== null)
        .map((job) => [job.id, job] as const),
    );
    const activeCollaborationJobs = (await this.collaborationStore?.listActiveCollaborationJobs()) ?? [];
    const activeCollabByJobId = new Map(activeCollaborationJobs.map((entry) => [entry.jobId, entry] as const));
    const collaborationJobIds = new Set(activeCollabByJobId.keys());
    // The plain batch sweep excludes collaboration jobs at the SQL level; this method then runs
    // their own recovery (queued resumes once, running becomes an unknown outcome).
    const count = await this.repos.reconcileStalePartnerJobs(
      "上次应用异常退出时该伙伴任务尚未结束，已自动标记为失败并释放工作目录锁。",
    );
    // Collaboration recovery may resume a provably unstarted queued job from the same
    // materialized context. Do not delete that context before the recovery pass; running
    // collaboration jobs also retain it while their outcome is unknown.
    for (const job of staleJobs) {
      if (collaborationJobIds.has(job.id)) continue;
      this.dispatchService?.cleanupMaterializedContext(job.cwd, job.id);
    }
    await this.leaseCoordinator
      ?.recoverOnStartup((lease): StartupLeaseLiveness => {
        if (lease.ownerKind === "room_turn") return "unknown";
        // In-process scheduler turns died with the previous Electron process.
        if (lease.ownerKind === "rhythm" || lease.ownerKind === "task_trigger") return "dead";
        if (lease.ownerKind === "collaboration_job") {
          const collab = activeCollabByJobId.get(lease.ownerId);
          // A running collaboration job may still have an external worker; hold for reconciliation.
          // A queued (provably unstarted) or already terminal job releases cleanly.
          return collab?.status === "running" ? "unknown" : "dead";
        }
        const priorJob = staleJobById.get(lease.ownerId);
        // Only an external running job with a remote session id has an unknown remote fate.
        if (priorJob?.status === "running" && priorJob.externalSessionId) return "unknown";
        return "dead";
      })
      .catch(() => undefined);
    await this.recoverCollaborationJobsOnStartup();
    return count;
  }

  /**
   * The collaboration startup recovery (architecture §4): a `queued` dispatched job is provably
   * unstarted, so after re-verifying the card's occupancy and the partner's authorization the
   * SAME job resumes exactly once via the conditional claim; a `running` one whose process died
   * with the app becomes a structured unknown outcome and its card is held for reconciliation
   * with the occupancy kept. Terminal jobs without a receipt are NOT handled here — they go
   * through the unified reconciler's backlog (idempotent), wired at assembly.
   */
  private async recoverCollaborationJobsOnStartup(): Promise<void> {
    if (!this.collaborationStore) return;
    const active = await this.collaborationStore.listActiveCollaborationJobs();
    for (const entry of active) {
      const job = await this.repos.getPartnerJob(entry.jobId);
      if (!job) continue;
      if (entry.status === "queued") {
        const card = await this.collaborationStore.getCollaboration(entry.taskId);
        if (!card || card.activeJobId !== entry.jobId || card.hold !== "none") continue;
        const partner = this.configStore.getPartner(job.partnerId);
        // Authorization re-check: a partner that is gone or disabled keeps the job queued for the
        // person to decide — the claim itself stays provably unstarted.
        if (!partner || !partner.enabled) continue;
        const dispatch = await this.collaborationStore.findDispatchEventByJob(job.id);
        const fields = dispatch?.payload.fields;
        let directive: SessionDirective | undefined;
        try {
          directive = collaborationDirective(card, partner);
          if (!dispatch || dispatch.taskId !== card.taskId || partner.role === "boss" || job.runtime !== partner.runtime ||
              (fields && typeof fields === "object" && "sourceFingerprint" in fields &&
                fields.sourceFingerprint !== partnerFingerprint(partner))) {
            throw new Error("伙伴来源已变更；请重新核对角色，未恢复执行。");
          }
        } catch (error) {
          await this.repos.finishPartnerJob(job.id, "failed", String(error), [], null);
          continue;
        }
        // The thread and its workspace grant are re-verified the same way the launch path will:
        // a directory whose authorization was revoked keeps the job queued for the person.
        const parentThread = await this.repos.getThread(job.parentThreadId);
        if (!parentThread) continue;
        const execution = await resolveThreadExecution(this.paths, this.repos, parentThread,
          effectivePermissionPolicy(permissionPolicyFilePath(this.paths.homeDir), parentThread.id));
        if (!isPathInsideWorkspaces(job.cwd, execution.workspaces)) continue;
        let acquiredLease: ResourceLeaseRecord | null = null;
        if (this.leaseCoordinator) {
          const mode = directive?.mode === "isolated" || isHostEnforcedReadOnly(partner) ? "shared_read" : "exclusive_write";
          const leaseRes = await this.leaseCoordinator.acquire({
            resourcePath: job.cwd,
            resourceKind: "workspace",
            mode,
            ownerKind: "collaboration_job",
            ownerId: job.id,
            parentThreadId: job.parentThreadId,
            policy: "block",
          });
          if (leaseRes.outcome !== "acquired" || !leaseRes.lease) continue;
          acquiredLease = leaseRes.lease;
          this.jobLeases.set(job.id, acquiredLease);
        }
        const claimed = await this.repos.claimQueuedPartnerJob(entry.jobId);
        if (!claimed) {
          if (acquiredLease && this.leaseCoordinator) {
            await this.leaseCoordinator
              .releaseAfterCleanup(
                { leaseToken: acquiredLease.leaseToken, ownerKind: acquiredLease.ownerKind, ownerId: acquiredLease.ownerId },
                true,
              )
              .catch(() => undefined);
            this.jobLeases.delete(job.id);
          }
          continue;
        }
        this.notifyJobsChanged();
        void this.executeJob(job, partner, directive);
        continue;
      }
      // running: the app died while the job was out — its fate is unknown, whatever the runtime.
      const alreadyMarked = await this.repos.hasPartnerJobEvent(entry.jobId, "reconciliation_required");
      if (!alreadyMarked) {
        await this.repos
          .appendPartnerJobEvent?.(
            entry.jobId,
            "reconciliation_required",
            "上次应用异常退出时该协作作业仍在运行，其最终结果未知，需核对。",
            { partnerId: job.partnerId, cwd: job.cwd, reason: "startup_scan" },
          )
          .catch((error: unknown) => {
            console.warn(`[Jinn] Could not persist reconciliation_required for ${entry.jobId}: ${error instanceof Error ? error.message : String(error)}`);
          });
      }
      const card = await this.collaborationStore.getCollaboration(entry.taskId);
      if (!card || card.activeJobId !== entry.jobId || card.hold === "reconcile") continue;
      const operationId = `reconcile:${entry.jobId}`;
      await this.collaborationStore
        .appendCollaborationEvent({
          taskId: entry.taskId,
          expectedRevision: card.revision,
          kind: "reconcile",
          actor: { kind: "system", id: "jinn-host", displayName: "Jinn" },
          operationId,
          requestDigest: createHash("sha256").update(operationId).digest("hex"),
          payload: { schemaVersion: 1, fields: { reason: "startup_scan", jobId: entry.jobId } },
          snapshotPatch: { hold: "reconcile", holdReason: `作业 ${entry.jobId} 的最终结果未知（应用退出），需核对后再继续。` },
          taskPatch: { status: "blocked", blockedReason: `伙伴作业 ${entry.jobId} 结果未知（应用退出），待核对。` },
        })
        .catch((error: unknown) => {
          console.warn(`[Jinn] Could not hold task ${entry.taskId} for reconciliation of ${entry.jobId}: ${error instanceof Error ? error.message : String(error)}`);
        });
    }
  }

  listPartners(): readonly PartnerConfig[] {
    return this.configStore.listPartners();
  }

  /** Running jobs per configured resource pool id, so one subscription/quota pool is not overloaded blindly. */
  activeResourcePoolCounts(): Readonly<Record<string, number>> {
    const counts=new Map<string,number>();
    for(const handle of this.runningJobs.values()){
      if(handle.resourcePoolId)counts.set(handle.resourcePoolId,(counts.get(handle.resourcePoolId)??0)+1);
    }
    return Object.fromEntries(counts);
  }

  /** Actual live handles per partner, not the total of its subscription pool. */
  activePartnerCounts():Readonly<Record<string,number>> {
    const counts=new Map<string,number>();
    for(const handle of this.runningJobs.values())counts.set(handle.partnerId,(counts.get(handle.partnerId)??0)+1);
    return Object.fromEntries(counts);
  }

  upsertPartner(upsert: PartnerUpsert, promptMarkdown?: string): PartnerConfig {
    return this.configStore.upsertPartner(upsert, promptMarkdown);
  }

  async deletePartner(partnerId: string): Promise<boolean> {
    if (partnerId === "boss") throw new Error("不能删除主 Agent。");
    if (this.deletingPartners.has(partnerId)) return false;
    this.deletingPartners.add(partnerId);
    try {
      if ((this.startingPartnerCounts.get(partnerId) ?? 0) > 0) {
        throw new Error("该伙伴正在启动新任务。请稍后再删除；现有配置未改动。");
      }
      const persisted = await this.repos.listActivePartnerJobs();
      const live = Array.from(this.runningJobs.values()).some((handle) => handle.partnerId === partnerId);
      const queuedOrRunning = persisted.some((job) => job.partnerId === partnerId);
      if (live || queuedOrRunning) {
        throw new Error("该伙伴仍有排队或运行中的任务。请先等它结束或取消；现有配置未改动。");
      }
      if (this.directChat.hasActiveDirectChatForPartner(partnerId)) {
        throw new Error("该伙伴仍在直聊中。请等待本轮结束后再删除；现有配置未改动。");
      }
      return this.configStore.deletePartner(partnerId);
    } finally {
      this.deletingPartners.delete(partnerId);
    }
  }

  async checkHealth(partnerId: string): Promise<PartnerHealthCheck> {
    const partner = this.configStore.getPartner(partnerId);
    if (!partner) return { ok: false, detail: `未找到伙伴 ${partnerId}`, connectionState: "not_configured" };
    if (!partner.enabled) return { ok: false, detail: "该伙伴已停用", connectionState: "unavailable" };

    const adapter = this.resolveAdapter(partner);
    if (!adapter) {
      return { ok: false, detail: `未注册的伙伴驱动：${partner.runtime}`, connectionState: "unavailable" };
    }
    return adapter.checkPartnerHealth(partner, this.runtimeContext());
  }

  /**
   * What the partner's own agent offers on a session — the model list above all — read from the
   * agent per the protocol it speaks (only the ACP runtime asks; others have no way to). The
   * agent's failure text is masked before it crosses IPC: a stderr can name tokens or links.
   */
  async probeSessionConfig(partnerId: string, force = false): Promise<AcpAgentProbe> {
    const partner = this.configStore.getPartner(partnerId);
    if (!partner) throw new Error(`未找到伙伴 ${partnerId}，无法探测其会话配置。`);
    return this.probePartnerConfig(partner, force);
  }

  async probePartnerConfig(partner: PartnerConfig, force = false): Promise<AcpAgentProbe> {
    const adapter = this.resolveAdapter(partner);
    if (!adapter) throw new Error(`未注册的伙伴驱动：${partner.runtime}，无法探测其会话配置。`);
    if (!adapter.probeSessionConfig) throw new Error("该驱动无法向代理询问会话配置；只有 ACP 协议代理能提供模型清单。");
    try {
      return await adapter.probeSessionConfig(partner, this.runtimeContext(), force);
    } catch (error) {
      const said = error instanceof Error ? error.message : String(error);
      throw new Error(await this.redact(said), { cause: error });
    }
  }

  /**
   * The partner's persisted probe answer, read from the cache file only — this never spawns an
   * agent process or opens a session. Null when the partner has no stored answer under its current
   * launch configuration (or is not an ACP partner at all).
   */
  async getCachedSessionConfig(partnerId: string): Promise<AcpProbeCacheSnapshot | null> {
    const partner = this.configStore.getPartner(partnerId);
    if (!partner || partner.runtime !== "acp") return null;
    return new AcpProbeCacheStore(acpProbeCacheFileOf(this.paths)).read(acpProbeCacheKey(partner));
  }

  async delegate(input: PartnerDelegateInput): Promise<PartnerJobRecord> {
    return this.withPartnerStartGuard(input.partnerId, async () => {
      const targetDir = await this.resolveDispatchDirectory(input.partnerId, input.parentThreadId, input.cwd);
      return this.withOverlappingDirectoryRegistration(targetDir, () => this.delegateSerialized(input));
    });
  }

  /** Everything the two dispatch doors share, run entirely outside any transaction: partner
   * identity, workspace authorization, the materialized manifest, directory exclusion (live jobs
   * AND collaboration cards held for reconciliation — the hold is read from the structured
   * column, never parsed out of a summary) and the connection preflight. */
  private async preflightDispatch(args: {
    readonly partnerId: string;
    readonly parentThreadId: string;
    readonly objective: string;
    readonly expectedOutput?: string | null;
    readonly contextRefs?: readonly string[];
    readonly requestedCwd?: string;
  }): Promise<{
    readonly partner: PartnerConfig;
    readonly normalizedCwd: string;
    readonly dispatchManifestJson: string | null;
    readonly contextRefs: readonly string[];
    readonly expectedOutput: string | null;
  }> {
    const partner = this.configStore.getPartner(args.partnerId);
    if (!partner) {
      throw new Error(`未找到伙伴 '${args.partnerId}'。请先调用 partner_list 查看可用伙伴。`);
    }
    if (partner.role === "boss") {
      throw new Error("不能把任务递归委派给主 Agent 自身；请委派给具体执行伙伴。");
    }
    if (!partner.enabled) {
      throw new Error(`伙伴 '${partner.name}' 当前已停用，请在伙伴页启用后再委派。`);
    }

    // The lease coordinator's committed transactions pin the embedded driver's single connection
    // for a few milliseconds after they close; these launch-time reads retry through that window
    // instead of surfacing a false dispatch failure (same discipline as withSqliteWriteRetry writes).
    const parentThread = await withSqliteWriteRetry(() => this.repos.getThread(args.parentThreadId));
    if (!parentThread) throw new Error("委派所属对话不存在，任务未启动。");
    const execution = await withSqliteWriteRetry(() =>
      resolveThreadExecution(this.paths, this.repos, parentThread,
        effectivePermissionPolicy(permissionPolicyFilePath(this.paths.homeDir), parentThread.id)),
    );
    const objective = args.objective.trim();
    if (!objective || objective.length > 30_000) throw new Error("伙伴任务目标不能为空，且不能超过 30,000 个字符。");
    const expectedOutput = args.expectedOutput?.trim() || null;
    if (expectedOutput && expectedOutput.length > 4_000) throw new Error("预期交付说明不能超过 4,000 个字符。");
    const requestedCwd = (args.requestedCwd ?? "").trim() || (partner.defaultCwd ?? "").trim() || execution.cwd;
    const normalizedCwd = canonicalizeToolPath(requestedCwd);
    if (!existsSync(normalizedCwd)) {
      throw new Error(`目标工作目录不存在：${normalizedCwd}。请确认目录路径后重试。`);
    }
    const authorizedWorkspaces = execution.workspaces;
    if (!isPathInsideWorkspaces(normalizedCwd, authorizedWorkspaces)) {
      throw new Error(
        `工作区边界已拦截：伙伴派发目录 (${normalizedCwd}) 不在当前对话已授权的工作目录内。`,
      );
    }

    if ((args.contextRefs?.length ?? 0) > 0 && !this.dispatchService) {
      throw new Error("伙伴上下文解析服务尚未初始化；未启动任务，也未传递任何附件。");
    }
    const dispatchManifest = this.dispatchService
      ? await this.dispatchService.prepare({
          parentThreadId: args.parentThreadId,
          objective,
          expectedOutput,
          contextRefs: args.contextRefs,
          cwd: normalizedCwd,
          authorizedWorkspaces,
        })
      : null;
    const contextRefs = dispatchManifest?.resources.map((resource) => resource.ref) ?? [];

    // A collaboration card held for reconciliation means an unknown outcome may still be working
    // in that directory; its occupancy comes from the structured hold column, never from a summary.
    // The unknown beats the merely busy: this check runs before the live-job conflict.
    const heldCards = this.collaborationStore
      ? await this.collaborationStore.listCollaborationsByHold("reconcile")
      : [];
    for (const card of heldCards) {
      const heldJobId = card.activeJobId;
      if (heldJobId === null) continue;
      const heldJob = await withSqliteWriteRetry(() => this.repos.getPartnerJob(heldJobId));
      if (!heldJob) continue;
      if (isPathInsideWorkspaces(normalizedCwd, [heldJob.cwd]) || isPathInsideWorkspaces(heldJob.cwd, [normalizedCwd])) {
        throw new Error(
          `目录 ${normalizedCwd} 有一张协作卡（任务 ${card.taskId}）处于待核对（reconcile）状态，其作业 ${heldJob.id} 的结果未知；请先核对该结果后再派发。`,
        );
      }
    }

    // Directory exclusion is the ResourceLeaseCoordinator's single source of truth (S0): the lease
    // acquired by the caller below is the one arbiter of overlap. The former hand-written
    // `listActivePartnerJobs` scan here drifted from it (it judged by runtime name and stale
    // persisted rows), so it is gone; the reconcile-hold check above stays as its own guard.

    // Static configuration, runtime registration, and workspace/directory authorization are already
    // verified above; skip preflight checkHealth here because quota/network/transient states
    // cannot be reliably predicted ahead of execution.
    return {
      partner,
      normalizedCwd,
      dispatchManifestJson: dispatchManifest ? JSON.stringify(dispatchManifest) : null,
      contextRefs,
      expectedOutput,
    };
  }

  private async delegateSerialized(input: PartnerDelegateInput): Promise<PartnerJobRecord> {
    const preflight = await this.preflightDispatch({
      partnerId: input.partnerId,
      parentThreadId: input.parentThreadId,
      objective: input.prompt,
      expectedOutput: input.expectedOutput,
      contextRefs: input.contextRefs,
      requestedCwd: input.cwd,
    });
    const partner = preflight.partner;

    // Session binding (S1): plain delegates start fresh — the per-cwd implicit seed is gone. Only
    // an explicit `continueJobId` that validates (same partner, same directory, terminal, carrying
    // a session reference) continues the previous session, with the full fallback context in hand.
    const continueJobId = input.continueJobId?.trim() ?? "";
    const seed: ContinueSeed | null = continueJobId
      ? await withSqliteWriteRetry(() => this.repos.getPartnerJob(continueJobId))
      : null;
    const directive = resolveSessionDirective({
      continueJobId,
      seed,
      partnerId: partner.id,
      cwd: preflight.normalizedCwd,
      nextPrompt: input.prompt.trim(),
    });

    const job = await this.repos.createPartnerJob({
      parentThreadId: input.parentThreadId,
      partnerId: partner.id,
      runtime: partner.runtime,
      prompt: input.prompt.trim(),
      cwd: preflight.normalizedCwd,
      expectedOutput: preflight.expectedOutput,
      contextRefs: [...preflight.contextRefs],
      dispatchManifestJson: preflight.dispatchManifestJson,
      externalSessionId: null,
    });
    if (this.leaseCoordinator) {
      const mode = isHostEnforcedReadOnly(partner) ? "shared_read" : "exclusive_write";
      const leaseRes = await this.leaseCoordinator.acquire({
        resourcePath: preflight.normalizedCwd,
        resourceKind: "workspace",
        mode,
        ownerKind: "partner_job",
        ownerId: job.id,
        parentThreadId: input.parentThreadId,
        policy: "block",
      });
      if (leaseRes.outcome !== "acquired" || !leaseRes.lease) {
        await this.repos.finishPartnerJob(job.id, "failed", leaseRes.reason ?? "无法获取目标工作目录资源租约。", [], null).catch(() => undefined);
        throw new PartnerDispatchBusyError(
          leaseRes.reason
            ? `目录 ${preflight.normalizedCwd} 已有运行中的伙伴任务或冲突租约（${leaseRes.reason}）。为防止代码写冲突，仅宿主强制只读沙箱内的任务可在重叠目录并发；任何涉及写入的任务请等待其结束、取消该任务，或在授权工作区内创建 .worktrees/<task> 隔离目录后并行派发。`
            : `目录 ${preflight.normalizedCwd} 资源租约占用冲突；未启动执行。`,
        );
      }
      this.jobLeases.set(job.id, leaseRes.lease);
    }
    await this.repos
      .appendPartnerJobEvent?.(job.id, "created", `任务已建立，等待派发到 ${partner.runtime} 运行时。`, {
        partnerId: partner.id,
        runtime: partner.runtime,
        resourceCount: preflight.contextRefs.length,
      })
      .catch(() => undefined);

    this.notifyJobsChanged();
    void this.executeJob(job, partner, directive);
    return job;
  }

  /**
   * The collaboration dispatch (architecture §4): preflight outside any transaction, one atomic
   * registration (queued job + dispatch event + occupancy + waiting), then a fresh post-commit
   * check before the conditional claim — only the caller that moves `queued` to `running` starts
   * the adapter, exactly once. Every collaboration round is a brand-new session: the job carries
   * no `externalSessionId`, so no runtime can resume a previous round.
   */
  async delegateCollaborationTask(input: {
    readonly taskId: string;
    readonly jobId: string;
    readonly partnerId: string;
    readonly parentThreadId: string;
    readonly prompt: string;
    readonly expectedOutput?: string;
    readonly contextRefs?: readonly string[];
    readonly cwd?: string;
    readonly expectedRevision: number;
    readonly actor: CollaborationSubject;
    readonly operationId: string;
    readonly requestDigest: string;
    readonly payload: CollaborationEventPayloadInput;
    readonly sessionDirective?: SessionDirective;
    readonly executionEvidence?: string;
  }): Promise<{ readonly job: PartnerJobRecord; readonly started: boolean }> {
    // Per-partner deletion guard + per-overlapping-directory registration fence only;
    // independent workspaces and partners dispatch concurrently.
    return this.withPartnerStartGuard(input.partnerId, async () => {
      const targetDir = await this.resolveDispatchDirectory(input.partnerId, input.parentThreadId, input.cwd);
      return this.withOverlappingDirectoryRegistration(targetDir, () => this.delegateCollaborationSerialized(input));
    });
  }

  /**
   * For a dispatch whose card is in the REVIEW phase, the host builds the read-only acceptance
   * contract (jinn-verdict-v1) from the card's own delivery and appends it to the prompt — the
   * reviewer never re-types ids, and a stale/manifest-mismatched delivery fails closed here.
   * Returns null for any non-review dispatch.
   */
  private async buildAcceptancePromptSuffix(taskId: string, jobId: string): Promise<string> {
    if (!this.collaborationStore) return "";
    const card = await this.collaborationStore.getCollaboration(taskId);
    if (!card || card.phase !== "review" || card.deliveryEventId === null) return "";
    const deliveryEvent = await this.collaborationStore.getCollaborationEventById(card.deliveryEventId);
    if (!deliveryEvent || deliveryEvent.payload.schemaVersion !== 1 || deliveryEvent.payload.fields === null
      || typeof deliveryEvent.payload.fields !== "object") {
      throw new Error(`任务 ${taskId} 的交付事件无法读取；验收派发未启动。`);
    }
    const fields = deliveryEvent.payload.fields as { items?: unknown; manifestSha256?: unknown; inlineTexts?: unknown };
    const items = Array.isArray(fields.items)
      ? (fields.items as { kind?: string; purpose: string; ref: string; sha256: string; bytes: number; absPath?: string; blobPath?: string }[])
      : [];
    const recorded = typeof fields.manifestSha256 === "string" ? fields.manifestSha256 : "";
    // Recompute every item NOW: files by their REAL re-check path (absPath when present), text
    // items by their spilled blob or inline copy. A delivery that no longer matches its recorded
    // manifest is refused here, not silently verified against drifted bytes.
    const inlineTexts = fields.inlineTexts !== null && typeof fields.inlineTexts === "object" && !Array.isArray(fields.inlineTexts)
      ? (fields.inlineTexts as Record<string, string>)
      : {};
    for (const item of items) {
      if (item.kind === "text") {
        let text: string | null = null;
        if (item.blobPath !== undefined) {
          try {
            text = readFileSync(item.blobPath, "utf8");
          } catch {
            throw new Error(`验收派发前交付复算失败：${item.ref} 的存档文本无法读取。`);
          }
        } else if (typeof inlineTexts[item.ref] === "string") {
          text = inlineTexts[item.ref]!;
        } else {
          throw new Error(`验收派发前交付复算失败：${item.ref} 的内联文本缺失。`);
        }
        const bytes = Buffer.from(text, "utf8");
        const sha256 = createHash("sha256").update(bytes).digest("hex");
        if (sha256 !== item.sha256 || bytes.byteLength !== item.bytes) {
          throw new Error(`验收派发前交付复算失败：${item.ref} 的文本与交付记录不符；请要求执行方重新交付。`);
        }
        continue;
      }
      const recheckPath = item.absPath ?? item.ref;
      const identity = await computeFileIdentity(item.ref, recheckPath);
      if (!identity.ok) throw new Error(`验收派发前交付复算失败：${identity.reason}`);
      if (identity.identity.sha256 !== item.sha256 || identity.identity.bytes !== item.bytes) {
        throw new Error(`验收派发前交付复算失败：${item.ref} 的内容与交付记录不符；请要求执行方重新交付。`);
      }
    }
    const target = {
      version: 1 as const,
      taskId,
      jobId,
      definitionVersion: card.definitionVersion,
      deliveryEventId: card.deliveryEventId,
      manifestSha256: recorded,
      criteria: card.criteria.items.map((item) => ({ id: item.id, text: item.text })),
    };
    const inlineBlock = Object.entries(inlineTexts).length > 0
      ? ["", "## 交付原文（内联）", ...Object.entries(inlineTexts).map(([ref, text]) => `### ${ref}\n${text}`)]
      : [];
    return [
      "",
      ...buildAcceptanceContract(target).split("\n"),
      ...inlineBlock,
    ].join("\n");
  }

  /**
   * For a dispatch whose card is in the EXECUTE phase, deterministically appends the task's
   * structured boundaries, acceptance criteria, and (on rework rounds) the latest rejected/missing
   * verdict items so the executor receives an explicit, self-contained contract without relying on
   * the main Agent re-typing every constraint. Bounded to fit within the 30,000-char prompt ceiling.
   */
  private async buildExecutionContractSuffix(taskId: string, basePromptLength: number): Promise<string> {
    if (!this.collaborationStore) return "";
    const card = await this.collaborationStore.getCollaboration(taskId);
    if (!card || card.phase !== "execute") return "";
    const sections: string[] = [];
    const task = this.collaborationStore.get ? await this.collaborationStore.get(taskId).catch(() => null) : null;
    if (task?.boundaries.trim()) {
      sections.push(`## 任务边界（宿主注入）\n${task.boundaries.trim()}`);
    }
    if (card.criteria.items.length > 0) {
      const criteriaLines = card.criteria.items.map((item, idx) => `${idx + 1}. [${item.id}] ${item.text}`);
      sections.push(`## 验收标准（宿主注入 · definitionVersion=${card.definitionVersion}）\n${criteriaLines.join("\n")}`);
    }
    if (this.collaborationStore.latestVerdictEvent) {
      const latestVerdict = await this.collaborationStore
        .latestVerdictEvent(taskId, card.definitionVersion)
        .catch(() => null);
      if (
        latestVerdict &&
        latestVerdict.payload.schemaVersion === 1 &&
        latestVerdict.payload.fields !== null &&
        typeof latestVerdict.payload.fields === "object" &&
        !Array.isArray(latestVerdict.payload.fields)
      ) {
        const fields = latestVerdict.payload.fields as { readonly status?: unknown; readonly items?: unknown };
        if ((fields.status === "reject" || fields.status === "missing") && Array.isArray(fields.items)) {
          const unresolved = (fields.items as readonly Record<string, unknown>[])
            .filter((item) => item.decision === "reject" || item.decision === "missing")
            .map((item) => {
              const cid = typeof item.criterionId === "string" ? item.criterionId : "?";
              const dec = typeof item.decision === "string" ? item.decision : "reject";
              const reason = typeof item.reason === "string" ? item.reason.trim() : "";
              const refs = Array.isArray(item.evidenceRefs)
                ? (item.evidenceRefs as unknown[]).filter((r): r is string => typeof r === "string" && r.trim().length > 0)
                : [];
              return `- [${cid}] (${dec}) ${reason}${refs.length > 0 ? `（证据：${refs.join(", ")}）` : ""}`;
            });
          if (unresolved.length > 0) {
            sections.push(
              `## 上轮验收退回与待修复项（verdict=${latestVerdict.id}，请逐项修复后再交付）\n${unresolved.join("\n")}`,
            );
          }
        }
      }
    }
    if (sections.length === 0) return "";
    const raw = `\n\n${sections.join("\n\n")}`;
    const remainingBudget = 29_500 - basePromptLength;
    if (remainingBudget <= 200) return "";
    return raw.length <= remainingBudget ? raw : `${raw.slice(0, remainingBudget - 24)}\n…[契约尾部已按长度预算截断]`;
  }

  private async delegateCollaborationSerialized(input: {
    readonly taskId: string;
    readonly jobId: string;
    readonly partnerId: string;
    readonly parentThreadId: string;
    readonly prompt: string;
    readonly expectedOutput?: string;
    readonly contextRefs?: readonly string[];
    readonly cwd?: string;
    readonly expectedRevision: number;
    readonly actor: CollaborationSubject;
    readonly operationId: string;
    readonly requestDigest: string;
    readonly payload: CollaborationEventPayloadInput;
    readonly sessionDirective?: SessionDirective;
    readonly executionEvidence?: string;
  }): Promise<{ readonly job: PartnerJobRecord; readonly started: boolean }> {
    if (!this.collaborationStore) {
      throw new Error("协作派发存储尚未装配；未派发任务。");
    }
    if (this.shuttingDown) {
      throw new Error("应用正在退出；未派发协作任务。");
    }
    // Fast replay path: the same key with the same digest returns the very job of the first
    // attempt without repeating the preflight (which could now refuse a busy directory the first
    // attempt already lawfully occupies). A different digest behind the key is refused here too.
    const replayed = await this.collaborationStore.findCollaborationEventByOperation(input.taskId, input.operationId);
    if (replayed !== null) {
      if (replayed.requestDigest !== input.requestDigest || replayed.partnerJobId === null) {
        throw new Error(`协作操作 ${input.operationId} 之前以不同内容执行过；请换新的操作键，未派发。`);
      }
      const original = await this.repos.getPartnerJob(replayed.partnerJobId);
      if (!original) throw new Error(`协作操作 ${input.operationId} 的原作业记录缺失；请核对后重试。`);
      return { job: original, started: original.status === "running" };
    }
    // The card's own occupancy comes before any directory reasoning: one card, one in-flight
    // delegation, whatever the directories look like.
    const currentCard = await this.collaborationStore.getCollaboration(input.taskId);
    if (currentCard !== null && currentCard.activeJobId !== null) {
      throw new Error(`任务 ${input.taskId} 已有在途委派（${currentCard.activeJobId}）；同一时刻只允许一份在途委派，未派发。`);
    }
    if (!currentCard) throw new Error("协作卡不存在；请重新读取任务，未派发。");
    // Acceptance / execution contract: review-phase dispatches carry the host-injected verdict target;
    // execute-phase dispatches carry boundaries, criteria, and any prior rework feedback.
    const trimmedPrompt = input.prompt.trim();
    const acceptanceSuffix = await this.buildAcceptancePromptSuffix(input.taskId, input.jobId);
    const executionSuffix = acceptanceSuffix ? "" : await this.buildExecutionContractSuffix(input.taskId, trimmedPrompt.length);
    const evidenceSuffix = acceptanceSuffix && input.executionEvidence?.trim()
      ? `\n\n[宿主记录的执行工具实证，仅供只读核验]\n${input.executionEvidence.slice(0, 12000)}`
      : "";
    const finalPrompt = `${trimmedPrompt}${acceptanceSuffix}${executionSuffix}${evidenceSuffix}`.trim();
    // Phase 1 — preflight, strictly outside the registration transaction.
    const preflight = await this.preflightDispatch({
      partnerId: input.partnerId,
      parentThreadId: input.parentThreadId,
      objective: finalPrompt,
      expectedOutput: input.expectedOutput,
      contextRefs: input.contextRefs,
      requestedCwd: input.cwd,
    });
    // Phase 1b — acquire workspace lease BEFORE writing any DB row so a lease conflict (e.g.
    // a reconcile_required lease or active rhythm/trigger lease) fails closed with zero phantom
    // partner_jobs rows and zero leaked task_collaboration.active_job_id occupancy.
    const directive = collaborationDirective(currentCard, preflight.partner, input.sessionDirective);
    let acquiredLease: ResourceLeaseRecord | null = null;
    const releasePreAcquiredLease = async (): Promise<void> => {
      if (!acquiredLease || !this.leaseCoordinator) return;
      const toRelease = acquiredLease;
      acquiredLease = null;
      await this.leaseCoordinator
        .releaseAfterCleanup(
          { leaseToken: toRelease.leaseToken, ownerKind: toRelease.ownerKind, ownerId: toRelease.ownerId },
          true,
        )
        .catch(() => undefined);
    };
    if (this.leaseCoordinator) {
      const mode = directive?.mode === "isolated" || isHostEnforcedReadOnly(preflight.partner)
        ? "shared_read" : "exclusive_write";
      const leaseRes = await this.leaseCoordinator.acquire({
        resourcePath: preflight.normalizedCwd,
        resourceKind: "workspace",
        mode,
        ownerKind: "collaboration_job",
        ownerId: input.jobId,
        parentThreadId: input.parentThreadId,
        policy: "block",
      });
      if (leaseRes.outcome !== "acquired" || !leaseRes.lease) {
        throw new PartnerDispatchBusyError(leaseRes.reason ?? `协作目录 ${preflight.normalizedCwd} 存在冲突租约；未启动执行。`);
      }
      acquiredLease = leaseRes.lease;
    }

    let handedOffToExecute = false;
    try {
      // Phase 2 — one atomic registration; the adapter is never called from inside it.
      const registration = await this.collaborationStore.beginCollaborationDelegation({
        taskId: input.taskId,
        jobId: input.jobId,
        job: {
          parentThreadId: input.parentThreadId,
          partnerId: preflight.partner.id,
          runtime: preflight.partner.runtime,
          prompt: finalPrompt,
          cwd: preflight.normalizedCwd,
          expectedOutput: preflight.expectedOutput,
          contextRefs: [...preflight.contextRefs],
          dispatchManifestJson: preflight.dispatchManifestJson,
        },
        expectedRevision: input.expectedRevision,
        actor: input.actor,
        operationId: input.operationId,
        requestDigest: input.requestDigest,
        payload: {
          schemaVersion: 1,
          fields: {
            ...(input.payload.fields !== null && typeof input.payload.fields === "object" && !Array.isArray(input.payload.fields)
              ? input.payload.fields as Record<string, unknown>
              : {}),
            sourceFingerprint: partnerFingerprint(preflight.partner),
            ...(preflight.dispatchManifestJson !== null ? { dispatchManifest: JSON.parse(preflight.dispatchManifestJson) as unknown } : {}),
          },
        },
      });
      // A transaction-level replay returns the very job the first attempt created: never re-claim
      // it under this call's (possibly different) job id, and never start it twice.
      if (registration.outcome === "duplicate") {
        await releasePreAcquiredLease();
        return { job: registration.job, started: registration.job.status === "running" };
      }
      // Phase 3 — the world may have moved while the transaction ran: check shutdown and the
      // card's current occupancy before claiming.
      if (this.shuttingDown) {
        await releasePreAcquiredLease();
        return { job: registration.job, started: false };
      }
      const card = await this.collaborationStore.getCollaboration(input.taskId);
      if (!card || card.activeJobId !== registration.job.id) {
        await releasePreAcquiredLease();
        return { job: registration.job, started: false };
      }
      const claimed = await this.repos.claimQueuedPartnerJob(registration.job.id);
      if (!claimed) {
        await releasePreAcquiredLease();
        return { job: registration.job, started: false };
      }
      if (acquiredLease) {
        this.jobLeases.set(registration.job.id, acquiredLease);
        handedOffToExecute = true;
      }
      await this.repos
        .appendPartnerJobEvent?.(registration.job.id, "created", `协作任务已建立，等待派发到 ${preflight.partner.runtime} 运行时。`, {
          taskId: input.taskId,
          partnerId: preflight.partner.id,
          runtime: preflight.partner.runtime,
          resourceCount: preflight.contextRefs.length,
        })
        .catch(() => undefined);
      this.notifyJobsChanged();
      const startedJob = (await this.repos.getPartnerJob(registration.job.id)) ?? registration.job;
      void this.executeJob(startedJob, preflight.partner, directive);
      return { job: startedJob, started: true };
    } catch (error) {
      if (!handedOffToExecute) await releasePreAcquiredLease();
      throw error;
    }
  }

  private async executeJob(job: PartnerJobRecord, partner: PartnerConfig, directive?: SessionDirective): Promise<void> {
    let cancelledByUser = false;
    let settledByShutdown = false;
    let leaseLost = false;
    let leaseCleanupSucceeded = true;
    let activeCancelFn: (() => void) | null = null;
    const jobAbort = new AbortController();
    let resolveDone!: () => void;
    const done = new Promise<void>((r) => {
      resolveDone = r;
    });

    // Register cancel handle IMMEDIATELY before any async git/session setup so early cancelJob never races.
    this.runningJobs.set(job.id, {
      partnerId: partner.id,
      runtime: partner.runtime,
      resourcePoolId: partner.resourcePoolId?.trim() || null,
      readOnlyWorkspace: partner.readOnlyWorkspace === true,
      externalSessionId: job.externalSessionId ?? null,
      cancel: () => {
        cancelledByUser = true;
        jobAbort.abort();
        activeCancelFn?.();
      },
      markSettledByShutdown: () => {
        settledByShutdown = true;
      },
      cleanupConfirmed: () => leaseCleanupSucceeded && !settledByShutdown,
      done,
    });
    this.progressBuffer.start(job.id, partner.id, partner.runtime);
    let stopHeartbeat: (() => void) | null = null;
    let leaseSettled = false;
    const releaseLeaseOnce = async (): Promise<void> => {
      if (leaseSettled || settledByShutdown) return;
      leaseSettled = true;
      stopHeartbeat?.();
      stopHeartbeat = null;
      const lease = this.jobLeases.get(job.id);
      if (lease && this.leaseCoordinator) {
        const releaseState = await this.leaseCoordinator
          .releaseAfterCleanup(
            { leaseToken: lease.leaseToken, ownerKind: lease.ownerKind, ownerId: lease.ownerId },
            leaseCleanupSucceeded,
          )
          .catch(() => "reconcile_required" as const);
        if (releaseState === "released") this.jobLeases.delete(job.id);
      }
    };

    try {
      const activeLease = this.jobLeases.get(job.id);
      stopHeartbeat = activeLease && this.leaseCoordinator
        ? this.leaseCoordinator.startHeartbeat(
            { leaseToken: activeLease.leaseToken, ownerKind: activeLease.ownerKind, ownerId: activeLease.ownerId },
            {
              intervalMs: 30_000,
              ttlMs: 5 * 60_000,
              onFailure: (err) => {
                console.warn(
                  `[Jinn] Lease heartbeat failed for partner job ${job.id}: ${err instanceof Error ? err.message : String(err)}`,
                );
                this.incidentSink?.({
                  kind: "state_anomaly",
                  severity: "warn",
                  source: "partnerManager.leaseHeartbeat",
                  summary: `伙伴任务 ${job.id} 的工作目录租约续期失败。`,
                  dedupeKey: `lease_hb_fail:${job.id}`,
                  threadId: job.parentThreadId,
                  jobId: job.id,
                  partnerId: partner.id,
                  error: err,
                });
              },
              onLost: () => {
                leaseLost = true;
                leaseCleanupSucceeded = false;
                console.warn(`[Jinn] Lease ownership lost for partner job ${job.id}; aborting run to prevent split-brain writes.`);
                this.incidentSink?.({
                  kind: "state_anomaly",
                  severity: "error",
                  source: "partnerManager.leaseHeartbeat",
                  summary: `伙伴任务 ${job.id} 丢失工作目录租约（已转入待核对），已中止执行以防并发写冲突。`,
                  dedupeKey: `lease_lost:${job.id}`,
                  threadId: job.parentThreadId,
                  jobId: job.id,
                  partnerId: partner.id,
                });
                jobAbort.abort();
                activeCancelFn?.();
              },
            },
          )
        : null;
      const beforeSnapshot = await takePartnerWorkspaceSnapshot(job.cwd);
      const persona = this.configStore.readPartnerPrompt(partner).trim();
      if (cancelledByUser) {
        if (!settledByShutdown) {
          const finished = await this.repos.finishPartnerJob(
            job.id,
            "cancelled",
            this.shuttingDown ? "应用关闭，任务已优雅中止。" : "已由用户手动取消。",
            [],
            null,
          );
          this.progressBuffer.finish(job.id, "cancelled", this.shuttingDown ? "应用关闭，已中止" : "已取消");
          await releaseLeaseOnce();
          this.runningJobs.delete(job.id);
          this.notifyFinished(finished);
        }
        return;
      }

      const adapter = this.resolveAdapter(partner);
      if (!adapter) {
        throw new Error(`未注册的伙伴驱动：${partner.runtime}`);
      }

    // The lease coordinator's committed transactions pin the embedded driver's single connection
    // for a few milliseconds after they close; these launch-time reads retry through that window
    // instead of surfacing a false dispatch failure (same discipline as withSqliteWriteRetry writes).
      const parentThread = await withSqliteWriteRetry(() => this.repos.getThread(job.parentThreadId));
      if (!parentThread) throw new Error("委派所属对话已不存在，伙伴任务未启动。");
      const execution = await withSqliteWriteRetry(() =>
        resolveThreadExecution(
          this.paths,
          this.repos,
          parentThread,
          effectivePermissionPolicy(permissionPolicyFilePath(this.paths.homeDir), parentThread.id),
        ),
      );
      if (!isPathInsideWorkspaces(job.cwd, execution.workspaces)) {
        throw new Error(
          "伙伴任务启动时工作区授权已变化；为避免越权访问，本次任务未启动（若使用隔离目录，须与在途任务目录互不包含）。",
        );
      }
      const dispatchContext = this.dispatchService
        ? await this.dispatchService.materialize(job, execution.workspaces)
        : { promptSuffix: job.expectedOutput?.trim() ? `## Expected output\n${job.expectedOutput.trim()}` : "", cleanup: () => undefined };
      let outcome;
      let dispatchCleanupFailed = false;
      const poolId = partner.resourcePoolId?.trim() || null;
      let poolPermit: import("../domain/admissionGates").GatePermit | null = null;
      try {
        poolPermit = poolId && this.poolAdmissionGate
          ? await this.poolAdmissionGate.acquire(poolId, { signal: jobAbort.signal })
          : null;
        const runJob = dispatchContext.promptSuffix
          ? { ...job, prompt: `${job.prompt}\n\n${dispatchContext.promptSuffix}` }
          : job;
        outcome = await adapter.run(
          runJob,
          partner,
          persona,
          this.runtimeContext(),
          (cancelFn) => {
            activeCancelFn = cancelFn;
            if (cancelledByUser || leaseLost) cancelFn();
          },
          () => cancelledByUser || leaseLost,
          (update) => this.progressBuffer.apply(job.id, update),
          directive,
        );
      } finally {
        poolPermit?.release();
        try {
          dispatchContext.cleanup();
        } catch {
          dispatchCleanupFailed = true;
        }
      }

      if (dispatchCleanupFailed || leaseLost || outcome.cleanupConfirmed === false) {
        leaseCleanupSucceeded = false;
      }

      if (settledByShutdown) return;

      const snapshotDiff = await diffPartnerWorkspaceSnapshot(beforeSnapshot, job.cwd);
      const artifacts = [...snapshotDiff.paths];
      const terminalSummary = cancelledByUser && this.shuttingDown ? "应用关闭，任务已优雅中止。" : outcome.summary;
      const summary = snapshotDiff.note ? `${terminalSummary}\n\n${snapshotDiff.note}` : terminalSummary;

      const finalStatus: PartnerTerminalStatus = leaseLost
        ? "failed"
        : cancelledByUser
          ? "cancelled"
          : outcome.status;
      const finalSummary = leaseLost
        ? `工作目录租约丢失，任务已中止以防并发冲突。${summary ? `\n${summary}` : ""}`
        : summary;

      // Persist one bounded host-observed summary for later review and crash recovery.
      if (directive && directive.mode !== "isolated") {
        const steps = (this.progressBuffer.get(job.id)?.steps ?? [])
          .filter(step => isWorkflowReadOnlyEvidenceTool(step.title, step.kind));
        if (steps.length) {
          const failures = steps.filter(step => step.status === "failed").length;
          const summary = redactLikelySecrets([
            `记录工具步骤 ${steps.length} 次，失败 ${failures} 次。`,
            ...steps.map(step => `${step.title} ${step.detail ?? ""} [${step.status}]`),
          ].join("\n")).slice(0, 12000);
          await this.repos.appendPartnerJobEvent(job.id, "tool_evidence", "工作流执行工具实证摘要。", { summary })
            .catch(error => console.error("[Jinn] Could not store workflow tool evidence", job.id, error));
        }
      }

      // Archive the full final answer BEFORE marking the job terminal in SQLite so a crash or
      // concurrent reader never observes a `completed` row missing its `output_stored` archive.
      await this.archiveFullAnswer(job, outcome.fullText, outcome.outputComplete);
      const { transitioned, job: finished } = await this.finishJobAtomic(
        job.id,
        finalStatus,
        finalSummary,
        artifacts,
        outcome.externalSessionId,
        outcome.tokenUsage ?? null,
      );
      this.progressBuffer.finish(
        job.id,
        finalStatus,
        finalStatus === "completed" ? "执行已完成" : finalStatus === "cancelled" ? "已取消" : finalStatus === "needs_user" ? "等待用户确认" : "执行失败",
      );
      await releaseLeaseOnce();
      this.runningJobs.delete(job.id);
      if (transitioned) this.notifyFinished(finished);
    } catch (error) {
      if (cancelledByUser || leaseLost || settledByShutdown) leaseCleanupSucceeded = false;
      if (settledByShutdown) return;
      const status: PartnerTerminalStatus = cancelledByUser ? "cancelled" : "failed";
      const rawMessage = error instanceof Error ? error.message : String(error);
      const message =
        cancelledByUser && this.shuttingDown
          ? "应用关闭，任务已优雅中止。"
          : await this.redact(rawMessage).catch(() => redactLikelySecrets(rawMessage));
      // The failure reason is persisted as a structured event too: a run that never reached its
      // adapter must not vanish into a summary-less failed row. Always log the redacted message.
      console.error(`[Jinn] Partner job ${job.id} failed before completion: ${message}`);
      const settled = await this.finishJobAtomic(job.id, status, message, [], null)
        .catch((writeError: unknown) => {
          console.error("[Jinn] Could not persist partner job failure", job.id, writeError);
          this.incidentSink?.({
            kind: "silent_or_uncaught_error",
            severity: "error",
            source: "partnerManager.executeJob",
            summary: `伙伴任务 ${job.id} 失败终态写入数据库失败。`,
            dedupeKey: `finish_fail:${job.id}`,
            threadId: job.parentThreadId,
            jobId: job.id,
            partnerId: job.partnerId,
            error: writeError,
            details: { originalFailure: message },
          });
          return null;
        });
      if (settled?.transitioned) {
        await this.repos
          .appendPartnerJobEvent?.(job.id, "failed", message, { partnerId: job.partnerId, runtime: job.runtime })
          .catch((eventErr: unknown) => {
            console.error(`[Jinn] Could not append failed event for ${job.id}:`, eventErr);
          });
      }
      this.progressBuffer.finish(job.id, status, status === "cancelled" ? "已取消" : "执行失败");
      await releaseLeaseOnce();
      this.runningJobs.delete(job.id);
      if (settled?.transitioned) this.notifyFinished(settled.job);
    } finally {
      stopHeartbeat?.();
      await releaseLeaseOnce();
      this.runningJobs.delete(job.id);
      resolveDone();
    }
  }

  private async markCancellationUncertain(jobId: string, reason: string): Promise<void> {
    try {
      const leases = this.leaseCoordinator
        ? (await this.leaseCoordinator.listActiveLeases()).filter(lease => lease.ownerId === jobId &&
          (lease.ownerKind === "collaboration_job" || lease.ownerKind === "partner_job"))
        : [];
      for (const lease of leases) {
        await this.leaseCoordinator?.releaseAfterCleanup(
          { leaseToken: lease.leaseToken, ownerKind: lease.ownerKind, ownerId: lease.ownerId }, false,
        );
      }
      if (!(await this.repos.hasPartnerJobEvent(jobId, "reconciliation_required"))) {
        await this.repos.appendPartnerJobEvent(jobId, "reconciliation_required", reason, { reason: "cancel_unconfirmed" });
      }
    } catch (error) {
      console.error("[Jinn] Could not persist uncertain cancellation", jobId, error);
    }
  }

  async cancelAndWait(jobId: string, options: { readonly timeoutMs?: number } = {}): Promise<
    | { readonly status: "confirmed_exited"; readonly leaseReleased: boolean }
    | { readonly status: "cancel_requested" }
    | { readonly status: "reconcile_required"; readonly reason: string }
    | { readonly status: "not_running" }
  > {
    const handle = this.runningJobs.get(jobId);
    if (!handle) {
      const job = await this.repos.getPartnerJob(jobId);
      const leases = this.leaseCoordinator ? await this.leaseCoordinator.listActiveLeases() : [];
      if (job?.status === "running" || job?.status === "queued" ||
          leases.some(lease => lease.ownerId === jobId) ||
          (job && await this.repos.hasPartnerJobEvent(jobId, "reconciliation_required"))) {
        if (job) await this.markCancellationUncertain(jobId, "作业句柄缺失，需核对退出状态。");
        return { status: "reconcile_required", reason: "作业句柄缺失，无法确认远端退出或租约释放。" };
      }
      return { status: "not_running" };
    }
    const lease = this.jobLeases.get(jobId);
    try {
      handle.cancel();
    } catch (error) {
      await this.markCancellationUncertain(jobId, "取消请求失败，需核对作业状态。");
      return { status: "reconcile_required", reason: String(error) };
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const exited = await Promise.race([
      handle.done.then(() => true),
      new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), Math.max(0, options.timeoutMs ?? 5000)); }),
    ]);
    if (timer) clearTimeout(timer);
    if (!exited || !handle.cleanupConfirmed()) {
      const reason = exited ? "作业清理未确认。" : "等待作业退出超时。";
      await this.markCancellationUncertain(jobId, reason);
      return { status: "reconcile_required", reason };
    }
    const storedLease = lease && this.leaseCoordinator ? await this.leaseCoordinator.getLease(lease.leaseToken) : null;
    const remaining = this.leaseCoordinator
      ? (await this.leaseCoordinator.listActiveLeases()).some(item => item.ownerId === jobId &&
          (item.ownerKind === "collaboration_job" || item.ownerKind === "partner_job"))
      : false;
    const leaseReleased = !remaining && (!lease || storedLease?.state === "released");
    if (!leaseReleased) return { status: "reconcile_required", reason: "作业租约尚未确认释放。" };
    return { status: "confirmed_exited", leaseReleased };
  }

  async cancelJob(jobId: string): Promise<boolean> {
    const handle = this.runningJobs.get(jobId);
    if (handle) {
      handle.cancel();
      return true;
    }
    // Also clean up any stale persisted running/queued record if not in memory
    const existing = await this.repos.getPartnerJob(jobId);
    if (existing && (existing.status === "queued" || existing.status === "running")) {
      const note = existing.externalSessionId
        ? "已请求取消外部伙伴任务（未持有内存句柄，需核对远端最终状态）。"
        : "已由用户手动取消。";
      const finished = await this.repos.finishPartnerJob(
        jobId,
        "cancelled",
        note,
        existing.artifacts,
        existing.externalSessionId,
      );
      if (existing.externalSessionId) {
        // The far side may still be working: the unknown outcome is persisted as a structured
        // event, never left to be parsed out of the summary later (J01).
        await this.repos
          .appendPartnerJobEvent?.(jobId, "reconciliation_required", note, {
            externalSessionId: existing.externalSessionId,
            partnerId: existing.partnerId,
            cwd: existing.cwd,
          })
          .catch(() => undefined);
      }
      this.progressBuffer.finish(jobId, "cancelled", "已由用户手动取消");
      this.notifyFinished(finished);
      return true;
    }
    return false;
  }

  async getJobStatus(jobId: string): Promise<PartnerJobRecord | null> {
    return this.repos.getPartnerJob(jobId);
  }

  async listJobs(parentThreadId?: string): Promise<readonly PartnerJobRecord[]> {
    return this.repos.listPartnerJobs(parentThreadId);
  }

  listJobsPage(query:HostPartnerJobListQuery):Promise<HostPartnerJobPage> {
    return this.repos.listPartnerJobsPage(query);
  }

  /**
   * Resolves with the job as it ended, the moment it ends; at once when it has already. `signal`
   * ends the wait without touching the job. Checked once more after subscribing: a job that ended
   * between the lookup and the subscription would otherwise be waited on for good.
   */
  async waitJob(jobId: string, signal?: AbortSignal): Promise<PartnerJobRecord | null> {
    // `needs_user` is a handoff state that requires the boss's immediate attention — never hold the caller waiting.
    const unsettled = (job: PartnerJobRecord | null): boolean => job !== null && (job.status === "queued" || job.status === "running");
    const current = await this.getJobStatus(jobId);
    if (!unsettled(current)) return current;
    return new Promise((resolve, reject) => {
      const stop = this.onJobFinished((job) => {
        if (job.id !== jobId) return;
        done();
        resolve(job);
      });
      const onAbort = (): void => {
        done();
        reject(new Error("等待伙伴的过程中这一轮被停止了；伙伴的任务没有被取消。"));
      };
      const done = (): void => {
        stop();
        signal?.removeEventListener("abort", onAbort);
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      if(signal?.aborted){onAbort();return;}
      void this.getJobStatus(jobId).then((latest) => {
        if (!unsettled(latest)) {
          done();
          resolve(latest);
        }
      }, (error:unknown) => {done();reject(error);});
    });
  }

  async shutdownGracefully(timeoutMs = 3_000): Promise<void> {
    this.shuttingDown = true;
    this.directChat.stopAll();
    const handles = Array.from(this.runningJobs.entries());
    for (const [, handle] of handles) {
      handle.cancel();
    }
    if (handles.length > 0) {
      await Promise.race([
        Promise.allSettled(handles.map(([, h]) => h.done)),
        new Promise((r) => setTimeout(r, timeoutMs)),
      ]);
    }
    // Only jobs that did not settle within the grace window need a fallback shutdown write;
    // mark them first so a late-waking executeJob cannot write finishPartnerJob a second time.
    for (const [jobId, handle] of Array.from(this.runningJobs.entries())) {
      handle.markSettledByShutdown();
      const timedOutLease = this.jobLeases.get(jobId);
      if (timedOutLease && this.leaseCoordinator) {
        await this.leaseCoordinator
          .markReconcileRequired(
            { leaseToken: timedOutLease.leaseToken, ownerKind: timedOutLease.ownerKind, ownerId: timedOutLease.ownerId },
            "shutdown_timeout",
          )
          .catch(() => undefined);
      }
      const note = "应用关闭，已请求优雅中止（超时未确认远端退出，需核对）。";
      const settled = await this.finishJobAtomic(jobId, "cancelled", note, [], null)
        .catch((writeErr: unknown) => {
          console.error(`[Jinn] Shutdown fallback failed to settle partner job ${jobId}:`, writeErr);
          this.incidentSink?.({
            kind: "silent_or_uncaught_error",
            severity: "error",
            source: "partnerManager.shutdownGracefully",
            summary: `停机兜底未能结算伙伴任务 ${jobId}。`,
            dedupeKey: `shutdown_settle_fail:${jobId}`,
            jobId,
            partnerId: handle.partnerId,
            externalSessionId: handle.externalSessionId,
            error: writeErr,
          });
          return null;
        });
      this.progressBuffer.finish(jobId, "cancelled", "应用关闭（超时未确认退出）");
      if (!settled || !settled.transitioned) continue;
      // The far side's fate is unknown, not cancelled: EVERY job that fell into this timeout
      // fallback gets a structured reconciliation event, whatever its session shape (J01) — a
      // fresh-session collaboration job with no external session id must not be silently lost.
      // The CURRENT external session id is read from the row — the adapter may have linked it.
      const current = settled.job;
      const externalSessionId = current.externalSessionId ?? handle.externalSessionId;
      this.incidentSink?.({
        kind: "orphan_partner_job",
        severity: "warn",
        source: "partnerManager.shutdownGracefully",
        summary: `应用停机时伙伴任务 ${jobId} 超时未确认远端退出，已记入待对账。`,
        dedupeKey: `shutdown_timeout:${jobId}`,
        threadId: current.parentThreadId,
        jobId,
        partnerId: handle.partnerId,
        externalSessionId: externalSessionId ?? null,
        details: { cwd: current.cwd ?? null, reason: "shutdown_timeout" },
      });
      await this.repos
        .appendPartnerJobEvent?.(jobId, "reconciliation_required", note, {
          externalSessionId: externalSessionId ?? null,
          partnerId: handle.partnerId,
          cwd: current.cwd ?? null,
          reason: "shutdown_timeout",
        })
        .catch((eventErr: unknown) => {
          console.error(`[Jinn] Shutdown fallback failed to record reconciliation_required for ${jobId}:`, eventErr);
        });
    }
    this.runningJobs.clear();
    this.progressBuffer.dispose();
  }

  dispose(): void {
    this.shuttingDown = true;
    this.directChat.stopAll();
    for (const handle of this.runningJobs.values()) {
      handle.cancel();
    }
    this.runningJobs.clear();
    this.progressBuffer.dispose();
  }
}
