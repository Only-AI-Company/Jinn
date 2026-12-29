import { createHash } from "node:crypto";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import type {
  ContextRequestDebugPromptSourceView,
  ContextRequestDebugToolView,
  ContextRequestDebugView,
  ContextRequestView,
} from "@shared/contextSummary";
import { estimateApproxTokens } from "../storage/configDefaults";
import { redactLikelySecrets } from "../storage/redaction";

export interface ContextInspectorOptions {
  /** Enables local redacted debug capture in RAM (never persisted to disk). */
  readonly isDebugEnabled?: () => boolean;
  /** Redacts any secret tokens or vault values before exposing debug previews. */
  readonly redact?: (text: string, threadId: string) => string;
}

export interface ContextInspectorExtensionMeta {
  readonly isAllowed?: (name: string) => boolean;
  /** Number of tools filtered out by session role/workspace/allowlist policy. */
  readonly filteredOutCount?: () => number;
}

const MAX_DEBUG_PAYLOAD_CHARS = 32_000;
const MAX_DEBUG_PROMPT_PREVIEW_CHARS = 2_000;
const MAX_DEBUG_TOOL_SCHEMA_CHARS = 1_200;
/** Requests of one turn kept while debug capture is on; the oldest go first when a turn is longer. */
const MAX_DEBUG_HISTORY_PER_THREAD = 128;
/** Threads that keep such requests at once; the least recently used goes first. */
const MAX_DEBUG_HISTORY_THREADS = 8;
const PAYLOAD_BODY_KEYS = new Set(["messages", "input", "contents", "system", "systemInstruction", "instructions", "tools"]);

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return String(value);
  }
}

function redactText(text: string, threadId: string, customRedact?: (text: string, threadId: string) => string): string {
  const first = customRedact ? customRedact(text, threadId) : text;
  return redactLikelySecrets(first);
}

function redactValue(value: unknown, threadId: string, customRedact?: (text: string, threadId: string) => string): unknown {
  if (typeof value === "string") return redactText(value, threadId, customRedact);
  if (Array.isArray(value)) return value.slice(0, 50).map((item) => redactValue(item, threadId, customRedact));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>).slice(0, 50)) {
      out[k] = redactValue(v, threadId, customRedact);
    }
    return out;
  }
  return value;
}

function extractDebugModelParams(
  payload: Record<string, unknown>,
  thinkingLevel: string | undefined,
  threadId: string,
  customRedact?: (text: string, threadId: string) => string,
): Record<string, unknown> {
  const params: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(payload)) {
    if (PAYLOAD_BODY_KEYS.has(key) || value === undefined) continue;
    params[key] = redactValue(value, threadId, customRedact);
  }
  if (thinkingLevel && params.thinkingLevel === undefined) {
    params.thinkingLevel = thinkingLevel;
  }
  return params;
}

function extractDebugToolSchemas(
  payload: Record<string, unknown>,
  threadId: string,
  customRedact?: (text: string, threadId: string) => string,
): ContextRequestDebugToolView[] {
  const tools = payload.tools;
  if (!Array.isArray(tools)) return [];
  const out: ContextRequestDebugToolView[] = [];
  for (const tool of tools) {
    const rec = tool && typeof tool === "object" ? (tool as Record<string, unknown>) : {};
    const fn = rec.function && typeof rec.function === "object" ? (rec.function as Record<string, unknown>) : undefined;
    const name = typeof rec.name === "string" ? rec.name : typeof fn?.name === "string" ? fn.name : "unknown";
    const rawDesc = typeof rec.description === "string" ? rec.description : typeof fn?.description === "string" ? fn.description : undefined;
    const rawSchema = rec.input_schema ?? rec.parameters ?? fn?.parameters ?? tool;
    const serialized = redactText(safeStringify(rawSchema), threadId, customRedact);
    out.push({
      name,
      ...(rawDesc ? { description: redactText(rawDesc, threadId, customRedact).slice(0, 300) } : {}),
      schemaChars: serialized.length,
      schemaPreview: serialized.length > MAX_DEBUG_TOOL_SCHEMA_CHARS ? `${serialized.slice(0, MAX_DEBUG_TOOL_SCHEMA_CHARS)}…` : serialized,
    });
  }
  return out;
}

