import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { buildAvailableCapabilitiesSection, summarizeToolDescription } from "../src/main/pi/capabilityDirectory";
import { createMetaExtensionsExtension } from "../src/main/pi/metaExtensionsExtension";
import { createSessionToolPolicy, filteredToolSearchExtension, WORKER_FORBIDDEN_TOOLS, WORKER_OPTIONAL_PLUGIN_FORBIDDEN_TOOLS, WORKER_READ_GRANT_TOOLS } from "../src/main/pi/toolPolicy";
import { createWorkReviewExtension } from "../src/main/pi/workReview";
import type { ExtensionAPI, ToolDefinition, ToolInfo } from "@earendil-works/pi-coding-agent";

import appleEcosystem from "../../../packages/pi-ext-apple-ecosystem/src/index";
import apps from "../../../packages/pi-ext-apps/src/index";
import assets from "../../../packages/pi-ext-assets/src/index";
import browser from "../../../packages/pi-ext-browser/src/index";
import github from "../../../packages/pi-ext-github/src/index";
import gmail from "../../../packages/pi-ext-gmail/src/index";
import hindsight from "../../../packages/pi-ext-hindsight/src/index";
import inbox from "../../../packages/pi-ext-inbox/src/index";
import memory from "../../../packages/pi-ext-memory/src/index";
import officeDocs from "../../../packages/pi-ext-office-docs/src/index";
import partners from "../../../packages/pi-ext-partners/src/index";
import safety from "../../../packages/pi-ext-safety/src/index";
import terminal from "../../../packages/pi-ext-terminal/src/index";
import web from "../../../packages/pi-ext-web/src/index";

/**
 * S4 扫描器（R-8）：源 = 各 Pi 包工厂向 `pi.registerTool` 注册的真实工具定义——运行时注册表的
 * 通道口径，不是源码正则。规则与判定来源逐条写明；每条失败即一个要修真的工具。
 *
 * 规则（判定来源见各 it 的注释）：
 *   R1 删除类标注 —— 名字含 delete/remove/forget/retract 的工具执行即删数据，
 *      annotations.destructiveHint 必须为 true，模型才能把它当不可逆动作对待。archive 不在列：
 *      归档是可逆整理（Owner 2026-12-20 裁定），撤回/删除类则照标。
 *   R2 已知只读类标注 —— 下表工具的 execute 只读（逐一读过实现），readOnlyHint 必须为 true。
 *   R3 描述非空 —— 空描述的工具模型无从判断用途。
 * 多动作工具（browser_* 按 intent 分读写）的 per-action 口径由宿主 intent 分类器承载，
 * 单个布尔标注表达不了——扫描器不对它们断言布尔，防误报（蓝图 R-8）。
 */

type AnyFactory = ((pi: ExtensionAPI) => void) | ((pi: ExtensionAPI) => Promise<void>);

const PACKAGES: ReadonlyArray<readonly [string, AnyFactory]> = [
  ["pi-ext-apple-ecosystem", appleEcosystem],
  ["pi-ext-apps", apps],
  ["pi-ext-assets", assets],
  ["pi-ext-browser", browser],
  ["pi-ext-github", github],
  ["pi-ext-gmail", gmail],
  ["pi-ext-hindsight", hindsight],
  ["pi-ext-inbox", inbox],
  ["pi-ext-memory", memory],
  ["pi-ext-office-docs", officeDocs],
  ["pi-ext-partners", partners],
  ["pi-ext-safety", safety],
  ["pi-ext-terminal", terminal],
  ["pi-ext-web", web],
];

async function collectTools(pkg: string, factory: AnyFactory): Promise<ReadonlyArray<{ pkg: string; tool: ToolDefinition }>> {
  const tools: { pkg: string; tool: ToolDefinition }[] = [];
  const noop = () => undefined;
  const fakePi = new Proxy(
    {
      registerTool: (tool: ToolDefinition) => tools.push({ pkg, tool }),
      on: () => noop,
      registerCommand: () => noop,
      registerMessageRenderer: noop,
      registerEntryRenderer: noop,
      registerToolRenderer: noop,
      registerMarkdownTransformer: noop,
      registerFlag: noop,
      setLabel: noop,
      setModel: noop,
      setActiveTools: noop,
    },
    {
      get(target, prop) {
        if (typeof prop === "string" && prop in target) return (target as Record<string, unknown>)[prop];
        // 负载期调用到的其它 API 一律 no-op；真正的工具注册只发生在 registerTool。
        return noop;
      },
    },
  );
  const result = factory(fakePi as unknown as ExtensionAPI);
  if (result instanceof Promise) await result;
  return tools;
}

