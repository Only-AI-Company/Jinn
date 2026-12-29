import type { Api, AuthResult, Model, ProviderHeaders } from "@earendil-works/pi-ai";
import type { ApiType, ModelConfig } from "@shared/providers";

export const MODEL_FETCH_TIMEOUT_MS = 15_000;
const MAX_PAGES = 10;
const MAX_MODELS = 5_000;

export const MODEL_FETCH_APIS: ReadonlySet<ApiType> = new Set<ApiType>([
  "openai-completions",
  "openai-responses",
  "openai-codex-responses",
  "anthropic-messages",
  "google-generative-ai",
  "mistral-conversations",
]);

const V1_CATALOG_HOSTS: ReadonlySet<string> = new Set([
  "api.anthropic.com",
  "api.mistral.ai",
  "api.fireworks.ai",
  "api.kimi.com",
  "api.kimi.ai",
  "api.minimax.io",
  "api.minimaxi.com",
  "ai-gateway.vercel.sh",
  "opencode.ai",
]);

const PROVIDER_CATALOG_BASE_URL_OVERRIDES: Readonly<Record<string, string>> = {
  opencode: "https://opencode.ai/zen/v1",
  "opencode-go": "https://opencode.ai/zen/go/v1",
  "openai-codex": "https://chatgpt.com/backend-api/codex",
};

const CODEX_OAUTH_CATALOG_BASE_URL = "https://chatgpt.com/backend-api/codex";
const CODEX_CLIENT_VERSION = "1.0.0";

const CODEX_OAUTH_PROVIDER_IDS: ReadonlySet<string> = new Set([
  "openai",
  "openai-codex",
]);

const BEARER_MODELS_PROVIDER_IDS: ReadonlySet<string> = new Set([
  "fireworks",
  "github-copilot",
  "opencode",
  "opencode-go",
  "openai-codex",
  "vercel-ai-gateway",
  "kimi-coding",
]);

const NON_CHAT_MODEL_TYPES: ReadonlySet<string> = new Set([
  "embedding",
  "embeddings",
  "image",
  "video",
  "audio",
  "speech",
  "transcription",
  "rerank",
  "reranking",
  "realtime",
  "moderation",
]);

export interface RemoteModelTransport {
  readonly api: ApiType;
  readonly baseUrl: string;
}

