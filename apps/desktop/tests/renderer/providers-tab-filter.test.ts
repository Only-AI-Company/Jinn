import { describe, expect, it } from "vitest";
import type { ProviderListItem } from "@shared/providers";
import { isMyProvider } from "@/pages/settings/ProvidersTab";
import { partitionProviders, resolveInitialProviderId } from "@/pages/settings/providerOrdering";

/** 「我的服务」= 这台应用现在真的能调用的服务商，登录完成即刻算数。 */

function provider(patch: Partial<ProviderListItem>): ProviderListItem {
  return {
    id: "p",
    name: "P",
    source: "builtin",
    api: "openai-completions",
    authMode: "api-key",
    supportsApiKey: true,
    hasApiKey: false,
    modelCount: 10,
    enabledModelCount: 0,
    modelCatalog: { source: "dependency", refreshable: false },
    ...patch,
  };
}

describe("我的服务列表的归属规则", () => {
  it("刚完成订阅登录的服务商立刻算数：不用先启用任何模型，也不用往底下翻", () => {
    expect(isMyProvider(provider({ hasApiKey: true }))).toBe(true);
  });

  it("配了 API Key 或免密钥可用的服务商算数", () => {
    expect(isMyProvider(provider({ hasApiKey: true, enabledModelCount: 0 }))).toBe(true);
    expect(isMyProvider(provider({ authMode: "none", hasApiKey: true }))).toBe(true);
  });

  it("自定义添加的服务商算数", () => {
    expect(isMyProvider(provider({ source: "user", hasApiKey: false }))).toBe(true);
  });

  it("有模型被勾选启用的服务商算数", () => {
    expect(isMyProvider(provider({ hasApiKey: false, enabledModelCount: 3 }))).toBe(true);
  });

  it("什么都没配的纯内置目录项不算数：留在下面的内置目录里", () => {
    expect(isMyProvider(provider({}))).toBe(false);
    expect(isMyProvider(provider({ modelCount: 0 }))).toBe(false);
  });
});

describe("左栏供应商分组排序与初始选中", () => {
  const list: readonly ProviderListItem[] = [
    provider({ id: "openai", name: "OpenAI", hasApiKey: false }),
    provider({ id: "anthropic", name: "Anthropic", hasApiKey: true, enabled: false, enabledModelCount: 2 }),
    provider({ id: "openrouter", name: "OpenRouter", hasApiKey: true, enabled: true, enabledModelCount: 5 }),
    provider({ id: "custom-gw", name: "My Gateway", source: "user", hasApiKey: true, enabled: true, enabledModelCount: 1 }),
  ];

  it("已启用置顶，已停用紧随其后，未配置落在底部", () => {
    const res = partitionProviders(list, { query: "", onlyEnabled: false });
    expect(res.enabled.map((p) => p.id)).toEqual(["custom-gw", "openrouter"]);
    expect(res.disabled.map((p) => p.id)).toEqual(["anthropic"]);
    expect(res.unconfigured.map((p) => p.id)).toEqual(["openai"]);
    expect(res.totalMatched).toBe(4);
  });

  it("仅看已启用模式只返回已启用分组", () => {
    const res = partitionProviders(list, { query: "", onlyEnabled: true });
    expect(res.enabled.map((p) => p.id)).toEqual(["custom-gw", "openrouter"]);
    expect(res.disabled).toEqual([]);
    expect(res.unconfigured).toEqual([]);
    expect(res.totalMatched).toBe(2);
  });

  it("搜索词按名称与 ID 跨分组过滤", () => {
    const res = partitionProviders(list, { query: "anthro", onlyEnabled: false });
    expect(res.enabled).toEqual([]);
    expect(res.disabled.map((p) => p.id)).toEqual(["anthropic"]);
    expect(res.unconfigured).toEqual([]);
  });

  it("初始选中优先资源聚焦，其次当前默认模型，再其次首个已启用", () => {
    expect(
      resolveInitialProviderId(list, { focusedProviderId: "openai", activeModelProviderId: "openrouter" }),
    ).toBe("openai");
    expect(
      resolveInitialProviderId(list, { focusedProviderId: null, activeModelProviderId: "anthropic" }),
    ).toBe("anthropic");
    expect(
      resolveInitialProviderId(list, { focusedProviderId: null, activeModelProviderId: null }),
    ).toBe("custom-gw");
  });
});
