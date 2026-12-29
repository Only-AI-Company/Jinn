import { randomUUID } from "node:crypto";
import { isRuntimeRunTerminal, type RuntimeExtension, type RuntimeExtensionContext, type RuntimeLaunchInput, type RuntimeLaunchResult, type RuntimeWaitResult } from "@jinn/host-sdk";
import type { PartnerJobRecord, PartnerConfig, PartnerRuntimeKind, PartnerTerminalStatus } from "@shared/domain";
import type { HostPartnerRuntimeConnectionStatus } from "@shared/hostBridge";
import type { AcpAgentProbe } from "@shared/acpSessionConfig";
import { WORKER_RUN_TIMEOUT_MS, type PartnerRuntimeAdapter, type PartnerRuntimeContext } from "./runtimeRegistry";

/** IDs reserved for host-owned implementations; extensions may contribute any other stable ID. */
const RESERVED_PARTNER_RUNTIME_IDS = new Set(["pi-session", "acp", "cli"]);
type RuntimeExtensionKind = PartnerRuntimeKind;

const WAIT_SLICE_MS = 45_000;
const SUMMARY_LIMIT = 1500;
const TITLE_LIMIT = 60;
/** Consecutive wait errors tolerated before the run is declared unrecoverable. */
const MAX_WAIT_FAILURES = 3;
const WAIT_RETRY_PAUSE_MS = 2_000;
/** findThread retries: a launch may still be registering on the far side when the first lookup lands. */
const RECONCILE_ATTEMPTS = 3;
const RECONCILE_RETRY_PAUSE_MS = 3_000;

export function isRuntimeExtensionKind(kind: string): kind is RuntimeExtensionKind {
  return kind.length > 0 && kind.trim() === kind && !RESERVED_PARTNER_RUNTIME_IDS.has(kind);
}

