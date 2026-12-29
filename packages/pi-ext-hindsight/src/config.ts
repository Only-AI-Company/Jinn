import type {
  ExtensionConfigAction,
  ExtensionConfigField,
  ExtensionConfigFieldOption,
  JinnHostBridge,
} from "../../host-sdk/src/index";

/** Package identifier used for cursors, Keychain namespace, and Settings UI registration. */
export const EXTENSION_ID = "@jinn/pi-ext-hindsight";

/** Keychain secret slot of the language model's key (stored under `ext:@jinn/pi-ext-hindsight` by Host). */
export const API_KEY_SECRET_NAME = "apiKey";

/**
 * Keychain secret slot of the embedding model's key, apart from the language model's. The two models
 * may come from different companies, and one company's key is never handed to another's.
 */
export const EMBEDDINGS_API_KEY_SECRET_NAME = "embeddingsApiKey";

const SECRET_FIELDS: readonly (readonly [formKey: string, secretName: string])[] = [
  ["apiKey", API_KEY_SECRET_NAME],
  ["embeddingsApiKey", EMBEDDINGS_API_KEY_SECRET_NAME],
];

/**
 * What a fresh install gets. Nothing is on: the package is something the person chooses, and an
 * automatic write sends what was said to wherever the service is. Each switch is theirs to turn on
 * once they have read where that is.
 */
export const DEFAULT_HINDSIGHT_CONFIG: HindsightConfig = {
  enabled: false,
  baseUrl: "http://127.0.0.1:8899",
  bankId: "jinn-main",
  llmProvider: "gemini",
  llmModel: "gemini-3.1-flash-lite",
  reflectModel: "",
  consolidationModel: "",
  reasoningEffort: "low",
  embeddingsProvider: "google",
  embeddingsModel: "gemini-embedding-001",
  rerankerProvider: "rrf",
  autoInject: false,
  autoRetain: false,
  autoRetainScope: "personal",
  minRecallScore: 0.35,
  // No path of one machine's own: the service is found where the person says it is.
  binaryPath: "",
};

export type HindsightRetainScope = "personal" | "work_summary";

export interface HindsightConfig {
  readonly enabled: boolean;
  readonly baseUrl: string;
  readonly bankId: string;
  readonly llmProvider: string;
  readonly llmModel: string;
  readonly reflectModel: string;
  readonly consolidationModel: string;
  readonly reasoningEffort: string;
  readonly embeddingsProvider: string;
  readonly embeddingsModel: string;
  readonly rerankerProvider: string;
  readonly autoInject: boolean;
  readonly autoRetain: boolean;
  /** `personal`: only the person's own words and a clean answer; `work_summary`: also authorized work summaries, kept as model inference. */
  readonly autoRetainScope: HindsightRetainScope;
  readonly minRecallScore: number;
  readonly binaryPath: string;
}

export type HindsightConfigBridge = Pick<JinnHostBridge, "cursors" | "secrets">;

const CURSOR_PREFIX = "config:";

/** The language models the local service can be started with. The service's own names; `gemini` is Google's. */
export const LLM_PROVIDER_OPTIONS: readonly ExtensionConfigFieldOption[] = [
  { value: "gemini", label: "Google Gemini" },
  { value: "openai", label: "OpenAI" },
  { value: "anthropic", label: "Anthropic" },
  { value: "groq", label: "Groq" },
  { value: "ollama", label: "Ollama (本地)" },
];

/** The embedding models the local service can be started with. Here Google's is named `google`. */
export const EMBEDDINGS_PROVIDER_OPTIONS: readonly ExtensionConfigFieldOption[] = [
  { value: "google", label: "Google Gemini Embeddings" },
  { value: "openai", label: "OpenAI Embeddings" },
  { value: "local", label: "Local (sentence-transformers)" },
  { value: "onnx", label: "ONNX (本地轻量)" },
];

