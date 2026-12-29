import { describe, expect, it } from "vitest";
import { previewFromSessionText } from "../src/main/pi/sessionHistory";

/** The sidebar's 「最后在做什么」: the last human sentence in a session-file tail, scaffolding stripped. */
describe("previewFromSessionText", () => {
  const line = (role: string, text: string): string =>
    JSON.stringify({ type: "message", message: { role, content: [{ type: "text", text }] } });

  it("takes the last user/assistant sentence and strips the envelope comment", () => {
    const raw = [
      line("system", "配置回退"),
      line("user", '<!--JINN_ENVELOPE_V1:{"v":1,"source":"user"}-->\n帮我把登录态修一下'),
      line("assistant", "已经定位到桥接层超时，正在修。"),
    ].join("\n");
    expect(previewFromSessionText(raw)).toBe("已经定位到桥接层超时，正在修。");
  });

  it("skips untrusted-data wrappers and falls back to the user sentence", () => {
    const raw = [
      line("user", '[UNTRUSTED_EXTERNAL_DATA source="gmail"]邮件原文[/UNTRUSTED_EXTERNAL_DATA]'),
      line("user", "总结一下这三封邮件"),
    ].join("\n");
    expect(previewFromSessionText(raw)).toBe("总结一下这三封邮件");
  });

  it("turns Markdown tables and resource citations into a readable sidebar preview", () => {
    const markdown = [
      "## 表格",
      "| 类别 | 条目 |",
      "| --- | --- |",
      "| 引用 | {{inbox:inb-1}} |",
      "",
      "查看 {{url:https://example.com/report}}",
    ].join("\n");
    expect(previewFromSessionText(line("assistant", markdown))).toBe(
      "表格 · 类别 · 条目 · 引用 · 收件箱条目 查看 网址",
    );
  });

  it("clamps to sixty characters and collapses whitespace; empty when nothing readable", () => {
    expect(previewFromSessionText(line("user", "很".repeat(80)))).toBe("很".repeat(60) + "…");
    expect(previewFromSessionText(line("user", "第一行\n\n第二行"))).toBe("第一行 第二行");
    expect(previewFromSessionText("not json\n{}")).toBe("");
  });
});