function deriveTitle(prompt: string): string {
  const firstLine = prompt.split("\n").map((line) => line.trim()).find((line) => line.length > 0) ?? "";
  const cleaned = firstLine.replace(/^#+\s*/u, "").replace(/[*_`]/gu, "").trim();
  const title = cleaned.slice(0, TITLE_LIMIT).trim();
  return title || `Jinn 任务 ${new Date().toISOString().slice(0, 10)}`;
}

/**
 * The stored model may carry the dialog's "acp" sentinel (provider "acp", modelId holding the
 * full descriptor id); normalize it to the runtime's own shape before launch and comparison.
 */
function normalizeModel(partner: PartnerConfig): { provider: string; modelId: string } | null {
  const model = partner.model;
  if (!model?.provider?.trim() || !model.modelId?.trim()) return null;
  if (model.provider.trim() === "acp") {
    const slash = model.modelId.indexOf("/");
    if (slash <= 0) return null;
    return { provider: model.modelId.slice(0, slash), modelId: model.modelId.slice(slash + 1) };
  }
  return { provider: model.provider.trim(), modelId: model.modelId.trim() };
}

/** The first release is text + authorized workspace only: materialized local files never cross over. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function assertNoUntransferableContext(job: PartnerJobRecord, displayName: string): void {
  if (!job.dispatchManifestJson) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(job.dispatchManifestJson);
  } catch {
    throw new Error(`「${displayName}」的任务上下文清单无法解析；为避免遗漏已选择的资源，本次任务未启动。请重新选择上下文后重试。`);
  }
  if (!isRecord(parsed) || parsed.schemaVersion !== 1 || !Array.isArray(parsed.resources)) {
    throw new Error(`「${displayName}」的任务上下文清单版本或结构不受支持；为避免遗漏已选择的资源，本次任务未启动。请重新选择上下文后重试。`);
  }
  const resources = parsed.resources;
  if (resources.some((resource) => !isRecord(resource) || (resource.delivery !== "materialized-file" && resource.delivery !== "external-url"))) {
    throw new Error(`「${displayName}」的任务上下文清单包含无效资源；为避免遗漏已选择的资源，本次任务未启动。请重新选择上下文后重试。`);
  }
  if (resources.length > 0) {
    const names = resources.map((resource) => isRecord(resource) && typeof resource.name === "string" ? resource.name : "未命名资源");
    throw new Error(
      `「${displayName}」首版只接收任务说明、预期交付和已授权工作区；单独选择的上下文资源 ${names.join("、")} 尚未纳入当前外部运行时的传输范围。` +
        "本次任务未启动，也没有静默丢弃资源。请去掉这些资源后重新委派。",
    );
  }
}

/** Canonical cancelled-job copy, honest about whether an external task ever existed. */
function cancelledSummary(threadStarted: boolean, link: string | null): string {
  return threadStarted
    ? `已由用户手动取消；已请求外部任务中止。${link ? `\n外部线程：${link}` : ""}`
    : "已由用户手动取消；外部任务尚未启动，没有向外部发送任何内容。";
}

function boundedSummary(wait: RuntimeWaitResult, link: string | null): { readonly text: string; readonly truncated: boolean } {
  const whole = wait.output?.trim() ?? "";
  const truncated = whole.length > SUMMARY_LIMIT;
  const text = truncated
    ? `${whole.slice(0, SUMMARY_LIMIT)}\n…[已截断，共 ${whole.length} 字；完整原文见作业输出存档。仅凭此摘要不得判定通过]`
    : whole;
  const suffix = link ? `\n外部线程：${link}` : "";
  if (!text) return { text: `外部任务已结束（${wait.status}），但没有留下文字结果。${suffix}`, truncated: false };
  return { text: `${text}${suffix}`, truncated };
}

function requireReadOnlySupport(
  extension: RuntimeExtension,
  partner: PartnerConfig,
): void {
  if (!partner.readOnlyWorkspace) return;
  throw new Error(`外部运行时「${extension.displayName}」无法声明强制只读执行；只读伙伴未启动，也没有向外部发送任务。`);
}

interface RecoverLaunchInput {
  readonly extension: RuntimeExtension;
  readonly context: RuntimeExtensionContext;
  readonly serverId: string;
  readonly title: string;
  readonly clientRequestId: string;
  readonly launchInput: RuntimeLaunchInput;
  readonly attempts: number;
  readonly pauseMs: number;
  readonly isCancelled: () => boolean;
}

/** The external write and ambiguous-launch recovery path shared by delegated and direct turns. */
async function launchWithRecovery(input: RecoverLaunchInput): Promise<{ readonly launch: RuntimeLaunchResult; readonly recovered: boolean }> {
  try {
    return { launch: await input.extension.launch(input.context, input.launchInput), recovered: false };
  } catch (error) {
    let recovered: RuntimeLaunchResult | null = null;
    for (let attempt = 0; attempt < input.attempts && !recovered; attempt += 1) {
      if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, input.pauseMs));
      if (input.isCancelled()) break;
      recovered = input.extension.findThread
        ? await input.extension.findThread(input.context, {
            serverId: input.serverId,
            title: input.title,
            clientRequestId: input.clientRequestId,
          }).catch(() => null)
        : null;
    }
    if (!recovered) throw error;
    return { launch: recovered, recovered: true };
  }
}

type RuntimeWaitOutcome =
  | { readonly kind: "settled"; readonly last: RuntimeWaitResult }
  | { readonly kind: "cancelled" }
  | { readonly kind: "timeout"; readonly last: RuntimeWaitResult | null }
  | { readonly kind: "wait_failed"; readonly failures: number };

interface WaitForRuntimeInput {
  readonly extension: RuntimeExtension;
  readonly context: RuntimeExtensionContext;
  readonly serverId: string;
  readonly threadId: string;
  readonly timeoutMs: number;
  readonly sliceMs: number;
  readonly retryPauseMs: number;
  readonly maxFailures: number;
  readonly isCancelled: () => boolean;
  readonly cancelAlreadyRequested: () => boolean;
}

