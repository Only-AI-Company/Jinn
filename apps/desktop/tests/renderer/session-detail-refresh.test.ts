import { describe, expect, it } from "vitest";
import type { ChatStreamEvent } from "@shared/chatStream";
import type { ManagedExtensionInfo } from "@shared/domain";
import type { MemoryEntry, MemoryEntryKind } from "@shared/hostBridge";
import { extensionsProvidingTools, memoryEntryMeta, memoryKindLabel } from "@/components/domains/SessionContextSections";
import { isFreshAssembly, provesAssembly } from "@/components/domains/SessionDetailPanel";

/** One installed package as the settings listing describes it; only its name and tools matter here. */
function installed(id: string, tools: readonly string[], overrides: Partial<ManagedExtensionInfo> = {}): ManagedExtensionInfo {
  return {
    id,
    name: id,
    sourceKind: "jinn-builtin",
    enabled: true,
    configured: true,
    locked: false,
    version: null,
    tools,
    skills: [],
    status: "ready",
    errorMessage: null,
    ...overrides,
  };
}

const entry = (kind: MemoryEntryKind, scope: string): Pick<MemoryEntry, "kind" | "scope"> => ({ kind, scope });

describe("会话详情的扩展分组：只列本轮工具清单里出现过的包", () => {
  // Names and tools as the real app reported them for a fresh profile (2026-12-15).
  const gmail = installed("@jinn/pi-ext-gmail", [], { sourceKind: "official-optional", enabled: false, configured: false, status: "disabled" });
  const safety = installed("@jinn/pi-ext-safety", []);
  const browser = installed("@jinn/pi-ext-browser", ["browser_handoff", "browser_identity", "browser_request_scope", "mcp__browser__browser_click"]);
  const terminal = installed("@jinn/pi-ext-terminal", ["terminal_read", "terminal_start", "terminal_write"]);
  const memory = installed("@jinn/pi-ext-memory", ["memory_read", "memory_record", "goal_manage"]);
  const listing = [gmail, safety, browser, terminal, memory];
  const declaredThisTurn = ["read", "bash", "browser_identity", "browser_handoff", "memory_read", "memory_record"];

  it("命中的包按扩展列表的顺序列出", () => {
    expect(extensionsProvidingTools(declaredThisTurn, listing).map((ext) => ext.name)).toEqual([
      "@jinn/pi-ext-browser",
      "@jinn/pi-ext-memory",
    ]);
  });

  it("装着、也启用着，但这一轮没有给出工具的包不出现：不是整份安装列表", () => {
    const shown = extensionsProvidingTools(declaredThisTurn, listing).map((ext) => ext.name);
    expect(shown).not.toContain("@jinn/pi-ext-terminal");
    expect(shown).not.toContain("@jinn/pi-ext-safety");
    expect(shown).not.toContain("@jinn/pi-ext-gmail");
  });

  it("清单里有终端工具的那一轮，终端包才出现", () => {
    expect(extensionsProvidingTools(["terminal_read", "memory_read"], listing).map((ext) => ext.name)).toEqual([
      "@jinn/pi-ext-terminal",
      "@jinn/pi-ext-memory",
    ]);
  });

  it("一个包匹配到多个工具也只列一次", () => {
    expect(extensionsProvidingTools(["memory_read", "memory_record", "goal_manage"], listing)).toHaveLength(1);
    expect(extensionsProvidingTools(["browser_identity", "browser_handoff", "mcp__browser__browser_click"], listing)).toHaveLength(1);
  });

  it("没有组装、没有工具、或没有工具命中时，分组为空", () => {
    expect(extensionsProvidingTools([], listing)).toEqual([]);
    expect(extensionsProvidingTools(declaredThisTurn, [])).toEqual([]);
    expect(extensionsProvidingTools(["read", "bash", "edit"], listing)).toEqual([]);
  });

  it("本轮组装到了某个包的工具，这个包就算数——哪怕它此刻已停用：清单说的是组装当时", () => {
    const switchedOff = installed("@jinn/pi-ext-off", ["read"], { enabled: false, status: "disabled" });
    expect(extensionsProvidingTools(["read"], [switchedOff, browser]).map((ext) => ext.name)).toEqual(["@jinn/pi-ext-off"]);
  });

  it("不改调用方的数组", () => {
    const tools = [...declaredThisTurn];
    const packages = [...listing];
    extensionsProvidingTools(tools, packages);
    expect(tools).toEqual(declaredThisTurn);
    expect(packages).toEqual(listing);
  });
});

