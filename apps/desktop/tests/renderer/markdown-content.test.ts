import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { MarkdownContent } from "@/components/ui/markdown-content";

describe("MarkdownContent", () => {
  it("renders resource citations as chips inside GFM tables and paragraphs", () => {
    const html = renderToStaticMarkup(
      createElement(MarkdownContent, {
        content: [
          "| 类别 | 条目 |",
          "| --- | --- |",
          "| 引用 | {{inbox:inbox-test}} |",
          "",
          "见 {{inbox:inbox-test}}。",
          "网页：{{url:https://example.com/report}}",
        ].join("\n"),
      }),
    );
    expect(html).toContain("<table");
    expect(html).toContain('data-resource-ref="inbox:inbox-test"');
    expect(html).toContain('data-resource-ref="url:https://example.com/report"');
    expect(html).not.toContain("{{inbox:");
    expect(html).not.toContain("{{url:");
  });
});
