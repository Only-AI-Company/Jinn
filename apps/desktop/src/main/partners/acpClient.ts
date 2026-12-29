import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { Readable, Writable } from "node:stream";
import {
  client,
  methods,
  ndJsonStream,
  type ClientCapabilities,
  type ClientRequestContext,
  type ContentBlock,
  type InitializeResponse,
  type PermissionOption,
  type RequestPermissionOutcome,
  type SendRequestOptions,
  type SessionConfigOption,
  type SessionModeState,
  type SystemPrompt,
} from "@agentclientprotocol/sdk";
import type { ChatImageAttachment } from "@shared/chatResource";
import type { PartnerJobProgressUpdate } from "@shared/partnerProgress";
import { killProcessGroupAndWait, startPartnerProcess, type KillProcessGroupResult } from "./partnerCliRunner";
import { findModeOption, findModelOption } from "@shared/acpSessionConfig";
import type { AcpAgentFacts, AcpAgentProbe, AcpConfigChoice, AcpConfigOptionSummary, AcpModeInfo } from "@shared/acpSessionConfig";

export { findModeOption, findModelOption } from "@shared/acpSessionConfig";
export type { AcpAgentFacts, AcpAgentProbe, AcpConfigChoice, AcpConfigOptionSummary, AcpModeInfo } from "@shared/acpSessionConfig";

export interface AcpPermissionOption {
  readonly optionId: string;
  readonly kind?: string;
  readonly name?: string;
}

export interface AcpPermissionRequest {
  readonly title: string;
  readonly options: readonly AcpPermissionOption[];
  readonly rawParams: Readonly<Record<string, unknown>>;
}

export interface AcpPermissionDecision {
  readonly approved: boolean;
  /** Must only be true when the user explicitly opted into persistent permission. */
  readonly allowAlways?: boolean;
}

export interface AcpPromptInput {
  readonly command: string;
  readonly args?: readonly string[];
  readonly cwd: string;
  readonly authorizedRoots?: readonly string[];
  /** Sign-in files under the home directory that are this worker's own and it may read. */
  readonly ownSignIns?: readonly string[];
  /** Design/review worker: workspace files stay readable but never writable in the kernel sandbox. */
  readonly readOnlyWorkspace?: boolean;
  readonly fullLocalExecution?: boolean;
  /** The app's version, told to the agent in the handshake. */
  readonly clientVersion?: string;
  readonly prompt: string;
  /** Optional images sent natively as ACP `image` content blocks when the agent declares `promptCapabilities.image`. */
  readonly images?: readonly ChatImageAttachment[];
  /**
   * The partner's own instructions. Sent through the protocol's `systemPrompt` field (append mode)
   * when the agent declares support; folded in front of the prompt when it does not.
   */
  readonly persona?: string | null;
  /** The model the partner asked for, matched against the session's own model options. */
  readonly model?: string | null;
  /**
   * The session mode the partner asked for (its permission posture), matched against what the
   * agent advertises — through `configOptions` where the agent offers one, through the legacy
   * `session/set_mode` otherwise.
   */
  readonly mode?: string | null;
  /** The agent's session from an earlier round, continued when the agent supports loading it. */
  readonly resumeSessionId?: string | null;
  /**
   * S1 全量降级上下文：当带着 `resumeSessionId` 却落入全新 `session/new`（load/resume 均不可用）
   * 时，改发这份宿主准备好的完整任务书，绝不让增量片段落进不记得前情的全新会话。
   */
  readonly freshFallbackPrompt?: string | null;
  /**
   * Fired once the session's settled configuration is in hand (created, loaded or resumed, with any
   * requested model/mode applied) — a probe answer in its own right. The client stays ignorant of
   * where the caller keeps it.
   */
  readonly onSessionConfigCaptured?: (probe: AcpAgentProbe) => void;
  /** Fired as soon as the ACP session id is established; async persistence must finish before prompting. */
  readonly onSessionId?: (sessionId: string) => void | Promise<void>;
  /** Optional hard timeout ceiling. Omitted or <= 0 means no automatic hard kill (liveness-driven). */
  readonly timeoutMs?: number;
  /** Optional silence window in ms after which `onStall` is notified without killing the agent. */
  readonly stallThresholdMs?: number;
  readonly onStall?: (info: { readonly idleMs: number; readonly sessionId: string | null }) => void;
  readonly onSpawn?: (child: ChildProcessWithoutNullStreams) => void;
  /** Optional observer receiving the confirmed process-group teardown result before `runAcpPrompt` settles. */
  readonly onCleanupResult?: (result: KillProcessGroupResult) => void;
  /** Optional incremental text callback for streaming assistant chunks as they arrive. */
  readonly onTextDelta?: (delta: string) => void;
  /** Optional structured progress stream (tool calls, plan updates, output chunks) for live UI observation. */
  readonly onProgress?: (update: PartnerJobProgressUpdate) => void;
  /**
   * Required for approving ACP `session/request_permission` callbacks.
   * Fail-closed: if omitted, all incoming permission requests are denied (`reject_once` / `cancelled`).
   */
  readonly onPermissionRequest?: (req: AcpPermissionRequest) => Promise<AcpPermissionDecision>;
}

/** How this run's session relates to the previous one, said for the receipt. */
export type AcpContinuation = "new" | "loaded" | "resumed" | "unsupported" | "load_failed";

export interface AcpPromptOutcome {
  readonly sessionId: string | null;
  readonly stopReason: string;
  readonly text: string;
  /** Image content blocks the agent returned in its message stream, in arrival order. */
  readonly images: readonly ChatImageAttachment[];
  readonly stderr: string;
  readonly exitCode: number | null;
  /** The model the session actually ran on, as the agent named it; null when the agent did not say. */
  readonly effectiveModel: string | null;
  /** The session mode the session actually ran in, as the agent named it; null when it did not say. */
  readonly effectiveMode: string | null;
  /** Why a configured model or mode was not applied — said once, in the receipt. */
  readonly modelNote: string | null;
  readonly continuation: AcpContinuation;
  readonly agent: AcpAgentFacts | null;
}

