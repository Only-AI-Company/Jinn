import { describe, expect, it } from "vitest";
import { markdownToPlainText } from "@/lib/plainText";

describe("markdownToPlainText", () => {
  it("strips headings, emphasis, blockquotes, links, code fences and Jinn citations cleanly", () => {
    const raw = [
      "## 报价方案",
      "",
      "> 这是**核心亮点**，详见 [文档](https://example.com/doc) 和 {{file:data/channels.md}}。",
      "",
      "支持 `TypeScript` 与 ~~旧版本~~：",
      "```ts",
      "const fee = 3000;",
      "```",
    ].join("\n");

    expect(markdownToPlainText(raw)).toBe(
      [
        "报价方案",
        "",
        "这是核心亮点，详见 文档 和 channels.md。",
        "",
        "支持 TypeScript 与 旧版本：",
        "const fee = 3000;",
      ].join("\n"),
    );
  });
});
