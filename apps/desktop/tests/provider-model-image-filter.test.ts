import { describe, expect, it } from "vitest";
import { createProvider, type AnyModel, type Api, type Model, type Provider } from "@earendil-works/pi-ai";
import { buildBuiltinCatalogOverlayProvider } from "../src/main/providers/providerModelAdapter";
import { isChatConversationModel } from "../src/main/providers/modelCatalog";
import type { StoredModelCatalog } from "../src/main/providers/modelCatalogStore";

/**
 * 生图模型不得作为对话模型出现。根因链（2026-12-23 事故）：内置基线把 image 条目带在
 * `getAllModels()`（带 `type: "image"` 元数据），而 Jinn 的目录存储（ModelConfig）没有 type 列——
 * overlay 重建只读 chat 列表、按无类型形状重建条目，image 模型由此以 chat 形状混入选择器，
 * 回合请求带着 function calling 打到不支持的 API 上。
 */

const CHAT_MODEL: Model<Api> = {
  id: "gemini-2.5-flash",
  name: "Gemini 2.5 Flash",
  api: "google-generative-ai",
  provider: "google",
  baseUrl: "https://generativelanguage.googleapis.com",
  reasoning: true,
  input: ["text", "image"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 1_000_000,
  maxTokens: 8_192,
};

function baselineWith(models: readonly AnyModel[]): Provider {
  return createProvider({
    id: "google",
    name: "Google",
    baseUrl: CHAT_MODEL.baseUrl,
    auth: {
      apiKey: { name: "key", resolve: async () => ({ auth: { apiKey: "k" }, source: "test" }) },
    },
    models,
    api: {
      stream: (_model, _context) => {
        throw new Error("not streamed in this test");
      },
      streamSimple: (_model, _context) => {
        throw new Error("not streamed in this test");
      },
    },
  });
}

function catalogWith(ids: readonly string[]): StoredModelCatalog {
  return {
    fetchedAt: new Date().toISOString(),
    catalogSource: "fetched",
    models: ids.map((id) => ({ id, name: id })),
  };
}

describe("目录 overlay 不把生图模型重铸成对话模型", () => {
  const imageEntry = {
    type: "image" as const,
    id: "gemini-2.5-flash-image",
    name: "Gemini 2.5 Flash Image (Nano Banana)",
    api: "google-generative-ai" as const,
    provider: "google",
    baseUrl: CHAT_MODEL.baseUrl,
    input: ["text" as const],
    output: ["image" as const],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };

  it("基线按类型区分：同步目录里出现 image id 时，overlay 的对话列表不再提供它，且类型元数据原样保留", () => {
    const baseline = baselineWith([CHAT_MODEL, imageEntry]);
    const overlay = buildBuiltinCatalogOverlayProvider(baseline, catalogWith([CHAT_MODEL.id, imageEntry.id]));

    const chatIds = overlay.getModels().map((model) => model.id);
    expect(chatIds).toContain(CHAT_MODEL.id);
    expect(chatIds).not.toContain(imageEntry.id);

    const kept = overlay.getAllModels?.().find((model) => model.id === imageEntry.id);
    expect(kept).toBeDefined();
    expect(isChatConversationModel(kept!)).toBe(false);
  });

  it("modelToConfig 往返不再喂回 chat 形状：overlay 读全类型基线，而不是只有 chat 的 getModels()", () => {
    const baseline = baselineWith([CHAT_MODEL, imageEntry]);
    // 事故路径的实际形状：目录存储（ModelConfig）没有 type 列，往返后只剩无类型的行。
    const stored = [CHAT_MODEL, ...baseline.getAllModels!().filter((model) => !isChatConversationModel(model))].map(
      (model): Model<Api> => ({ ...model }) as Model<Api>,
    );
    const storedCatalog = {
      fetchedAt: new Date().toISOString(),
      catalogSource: "fetched" as const,
      models: stored.map((model) => ({ id: model.id, name: model.name })),
    };
    expect(storedCatalog.models.map((model) => model.id)).toEqual([CHAT_MODEL.id, imageEntry.id]);

    const overlay = buildBuiltinCatalogOverlayProvider(baseline, storedCatalog);
    expect(overlay.getModels().map((model) => model.id)).toEqual([CHAT_MODEL.id]);
  });
});

describe("isChatConversationModel（pi-ai 类型元数据，非 id 猜测）", () => {
  it("chat 条目（含无 type 的旧条目）为 true，image / classifier 条目为 false", () => {
    expect(isChatConversationModel(CHAT_MODEL)).toBe(true);
    expect(isChatConversationModel({ ...CHAT_MODEL })).toBe(true);
    expect(
      isChatConversationModel({
        type: "image",
        id: "img",
        name: "img",
        api: "google-generative-ai",
        provider: "google",
        baseUrl: "",
        input: ["text"],
        output: ["image"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      }),
    ).toBe(false);
  });
});