/** How a wanted model or mode landed against the choices the agent advertised. */
export type AcpModelMatch =
  | { readonly kind: "matched"; readonly value: string }
  | { readonly kind: "ambiguous" | "none"; readonly candidates: readonly string[] };

/**
 * Talks to an external agent over the Agent Client Protocol with the official SDK: the handshake,
 * the schema checks and the request bookkeeping are the protocol's own, not ours. What stays here
 * is what is Jinn's: the agent runs inside the sandbox as a process group of its own, a permission
 * request goes to the person through the caller and never escalates on its own, and every way out
 * stops the whole agent.
 *
 * The session itself is the standard's: the model a partner chose is set on the session through
 * `session/set_config_option` against the options the agent itself advertised, a previous round's
 * session is continued through `session/load` / `session/resume` when the agent says it can, and a
 * persona goes through the protocol's `systemPrompt` field when supported — not stuffed into the
 * prompt text where the standard offers a real place for it.
 */

/** Never escalates: an approval is for this once unless the person said always; a refusal is the agent's own reject. */
function choosePermissionOption(decision: AcpPermissionDecision, options: readonly PermissionOption[]): RequestPermissionOutcome {
  const ofKind = (prefix: string): PermissionOption | undefined => options.find((option) => option.kind?.startsWith(prefix));
  const chosen = decision.approved
    ? decision.allowAlways === true
      ? ofKind("allow_always") ?? ofKind("allow_once")
      : ofKind("allow_once") ?? ofKind("allow")
    : ofKind("reject_once") ?? ofKind("reject");
  return chosen ? { outcome: "selected", optionId: chosen.optionId } : { outcome: "cancelled" };
}

/** What the person is asked, from the agent's own words; the raw request goes along for anyone who needs more. */
function permissionAsked(context: ClientRequestContext<unknown>): AcpPermissionRequest {
  const raw = (context.params ?? {}) as Record<string, unknown>;
  const toolCall = (raw.toolCall ?? {}) as { readonly title?: string };
  const title = typeof raw.title === "string" ? raw.title : undefined;
  return {
    title: toolCall.title?.trim() || title?.trim() || "ACP 权限请求",
    options: Array.isArray(raw.options) ? (raw.options as readonly PermissionOption[]) : [],
    rawParams: raw,
  };
}

/** Matches a wanted session mode against the legacy `modes` state: exact id, exact name
 * (case-insensitive), then a containing match only when exactly one candidate contains it. */
export function matchSessionMode(
  state: SessionModeState,
  wanted: string,
): { readonly kind: "matched"; readonly modeId: string; readonly name: string } | { readonly kind: "ambiguous" | "none"; readonly candidates: readonly string[] } {
  const modes = state.availableModes ?? [];
  const names = modes.map((mode) => `${mode.name}（${mode.id}）`);
  const exactId = modes.find((mode) => mode.id === wanted);
  if (exactId) return { kind: "matched", modeId: exactId.id, name: exactId.name };
  const exactName = modes.find((mode) => mode.name.toLowerCase() === wanted.toLowerCase());
  if (exactName) return { kind: "matched", modeId: exactName.id, name: exactName.name };
  const needle = wanted.toLowerCase();
  const containing = modes.filter((mode) => mode.id.toLowerCase().includes(needle) || mode.name.toLowerCase().includes(needle));
  if (containing.length === 1 && containing[0]) return { kind: "matched", modeId: containing[0].id, name: containing[0].name };
  return containing.length > 1 ? { kind: "ambiguous", candidates: names } : { kind: "none", candidates: names };
}

/** Normalize the legacy ACP models response without inventing choices. Modern options win. */
export function sessionConfigOptions(response: { readonly configOptions?: readonly SessionConfigOption[] | null }): readonly SessionConfigOption[] {
  const options = response.configOptions ?? [];
  if (findModelOption(options)) return options;
  const legacy = (response as { models?: { currentModelId?: string; availableModels?: { modelId: string; name: string; description?: string }[] } }).models;
  if (!legacy || typeof legacy.currentModelId !== "string" || !Array.isArray(legacy.availableModels) || !legacy.availableModels.length) return options;
  return [...options, { id: "jinn:legacy-model", name: "Model", category: "model", type: "select", currentValue: legacy.currentModelId, options: legacy.availableModels.filter(m => m && typeof m.modelId === "string" && typeof m.name === "string").map(m => ({ value: m.modelId, name: m.name, description: m.description })) }];
}

/** The choices of a select option, groups flattened in their advertised order. */
function choicesOf(option: SessionConfigOption): readonly AcpConfigChoice[] {
  if (option.type !== "select") return [];
  const current = option.currentValue;
  const rows: readonly { value: string; name: string; description?: string | null }[] = Array.isArray(option.options)
    ? option.options.flatMap((entry) =>
        "value" in entry
          ? [entry]
          : entry.options.map((inner) => ({ ...inner, name: `${entry.name} · ${inner.name}` })),
      )
    : [];
  return rows.map((row) => ({
    value: row.value,
    name: row.name,
    description: row.description ?? null,
    current: row.value === current,
  }));
}

/** A configuration option as the probe and receipts read it, with the current choice resolved to its name. */
export function summarizeConfigOption(option: SessionConfigOption): AcpConfigOptionSummary {
  const choices = choicesOf(option);
  const currentChoice = choices.find((choice) => choice.current);
  if (option.type === "boolean") {
    return { id: option.id, name: option.name, category: option.category ?? null, type: "boolean", current: null, choices: [] };
  }
  return {
    id: option.id,
    name: option.name,
    category: option.category ?? null,
    type: "select",
    current: currentChoice?.name ?? (typeof option.currentValue === "string" ? option.currentValue : null),
    choices,
  };
}

/**
 * Matches the model a partner chose against the choices the agent advertised: exact value, then
 * exact name (case-insensitive), then a containing match only when exactly one choice contains it —
 * two choices both containing the text is no answer, and the receipt says so instead of guessing.
 */
