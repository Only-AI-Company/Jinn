import { describe, expect, it } from "vitest";
import type { ManagedExtensionInfo } from "@shared/domain";
import { formatExtensionDisplayName, formatExtensionNameString } from "@/lib/labels";
import {
  EXTENSION_SOURCE_BADGES,
  EXTENSION_SOURCE_FILTERS,
  countExtensionSources,
  extensionSourceGroup,
  filterPluginRows,
  listPluginRows,
  matchesListQuery,
  mcpAddressOf,
  mcpServerSearchTexts,
  resolveExtensionSourceFilter,
} from "@/pages/settings/extensionFilters";

/**
 * The listing below is shaped like what a fresh profile really reports (2026-12-15): an extension is
 * keyed by its package directory, an official plugin that is not installed is on disk but not
 * configured, and what the person added themselves comes as a package or as a single file.
 */
const PACKAGES = "/repo/packages";
const HOME = "/tmp/jinn-acceptance/home";

function extension(overrides: Partial<ManagedExtensionInfo> & Pick<ManagedExtensionInfo, "id" | "name" | "sourceKind">): ManagedExtensionInfo {
  return {
    enabled: true,
    configured: true,
    locked: false,
    version: null,
    tools: [],
    skills: [],
    status: "ready",
    errorMessage: null,
    ...overrides,
  };
}

const optional = (shortName: string, installed = true): ManagedExtensionInfo =>
  extension({
    id: `${PACKAGES}/${shortName}`,
    name: `@jinn/${shortName}`,
    sourceKind: "official-optional",
    configured: installed,
    enabled: installed,
    status: installed ? "ready" : "disabled",
    description: `Official plugin ${shortName}`,
  });
const builtin = (shortName: string): ManagedExtensionInfo =>
  extension({ id: `${PACKAGES}/${shortName}`, name: `@jinn/${shortName}`, sourceKind: "jinn-builtin" });
const community = (name: string, overrides: Partial<ManagedExtensionInfo> = {}): ManagedExtensionInfo =>
  extension({ id: `npm:${name}`, name, sourceKind: "community-package", ...overrides });
const local = (file: string): ManagedExtensionInfo =>
  extension({ id: `${HOME}/.jinn/extensions/${file}`, name: file, sourceKind: "local-extension", description: "本地扩展文件" });

/** Listed out of the page's reading order on purpose: the page puts the groups in its own order. */
const listing: readonly ManagedExtensionInfo[] = [
  builtin("pi-ext-safety"),
  community("broken-one", { enabled: false, status: "error", errorKind: "install", errorMessage: "安装失败：404" }),
  optional("pi-ext-hindsight", false),
  builtin("pi-ext-inbox"),
  local("acceptance-local.ts"),
  optional("pi-ext-gmail"),
  optional("pi-ext-office-docs", false),
  // A server is configured on its own page; it is in the same listing and must not show up here.
  extension({ id: "mcp:e6-crm", name: "e6-crm", sourceKind: "mcp-server" }),
];
const rows: readonly ManagedExtensionInfo[] = listPluginRows(listing);

const ids = (listed: readonly ManagedExtensionInfo[]): string[] => listed.map((ext) => ext.id);
const idOf = (name: string): string => listing.find((ext) => ext.name === name)?.id ?? "";
const nothingUpdating = (): boolean => false;

describe("扩展按来源分组", () => {
  it("三种来源各归各位；MCP 服务不属于这张列表", () => {
    expect(extensionSourceGroup(optional("pi-ext-gmail"))).toBe("optional");
    expect(extensionSourceGroup(optional("pi-ext-gmail", false))).toBe("optional");
    expect(extensionSourceGroup(builtin("pi-ext-inbox"))).toBe("builtin");
    expect(extensionSourceGroup(community("some-package"))).toBe("external");
    expect(extensionSourceGroup(local("a.ts"))).toBe("external");
    expect(extensionSourceGroup(extension({ id: "mcp:x", name: "x", sourceKind: "mcp-server" }))).toBeNull();
  });

  it("筛选顺序：全部、可选扩展、独立扩展、内置", () => {
    expect(EXTENSION_SOURCE_FILTERS.map(({ value, label }) => [value, label])).toEqual([
      ["all", "全部"],
      ["optional", "可选扩展"],
      ["external", "独立扩展"],
      ["builtin", "内置"],
    ]);
  });

  it("行上的来源徽标与筛选说的是同一套词", () => {
    expect(EXTENSION_SOURCE_BADGES).toEqual({
      "official-optional": "可选扩展",
      "jinn-builtin": "内置",
      "community-package": "社区包",
      "local-extension": "本地扩展",
      "mcp-server": "MCP 服务",
    });
  });
});