function extractDebugExecutionResult(
  message: {
    readonly stopReason?: string;
    readonly errorMessage?: string;
    readonly content?: unknown;
  },
  threadId: string,
  customRedact?: (text: string, threadId: string) => string,
): ContextRequestDebugView["executionResult"] {
  const textParts: string[] = [];
  const toolCalls: { readonly name: string; readonly argsPreview: string }[] = [];
  if (typeof message.content === "string") {
    textParts.push(message.content);
  } else if (Array.isArray(message.content)) {
    for (const part of message.content) {
      if (!part || typeof part !== "object") continue;
      const rec = part as Record<string, unknown>;
      if (rec.type === "text" && typeof rec.text === "string") {
        textParts.push(rec.text);
      } else if ((rec.type === "toolCall" || rec.type === "tool_use") && typeof rec.name === "string") {
        const argsStr = redactText(safeStringify(rec.arguments ?? rec.input ?? {}), threadId, customRedact);
        toolCalls.push({
          name: rec.name,
          argsPreview: argsStr.length > 400 ? `${argsStr.slice(0, 400)}…` : argsStr,
        });
      }
    }
  }
  const combinedText = textParts.join("\n").trim();
  const responsePreview = combinedText
    ? redactText(combinedText, threadId, customRedact).slice(0, 2_000)
    : undefined;
  return {
    ...(message.stopReason ? { stopReason: message.stopReason } : {}),
    ...(message.errorMessage ? { errorMessage: redactText(message.errorMessage, threadId, customRedact).slice(0, 600) } : {}),
    ...(responsePreview ? { responsePreview } : {}),
    ...(toolCalls.length > 0 ? { toolCalls: toolCalls.slice(0, 30) } : {}),
  };
}

export function analyzePayload(payload: unknown): ContextRequestView {
  const counts = new Map<string, number>();
  const estimates = new Map<string, number>();
  const details = new Map<string, {label:string; chars:number; estimatedTokens:number; via:string}[]>();
  const add = (name: string, value: unknown, label = name, via = "模型请求") => {
    if (value == null) return;
    const text = typeof value === "string" ? value : JSON.stringify(value) ?? "";
    const chars = text.length;
    const estimatedTokens = estimateApproxTokens(text);
    estimates.set(name, (estimates.get(name) ?? 0) + estimatedTokens);
    counts.set(name, (counts.get(name) ?? 0) + chars);
    const rows = details.get(name) ?? [];
    if (rows.length < 100) rows.push({label: label.slice(0, 180), chars, estimatedTokens, via});
    details.set(name, rows);
  };
  const record = payload && typeof payload === "object" ? payload as Record<string, unknown> : {};
  for (const [key, value] of Object.entries(record)) {
    if (["system", "systemInstruction", "instructions"].includes(key)) add("系统提示词", value);
    else if (key === "tools") {
      if (Array.isArray(value)) for (const tool of value) {
        const t = tool as {name?: string; function?: {name?:string}};
        add("工具定义", tool, typeof t?.name === "string" ? t.name : typeof t?.function?.name === "string" ? t.function.name : "未识别工具", "工具声明");
      } else add("工具定义", value);
    }
    else if (["messages", "input", "contents"].includes(key)) {
      if (!Array.isArray(value)) { add("会话内容", value); continue; }
      for (const [index, item] of value.entries()) {
        const m = item as Record<string, unknown> | null;
        const blocks = m?.content ?? m?.parts;
        if (m?.role === "system" || m?.role === "developer") add("系统提示词", item);
        else if (m?.type === "function_call") add("工具调用", item);
        else if (m?.role === "tool" || m?.type === "function_call_output") add("工具结果", item, typeof m?.name === "string" ? m.name : "消息 " + (index + 1), "工具返回");
        else if (Array.isArray(blocks)) {
          for (const block of blocks) {
            const b = block as Record<string, unknown> | null;
            add(b?.type === "tool_result" || b?.functionResponse ? "工具结果" : b?.type === "tool_use" || b?.functionCall ? "工具调用" : "会话内容", block);
          }
        } else add("会话内容", item, "消息 " + (index + 1) + " · " + (typeof m?.role === "string" ? m.role : "未知"), "历史消息");
      }
    }
  }
  return { at: new Date().toISOString(), categories: [...counts].map(([name, chars]) => ({ name, chars, estimatedTokens: estimates.get(name) ?? 0, details: details.get(name) })) };
}