export function matchConfigChoice(option: SessionConfigOption, wanted: string): AcpModelMatch {
  const choices = choicesOf(option);
  const names = choices.map((choice) => `${choice.name}（${choice.value}）`);
  const exactValue = choices.find((choice) => choice.value === wanted);
  if (exactValue) return { kind: "matched", value: exactValue.value };
  const exactName = choices.find((choice) => choice.name.toLowerCase() === wanted.toLowerCase());
  if (exactName) return { kind: "matched", value: exactName.value };
  const needle = wanted.toLowerCase();
  const containing = choices.filter((choice) => choice.value.toLowerCase().includes(needle) || choice.name.toLowerCase().includes(needle));
  if (containing.length === 1) return { kind: "matched", value: containing[0]?.value ?? "" };
  return containing.length > 1 ? { kind: "ambiguous", candidates: names } : { kind: "none", candidates: names };
}

function supportsSessionClose(init: InitializeResponse): boolean {
  return init.agentCapabilities?.sessionCapabilities?.close != null;
}

function agentFactsOf(init: InitializeResponse): AcpAgentFacts {
  const caps = init.agentCapabilities;
  return {
    name: init.agentInfo?.name ?? null,
    version: init.agentInfo?.version ?? null,
    loadSession: caps?.loadSession === true,
    resume: caps?.sessionCapabilities?.resume != null,
    systemPrompt: caps?.sessionCapabilities?.systemPrompt != null,
  };
}
/** What the client offers and asks for, said once: no filesystem, no terminals, config options read and set. */
function clientCapabilities(): ClientCapabilities {
  return {
    fs: { readTextFile: false, writeTextFile: false },
    session: { configOptions: { boolean: {} } },
  };
}

function isAcpAuthenticationRequired(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    const record = current as { readonly message?: unknown; readonly code?: unknown; readonly data?: unknown; readonly cause?: unknown };
    const messages = [record.message];
    if (record.data && typeof record.data === "object") {
      const data = record.data as Record<string, unknown>;
      messages.push(data.message, data.details, data.reason, data.error);
    }
    const authenticationMessage = messages.some(
      (message) => typeof message === "string" && /auth_required|authentication required|not authenticated|unauthenticated|unauthorized/i.test(message),
    );
    // ACP uses -32000 for authentication-required, but implementations also reuse it for other
    // session failures. Require the protocol's explicit auth signal before starting a login flow.
    if (authenticationMessage) return true;
    current = record.cause;
  }
  return false;
}

export class AcpKeychainDeniedError extends Error {
  override readonly name = "AcpKeychainDeniedError";
  constructor() {
    super("伙伴认证失败，沙箱已阻止访问系统钥匙串。请使用兼容沙箱的登录方式，或改选其他伙伴。原有权限未改变。");
  }
}

function protocolLoginMethod(init: InitializeResponse): string | null {
  const methods = (init.authMethods ?? []).filter((method) => !("type" in method));
  // ACP gives no generic ordering for several login choices. Use a sole protocol-driven option;
  // otherwise fail with the advertised choices rather than guessing or embedding vendor IDs here.
  return methods.length === 1 ? methods[0]?.id ?? null : null;
}

export function describeAcpAuthMethodUnavailable(authMethods: InitializeResponse["authMethods"]): string {
  const methods = authMethods ?? [];
  const agentMethods = methods.filter((method) => !("type" in method));
  const terminalMethods = methods.filter((method) => "type" in method && method.type === "terminal");
  const reason = agentMethods.length > 1
    ? "代理公布了多个 ACP Agent 认证方式，Jinn 不会擅自选择。"
    : agentMethods.length === 0 && terminalMethods.length > 0
      ? "代理只公布了 terminal 交互式认证方式；Jinn 当前没有可承载该登录界面的终端桥。"
      : "代理没有公布可由 Jinn 自动执行的 ACP Agent 认证方式。";
  const advertised = methods.map((method) => {
    const type = "type" in method ? method.type : "agent";
    const description = method.description?.trim();
    return `${method.name} [${method.id}] (${type})${description ? ` — ${description}` : ""}`;
  });
  const nextStep = agentMethods.length > 1
    ? "请使用该 Agent 自己提供的登录入口完成认证后重试。"
    : terminalMethods.length > 0
      ? "请在终端完成该 Agent 自己的交互式登录后重试。"
      : "请先完成该 Agent 自身登录后重试。";
  return `${reason}${advertised.length ? ` 代理公布：${advertised.join("；")}。` : ""} ${nextStep}`;
}

async function requestWithAcpLogin<T>(
  request: () => Promise<T>,
  init: InitializeResponse,
  authenticate: (methodId: string) => Promise<unknown>,
): Promise<T> {
  try {
    return await request();
  } catch (error) {
    if (!isAcpAuthenticationRequired(error)) throw error;
    const methodId = protocolLoginMethod(init);
    if (!methodId) {
      throw new Error(`[auth_method_unavailable] ${describeAcpAuthMethodUnavailable(init.authMethods)}`);
    }
    await authenticate(methodId);
    return request();
  }
}

const systemPromptOf = (persona: string): SystemPrompt => ({
  mode: "append",
  content: [{ type: "text", text: persona }],
});

const STDERR_HEAD_BYTES = 32 * 1024;
const STDERR_TAIL_BYTES = 32 * 1024;

class BoundedHeadTailBuffer {
  private head = "";
  private tail = "";
  private overflowed = false;

  append(chunk: string): void {
    if (!chunk) return;
    if (!this.overflowed) {
      if (this.head.length + chunk.length <= STDERR_HEAD_BYTES) {
        this.head += chunk;
        return;
      }
      const remaining = STDERR_HEAD_BYTES - this.head.length;
      if (remaining > 0) {
        this.head += chunk.slice(0, remaining);
      }
      this.overflowed = true;
      const rest = chunk.slice(Math.max(0, remaining));
      this.tail = rest.length > STDERR_TAIL_BYTES ? rest.slice(-STDERR_TAIL_BYTES) : rest;
      return;
    }
    const combined = this.tail + chunk;
    this.tail = combined.length > STDERR_TAIL_BYTES ? combined.slice(-STDERR_TAIL_BYTES) : combined;
  }