export const HINDSIGHT_CONFIG_FIELDS: readonly ExtensionConfigField[] = [
  {
    key: "enabled",
    label: "启用 Hindsight 语义记忆",
    type: "boolean",
    description: "开启后允许工具调用以及按需自动召回/写入记忆；关闭后完全静默。启用后，对话文本会发送到下方填写的服务地址；即使服务在本机运行，Gemini 等提取/向量模型服务仍可能收到发送的内容，请确认后再开启。",
  },
  {
    key: "baseUrl",
    label: "服务地址 (Endpoint)",
    type: "text",
    placeholder: DEFAULT_HINDSIGHT_CONFIG.baseUrl,
    description: "本地或远端 Hindsight API 地址，例如 http://127.0.0.1:8899。自动召回的提问与自动写入的对话文本都会发送到该地址，请只在信任的地址上开启。",
  },
  {
    key: "bankId",
    label: "记忆库 ID (Bank ID)",
    type: "text",
    placeholder: DEFAULT_HINDSIGHT_CONFIG.bankId,
    description: "当前 Jinn 实例使用的 Hindsight Bank 标识。",
  },
  {
    key: "llmProvider",
    label: "LLM 供应商",
    type: "select",
    options: LLM_PROVIDER_OPTIONS,
    description: "启动本地 Hindsight 服务时使用的默认 LLM 供应商。",
  },
  {
    key: "llmModel",
    label: "主 LLM 模型（手动填写）",
    type: "text",
    placeholder: DEFAULT_HINDSIGHT_CONFIG.llmModel,
    description: "用于事实抽取与默认推理的模型名（如 gemini-3.1-flash-lite、gemini-3.8-flash、gpt-4.1-mini）。",
  },
  {
    key: "reflectModel",
    label: "Reflect / 心智模型专用 LLM（可选）",
    type: "text",
    placeholder: "留空则沿用主 LLM 模型",
    description: "仅覆盖深度反思 (reflect) 与心智模型刷新使用的模型，可单独配更强模型。",
  },
  {
    key: "consolidationModel",
    label: "Consolidation 归并专用 LLM（可选）",
    type: "text",
    placeholder: "留空则沿用主 LLM 模型",
    description: "仅覆盖后台记忆归并与冲突演化使用的模型。",
  },
  {
    key: "reasoningEffort",
    label: "思考深度 (Reasoning Effort)",
    type: "select",
    options: [
      { value: "none", label: "none（关闭思考，最省 Token）" },
      { value: "low", label: "low（推荐：平衡质量与成本）" },
      { value: "medium", label: "medium" },
      { value: "high", label: "high" },
    ],
    description: "控制支持思考模式的模型在记忆处理时的推理预算。",
  },
  {
    key: "embeddingsProvider",
    label: "向量模型供应商",
    type: "select",
    options: EMBEDDINGS_PROVIDER_OPTIONS,
    description: "用于语义向量化与相似度检索的 Embedding 供应商。与 LLM 不是同一家时，需要单独填写向量模型 API Key。",
  },
  {
    key: "embeddingsModel",
    label: "向量模型名（手动填写）",
    type: "text",
    placeholder: DEFAULT_HINDSIGHT_CONFIG.embeddingsModel,
    description: "例如 gemini-embedding-001 或 text-embedding-3-small；本地与 ONNX 向量填模型名或路径。",
  },
  {
    key: "rerankerProvider",
    label: "重排器 (Reranker)",
    type: "select",
    options: [
      { value: "rrf", label: "RRF（零模型开销，推荐）" },
      { value: "local", label: "Local Cross-Encoder" },
      { value: "none", label: "关闭" },
    ],
    description: "多路召回结果融合方式；slim 环境推荐 RRF。",
  },
  {
    key: "apiKey",
    label: "LLM 模型 API Key（存系统钥匙串）",
    type: "secret",
    secretName: API_KEY_SECRET_NAME,
    placeholder: "输入新的 API Key（留空保持已存密钥不变）",
    description: "仅写入 macOS Keychain，绝不落盘明文；启动本地服务时通过进程环境变量注入。向量模型与 LLM 同属一家（Google 或 OpenAI）时共用这一把 Key；不是同一家时不会复用，请单独填写向量模型 API Key。",
  },
  {
    key: "embeddingsApiKey",
    label: "向量模型 API Key（存系统钥匙串，可选）",
    type: "secret",
    secretName: EMBEDDINGS_API_KEY_SECRET_NAME,
    placeholder: "向量模型与 LLM 不是同一家时填写（留空保持已存密钥不变）",
    description: "LLM 与向量模型不是同一家时（例如 Anthropic / Groq 的 LLM 配 Google 或 OpenAI 的向量）必须单独填写：LLM 的 Key 不会交给另一家。本地与 ONNX 向量不需要。",
  },
  {
    key: "autoInject",
    label: "对话前自动召回相关记忆",
    type: "boolean",
    description: "每次提问前，把提问正文（不含附件与外部材料）发送到服务地址，取回当前范围内的心智模型与高分记忆片段放入上下文；服务离线时跳过。自动写入关闭时，这一步仍会发送提问。",
  },
  {
    key: "autoRetain",
    label: "对话结束后自动写入",
    type: "boolean",
    description: "默认关闭。开启后，结束的有效轮次会经脱敏后暂存并分批发送到服务地址抽取事实，按单一权威范围（goal / project / global）打标签。外部材料先剥离、凭据疑似内容不写入、遗忘或撤回的轮次不写入；定时/委派与助手推断保留来源标记。",
  },
  {
    key: "autoRetainScope",
    label: "自动学习范围",
    type: "select",
    options: [
      { value: "personal", label: "仅本人对话（默认）" },
      { value: "work_summary", label: "含授权工作摘要（含定时/委派、工作结果及外部材料后的答复）" },
    ],
    description: "默认仅同步本人对话中的安全文本与未接触外部材料的答复；定时任务、伙伴委派与工作执行结果只在选择含工作摘要后同步，附会话来源并标为模型推断，不冒充本人原话、规则或已验证结果。",
  },
  {
    key: "minRecallScore",
    label: "Recall 最低相关度阈值 (0~1)",
    type: "text",
    placeholder: String(DEFAULT_HINDSIGHT_CONFIG.minRecallScore),
    description: "低于该分数的召回条目将被过滤，服务没有给出分数的条目同样会被过滤，避免无关记忆污染上下文。",
  },
  {
    key: "binaryPath",
    label: "本地 hindsight-api 可执行路径",
    type: "text",
    placeholder: "填写本机 hindsight-api 可执行文件的完整路径（支持 ~/ 前缀）",
    description: "点击「启动本地服务」时运行的 hindsight-api 路径（支持 ~/ 前缀）。不会预填任何路径，请填写本机已安装服务的可执行文件。",
  },
];

