import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createProvider,
  type Api,
  type Model,
  type Provider,
  type ProviderStreams,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { googleGenerativeAIApi } from "@earendil-works/pi-ai/api/google-generative-ai.lazy";
import { mistralConversationsApi } from "@earendil-works/pi-ai/api/mistral-conversations.lazy";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import {
  apiStreamsFor,
  buildBuiltinCatalogOverlayProvider,
  configToPiModel,
  wrapHonestLimitStreams,
} from "../src/main/providers/providerModelAdapter";
import type { StoredModelCatalog } from "../src/main/providers/modelCatalogStore";

/**
 * The output cap on the wire, for a model nobody stated the limit of. pi-ai turns "unknown" into a cap of
 * one token before it builds the request, and each wire schema keeps that cap somewhere else. The tests
 * run the real pi-ai request builders against a fetch that only records, so what is asserted is the body
 * as it would have left the app.
 */

interface Captured {
  readonly url: string;
  readonly body: Record<string, unknown>;
}

const captured: Captured[] = [];

afterEach(() => {
  captured.length = 0;
  vi.unstubAllGlobals();
});

function recordRequests(): void {
  captured.length = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      captured.push({ url: String(input), body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> });
      // Refused on purpose: the request is what is being read, not an answer.
      return new Response(JSON.stringify({ error: { message: "recorded" } }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    }),
  );
}

function model(api: Api, maxTokens: number): Model<Api> {
  return configToPiModel(
    { id: "m", name: "m", ...(maxTokens > 0 ? { maxTokens } : {}) },
    "custom",
    api,
    "http://127.0.0.1:1/v1",
  );
}

const context: TranscriptContext = normalizeContext({ messages: [{ role: "user", content: "你好", timestamp: 0 }] });

/** The body of the single request a simple turn sends. */
async function wireBody(api: () => ProviderStreams, subject: Model<Api>): Promise<Record<string, unknown>> {
  recordRequests();
  await wrapHonestLimitStreams(api())
    .streamSimple(subject, context, { apiKey: "test-key" })
    .result();
  expect(captured).toHaveLength(1);
  return captured[0]!.body;
}

describe("The output cap on the wire for a model whose limit is unknown", () => {
  it("is left out for OpenAI completions, Google and Mistral alike", async () => {
    // Without the wrapper this request leaves with `"max_completion_tokens":1`: the field pi-ai's OpenAI
    // completions builder uses, not the older `max_tokens`.
    const openai = await wireBody(openAICompletionsApi, model("openai-completions", 0));
    expect(openai).not.toHaveProperty("max_tokens");
    expect(openai).not.toHaveProperty("max_completion_tokens");

    // Google's two schemas keep their generation settings under `config`, which the SDK sends as
    // `generationConfig`; pi-ai's cap of one token sat there as `maxOutputTokens`.
    const google = await wireBody(googleGenerativeAIApi, model("google-generative-ai", 0));
    expect(google.generationConfig ?? {}).not.toHaveProperty("maxOutputTokens");
    expect(google.generationConfig ?? {}).not.toHaveProperty("max_output_tokens");

    // Mistral names it in camel case in the request pi-ai builds and snake case on the wire.
    expect(await wireBody(mistralConversationsApi, model("mistral-conversations", 0))).not.toHaveProperty("max_tokens");
  });

  it("stays what the model or the caller said when either did", async () => {
    // A model with a stated limit keeps pi-ai's cap derived from it.
    expect(await wireBody(openAICompletionsApi, model("openai-completions", 4096))).toMatchObject({
      max_completion_tokens: 4096,
    });
    expect(await wireBody(googleGenerativeAIApi, model("google-generative-ai", 4096))).toMatchObject({
      generationConfig: { maxOutputTokens: 4096 },
    });

    // A limit asked for by the caller is theirs, never treated as synthetic.
    captured.length = 0;
    recordRequests();
    await wrapHonestLimitStreams(mistralConversationsApi())
      .streamSimple(model("mistral-conversations", 0), context, { apiKey: "test-key", maxTokens: 512 })
      .result();
    expect(captured[0]!.body).toMatchObject({ max_tokens: 512 });
  });

  it("is a wide ceiling for Anthropic only, because that protocol requires the field", async () => {
    // pi-ai would send `"max_tokens":1` here; the field cannot be dropped, so it is widened instead.
    expect(await wireBody(anthropicMessagesApi, model("anthropic-messages", 0))).toMatchObject({ max_tokens: 64_000 });
    expect(await wireBody(anthropicMessagesApi, model("anthropic-messages", 8192))).toMatchObject({ max_tokens: 8192 });
  });

  it("reaches the nested Google setting through whatever stream it arrives on", async () => {
    // Vertex cannot be run here (it needs Google Cloud sign-in), so its request is handed over the way
    // pi-ai builds it: the same `config` object as the Generative Language API.
    const handed: unknown[] = [];
    const vertexShape: ProviderStreams = {
      stream: () => {
        throw new Error("not used");
      },
      streamSimple: (subject, _context, options) => {
        handed.push(
          options?.onPayload?.({ model: subject.id, contents: [], config: { temperature: 0, maxOutputTokens: 1 } }, subject),
        );
        return wrapHonestLimitStreams(googleGenerativeAIApi()).streamSimple(subject, context, options);
      },
    };
    recordRequests();
    await wrapHonestLimitStreams(vertexShape).streamSimple(model("google-vertex", 0), context, { apiKey: "test-key" }).result();
    expect(handed).toEqual([{ model: "m", contents: [], config: { temperature: 0 } }]);
  });
});