/** Shared bounded wait/cancel path. Callers decide how cancellation and errors are presented. */
async function waitForRuntimeThread(input: WaitForRuntimeInput): Promise<RuntimeWaitOutcome> {
  const deadline = Date.now() + input.timeoutMs;
  let last: RuntimeWaitResult | null = null;
  let failures = 0;
  while (Date.now() < deadline) {
    if (input.isCancelled()) {
      if (!input.cancelAlreadyRequested()) {
        await input.extension.cancel(input.context, { serverId: input.serverId, threadId: input.threadId }).catch(() => undefined);
      }
      return { kind: "cancelled" };
    }
    try {
      last = await input.extension.wait(input.context, { serverId: input.serverId, threadId: input.threadId, timeoutMs: input.sliceMs });
      failures = 0;
    } catch {
      failures += 1;
      if (failures >= input.maxFailures) {
        await input.extension.cancel(input.context, { serverId: input.serverId, threadId: input.threadId }).catch(() => undefined);
        return { kind: "wait_failed", failures };
      }
      await new Promise((resolve) => setTimeout(resolve, input.retryPauseMs));
      continue;
    }
    if (input.isCancelled()) {
      if (!input.cancelAlreadyRequested()) {
        await input.extension.cancel(input.context, { serverId: input.serverId, threadId: input.threadId }).catch(() => undefined);
      }
      return { kind: "cancelled" };
    }
    if (isRuntimeRunTerminal(last.status) || last.needsUser) return { kind: "settled", last };
  }
  await input.extension.cancel(input.context, { serverId: input.serverId, threadId: input.threadId }).catch(() => undefined);
  return { kind: "timeout", last };
}

/** Tunables for tests and future callers; defaults are the production posture. */
export interface RuntimeBridgeOptions {
  readonly reconcileAttempts?: number;
  readonly reconcileRetryPauseMs?: number;
  readonly maxWaitFailures?: number;
  readonly waitRetryPauseMs?: number;
}

/**
 * Wraps one provider-neutral `RuntimeExtension` (loaded from a Pi Package) as a Jinn Partner
 * runtime adapter. Vendor mappings stay inside the extension; this bridge owns the Jinn-side
 * contract: idempotent dispatch, external-thread linkage, bounded wait loop, needs-user handoff,
 * cancellation and honest timeout accounting, with every transition recorded as a job event.
 */
