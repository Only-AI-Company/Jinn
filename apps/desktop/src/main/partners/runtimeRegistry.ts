import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveThreadExecution } from "../pi/threadPaths";
import { effectivePermissionPolicy, hasFullLocalExecution, permissionPolicyFilePath } from "../safety/permissionPolicy";
import { isPathInsideWorkspaces } from "../safety/pathPolicy";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type {
  ModelSelection,
  PartnerConfig,
  PartnerJobRecord,
  PartnerRuntimeKind,
  PartnerTerminalStatus,
} from "@shared/domain";
import type { ChatImageAttachment } from "@shared/chatResource";
import type { PartnerJobProgressUpdate } from "@shared/partnerProgress";
import type { HostPartnerConnectionState, HostPartnerRuntimeConnectionStatus, HostPartnerRuntimeInfo, HostPartnerRuntimeSetupField } from "@shared/hostBridge";
import { hostOwnBridge } from "../pi/hostOwnBridge";
import { resolveThinkingLevelForTier, tierPolicyOf } from "../providers/modelPolicy";
import { encodePromptEnvelope } from "../pi/envelope";
import { runPromptTurn } from "../pi/promptTurn";
import { SESSION_ROTATION_SOFT_LIMIT_BYTES } from "../pi/sessionRotation";
import { retireSession } from "../pi/sessionRetire";
import type { SessionFactory } from "../pi/sessionFactory";
import type { TurnTrustRegistry } from "../pi/turnTrust";
import type { ApprovalService } from "../safety/approvalService";
import type { ConfigStore } from "../storage/configStore";
import type { JinnPaths } from "../storage/paths";
import type { JinnRepositories } from "../storage/repositories";
import {
  findAcpPresetByCommand,
  findCliPresetByCommand,
  findCliPresetById,
  type CliRuntimePreset,
} from "@shared/runtimePresets";
import { runAcpPrompt, probeAcpAgent, type AcpAgentProbe } from "./acpClient";
import { AcpProbeCacheStore, acpProbeCacheFileOf } from "./acpProbeCache";
import { roomCliAnswer, extractCliOutcome, findExecutable, killProcessGroupAndWait, runCliProcess } from "./partnerCliRunner";
import { acpRunEnd, parkedNote, workerRunEnd } from "./workerRunEnd";
import { redactTokenShapes } from "../storage/redaction";
import type { IncidentSink } from "../lifecycle/incidentBundle";
import type { SessionDirective } from "../workflow/types";

export interface PartnerRuntimeContext {
  readonly paths: JinnPaths;
  readonly configStore: ConfigStore;
  readonly repos: JinnRepositories;
  /** Builds the Pi sessions a `pi-session` partner runs in. */
  readonly sessionFactory: SessionFactory;
  readonly approvalService?: ApprovalService;
  /** Records that a worker session's run is nobody's own, so its approvals are parked, never waited on. */
  readonly turnTrust?: TurnTrustRegistry;
  /** The app's version, as it tells an agent who is asking. */
  readonly appVersion: string;
  /** Masks stored secrets and key shapes in what a worker reports back; absent where no vault backs the host. */
  readonly redact?: (text: string) => Promise<string>;
  /** Optional runtime tripwire sink for stalled or anomalous external partner executions. */
  readonly onIncident?: IncidentSink;
  readonly acpStartGate?: import("../domain/admissionGates").AcpStartGate;
  readonly sessionOpQueue?: import("../domain/sessionOpQueue").SessionOpQueue;
}

/** Directly configured file grants are inherited by work, not inferred from a job's cwd.
 * Legacy context mode preserves explicitly scoped historic delegation. Recheck at launch. */
async function jobWriteRoots(job: PartnerJobRecord, ctx: PartnerRuntimeContext): Promise<{
  readonly roots: readonly string[];
  readonly fullLocalExecution: boolean;
}> {
  const parent = await ctx.repos.getThread(job.parentThreadId);
  if (!parent) throw new Error("委派所属对话不存在；未启动执行。");
  const policy = effectivePermissionPolicy(permissionPolicyFilePath(ctx.paths.homeDir), parent.id);
  const execution = await resolveThreadExecution(ctx.paths, ctx.repos, parent, policy);
  if (!isPathInsideWorkspaces(job.cwd, execution.workspaces)) throw new Error("委派目录已不在当前文件授权范围内；未启动执行。");
  // A delegated job has its own declared task directory, regardless of the owner grant.
  // Keep that scope until jobs can express multiple roots and lock them consistently.
  return { roots: [job.cwd], fullLocalExecution: hasFullLocalExecution(policy) };
}

/** A worker run is cut off after this, whatever it is doing: a worker that never returns must not hold its job for good. */
export const WORKER_RUN_TIMEOUT_MS = 45 * 60_000;
/** Bounded wait ceiling for an operation queued behind an active turn on the same externalSessionId. */
export const SESSION_OP_QUEUE_WAIT_TIMEOUT_MS = 5 * 60_000;

async function redactedSummary(ctx: PartnerRuntimeContext, summary: string): Promise<string> {
  return ctx.redact ? ctx.redact(summary) : redactTokenShapes(summary);
}

/** Token use of a run, as the model reported it. */
export interface PartnerTokenUsage {
  readonly input: number;
  readonly output: number;
}

export interface PartnerRuntimeRunResult {
  readonly status: PartnerTerminalStatus;
  readonly summary: string;
  readonly externalSessionId: string | null;
  /** Present when the runtime could measure it. */
  readonly tokenUsage?: PartnerTokenUsage;
  /** The FULL final answer text, when the runtime holds it complete in memory (J03). */
  readonly fullText?: string;
  /** False when the answer cannot be proven whole (truncated window, cut-off run); the
   * acceptance parser treats an incomplete answer as pending-verification, never a pass. */
  readonly outputComplete?: boolean;
  /** False when the runtime could not confirm its child process group exited cleanly. */
  readonly cleanupConfirmed?: boolean;
}

export interface PartnerDirectChatInput {
  readonly room?: { readonly freshPrompt: string; readonly started?: () => void; readonly cleanup: (confirmed: boolean) => void };
  readonly partner: PartnerConfig;
  readonly persona: string;
  readonly prompt: string;
  readonly cwd: string;
  readonly authorizedRoots: readonly string[];
  /** Explicit conversation grant; omitted callers stay Seatbelt sandboxed. */
  readonly localExecution?: "sandboxed" | "full";
  readonly externalSessionId: string | null;
  /** Optional per-conversation overrides (take precedence over partner defaults before agent defaults). */
  readonly modelOverride?: ModelSelection | null;
  readonly modeOverride?: string | null;
  readonly images?: readonly ChatImageAttachment[];
  readonly onDelta?: (delta: string) => void;
  readonly registerCancel: (cancelFn: () => void) => void;
  readonly isCancelled: () => boolean;
}