/** Compare structured request fields without retaining prompt text. */
export function requestFingerprints(payload: unknown): Record<string, string> {
  if (!payload || typeof payload !== "object") return {};
  const record = payload as Record<string, unknown>;
  const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value) ?? "").digest("hex");
  const result: Record<string, string> = {};
  for (const key of ["model", "system", "systemInstruction", "instructions", "tools"]) {
    if (record[key] !== undefined) result[key] = hash(record[key]);
  }
  for (const key of ["messages", "input", "contents"]) {
    const value = record[key];
    if (Array.isArray(value)) {
      value.forEach((item, index) => { result[key + ":" + index] = hash(item); });
    }
  }
  return result;
}

export class ContextInspector {
  private readonly requests = new Map<string, ContextRequestView>();
  /** Debug capture only: the requests of each thread's current turn, oldest first. */
  private readonly histories = new Map<string, ContextRequestView[]>();
  private readonly isDebugEnabled: () => boolean;
  private readonly customRedact?: (text: string, threadId: string) => string;

  constructor(options: ContextInspectorOptions = {}) {
    this.isDebugEnabled =
      options.isDebugEnabled ?? (() => process.env.JINN_DEBUG_CONTEXT_INSPECTOR === "1");
    this.customRedact = options.redact;
  }

  get(id: string) { return this.requests.get(id); }
  /** The requests of the thread's current turn that debug capture kept; nothing when it is off. */
  history(id: string): readonly ContextRequestView[] { return this.histories.get(id) ?? []; }
  drop(id: string) {
    this.requests.delete(id);
    this.histories.delete(id);
  }

