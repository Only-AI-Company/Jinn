import { testScopeResolver } from "./helpers/testScope";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import safetyExtension from "../../../packages/pi-ext-safety/src/index";
import { setJinnHostBridge, type JinnHostBridge, type SafetyToolEvaluationResult } from "../src/shared/hostBridge";

/**
 * The safety extension is where every tool call of every session passes before it runs. Its one job
 * is to never let a call through unchecked.
 */

type ToolCallHandler = (event: { toolName: string; toolCallId: string; input: Record<string, unknown> }, ctx: unknown) => Promise<unknown>;

function loadToolCallHandler(evaluate?: (input: { toolName: string; toolCallId: string }) => SafetyToolEvaluationResult): ToolCallHandler {
  const handlers = new Map<string, ToolCallHandler>();
  if (evaluate) {
    setJinnHostBridge({
      protocolVersion: 1,
      resolveThreadId: (id: string) => id,
      safety: { evaluateToolCall: async (input: { toolName: string; toolCallId: string }) => evaluate(input) },
    } as unknown as JinnHostBridge, testScopeResolver);
  } else {
    setJinnHostBridge(null);
  }
  safetyExtension({
    on: (event: string, handler: ToolCallHandler) => void handlers.set(event, handler),
    getAllTools: () => [],
  } as unknown as ExtensionAPI);
  return handlers.get("tool_call")!;
}

const call = (handler: ToolCallHandler, toolName = "read"): Promise<unknown> =>
  handler(
    { toolName, toolCallId: "c1", input: { path: "/etc/hosts" } },
    { sessionManager: { getSessionId: () => "pi-session", getSessionFile: () => undefined }, cwd: "/tmp" },
  );

afterEach(() => {
  setJinnHostBridge(null);
});

describe("The safety extension in front of every tool call", () => {
  it("lets nothing run when the host is not there to check it", async () => {
    const block = (await call(loadToolCallHandler())) as { block: boolean; reason: string };
    expect(block.block).toBe(true);
    expect(block.reason).toContain("没有执行");
  });

  it("lets a checked call through, and stops a refused one with the host's reason", async () => {
    const allowed = await call(loadToolCallHandler(() => ({ allow: true, threadId: "thr-1" })));
    expect(allowed).toBeUndefined();

    const refused = (await call(
      loadToolCallHandler(() => ({ allow: false, stopped: "blocked", threadId: "thr-1", reason: "当前对话尚未绑定本地工作目录，已阻止执行本地命令。" })),
      "bash",
    )) as { block: boolean; reason: string };
    expect(refused).toEqual({ block: true, reason: "当前对话尚未绑定本地工作目录，已阻止执行本地命令。" });
  });

  it("promotes details.ok=false to Pi native isError while preserving not_found and partial outcomes (21)", async () => {
    const handlers = new Map<string, (event: Record<string, unknown>, ctx: unknown) => Promise<unknown>>();
    setJinnHostBridge({
      protocolVersion: 1,
      resolveThreadId: (id: string) => id,
      safety: {
        evaluateToolCall: async () => ({ allow: true, threadId: "thr-1" }),
        finishApprovedToolCall: async () => undefined,
        redactSecrets: async (text: string) => text,
        spillLargeOutput: async (_name: string, text: string) => ({ totalBytes: text.length, blobPath: "/tmp/spill.txt" }),
      },
    } as unknown as JinnHostBridge, testScopeResolver);
    safetyExtension({
      on: (event: string, handler: (e: Record<string, unknown>, ctx: unknown) => Promise<unknown>) => void handlers.set(event, handler),
      getAllTools: () => [],
    } as unknown as ExtensionAPI);
    const onToolResult = handlers.get("tool_result")!;
    const ctx = { sessionManager: { getSessionId: () => "pi-session", getSessionFile: () => undefined } };

    // Real failure marked only with details.ok=false is promoted to native isError=true.
    const failed = (await onToolResult(
      {
        toolName: "task_delete",
        toolCallId: "tc-fail",
        isError: false,
        content: [{ type: "text", text: "删除任务需要提供 id；什么都没有删。" }],
        details: { ok: false },
      },
      ctx,
    )) as { isError?: boolean } | undefined;
    expect(failed?.isError).toBe(true);

    // No-match and partial-success outcomes stay non-error while carrying structured outcome evidence.
    const notFound = await onToolResult(
      {
        toolName: "partner_job_status",
        toolCallId: "tc-miss",
        isError: false,
        content: [{ type: "text", text: "Partner job job-9 not found." }],
        details: { ok: true, outcome: "not_found" },
      },
      ctx,
    );
    expect(notFound).toBeUndefined();

    const partial = await onToolResult(
      {
        toolName: "gmail_sync_inbox",
        toolCallId: "tc-partial",
        isError: false,
        content: [{ type: "text", text: "{\"ingestedCount\":2,\"failures\":[{\"account\":\"b@mail.example\",\"error\":\"401\"}]}" }],
        details: { ok: true, outcome: "partial", failedCount: 1 },
      },
      ctx,
    );
    expect(partial).toBeUndefined();
  });
});
