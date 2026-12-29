import { describe, expect, it } from "vitest";
import type { ModelSelection } from "@shared/domain";
import type { ModelSummary } from "@shared/ipc";
import { isModelOffered, offeredModels } from "@/components/domains/ModelSelectPill";

/** What the model pickers may list once a provider can be switched off. */

function model(provider: string, modelId: string, patch: Partial<ModelSummary> = {}): ModelSummary {
  return { provider, providerName: provider, modelId, name: modelId, hasAuth: true, enabled: true, isLoopback: false, ...patch };
}

const pick = (provider: string, modelId: string): ModelSelection => ({ provider, modelId });
const ids = (models: readonly ModelSummary[]): string[] => models.map((m) => `${m.provider}/${m.modelId}`);

const ON_A = model("a", "a1");
const ON_B = model("b", "b1");
const OFF_C1 = model("c", "c1", { providerEnabled: false });
const OFF_C2 = model("c", "c2", { providerEnabled: false });
const OFF_D = model("d", "d1", { providerEnabled: false });

describe("模型选择器的可选规则：停用的服务商不列出，正在使用的模型除外", () => {
  it("停用服务商的模型不列出，其余照旧", () => {
    expect(ids(offeredModels([ON_A, OFF_C1, ON_B, OFF_C2]))).toEqual(["a/a1", "b/b1"]);
  });

  it("正在使用的模型留着：它所属的服务商停用后，对话既不报错也不丢模型", () => {
    const models = [ON_A, ON_B, OFF_C1, OFF_C2];
    const inUse = pick("c", "c1");

    expect(isModelOffered(models, inUse)).toBe(true);
    expect(ids(offeredModels(models, inUse))).toEqual(["a/a1", "b/b1", "c/c1"]);
  });

  it("换到别的模型之后，已停用服务商的模型才真正从列表里消失", () => {
    const models = [ON_A, ON_B, OFF_C1];
    expect(ids(offeredModels(models, pick("c", "c1")))).toEqual(["a/a1", "b/b1", "c/c1"]);
    expect(ids(offeredModels(models, pick("b", "b1")))).toEqual(["a/a1", "b/b1"]);
    expect(ids(offeredModels(models))).toEqual(["a/a1", "b/b1"]);
    expect(isModelOffered(models, null)).toBe(false);
  });

  it("所有服务商都停用时列表为空；正在使用的那一个仍留着", () => {
    const models = [OFF_C1, OFF_C2, OFF_D];
    expect(offeredModels(models)).toEqual([]);
    expect(offeredModels(models, null)).toEqual([]);
    expect(ids(offeredModels(models, pick("d", "d1")))).toEqual(["d/d1"]);
  });

  it("没有 enabled 字段的老数据视为启用", () => {
    expect(ids(offeredModels([ON_A, ON_B]))).toEqual(["a/a1", "b/b1"]);
  });

  it("没有任何模型被勾选时的候补列表，同样跳过停用的服务商", () => {
    const noneEnabled = [model("a", "a1", { enabled: false }), OFF_C1, model("b", "b1", { enabled: false })];
    expect(ids(offeredModels(noneEnabled))).toEqual(["a/a1", "b/b1"]);
  });

  it("没配密钥的模型照旧不进候补列表", () => {
    const noneEnabled = [model("a", "a1", { enabled: false, hasAuth: false }), OFF_C1];
    expect(offeredModels(noneEnabled)).toEqual([]);
  });
});