export const HINDSIGHT_CONFIG_ACTIONS: readonly ExtensionConfigAction[] = [
  {
    id: "sync_now",
    label: "立即同步",
    description: "立即提交待同步内容、核验在途批次，并用服务现有接口重试明确失败的批次；旧目的地的待同步项不会被转发到新库。",
    variant: "secondary",
  },
  {
    id: "test_connection",
    label: "测试连接",
    description: "只读检查：确认服务可达，并读取当前 Bank 的统计。不会创建记忆库，也不会修改任何内容。",
    variant: "secondary",
  },
  {
    id: "start_service",
    label: "启动本地服务",
    description: "先保存当前表单与新输入的 API Key，再启动本地 hindsight-api。已保存的密钥无需重复输入。",
    variant: "default",
  },
  {
    id: "stop_service",
    label: "停止本地服务",
    description: "停止由本插件启动的本地 hindsight-api 进程。",
    variant: "destructive",
  },
  {
    id: "refresh_mental_models",
    label: "刷新心智模型",
    description: "立即触发当前 Bank 下所有 Mental Models 重新汇总。",
    variant: "secondary",
  },
];

function parseBool(raw: string | undefined, fallback: boolean): boolean {
  if (raw === "true") return true;
  if (raw === "false") return false;
  return fallback;
}

function parseRetainScope(raw: string | undefined, fallback: HindsightRetainScope): HindsightRetainScope {
  if (raw === "personal" || raw === "work_summary") return raw;
  return fallback;
}

function parseScore(raw: string | undefined, fallback: number): number {
  if (raw === undefined) return fallback;
  const parsed = Number.parseFloat(raw.trim());
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) return fallback;
  return parsed;
}

function normalizeUrl(raw: string | undefined, fallback: string): string {
  const trimmed = raw?.trim();
  if (!trimmed) return fallback;
  return trimmed.replace(/\/+$/u, "");
}

function textOrDefault(raw: string | undefined, fallback: string): string {
  const trimmed = raw?.trim();
  return trimmed ? trimmed : fallback;
}

function optionalText(raw: string | undefined, fallback: string): string {
  if (raw === undefined) return fallback;
  return raw.trim();
}