describe("列表里有哪些扩展、按什么顺序", () => {
  it("装了的都在，随应用提供而没装的也在；按「可选 → 独立 → 内置」排，组内保持清单原顺序", () => {
    expect(ids(rows)).toEqual([
      idOf("@jinn/pi-ext-hindsight"),
      idOf("@jinn/pi-ext-gmail"),
      idOf("@jinn/pi-ext-office-docs"),
      idOf("broken-one"),
      idOf("acceptance-local.ts"),
      idOf("@jinn/pi-ext-safety"),
      idOf("@jinn/pi-ext-inbox"),
    ]);
  });

  it("MCP 服务不列进来", () => {
    expect(ids(rows)).not.toContain("mcp:e6-crm");
  });

  it("除官方可选插件外，没写进配置的不列：它什么都没加载，没有可停用或可移除的东西", () => {
    const stray = [extension({ id: "npm:never-added", name: "never-added", sourceKind: "community-package", configured: false, enabled: false })];
    expect(listPluginRows(stray)).toEqual([]);
  });

  it("不改清单本身", () => {
    const before = listing.map((ext) => ext.id).join("|");
    listPluginRows(listing);
    expect(listing.map((ext) => ext.id).join("|")).toBe(before);
  });
});

describe("来源筛选的数量与回退", () => {
  it("数量按来源数，全部是总数", () => {
    expect(countExtensionSources(rows)).toEqual({ all: 7, optional: 3, external: 2, builtin: 2 });
    expect(countExtensionSources([])).toEqual({ all: 0, optional: 0, external: 0, builtin: 0 });
  });

  it("「独立扩展」只在还有这类扩展时提供：最后一个被移除后，筛选回到全部", () => {
    const counts = countExtensionSources(rows);
    expect(resolveExtensionSourceFilter("external", counts)).toBe("external");
    expect(resolveExtensionSourceFilter("external", { ...counts, external: 0 })).toBe("all");
  });

  it("其余筛选为空也保留选中", () => {
    const none = { all: 0, optional: 0, external: 0, builtin: 0 };
    expect(resolveExtensionSourceFilter("optional", none)).toBe("optional");
    expect(resolveExtensionSourceFilter("builtin", none)).toBe("builtin");
    expect(resolveExtensionSourceFilter("all", none)).toBe("all");
  });
});

describe("来源、状态与搜索一起收窄", () => {
  const show = (
    source: Parameters<typeof filterPluginRows>[1],
    status: Parameters<typeof filterPluginRows>[2] = "all",
    query = "",
    hasUpdate: (id: string) => boolean = nothingUpdating,
  ): string[] => ids(filterPluginRows(rows, source, status, query, hasUpdate));

  it.each([
    ["all", ["@jinn/pi-ext-hindsight", "@jinn/pi-ext-gmail", "@jinn/pi-ext-office-docs", "broken-one", "acceptance-local.ts", "@jinn/pi-ext-safety", "@jinn/pi-ext-inbox"]],
    ["optional", ["@jinn/pi-ext-hindsight", "@jinn/pi-ext-gmail", "@jinn/pi-ext-office-docs"]],
    ["external", ["broken-one", "acceptance-local.ts"]],
    ["builtin", ["@jinn/pi-ext-safety", "@jinn/pi-ext-inbox"]],
  ] as const)("来源「%s」只留这一类，可安装的和已装的可选扩展在一起", (source, expected) => {
    expect(show(source)).toEqual(expected.map(idOf));
  });

  it("已启用 / 已停用", () => {
    expect(show("all", "enabled")).toEqual([idOf("@jinn/pi-ext-gmail"), idOf("acceptance-local.ts"), idOf("@jinn/pi-ext-safety"), idOf("@jinn/pi-ext-inbox")]);
    expect(show("all", "disabled")).toEqual([idOf("broken-one")]);
  });

  it("有问题：安装失败的那一个", () => {
    expect(show("all", "error")).toEqual([idOf("broken-one")]);
  });

  it("有更新：只算检查更新时报了新版本的", () => {
    expect(show("all", "update")).toEqual([]);
    expect(show("all", "update", "", (id) => id === idOf("broken-one"))).toEqual([idOf("broken-one")]);
  });

  it("没安装的可选扩展既不算已启用也不算已停用：只在「全部」下列出", () => {
    expect(show("optional", "disabled")).toEqual([]);
    expect(show("optional", "enabled")).toEqual([idOf("@jinn/pi-ext-gmail")]);
  });

  it("搜索看名称、包地址和描述：不分大小写，首尾空白不算", () => {
    expect(show("all", "all", "GMAIL")).toEqual([idOf("@jinn/pi-ext-gmail")]);
    expect(show("all", "all", "  acceptance  ")).toEqual([idOf("acceptance-local.ts")]);
    // The description, and the package address the row does not spell out.
    expect(show("all", "all", "plugin pi-ext-hindsight")).toEqual([idOf("@jinn/pi-ext-hindsight")]);
    expect(show("all", "all", `${PACKAGES}/pi-ext-office-docs`)).toEqual([idOf("@jinn/pi-ext-office-docs")]);
    expect(show("all", "all", "本地扩展")).toEqual([idOf("acceptance-local.ts")]);
  });

  it("来源、状态和搜索可以同时生效", () => {
    expect(show("external", "disabled", "broken")).toEqual([idOf("broken-one")]);
    expect(show("builtin", "disabled", "inbox")).toEqual([]);
    expect(show("optional", "all", "gmail")).toEqual([idOf("@jinn/pi-ext-gmail")]);
  });

  it("筛选不改清单本身", () => {
    const before = rows.length;
    filterPluginRows(rows, "builtin", "enabled", "a", nothingUpdating);
    expect(rows).toHaveLength(before);
  });
});