export interface PartnerDirectChatOutcome {
  readonly receipt?: {
    readonly continuation: import("./acpClient").AcpContinuation;
    readonly stopReason: string;
    readonly outputComplete: boolean;
    readonly cleanupConfirmed: boolean | null;
    readonly canResume: boolean;
  };
  readonly text: string;
  /** Images the external agent returned with its answer (ACP message image blocks); absent when it returned none. */
  readonly images?: readonly ChatImageAttachment[];
  readonly externalSessionId: string | null;
  readonly resumeSupported: boolean;
  /** Non-empty when the runtime fell back from or ignored a requested model/mode. */
  readonly fallbackNotes?: readonly string[];
}

export interface PartnerRuntimeAdapter {
  readonly id: PartnerRuntimeKind;
  readonly name: string;
  readonly description: string;
  /** Provider-neutral operations declared by a Pi Runtime Extension, when applicable. */
  readonly capabilities?: HostPartnerRuntimeInfo["capabilities"];
  readonly supportsCustomCommand?: boolean;
  readonly setupFields?: readonly HostPartnerRuntimeSetupField[];
  getConnectionStatus?(): Promise<HostPartnerRuntimeConnectionStatus>;
  setupConnection?(values: Readonly<Record<string, string>>): Promise<HostPartnerRuntimeConnectionStatus>;
  probeGlobal(ctx: PartnerRuntimeContext): Promise<{ readonly available: boolean; readonly detail: string }>;
  checkPartnerHealth(
    partner: PartnerConfig,
    ctx: PartnerRuntimeContext,
  ): Promise<{ readonly ok: boolean; readonly detail: string; readonly connectionState?: HostPartnerConnectionState }>;
  run(
    job: PartnerJobRecord,
    partner: PartnerConfig,
    persona: string,
    ctx: PartnerRuntimeContext,
    registerCancel: (cancelFn: () => void) => void,
    isCancelled: () => boolean,
    onProgress?: (update: PartnerJobProgressUpdate) => void,
    /** S1: 会话绑定参数（fresh / resume / isolated）；缺省按 fresh。 */
    directive?: SessionDirective,
  ): Promise<PartnerRuntimeRunResult>;
  /**
   * Executes one direct-chat turn with this partner without routing through the boss agent.
   * Present on external runtimes (ACP, CLI, Runtime Extensions); `pi-session` partners chat
   * natively through `PiSessionHost`.
   */
  chatTurn?(input: PartnerDirectChatInput, ctx: PartnerRuntimeContext): Promise<PartnerDirectChatOutcome>;
  /**
   * What the agent itself offers on a fresh session — its model list above all — read from the
   * protocol, not guessed. Present only where the runtime can actually ask the agent.
   */
  probeSessionConfig?(partner: PartnerConfig, ctx: PartnerRuntimeContext, force: boolean): Promise<AcpAgentProbe>;
}


/** 10MB 软轮转线：超过它的 worker 会话不再续写，转入全新文件（复用 sessionRotation 的同一口径）。 */
const PI_SESSION_RESUME_SOFT_LIMIT_BYTES = SESSION_ROTATION_SOFT_LIMIT_BYTES;

/** 校验一个 pi: 会话引用指向的 JSONL 是否可续写（存在、每行都是合法 JSON、未超轮转线）。 */
function piSessionFileResumable(filePath: string): { readonly ok: boolean; readonly reason: string } {
  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch {
    return { ok: false, reason: "会话文件不存在或不可读" };
  }
  const stat = statSync(filePath, { throwIfNoEntry: false });
  if (stat && stat.size > PI_SESSION_RESUME_SOFT_LIMIT_BYTES) {
    return { ok: false, reason: `会话文件超过 ${Math.round(PI_SESSION_RESUME_SOFT_LIMIT_BYTES / (1024 * 1024))}MB 轮转线，转入全新会话文件` };
  }
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      JSON.parse(trimmed);
    } catch {
      return { ok: false, reason: "会话文件损坏（存在无法解析的行）" };
    }
  }
  return { ok: true, reason: "" };
}

/**
 * S1：pi-session 作业的会话绑定（spec §3.3 / §3.4）。fresh 生成唯一 `wf-<jobId>-<rand>.jsonl`
 * 并把 `pi:<文件名>` 写入 external_session_id；resume 打开引用指向的同一文件；引用损坏/缺失/
 * 超限自动切新文件并记事件、改发全量 fallback；isolated 用独立临时文件并走盲审隔离。
 */
function resolvePiSessionBinding(
  job: PartnerJobRecord,
  sessionsDir: string,
  directive?: SessionDirective,
): { readonly sessionFile: string; readonly sessionRef: string; readonly isolated: boolean; readonly fallbackPrompt: string | null; readonly fallbackReason: string | null } {
  const newFileRef = (stem: string): { readonly file: string; readonly ref: string } => {
    const rand = randomUUID().replace(/-/gu, "").slice(0, 8);
    const name = `${stem}-${rand}.jsonl`;
    return { file: join(sessionsDir, name), ref: `pi:${name}` };
  };
  const isolated = directive?.mode === "isolated";
  const stem = isolated ? `blind-${job.id}` : `wf-${job.id}`;

  if (directive?.mode === "resume") {
    const ref = directive.sessionRef.trim();
    const file = ref.startsWith("pi:") ? join(sessionsDir, ref.slice(3)) : null;
    const verdict = file ? piSessionFileResumable(file) : { ok: false, reason: "会话引用不是 pi: 文件标识" };
    if (file && verdict.ok) {
      return { sessionFile: file, sessionRef: ref, isolated, fallbackPrompt: null, fallbackReason: null };
    }
    const fresh = newFileRef(stem);
    return {
      sessionFile: fresh.file,
      sessionRef: fresh.ref,
      isolated,
      fallbackPrompt: directive.freshFallbackPrompt,
      fallbackReason: verdict.reason,
    };
  }

  const fresh = newFileRef(stem);
  return { sessionFile: fresh.file, sessionRef: fresh.ref, isolated, fallbackPrompt: null, fallbackReason: null };
}

