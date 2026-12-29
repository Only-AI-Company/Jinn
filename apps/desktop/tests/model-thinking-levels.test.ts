import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { listModelCatalog } from "../src/main/providers/modelCatalog";

/**
 * 输入栏能选哪些思考档位，由 Pi 自己的判断（getSupportedThinkingLevels）决定，不是本仓库
 * 另写的一份谓词——xhigh/max 是 opt-in，模型没有映射时 Pi 会把选中的档位夹掉，清单必须
 * 与引擎逐项一致（2026-12-19 审查发现的错位）。这里用一个模型清单对齐校验钉住该约定。
 */

interface CatalogModel {
  readonly provider: string;
  readonly id: string;
  readonly name: string;
  readonly contextWindow: number;
  readonly maxTokens: number;
  readonly baseUrl: string;
  readonly reasoning: boolean;
  readonly thinkingLevelMap?: Readonly<Record<string, string | null>>;
}

function fakeModel(overrides: Partial<CatalogModel> = {}): CatalogModel {
  return {
    provider: "prov",
    id: "m1",
    name: "Model One",
    contextWindow: 0,
    maxTokens: 0,
    baseUrl: "https://api.example.com",
    reasoning: true,
    ...overrides,
  };
}

function providerManagerStub(models: readonly CatalogModel[]): Parameters<typeof listModelCatalog>[0] {
  return {
    ensureRuntime: async () => ({
      getModels: () => models,
      getProviders: () => [{ id: "prov", name: "Prov" }],
      hasConfiguredAuth: () => true,
    }),
    listEnabledModels: async () => [],
    listDisabledProviders: async () => [],
  } as unknown as Parameters<typeof listModelCatalog>[0];
}

describe("the picker's thinking levels say what the engine will actually run", () => {
  it("each model's levels equal Pi's own supported list, and a model without reasoning offers none", async () => {
    const models: readonly CatalogModel[] = [
      fakeModel({}),
      fakeModel({ id: "mapped", thinkingLevelMap: { minimal: null, low: "low", medium: null, high: "high" } }),
      fakeModel({ id: "noreason", reasoning: false }),
    ];
    const catalog = await listModelCatalog(providerManagerStub(models));
    for (const [index, model] of models.entries()) {
      const summary = catalog[index];
      if (!model.reasoning) {
        expect(summary?.thinkingLevels).toBeUndefined();
        continue;
      }
      expect(summary?.thinkingLevels).toEqual(getSupportedThinkingLevels(model as never));
    }
    // The opt-in rule bites: a reasoning model with no map gets the base five, never xhigh/max
    // (which the engine would clamp away after the user picked them).
    expect(catalog[0]?.thinkingLevels).not.toContain("xhigh");
    expect(catalog[0]?.thinkingLevels).not.toContain("max");
    expect(catalog[0]?.thinkingLevels).toContain("high");
  });
});