describe("列表搜索的匹配规则", () => {
  it("空搜索什么都匹配；空的字段不算匹配也不报错", () => {
    expect(matchesListQuery("", ["anything"])).toBe(true);
    expect(matchesListQuery("   ", [null, undefined])).toBe(true);
    expect(matchesListQuery("key", [null, undefined, ""])).toBe(false);
    expect(matchesListQuery("KEY", ["api-key"])).toBe(true);
  });
});

describe("MCP 页的搜索", () => {
  it("地址：远程地址优先，否则是命令加上参数；什么都没有就是空", () => {
    expect(mcpAddressOf({ url: "https://mcp.example.com/mcp", command: "ignored" })).toBe("https://mcp.example.com/mcp");
    expect(mcpAddressOf({ command: "npx", args: ["-y", "some-package"] })).toBe("npx -y some-package");
    expect(mcpAddressOf({ command: "node", args: [] })).toBe("node");
    expect(mcpAddressOf(undefined)).toBe("");
  });

  it("一个服务按名称、地址和说明找得到", () => {
    const texts = mcpServerSearchTexts("local-index", { command: "node", args: ["/opt/index/server.mjs"], description: "本机的资料索引", enabled: true });
    expect(matchesListQuery("INDEX", texts)).toBe(true);
    expect(matchesListQuery("server.mjs", texts)).toBe(true);
    expect(matchesListQuery("资料", texts)).toBe(true);
    expect(matchesListQuery("tavily", texts)).toBe(false);
    expect(mcpServerSearchTexts("bare", undefined)).toEqual(["bare", "", undefined]);
  });
});

describe("扩展显示名与系统包名分离", () => {
  it("优先展示扩展声明的 displayName，未声明时自动剥离 @scope/pi-ext- 等系统前缀", () => {
    expect(
      formatExtensionDisplayName({
        name: "@jinn/pi-ext-browser",
        displayName: "内置浏览器",
        sourceKind: "jinn-builtin",
      }),
    ).toBe("内置浏览器");
    expect(
      formatExtensionDisplayName({
        name: "@jinn/pi-ext-office-docs",
        sourceKind: "official-optional",
      }),
    ).toBe("Office Docs");
    expect(
      formatExtensionDisplayName({
        name: "linear-helper.ts",
        sourceKind: "local-extension",
      }),
    ).toBe("Linear Helper");
    expect(
      formatExtensionDisplayName({
        name: "my-local-mcp",
        sourceKind: "mcp-server",
      }),
    ).toBe("my-local-mcp");
  });

  it("已可读的中文名或带空格标题保持原样，常见缩写保留大写", () => {
    expect(formatExtensionNameString("长期记忆")).toBe("长期记忆");
    expect(formatExtensionNameString("Hindsight 语义记忆")).toBe("Hindsight 语义记忆");
    expect(formatExtensionNameString("@jinn/pi-ext-gmail")).toBe("Gmail");
    expect(formatExtensionNameString("pi-ext-mcp-tools")).toBe("MCP Tools");
  });

  it("列表搜索同时支持按显示名和原始包名检索", () => {
    const withDisplay: ManagedExtensionInfo = {
      id: "/repo/packages/pi-ext-office-docs",
      name: "@jinn/pi-ext-office-docs",
      displayName: "办公文档",
      sourceKind: "official-optional",
      enabled: true,
      configured: true,
      locked: false,
      version: "2.0.0",
      tools: [],
      skills: [],
      status: "ready",
      errorMessage: null,
      description: "Parse office documents",
    };
    const hitByDisplay = filterPluginRows([withDisplay], "all", "all", "办公文档", () => false);
    const hitByPkg = filterPluginRows([withDisplay], "all", "all", "pi-ext-office-docs", () => false);
    expect(hitByDisplay).toHaveLength(1);
    expect(hitByPkg).toHaveLength(1);
  });
});