  toString(): string {
    if (!this.overflowed) return this.head;
    return `${this.head}\n...[stderr truncated in middle]...\n${this.tail}`;
  }
}

export async function runAcpPrompt(input: AcpPromptInput): Promise<AcpPromptOutcome> {
  const timeoutMs = input.timeoutMs !== undefined && input.timeoutMs > 0 ? input.timeoutMs : null;
  const stop = new AbortController();
  const timedOut = new Error(`ACP Agent (${input.command}) 执行超时（>${timeoutMs !== null ? Math.round(timeoutMs / 1000) : 0}s）。`);
  const timer = timeoutMs !== null ? setTimeout(() => stop.abort(timedOut), timeoutMs) : null;

  // An external worker runs inside the sandbox: it writes in the job's directory (unless the
  // partner is read-only), and in the home directory its own sign-in names — an ACP agent's
  // sessions and settings live there.
  const child = startPartnerProcess({
    command: input.command,
    args: input.args ?? [],
    cwd: input.cwd,
    authorizedRoots: input.authorizedRoots ?? [],
    ownSignIns: input.ownSignIns ?? [],
    readOnlyWorkspace: input.readOnlyWorkspace === true,
    fullLocalExecution: input.fullLocalExecution,
  });
  const handle = child;
  input.onSpawn?.(handle);

  const stderrBuffer = new BoundedHeadTailBuffer();
  let activeSessionId: string | null = null;
  let lastActivityAt = Date.now();
  let stallTimer: ReturnType<typeof setTimeout> | null = null;
  const stallThresholdMs = input.stallThresholdMs !== undefined && input.stallThresholdMs > 0 ? input.stallThresholdMs : null;

  const touchActivity = (): void => {
    lastActivityAt = Date.now();
    if (stallTimer) clearTimeout(stallTimer);
    if (stallThresholdMs !== null && input.onStall) {
      stallTimer = setTimeout(() => {
        input.onStall?.({ idleMs: Date.now() - lastActivityAt, sessionId: activeSessionId });
      }, stallThresholdMs);
      stallTimer.unref?.();
    }
  };
  touchActivity();

  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderrBuffer.append(chunk);
    touchActivity();
  });

  // The agent gone is the end, whatever the protocol was waiting for.
  // Explicit timeout (when configured) ends the run cleanly via abort.
  const timeUp = new Promise<never>((_resolve, reject) => {
    stop.signal.addEventListener("abort", () => reject(timedOut), { once: true });
  });

  const exited = new Promise<never>((_resolve, reject) => {
    child.once("error", (error) => reject(error));
    child.once("close", (code, signal) => {
      const stderrText = stderrBuffer.toString().trim();
      const sessionTag = activeSessionId ? ` [session=${activeSessionId}]` : "";
      reject(new Error(`ACP Agent (${input.command}) 意外退出（${signal ?? code}）。${sessionTag}${stderrText ? `\n${stderrText.slice(-2_000)}` : ""}`));
    });
  });

  // The words of the turn, gathered from `session/update` notifications routed by session id —
  // the same for a created, loaded or resumed session, since a loaded session has no `session/new`
  // response to attach a helper to.
  const chunks: string[] = [];
  // Image blocks the agent streams with its message (ACP `ImageContent`: base64 data + mimeType).
  // They are the answer's attachments, not progress: dropping them used to silently lose pictures
  // the agent (e.g. Antigravity) had generated for the person.
  const imageChunks: ChatImageAttachment[] = [];

  const app = client({ name: "Jinn" })
    .onRequest(methods.client.session.requestPermission, async (context) => {
      let decision: AcpPermissionDecision = { approved: false };
      if (input.onPermissionRequest) {
        try {
          decision = await input.onPermissionRequest(permissionAsked(context));
        } catch {
          decision = { approved: false };
        }
      }
      const asked = permissionAsked(context);
      // What the agent offered, as the schema has it; an entry that is not one is not offered.
      const offered = asked.options.filter((option): option is PermissionOption => typeof option.name === "string");
      return { outcome: choosePermissionOption(decision, offered) };
    })
    .onNotification(methods.client.session.update, (context) => {
      const notification = context.params;
      if (!notification || notification.sessionId !== activeSessionId) return;
      touchActivity();
      const update = notification.update;
      if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") {
        chunks.push(update.content.text);
        input.onTextDelta?.(update.content.text);
        input.onProgress?.({ kind: "output", text: update.content.text });
      } else if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "image") {
        imageChunks.push({ dataBase64: update.content.data, mimeType: update.content.mimeType });
      } else if (update.sessionUpdate === "tool_call") {
        const firstLoc = update.locations?.[0];
        const detail = firstLoc ? `${firstLoc.path}${firstLoc.line ? `:${firstLoc.line}` : ""}` : null;
        input.onProgress?.({
          kind: "step",
          id: update.toolCallId,
          title: update.title,
          toolKind: update.kind ?? null,
          status: update.status ?? "in_progress",
          detail,
        });
      } else if (update.sessionUpdate === "tool_call_update") {
        const firstLoc = update.locations?.[0];
        const detail = firstLoc ? `${firstLoc.path}${firstLoc.line ? `:${firstLoc.line}` : ""}` : null;
        input.onProgress?.({
          kind: "step",
          id: update.toolCallId,
          title: update.title ?? null,
          toolKind: update.kind ?? null,
          status: update.status ?? null,
          detail,
        });
      } else if (update.sessionUpdate === "plan") {
        input.onProgress?.({
          kind: "plan",
          entries: update.entries.map((entry) => ({
            content: entry.content,
            status: entry.status,
            priority: entry.priority,
          })),
        });
      } else if (update.sessionUpdate === "plan_removed") {
        input.onProgress?.({ kind: "plan", entries: [] });
      } else if (update.sessionUpdate === "session_info_update") {
        const title = typeof update.title === "string" ? update.title.trim() : "";
        if (title) {
          input.onProgress?.({ kind: "activity", label: title });
        }
      } else if (update.sessionUpdate === "current_mode_update") {
        const modeId = typeof update.currentModeId === "string" ? update.currentModeId.trim() : "";
        if (modeId) {
          input.onProgress?.({ kind: "activity", label: `模式：${modeId}` });
        }
      }
    });

  try {
    return await Promise.race([
      exited,
      timeUp,
      app.connectWith(ndJsonStream(Writable.toWeb(child.stdin) as unknown as Parameters<typeof ndJsonStream>[0], Readable.toWeb(child.stdout) as unknown as Parameters<typeof ndJsonStream>[1]), async (agent) => {
        const options: SendRequestOptions = { cancellationSignal: stop.signal, stopWaitingOnCancel: true };
        // The handshake is the client's to open. Jinn offers the agent nothing of its own: no file
        // reads or writes through it, no terminals — the agent works in its sandboxed process alone.
        const init = await agent.request(methods.agent.initialize, {
          protocolVersion: 1,
          clientCapabilities: clientCapabilities(),
          clientInfo: { name: "Jinn", version: input.clientVersion ?? "0.0.0" },
        }, options);
        const facts = agentFactsOf(init);
        const images = input.images ?? [];
        if (images.length > 0 && init.agentCapabilities?.promptCapabilities?.image !== true) {
          const agentName = facts.name ?? input.command;
          throw new Error(
            `ACP 代理「${agentName}」未声明支持图片输入（promptCapabilities.image）；图片未发送，请改用支持图片的伙伴或在正文描述内容。`,
          );
        }

        // The session: the previous round's own, loaded the way the agent says it can be; a fresh
        // one otherwise, with the persona through the protocol field when the agent has one.
        let sessionId: string;
        let continuation: AcpContinuation = "new";
        let continuationNote: string | null = null;
        const wantsContinuation = typeof input.resumeSessionId === "string" && input.resumeSessionId.length > 0;
        // The persona goes through the protocol field only where the agent declared it; an agent
        // without that capability still gets the persona — folded in front of the task, the way
        // it reads first — and never silently dropped.
        const personaText = input.persona?.trim() ?? "";
        const personaViaProtocol = personaText.length > 0 && facts.systemPrompt;
        const systemPrompt = personaViaProtocol && input.persona ? systemPromptOf(input.persona) : undefined;
        const loadOrResume = async (fallback: "resume" | null = null): Promise<{ sessionId: string; configOptions: readonly SessionConfigOption[] | null; modes: SessionModeState | null; how: AcpContinuation } | null> => {
          const resumeId = input.resumeSessionId ?? "";
          // The second try is for the agent that declares both and failed the first: resume after a
          // failed load, never the same way twice, and only through a declared way.
          const useLoad = fallback === null && facts.loadSession;
          const useResume = facts.resume && (fallback === "resume" || (fallback === null && !facts.loadSession));
          if (!useLoad && !useResume) return null;
          try {
            if (useLoad) {
              const loaded = await requestWithAcpLogin(
                () => agent.request(methods.agent.session.load, {
                  sessionId: resumeId,
                  cwd: input.cwd,
                  mcpServers: [],
                  ...(systemPrompt ? { systemPrompt } : {}),
                }, options),
                init,
                (methodId) => agent.request(methods.agent.authenticate, { methodId }, options),
              );
              return { sessionId: resumeId, configOptions: sessionConfigOptions(loaded), modes: loaded.modes ?? null, how: "loaded" };
            }
            const resumed = await requestWithAcpLogin(
              () => agent.request(methods.agent.session.resume, {
                sessionId: resumeId,
                cwd: input.cwd,
                mcpServers: [],
                ...(systemPrompt ? { systemPrompt } : {}),
              }, options),
              init,
              (methodId) => agent.request(methods.agent.authenticate, { methodId }, options),
            );
            return { sessionId: resumeId, configOptions: sessionConfigOptions(resumed), modes: resumed.modes ?? null, how: "resumed" };
          } catch (error) {
            // The first way failed: fall back to the other declared way before giving up — and say
            // in the receipt that the continuity was lost, whatever the words that follow.
            if (fallback === null && facts.loadSession && facts.resume) {
              const retried = await loadOrResume("resume");
              if (retried) return retried;
            }
            continuation = "load_failed";
            continuationNote = `上次会话未能续接（${error instanceof Error ? error.message : String(error)}），本次为全新会话。`;
            return null;
          }
        };

        let configOptions: readonly SessionConfigOption[] | null = null;
        let modeState: SessionModeState | null = null;
        const prior = wantsContinuation ? await loadOrResume() : null;
        let taskText = input.prompt;
        // 续接请求落到了全新会话（load/resume 失败或未声明）：改发全量上下文（S1）。
        if (!prior && wantsContinuation && typeof input.freshFallbackPrompt === "string" && input.freshFallbackPrompt.trim() !== "") {
          taskText = input.freshFallbackPrompt;
        }
        const promptText = !personaViaProtocol && personaText.length > 0 ? `[伙伴职责]\n${personaText}\n\n[委派任务]\n${taskText}` : taskText;
        if (prior) {
          sessionId = prior.sessionId;
          configOptions = prior.configOptions;
          modeState = prior.modes;
          continuation = prior.how;
        } else {
          const created = await requestWithAcpLogin(
            () => agent.request(methods.agent.session.new, {
              cwd: input.cwd,
              mcpServers: [],
              ...(systemPrompt ? { systemPrompt } : {}),
            }, options),
            init,
            (methodId) => agent.request(methods.agent.authenticate, { methodId }, options),
          );
          sessionId = created.sessionId;
          configOptions = sessionConfigOptions(created);
          modeState = created.modes ?? null;
          // A failed load/resume attempt already said its own state (load_failed); only an agent
          // that never offered either way is "unsupported" — and the receipt says that too, since
          // the reader must know the partner does not remember the previous round.
          if (wantsContinuation && continuation === "new") {
            continuation = "unsupported";
            continuationNote = "代理不支持会话续接（未声明 load/resume 能力），本次为全新会话。";
          }
        }
        activeSessionId = sessionId;
        await input.onSessionId?.(sessionId);
        touchActivity();

        // The model the partner chose, set against the agent's own advertised choices.
        let modelNote: string | null = null;
        let effectiveModel: string | null = null;
        let sessionOptions = configOptions ?? [];
        const currentModelName = (options: readonly SessionConfigOption[]): string | null => {
          const option = findModelOption(options);
          if (!option || option.type !== "select") return null;
          const choice = choicesOf(option).find((entry) => entry.current);
          return choice?.name ?? (typeof option.currentValue === "string" ? option.currentValue : null);
        };
        const wanted = input.model?.trim();
        const modelOption = wanted ? findModelOption(sessionOptions) : null;
        if (wanted && !modelOption) {
          modelNote = `代理未提供模型选择项（session configOptions 中没有模型选项），按其默认模型运行。`;
        } else if (wanted && modelOption) {
          const match = matchConfigChoice(modelOption, wanted);
          if (match.kind === "matched") {
            const current = modelOption.type === "select" ? String(modelOption.currentValue) : "";
            if (match.value !== current) {
              try {
                if (modelOption.id === "jinn:legacy-model" && modelOption.type === "select") {
                  await agent.request("session/set_model", { sessionId, modelId: match.value }, options);
                  sessionOptions = sessionOptions.map(option => option === modelOption ? { ...modelOption, currentValue: match.value } : option);
                } else {
                  const set = await agent.request(methods.agent.session.setConfigOption, { sessionId, configId: modelOption.id, value: match.value }, options);
                  sessionOptions = [...set.configOptions, ...sessionOptions.filter(option => option.id === "jinn:legacy-model" && !findModelOption(set.configOptions))];
                }
              } catch (error) {
                modelNote = `模型「${wanted}」设置失败（${error instanceof Error ? error.message : String(error)}），按代理当前模型运行。`;
              }
            }
          } else {
            const listed = currentModelName(sessionOptions);
            modelNote = match.kind === "ambiguous"
              ? `配置的模型「${wanted}」匹配到多个候选（${match.candidates.join("、")}），为避免选错未改动，按代理当前模型${listed ? `「${listed}」` : ""}运行。`
              : `配置的模型「${wanted}」不在代理提供的模型清单（${match.candidates.join("、")}）中，按代理当前模型${listed ? `「${listed}」` : ""}运行。`;
          }
        }
        effectiveModel = currentModelName(sessionOptions);

        // The session mode the partner chose — the agent's own permission posture, per the Owner's
        // ruling given openly rather than squeezed through approvals. Through the agent's own
        // configOptions where it offers one, through the legacy `session/set_mode` otherwise;
        // a partner that names nothing keeps the agent's own default.
        let modeNote: string | null = null;
        let effectiveMode: string | null = null;
        const wantedMode = input.mode?.trim();
        const modeOption = wantedMode ? findModeOption(sessionOptions) : null;
        if (wantedMode && !modeOption && !modeState) {
          modeNote = "代理未提供会话模式选择（configOptions 与 modes 均无），按其默认模式运行。";
        } else if (wantedMode && modeOption) {
          const modeMatch = matchConfigChoice(modeOption, wantedMode);
          if (modeMatch.kind === "matched") {
            const currentMode = modeOption.type === "select" ? String(modeOption.currentValue) : "";
            if (modeMatch.value !== currentMode) {
              try {
                const set = await agent.request(methods.agent.session.setConfigOption, {
                  sessionId,
                  configId: modeOption.id,
                  value: modeMatch.value,
                }, options);
                sessionOptions = [...set.configOptions, ...sessionOptions.filter(option => option.id === "jinn:legacy-model" && !findModelOption(set.configOptions))];
              } catch (error) {
                modeNote = `会话模式「${wantedMode}」设置失败（${error instanceof Error ? error.message : String(error)}），按代理当前模式运行。`;
              }
            }
          } else {
            modeNote = modeMatch.kind === "ambiguous"
              ? `配置的会话模式「${wantedMode}」匹配到多个候选（${modeMatch.candidates.join("、")}），为避免选错未改动，按代理当前模式运行。`
              : `配置的会话模式「${wantedMode}」不在代理提供的模式清单（${modeMatch.candidates.join("、")}）中，按代理当前模式运行。`;
          }
          const applied = findModeOption(sessionOptions);
          const appliedChoice = applied && applied.type === "select" ? choicesOf(applied).find((entry) => entry.current) : undefined;
          effectiveMode = appliedChoice?.name ?? null;
        } else if (wantedMode && modeState) {
          const modeMatch = matchSessionMode(modeState, wantedMode);
          if (modeMatch.kind === "matched") {
            if (modeMatch.modeId !== modeState.currentModeId) {
              try {
                await agent.request(methods.agent.session.setMode, { sessionId, modeId: modeMatch.modeId }, options);
                effectiveMode = modeMatch.name;
              } catch (error) {
                modeNote = `会话模式「${wantedMode}」设置失败（${error instanceof Error ? error.message : String(error)}），按代理当前模式运行。`;
              }
            } else {
              effectiveMode = modeMatch.name;
            }
          } else {
            modeNote = modeMatch.kind === "ambiguous"
              ? `配置的会话模式「${wantedMode}」匹配到多个候选（${modeMatch.candidates.join("、")}），为避免选错未改动，按代理当前模式运行。`
              : `配置的会话模式「${wantedMode}」不在代理提供的模式清单（${modeMatch.candidates.join("、")}）中，按代理当前模式运行。`;
          }
        }

        effectiveModel = currentModelName(sessionOptions);
        if (!effectiveMode) {
          const mode = findModeOption(sessionOptions);
          effectiveMode = (mode ? choicesOf(mode).find(choice => choice.current)?.name : null) ?? modeState?.availableModes.find(entry => entry.id === modeState?.currentModeId)?.name ?? null;
        }
        // An explicit selection must not silently execute under a different configuration.
        if ((modelNote && modelOption) || (modeNote && (modeOption || modeState))) {
          if (supportsSessionClose(init)) {
            await agent.request(methods.agent.session.close, { sessionId }, options).catch(() => undefined);
          }
          throw new Error(`[session_config_invalid] ${[modelNote, modeNote].filter(Boolean).join(" ")} 本次未发送任务，请重新检测并修正配置。`);
        }
        // The session's own options, captured for the caller's cache; nothing is spawned for it.
        if (input.onSessionConfigCaptured) {
          const legacyModes: readonly AcpModeInfo[] | undefined = modeState
            ? (modeState.availableModes ?? []).map((mode) => ({ id: mode.id, name: mode.name, current: mode.id === modeState?.currentModeId }))
            : undefined;
          input.onSessionConfigCaptured({
            agent: facts,
            options: sessionOptions.map(summarizeConfigOption),
            ...(legacyModes ? { modes: legacyModes } : {}),
          });
        }
        const promptBlocks: ContentBlock[] = [
          { type: "text", text: promptText },
          ...images.map((image): ContentBlock => ({
            type: "image",
            data: image.dataBase64,
            mimeType: image.mimeType,
          })),
        ];
        const response = await requestWithAcpLogin(
          () => agent.request(methods.agent.session.prompt, {
            sessionId,
            prompt: promptBlocks,
          }, options),
          init,
          (methodId) => agent.request(methods.agent.authenticate, { methodId }, options),
        );
        const stopReason = response.stopReason;
        // The session is the agent's to end; a refusal to close it is not this job's failure.
        if (supportsSessionClose(init)) {
          await agent.request(methods.agent.session.close, { sessionId }, options).catch(() => undefined);
        }
        const notes = [continuationNote, modelNote, modeNote].filter((note): note is string => note !== null);
        return {
          sessionId,
          stopReason,
          text: chunks.join("").trim(),
          images: imageChunks,
          stderr: stderrBuffer.toString().trim(),
          exitCode: 0,
          effectiveModel,
          effectiveMode,
          modelNote: notes.length > 0 ? notes.join(" ") : null,
          continuation,
          agent: facts,
        } satisfies AcpPromptOutcome;
      }),
    ]);
  } catch (error) {
    const stderr = stderrBuffer.toString();
    // Require both an authentication error and an actual keychain denial. A warning alone
    // can accompany a successful fallback or an unrelated failure.
    if (input.readOnlyWorkspace && error instanceof Error &&
        (error.message.startsWith("[auth_method_unavailable]") || isAcpAuthenticationRequired(error)) &&
        /\/usr\/bin\/security: operation not permitted/i.test(stderr)) {
      throw new AcpKeychainDeniedError();
    }
    const formatted = formatAcpRunFailure(error, stderr, chunks.join(""));
    const withSession = activeSessionId && !formatted.includes(activeSessionId)
      ? `${formatted} [session=${activeSessionId}]`
      : formatted;
    throw new Error(withSession, { cause: error });
  } finally {
    if (timer) clearTimeout(timer);
    if (stallTimer) clearTimeout(stallTimer);
    // Wait for confirmed process-group exit before returning so workspace leases are never
    // released while an external ACP worker or its grandchildren are still writing.
    const cleanupResult = await killProcessGroupAndWait(child, { graceMs: 2_000 }).catch(
      (): KillProcessGroupResult => ({
        confirmedExited: false,
        escalatedToSigkill: false,
        exitCode: child.exitCode,
        signalCode: child.signalCode,
      }),
    );
    input.onCleanupResult?.(cleanupResult);
  }
}

