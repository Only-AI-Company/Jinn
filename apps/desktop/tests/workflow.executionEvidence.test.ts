import { expect, it } from "vitest";
import { collectWorkflowExecutionEvidence } from "../src/main/workflow/deliveryExtractor";

it("includes only observed read-only tool calls in the review summary", () => {
  const branch = [
    { type: "message", message: { role: "assistant", content: [
      { type: "toolCall", id: "r", name: "read", arguments: { path: "src/a.ts" } },
      { type: "toolCall", id: "w", name: "write", arguments: { path: "secret.ts" } },
    ] } },
    { type: "message", message: { role: "toolResult", toolCallId: "r", isError: true } },
  ];
  const summary = collectWorkflowExecutionEvidence(branch as never);
  expect(summary).toContain("src/a.ts");
  expect(summary).not.toContain("secret.ts");
  expect(summary).toContain("失败 1 次");
});