/** hindsight 的注册以 readHindsightConfig(bridge).enabled 为闸——扫描器注入最小 bridge 打开它。 */
function hindsightBridge(): unknown {
  return { cursors: { get: async () => ({ cursorValue: "true" }), set: async () => undefined } };
}

const ALL_TOOLS: Array<{ pkg: string; tool: ToolDefinition }> = [];
beforeAll(async () => {
  for (const [pkg, factory] of PACKAGES) {
    if (pkg === "pi-ext-hindsight") continue;
    for (const entry of await collectTools(pkg, factory)) ALL_TOOLS.push(entry);
  }
  // Host-owned extensions are also part of the live runtime registry and must satisfy every gate.
  for (const entry of await collectTools("host:meta-extensions", createMetaExtensionsExtension())) {
    ALL_TOOLS.push(entry);
  }
  for (const entry of await collectTools(
    "host:work-review",
    createWorkReviewExtension({
      inference: { complete: async () => ({ content: [] }) as never },
      runtime: async () => ({}) as never,
      threadId: "scanner-thread",
      partnerId: "boss",
    }),
  )) {
    ALL_TOOLS.push(entry);
  }
  // hindsight 的工具注册以 readHindsightConfig(bridge).enabled 为闸：注入打开该闸的最小 bridge，
  // 跑完工厂再摘掉，避免污染其它用例的全局桥。
  const { setJinnHostBridge, getJinnHostBridge } = await import("@jinn/host-sdk");
  const previous = getJinnHostBridge();
  setJinnHostBridge(
    // scope.ts: granted && raw 上真的有该 facet 对象才 owned——hindsight 载入期会摸到
    // lifecycle/ui/cursors/secrets/memory/safety/goals 七个面，每个都给 no-op 存根。
    Object.fromEntries(
      ["cursors", "lifecycle", "ui", "secrets", "memory", "safety", "goals"].map((facet) => [
        facet,
        new Proxy({ register: () => undefined, get: async () => ({ cursorValue: "true" }), set: async () => undefined }, {
          get: (target: Record<string, unknown>, member: string) => target[member] ?? (() => undefined),
        }),
      ]),
    ) as never,
    (callerFile: string | null) => {
      if (callerFile === null || callerFile.includes("tests/tool-annotation-scanner")) return null;
      // hindsight 经 jiti 转载时栈帧路径可能不带包名——凡不是测试文件自身的调用者，都按
      // hindsight 的授权面放行（本测试是隔离沙盒，不与其它扩展共享进程）。
      return { extensionId: "pi-ext-hindsight", facets: ["lifecycle", "ui", "secrets", "cursors", "goals", "safety", "memory"] };
    },
  );
  try {
    for (const entry of await collectTools("pi-ext-hindsight", hindsight)) ALL_TOOLS.push(entry);
  } finally {
    setJinnHostBridge(previous);
  }
});

const DESTRUCTIVE_NAME = /(delete|remove|forget|retract)/i;

/** 只读面（判定来源：逐一读过 execute 实现，只查不写）。新增只读工具应进这张表。 */
const KNOWN_READ_ONLY: readonly string[] = [
  "knowledge_list", "knowledge_read",
  "asset_search", "asset_get", "asset_overview",
  "artifact_list",
  "inbox_list", "inbox_read",
  "memory_search", "memory_read", "memory_note_list", "memory_note_read", "memory_candidates_list",
  "partner_list", "partner_status",
  "apple_calendar_list_events", "apple_reminders_list",
  "thread_inspect", "office_read_document",
  "terminal_read", "terminal_wait",
  "task_read",
  "extensions_list", "work_review",
  "github_status", "github_repos_list", "github_issues_list", "github_issue_read", "github_prs_list", "github_pr_read", "github_actions_runs",
];

