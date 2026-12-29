import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { TaskExecutionSummary } from "@/components/domains/TaskExecutionSummary";

describe("task execution summary", () => {
  it("shows the saved checkpoint and next action together", () => {
    const html = renderToStaticMarkup(createElement(TaskExecutionSummary, {
      progressSummary: "证据已归档",
      nextAction: "客户确认后生成最终报告",
    }));
    expect(html).toContain("证据已归档");
    expect(html).toContain("下一步");
    expect(html).toContain("客户确认后生成最终报告");
  });

  it("omits empty execution fields", () => {
    expect(renderToStaticMarkup(createElement(TaskExecutionSummary, { progressSummary: "", nextAction: null }))).toBe("");
  });
});
