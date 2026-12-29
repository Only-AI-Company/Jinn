import {
  createProvider,
  type AnyModel,
  type Api,
  type Model,
  type Provider,
  type ProviderHeaders,
  type ProviderStreams,
  type SimpleStreamOptions,
  type StreamOptions,
  isModelType,
} from "@earendil-works/pi-ai";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { azureOpenAIResponsesApi } from "@earendil-works/pi-ai/api/azure-openai-responses.lazy";
import { googleGenerativeAIApi } from "@earendil-works/pi-ai/api/google-generative-ai.lazy";
import { googleVertexApi } from "@earendil-works/pi-ai/api/google-vertex.lazy";
import { mistralConversationsApi } from "@earendil-works/pi-ai/api/mistral-conversations.lazy";
import { openAICodexResponsesApi } from "@earendil-works/pi-ai/api/openai-codex-responses.lazy";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import type { ApiType, ModelConfig } from "@shared/providers";
import type { StoredModelCatalog } from "./modelCatalogStore";
import type { StoredProvider } from "./userProviderStore";

/**
 * Only Anthropic's Messages wire schema strictly mandates a positive `max_tokens` field.
 * For all other APIs (OpenAI Completions/Responses, Google, Mistral), omitting `max_tokens`
 * lets the provider apply the model's real native output ceiling with zero synthetic cap.
 */
const ANTHROPIC_UNKNOWN_MAX_TOKENS_TRANSPORT = 64_000;

/** Local loopback gateways (e.g. a Magpie router on `127.0.0.1` / `localhost`) get per-thread tracing headers. */
const LOOPBACK_BASE_URL = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::|\/|$)/i;

export interface ModelRequestTracingContext {
  /** The Jinn thread the Pi session belongs to; sent as `X-Magpie-Session`. */
  readonly threadId: string;
  /** The active model tier for the turn, when known; sent as `X-Magpie-Tier`. */
  readonly tier?: string;
}

export type ModelTracingResolver = (sessionId: string | undefined) => ModelRequestTracingContext | undefined;

export function isLoopbackGatewayBaseUrl(baseUrl: string | undefined): boolean {
  return Boolean(baseUrl && LOOPBACK_BASE_URL.test(baseUrl));
}

function tracedOptions(
  model: Model<Api>,
  options: StreamOptions | undefined,
  fallbackBaseUrl: string | undefined,
  resolveTracing: ModelTracingResolver | undefined,
): StreamOptions | undefined {
  if (!resolveTracing) return options;
  if (!isLoopbackGatewayBaseUrl(model.baseUrl || fallbackBaseUrl)) return options;
  const context = resolveTracing(typeof options?.sessionId === "string" ? options.sessionId : undefined);
  if (!context) return options;
  const headers: ProviderHeaders = { ...(options?.headers ?? {}), "X-Magpie-Session": context.threadId };
  if (context.tier) headers["X-Magpie-Tier"] = context.tier;
  return { ...(options ?? {}), headers };
}

/**
 * Adds `X-Magpie-Session` / `X-Magpie-Tier` to requests that leave for a local loopback gateway, so
 * the gateway can trace routing and usage per conversation. The resolver maps the Pi session id to
 * the Jinn thread (and the active tier); requests with no resolved thread keep their headers as-is.
 */