function collectErrorDetails(error: unknown, seen = new Set<unknown>()): readonly string[] {
  if (!error || typeof error !== "object" || seen.has(error)) return [];
  seen.add(error);
  const record = error as { readonly message?: unknown; readonly code?: unknown; readonly data?: unknown; readonly cause?: unknown };
  const parts: string[] = [];
  if (typeof record.data === "string" && record.data.trim()) {
    parts.push(record.data.trim());
  } else if (record.data && typeof record.data === "object") {
    const dataRec = record.data as Record<string, unknown>;
    for (const key of ["details", "message", "reason", "error"]) {
      const value = dataRec[key];
      if (typeof value === "string" && value.trim()) parts.push(value.trim());
    }
  }
  if (record.cause !== undefined) {
    parts.push(...collectErrorDetails(record.cause, seen));
  }
  return parts;
}

/**
 * Preserves structured JSON-RPC `error.data`, partial agent error text, and stderr tail so a
 * failed ACP turn surfaces its real cause instead of a bare `Internal error`.
 */
export function formatAcpRunFailure(error: unknown, stderr = "", partialText = ""): string {
  const rawMsg = error instanceof Error ? error.message : String(error);
  const details = collectErrorDetails(error);
  const textTail = partialText.trim().slice(-1_000);
  const stderrTail = stderr.trim().slice(-1_000);
  const extras = [...details, textTail, stderrTail]
    .map((item) => item.trim())
    .filter((item, index, arr) => item.length > 0 && !rawMsg.includes(item) && arr.indexOf(item) === index);
  return extras.length > 0 ? `${rawMsg}\n${extras.join("\n")}` : rawMsg;
}