export interface RemoteModel extends ModelConfig {
  readonly transport?: RemoteModelTransport;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function positiveNum(record: Record<string, unknown>, ...keys: string[]): number | undefined {
  for (const key of keys) {
    const val = record[key];
    if (typeof val === "number" && Number.isFinite(val) && val > 0) return val;
  }
  return undefined;
}

function strField(record: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const val = record[key];
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  return undefined;
}

export function extractChatGptAccountId(accessToken: string | undefined): string | undefined {
  if (!accessToken) return undefined;
  const parts = accessToken.split(".");
  if (parts.length < 2 || !parts[1]) return undefined;
  try {
    const normalized = parts[1].replace(/-/gu, "+").replace(/_/gu, "/");
    const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "=");
    const payload = JSON.parse(Buffer.from(padded, "base64").toString("utf8")) as unknown;
    if (!isRecord(payload)) return undefined;
    const authClaim = payload["https://api.openai.com/auth"];
    if (isRecord(authClaim) && typeof authClaim.chatgpt_account_id === "string" && authClaim.chatgpt_account_id.trim()) {
      return authClaim.chatgpt_account_id.trim();
    }
    if (typeof payload.chatgpt_account_id === "string" && payload.chatgpt_account_id.trim()) {
      return payload.chatgpt_account_id.trim();
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export function resolveProviderCatalogBaseUrl(
  providerId: string,
  providerBaseUrl: string | undefined,
  nativeModels: readonly Model<Api>[],
  authBaseUrl?: string,
  options?: { readonly isOAuth?: boolean },
): string | undefined {
  if (options?.isOAuth && CODEX_OAUTH_PROVIDER_IDS.has(providerId)) {
    return CODEX_OAUTH_CATALOG_BASE_URL;
  }
  const override = PROVIDER_CATALOG_BASE_URL_OVERRIDES[providerId];
  if (override) return override;
  if (authBaseUrl?.trim()) return authBaseUrl.trim();
  if (providerBaseUrl?.trim()) return providerBaseUrl.trim();
  const firstModelBase = nativeModels.find((m) => m.baseUrl?.trim())?.baseUrl?.trim();
  return firstModelBase || undefined;
}

export function modelFetchReason(
  providerId: string,
  api: ApiType,
  baseUrl: string | undefined,
): string | undefined {
  if (!MODEL_FETCH_APIS.has(api)) {
    return `当前接口协议（${api}）暂不支持自动拉取模型列表，请手动添加模型 ID。`;
  }
  if (!baseUrl) {
    return `服务商 ${providerId} 未配置 API 地址（Base URL），请先填写后再同步模型。`;
  }
  return undefined;
}

export function buildModelsEndpoint(providerId: string, api: ApiType, rawBaseUrl: string): string {
  const base = rawBaseUrl.trim().replace(/\/+$/u, "");
  if (base.startsWith(CODEX_OAUTH_CATALOG_BASE_URL)) {
    const target = base.endsWith("/models") ? base : `${base}/models`;
    const u = new URL(target);
    if (!u.searchParams.has("client_version")) {
      u.searchParams.set("client_version", CODEX_CLIENT_VERSION);
    }
    return u.toString();
  }
  if (base.endsWith("/models")) return base;
  if (api === "google-generative-ai") {
    return base.includes("/v1") ? `${base}/models` : `${base}/v1beta/models`;
  }
  let host = "";
  try {
    host = new URL(base).hostname.toLowerCase();
  } catch {
    host = "";
  }
  const hasVersionSegment = /\/v\d+(?:alpha|beta)?$/iu.test(base) || /\/api\/v\d+$/iu.test(base);
  if (!hasVersionSegment && (V1_CATALOG_HOSTS.has(host) || providerId === "anthropic")) {
    return `${base}/v1/models`;
  }
  return `${base}/models`;
}

function mapGatewayApiKey(key: string): ApiType | undefined {
  if (key === "chat-completions") return "openai-completions";
  if (key === "responses") return "openai-responses";
  if (key === "messages") return "anthropic-messages";
  if (key === "generate-content") return "google-generative-ai";
  return undefined;
}

function parseRemoteModelTransport(raw: Record<string, unknown>): RemoteModelTransport | undefined {
  const apiMap = isRecord(raw.api) ? raw.api : undefined;
  if (!apiMap) return undefined;
  const keys: string[] = [];
  if (typeof raw.recommended_api === "string" && raw.recommended_api.trim()) {
    keys.push(raw.recommended_api.trim());
  }
  for (const fallback of ["chat-completions", "responses", "messages", "generate-content"]) {
    if (!keys.includes(fallback)) keys.push(fallback);
  }
  for (const key of keys) {
    const mapped = mapGatewayApiKey(key);
    const entry = apiMap[key];
    const url = typeof entry === "string" ? entry : isRecord(entry) ? strField(entry, "url", "base_url", "baseUrl") : undefined;
    if (mapped && url) {
      const cleaned = mapped === "anthropic-messages" ? url.trim().replace(/\/+$/u, "").replace(/\/v\d+$/iu, "") : url.trim().replace(/\/+$/u, "");
      return { api: mapped, baseUrl: cleaned };
    }
  }
  return undefined;
}

/**
 * What the service says a model takes, in the shapes the known catalogs use: OpenRouter writes
 * `architecture.input_modalities`, some gateways a top-level `input` or `input_modalities`. Only
 * `text` and `image` are read; a service that says nothing leaves it unsaid.
 */
function parseRemoteModelInput(raw: Record<string, unknown>): ("text" | "image")[] | undefined {
  const holders = [raw.architecture, raw];
  for (const holder of holders) {
    if (!isRecord(holder)) continue;
    const list = holder.input_modalities ?? holder.input;
    if (!Array.isArray(list)) continue;
    const input = list.filter((item): item is "text" | "image" => item === "text" || item === "image");
    if (input.length > 0) return input;
  }
  return undefined;
}

function parseRemoteModelItem(raw: unknown): RemoteModel | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.visibility === "string" && raw.visibility.toLowerCase() === "hide") return null;
  const rawId = strField(raw, "id", "slug", "name");
  if (!rawId) return null;
  const id = rawId.startsWith("models/") ? rawId.slice("models/".length) : rawId;
  const rawType = strField(raw, "type", "mode", "object_type")?.toLowerCase();
  if (rawType && NON_CHAT_MODEL_TYPES.has(rawType)) return null;

  const displayName = strField(raw, "display_name", "displayName", "name") ?? id;
  const name = displayName.startsWith("models/") ? id : displayName;
  const contextWindow = positiveNum(
    raw,
    "context_window",
    "contextWindow",
    "context_length",
    "inputTokenLimit",
    "max_input_tokens",
  );
  const maxTokens = positiveNum(
    raw,
    "max_output_tokens",
    "maxOutputTokens",
    "max_tokens",
    "outputTokenLimit",
  );
  const hasReasoningLevels =
    Array.isArray(raw.supported_reasoning_levels) && raw.supported_reasoning_levels.length > 0;
  const reasoning =
    typeof raw.reasoning === "boolean"
      ? raw.reasoning
      : hasReasoningLevels
        ? true
        : undefined;
  const transport = parseRemoteModelTransport(raw);
  const input = parseRemoteModelInput(raw);

  return {
    id,
    name,
    ...(reasoning !== undefined ? { reasoning } : {}),
    ...(input ? { input } : {}),
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    ...(transport ? { transport } : {}),
  };
}

function buildAuthHeaders(input: {
  readonly providerId: string;
  readonly api: ApiType;
  readonly baseUrl: string;
  readonly providerHeaders?: ProviderHeaders;
  readonly resolvedAuth?: AuthResult;
  readonly isOAuth?: boolean;
  readonly accountId?: string;
}): Record<string, string> {
  const headers: Record<string, string> = { Accept: "application/json" };
  for (const [k, v] of Object.entries(input.providerHeaders ?? {})) {
    if (typeof v === "string") headers[k] = v;
  }
  for (const [k, v] of Object.entries(input.resolvedAuth?.auth.headers ?? {})) {
    if (typeof v === "string") headers[k] = v;
  }
  const apiKey = input.resolvedAuth?.auth.apiKey;
  const isOAuth = input.isOAuth === true || input.resolvedAuth?.source === "OAuth";
  if (apiKey) {
    const isAnthropicOAuth = apiKey.includes("sk-ant-oat") || isOAuth;
    if (input.api === "anthropic-messages" && !BEARER_MODELS_PROVIDER_IDS.has(input.providerId) && !isAnthropicOAuth) {
      headers["x-api-key"] = apiKey;
      headers["anthropic-version"] = headers["anthropic-version"] ?? "2023-06-01";
    } else if (input.api === "google-generative-ai") {
      headers["x-goog-api-key"] = apiKey;
    } else if (!headers.Authorization && !headers.authorization) {
      headers.Authorization = `Bearer ${apiKey}`;
    }
    if (input.api === "anthropic-messages" && isAnthropicOAuth) {
      headers["anthropic-version"] = headers["anthropic-version"] ?? "2023-06-01";
      headers["anthropic-beta"] = headers["anthropic-beta"] ?? "oauth-2025-04-20";
    }
  }
  if (isOAuth && input.baseUrl.startsWith(CODEX_OAUTH_CATALOG_BASE_URL)) {
    const accountId = input.accountId ?? extractChatGptAccountId(apiKey);
    if (accountId && !headers["ChatGPT-Account-Id"] && !headers["chatgpt-account-id"]) {
      headers["ChatGPT-Account-Id"] = accountId;
    }
    if (!headers.originator) headers.originator = "codex_cli_rs";
    if (!headers["User-Agent"] && !headers["user-agent"]) {
      headers["User-Agent"] = `codex_cli_rs/${CODEX_CLIENT_VERSION}`;
    }
  }
  return headers;
}

export async function fetchRemoteModels(input: {
  readonly providerId: string;
  readonly api: ApiType;
  readonly baseUrl: string;
  readonly providerHeaders?: ProviderHeaders;
  readonly resolvedAuth?: AuthResult;
  readonly isOAuth?: boolean;
  readonly accountId?: string;
}): Promise<RemoteModel[]> {
  const endpoint = buildModelsEndpoint(input.providerId, input.api, input.baseUrl);
  const headers = buildAuthHeaders(input);
  const collected = new Map<string, RemoteModel>();
  let nextUrl: string | null = endpoint;
  let page = 0;

  while (nextUrl && page < MAX_PAGES && collected.size < MAX_MODELS) {
    page += 1;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), MODEL_FETCH_TIMEOUT_MS);
    try {
      const response = await fetch(nextUrl, { method: "GET", headers, signal: controller.signal });
      if (!response.ok) {
        const snippet = (await response.text().catch(() => "")).slice(0, 200);
        throw new Error(`HTTP ${response.status}（${response.statusText || "请求失败"}）${snippet ? `：${snippet}` : ""}`);
      }
      const payload = (await response.json()) as unknown;
      const list = Array.isArray(payload)
        ? payload
        : isRecord(payload) && Array.isArray(payload.data)
          ? payload.data
          : isRecord(payload) && Array.isArray(payload.models)
            ? payload.models
            : [];
      for (const item of list) {
        const parsed = parseRemoteModelItem(item);
        if (parsed && !collected.has(parsed.id)) {
          collected.set(parsed.id, parsed);
        }
      }

      if (isRecord(payload) && payload.has_more === true && typeof payload.last_id === "string" && payload.last_id) {
        const u = new URL(endpoint);
        u.searchParams.set("after_id", payload.last_id);
        nextUrl = u.toString();
      } else if (isRecord(payload) && typeof payload.nextPageToken === "string" && payload.nextPageToken) {
        const u = new URL(endpoint);
        u.searchParams.set("pageToken", payload.nextPageToken);
        nextUrl = u.toString();
      } else {
        nextUrl = null;
      }
    } finally {
      clearTimeout(timer);
    }
  }

  return Array.from(collected.values());
}

export function mergeRemoteModels(
  previousModels: readonly ModelConfig[],
  baselineModels: readonly ModelConfig[],
  remoteModels: readonly RemoteModel[],
): ModelConfig[] {
  const prevMap = new Map(previousModels.map((m) => [m.id, m]));
  const baseMap = new Map(baselineModels.map((m) => [m.id, m]));
  return remoteModels.map((remote) => {
    const prev = prevMap.get(remote.id);
    const base = baseMap.get(remote.id);
    return {
      id: remote.id,
      name: remote.name || prev?.name || base?.name || remote.id,
      reasoning: remote.reasoning ?? prev?.reasoning ?? base?.reasoning,
      input: remote.input ?? prev?.input ?? base?.input,
      contextWindow: remote.contextWindow ?? prev?.contextWindow ?? base?.contextWindow,
      maxTokens: remote.maxTokens ?? prev?.maxTokens ?? base?.maxTokens,
      cost: remote.cost ?? prev?.cost ?? base?.cost,
    };
  });
}