export function withMagpieTracingStreams(
  streams: ProviderStreams,
  fallbackBaseUrl: string | undefined,
  resolveTracing: ModelTracingResolver | undefined,
): ProviderStreams {
  return {
    stream: (model, context, options) => streams.stream(model, context, tracedOptions(model, options, fallbackBaseUrl, resolveTracing)),
    streamSimple: (model, context, options) => {
      const traced = tracedOptions(model, options, fallbackBaseUrl, resolveTracing);
      return streams.streamSimple(model, context, traced as SimpleStreamOptions | undefined);
    },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function costToPi(cost: ModelConfig["cost"]): Model<Api>["cost"] {
  return {
    input: cost?.input ?? 0,
    output: cost?.output ?? 0,
    cacheRead: cost?.cacheRead ?? 0,
    cacheWrite: cost?.cacheWrite ?? 0,
  };
}

export function apiStreamsFor(api: ApiType): ProviderStreams {
  switch (api) {
    case "anthropic-messages":
      return anthropicMessagesApi();
    case "openai-completions":
      return openAICompletionsApi();
    case "openai-responses":
      return openAIResponsesApi();
    case "azure-openai-responses":
      return azureOpenAIResponsesApi();
    case "openai-codex-responses":
      return openAICodexResponsesApi();
    case "google-generative-ai":
      return googleGenerativeAIApi();
    case "google-vertex":
      return googleVertexApi();
    case "mistral-conversations":
      return mistralConversationsApi();
    default:
      throw new Error(`暂不支持自定义协议类型：${api}`);
  }
}

export function keylessStreams(streams: ProviderStreams): ProviderStreams {
  const stripAuth = (headers?: Record<string, string | null>): Record<string, string | null> => ({
    ...Object.fromEntries(
      Object.entries(headers ?? {}).filter(
        ([k]) => !["authorization", "x-api-key", "api-key"].includes(k.toLowerCase()),
      ),
    ),
    Authorization: null,
    "x-api-key": null,
    "api-key": null,
  });
  return {
    stream: (model, context, options) =>
      streams.stream(model, context, {
        ...options,
        apiKey: "jinn-keyless-sentinel",
        headers: stripAuth(options?.headers),
      }),
    streamSimple: (model, context, options) =>
      streams.streamSimple(model, context, {
        ...options,
        apiKey: "jinn-keyless-sentinel",
        headers: stripAuth(options?.headers),
      }),
  };
}

/**
 * Prevents synthetic low `max_tokens` caps from poisoning models whose metadata is unknown (`maxTokens <= 0`).
 * - OpenAI/Google/Mistral: strips the output-cap field when neither the model nor the caller supplied an
 *   explicit cap. Each wire schema keeps it somewhere else: OpenAI and Codex at the top of the payload
 *   (`max_tokens` / `max_completion_tokens` / `max_output_tokens`), Mistral at the top (`maxTokens`), and
 *   both Google schemas under `config` (`maxOutputTokens`), which is where pi-ai spreads its generation
 *   settings. Left in place, that field says "1" for a model nobody stated the limit of.
 * - Anthropic Messages: supplies a generous non-truncating transport ceiling only because the protocol requires the field.
 */
export function wrapHonestLimitStreams(streams: ProviderStreams): ProviderStreams {
  const stripSyntheticPayloadCap = (
    payload: unknown,
    model: Model<Api>,
    explicitMaxTokens: number | undefined,
    prevOnPayload?: (payload: unknown, model: Model<Api>) => unknown,
  ): unknown => {
    let next = payload;
    if (
      model.maxTokens <= 0 &&
      explicitMaxTokens === undefined &&
      model.api !== "anthropic-messages" &&
      isRecord(next)
    ) {
      const cloned = { ...next };
      delete cloned.max_tokens;
      delete cloned.max_completion_tokens;
      delete cloned.max_output_tokens;
      delete cloned.maxTokens;
      const config = cloned.config;
      if (isRecord(config)) {
        const withoutCap = { ...config };
        delete withoutCap.maxOutputTokens;
        cloned.config = withoutCap;
      }
      next = cloned;
    }
    return prevOnPayload ? prevOnPayload(next, model) : next;
  };

  const adjustModelForWire = (model: Model<Api>): Model<Api> => {
    if (model.maxTokens <= 0 && model.api === "anthropic-messages") {
      return { ...model, maxTokens: ANTHROPIC_UNKNOWN_MAX_TOKENS_TRANSPORT };
    }
    return model;
  };

  return {
    stream: (model, context, options) => {
      const wireModel = adjustModelForWire(model);
      return streams.stream(wireModel, context, {
        ...options,
        onPayload: (payload, m) => stripSyntheticPayloadCap(payload, model, options?.maxTokens, options?.onPayload),
      });
    },
    streamSimple: (model, context, options) => {
      const wireModel = adjustModelForWire(model);
      return streams.streamSimple(wireModel, context, {
        ...options,
        onPayload: (payload, m) => stripSyntheticPayloadCap(payload, model, options?.maxTokens, options?.onPayload),
      });
    },
  };
}

export function modelToConfig(model: Model<Api>): ModelConfig {
  return {
    id: model.id,
    name: model.name,
    reasoning: model.reasoning,
    input: [...model.input],
    ...(model.contextWindow > 0 ? { contextWindow: model.contextWindow } : {}),
    ...(model.maxTokens > 0 ? { maxTokens: model.maxTokens } : {}),
    cost: {
      input: model.cost.input,
      output: model.cost.output,
      cacheRead: model.cost.cacheRead,
      cacheWrite: model.cost.cacheWrite,
    },
  };
}

/**
 * Converts stored `ModelConfig` to a Pi `Model<Api>` WITHOUT injecting fake 128000 / 8192 defaults.
 * Unknown limits remain `0` (Pi's native sentinel meaning "unverified / unknown"), handled cleanly
 * by `AgentSession._exceedsCompactionThreshold` and `wrapHonestLimitStreams`.
 */
export function configToPiModel(
  cfg: ModelConfig,
  providerId: string,
  api: Api,
  baseUrl?: string,
): Model<Api> {
  return {
    id: cfg.id,
    name: cfg.name || cfg.id,
    api,
    provider: providerId,
    baseUrl: baseUrl ?? "",
    reasoning: cfg.reasoning ?? false,
    input: cfg.input ? [...cfg.input] : ["text"],
    cost: costToPi(cfg.cost),
    contextWindow: cfg.contextWindow && cfg.contextWindow > 0 ? cfg.contextWindow : 0,
    maxTokens: cfg.maxTokens && cfg.maxTokens > 0 ? cfg.maxTokens : 0,
  };
}

export function buildCustomProvider(stored: StoredProvider, resolveTracing?: ModelTracingResolver): Provider {
  const baseStreams = apiStreamsFor(stored.api);
  const authAdjusted =
    stored.authMode === "none" && (stored.api === "openai-completions" || stored.api === "openai-responses")
      ? keylessStreams(baseStreams)
      : baseStreams;
  const streams = wrapHonestLimitStreams(withMagpieTracingStreams(authAdjusted, stored.baseUrl, resolveTracing));

  return createProvider({
    id: stored.id,
    name: stored.name,
    baseUrl: stored.baseUrl,
    auth: {
      apiKey:
        stored.authMode === "none"
          ? {
              name: `${stored.name}（免密钥）`,
              check: async () => ({ source: "免密钥本地服务", type: "api_key" as const }),
              resolve: async () => ({ auth: {}, source: "免密钥本地服务" }),
            }
          : {
              name: `${stored.name} API Key`,
              resolve: async ({ credential }) => {
                if (credential?.key) {
                  return { auth: { apiKey: credential.key }, env: credential.env, source: "stored credential" };
                }
                return undefined;
              },
            },
    },
    models: stored.models.map((m) => configToPiModel(m, stored.id, stored.api, stored.baseUrl)),
    api: streams,
  });
}

export function buildBuiltinCatalogOverlayProvider(
  baseline: Provider,
  catalog: StoredModelCatalog,
  resolveTracing?: ModelTracingResolver,
): Provider {
  // Every type the baseline knows, not only chat: a synced id that the baseline itself carries as an
  // image model (models.dev's `type: "image"`) keeps that type here. Jinn's stored catalog has no
  // type column — rebuilding from `getModels()` (chat only) alone would re-shape such an entry into
  // a typeless chat model the picker offers and a chat request then fails on the provider.
  const nativeModels = baseline.getModels();
  const nativeById = new Map((baseline.getAllModels?.() ?? nativeModels).map((m) => [m.id, m]));
  const defaultApi = (nativeModels[0]?.api ?? "openai-completions") as ApiType;
  const defaultBaseUrl = baseline.baseUrl ?? nativeModels[0]?.baseUrl ?? "";

  const effectiveModels: AnyModel[] = catalog.models.map((cfg) => {
    const native = nativeById.get(cfg.id);
    if (native) {
      // The baseline's own type wins over the catalog's typeless shape: an image (or classifier)
      // entry stays what it is, so pi-ai keeps it out of `getModels()` and the picker.
      if (!isModelType(native, "chat")) return native;
      // What Jinn's catalog says wins wherever it says something, the built-in metadata where it is
      // silent. That includes whether the model takes images (a declaration the service did not make,
      // kept in the catalog) and its cost: both used to be dropped here, so declaring either changed
      // nothing for a built-in model.
      return {
        ...native,
        name: cfg.name || native.name,
        input: cfg.input && cfg.input.length > 0 ? [...cfg.input] : native.input,
        contextWindow: cfg.contextWindow && cfg.contextWindow > 0 ? cfg.contextWindow : native.contextWindow,
        maxTokens: cfg.maxTokens && cfg.maxTokens > 0 ? cfg.maxTokens : native.maxTokens,
        reasoning: cfg.reasoning ?? native.reasoning,
        cost: cfg.cost ? costToPi(cfg.cost) : native.cost,
      };
    }
    const transport = catalog.modelTransports?.[cfg.id];
    return configToPiModel(cfg, baseline.id, transport?.api ?? defaultApi, transport?.baseUrl ?? defaultBaseUrl);
  });

  if (catalog.catalogSource === "manual") {
    const seen = new Set(effectiveModels.map((m) => m.id));
    for (const native of nativeModels) {
      if (!seen.has(native.id)) effectiveModels.push(native);
    }
  }

  const fallbackStreams = new Map<ApiType, ProviderStreams>();
  const baselineApis = new Set(nativeModels.map((m) => m.api));
  const wrappedBaseline = wrapHonestLimitStreams(baseline);

  const pickTarget = (model: Model<Api>): ProviderStreams => {
    if (baselineApis.has(model.api)) return wrappedBaseline;
    const api = model.api as ApiType;
    let stream = fallbackStreams.get(api);
    if (!stream) {
      stream = wrapHonestLimitStreams(apiStreamsFor(api));
      fallbackStreams.set(api, stream);
    }
    return stream;
  };

  const tracedApi = withMagpieTracingStreams(
    {
      stream: (model, context, options) => pickTarget(model).stream(model, context, options),
      streamSimple: (model, context, options) => pickTarget(model).streamSimple(model, context, options),
    },
    baseline.baseUrl,
    resolveTracing,
  );

  return createProvider({
    id: baseline.id,
    name: baseline.name,
    baseUrl: baseline.baseUrl,
    headers: baseline.headers,
    auth: baseline.auth,
    models: effectiveModels,
    api: tracedApi,
  });
}