export function formatAcpProbeFailure(command: string, error: unknown, stderr = "", exitLabel = ""): string {
  const rawMsg = error instanceof Error ? error.message : String(error);
  const details = collectErrorDetails(error);
  const stderrTail = stderr.trim().slice(-1_000);
  const combinedText = [rawMsg, ...details, stderrTail].join("\n");

  const tag =
    /native binary not found|--omit=optional|CLAUDE_CODE_EXECUTABLE/i.test(combinedText)
      ? "[missing_binary]"
      : /auth_method_unavailable/i.test(combinedText)
        ? "[auth_method_unavailable]"
        : /authentication required|unauthorized|auth_required|not authenticated|sign.in required|login required/i.test(combinedText)
          ? "[auth_required]"
          : /ACP connection closed|ECONNRESET|EPIPE/i.test(combinedText)
            ? "[protocol_closed]"
            : "[runtime_error]";

  const base = /ACP connection closed/i.test(rawMsg)
    ? `ACP Agent (${command}) 在握手阶段提前关闭连接${exitLabel}`
    : rawMsg;

  const extra = [...details, stderrTail && !combinedText.slice(0, rawMsg.length).includes(stderrTail) ? stderrTail : ""]
    .map((item) => item.trim())
    .filter((item, index, arr) => item.length > 0 && !base.includes(item) && arr.indexOf(item) === index);

  const guidance =
    tag === "[missing_binary]"
      ? "建议：按适配器安装指引补齐运行依赖；npm 安装时包含 optional dependencies。现有配置未受影响。"
      : tag === "[auth_required]"
        ? "建议：完成代理刚刚发起的授权流程后重新探测；现有配置未受影响。"
        : tag === "[auth_method_unavailable]"
          ? "建议：按诊断中列出的方式完成该 Agent 自身认证后重新探测；现有配置未受影响。"
          : /ACP connection closed/i.test(rawMsg) && extra.length === 0
            ? "请确认该 ACP 命令在本机可直接运行且已完成登录，原有配置未受影响。"
            : "";

  const segments = [
    `${tag} ${base}`,
    ...(extra.length > 0 ? [extra.join("；")] : []),
    ...(guidance ? [guidance] : []),
  ];
  return segments.join("\n");
}