describe("What the catalog says about a built-in model", () => {
  const baseline: Provider = createProvider({
    id: "builtin",
    name: "Built-in",
    baseUrl: "https://example.invalid/v1",
    auth: {
      apiKey: {
        name: "Built-in API Key",
        resolve: async ({ credential }) => (credential?.key ? { auth: { apiKey: credential.key }, source: "stored credential" } : undefined),
      },
    },
    models: [
      {
        id: "native-vision",
        name: "Native Vision",
        api: "openai-completions",
        provider: "builtin",
        baseUrl: "https://example.invalid/v1",
        reasoning: false,
        input: ["text", "image"],
        cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0 },
        contextWindow: 200_000,
        maxTokens: 8192,
      },
      {
        id: "native-text",
        name: "Native Text",
        api: "openai-completions",
        provider: "builtin",
        baseUrl: "https://example.invalid/v1",
        reasoning: false,
        input: ["text"],
        cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0 },
        contextWindow: 200_000,
        maxTokens: 8192,
      },
    ],
    api: apiStreamsFor("openai-completions"),
  });

  const overlay = (models: StoredModelCatalog["models"]): Provider =>
    buildBuiltinCatalogOverlayProvider(baseline, {
      fetchedAt: "2026-12-05T00:00:00.000Z",
      catalogSource: "manual",
      models,
    });

  it("decides whether it takes images and what it costs, where it says", () => {
    const provider = overlay([
      // The person declared that a text-only model takes images.
      { id: "native-text", name: "Native Text", input: ["text", "image"] },
      // The person corrected the price of the other one.
      {
        id: "native-vision",
        name: "Native Vision",
        input: ["text", "image"],
        cost: { input: 3, output: 4, cacheRead: 0.5, cacheWrite: 0 },
      },
    ]);
    const models = new Map(provider.getModels().map((entry) => [entry.id, entry]));
    expect(models.get("native-text")).toMatchObject({ input: ["text", "image"] });
    expect(models.get("native-vision")).toMatchObject({
      input: ["text", "image"],
      cost: { input: 3, output: 4, cacheRead: 0.5, cacheWrite: 0 },
    });
  });

  it("falls back to the built-in metadata only where the catalog is silent", () => {
    const provider = overlay([{ id: "native-vision", name: "Renamed" }]);
    expect(provider.getModels().find((entry) => entry.id === "native-vision")).toMatchObject({
      name: "Renamed",
      input: ["text", "image"],
      cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0 },
      contextWindow: 200_000,
      maxTokens: 8192,
    });
  });
});