/** The pi-session worker run: session binding (S1) + one bounded prompt turn + worker ending. */
async function runPiSessionJob(
  job: PartnerJobRecord,
  partner: PartnerConfig,
  ctx: PartnerRuntimeContext,
  registerCancel: (cancelFn: () => void) => void,
  isCancelled: () => boolean,
  onProgress?: (update: PartnerJobProgressUpdate) => void,
  directive?: SessionDirective,
): Promise<PartnerRuntimeRunResult> {
  const selection = selectWorkerModel(partner, ctx);
  if (!selection) throw new Error("未为该伙伴或全局设置选择模型，任务没有开始。");
  const runtime =
    typeof ctx.sessionFactory.ensureModelRuntime === "function"
      ? await ctx.sessionFactory.ensureModelRuntime()
      : undefined;
  const resolvedModel = runtime?.getModel(selection.provider, selection.modelId);
  const thinkingLevel = resolvedModel ? resolveThinkingLevelForTier(resolvedModel, "reasoning") : undefined;
  const binding = resolvePiSessionBinding(job, ctx.paths.sessionsDir, directive);
  // 绑定降级（引用损坏/缺失/超限）留痕：读方可核对为什么没有续上前情（best-effort）。
  if (binding.fallbackReason) {
    void ctx.repos.appendPartnerJobEvent?.(job.id, "resumed", `${binding.fallbackReason}；已自动切换到全新会话文件并改发全量任务上下文。`, { reason: "session_binding_fallback" }).catch(() => undefined);
  }
  const session = await ctx.sessionFactory.create({
    role: "worker",
    partnerId: partner.id,
    threadId: job.parentThreadId,
    cwd: job.cwd,
    workspaces: (await jobWriteRoots(job, ctx)).roots,
    model: selection,
    ...(thinkingLevel ? { thinkingLevel } : {}),
    sessionManager: SessionManager.open(binding.sessionFile, ctx.paths.sessionsDir, job.cwd),
    // isolated（独立盲审）走六项硬隔离；普通 fresh/resume 保持伙伴自己的档位。
    ...(binding.isolated ? { isolationMode: "blind_review" as const } : {}),
    allowedTools: partner.allowedTools,
    allowMcp: partner.allowMcp,
    readOnlyWorkspace: partner.readOnlyWorkspace === true,
  });
  // Approvals the worker asks for are recorded under the worker, not under the conversation it serves.
  hostOwnBridge()?.safety.registerSessionPartner(session.sessionId, partner.id);
  // Nobody is watching a worker run: an approval it hits is parked and reported, never waited on.
  ctx.turnTrust?.begin(session.sessionId, "partner_job", "", false);
  registerCancel(() => {
    void hostOwnBridge()?.safety.endRun({ sessionId: session.sessionId }).catch(() => undefined);
    void session.abort().catch(() => undefined);
  });

  // A worker that does not come back is stopped, as a rhythm is; what it wrote so far is its answer.
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    void session.abort().catch(() => undefined);
  }, WORKER_RUN_TIMEOUT_MS);
  timeout.unref();
  const unsubProgress = onProgress
    ? session.subscribe((event) => {
        if (event.type === "tool_execution_start") {
          onProgress({
            kind: "step",
            id: event.toolCallId,
            title: event.toolName,
            toolKind: null,
            status: "in_progress",
            detail: summarizeWorkerToolArgs(event.args),
          });
        } else if (event.type === "tool_execution_end") {
          onProgress({
            kind: "step",
            id: event.toolCallId,
            title: event.toolName,
            toolKind: null,
            status: event.isError ? "failed" : "completed",
          });
        } else if (
          event.type === "message_update" &&
          event.assistantMessageEvent.type === "text_delta" &&
          event.assistantMessageEvent.delta
        ) {
          onProgress({ kind: "output", text: event.assistantMessageEvent.delta });
        }
      })
    : null;
  try {
    const modelId = `${selection.provider}/${selection.modelId}`;
    // resume 降级（引用损坏/缺失/超限）：改发全量上下文，绝不对坏文件续写增量片段。
    const promptText = binding.fallbackPrompt ?? job.prompt;
    // The task is the boss model's own words, so it goes in an envelope: written by a model, it is not
    // the person's message, and one that opens with `/` must not run as a command of the worker's.
    const outcome = await runPromptTurn(
      session,
      { text: encodePromptEnvelope({ source: "partner_job", text: promptText }) },
      {
        // A call that ends badly after the job was cancelled or ran out of time was cut by that stop.
        stopAsked: () => timedOut || isCancelled(),
        telemetry: {
          threadId: job.parentThreadId,
          partnerId: partner.id,
          triggerSource: "partner_job",
          modelId,
          startContextTokens: 0,
          record: (record) => ctx.repos.recordRunTelemetry(record),
        },
      },
    );
    const lastText = session.getLastAssistantText() ?? "";
    const end = workerRunEnd(outcome, lastText, timedOut, isCancelled());
    const { status } = end;
    // What was written up to a cut-off is kept, and is not called the report of work that is done.
    const written = formatWorkerOutputExcerpt(lastText);
    // A handed-back step is said apart from the worker's own words, which may read as all done —
    // on every ending, since a step stays parked whatever else ended the run.
    const summary = timedOut
      ? `任务超过 ${Math.round(WORKER_RUN_TIMEOUT_MS / 60_000)} 分钟仍未结束，已自动中止；它做到哪一步需要核对。${written ? `\n已完成部分：${written}` : ""}`
      : status === "cancelled"
        ? written || "任务已取消。"
        : outcome.status === "failed"
          ? `模型服务调用失败：${outcome.error ?? "未知原因"}`
          : outcome.status === "truncated"
            ? `模型输出被截断，任务可能没有做完；它写到这里的：${written || "（没有留下文字）"}`
            : written || "(completed without text reply)";
    return {
      status,
      summary: await redactedSummary(ctx, `${summary}${parkedNote(end)}`),
      // S1：pi-session 的可续接引用是会话文件的相对标识（pi:<文件名>），不是 Pi 内部 UUID。
      externalSessionId: binding.sessionRef,
      tokenUsage: { input: outcome.counters.totalInputTokens, output: outcome.counters.totalOutputTokens },
      fullText: lastText,
      outputComplete: !timedOut && outcome.status === "completed",
    };
  } finally {
    unsubProgress?.();
    clearTimeout(timeout);
    await retireSession(session);
  }
}

export const piSessionAdapter: PartnerRuntimeAdapter = {
  id: "pi-session",
  name: "内置 Pi 引擎",
  description: "在独立隔离会话中运行，复用 Jinn 模型服务与技能，命令在系统沙箱里执行。",
  async probeGlobal(ctx) {
    const selection = selectDefaultWorkerModel(ctx);
    if (!selection) {
      return { available: false, detail: "尚未配置全局默认模型" };
    }
    return { available: true, detail: `默认模型 ${selection.provider}/${selection.modelId}` };
  },
  async checkPartnerHealth(partner, ctx) {
    const selection = selectWorkerModel(partner, ctx);
    if (!selection) {
      return { ok: false, detail: "尚未为该伙伴或全局设置选择模型", connectionState: "not_configured" };
    }
    const runtime = await ctx.sessionFactory.ensureModelRuntime();
    const model = runtime.getModel(selection.provider, selection.modelId);
    if (!model) {
      return { ok: false, detail: `配置模型不可用：${selection.provider}/${selection.modelId}`, connectionState: "unavailable" };
    }
    if (!runtime.hasConfiguredAuth(selection.provider)) {
      return { ok: false, detail: `尚未配置 ${selection.provider} 密钥`, connectionState: "needs_login" };
    }
    return { ok: true, detail: `已就绪：${selection.provider}/${selection.modelId}`, connectionState: "connected" };
  },
  /**
   * One prompt on a session of the worker's own: its persona, its working directory inside the
   * parent's authorized ones, the sandboxed shell, and the tools a worker is allowed. The session is
   * written to `sessions/job-<id>.jsonl`, so a later round can continue it.
   */
  async run(job, partner, _persona, ctx, registerCancel, isCancelled, onProgress, directive) {
    // resume 经 SessionOpQueue 串行：同一会话文件一次只有一个作业在写（S1）。
    if (directive?.mode === "resume") {
      const queueKey = directive.sessionRef.trim();
      if (ctx.sessionOpQueue) {
        if (ctx.sessionOpQueue.isBusy(queueKey)) {
          onProgress?.({ kind: "activity", label: `等待同会话前序操作完成（排队第 ${ctx.sessionOpQueue.pendingCount(queueKey) + 1} 位）` });
        }
        return ctx.sessionOpQueue.enqueue(
          queueKey,
          () => runPiSessionJob(job, partner, ctx, registerCancel, isCancelled, onProgress, directive),
          { timeoutMs: SESSION_OP_QUEUE_WAIT_TIMEOUT_MS },
        );
      }
    }
    return runPiSessionJob(job, partner, ctx, registerCancel, isCancelled, onProgress, directive);
  },
};