export function createRuntimeExtensionPartnerAdapter(
  extension: RuntimeExtension,
  context: () => RuntimeExtensionContext,
  options?: RuntimeBridgeOptions,
): PartnerRuntimeAdapter {
  const reconcileAttempts = options?.reconcileAttempts ?? RECONCILE_ATTEMPTS;
  const reconcileRetryPauseMs = options?.reconcileRetryPauseMs ?? RECONCILE_RETRY_PAUSE_MS;
  const maxWaitFailures = options?.maxWaitFailures ?? MAX_WAIT_FAILURES;
  const waitRetryPauseMs = options?.waitRetryPauseMs ?? WAIT_RETRY_PAUSE_MS;
  const kind: RuntimeExtensionKind = isRuntimeExtensionKind(extension.id)
    ? extension.id
    : (() => { throw new Error(`伙伴扩展 ${extension.id} 使用了空白或保留的运行时 ID。`); })();
  const defaultServerId = extension.defaultServerId?.trim() || extension.id;
  const serverIdOf = (partner: PartnerConfig): string => partner.runtimeServerId?.trim() || defaultServerId;
  const timeoutMinutes = Math.round(WORKER_RUN_TIMEOUT_MS / 60_000);

  return {
    id: kind,
    name: extension.displayName,
    capabilities: extension.capabilities,
    description: "通过 Jinn 配置的 MCP 服务驱动外部 Agent 运行时；任务在外部执行，Jinn 负责派发、等待、收集与记录。",
    ...(extension.setup ? {
      ...(extension.setup.fields?.length ? { setupFields: extension.setup.fields } : {}),
      getConnectionStatus: async (): Promise<HostPartnerRuntimeConnectionStatus> => {
        try {
          return await extension.setup?.status(context(), defaultServerId) ?? { state: "unknown", detail: "扩展设置接口不可用。" };
        } catch (error) {
          return { state: "unknown", detail: error instanceof Error ? error.message : String(error) };
        }
      },
      ...(extension.setup.connect ? {
        setupConnection: async (values: Readonly<Record<string, string>>): Promise<HostPartnerRuntimeConnectionStatus> => {
          return extension.setup?.connect?.(context(), defaultServerId, values) ?? { state: "unknown", detail: "扩展连接操作不可用。" };
        },
      } : {}),
    } : {}),
    async probeGlobal() {
      try {
        const probe = await extension.probe(context(), defaultServerId);
        return { available: probe.available && probe.capabilities.launch, detail: probe.detail };
      } catch (error) {
        return { available: false, detail: error instanceof Error ? error.message : String(error) };
      }
    },
    async checkPartnerHealth(partner, ctx) {
      const probe = await extension.probe(context(), serverIdOf(partner));
      return { ok: probe.available && probe.capabilities.launch, detail: probe.detail };
    },
    async probeSessionConfig(partner, ctx, _force): Promise<AcpAgentProbe> {
      const descriptors = await extension.discover(context(), serverIdOf(partner), {});
      const model = normalizeModel(partner);
      const currentModel = model ? `${model.provider}/${model.modelId}` : null;
      const choices = descriptors.map((descriptor) => ({
        value: descriptor.id,
        name: descriptor.name,
        description: null,
        current: currentModel !== null && descriptor.id === currentModel,
      }));
      return {
        agent: { name: extension.displayName, version: null, loadSession: false, resume: false, systemPrompt: false },
        options: [
          { id: "model", name: "模型", category: "model", type: "select", current: choices.find((choice) => choice.current)?.name ?? null, choices },
        ],
      };
    },
    async run(job, partner, persona, ctx, registerCancel, isCancelled) {
      assertNoUntransferableContext(job, extension.displayName);
      const mcp = context();
      const serverId = serverIdOf(partner);
      requireReadOnlySupport(extension, partner);
      const clientRequestId = `jinn:${job.id}`;
      const title = deriveTitle(job.prompt);
      const message = persona.trim() ? `${persona.trim()}\n\n---\n\n${job.prompt}` : job.prompt;
      let threadId: string | null = null;
      let cancelRequested = false;
      const emit = async (type: Parameters<PartnerRuntimeContext["repos"]["appendPartnerJobEvent"]>[1], summary: string, metadata?: Readonly<Record<string, unknown>>): Promise<void> => {
        await ctx.repos.appendPartnerJobEvent?.(job.id, type, await redact(ctx, summary), metadata).catch(() => undefined);
      };
      registerCancel(() => {
        cancelRequested = true;
        const current = threadId;
        if (!current) return;
        void extension.cancel(mcp, { serverId, threadId: current }).catch((error: unknown) => {
          void emit(
            "reconciliation_required",
            `取消外部任务失败，远端可能仍在运行：${error instanceof Error ? error.message : String(error)}`,
            { threadId: current },
          );
        });
      });

      const cancelledBeforeLaunch = (): boolean => cancelRequested || isCancelled();

      // A cancel that landed while preflight/launch was being prepared must not become an external send.
      if (cancelledBeforeLaunch()) {
        await emit("cancelled", cancelledSummary(false, null));
        return { status: "cancelled", summary: cancelledSummary(false, null), externalSessionId: null };
      }

      await emit("dispatch_sent", `派发到外部运行时 ${extension.displayName}（服务 ${serverId}）。`, { serverId, clientRequestId });
      let launch: RuntimeLaunchResult;
      try {
        const recovered = await launchWithRecovery({
          extension,
          context: mcp,
          serverId,
          title,
          clientRequestId,
          attempts: reconcileAttempts,
          pauseMs: reconcileRetryPauseMs,
          isCancelled: cancelledBeforeLaunch,
          launchInput: {
            serverId,
            title,
            message,
            cwd: job.cwd,
            requireApproval: partner.readOnlyWorkspace === true,
            model: normalizeModel(partner) ?? undefined,
            clientRequestId,
          },
        });
        launch = recovered.launch;
        if (recovered.recovered) {
          await emit("reconciled", "外发结果未知，已按派发请求标识找回对应的外部线程并继续跟踪。", { threadId: launch.threadId });
        }
      } catch (error) {
        const said = error instanceof Error ? error.message : String(error);
        await emit("reconciliation_required", `外发启动失败，且无法确认外部任务是否已建立：${said.slice(0, 300)}`, { serverId, clientRequestId });
        throw error;
      }
      threadId = launch.threadId;
      await ctx.repos.setPartnerJobExternalSession?.(job.id, threadId);
      await emit("external_thread_linked", "外部线程已建立并记录，开始跟踪。", { threadId, runId: launch.runId, link: launch.link });

      // The link was just established; if cancellation landed during the launch round-trip, stop the
      // external run now — the registered hook could not have (it saw no threadId yet).
      if (cancelledBeforeLaunch()) {
        await extension.cancel(mcp, { serverId, threadId }).catch(() => undefined);
        await emit("cancelled", cancelledSummary(true, launch.link));
        return { status: "cancelled", summary: cancelledSummary(true, launch.link), externalSessionId: threadId };
      }

      const waited = await waitForRuntimeThread({
        extension,
        context: mcp,
        serverId,
        threadId,
        timeoutMs: WORKER_RUN_TIMEOUT_MS,
        sliceMs: WAIT_SLICE_MS,
        retryPauseMs: waitRetryPauseMs,
        maxFailures: maxWaitFailures,
        isCancelled: cancelledBeforeLaunch,
        cancelAlreadyRequested: () => cancelRequested,
      });
      if (waited.kind === "cancelled") {
        await emit("cancelled", cancelledSummary(true, launch.link));
        return { status: "cancelled", summary: cancelledSummary(true, launch.link), externalSessionId: threadId };
      }
      if (waited.kind === "wait_failed") {
        await emit("reconciliation_required", `连续 ${waited.failures} 次等待外部状态失败，已请求外部任务中止；其最终状态需要核对。`, { threadId });
        return {
          status: "failed",
          summary: `跟踪外部任务时连续 ${waited.failures} 次等待失败，已请求外部任务中止；做到哪一步需要核对。${launch.link ? `\n外部线程：${launch.link}` : ""}`,
          externalSessionId: threadId,
        };
      }
      if (waited.kind === "timeout") {
        await emit("reconciliation_required", `超过 ${timeoutMinutes} 分钟仍未结束，已请求外部任务中止；其最终状态需要核对。`, { threadId });
        const link = waited.last?.link ?? launch.link;
        return {
          status: "failed",
          summary: `任务超过 ${timeoutMinutes} 分钟仍未结束，已请求外部任务中止；做到哪一步需要核对。${link ? `\n外部线程：${link}` : ""}`,
          externalSessionId: threadId,
        };
      }
      const last = waited.last;

      if (last.needsUser) {
        await emit("needs_user", last.needsUserDetail ?? "外部任务在等待人工处理。", { threadId, runId: last.runId });
        const link = last.link ?? launch.link;
        const asked = last.needsUserDetail ? `外部任务需要人工处理：${last.needsUserDetail}。` : "外部任务在等待人工处理。";
        return {
          status: "needs_user",
          summary: `${asked}Jinn 不会替人批准；请在外部处理后重新委派后续任务。${link ? `\n外部线程：${link}` : ""}`,
          externalSessionId: threadId,
        };
      }

      const status: PartnerTerminalStatus =
        last.status === "completed" ? "completed" : last.status === "failed" ? "failed" : "cancelled";
      await emit(
        status === "completed" ? "completed" : status === "failed" ? "failed" : "cancelled",
        `外部任务结束：${last.status}。`,
        { threadId, runId: last.runId, status: last.status },
      );
      const bounded = boundedSummary(last, last.link ?? launch.link);
      return {
        status,
        summary: await redact(ctx, bounded.text),
        externalSessionId: threadId,
        ...(last.output !== undefined && last.output !== null ? { fullText: last.output } : {}),
        // The runtime-extension protocol cannot prove the remote output is whole: every answer
        // from this adapter stays pending-verification, whatever its length.
        outputComplete: false,
      };
    },
    async chatTurn(input, ctx) {
      if (input.images && input.images.length > 0) {
        throw new Error(`外部运行时「${extension.displayName}」当前不支持图片输入；图片未发送，请改用支持图片的 ACP 伙伴或在正文描述内容。`);
      }
      const mcp = context();
      const serverId = serverIdOf(input.partner);
      requireReadOnlySupport(extension, input.partner);
      const clientRequestId = `jinn-chat:${randomUUID()}`;
      let threadId: string | null = input.externalSessionId;
      let launchLink: string | null = null;
      let cancelRequested = false;

      input.registerCancel(() => {
        cancelRequested = true;
        const current = threadId;
        if (!current) return;
        void extension.cancel(mcp, { serverId, threadId: current }).catch(() => undefined);
      });
      const cancelledNow = (): boolean => cancelRequested || input.isCancelled();
      if (cancelledNow()) throw new Error("伙伴对话已停止。");

      if (input.externalSessionId && extension.capabilities.send) {
        const sent = await extension.send(mcp, {
          serverId,
          threadId: input.externalSessionId,
          message: input.prompt,
          clientRequestId,
        });
        threadId = sent.threadId;
      } else {
        const title = deriveTitle(input.prompt);
        const message = input.persona.trim() ? `${input.persona.trim()}\n\n---\n\n${input.prompt}` : input.prompt;
        const launched = await launchWithRecovery({
          extension,
          context: mcp,
          serverId,
          title,
          clientRequestId,
          attempts: reconcileAttempts,
          pauseMs: reconcileRetryPauseMs,
          isCancelled: cancelledNow,
          launchInput: {
            serverId,
            title,
            message,
            cwd: input.cwd,
            requireApproval: input.partner.readOnlyWorkspace === true,
            model: normalizeModel(input.partner) ?? undefined,
            clientRequestId,
          },
        });
        threadId = launched.launch.threadId;
        launchLink = launched.launch.link;
      }

      if (cancelledNow()) {
        if (threadId) await extension.cancel(mcp, { serverId, threadId }).catch(() => undefined);
        throw new Error("伙伴对话已停止。");
      }

      const waited = await waitForRuntimeThread({
        extension,
        context: mcp,
        serverId,
        threadId,
        timeoutMs: WORKER_RUN_TIMEOUT_MS,
        sliceMs: WAIT_SLICE_MS,
        retryPauseMs: waitRetryPauseMs,
        maxFailures: maxWaitFailures,
        isCancelled: cancelledNow,
        cancelAlreadyRequested: () => cancelRequested,
      });
      if (waited.kind === "cancelled") throw new Error("伙伴对话已停止。");
      if (waited.kind === "wait_failed") {
        throw new Error(
          `跟踪外部运行时「${extension.displayName}」时连续 ${waited.failures} 次等待失败，已请求中止。${launchLink ? `\n外部线程：${launchLink}` : ""}`,
        );
      }
      if (waited.kind === "timeout") {
        const link = waited.last?.link ?? launchLink;
        throw new Error(
          `外部运行时「${extension.displayName}」超过 ${timeoutMinutes} 分钟仍未结束，已请求中止。${link ? `\n外部线程：${link}` : ""}`,
        );
      }
      const last = waited.last;

      const link = last.link ?? launchLink;
      if (last.needsUser) {
        const asked = last.needsUserDetail ? `外部任务需要人工处理：${last.needsUserDetail}。` : "外部任务在等待人工处理。";
        return {
          text: await redact(ctx, `${asked}请在外部确认后继续回复。${link ? `\n外部线程：${link}` : ""}`),
          externalSessionId: threadId,
          resumeSupported: extension.capabilities.send,
        };
      }
      if (last.status === "cancelled") {
        throw new Error(`外部运行时「${extension.displayName}」已中止本轮执行。${link ? `\n外部线程：${link}` : ""}`);
      }
      if (last.status === "failed") {
        const detail = last.output?.trim() ? `：${last.output.trim()}` : "";
        throw new Error(`外部运行时「${extension.displayName}」执行失败${detail}${link ? `\n外部线程：${link}` : ""}`);
      }

      let rawText = last.output?.trim() ?? "";
      if (!rawText && extension.capabilities.read) {
        const read = await extension.read(mcp, { serverId, threadId }).catch(() => null);
        rawText = read?.output?.trim() ?? "";
      }
      return {
        text: await redact(ctx, rawText),
        externalSessionId: threadId,
        resumeSupported: extension.capabilities.send,
      };
    },
  };
}

async function redact(ctx: PartnerRuntimeContext, text: string): Promise<string> {
  return ctx.redact ? ctx.redact(text) : text;
}
