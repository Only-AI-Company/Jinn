import type {
  RuntimeAgentDescriptor,
  RuntimeCancelResult,
  RuntimeCapabilitySet,
  RuntimeExtension,
  RuntimeExtensionContext,
  RuntimeLaunchInput,
  RuntimeLaunchResult,
  RuntimeMessageInput,
  RuntimeProbeResult,
  RuntimeReadResult,
  RuntimeRunStatus,
  RuntimeSendResult,
  RuntimeThreadInput,
  RuntimeWaitInput,
  RuntimeWaitResult,
  RuntimeMcpTool,
} from "../../host-sdk/src/runtimeExtension";

/**
 * T3 Code Partner runtime adapter over Jinn's vendor-neutral MCP broker.
 *
 * Every tool name, argument shape, status value and error envelope below is verified against a
 * live T3 Connect endpoint.
 * Nothing here is inferred from docs.
 */

const REQUIRED_TOOLS = {
  launch: "t3_thread_launch",
  send: "t3_thread_send",
  read: "t3_thread_read",
  wait: "t3_thread_wait",
  cancel: "t3_thread_interrupt",
} as const;

const CAPABILITY_TOOL = "orchestrator_capabilities";
const PROJECT_LIST_TOOL = "t3_project_list";
const PENDING_REQUEST_TOOL = "t3_pending_request";

/** t3_thread_wait's own ceiling (verified schema: default 30000, max 45000). */
const MAX_WAIT_MS = 45_000;
const DEFAULT_WAIT_MS = 30_000;
const PROJECT_MATCH_LIMIT = 200;
/** Thread statuses that mean a launch is still findable as an active run. */
const ACTIVE_THREAD_STATUSES = ["preparing", "queued", "starting", "running", "waiting"] as const;

const EMPTY_CAPABILITIES: RuntimeCapabilitySet = {
  discoverAgents: false,
  discoverModels: false,
  launch: false,
  send: false,
  read: false,
  wait: false,
  cancel: false,
  attachments: false,
  approvalHandoff: false,
  streamingEvents: false,
};

/** Live thread/run status values → normalized runtime status. Transitional values stay in flight. */
const STATUS_TO_RUNTIME: Readonly<Record<string, RuntimeRunStatus>> = {
  idle: "cancelled",
  preparing: "preparing",
  queued: "queued",
  starting: "running",
  running: "running",
  interrupt_requested: "running",
  waiting: "waiting",
  completed: "completed",
  failed: "failed",
  cancelled: "cancelled",
  interrupted: "cancelled",
  rolled_back: "failed",
};

function normalizeStatus(raw: unknown, fallback: RuntimeRunStatus = "running"): RuntimeRunStatus {
  return (typeof raw === "string" && STATUS_TO_RUNTIME[raw]) || fallback;
}

function toolMap(tools: readonly RuntimeMcpTool[]): Map<string, RuntimeMcpTool> {
  return new Map(tools.map((tool) => [tool.name, tool]));
}

function requiredProperties(tool: RuntimeMcpTool): readonly string[] {
  const schema = tool.inputSchema;
  const required = schema && Array.isArray(schema.required) ? schema.required : [];
  return required.filter((value): value is string => typeof value === "string");
}

function assertArgumentsMatch(tool: RuntimeMcpTool, args: Readonly<Record<string, unknown>>): void {
  const properties = tool.inputSchema?.properties;
  const missing = requiredProperties(tool).filter((key) => !(key in args));
  if (missing.length) {
    throw new Error(`T3 tool ${tool.name} requires missing argument(s): ${missing.join(", ")}`);
  }
  if (properties && typeof properties === "object" && !Array.isArray(properties)) {
    const allowed = new Set(Object.keys(properties));
    const unexpected = Object.keys(args).filter((key) => !allowed.has(key));
    if (unexpected.length) {
      throw new Error(`T3 tool ${tool.name} does not declare argument(s): ${unexpected.join(", ")}`);
    }
  }
}

interface ToolContentItem {
  readonly type?: string;
  readonly text?: string;
}