function summarizeWorkerToolArgs(args: unknown): string | null {
  if (!args || typeof args !== "object" || Array.isArray(args)) return null;
  const record = args as Record<string, unknown>;
  for (const key of ["path", "file_path", "command", "query", "url"]) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return null;
}

function selectDefaultWorkerModel(ctx: PartnerRuntimeContext): ModelSelection | null {
  const cfg = ctx.configStore.getConfig();
  return (
    tierPolicyOf(cfg.modelPolicy, "reasoning")?.primary ??
    tierPolicyOf(cfg.modelPolicy, "fast")?.primary ??
    cfg.activeModel
  );
}

export function selectWorkerModel(partner: PartnerConfig, ctx: PartnerRuntimeContext): ModelSelection | null {
  return partner.model ?? selectDefaultWorkerModel(ctx);
}

export function formatWorkerOutputExcerpt(lastText: string, maxChars = 1500, edgeChars = 700): string {
  const trimmed = lastText.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, edgeChars)}\n…[已截断，共 ${trimmed.length} 字，尾段如下]…\n${trimmed.slice(-edgeChars)}`;
}

/** The persistent probe cache's key: one entry per partner and launch configuration, so an edited
 * command or argument list reads as a different (not yet probed) agent. */
export function acpProbeCacheKey(partner: PartnerConfig): string {
  return JSON.stringify([partner.id, partner.acpCommand, partner.acpArgs, partner.acpSignInPaths]);
}

/** The ACP adapter, with its own probed-answer cache: one agent process answers per config, not one per reader.
 * Answers persist in `~/.jinn/partners/acp-probe-cache.json` and never expire — the in-memory map below is a
 * mirror hydrated from it on first use, and only an explicit `force` re-asks the agent. */
function acpRuntimeAdapter(): PartnerRuntimeAdapter {
  const probed = new Map<string, AcpAgentProbe>();
  const inFlight = new Map<string, Promise<AcpAgentProbe>>();
  let probeCache: AcpProbeCacheStore | null = null;
  /** First access hydrates the mirror from the persistent cache; later reads never touch the file. */
  const cacheStore = (ctx: PartnerRuntimeContext): AcpProbeCacheStore => {
    if (!probeCache) {
      probeCache = new AcpProbeCacheStore(acpProbeCacheFileOf(ctx.paths));
      for (const [key, entry] of Object.entries(probeCache.all())) probed.set(key, entry.probe);
    }
    return probeCache;
  };
  /** Persists a successful answer; a write failure must not fail the probe that produced it. */
  const persistProbe = (ctx: PartnerRuntimeContext, key: string, probe: AcpAgentProbe, autoCaptured?: boolean): void => {
    try {
      cacheStore(ctx).write(key, {
        probe,
        probedAt: new Date().toISOString(),
        ...(autoCaptured ? { autoCaptured: true } : {}),
      });
    } catch (error) {
      console.warn(`ACP 探测缓存写入失败（本次探测结果未持久化，内存结果不受影响）：${error instanceof Error ? error.message : String(error)}`);
    }
  };
  return {
    id: "acp",
    name: "通用 ACP 协议代理",
    description: "通过标准 Agent Client Protocol (stdio JSON-RPC) 接入任意兼容 Agent（如 claude-agent-acp、codex-acp、gemini --acp）。",
    supportsCustomCommand: true,
    async probeGlobal() {
      return {
        available: true,
        detail: "支持任意符合 ACP 协议的本地命令（在伙伴配置中填写启动命令与参数）",
      };
    },
    async checkPartnerHealth(partner, ctx) {
      if (!partner.acpCommand?.trim()) {
        return {
          ok: false,
          detail: "[missing_binary] ACP 伙伴未配置启动命令（acpCommand），请在伙伴配置中填写启动命令或改选本机已检测到的 Agent。",
          connectionState: "not_configured",
        };
      }
      const { command: resolvedCmd } = resolveAcpCommandAndSignIns(partner, ctx.paths.homeDir);
      if (!resolvedCmd) {
        return {
          ok: false,
          detail: `[missing_binary] 未在本机找到 ACP 命令：${partner.acpCommand}。请确认已安装该命令或改选本机已检测到的 Agent；原有配置未受影响。`,
          connectionState: "not_configured",
        };
      }
      cacheStore(ctx);
      const cached = probed.get(acpProbeCacheKey(partner));
      if (cached) {
        const agentLabel = cached.agent?.name?.trim();
        return {
          ok: true,
          detail: agentLabel
            ? `ACP 连接已验证（${agentLabel}，缓存中）`
            : "ACP 协议连接与会话初始化成功（缓存中）",
          connectionState: "connected",
        };
      }
      // Lightweight check only: never spawn external ACP processes or open throwaway sessions just
      // to render the partner roster or preflight a run. Deep handshake runs on explicit probe/test.
      return {
        ok: true,
        detail: `ACP 命令已安装（未主动连接，点「检测连接」验证）：${resolvedCmd}`,
        connectionState: "unknown",
      };
    },
    async probeSessionConfig(partner, ctx, force) {
      const { command: resolvedCmd, args, signInPaths } = resolveAcpCommandAndSignIns(partner, ctx.paths.homeDir);
      if (!partner.acpCommand?.trim()) {
        throw new Error("[missing_binary] ACP 伙伴未配置启动命令（acpCommand），无法探测其会话配置。");
      }
      if (!resolvedCmd) {
        throw new Error(
          `[missing_binary] 未在本机找到 ACP 命令：${partner.acpCommand}。请确认已安装该命令或改选本机已检测到的 Agent；原有配置未受影响。`,
        );
      }
      const key = acpProbeCacheKey(partner);
      cacheStore(ctx);
      const cached = probed.get(key);
      // A stored answer never expires; only `force` re-asks the agent, and a failed probe leaves
      // both the mirror and the file untouched.
      if (!force && cached) return cached;
      const pending = inFlight.get(key);
      if (pending) return pending;
      // The probe only handshakes, so it works in a neutral temp directory under a read-only
      // posture: it must never hand an un-probed directory's write scope to an external agent,
      // and the partner's own defaultCwd is gated by the run path's authorization, not here.
      const probeDir = mkdtempSync(join(tmpdir(), "jinn-acp-probe-"));
      const run = (async () => {
        const startPermit = ctx.acpStartGate ? await ctx.acpStartGate.acquire() : null;
        try {
          const probe = await probeAcpAgent({
            command: resolvedCmd,
            args,
            cwd: probeDir,
            ownSignIns: signInPaths,
            readOnlyWorkspace: true,
            clientVersion: ctx.appVersion,
          });
          probed.set(key, probe);
          persistProbe(ctx, key, probe);
          return probe;
        } finally {
          startPermit?.release();
        }
      })()
        .finally(() => {
          inFlight.delete(key);
          rmSync(probeDir, { recursive: true, force: true });
        });
      inFlight.set(key, run);
      return run;
    },
    async run(job, partner, persona, ctx, registerCancel, isCancelled, onProgress, directive) {
      const { command: bin, args, signInPaths } = resolveAcpCommandAndSignIns(partner, ctx.paths.homeDir);
      if (!partner.acpCommand?.trim()) {
        throw new Error("ACP 伙伴未配置启动命令（acpCommand）。");
      }
      if (!bin) {
        throw new Error(`[missing_binary] 未在本机找到 ACP 启动命令：${partner.acpCommand}。请检查 Agent 安装与应用的命令路径。`);
      }
      let permSeq = 0;
      // A request nobody was there to answer is handed back: that step waits for the person, and is
      // counted whatever the agent writes afterwards. Until 2026-12-14 only its last words were read
      // here, and an agent that carried on and wrote "done" came back completed.
      let parkedSteps = 0;
      const cancelAbortController = new AbortController();
      let startPermit: import("../domain/admissionGates").GatePermit | null = null;
      let cleanupConfirmed = true;
      const runCore = async (): Promise<PartnerRuntimeRunResult> => {
        try {
          const execution = await jobWriteRoots(job, ctx);
          if (ctx.acpStartGate) {
            registerCancel(() => {
              cancelAbortController.abort();
            });
            startPermit = await ctx.acpStartGate.acquire({ signal: cancelAbortController.signal });
          }
          const outcome = await runAcpPrompt({
            command: bin,
            args,
            ownSignIns: signInPaths,
            readOnlyWorkspace: partner.readOnlyWorkspace === true,
            clientVersion: ctx.appVersion,
            // A real session's settled configuration feeds the persistent cache: no extra spawn.
            onSessionConfigCaptured: (probe) => persistProbe(ctx, acpProbeCacheKey(partner), probe, true),
            cwd: job.cwd,
            authorizedRoots: execution.roots,
            fullLocalExecution: execution.fullLocalExecution && partner.readOnlyWorkspace !== true,
            prompt: job.prompt,
            persona: persona || null,
            // partner.model now reaches the session: it is matched against the agent's own advertised
            // model options and set with `session/set_config_option`, with the receipt saying so when
            // the agent offers nothing that matches.
            model: partner.model?.provider === "acp" ? partner.model.modelId : null,
            // The agent's own permission posture, per the Owner's ruling: the mode is set openly on
            // the session, not squeezed through per-step approvals.
            mode: partner.acpMode ?? null,
            // S1: 会话绑定只听显式指令——普通委派一律全新会话（按 cwd 隐式续接已废除）；
            // 显式 resume 失败时由 freshFallbackPrompt 提供全量降级上下文。
            resumeSessionId: directive?.mode === "resume" ? directive.sessionRef : null,
            ...(directive?.mode === "resume" ? { freshFallbackPrompt: directive.freshFallbackPrompt } : {}),
            // Persist externalSessionId immediately upon handshake so crashes/kills never lose traceability.
            onSessionId: async (sid) => {
              // Do not send the first prompt until the external session id is durable. If this write
              // fails, runAcpPrompt tears down the ACP process and the job fails closed.
              await ctx.repos.setPartnerJobExternalSession?.(job.id, sid);
            },
            // No default hard wall-clock timeout: long tasks run to completion while silent stalls surface a notice.
            stallThresholdMs: 10 * 60_000,
            onStall: ({ idleMs, sessionId }) => {
              const mins = Math.max(1, Math.round(idleMs / 60_000));
              const note = `ACP 伙伴已静默 ${mins} 分钟无新输出${sessionId ? `（session=${sessionId}）` : ""}，进程仍在运行；可继续等待或手动取消。`;
              onProgress?.({ kind: "output", text: `\n[活性提醒] ${note}\n` });
              console.warn(`[Jinn] Partner job ${job.id} stalled: ${note}`);
              ctx.onIncident?.({
                kind: "state_anomaly",
                severity: "warn",
                source: "acpRuntime.onStall",
                summary: note,
                dedupeKey: `acp_stall:${job.id}`,
                threadId: job.parentThreadId,
                jobId: job.id,
                partnerId: partner.id,
                externalSessionId: sessionId,
                details: { idleMs, cwd: job.cwd, runtime: partner.runtime },
              });
            },
            onProgress,
            onCleanupResult: (res) => {
              if (!res.confirmedExited) cleanupConfirmed = false;
            },
            onSpawn: (child) => {
              startPermit?.release();
              startPermit = null;
              registerCancel(() => {
                cancelAbortController.abort();
                void killProcessGroupAndWait(child, { graceMs: 2_000 });
              });
            },
            onPermissionRequest: async (req) => {
              if (partner.readOnlyWorkspace === true) return { approved: false };
              if (!ctx.approvalService) {
                return { approved: false };
              }
              permSeq += 1;
              const decision = await ctx.approvalService.requestApproval(
                {
                  threadId: job.parentThreadId,
                  partnerId: partner.id,
                  toolName: `acp:${partner.id}:permission`,
                  actionSummary: `[ACP 伙伴 ${partner.name}] ${req.title}`,
                  payloadJson: JSON.stringify(req.rawParams, null, 2),
                  idempotencyKey: `acp-perm:${job.id}:${permSeq}`,
                },
                // An ACP job has no Pi session to read a run source from; the job itself is unattended.
                { unattended: true },
              );
              if (decision.status === "deferred") parkedSteps += 1;
              return {
                approved: decision.status === "approved",
                allowAlways: false,
              };
            },
          });
          const { end, summary } = acpRunEnd({
            stopReason: outcome.stopReason,
            exitCode: outcome.exitCode,
            text: outcome.text,
            stderr: outcome.stderr,
            // The posture the session actually ran in is part of the record: whoever reads the
            // report must be able to tell a permissive mode from the agent's own default.
            hostNotes: [
              outcome.modelNote ?? null,
              outcome.effectiveMode ? `会话模式：${outcome.effectiveMode}。` : null,
            ].filter((note): note is string => note !== null),
          }, isCancelled(), parkedSteps);
          return {
            status: end.status,
            summary: await redactedSummary(ctx, summary),
            externalSessionId: outcome.sessionId,
            fullText: outcome.text,
            outputComplete: end.status === "completed" || end.status === "needs_user",
            ...(cleanupConfirmed ? {} : { cleanupConfirmed: false }),
          };
        } catch (error) {
          // The agent gone before it answered, time up, a connection that could not be made: the run ends
          // on an error, and the error is the job's report. The steps handed back before that are still
          // waiting for the person, and are said in it (until 2026-12-14 the count went with the stack,
          // and the job told of the agent and nothing of the step).
          if (parkedSteps === 0) throw error;
          const said = error instanceof Error ? error.message : String(error);
          throw new Error(`${said}${parkedNote({ status: isCancelled() ? "cancelled" : "failed", parkedSteps })}`, { cause: error });
        } finally {
          startPermit?.release();
          startPermit = null;
          await ctx.approvalService?.expireApprovalsForPartner(job.parentThreadId, partner.id).catch(() => undefined);
        }
      };

      const resumeSessionId = job.externalSessionId?.trim();
      if (resumeSessionId && ctx.sessionOpQueue) {
        if (ctx.sessionOpQueue.isBusy(resumeSessionId)) {
          const depth = ctx.sessionOpQueue.pendingCount(resumeSessionId) + 1;
          onProgress?.({ kind: "activity", label: `等待同会话前序操作完成（排队第 ${depth} 位）` });
        }
        registerCancel(() => cancelAbortController.abort());
        return ctx.sessionOpQueue.enqueue(resumeSessionId, runCore, {
          signal: cancelAbortController.signal,
          timeoutMs: SESSION_OP_QUEUE_WAIT_TIMEOUT_MS,
        });
      }
      return runCore();
    },
    async chatTurn(input, ctx) {
      const { command: bin, args, signInPaths } = resolveAcpCommandAndSignIns(input.partner, ctx.paths.homeDir);
      if (!input.partner.acpCommand?.trim()) {
        throw new Error("ACP 伙伴未配置启动命令（acpCommand）。");
      }
      if (!bin) {
        throw new Error(`未找到伙伴启动命令「${input.partner.acpCommand}」。请检查连接配置。`);
      }
      const effectiveModel = input.modelOverride ?? input.partner.model;
      const effectiveMode = input.modeOverride !== undefined ? input.modeOverride : (input.partner.acpMode ?? null);
      const chatAbort = new AbortController();
      const runTurn = async (): Promise<PartnerDirectChatOutcome> => {
        let cleanup: boolean | null = null;
        const outcome = await runAcpPrompt({
          freshFallbackPrompt: input.room?.freshPrompt,
          timeoutMs: input.room ? 600_000 : undefined,
          onCleanupResult: result => {
            cleanup = result.confirmedExited;
            input.room?.cleanup(cleanup);
          },
          command: bin,
          args,
          cwd: input.cwd,
          authorizedRoots: input.authorizedRoots,
          ownSignIns: signInPaths,
          readOnlyWorkspace: input.partner.readOnlyWorkspace === true,
          fullLocalExecution: input.localExecution === "full" && input.partner.readOnlyWorkspace !== true,
          clientVersion: ctx.appVersion,
          // A real direct-chat session's configuration feeds the persistent cache too.
          onSessionConfigCaptured: (probe) => persistProbe(ctx, acpProbeCacheKey(input.partner), probe, true),
          prompt: input.prompt,
          ...(input.images && input.images.length > 0 ? { images: input.images } : {}),
          persona: input.persona || null,
          model: effectiveModel?.provider === "acp" ? effectiveModel.modelId : null,
          mode: effectiveMode,
          resumeSessionId: input.externalSessionId,
          onTextDelta: input.onDelta,
          onSpawn: (child) => {
            if (child.pid !== undefined) input.room?.started?.();
            const stopChild = (): void => {
              chatAbort.abort();
              void killProcessGroupAndWait(child, { graceMs: 2_000 });
            };
            if (input.isCancelled()) stopChild();
            else input.registerCancel(stopChild);
          },
          onPermissionRequest: async () => ({
            approved: input.partner.readOnlyWorkspace !== true && isMaximumAcpMode(effectiveMode),
          }),
        });
        const fallbackNotes = [
          outcome.modelNote ?? null,
          effectiveMode && outcome.effectiveMode && outcome.effectiveMode !== effectiveMode
            ? `会话模式已回退为 ${outcome.effectiveMode}（请求为 ${effectiveMode}）。`
            : null,
        ].filter((note): note is string => note !== null);
        return {
          text: outcome.text.trim(),
          receipt: {
            continuation: outcome.continuation, stopReason: outcome.stopReason,
            cleanupConfirmed: cleanup, outputComplete: outcome.stopReason === "end_turn" && !outcome.images.length,
            canResume: Boolean(outcome.agent?.loadSession || outcome.agent?.resume),
          },
          ...(outcome.images.length > 0 ? { images: outcome.images } : {}),
          externalSessionId: outcome.sessionId,
          resumeSupported:
            outcome.continuation === "unsupported" || outcome.continuation === "load_failed"
              ? false
              : outcome.sessionId !== null,
          ...(fallbackNotes.length > 0 ? { fallbackNotes } : {}),
        };
      };

      const sessionKey = input.externalSessionId?.trim();
      if (sessionKey && ctx.sessionOpQueue) {
        if (input.isCancelled()) chatAbort.abort();
        else input.registerCancel(() => chatAbort.abort());
        return ctx.sessionOpQueue.enqueue(sessionKey, runTurn, {
          signal: chatAbort.signal,
          timeoutMs: SESSION_OP_QUEUE_WAIT_TIMEOUT_MS,
        });
      }
      return runTurn();
    },
  };
}

function isMaximumAcpMode(mode: string | null): boolean {
  return mode !== null && /bypass|full.?access|yolo|unrestricted/i.test(mode);
}

export function resolveAcpCommandAndSignIns(
  partner: PartnerConfig,
  homeDir?: string,
): { readonly command: string | null; readonly args: readonly string[]; readonly signInPaths: readonly string[] } {
  const configured = partner.acpCommand?.trim() ?? "";
  const preset = findAcpPresetByCommand(configured);
  const commandName = preset && configured && !/[\\/]/u.test(configured) ? preset.command : configured || preset?.command || "";
  const command = commandName ? findExecutable(commandName, preset?.probePaths ?? [], homeDir) : null;
  const configuredArgs = partner.acpArgs ?? [];
  const usesLegacyArgs = preset?.legacyArgs?.some(
    (legacy) => legacy.length === configuredArgs.length && legacy.every((arg, index) => arg === configuredArgs[index]),
  ) ?? false;
  const args = preset && (configuredArgs.length === 0 || usesLegacyArgs) ? preset.args : configuredArgs;
  const signInPaths = partner.acpSignInPaths !== undefined
    ? partner.acpSignInPaths
    : configured && !/[\\/]/u.test(configured) ? (preset?.signInPaths ?? []) : [];
  return { command, args, signInPaths };
}

function resolveCliPreset(partner: PartnerConfig): CliRuntimePreset | undefined {
  const selected = findCliPresetById(partner.cliPresetId);
  if (selected) return selected;
  const command = partner.acpCommand?.trim() ?? "";
  return command && !/[\\/]/u.test(command) ? findCliPresetByCommand(command) : undefined;
}

export function resolveCliCommandAndSignIns(partner: PartnerConfig): {
  readonly command: string | null;
  readonly probePaths: readonly string[];
  readonly signInPaths: readonly string[];
  readonly preset: CliRuntimePreset | undefined;
} {
  const preset = resolveCliPreset(partner);
  const command = partner.acpCommand?.trim() || preset?.command || null;
  const configuredCommand = partner.acpCommand?.trim() ?? "";
  const signInPaths = partner.acpSignInPaths !== undefined
    ? partner.acpSignInPaths
    : (!configuredCommand || !/[\\/]/u.test(configuredCommand)) ? (preset?.signInPaths ?? []) : [];
  return {
    command,
    probePaths: preset?.probePaths ?? [],
    signInPaths,
    preset,
  };
}

export function buildCliArgs(
  partner: PartnerConfig,
  preset: CliRuntimePreset | undefined,
  promptText: string,
  cwd: string,
  resumeSessionId: string | null,
  room = false,
): string[] {
  if (!preset) {
    return [...(partner.acpArgs ?? []), promptText];
  }
  const baseArgs = partner.acpArgs && partner.acpArgs.length > 0 ? [...partner.acpArgs] : [...preset.args];
  const args = [...baseArgs];
  if (preset.cwdFlag) {
    args.push(preset.cwdFlag, cwd);
  }
  const modeArgs = partner.readOnlyWorkspace === true ? preset.readOnlyArgs : preset.writeArgs;
  args.push(...modeArgs);
  if (room && partner.readOnlyWorkspace === true) args.push(...(preset.roomReadOnlyArgs ?? []));
  if (preset.modelFlag && partner.model?.modelId && partner.model.provider !== "acp") {
    args.push(preset.modelFlag, partner.model.modelId);
  }
  if (preset.resumeFlag && resumeSessionId) {
    args.push(preset.resumeFlag, resumeSessionId);
  }
  args.push(...preset.promptArgs);
  if (!room) args.push(promptText);
  return args;
}

/** Generic data-driven headless CLI adapter (claude / codex / custom CLI) under Seatbelt sandbox. */
function cliRuntimeAdapter(): PartnerRuntimeAdapter {
  return {
    id: "cli",
    name: "本地 CLI 代理",
    description: "通过系统沙箱调用本机无头 CLI Agent（如 Claude Code、Codex 或自定义命令行工具）。",
    supportsCustomCommand: true,
    async probeGlobal() {
      return {
        available: true,
        detail: "支持本机已安装的任意无头 CLI Agent（在伙伴配置中选择预设或填写命令）",
      };
    },
    async checkPartnerHealth(partner) {
      const { command, probePaths } = resolveCliCommandAndSignIns(partner);
      if (!command) {
        return { ok: false, detail: "尚未选择 CLI 预设或填写启动命令（如 claude / codex）" };
      }
      const resolved = findExecutable(command, probePaths);
      return resolved
        ? { ok: true, detail: `CLI 命令已安装（尚未验证实际执行）：${resolved}` }
        : { ok: false, detail: `未在本机 PATH 找到 CLI 命令：${command}` };
    },
    async run(job, partner, persona, ctx, registerCancel, isCancelled, onProgress, directive) {
      const { command, probePaths, signInPaths, preset } = resolveCliCommandAndSignIns(partner);
      if (!command) {
        throw new Error("CLI 伙伴未配置启动命令或预设。");
      }
      const bin = findExecutable(command, probePaths) ?? command;
      const combinedPrompt = persona.trim()
        ? `${persona.trim()}\n\n---\n\n${job.prompt}`
        : job.prompt;
      // S1: 会话绑定只听显式指令——普通委派一律全新会话；CLI 只在预设声明可控 resume
      // 且显式 resume 时才把引用传给 CLI（声明能力仍是硬前提）。
      const cliResumeRef = directive?.mode === "resume" ? directive.sessionRef : null;
      const args = buildCliArgs(partner, preset, combinedPrompt, job.cwd, cliResumeRef);
      const execution = await jobWriteRoots(job, ctx);
      const runCli = async (): Promise<PartnerRuntimeRunResult> => {
        const out = await runCliProcess({
          command: bin,
          args,
          cwd: job.cwd,
          authorizedRoots: execution.roots,
          ownSignIns: signInPaths,
          readOnlyWorkspace: partner.readOnlyWorkspace === true,
          fullLocalExecution: execution.fullLocalExecution && partner.readOnlyWorkspace !== true,
          timeoutMs: WORKER_RUN_TIMEOUT_MS,
          registerCancel,
          onOutputChunk: onProgress ? (_stream, text) => onProgress({ kind: "output", text }) : undefined,
        });
        const cleanupPatch = out.exitConfirmed ? {} : { cleanupConfirmed: false as const };
        if (isCancelled()) {
          return {
            status: "cancelled",
            summary: "已由用户手动取消。",
            externalSessionId: job.externalSessionId ?? null,
            ...cleanupPatch,
          };
        }
        if (out.timedOut) {
          return {
            status: "failed",
            summary: await redactedSummary(ctx, `CLI 伙伴执行超时（超过 ${Math.round(WORKER_RUN_TIMEOUT_MS / 60_000)} 分钟），已终止进程组。`),
            externalSessionId: job.externalSessionId ?? null,
            ...cleanupPatch,
          };
        }
        const extracted = extractCliOutcome(out.stdout, out.stderr);
        const failed = out.exitCode !== 0;
        const modelMissingHint =
          failed && /Select a model before sending a message/i.test(`${extracted.text}\n${out.stderr}`)
            ? "；当前未指定可用模型或默认订阅不可用，请在伙伴配置中选择模型或检查订阅状态"
            : "";
        const summaryText = extracted.text
          ? `${extracted.text}${modelMissingHint}`
          : failed
            ? `CLI 退出码 ${out.exitCode ?? "unknown"}${modelMissingHint}`
            : "已完成（无文字输出）。";
        return {
          status: failed ? "failed" : "completed",
          summary: await redactedSummary(ctx, summaryText),
          externalSessionId: extracted.sessionId ?? job.externalSessionId ?? null,
          fullText: extracted.text,
          outputComplete: !out.stdoutTruncated && !out.timedOut,
          ...cleanupPatch,
        };
      };

      const cliSessionKey = job.externalSessionId?.trim();
      if (cliSessionKey && ctx.sessionOpQueue) {
        if (ctx.sessionOpQueue.isBusy(cliSessionKey)) {
          const depth = ctx.sessionOpQueue.pendingCount(cliSessionKey) + 1;
          onProgress?.({ kind: "activity", label: `等待同会话前序操作完成（排队第 ${depth} 位）` });
        }
        const cliAbort = new AbortController();
        registerCancel(() => cliAbort.abort());
        return ctx.sessionOpQueue.enqueue(cliSessionKey, runCli, {
          signal: cliAbort.signal,
          timeoutMs: SESSION_OP_QUEUE_WAIT_TIMEOUT_MS,
        });
      }
      return runCli();
    },
    async chatTurn(input, ctx) {
      if (input.images && input.images.length > 0) {
        throw new Error(`CLI 伙伴「${input.partner.name}」不支持图片输入；图片未发送，请改用支持图片的 ACP 伙伴或在正文描述内容。`);
      }
      const { command, probePaths, signInPaths, preset } = resolveCliCommandAndSignIns(input.partner);
      if (!command) {
        throw new Error("CLI 伙伴未配置启动命令或预设。");
      }
      const bin = findExecutable(command, probePaths, ctx.paths.homeDir);
      if (!bin) {
        throw new Error(`未找到伙伴启动命令「${command}」。请检查连接配置。`);
      }
      const cliPrompt = input.persona.trim() ? `${input.persona.trim()}\n\n---\n\n${input.prompt}` : input.prompt;
      const args = buildCliArgs(input.partner, preset, cliPrompt, input.cwd, input.externalSessionId, !!input.room);
      const runTurn = async (): Promise<PartnerDirectChatOutcome> => {
        const output = await runCliProcess({
          command: bin,
          args,
          cwd: input.cwd,
          authorizedRoots: input.authorizedRoots,
          ownSignIns: signInPaths,
          readOnlyWorkspace: input.partner.readOnlyWorkspace === true,
          fullLocalExecution: input.localExecution === "full" && input.partner.readOnlyWorkspace !== true,
          timeoutMs: 10 * 60 * 1000,
          stdinText: input.room ? cliPrompt : undefined,
          onStarted: input.room?.started,
          registerCancel: (cancel) => {
            if (input.isCancelled()) cancel();
            else input.registerCancel(cancel);
          },
        });
        input.room?.cleanup(output.exitConfirmed);
        if (output.timedOut) throw new Error(`CLI 伙伴「${input.partner.name}」执行超时。`);
        if (output.exitCode !== 0) {
          const detail = output.stderr.trim();
          const modelHint = /Select a model before sending a message/i.test(detail)
            ? "（当前未指定可用模型或默认订阅不可用，请在伙伴配置中选择模型或检查订阅状态）"
            : "";
          throw new Error(`CLI 伙伴「${input.partner.name}」退出码 ${output.exitCode ?? "unknown"}${modelHint}：${detail}`);
        }
        const outcome = input.room
          ? { text: output.stdoutTruncated ? "" : (roomCliAnswer(output.stdout) ?? ""), sessionId: null }
          : extractCliOutcome(output.stdout, output.stderr);
        return {
          text: outcome.text.trim(),
          receipt: { continuation: "new", stopReason: output.stdoutTruncated ? "truncated" : "exit",
            outputComplete: !output.stdoutTruncated && Boolean(outcome.text.trim()),
            cleanupConfirmed: output.exitConfirmed, canResume: false },
          externalSessionId: outcome.sessionId,
          resumeSupported: Boolean(outcome.sessionId && preset?.resumeFlag),
        };
      };

      const cliSessionKey = input.externalSessionId?.trim();
      if (cliSessionKey && ctx.sessionOpQueue) {
        const cliAbort = new AbortController();
        if (input.isCancelled()) cliAbort.abort();
        else input.registerCancel(() => cliAbort.abort());
        return ctx.sessionOpQueue.enqueue(cliSessionKey, runTurn, {
          signal: cliAbort.signal,
          timeoutMs: SESSION_OP_QUEUE_WAIT_TIMEOUT_MS,
        });
      }
      return runTurn();
    },
  };
}

export function roomPartner(partner: PartnerConfig, sandbox: boolean): PartnerConfig {
  if (!partner.enabled) throw new Error("伙伴已停用");
  if (partner.runtime !== "pi-session") {
    if (!sandbox || !["acp", "cli"].includes(partner.runtime)) throw new Error("无法确认只读隔离");
    if (partner.runtime === "cli") {
      const { command, preset } = resolveCliCommandAndSignIns(partner);
      if (!preset?.readOnlyArgs.length || command !== preset.command ||
          (partner.acpArgs?.length && JSON.stringify(partner.acpArgs) !== JSON.stringify(preset.args))) {
        throw new Error("群聊只支持内置只读命令预设");
      }
    } else if (!partner.acpCommand?.trim()) throw new Error("未配置外部命令");
  }
  return { ...partner, readOnlyWorkspace: true, allowMcp: false, acpMode: null, workerReadGrants: [] };
}

export class PartnerRuntimeRegistry {
  private readonly adapters = new Map<PartnerRuntimeKind, PartnerRuntimeAdapter>();
  private readonly builtinKinds = new Set<PartnerRuntimeKind>();

  constructor() {
    for (const adapter of [piSessionAdapter, acpRuntimeAdapter(), cliRuntimeAdapter()]) {
      this.adapters.set(adapter.id, adapter);
      this.builtinKinds.add(adapter.id);
    }
  }

  register(adapter: PartnerRuntimeAdapter): void {
    this.adapters.set(adapter.id, adapter);
  }
  /** Atomically replace extension-owned providers while preserving host-owned runtimes. */
  replaceExtensions(adapters: readonly PartnerRuntimeAdapter[]): void {
    const next = new Map<PartnerRuntimeKind, PartnerRuntimeAdapter>();
    for (const id of this.builtinKinds) {
      const adapter = this.adapters.get(id);
      if (adapter) next.set(id, adapter);
    }
    for (const adapter of adapters) {
      if (this.builtinKinds.has(adapter.id)) throw new Error(`Partner Runtime ID「${adapter.id}」与内置实现冲突。`);
      if (next.has(adapter.id)) throw new Error(`多个扩展声明了重复的 Partner Runtime ID「${adapter.id}」。`);
      next.set(adapter.id, adapter);
    }
    this.adapters.clear();
    for (const [id, adapter] of next) this.adapters.set(id, adapter);
  }

  unregister(kind: PartnerRuntimeKind): void {
    if (this.builtinKinds.has(kind)) throw new Error(`内置 Partner Runtime「${kind}」不可注销。`);
    this.adapters.delete(kind);
  }
  get(kind: PartnerRuntimeKind): PartnerRuntimeAdapter | undefined {
    return this.adapters.get(kind);
  }

  async listInfo(ctx: PartnerRuntimeContext): Promise<readonly HostPartnerRuntimeInfo[]> {
    const entries = Array.from(this.adapters.values());
    return Promise.all(
      entries.map(async (adapter): Promise<HostPartnerRuntimeInfo> => {
        const probe = await adapter.probeGlobal(ctx);
        return {
          id: adapter.id,
          name: adapter.name,
          description: adapter.description,
          ...(adapter.capabilities ? { capabilities: adapter.capabilities } : {}),
          available: probe.available,
          detail: probe.detail,
          supportsCustomCommand: adapter.supportsCustomCommand,
          ...(adapter.setupFields ? { setupFields: adapter.setupFields } : {}),
          ...(adapter.getConnectionStatus ? { connectionStatus: await adapter.getConnectionStatus() } : {}),
        };
      }),
    );
  }
}
