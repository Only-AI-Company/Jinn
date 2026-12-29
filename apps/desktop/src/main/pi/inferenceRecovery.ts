import type { AgentSession, SessionEntry } from "@earendil-works/pi-coding-agent";
import type { ModelTier } from "@shared/domain";

/** The hidden custom-message type that carries a model-failover continuation into the transcript. */
export const MODEL_RECOVERY_ENTRY = "jinn_model_fallback";

export type InferenceErrorKind =
  | "rate_limit"
  | "quota"
  | "server_error"
  | "stream_interrupted"
  | "timeout"
  | "bad_request"
  | "context_overflow"
  | "auth"
  | "aborted"
  | "unknown";

export interface InferenceErrorClassification {
  readonly kind: InferenceErrorKind;
  readonly recoverable: boolean;
}

const ABORTED_PATTERN = /\babort(?:ed)?\b|operation aborted|cancelled by (?:the )?user|user cancel(?:led)?|请求已取消/i;
const CONTEXT_OVERFLOW_PATTERN =
  /context[_ ](?:length|window|size)|maximum context|too many tokens|prompt is too long|exceeds? (?:the )?(?:model'?s )?context|input is too long|上下文.{0,6}(?:超|过长|上限)/i;
const AUTH_PATTERN =
  /(?<![a-z0-9])(?:401|403)(?![a-z0-9])|unauthori[sz]ed|forbidden|invalid[_ -]?api[_ -]?key|incorrect api key|authentication failed|api key.{0,20}(?:invalid|not valid)|invalid x-api-key|credentials?.{0,20}(?:expired|invalid|revoked)|密钥.{0,8}(?:无效|失效|错误)/i;
const BAD_REQUEST_PATTERN =
  /(?<![a-z0-9])400(?![a-z0-9])|bad request|invalid[_ ]request|validation (?:failed|error)|invalid parameter|unsupported (?:parameter|value)|malformed|参数.{0,6}(?:错误|无效|不完整)/i;
const QUOTA_PATTERN =
  /insufficient[_ ]?quota|quota (?:exceeded|exhausted|depleted|reached)|exceeded your current quota|usage limit|out of budget|billing|余额不足|额度.{0,6}(?:不足|用尽|耗尽|超限|已满)/i;
const RATE_LIMIT_PATTERN =
  /(?<![a-z0-9])429(?![a-z0-9])|too many requests|rate[_ -]?limit|rate increased too quickly|throttl|请求过于频繁|限流/i;
const TIMEOUT_PATTERN =
  /(?<![a-z0-9])(?:408|504)(?![a-z0-9])|gateway timeout|request timed out|timed? ?out|timeout|deadline exceeded|超时/i;
const SERVER_ERROR_PATTERN =
  /(?<![a-z0-9])(?:500|502|503|520|524|525)(?![a-z0-9])|internal server error|internal[_ ]error|service (?:is )?(?:temporarily )?unavailable|overloaded|server[_ ]busy|high demand|at capacity|bad gateway|provider.{0,20}returned.{0,10}error|"type"\s*:\s*"api_error"|服务暂不可用/i;
const STREAM_INTERRUPTED_PATTERN =
  /stream (?:was )?(?:interrupted|closed|ended)|ended without|finish_reason|stream disconnected|cut short|connection (?:closed|reset|lost)|other side closed|socket hang up|econnreset|econnaborted|econnrefused|etimedout|epipe|enotfound|eai_again|fetch failed|network[_ ]error|http\/?2|premature|before message_stop|unable to forward upstream|upstream.{0,20}failed|connection to the provider was reset|disconnected|连接.{0,6}(?:中断|重置|关闭)|输出中断|断流/i;

/**
 * Separates recoverable supply-side failures (rate limit, quota, 5xx, gateway timeout, stream cut)
 * from errors another model cannot fix (400, context overflow, bad credentials, user abort).
 */
export function classifyInferenceError(
  message: string | undefined,
  options: { readonly aborted?: boolean; readonly stopReason?: string } = {},
): InferenceErrorClassification {
  if (options.aborted || options.stopReason === "aborted") {
    return { kind: "aborted", recoverable: false };
  }
  const text = (message ?? "").trim();
  if (!text) return { kind: "unknown", recoverable: false };
  if (ABORTED_PATTERN.test(text)) return { kind: "aborted", recoverable: false };
  if (CONTEXT_OVERFLOW_PATTERN.test(text)) return { kind: "context_overflow", recoverable: false };
  if (AUTH_PATTERN.test(text)) return { kind: "auth", recoverable: false };
  if (BAD_REQUEST_PATTERN.test(text)) return { kind: "bad_request", recoverable: false };
  if (QUOTA_PATTERN.test(text)) return { kind: "quota", recoverable: true };
  if (RATE_LIMIT_PATTERN.test(text)) return { kind: "rate_limit", recoverable: true };
  if (TIMEOUT_PATTERN.test(text)) return { kind: "timeout", recoverable: true };
  if (SERVER_ERROR_PATTERN.test(text)) return { kind: "server_error", recoverable: true };
  if (STREAM_INTERRUPTED_PATTERN.test(text)) return { kind: "stream_interrupted", recoverable: true };
  return { kind: "unknown", recoverable: false };
}

export function inferenceErrorLabel(kind: InferenceErrorKind): string {
  switch (kind) {
    case "rate_limit":
      return "限流（429）";
    case "quota":
      return "额度耗尽";
    case "server_error":
      return "服务端错误";
    case "stream_interrupted":
      return "连接或输出中断";
    case "timeout":
      return "请求超时";
    case "bad_request":
      return "请求参数错误";
    case "context_overflow":
      return "上下文超限";
    case "auth":
      return "凭据失效";
    case "aborted":
      return "已取消";
    case "unknown":
      return "未知错误";
  }
}

export interface CleanupResult {
  readonly omittedEntryIds: readonly string[];
  readonly omittedToolCallIds: readonly string[];
}

function messageToolCallIds(message: Extract<SessionEntry, { type: "message" }>["message"]): readonly string[] {
  if (message.role !== "assistant" || !Array.isArray(message.content)) return [];
  return message.content.flatMap((block) => (block.type === "toolCall" ? [block.id] : []));
}

/**
 * Removes a failed/partial tail assistant message (and any orphaned results for its tool calls)
 * from model context while leaving the raw JSONL tree append-only. Completed tool results earlier
 * in the turn stay in context, so the continuation model sees them and never replays them.
 */
export function cleanupIncompleteAttempt(session: AgentSession): CleanupResult {
  const branch = session.sessionManager.getBranch();
  // Walk backward past any trailing toolResult messages to locate the preceding assistant message.
  // When an assistant emitted multiple tool calls and failed/aborted after some results landed,
  // the last message in the branch is a toolResult rather than the assistant message itself.
  const trailingToolResults: Extract<SessionEntry, { type: "message" }>[] = [];
  let assistantIndex = -1;
  for (let i = branch.length - 1; i >= 0; i -= 1) {
    const entry = branch[i];
    if (!entry || entry.type !== "message") continue;
    if (entry.message.role === "toolResult") {
      trailingToolResults.unshift(entry);
      continue;
    }
    if (entry.message.role === "assistant") {
      assistantIndex = i;
    }
    break;
  }
  if (assistantIndex < 0) return { omittedEntryIds: [], omittedToolCallIds: [] };
  const lastEntry = branch[assistantIndex];
  if (!lastEntry || lastEntry.type !== "message" || lastEntry.message.role !== "assistant") {
    return { omittedEntryIds: [], omittedToolCallIds: [] };
  }
  const assistant = lastEntry.message;
  const toolCallIds = messageToolCallIds(assistant);
  const matchingResults = trailingToolResults.filter(
    (entry) => entry.message.role === "toolResult" && toolCallIds.includes(entry.message.toolCallId),
  );
  const resultCallIds = new Set(
    matchingResults.flatMap((entry) =>
      entry.message.role === "toolResult" ? [entry.message.toolCallId] : [],
    ),
  );
  const hasUnclosedToolCall = toolCallIds.some((id) => !resultCallIds.has(id));
  const failedTail = assistant.stopReason === "error" || assistant.stopReason === "aborted";
  if (!failedTail && !hasUnclosedToolCall) {
    return { omittedEntryIds: [], omittedToolCallIds: [] };
  }
  const targets: SessionEntry[] = [lastEntry, ...matchingResults];
  const omittedEntryIds: string[] = [];
  for (const target of targets) {
    session.sessionManager.appendContextEdit(target.id, null);
    omittedEntryIds.push(target.id);
  }
  session.refreshContext();
  return { omittedEntryIds, omittedToolCallIds: toolCallIds };
}

export interface RecoveryContinuation {
  readonly fromModelId: string;
  readonly toModelId: string;
  readonly kind: InferenceErrorKind;
  readonly reasonLabel: string;
}

/**
 * What the model is told when a run continues after an interruption. It says what actually
 * happened before the break: with work already done the model must not repeat it, and with none it
 * must not go looking for results that were never there — a generic "continue from existing
 * results" made it audit an empty turn before starting.
 */
export function recoveryContinuationText(continuation: RecoveryContinuation, completedToolCalls: number): string {
  const head = continuation.fromModelId === continuation.toModelId
    ? `上一模型调用（${continuation.fromModelId}）因${continuation.reasonLabel}未完成，系统正在使用原模型继续完成本轮。`
    : `上一模型调用（${continuation.fromModelId}）因${continuation.reasonLabel}未完成，系统已自动切换到备用模型 ${continuation.toModelId} 继续完成本轮。`;
  const state = completedToolCalls > 0
    ? `中断前本轮已完成 ${completedToolCalls} 个工具调用，它们的结果、审批与审计记录都保留在当前会话中。请直接基于已有结果继续，不要重复执行已经完成的工具调用或外发动作；外部操作结果不明确时先只读核验，不得盲目重试。`
    : "中断发生在本轮任何工具调用执行之前：本轮还没有任何结果需要核对，也没有留下半成品，请直接从头完成这条消息。";
  return head + state;
}

export function fallbackNoticeText(input: {
  readonly fromModelId: string;
  readonly toModelId: string;
  readonly reasonLabel: string;
}): string {
  return `已自动切换至备用模型 ${input.toModelId}（原模型 ${input.fromModelId}：${input.reasonLabel}）`;
}

/**
 * The three-part failure message for a recoverable inference failure that could not be continued:
 * what happened, what the person can do, and what stayed safe (draft, history, no replay).
 */
export function modelRecoveryFailureError(input: {
  readonly originalError: string;
  readonly tier: ModelTier;
  readonly allowQualityDowngrade: boolean;
  readonly switches: number;
  readonly hadPolicy: boolean;
  readonly hasCandidates: boolean;
  readonly kind: InferenceErrorKind;
}): string {
  // No tier policy in play: the raw provider error is the whole story, as before.
  if (!input.hadPolicy) return input.originalError;
  if (input.switches === 0 && input.hasCandidates === false && !(input.tier === "critical" && !input.allowQualityDowngrade)) {
    return input.originalError;
  }
  const reason = inferenceErrorLabel(input.kind);
  if (input.tier === "critical" && !input.allowQualityDowngrade) {
    return `${input.originalError}\n\n关键任务档（critical）已禁止自动降级到弱模型，本轮已安全挂起（原因：${reason}）。请等待原模型额度或服务恢复后重试，或到「设置 → 模型服务 → 主脑分档」调整 critical 档配置；你的输入、草稿、对话历史与任务状态完好保留，已完成的工具执行结果不会重放。`;
  }
  if (input.switches > 0) {
    return `${input.originalError}\n\n已自动切换备用模型并重试 ${input.switches} 次，仍未能恢复（原因：${reason}）。请稍后重试，或到「设置 → 模型服务 → 主脑分档」检查备用模型配置；你的输入、草稿与对话历史完好保留，已完成的工具执行结果不会重放。`;
  }
  return `${input.originalError}\n\n当前档位没有可用的备用模型可以接管（原因：${reason}）。请稍后重试，或到「设置 → 模型服务 → 主脑分档」为该档配置备用模型；你的输入、草稿与对话历史完好保留，已完成的工具执行结果不会重放。`;
}