  private remember(id: string, view: ContextRequestView): void {
    const history = this.histories.get(id) ?? [];
    this.histories.delete(id);
    history.push(view);
    while (history.length > MAX_DEBUG_HISTORY_PER_THREAD) history.shift();
    this.histories.set(id, history);
    while (this.histories.size > MAX_DEBUG_HISTORY_THREADS) {
      const oldest = this.histories.keys().next().value;
      if (oldest === undefined) break;
      this.histories.delete(oldest);
    }
  }
  extension(id: string, meta?: ContextInspectorExtensionMeta): ExtensionFactory {
    return (pi) => {
      let pending: ContextRequestView | undefined;
      let previous: Record<string, string> | undefined;
      let latestPromptSources: ContextRequestDebugPromptSourceView[] = [];
      pi.on("before_agent_start", (event) => {
        try {
          // A turn begins: what was kept belongs to the turn before it.
          this.histories.delete(id);
          if (!this.isDebugEnabled()) {
            latestPromptSources = [];
            return undefined;
          }
          const sections = event.systemPromptOptions?.sections ?? {};
          latestPromptSources = Object.entries(sections)
            .filter(([, content]) => typeof content === "string" && content.length > 0)
            .map(([name, content]) => {
              const clean = redactText(content, id, this.customRedact);
              return {
                name,
                chars: content.length,
                preview:
                  clean.length > MAX_DEBUG_PROMPT_PREVIEW_CHARS
                    ? `${clean.slice(0, MAX_DEBUG_PROMPT_PREVIEW_CHARS)}…`
                    : clean,
              };
            });
        } catch {
          latestPromptSources = [];
        }
        return undefined;
      });
      pi.on("before_provider_request", (event, ctx) => {
        try {
          const record = event.payload && typeof event.payload === "object" ? (event.payload as Record<string, unknown>) : {};
          pending = { ...analyzePayload(event.payload), model: ctx.model?.id, requestModel: typeof record.model === "string" ? record.model : undefined, contextWindow: ctx.model?.contextWindow };
          const current = requestFingerprints(event.payload);
          let contextChanges: string[] = [];
          if (previous) {
            const changed = Object.keys(previous).filter((key) => previous![key] !== current[key]);
            const added = Object.keys(current).filter((key) => !(key in previous!));
            pending = { ...pending, changedRequestFields: changed.slice(0, 100) };
            contextChanges = [
              ...changed.map((key) => `modified:${key}`),
              ...added.map((key) => `added:${key}`),
            ].slice(0, 100);
          }
          previous = current;
          if (this.isDebugEnabled()) {
            const registered = pi.getAllTools();
            const allowed = meta?.isAllowed ?? (() => true);
            const allTools = registered.filter(tool => allowed(tool.name));
            const activeSet = new Set(pi.getActiveTools().filter(allowed));
            const deferredTools = allTools
              .filter((tool) => (tool.exposure === "deferred" || tool.exposure === "codemode") && !activeSet.has(tool.name))
              .map((tool) => tool.name);
            const serializedPayload = redactText(safeStringify(event.payload), id, this.customRedact);
            const thinkingLevel = typeof pi.getThinkingLevel === "function" ? pi.getThinkingLevel() : undefined;
            const debug: ContextRequestDebugView = {
              modelParams: extractDebugModelParams(record, thinkingLevel, id, this.customRedact),
              promptSources: latestPromptSources,
              toolSchemas: extractDebugToolSchemas(record, id, this.customRedact),
              capabilityDiscovery: {
                activeTools: [...activeSet],
                deferredTools,
                totalRegistered: registered.length,
                filteredOutCount: meta?.filteredOutCount?.() ?? (registered.length - allTools.length),
              },
              contextChanges,
              payloadPreview:
                serializedPayload.length > MAX_DEBUG_PAYLOAD_CHARS
                  ? `${serializedPayload.slice(0, MAX_DEBUG_PAYLOAD_CHARS)}…`
                  : serializedPayload,
              payloadTruncated: serializedPayload.length > MAX_DEBUG_PAYLOAD_CHARS,
            };
            pending = { ...pending, debug };
            this.remember(id, pending);
          } else {
            this.histories.delete(id);
          }
          this.requests.delete(id);
          this.requests.set(id, pending);
          while (this.requests.size > 64) this.requests.delete(this.requests.keys().next().value!);
        } catch { pending = undefined; }
      });
      pi.on("message_end", event => {
        try {
          if (!pending || this.requests.get(id) !== pending || event.message.role !== "assistant") return;
          const u = event.message.usage;
          const updatedDebug = pending.debug
            ? {
                ...pending.debug,
                executionResult: extractDebugExecutionResult(event.message, id, this.customRedact),
              }
            : undefined;
          if (!u && !updatedDebug) return;
          const finished: ContextRequestView = {
            ...pending,
            responseModel: event.message.model || undefined,
            ...(u ? { usage: { input: u.input, output: u.output, cacheRead: u.cacheRead, cacheWrite: u.cacheWrite } } : {}),
            ...(updatedDebug ? { debug: updatedDebug } : {}),
          };
          this.requests.set(id, finished);
          // The turn's record of this request says what it used and what came back, as `request` does.
          const history = this.histories.get(id);
          if (history && history.at(-1) === pending) history[history.length - 1] = finished;
          pending = undefined;
        } catch { /* observation must not affect execution */ }
      });
    };
  }
}
