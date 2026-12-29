import { describe, expect, it } from "vitest";
import type { AgentSessionEvent, NormalizedBuildSystemPromptOptions } from "@earendil-works/pi-coding-agent";
import { contextOutlineFromPromptOptions } from "../src/main/pi/contextOutline";

/** A synthetic normalized prompt assembly, the shape Pi's `before_agent_start` hands extensions. */
function syntheticOptions(overrides: Partial<NormalizedBuildSystemPromptOptions> = {}): NormalizedBuildSystemPromptOptions {
  return {
    customPrompt: "人格正文——永远不该出现在观测里",
    cwd: "/tmp/workspace",
    selectedTools: ["read", "bash", "edit"],
    hiddenTools: [],
    toolSnippets: {},
    toolGuidelines: {},
    promptGuidelines: [],
    appendSystemPrompt: "",
    sections: {
      preamble: "基础规则正文",
      memory: "MEMORY.md 的全部内容",
      skills: "技能清单正文",
    },
    contextFiles: [{ path: "/home/.jinn/MEMORY.md", content: "长期记忆正文，也绝不该出现在观测里" }],
    skills: [
      { name: "weekly-seo", description: "每周拉取站群流量", filePath: "/home/.jinn/skills/weekly-seo/SKILL.md", baseDir: "/home/.jinn/skills/weekly-seo", sourceInfo: { source: "user" }, disableModelInvocation: false },
    ],
    ...overrides,
  } as NormalizedBuildSystemPromptOptions;
}

describe("05a 上下文观测契约：只描述一次组装的构成，永不携带提示词正文", () => {
  it("输出区块名、技能名、文件路径与工具名；任何正文（人格、记忆、区块文本）都不出现", () => {
    const outline = contextOutlineFromPromptOptions(syntheticOptions());
    expect(outline.sectionNames).toEqual(["preamble", "memory", "skills"]);
    expect(outline.skills).toEqual([{ name: "weekly-seo", description: "每周拉取站群流量" }]);
    expect(outline.contextFiles).toEqual([{ path: "/home/.jinn/MEMORY.md", chars: 17 }]);
    expect(outline.toolNames).toEqual(["read", "bash", "edit"]);
    const serialized = JSON.stringify(outline);
    expect(serialized).not.toContain("人格正文");
    expect(serialized).not.toContain("MEMORY.md 的全部内容");
    expect(serialized).not.toContain("长期记忆正文");
  });

  it("每次调用互不共享状态：一次组装一份描述，旧值随引用释放", () => {
    const first = contextOutlineFromPromptOptions(syntheticOptions());
    const second = contextOutlineFromPromptOptions(syntheticOptions({ sections: { preamble: "x" } }));
    expect(first.sectionNames.length).toBe(3);
    expect(second.sectionNames).toEqual(["preamble"]);
    // Mutating the first outline's arrays can never reach the second: pure derivation.
    expect(second.skills.length).toBe(1);
  });

  it("同一输入重复组装 1、100、1000 次：输出有界且稳定，无累积状态", () => {
    const options = syntheticOptions();
    const first = contextOutlineFromPromptOptions(options);
    for (let round = 0; round < 1_000; round += 1) {
      const again = contextOutlineFromPromptOptions(options);
      expect(again).toEqual(first);
    }
    expect(JSON.stringify(first).length).toBeLessThan(2_000);
  });

  it("压缩与重试是 Pi 原生事件，字段足以区分「发生了」「被中断」「会重试」", () => {
    // Compiles against the real event union — the observation surface exists upstream.
    const events: readonly AgentSessionEvent[] = [
      { type: "compaction_start", reason: "threshold" },
      { type: "compaction_end", reason: "threshold", result: undefined, aborted: false, willRetry: false },
      { type: "compaction_start", reason: "manual" },
      { type: "compaction_end", reason: "manual", result: undefined, aborted: true, willRetry: false },
    ];
    const started = events.filter((event) => event.type === "compaction_start");
    const ended = events.filter((event) => event.type === "compaction_end");
    expect(started.map((event) => (event as { reason: string }).reason)).toEqual(["threshold", "manual"]);
    expect((ended[1] as { aborted: boolean }).aborted).toBe(true);
    expect((ended[0] as { willRetry: boolean }).willRetry).toBe(false);
  });
});