/** One MCP tool result as this adapter reads it: structured data when present, else parsed text. */
interface ToolPayload {
  readonly structured: Record<string, unknown> | null;
  readonly text: string;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/**
 * Reads one MCP tool result. Tool-level failures arrive as ordinary results with `isError: true`
 * and an `OrchestratorMcpFailure` envelope in the text (verified shape) — they become throws here,
 * so callers never mistake a refused call for an empty success.
 */
async function callToolPayload(
  context: RuntimeExtensionContext,
  serverId: string,
  toolName: string,
  args: Readonly<Record<string, unknown>>,
  signal?: AbortSignal,
  options?: { readonly timeoutMs?: number },
): Promise<ToolPayload> {
  const result = asRecord(await context.mcp.callTool(serverId, toolName, args, signal, options));
  if (!result) throw new Error(`T3 tool ${toolName} returned no result.`);
  const isError = result.isError === true;
  const content = Array.isArray(result.content) ? (result.content as ToolContentItem[]) : [];
  const text = content.find((item) => item.type === "text" && typeof item.text === "string")?.text ?? "";
  if (isError) {
    let parsed: { code?: unknown; message?: unknown } | null = null;
    try {
      parsed = asRecord(JSON.parse(text));
    } catch {
      parsed = null;
    }
    const code = typeof parsed?.code === "string" ? parsed.code : "unknown";
    const message = typeof parsed?.message === "string" ? parsed.message : text.slice(0, 400);
    throw new Error(`T3 ${toolName} 失败（${code}）：${message}`);
  }
  const structured = asRecord(result.structuredContent);
  if (structured) return { structured, text };
  if (text.trim().startsWith("{") || text.trim().startsWith("[")) {
    try {
      return { structured: asRecord(JSON.parse(text)), text };
    } catch {
      /* Non-JSON text: keep it as text. */
    }
  }
  return { structured: null, text };
}

function payloadString(payload: ToolPayload, key: string): string | null {
  const value = payload.structured?.[key];
  return typeof value === "string" && value.length > 0 ? value : null;
}

/** The first run's ids as the launch/send payload carries them (verified flat shape). */
function idsOf(payload: ToolPayload): { threadId: string; runId: string | null; link: string | null } {
  const threadId = payloadString(payload, "threadId");
  if (!threadId) throw new Error("T3 未返回 threadId，无法追踪这个外部任务。");
  return { threadId, runId: payloadString(payload, "runId"), link: payloadString(payload, "link") };
}

interface ThreadItemsPayload {
  readonly thread?: { readonly link?: unknown; readonly pendingRequestCount?: unknown };
  readonly items?: readonly {
    readonly type?: unknown;
    readonly position?: unknown;
    readonly text?: unknown;
  }[];
}

/** The latest assistant text, by item position; the completion rule is run status, never `settled`. */
function latestAssistantText(items: readonly { type?: unknown; position?: unknown; text?: unknown }[]): string | null {
  let best: { position: number; text: string } | null = null;
  for (const item of items) {
    if (item.type !== "assistant_message") continue;
    const position = typeof item.position === "number" ? item.position : -1;
    const text = typeof item.text === "string" ? item.text : "";
    if (!text.trim()) continue;
    if (!best || position > best.position) best = { position, text };
  }
  return best?.text ?? null;
}

async function readThreadPayload(
  context: RuntimeExtensionContext,
  serverId: string,
  threadId: string,
  signal?: AbortSignal,
): Promise<ToolPayload & { parsed: ThreadItemsPayload }> {
  const payload = await callToolPayload(
    context,
    serverId,
    REQUIRED_TOOLS.read,
    { threadId, view: "messages", limit: 40, maxCharsPerItem: 8000 },
    signal,
  );
  return { ...payload, parsed: (payload.structured ?? {}) as ThreadItemsPayload };
}

async function pendingRequestDetail(
  context: RuntimeExtensionContext,
  serverId: string,
  threadId: string,
  signal?: AbortSignal,
): Promise<string | null> {
  const payload = await callToolPayload(
    context,
    serverId,
    PENDING_REQUEST_TOOL,
    { action: "list", threadId },
    signal,
  );
  const structured = payload.structured;
  const requests = structured && Array.isArray(structured.requests) ? structured.requests : [];
  if (requests.length === 0) return null;
  const first = asRecord(requests[0]);
  const title = first && typeof first.title === "string" ? first.title : null;
  const kind = first && typeof first.kind === "string" ? first.kind : null;
  return title ?? kind ?? `${requests.length} 个待处理请求`;
}

interface T3Project {
  readonly id?: unknown;
  readonly workspaceRoot?: unknown;
}

/**
 * Resolves the job's cwd to the T3 project that owns it. A cwd outside every registered project
 * refuses the launch: Jinn never hands a task to a scope T3 cannot honor (fail before side effect).
 */
async function resolveProjectId(
  context: RuntimeExtensionContext,
  serverId: string,
  cwd: string,
  signal?: AbortSignal,
): Promise<string | null> {
  const payload = await callToolPayload(context, serverId, PROJECT_LIST_TOOL, { limit: PROJECT_MATCH_LIMIT }, signal);
  const structured = payload.structured;
  const projects = structured && Array.isArray(structured.projects) ? (structured.projects as T3Project[]) : [];
  const normalizedCwd = cwd.replace(/\/+$/u, "");
  for (const project of projects) {
    if (typeof project.workspaceRoot !== "string" || typeof project.id !== "string") continue;
    const root = project.workspaceRoot.replace(/\/+$/u, "");
    if (!root) continue;
    if (normalizedCwd === root || normalizedCwd.startsWith(`${root}/`)) return project.id;
  }
  return null;
}

export function createT3RuntimeExtension(): RuntimeExtension {
  return {
    id: "t3",
    displayName: "T3 Code",
    defaultServerId: "pi-ext-t3",
    capabilities: {
      ...EMPTY_CAPABILITIES,
      launch: true,
      send: true,
      read: true,
      wait: true,
      cancel: true,
      discoverModels: true,
      approvalHandoff: true,
    },
    setup: {
      async status(context, serverId) {
        const account = (await context.oauth.listAccounts("t3:default")).find((item) => item.slotKey === "t3:default");
        if (!account) return { state: "needs_login", detail: "尚未连接；请在 T3 Code Runtime 插件设置中连接。" };
        if (account.expires <= Date.now()) return { state: "needs_login", detail: "T3 OAuth 授权已过期；请重新连接。" };
        try {
          const tools = toolMap(await context.mcp.listTools(serverId));
          const missing = Object.values(REQUIRED_TOOLS).filter((name) => !tools.has(name));
          if (missing.length) return { state: "unavailable", detail: `MCP 已连接，但缺少伙伴运行所需能力：${missing.join(", ")}。` };
          return {
            state: "connected",
            detail: `T3 OAuth 与 MCP 均已连接，发现 ${tools.size} 个工具。${account.scope ? ` 实际授权范围：${account.scope}` : ""}`,
            ...(account.label ? { accountLabel: account.label } : {}),
          };
        } catch (error) {
          return { state: "unavailable", detail: error instanceof Error ? error.message : String(error) };
        }
      },
    },
    async probe(context, serverId, signal): Promise<RuntimeProbeResult> {
      try {
        const tools = toolMap(await context.mcp.listTools(serverId, signal));
        const has = (name: string) => tools.has(name);
        const hasCapabilities = has(CAPABILITY_TOOL);
        const capabilities: RuntimeCapabilitySet = {
          ...EMPTY_CAPABILITIES,
          launch: has(REQUIRED_TOOLS.launch),
          send: has(REQUIRED_TOOLS.send),
          read: has(REQUIRED_TOOLS.read),
          wait: has(REQUIRED_TOOLS.wait),
          cancel: has(REQUIRED_TOOLS.cancel),
          discoverAgents: hasCapabilities,
          discoverModels: hasCapabilities,
          attachments: has("t3_attachment_prepare_upload") && has("t3_thread_send_attachments"),
          approvalHandoff: has(PENDING_REQUEST_TOOL),
          streamingEvents: false,
        };
        const missing = Object.entries(REQUIRED_TOOLS)
          .filter(([, name]) => !has(name))
          .map(([, name]) => name);
        return {
          available: missing.length === 0,
          // The broker resolves the OAuth bearer token before connecting: reaching here means the
          // transport accepted our credentials, and a refusal would have thrown below.
          authenticated: true,
          detail: missing.length ? `已连接，但缺少必需工具：${missing.join(", ")}` : `已连接；发现 ${tools.size} 个 T3 工具。`,
          capabilities,
        };
      } catch (error) {
        return {
          available: false,
          authenticated: null,
          detail: error instanceof Error ? error.message : String(error),
          capabilities: EMPTY_CAPABILITIES,
        };
      }
    },
    async discover(context, serverId, args, signal): Promise<readonly RuntimeAgentDescriptor[]> {
      const payload = await callToolPayload(context, serverId, CAPABILITY_TOOL, args ?? {}, signal);
      const structured = payload.structured;
      const providers = structured && Array.isArray(structured.providers) ? structured.providers : [];
      const descriptors: RuntimeAgentDescriptor[] = [];
      for (const provider of providers) {
        const row = asRecord(provider);
        if (!row) continue;
        const instanceId = typeof row.providerInstanceId === "string" ? row.providerInstanceId : null;
        const displayName = typeof row.displayName === "string" ? row.displayName : instanceId;
        if (!instanceId || !displayName) continue;
        const models = Array.isArray(row.models) ? row.models : [];
        for (const model of models) {
          const modelRow = asRecord(model);
          const modelId = modelRow && typeof modelRow.id === "string" ? modelRow.id : null;
          if (!modelId) continue;
          const label = modelRow && typeof modelRow.label === "string" && modelRow.label ? modelRow.label : modelId;
          descriptors.push({
            id: `${instanceId}/${modelId}`,
            name: `${displayName} · ${label}`,
            provider: instanceId,
            model: modelId,
            metadata: modelRow && modelRow.options ? { options: modelRow.options } : undefined,
          });
        }
      }
      return descriptors;
    },
    async launch(context, input): Promise<RuntimeLaunchResult> {
      if (input.signal?.aborted) throw new Error("T3 任务在外发前已被取消。");
      const tools = toolMap(await context.mcp.listTools(input.serverId, input.signal));
      const launchTool = tools.get(REQUIRED_TOOLS.launch);
      if (!launchTool) throw new Error("T3 MCP 服务未提供 t3_thread_launch，无法启动外部任务。");

      const args: Record<string, unknown> = {
        title: input.title,
        generateTitle: false,
        runtimeMode: input.requireApproval === true ? "approval-required" : "auto",
      };
      if (input.message?.trim()) args.message = input.message;
      if (input.clientRequestId?.trim()) args.clientRequestId = input.clientRequestId;
      if (input.model?.provider?.trim() && input.model.modelId?.trim()) {
        args.modelSelection = { instanceId: input.model.provider.trim(), model: input.model.modelId.trim() };
      }
      if (input.cwd?.trim()) {
        const projectId = await resolveProjectId(context, input.serverId, input.cwd.trim(), input.signal);
        if (!projectId) {
          throw new Error(
            `T3 上没有注册目录 ${input.cwd} 对应的项目；为避免越权执行，本次任务未启动。请先在 T3 里注册该工作区，或改派到已注册的目录。`,
          );
        }
        args.projectId = projectId;
        args.workspaceStrategy = { type: "root" };
      } else {
        args.scratch = true;
      }
      assertArgumentsMatch(launchTool, args);
      const payload = await callToolPayload(context, input.serverId, REQUIRED_TOOLS.launch, args, input.signal);
      const ids = idsOf(payload);
      return { threadId: ids.threadId, runId: ids.runId, link: ids.link };
    },
    async send(context, input): Promise<RuntimeSendResult> {
      const tools = toolMap(await context.mcp.listTools(input.serverId, input.signal));
      const sendTool = tools.get(REQUIRED_TOOLS.send);
      if (!sendTool) throw new Error("T3 MCP 服务未提供 t3_thread_send。");
      const args: Record<string, unknown> = { threadId: input.threadId, message: input.message };
      if (input.mode) args.mode = input.mode;
      if (input.clientRequestId?.trim()) args.clientRequestId = input.clientRequestId;
      assertArgumentsMatch(sendTool, args);
      const payload = await callToolPayload(context, input.serverId, REQUIRED_TOOLS.send, args, input.signal);
      const ids = idsOf(payload);
      return { threadId: ids.threadId, runId: ids.runId };
    },
    async read(context, input): Promise<RuntimeReadResult> {
      const payload = await readThreadPayload(context, input.serverId, input.threadId, input.signal);
      return {
        output: latestAssistantText(payload.parsed.items ?? []),
        link: typeof payload.parsed.thread?.link === "string" ? payload.parsed.thread.link : null,
      };
    },
    async wait(context, input): Promise<RuntimeWaitResult> {
      const tools = toolMap(await context.mcp.listTools(input.serverId, input.signal));
      const waitTool = tools.get(REQUIRED_TOOLS.wait);
      if (!waitTool) throw new Error("T3 MCP 服务未提供 t3_thread_wait。");
      const timeoutMs = Math.min(Math.max(input.timeoutMs ?? DEFAULT_WAIT_MS, 1_000), MAX_WAIT_MS);
      const args: Record<string, unknown> = { threadId: input.threadId, timeoutMs };
      assertArgumentsMatch(waitTool, args);
      // The wait tool holds the connection for the whole window; raise the broker's per-call bound
      // to cover it plus transport slack, or every long poll dies at the broker's default.
      const payload = await callToolPayload(context, input.serverId, REQUIRED_TOOLS.wait, args, input.signal, { timeoutMs: timeoutMs + 10_000 });
      const threadId = payloadString(payload, "threadId") ?? input.threadId;
      const runId = payloadString(payload, "runId");
      const status = normalizeStatus(payload.structured?.status);
      if (status === "completed") {
        const read = await readThreadPayload(context, input.serverId, threadId, input.signal);
        return {
          threadId,
          runId,
          status,
          needsUser: false,
          needsUserDetail: null,
          output: latestAssistantText(read.parsed.items ?? []),
          link: typeof read.parsed.thread?.link === "string" ? read.parsed.thread.link : null,
        };
      }
      if (status === "waiting") {
        const detail = await pendingRequestDetail(context, input.serverId, threadId, input.signal);
        return { threadId, runId, status, needsUser: true, needsUserDetail: detail, output: null, link: null };
      }
      return { threadId, runId, status, needsUser: false, needsUserDetail: null, output: null, link: null };
    },
    async cancel(context, input): Promise<RuntimeCancelResult> {
      const tools = toolMap(await context.mcp.listTools(input.serverId, input.signal));
      const cancelTool = tools.get(REQUIRED_TOOLS.cancel);
      if (!cancelTool) throw new Error("T3 MCP 服务未提供 t3_thread_interrupt。");
      const args: Record<string, unknown> = { threadId: input.threadId, reason: "Jinn partner job cancelled" };
      assertArgumentsMatch(cancelTool, args);
      try {
        const payload = await callToolPayload(context, input.serverId, REQUIRED_TOOLS.cancel, args, input.signal);
        const status = normalizeStatus(payload.structured?.status, "cancelled");
        return { requested: true, status: status === "running" ? null : status };
      } catch (error) {
        const said = error instanceof Error ? error.message : String(error);
        if (/not_found|no_active_run|unknown_thread/i.test(said)) return { requested: false, status: null };
        throw error;
      }
    },
    async findThread(context, input, signal): Promise<RuntimeLaunchResult | null> {
      // Outside a thread, t3_thread_list requires a project scope; allProjects covers every project.
      // The launch's clientRequestId is the authoritative key ("finds your active launch"); the
      // exact title among active threads is only a fallback, so a settled same-title thread from an
      // earlier job is never adopted. A miss may mean the launch is still registering — the caller
      // retries.
      const base: Record<string, unknown> = { allProjects: true, limit: 10, statuses: [...ACTIVE_THREAD_STATUSES] };
      const payload = input.clientRequestId?.trim()
        ? await callToolPayload(context, input.serverId, "t3_thread_list", { ...base, clientRequestId: input.clientRequestId.trim() }, signal)
        : await callToolPayload(context, input.serverId, "t3_thread_list", { ...base, titleContains: input.title }, signal);
      const threads = payload.structured && Array.isArray(payload.structured.threads) ? payload.structured.threads : [];
      const matches = threads.filter((thread) => {
        const row = asRecord(thread);
        if (typeof row?.threadId !== "string") return false;
        // Cross-check the row's own title when it carries one: if the server ever ignored the
        // clientRequestId filter, this keeps a stranger's active thread from being adopted.
        if (typeof row.title === "string" && input.title && row.title !== input.title) return false;
        if (input.clientRequestId?.trim()) return true;
        return typeof row.title === "string" && row.title === input.title;
      });
      if (matches.length !== 1) return null;
      const row = asRecord(matches[0]);
      const threadId = row && typeof row.threadId === "string" ? row.threadId : null;
      if (!threadId) return null;
      return {
        threadId,
        runId: row && typeof row.latestRunId === "string" ? row.latestRunId : null,
        link: row && typeof row.link === "string" ? row.link : null,
      };
    },
  };
}

export default createT3RuntimeExtension;