describe("S4 工具标注扫描器（运行时注册表源，R-8）", () => {
  it("loads every built-in package and registers tools with non-empty descriptions", () => {
    expect(PACKAGES).toHaveLength(14);
    expect(ALL_TOOLS.length).toBeGreaterThan(30);
    const nameless = ALL_TOOLS.filter((entry) => !entry.tool.name || !entry.tool.description?.trim());
    expect(nameless.map((entry) => `${entry.pkg}/${entry.tool.name}`)).toEqual([]);
  });

  it("thread_inspect 的描述写明一次一会话（P1-1：两次实测都把 query-only 当跨会话搜索白耗一轮）", () => {
    const threadInspect = ALL_TOOLS.filter((entry) => entry.pkg === "pi-ext-memory").find((entry) => entry.tool.name === "thread_inspect");
    expect(threadInspect, "thread_inspect not registered").toBeTruthy();
    const description = threadInspect!.tool.description ?? "";
    // 事实契约：会话历史检查需要 threadId/rhythmId、query 只在会话内收窄、跨会话走 memory_search；
    // messageRef/taskId/runId 是独立入口，不得写成「无条件必填」。少了前几句，模型就会重新付出
    // 一轮「请提供 threadId 或 rhythmId」的学习成本（2026-12-20 两个样本复现）。
    expect(description).toContain("requires `threadId` or `rhythmId`");
    expect(description).toMatch(/only narrows within that conversation/);
    expect(description).toContain("cannot search across conversations");
    expect(description).toContain("memory_search scope=all");
    // 过严防御：独立入口不能被「必填」措辞吞掉（messageRef/taskId/runId 单独成调均有效）。
    expect(description).toContain("Standalone addressing");
  });

  it("每个非 hook 包都注册了工具（hindsight 曾静默采到 0 个）", () => {
    const byPkg = new Map<string, number>();
    for (const entry of ALL_TOOLS) byPkg.set(entry.pkg, (byPkg.get(entry.pkg) ?? 0) + 1);
    // pi-ext-safety 是拦截层（pi.on 钩子，无自有工具），设计上不注册任何工具。
    const empty = PACKAGES
      .filter(([pkg]) => pkg !== "pi-ext-safety")
      .filter(([pkg]) => (byPkg.get(pkg) ?? 0) === 0)
      .map(([pkg]) => pkg);
    expect(empty).toEqual([]);
  });

  it("worker 分类完备性（S2 欠账）：每个注册工具 ∈ worker 禁列 ∪ D2 放行集 ∪ 显式 worker-safe 集", () => {
    const releasedByD2 = new Set(Object.values(WORKER_READ_GRANT_TOOLS).flat());
    const safe = new Set([
      "tool_search", "read", "bash", "write", "edit", "find", "grep", "ls", "skill_save_read",
      "terminal_start", "terminal_read", "terminal_wait", "terminal_write", "terminal_stop",
      "office_read_document", "web_fetch", "web_search", "inbox_list", "inbox_read", "notifications_list", "work_review",
    ]);
    // 两张禁列的并集：主禁列 + 可选插件禁列（gmail/hindsight/revenue 在后者）。
    const workerForbidden = new Set<string>([...WORKER_FORBIDDEN_TOOLS, ...WORKER_OPTIONAL_PLUGIN_FORBIDDEN_TOOLS]);
    const outside = ALL_TOOLS.filter(
      (entry) => !workerForbidden.has(entry.tool.name) && !releasedByD2.has(entry.tool.name) && !safe.has(entry.tool.name),
    );
    expect(outside.map((entry) => `${entry.pkg}/${entry.tool.name}`)).toEqual([]);
  });

  it("R1: every deletion-class tool declares destructiveHint (审查新发现 2)", () => {
    const offenders = ALL_TOOLS
      .filter((entry) => DESTRUCTIVE_NAME.test(entry.tool.name))
      .filter((entry) => entry.tool.annotations?.destructiveHint !== true)
      .map((entry) => `${entry.pkg}/${entry.tool.name}`);
    expect(offenders).toEqual([]);
  });

  it("R2: every known read-only tool declares readOnlyHint", () => {
    const offenders = ALL_TOOLS
      .filter((entry) => KNOWN_READ_ONLY.includes(entry.tool.name))
      .filter((entry) => entry.tool.annotations?.readOnlyHint !== true)
      .map((entry) => `${entry.pkg}/${entry.tool.name}`);
    expect(offenders).toEqual([]);
  });

  it("F-42: inbox_ingest is deferred — the inbox is the person's view, not a scratchpad the model writes directly", () => {
    const ingest = ALL_TOOLS.find((entry) => entry.tool.name === "inbox_ingest");
    expect(ingest?.tool.exposure).toBe("deferred");
  });

  it("known read-only table is a subset of the registry (防表名漂移)", () => {
    const names = new Set(ALL_TOOLS.map((entry) => entry.tool.name));
    const unknown = KNOWN_READ_ONLY.filter((name) => !names.has(name));
    expect(unknown).toEqual([]);
  });

  it("every registered tool declares a non-empty namespace name and description (防循环导入丢 namespace)", () => {
    const missing = ALL_TOOLS.filter(
      (entry) => !entry.tool.namespace?.name?.trim() || !entry.tool.namespace?.description?.trim(),
    ).map((entry) => `${entry.pkg}/${entry.tool.name}`);
    expect(missing).toEqual([]);
  });

  it("tools sharing a namespace name declare consistent descriptions (防目录桶分裂)", () => {
    const descriptionsByNs = new Map<string, Set<string>>();
    for (const entry of ALL_TOOLS) {
      const nsName = entry.tool.namespace?.name?.trim();
      const nsDesc = entry.tool.namespace?.description?.replace(/\s+/gu, " ").trim();
      if (!nsName || !nsDesc) continue;
      let set = descriptionsByNs.get(nsName);
      if (!set) {
        set = new Set<string>();
        descriptionsByNs.set(nsName, set);
      }
      set.add(nsDesc);
    }
    const split = [...descriptionsByNs.entries()]
      .filter(([, descs]) => descs.size > 1)
      .map(([nsName, descs]) => `${nsName}: ${[...descs].join(" | ")}`);
    expect(split).toEqual([]);
  });

  it("pi-ext-memory descriptions do not hardcode optional hindsight_* tool names", () => {
    const leaks = ALL_TOOLS.filter((entry) => entry.pkg === "pi-ext-memory")
      .filter((entry) => /\bhindsight_[a-z_]+\b/u.test(entry.tool.description ?? ""))
      .map((entry) => entry.tool.name);
    expect(leaks).toEqual([]);
  });

  it("every registered tool declares an explicit boolean annotations.readOnlyHint", () => {
    const missing = ALL_TOOLS.filter(
      (entry) => !entry.tool.annotations || typeof entry.tool.annotations.readOnlyHint !== "boolean",
    ).map((entry) => `${entry.pkg}/${entry.tool.name}`);
    expect(missing).toEqual([]);
  });

  it("no deferred tool description is truncated in <available_capabilities> (<= 115 chars first sentence, zero mid-word cuts)", () => {
    const truncated = ALL_TOOLS.filter((entry) => entry.tool.exposure === "deferred")
      .map((entry) => ({
        key: `${entry.pkg}/${entry.tool.name}`,
        summary: summarizeToolDescription(entry.tool.description ?? ""),
      }))
      .filter((item) => item.summary.endsWith("…"))
      .map((item) => `${item.key}: ${item.summary}`);
    expect(truncated).toEqual([]);
  });

  it("built-in SKILL.md files match the live tool registry on explicit *(direct)* / *(deferred)* markers (including grouped lists)", () => {
    const packagesRoot = resolve(import.meta.dirname, "../../../packages");
    const byName = new Map(ALL_TOOLS.map((entry) => [entry.tool.name, entry.tool] as const));
    const mismatches: string[] = [];
    const checkedTools = new Set<string>();
    const groupMarkerRe =
      /(\(?(?:\*{0,2}`[a-z][a-z0-9_]+(?:\([^`]*\))?`\*{0,2}(?:\s*(?:\/|&|,|and)\s*\*{0,2}`[a-z][a-z0-9_]+(?:\([^`]*\))?`\*{0,2})*)\)?)\s*(?:are\s+|is\s+)?\*\((direct|deferred)[^)]*\)\*/gu;
    const toolNameRe = /`([a-z][a-z0-9_]+)(?:\([^`]*\))?`/gu;

    for (const [pkg] of PACKAGES) {
      const skillsDir = join(packagesRoot, pkg, "skills");
      if (!existsSync(skillsDir)) continue;
      for (const skillDir of readdirSync(skillsDir)) {
        const skillFile = join(skillsDir, skillDir, "SKILL.md");
        if (!existsSync(skillFile)) continue;
        const content = readFileSync(skillFile, "utf8");
        for (const match of content.matchAll(groupMarkerRe)) {
          const groupText = match[1]!;
          const declared = match[2] as "direct" | "deferred";
          for (const toolMatch of groupText.matchAll(toolNameRe)) {
            const toolName = toolMatch[1]!;
            checkedTools.add(toolName);
            const registered = byName.get(toolName);
            if (!registered) {
              mismatches.push(`${pkg}/${skillDir}: unknown tool \`${toolName}\``);
              continue;
            }
            const actual: "direct" | "deferred" = registered.exposure === "deferred" ? "deferred" : "direct";
            if (actual !== declared) {
              mismatches.push(`${pkg}/${skillDir}: \`${toolName}\` marked *(${declared})* but registered as ${actual}`);
            }
          }
        }
      }
    }
    expect(mismatches).toEqual([]);
    // Guard against silent regex blind spots on slash/ampersand/comma-grouped markers.
    for (const sample of [
      "knowledge_write",
      "knowledge_import",
      "memory_note_list",
      "memory_candidates_list",
      "browser_identity",
      "browser_request_scope",
      "browser_handoff",
      "hindsight_retain",
    ]) {
      expect(checkedTools.has(sample), `expected Skill scanner to verify ${sample}`).toBe(true);
    }
  });

  it("delegated worker <available_capabilities> never leaks boss-only task write namespaces through artifact_list", () => {
    const workerPolicy = createSessionToolPolicy({
      role: "worker",
      interactive: false,
      hasWorkspace: true,
    });
    const tools: readonly ToolInfo[] = ALL_TOOLS.map(({ pkg, tool }) => ({
      name: tool.name,
      description: tool.description ?? "",
      parameters: (tool.parameters ?? {}) as ToolInfo["parameters"],
      exposure: tool.exposure ?? "direct",
      ...(tool.namespace ? { namespace: tool.namespace } : {}),
      ...(tool.annotations ? { annotations: tool.annotations } : {}),
      sourceInfo: { source: "extension", path: pkg } as unknown as ToolInfo["sourceInfo"],
    }));
    const active = new Set(tools.filter((t) => t.exposure !== "deferred" && workerPolicy.isAllowed(t.name)).map((t) => t.name));
    const section = buildAvailableCapabilitiesSection(tools, active, (name) => workerPolicy.isAllowed(name));
    expect(section).toContain("- artifacts（");
    expect(section).toContain("artifact_list");
    expect(section).not.toContain("- tasks（");
    expect(section).not.toContain("单任务更新");
  });

  it("real BM25 tool_search discovers deferred tools accurately for Chinese queries via per-tool label + namespace aliases", async () => {
    const bossPolicy = createSessionToolPolicy({ role: "boss", interactive: true, hasWorkspace: true });
    const labels = new Map(ALL_TOOLS.map(({ tool }) => [tool.name, tool.label] as const));
    const allToolInfos: readonly ToolInfo[] = ALL_TOOLS.map(({ pkg, tool }) => ({
      name: tool.name,
      description: tool.description ?? "",
      parameters: (tool.parameters ?? {}) as ToolInfo["parameters"],
      exposure: tool.exposure ?? "direct",
      ...(tool.namespace ? { namespace: tool.namespace } : {}),
      ...(tool.annotations ? { annotations: tool.annotations } : {}),
      sourceInfo: { source: "extension", path: pkg } as unknown as ToolInfo["sourceInfo"],
    }));
    const directNames = allToolInfos.filter((t) => t.exposure !== "deferred").map((t) => t.name);
    let searchTool: ToolDefinition | undefined;
    let active = [...directNames];
    const hostPi = {
      registerTool: (tool: ToolDefinition) => {
        searchTool = tool;
      },
      getAllTools: () => allToolInfos,
      getActiveTools: () => active,
      setActiveTools: (names: string[]) => {
        active = names;
      },
    };
    filteredToolSearchExtension(bossPolicy.isAllowed, (name) => labels.get(name))(hostPi as unknown as ExtensionAPI);
    expect(searchTool, "tool_search must register").toBeTruthy();

    const cases: ReadonlyArray<readonly [string, string, number]> = [
      ["主题笔记", "memory_note_read", 4],
      ["写笔记", "memory_note_write", 4],
      ["删除笔记", "memory_note_delete", 4],
      ["修改伙伴模型", "partner_manage", 4],
      ["伙伴", "partner_list", 4],
      ["遗忘", "hindsight_forget", 3],
      ["登记域名", "asset_add", 4],
      ["重载扩展", "extensions_manage", 3],
      ["办公文档", "office_read_document", 2],
      ["产物", "artifact_list", 2],
    ];
    for (const [query, expectedTool, maxRank] of cases) {
      active = [...directNames];
      const res = await searchTool!.execute("call-1", { query, limit: 8 }, undefined, undefined, {} as never);
      const loaded = ((res.details as { readonly loaded?: readonly string[] } | undefined)?.loaded ?? []) as readonly string[];
      const rank = loaded.indexOf(expectedTool) + 1;
      expect(rank, `query "${query}" should rank ${expectedTool} within top ${maxRank} (got: ${loaded.join(", ")})`).toBeGreaterThan(0);
      expect(rank, `query "${query}" ranked ${expectedTool} at #${rank} > #${maxRank} (got: ${loaded.join(", ")})`).toBeLessThanOrEqual(maxRank);
      const text = res.content.map((c) => ("text" in c ? c.text : "")).join("\n");
      const label = labels.get(expectedTool);
      if (label) {
        expect(text, `tool_search output should keep line-0 English summary without leaking label "${label}"`).not.toContain(label);
      }
    }
  });

  it("every top-level parameter of every direct tool declares a non-empty description (Poka-Yoke)", () => {
    const bare: string[] = [];
    for (const { pkg, tool } of ALL_TOOLS) {
      if (tool.exposure === "deferred") continue;
      const schema = tool.parameters as {
        readonly properties?: Record<string, { readonly description?: string }>;
      } | undefined;
      for (const [paramName, propSchema] of Object.entries(schema?.properties ?? {})) {
        if (!propSchema?.description?.trim()) {
          bare.push(`${pkg}/${tool.name}.${paramName}`);
        }
      }
    }
    expect(bare).toEqual([]);
  });

  it("no registered tool uses non-portable top-level oneOf/anyOf/allOf on its parameter root", () => {
    const offending = ALL_TOOLS.filter(({ tool }) => {
      const schema = tool.parameters as Record<string, unknown> | undefined;
      return Boolean(schema && ("oneOf" in schema || "anyOf" in schema || "allOf" in schema));
    }).map(({ pkg, tool }) => `${pkg}/${tool.name}`);
    expect(offending).toEqual([]);
  });

  it("caps per-tool complexity at <= 12 actions and <= 20 top-level parameters (prevent mega-tool regression)", () => {
    const violations: string[] = [];
    for (const { pkg, tool } of ALL_TOOLS) {
      const schema = tool.parameters as {
        readonly properties?: Record<string, { readonly anyOf?: readonly unknown[]; readonly enum?: readonly unknown[] }>;
      } | undefined;
      const properties = schema?.properties ?? {};
      const paramCount = Object.keys(properties).length;
      const actionSchema = properties.action;
      const actionCount = Array.isArray(actionSchema?.anyOf)
        ? actionSchema.anyOf.length
        : Array.isArray(actionSchema?.enum)
          ? actionSchema.enum.length
          : 0;
      if (paramCount > 20 || actionCount > 12) {
        violations.push(`${pkg}/${tool.name} (actions=${actionCount}, params=${paramCount})`);
      }
    }
    expect(violations).toEqual([]);
  });
});
