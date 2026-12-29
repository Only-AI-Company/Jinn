import { describe, expect, it } from "vitest";
import { extractQuickReplies } from "@/lib/quickReplies";

describe("extractQuickReplies", () => {
  it("returns original text untouched when no jinn-actions block exists", () => {
    expect(extractQuickReplies("普通回复内容")).toEqual({ body: "普通回复内容", options: [] });
  });

  it("extracts trailing quick-reply options and supports label | value syntax", () => {
    const raw = [
      "要不要我挂个每天早上 8:30 的定时任务？",
      "",
      "```jinn-actions",
      "挂每天 8:30 定时任务 | 好的，帮我创建每天 08:30 刷新决策台的定时任务",
      "- 暂不需要",
      "2. 先手动跑一次",
      "```",
    ].join("\n");

    expect(extractQuickReplies(raw)).toEqual({
      body: "要不要我挂个每天早上 8:30 的定时任务？",
      options: [
        { label: "挂每天 8:30 定时任务", value: "好的，帮我创建每天 08:30 刷新决策台的定时任务" },
        { label: "暂不需要", value: "暂不需要" },
        { label: "先手动跑一次", value: "先手动跑一次" },
      ],
    });
  });

  it("hides an unclosed trailing jinn-actions block while streaming", () => {
    const streaming = "请选择下一步：\n\n```jinn-actions\n方案 A\n方";
    expect(extractQuickReplies(streaming)).toEqual({
      body: "请选择下一步：",
      options: [],
    });
  });

  it("leaves mid-message jinn-actions documentation examples untouched", () => {
    const doc = "格式示例：\n```jinn-actions\n选项一\n```\n上面是说明。";
    expect(extractQuickReplies(doc)).toEqual({ body: doc, options: [] });
  });

  it("caps options at 5 and deduplicates identical labels", () => {
    const raw = [
      "选一个：",
      "```jinn-actions",
      "A",
      "A",
      "B",
      "C",
      "D",
      "E",
      "F",
      "```",
    ].join("\n");
    expect(extractQuickReplies(raw).options.map((o) => o.label)).toEqual(["A", "B", "C", "D", "E"]);
  });

  it("drops fence/punctuation lines and humanizes raw file/partner/bold tokens", () => {
    const raw = [
      "下一步建议：",
      "```jinn-actions",
      "```",
      "---",
      "收到，已写入 {{file:data/channels.md}}。**在电鸭，我只读**",
      "@张三",
      "```",
    ].join("\n");

    const res = extractQuickReplies(raw);
    expect(res.body).toBe("下一步建议：");
    expect(res.options).toEqual([
      { label: "收到，已写入 channels.md。在电鸭，我只读", value: "收到，已写入 {{file:data/channels.md}}。**在电鸭，我只读**" },
      { label: "@张三", value: "@张三" },
    ]);
  });
});
