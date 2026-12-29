import { describe, expect, it } from "vitest";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { contributePromptSection } from "../../../packages/host-sdk/src/promptSections";
import { ContextSummaryService, ContextSummaryStore, createContextSummaryExtension } from "../src/main/pi/contextSummary";

describe("05b 当前会话摘要库：每会话最多一份、替换释放、压缩更新、删线程清理、零正文泄漏", () => {
  it("1、100、1000 次组装后只保留最新一份，无历史堆积且绝不携带提示词正文", () => {
    const store = new ContextSummaryStore();
    for (let i = 1; i <= 1_000; i += 1) {
      store.recordOutline("thr-long", {
        sections: { method: `方法论正文-${i}`, memory: `秘密记忆正文-${i}` },
        skills: [{ name: `skill-${i}`, description: "短简介" }],
        contextFiles: [{ path: "/home/.jinn/MEMORY.md", content: `完整文件内容-${i}` }],
        selectedTools: ["read", "memory_read"],
      });
    }
    const summary = store.get("thr-long");
    expect(summary).not.toBeNull();
    expect(summary?.outline?.sectionNames).toEqual(["method", "memory"]);
    expect(summary?.outline?.skills).toEqual([{ name: "skill-1000", description: "短简介" }]);
    expect(summary?.outline?.toolNames).toEqual(["read", "memory_read"]);
    const raw = JSON.stringify(summary);
    expect(raw).not.toContain("秘密记忆正文");
    expect(raw).not.toContain("完整文件内容");
    expect(raw).not.toContain("skill-999");
  });

  it("跨会话隔离且超过 64 个活跃会话时淘汰最久未更新项", () => {
    const store = new ContextSummaryStore();
    for (let i = 0; i < 70; i += 1) {
      store.recordOutline(`thr-${i}`, { sections: { memory: "x" }, selectedTools: [`tool-${i}`] });
    }
    expect(store.get("thr-0")).toBeNull();
    expect(store.get("thr-5")).toBeNull();
    expect(store.get("thr-69")?.outline?.toolNames).toEqual(["tool-69"]);
  });

  it("记录压缩事件保留当前轮廓；失败与中止区分于成功；删除会话立即释放摘要", () => {
    const store = new ContextSummaryStore();
    store.recordOutline("thr-a", { sections: { method: "a", memory: "b" } });
    store.recordCompaction("thr-a", { reason: "threshold", aborted: false, outcome: "ok" });
    const after = store.get("thr-a");
    expect(after?.outline?.sectionNames).toEqual(["method", "memory"]);
    expect(after?.compaction?.reason).toBe("threshold");
    expect(after?.compaction?.aborted).toBe(false);
    expect(after?.compaction?.outcome).toBe("ok");

    // Review #6: Pi reports failures as aborted=false + errorMessage — never shown as success.
    store.recordCompaction("thr-a", { reason: "threshold", aborted: false, outcome: "failed" });
    expect(store.get("thr-a")?.compaction?.outcome).toBe("failed");
    store.recordCompaction("thr-a", { reason: "manual", aborted: true, outcome: "aborted" });
    expect(store.get("thr-a")?.compaction?.outcome).toBe("aborted");

    store.drop("thr-a");
    expect(store.get("thr-a")).toBeNull();
  });

  it("扩展采集器只读不改 systemPromptOptions，返回 undefined 不干扰提示词组装", () => {
    const store = new ContextSummaryStore();
    const handlers: Array<(event: unknown) => unknown> = [];
    const fakePi = {
      on: (eventName: string, handler: (event: unknown) => unknown) => {
        if (eventName === "before_agent_start") handlers.push(handler);
      },
    } as unknown as ExtensionAPI;

    createContextSummaryExtension("thr-ext", store)(fakePi);
    expect(handlers.length).toBe(1);

    const promptOptions = {
      sections: { method: "规则", memory: "长期记忆" },
      skills: [{ name: "seo-audit", description: "站群检查" }],
      contextFiles: [],
      selectedTools: ["read", "bash"],
    };
    const beforeSnapshot = JSON.stringify(promptOptions);
    const result = handlers[0]!({ type: "before_agent_start", systemPromptOptions: promptOptions });

    expect(result).toBeUndefined();
    expect(JSON.stringify(promptOptions)).toBe(beforeSnapshot);
    expect(store.get("thr-ext")?.outline?.sectionNames).toEqual(["method", "memory"]);
    expect(store.get("thr-ext")?.outline?.skills).toEqual([{ name: "seo-audit", description: "站群检查" }]);
  });

  it("返工 recheck #3：观察器驱动四态分类，原始错误文本绝不进入 IPC 返回对象", () => {
    const service = new ContextSummaryService();
    const observer = service.turnObserver("thr-x");
    const makeEvent = (overrides: Record<string, unknown>): unknown => ({
      type: "compaction_end",
      reason: "threshold",
      result: undefined,
      aborted: false,
      willRetry: false,
      ...overrides,
    });

    // Review #6: a failure event whose raw message carries a synthetic secret marker.
    const counters = { toolCalls: 0, toolErrors: 0, blockedToolCalls: 0, rejectedToolCalls: 0, deferredToolCalls: 0, errorBreakdown: {}, totalInputTokens: 0, totalOutputTokens: 0 } as never;
    const stop = (() => undefined) as never;
    observer.onEvent?.(makeEvent({ errorMessage: "SYNTHETIC_SECRET_MARKER overflow" }) as never, counters, stop);
    const failedSummary = service.get("thr-x");
    expect(failedSummary?.compaction?.outcome).toBe("failed");
    // Assert immediately on the failed summary itself — never after overwriting it with later outcomes.
    const failedRaw = JSON.stringify(failedSummary);
    expect(failedRaw).not.toContain("SYNTHETIC_SECRET_MARKER");
    expect(failedRaw).not.toContain("errorMessage");

    observer.onEvent?.(makeEvent({}) as never, counters, stop);
    expect(service.get("thr-x")?.compaction?.outcome).toBe("unknown");
    observer.onEvent?.(makeEvent({ aborted: true }) as never, counters, stop);
    expect(service.get("thr-x")?.compaction?.outcome).toBe("aborted");
    observer.onEvent?.(makeEvent({ result: { summary: "s" } }) as never, counters, stop);
    expect(service.get("thr-x")?.compaction?.outcome).toBe("ok");
  });

  it("返工 round 3 #2：memoryEntryIds 仅在 sections.memory 存在时快照，否则为空列表", () => {
    const store = new ContextSummaryStore();
    const handlers: Array<(event: unknown) => unknown> = [];
    const fakePi = {
      on: (eventName: string, handler: (event: unknown) => unknown) => {
        if (eventName === "before_agent_start") handlers.push(handler);
      },
    } as unknown as ExtensionAPI;
    createContextSummaryExtension("thr-guard", store)(fakePi);

    const event = { type: "before_agent_start", systemPromptOptions: { sections: { memory: "记忆正文", method: "规则" }, skills: [], contextFiles: [], selectedTools: ["read"] } };
    // A section without contributor evidence is not proof.
    handlers[0]?.(event);
    expect(store.get("thr-guard")?.outline?.memoryEntryIds).toBeUndefined();
    contributePromptSection(event, "memory", "记忆正文", ["m1", "m2"]);
    handlers[0]?.(event);
    expect(store.get("thr-guard")?.outline?.memoryEntryIds).toEqual(["m1", "m2"]);
    // A later hook replacing the section invalidates that proof.
    event.systemPromptOptions.sections.memory = "替换正文";
    handlers[0]?.(event);
    expect(store.get("thr-guard")?.outline?.memoryEntryIds).toBeUndefined();
    contributePromptSection(event, "memory", "替换正文", ["m3"]);
    handlers[0]?.({ ...event, systemPromptOptions: { ...event.systemPromptOptions, forceSystemPrompt: "替换整个提示词" } });
    expect(store.get("thr-guard")?.outline?.memoryEntryIds).toBeUndefined();

    // Without memory section: ids forced to [] (not undefined) — consistent with 「本轮未注入」.
    handlers[0]?.({
      type: "before_agent_start",
      systemPromptOptions: { sections: { method: "规则" }, skills: [], contextFiles: [], selectedTools: ["read"] },
    });
    expect(store.get("thr-guard")?.outline?.memoryEntryIds).toEqual([]);
    expect(store.get("thr-guard")?.outline?.sectionNames).toEqual(["method"]);
  });

  it("返工 round 3 #2：memoryEntryIds 按组装时刻快照，后续新增不会混入已组装会话", () => {
    const store = new ContextSummaryStore();
    let ids: readonly string[] = ["m1"];
    const handlers: Array<(event: unknown) => unknown> = [];
    const fakePi = {
      on: (eventName: string, handler: (event: unknown) => unknown) => {
        if (eventName === "before_agent_start") handlers.push(handler);
      },
    } as unknown as ExtensionAPI;
    createContextSummaryExtension("thr-s", store)(fakePi);
    const event = { type: "before_agent_start", systemPromptOptions: { sections: { memory: "正文" }, skills: [], contextFiles: [], selectedTools: [] } };
    contributePromptSection(event, "memory", "正文", ids);
    // Another thread changes memory BEFORE the observer runs, after the contributor read it.
    ids = ["m1", "m2"];
    handlers[0]?.(event);
    expect(store.get("thr-s")?.outline?.memoryEntryIds).toEqual(["m1"]);
    expect(JSON.stringify(event.systemPromptOptions)).not.toContain("m1");
    const nextEvent = { ...event, systemPromptOptions: { ...event.systemPromptOptions, sections: { memory: "正文" } } };
    handlers[0]?.(nextEvent);
    expect(store.get("thr-s")?.outline?.memoryEntryIds).toBeUndefined();
  });
});