const STRING_KEYS: readonly (keyof HindsightConfig)[] = [
  "enabled",
  "baseUrl",
  "bankId",
  "llmProvider",
  "llmModel",
  "reflectModel",
  "consolidationModel",
  "reasoningEffort",
  "embeddingsProvider",
  "embeddingsModel",
  "rerankerProvider",
  "autoInject",
  "autoRetain",
  "autoRetainScope",
  "minRecallScore",
  "binaryPath",
];

/** Reads persisted Hindsight configuration from host cursors with sensible defaults. */
export async function readHindsightConfig(bridge: Pick<JinnHostBridge, "cursors">): Promise<HindsightConfig> {
  const records = await Promise.all(
    STRING_KEYS.map((key) => bridge.cursors.get(EXTENSION_ID, `${CURSOR_PREFIX}${key}`)),
  );
  const raw = new Map<string, string | undefined>();
  STRING_KEYS.forEach((key, index) => {
    raw.set(key, records[index]?.cursorValue);
  });

  return {
    enabled: parseBool(raw.get("enabled"), DEFAULT_HINDSIGHT_CONFIG.enabled),
    baseUrl: normalizeUrl(raw.get("baseUrl"), DEFAULT_HINDSIGHT_CONFIG.baseUrl),
    bankId: textOrDefault(raw.get("bankId"), DEFAULT_HINDSIGHT_CONFIG.bankId),
    llmProvider: textOrDefault(raw.get("llmProvider"), DEFAULT_HINDSIGHT_CONFIG.llmProvider),
    llmModel: textOrDefault(raw.get("llmModel"), DEFAULT_HINDSIGHT_CONFIG.llmModel),
    reflectModel: optionalText(raw.get("reflectModel"), DEFAULT_HINDSIGHT_CONFIG.reflectModel),
    consolidationModel: optionalText(raw.get("consolidationModel"), DEFAULT_HINDSIGHT_CONFIG.consolidationModel),
    reasoningEffort: textOrDefault(raw.get("reasoningEffort"), DEFAULT_HINDSIGHT_CONFIG.reasoningEffort),
    embeddingsProvider: textOrDefault(raw.get("embeddingsProvider"), DEFAULT_HINDSIGHT_CONFIG.embeddingsProvider),
    embeddingsModel: textOrDefault(raw.get("embeddingsModel"), DEFAULT_HINDSIGHT_CONFIG.embeddingsModel),
    rerankerProvider: textOrDefault(raw.get("rerankerProvider"), DEFAULT_HINDSIGHT_CONFIG.rerankerProvider),
    autoInject: parseBool(raw.get("autoInject"), DEFAULT_HINDSIGHT_CONFIG.autoInject),
    autoRetain: parseBool(raw.get("autoRetain"), DEFAULT_HINDSIGHT_CONFIG.autoRetain),
    autoRetainScope: parseRetainScope(raw.get("autoRetainScope"), DEFAULT_HINDSIGHT_CONFIG.autoRetainScope),
    minRecallScore: parseScore(raw.get("minRecallScore"), DEFAULT_HINDSIGHT_CONFIG.minRecallScore),
    binaryPath: textOrDefault(raw.get("binaryPath"), DEFAULT_HINDSIGHT_CONFIG.binaryPath),
  };
}

/**
 * Reads the current persisted configuration when a config cursor exists; a direct caller with no
 * persisted config gets its fallback. Used by the sync loop to re-check authorization before every
 * new submit/retry request, never trusting a config object captured earlier.
 */
export async function readEffectiveHindsightConfig(
  bridge: Pick<JinnHostBridge, "cursors">,
  fallback: HindsightConfig,
): Promise<HindsightConfig> {
  const anchors = await Promise.all(
    ["enabled", "autoRetain", "autoRetainScope", "baseUrl", "bankId"].map((key) =>
      bridge.cursors.get(EXTENSION_ID, `${CURSOR_PREFIX}${key}`),
    ),
  );
  if (anchors.every((record) => record === null)) return fallback;
  return readHindsightConfig(bridge);
}

/** Converts HindsightConfig to Settings UI field values (never includes secret values). */
export function configToFormValues(config: HindsightConfig): Readonly<Record<string, string | boolean>> {
  return {
    enabled: config.enabled,
    baseUrl: config.baseUrl,
    bankId: config.bankId,
    llmProvider: config.llmProvider,
    llmModel: config.llmModel,
    reflectModel: config.reflectModel,
    consolidationModel: config.consolidationModel,
    reasoningEffort: config.reasoningEffort,
    embeddingsProvider: config.embeddingsProvider,
    embeddingsModel: config.embeddingsModel,
    rerankerProvider: config.rerankerProvider,
    autoInject: config.autoInject,
    autoRetain: config.autoRetain,
    autoRetainScope: config.autoRetainScope,
    minRecallScore: String(config.minRecallScore),
    binaryPath: config.binaryPath,
  };
}

