import { afterEach, describe, expect, it } from "vitest";
import { sseFinish, sseStart, sseToolCalls, sseText, systemText, userTexts } from "./helpers/fakeModel";
import { writeFileSync } from "node:fs";
import { bootLiveHost, type LiveHostRig } from "./helpers/liveHost";

let rig: LiveHostRig | null = null;

afterEach(async () => {
  if (rig) {
    await rig.close();
    rig = null;
  }
});

describe("Live Full-Stack Pi 1.8.0 Turn, Redlines, JSONL Reload & Telemetry E2E", () => {
  it("runs a real streaming turn with native systemPrompt, zero fake max_tokens, execution tools in host scratch on an unbound thread, restart JSONL reload, and SQLite telemetry", async () => {
    rig = await bootLiveHost();
    rig.onRespond(({ res, index }) => {
      sseStart(res);
      if (index === 1) {
        // Activate deferred memory_read via tool_search.
        sseToolCalls(res, [["call_search_mem", "tool_search", { query: "memory_read" }]]);
        sseFinish(res, "tool_calls", [100, 20]);
        return;
      }
      if (index === 2) {
        // Call memory_read (allowed). Workspace is not a tool availability switch; project-write authorization is tested separately.
        sseToolCalls(res, [["call_mem_1", "memory_read", {}]]);
        sseFinish(res, "tool_calls", [120, 30]);
        return;
      }
      sseText(res, "## 结论\n\n已读取长期记忆；这个对话没有绑定项目目录，仍可在临时目录执行。");
      sseFinish(res, "stop", [240, 45]);
    });
    writeFileSync(rig.configStore.getPaths().mainMemoryFile, "# 规则\n- 永远结论先行");

    const thread = await rig.sessionHost.createThread({ title: "全链路实测" });
    await rig.sessionHost.sendMessage({
      threadId: thread.id,
      text: "读取我的长期记忆，再尝试直接写 hack.txt",
      model: rig.model,
    });

    // 1. Native system prompt injection (NOT stuffed into the user message) and ZERO synthetic max_tokens
    expect(rig.requests).toHaveLength(3);
    const firstRequest = rig.requests[0]!;
    expect(firstRequest.max_tokens).toBeUndefined();
    expect(firstRequest.max_completion_tokens).toBeUndefined();
    expect(systemText(firstRequest)).toContain("永远结论先行");
    expect(userTexts(firstRequest).join("\n")).not.toContain("[系统准则与记忆]");

    // 1b. No project binding does not remove execution capability.
    const offeredTools = (firstRequest.tools as Array<{ function: { name: string } }>).map((tool) => tool.function.name);
    expect(offeredTools).toContain("memory_search");
    expect(offeredTools).not.toContain("memory_read");
    for (const name of ["bash", "write", "edit"]) expect(offeredTools).toContain(name);
    expect(systemText(firstRequest)).toContain("临时执行目录");

    // 2. Full app restart: every live session is gone; history must come back from the Pi JSONL alone.
    rig.sessionHost.dispose();
    const reloaded = await rig.sessionHost.loadThreadMessages(thread.id);
    expect(reloaded.length).toBeGreaterThanOrEqual(2);
    expect(reloaded[0]?.role).toBe("user");
    expect(reloaded[0]?.text).toContain("读取我的长期记忆");

    const allSteps = reloaded.flatMap((message) => message.steps ?? []);
    const memStep = allSteps.find((step) => step.toolName === "memory_read");
    expect(memStep?.status).toBe("done");
    expect(memStep?.outputPreview).toContain("永远结论先行");

    const finalAssistant = [...reloaded].reverse().find((message) => message.role === "assistant" && message.text.length > 0);
    expect(finalAssistant?.text).toContain("## 结论");

    // 3. Real SQLite run_telemetry row recorded cleanly
    const telemetry = await rig.repos.getTelemetrySummary();
    expect(telemetry.totalRuns).toBe(1);
    expect(telemetry.failedRuns).toBe(0);
    expect(telemetry.totalToolCalls).toBe(2);
    expect(telemetry.totalToolErrors).toBe(0);
    expect(telemetry.recentRuns[0]?.modelId).toBe("live-local/live-model");
    expect(telemetry.recentRuns[0]?.status).toBe("completed");
  }, 15_000);
});
