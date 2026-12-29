/**
 * A failed turn in the words the reader needs. The raw error is whatever the model service or the
 * engine said — often English, often a stack trace's first line — so the card leads with what
 * happened and what to do, and keeps the raw text as the detail.
 */

export interface TurnFailure {
  /** What happened, in one line. */
  readonly title: string;
  /** What to do next. */
  readonly advice: string;
  /** Sending the same message again can plausibly succeed (a network blip, a rate limit, a busy service). */
  readonly retryable: boolean;
  /** The raw error, trimmed; `undefined` when nothing was reported. */
  readonly detail: string | undefined;
}

const DETAIL_MAX_CHARS = 240;

type Category = { readonly pattern: RegExp; readonly title: string; readonly advice: string; readonly retryable: boolean };

/** First match wins, so the specific causes come before the general ones. */
const CATEGORIES: readonly Category[] = [
  {
    pattern: /尚未选择模型|没有可用模型|no model selected/i,
    title: "还没有选择模型",
    advice: "在输入框下方选一个模型，再发一次。",
    retryable: false,
  },
  {
    pattern: /context (length|window|size)|too many tokens|exceeds? the context|上下文/i,
    title: "内容超出了这个模型一次能读的长度",
    advice: "缩短这条指令，或新开一个对话再发。",
    retryable: false,
  },
  {
    pattern: /\b40[13]\b|unauthori[sz]ed|forbidden|api.?key|invalid.?key|authentication|密钥/i,
    title: "模型服务拒绝了这次请求",
    advice: "到设置里检查这个服务的 API Key，或换一个已配置的模型。",
    retryable: false,
  },
  {
    pattern: /\b429\b|rate.?limit|too many requests|quota|insufficient.?balance|额度|余额|限流/i,
    title: "模型服务限流，或额度不足",
    advice: "限流时稍等片刻再发；额度不足时到服务商处查看。",
    retryable: true,
  },
  {
    pattern: /timed? ?out|timeout|ETIMEDOUT|超时/i,
    title: "模型服务响应超时",
    advice: "多为网络波动，重发通常即可恢复。",
    retryable: true,
  },
  {
    pattern: /ECONN|ENOTFOUND|EAI_AGAIN|fetch failed|socket hang up|network|service unavailable|overloaded|\b5\d\d\b|连接/i,
    title: "连接模型服务失败",
    advice: "检查网络或服务地址后重发；持续出现可以换一个模型。",
    retryable: true,
  },
];

const UNKNOWN: TurnFailure = {
  title: "模型调用失败",
  advice: "可以调整指令后重发；如果再次出现，下面的具体信息能帮助判断原因。",
  retryable: false,
  detail: undefined,
};

export function describeTurnFailure(rawError: string | undefined): TurnFailure {
  const raw = rawError?.trim() ?? "";
  const { title, advice, retryable } = CATEGORIES.find((candidate) => candidate.pattern.test(raw)) ?? UNKNOWN;
  return {
    title,
    advice,
    retryable,
    detail: raw ? (raw.length > DETAIL_MAX_CHARS ? `${raw.slice(0, DETAIL_MAX_CHARS)}…` : raw) : undefined,
  };
}