/** Persists updated Hindsight settings; a non-empty secret is saved to its own Keychain slot and nowhere else. */
export async function saveHindsightConfig(
  bridge: HindsightConfigBridge,
  values: Readonly<Record<string, string | boolean>>,
): Promise<{ readonly config: HindsightConfig; readonly secretUpdated: boolean }> {
  const current = await readHindsightConfig(bridge);

  const str = (key: string): string | undefined => (typeof values[key] === "string" ? values[key] : undefined);
  const bool = (key: string, fallback: boolean): boolean =>
    typeof values[key] === "boolean" ? values[key] : fallback;

  const next: HindsightConfig = {
    enabled: bool("enabled", current.enabled),
    baseUrl: normalizeUrl(str("baseUrl"), current.baseUrl),
    bankId: textOrDefault(str("bankId"), current.bankId),
    llmProvider: textOrDefault(str("llmProvider"), current.llmProvider),
    llmModel: textOrDefault(str("llmModel"), current.llmModel),
    reflectModel: str("reflectModel") !== undefined ? (str("reflectModel") ?? "").trim() : current.reflectModel,
    consolidationModel:
      str("consolidationModel") !== undefined
        ? (str("consolidationModel") ?? "").trim()
        : current.consolidationModel,
    reasoningEffort: textOrDefault(str("reasoningEffort"), current.reasoningEffort),
    embeddingsProvider: textOrDefault(str("embeddingsProvider"), current.embeddingsProvider),
    embeddingsModel: textOrDefault(str("embeddingsModel"), current.embeddingsModel),
    rerankerProvider: textOrDefault(str("rerankerProvider"), current.rerankerProvider),
    autoInject: bool("autoInject", current.autoInject),
    autoRetain: bool("autoRetain", current.autoRetain),
    autoRetainScope: parseRetainScope(str("autoRetainScope"), current.autoRetainScope),
    minRecallScore: parseScore(str("minRecallScore"), current.minRecallScore),
    binaryPath: textOrDefault(str("binaryPath"), current.binaryPath),
  };

  const entries: readonly [keyof HindsightConfig, string][] = [
    ["enabled", String(next.enabled)],
    ["baseUrl", next.baseUrl],
    ["bankId", next.bankId],
    ["llmProvider", next.llmProvider],
    ["llmModel", next.llmModel],
    ["reflectModel", next.reflectModel],
    ["consolidationModel", next.consolidationModel],
    ["reasoningEffort", next.reasoningEffort],
    ["embeddingsProvider", next.embeddingsProvider],
    ["embeddingsModel", next.embeddingsModel],
    ["rerankerProvider", next.rerankerProvider],
    ["autoInject", String(next.autoInject)],
    ["autoRetain", String(next.autoRetain)],
    ["autoRetainScope", next.autoRetainScope],
    ["minRecallScore", String(next.minRecallScore)],
    ["binaryPath", next.binaryPath],
  ];

  // Save credentials first; never report success for a failed vault write.
  let secretUpdated = false;
  for (const [formKey, secretName] of SECRET_FIELDS) {
    const value = str(formKey)?.trim();
    if (!value) continue;
    await bridge.secrets.set(secretName, value);
    if (await bridge.secrets.get(secretName) !== value) throw new Error("凭据写入后验证失败");
    secretUpdated = true;
  }

  await Promise.all(entries.map(([key, value]) => bridge.cursors.set(EXTENSION_ID, `${CURSOR_PREFIX}${key}`, value)));
  return { config: next, secretUpdated };
}

/** Keys of the secret fields that have a value in Keychain. A stored value is never read out for this. */
export async function listConfiguredSecretKeys(bridge: Pick<JinnHostBridge, "secrets">): Promise<readonly string[]> {
  const configured = await Promise.all(
    SECRET_FIELDS.map(async ([formKey, secretName]) => ((await bridge.secrets.get(secretName))?.trim().length ? formKey : null)),
  );
  return configured.filter((key): key is string => key !== null);
}