describe("记忆条目的第二行：范围 · 类型，一处定义、各处同词", () => {
  it("全局范围写作「全局」，其余范围照实显示", () => {
    expect(memoryEntryMeta(entry("rule", "global"))).toBe("全局 · 规则");
    expect(memoryEntryMeta(entry("preference", "/Users/demo/code/Jinn"))).toBe("/Users/demo/code/Jinn · 偏好");
  });

  it("五种类型各有中文名", () => {
    expect(memoryKindLabel("preference")).toBe("偏好");
    expect(memoryKindLabel("rule")).toBe("规则");
    expect(memoryKindLabel("fact")).toBe("事实");
    expect(memoryKindLabel("workflow")).toBe("流程");
    expect(memoryKindLabel("contact")).toBe("联系人");
  });

  it("不认识的类型不丢，照原样显示", () => {
    expect(memoryKindLabel("habit" as MemoryEntryKind)).toBe("habit");
  });
});

describe("组装即时刷新：哪些事件证明本轮组装已经完成", () => {
  const waiting: ChatStreamEvent = { type: "activity", threadId: "thr-1", phase: "waiting_model" };

  it("开始时那一条「等待模型」什么都不证明：它在把本轮交给引擎之前就发出了", () => {
    expect(provesAssembly(waiting)).toBe(false);
  });

  it("模型开始写、开始想，或工具开始跑、跑完了，都说明组装已经完成", () => {
    expect(provesAssembly({ type: "text_delta", threadId: "thr-1", delta: "你" })).toBe(true);
    expect(provesAssembly({ type: "activity", threadId: "thr-1", phase: "writing", chars: 12 })).toBe(true);
    expect(provesAssembly({ type: "activity", threadId: "thr-1", phase: "thinking", chars: 40 })).toBe(true);
    expect(provesAssembly({ type: "activity", threadId: "thr-1", phase: "running_tool", toolName: "read" })).toBe(true);
    expect(provesAssembly({ type: "tool_start", threadId: "thr-1", toolCallId: "c1", toolName: "read", summary: "调用 read" })).toBe(true);
    expect(provesAssembly({ type: "tool_end", threadId: "thr-1", toolCallId: "c1", toolName: "read", ok: true, summary: "读完了" })).toBe(true);
  });

  it("开始与结束本身不算证明：它们各有各的处理", () => {
    expect(provesAssembly({ type: "turn_start", threadId: "thr-1", turnId: "t1", partnerId: "boss", triggerSource: "user" })).toBe(false);
    expect(provesAssembly({ type: "turn_end", threadId: "thr-1", turnId: "t1", status: "completed" })).toBe(false);
  });
});

describe("组装即时刷新：读到的摘要是不是本轮的新组装", () => {
  const before = "2026-12-15T01:00:01.000Z";

  it("时间戳变了才算新；和本轮开始时一样的是上一轮的", () => {
    expect(isFreshAssembly("2026-12-15T01:00:02.000Z", before)).toBe(true);
    expect(isFreshAssembly(before, before)).toBe(false);
  });

  it("还没有摘要时永远不算新：首次组装仍未完成，哪怕本轮开始时也没有", () => {
    expect(isFreshAssembly(undefined, undefined)).toBe(false);
    expect(isFreshAssembly(undefined, before)).toBe(false);
  });

  it("从没有到有，是新的", () => {
    expect(isFreshAssembly(before, undefined)).toBe(true);
  });
});