/** How long an agent may take to answer a probe: startup plus a handshake, never a prompt. */
export const ACP_PROBE_TIMEOUT_MS = 30_000;

/**
 * One fresh session, read for what the agent offers, then closed: the standard's own way to ask
 * "which models, which modes" without prompting. No job, no persona, no model set — a read.
 */
export async function probeAcpAgent(input: {
  readonly command: string;
  readonly args?: readonly string[];
  readonly cwd: string;
  readonly ownSignIns?: readonly string[];
  readonly readOnlyWorkspace?: boolean;
  readonly clientVersion?: string;
}): Promise<AcpAgentProbe> {
  const stop = new AbortController();
  const timedOut = new Error(`ACP Agent (${input.command}) 探测超时（>${Math.round(ACP_PROBE_TIMEOUT_MS / 1000)}s）。`);
  const timer = setTimeout(() => stop.abort(timedOut), ACP_PROBE_TIMEOUT_MS);

  const child = startPartnerProcess({
    command: input.command,
    args: input.args ?? [],
    cwd: input.cwd,
    authorizedRoots: [],
    ownSignIns: input.ownSignIns ?? [],
    readOnlyWorkspace: true,
  });
  const handle = child;

  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderr = stderr.length < 16 * 1024 ? stderr + chunk : stderr;
  });

  const timeUp = new Promise<never>((_resolve, reject) => {
    stop.signal.addEventListener("abort", () => reject(timedOut), { once: true });
  });
  const exited = new Promise<never>((_resolve, reject) => {
    child.once("error", (error) => reject(error));
    child.once("close", (code, signal) => reject(new Error(`ACP Agent (${input.command}) 探测中退出（${signal ?? code}）。${stderr.trim() ? `\n${stderr.trim().slice(-1_000)}` : ""}`)));
  });

  // stdout EOF often fires a few ms before `child.once("close")`, causing the SDK to reject with a
  // bare `Error: ACP connection closed` before stderr / exit code are attached. Wait briefly for
  // the close event so the person sees the actual failure reason.
  const closed = new Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }>((resolve) => {
    child.once("close", (code, signal) => resolve({ code, signal }));
  });

  try {
    return await Promise.race([
      exited,
      timeUp,
      client({ name: "Jinn" }).connectWith(ndJsonStream(Writable.toWeb(child.stdin) as unknown as Parameters<typeof ndJsonStream>[0], Readable.toWeb(child.stdout) as unknown as Parameters<typeof ndJsonStream>[1]), async (agent) => {
        const options: SendRequestOptions = { cancellationSignal: stop.signal, stopWaitingOnCancel: true };
        const init = await agent.request(methods.agent.initialize, {
          protocolVersion: 1,
          clientCapabilities: clientCapabilities(),
          clientInfo: { name: "Jinn", version: input.clientVersion ?? "0.0.0" },
        }, options);
        const created = await requestWithAcpLogin(
          () => agent.request(methods.agent.session.new, { cwd: input.cwd, mcpServers: [] }, options),
          init,
          (methodId) => agent.request(methods.agent.authenticate, { methodId }, options),
        );
        const summaries = sessionConfigOptions(created).map(summarizeConfigOption);
        const legacyModes: readonly AcpModeInfo[] | undefined = created.modes
          ? (created.modes.availableModes ?? []).map((mode) => ({ id: mode.id, name: mode.name, current: mode.id === created.modes?.currentModeId }))
          : undefined;
        // A probe leaves nothing behind: the session it opened is the session it closes.
        if (supportsSessionClose(init)) {
          await agent.request(methods.agent.session.close, { sessionId: created.sessionId }, options).catch(() => undefined);
        }
        return { agent: agentFactsOf(init), options: summaries, ...(legacyModes ? { modes: legacyModes } : {}) } satisfies AcpAgentProbe;
      }),
    ]);
  } catch (error) {
    const rawMsg = error instanceof Error ? error.message : String(error);
    if (/ACP connection closed/i.test(rawMsg)) {
      const outcome = await Promise.race([
        closed,
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 350).unref()),
      ]);
      const exitLabel = outcome ? `（退出码：${outcome.signal ?? outcome.code}）` : "";
      throw new Error(formatAcpProbeFailure(input.command, error, stderr, exitLabel), { cause: error });
    }
    throw new Error(formatAcpProbeFailure(input.command, error, stderr), { cause: error });
  } finally {
    clearTimeout(timer);
    await killProcessGroupAndWait(handle, { graceMs: 2_000 }).catch(() => undefined);
  }
}
