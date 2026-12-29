import { afterEach, describe, expect, it } from "vitest";
import { setJinnHostBridge } from "@jinn/host-sdk";
import type { JinnHostBridge } from "@jinn/host-sdk";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerTaskTools } from "../../../packages/pi-ext-memory/src/taskTool";

/**
 * Task tool family field gates (split from mega task_manage into task_read / task_update /
 * task_plan / task_collaborate / task_delete): verifies strict action field whitelists, CAS
 * enforcement, unified completionNote (ordinary complete + collaboration settle), required
 * arrange operationId, and destructiveHint on task_delete.
 */

interface CapturedTool {
  readonly name: string;
  readonly exposure?: "direct" | "deferred";
  readonly annotations?: {
    readonly readOnlyHint?: boolean;
    readonly openWorldHint?: boolean;
    readonly destructiveHint?: boolean;
  };
  readonly execute: (
    toolCallId: string,
    params: Record<string, unknown>,
    signal: AbortSignal,
    onUpdate: unknown,
    ctx: { sessionManager: { getSessionId: () => string; getSessionFile?: () => string | null } },
  ) => Promise<{
    readonly content: readonly { readonly type: string; readonly text: string }[];
    readonly details?: Record<string, unknown>;
  }>;
}

function captureTools(): Map<string, CapturedTool> {
  const captured = new Map<string, CapturedTool>();
  const pi = {
    registerTool: (definition: CapturedTool) => {
      captured.set(definition.name, definition);
    },
  } as unknown as ExtensionAPI;
  registerTaskTools(pi);
  return captured;
}

const ctx = { sessionManager: { getSessionId: () => "sess-tool", getSessionFile: () => null } };

const taskFlowCalls: unknown[] = [];
const settleCalls: unknown[] = [];
const arrangeCalls: unknown[] = [];
const reopenCalls: unknown[] = [];
const removeCalls: string[] = [];
let bridge: JinnHostBridge | null = null;

afterEach(() => {
  setJinnHostBridge(null);
  bridge = null;
  taskFlowCalls.length = 0;
  settleCalls.length = 0;
  arrangeCalls.length = 0;
  reopenCalls.length = 0;
  removeCalls.length = 0;
});

function installBridge(): void {
  bridge = {
    protocolVersion: 1,
    resolveThreadId: (id: string) => id,
    goals: {
      listTasks: async () => [],
      listTasksPage: async () => ({ items: [], total: 0, limit: 20, hasMore: false, nextCursor: null }),
      getTask: async () => null,
      upsertTask: async () => {
        throw new Error("fixture: not used in this test");
      },
      removeTask: async (id: string) => {
        removeCalls.push(id);
        return true;
      },
      taskFlow: {
        updateTaskFlowStages: async () => ({ flowVersion: 9, stages: { schemaVersion: 1, items: [] }, wokeStageIds: [] }),
        moveTaskToStage: async () => ({ flowVersion: 9, stages: { schemaVersion: 1, items: [] }, wokeStageIds: [] }),
        updateTaskInputRefs: async (input: { taskId: string; expectedFlowVersion: number }) => {
          taskFlowCalls.push(input);
          return {
            entries: [{ ref: "goal:g1", addedBy: "agent", originThreadId: null, addedAt: "now" }],
            flowVersion: input.expectedFlowVersion + 1,
          };
        },
      },
      collaboration: {
        reopenUpstream: async (input: unknown) => {
          reopenCalls.push(input);
          return { status: "reopened", flowVersion: 4 };
        },
        arrange: async (input: Record<string, unknown>) => {
          arrangeCalls.push(input);
          return {
            taskId: "t",
            revision: 1,
            definitionVersion: 1,
            phase: "plan",
            startedEventId: null,
            hold: "none",
            holdReason: null,
            activeJobId: null,
            deliveryEventId: null,
            verdictEventId: null,
            roles: {
              proposer: null,
              registeredBy: { kind: "agent", id: "m", displayName: "m" },
              planner: null,
              executor: { kind: "partner", id: "w", displayName: "w" },
              reviewer: null,
            },
            criteria: [],
            createdAt: "",
            updatedAt: "",
          };
        },
        settle: async (input: { completedNote: string; expectedFlowVersion?: number }) => {
          settleCalls.push(input);
          return { task: { id: "t", status: "done" } };
        },
      },
    },
  } as unknown as JinnHostBridge;
  setJinnHostBridge(bridge, () => ({ extensionId: "pi-ext-memory", facets: ["goals"] }));
}

describe("split task tools field gates and contracts", () => {
  it("registers the 5 scoped task tools with expected exposure and annotations, and removes legacy task_manage", () => {
    const tools = captureTools();
    expect(Array.from(tools.keys()).sort()).toEqual([
      "task_collaborate",
      "task_delete",
      "task_plan",
      "task_read",
      "task_update",
    ]);
    expect(tools.has("task_manage")).toBe(false);
    expect(tools.get("task_read")?.exposure).toBe("direct");
    expect(tools.get("task_read")?.annotations?.readOnlyHint).toBe(true);
    expect(tools.get("task_update")?.exposure).toBe("direct");
    expect(tools.get("task_plan")?.exposure).toBe("deferred");
    expect(tools.get("task_collaborate")?.exposure).toBe("deferred");
    expect(tools.get("task_delete")?.exposure).toBe("deferred");
    expect(tools.get("task_delete")?.annotations).toMatchObject({
      readOnlyHint: false,
      openWorldHint: false,
      destructiveHint: true,
    });
  });

  it("task_plan update_input_refs forwards expectedFlowVersion and refuses unexpected fields or missing CAS", async () => {
    const planTool = captureTools().get("task_plan")!;
    installBridge();
    const result = await planTool.execute(
      "call-1",
      {
        action: "update_input_refs",
        id: "t-1",
        expectedFlowVersion: 4,
        addRefs: [{ ref: "goal:g1" }],
      },
      new AbortController().signal,
      undefined,
      ctx,
    );
    expect(result.details).toMatchObject({ ok: true, count: 1, flowVersion: 5 });
    expect(taskFlowCalls).toEqual([{ taskId: "t-1", expectedFlowVersion: 4, add: [{ ref: "goal:g1" }] }]);

    await expect(
      planTool.execute(
        "call-2",
        { action: "update_input_refs", id: "t-1", expectedFlowVersion: 4, addRefs: [{ ref: "goal:g1" }], title: "越权字段" },
        new AbortController().signal,
        undefined,
        ctx,
      ),
    ).rejects.toThrow(/当前操作不接受 title/);
    expect(taskFlowCalls).toHaveLength(1);

    await expect(
      planTool.execute(
        "call-3",
        { action: "update_input_refs", id: "t-1", addRefs: [{ ref: "goal:g1" }] },
        new AbortController().signal,
        undefined,
        ctx,
      ),
    ).rejects.toThrow(/expectedFlowVersion/);
    expect(taskFlowCalls).toHaveLength(1);
  });

  it("task_collaborate settle uses unified completionNote, forwards completedNote + expectedFlowVersion, and rejects legacy completedNote", async () => {
    const collabTool = captureTools().get("task_collaborate")!;
    installBridge();

    await collabTool.execute(
      "call-4",
      {
        action: "settle",
        id: "t-1",
        expectedRevision: 3,
        operationId: "op-1",
        expectedFlowVersion: 7,
        completionNote: "依据",
      },
      new AbortController().signal,
      undefined,
      ctx,
    );
    expect(settleCalls).toEqual([
      {
        taskId: "t-1",
        expectedRevision: 3,
        operationId: "op-1",
        requestDigest: expect.any(String),
        completedNote: "依据",
        expectedFlowVersion: 7,
      },
    ]);

    await expect(
      collabTool.execute(
        "call-5",
        {
          action: "settle",
          id: "t-1",
          expectedRevision: 3,
          operationId: "op-2",
          completionNote: "依据",
          addRefs: [],
        },
        new AbortController().signal,
        undefined,
        ctx,
      ),
    ).rejects.toThrow(/当前操作不接受 addRefs/);

    await expect(
      collabTool.execute(
        "call-6",
        {
          action: "settle",
          id: "t-1",
          expectedRevision: 3,
          operationId: "op-3",
          completedNote: "旧字段名",
        },
        new AbortController().signal,
        undefined,
        ctx,
      ),
    ).rejects.toThrow(/当前操作不接受 completedNote[\s\S]*改为 completionNote/);
  });

  it("task_collaborate arrange requires non-empty operationId and rejects dead goalId", async () => {
    const collabTool = captureTools().get("task_collaborate")!;
    installBridge();

    await expect(
      collabTool.execute(
        "call-arr-no-op",
        { action: "arrange", id: "t-1", executorPartnerId: "worker-a", reviewFree: true },
        new AbortController().signal,
        undefined,
        ctx,
      ),
    ).rejects.toThrow(/operationId/);

    await expect(
      collabTool.execute(
        "call-arr-dead-goal",
        { action: "arrange", id: "t-1", operationId: "op-arr-1", executorPartnerId: "worker-a", goalId: "g-1" },
        new AbortController().signal,
        undefined,
        ctx,
      ),
    ).rejects.toThrow(/当前操作不接受 goalId/);
    expect(arrangeCalls).toHaveLength(0);
  });

  it("task_update rejects completedNote on complete and completionNote on non-done upsert; task_delete removes by id", async () => {
    const tools = captureTools();
    const updateTool = tools.get("task_update")!;
    const deleteTool = tools.get("task_delete")!;
    installBridge();

    await expect(
      updateTool.execute(
        "call-7",
        { action: "complete", id: "t-1", completedNote: "旧字段名" },
        new AbortController().signal,
        undefined,
        ctx,
      ),
    ).rejects.toThrow(/当前操作不接受 completedNote[\s\S]*允许字段：id, completionNote[\s\S]*改为 completionNote/);

    await expect(
      updateTool.execute(
        "call-8",
        { action: "upsert", id: "t-1", completionNote: "非 done upsert 误带结项备注" },
        new AbortController().signal,
        undefined,
        ctx,
      ),
    ).rejects.toThrow(/当前操作不接受 completionNote[\s\S]*action='complete'/);

    const delRes = await deleteTool.execute("call-9", { id: "t-1" }, new AbortController().signal, undefined, ctx);
    expect(delRes.details).toMatchObject({ ok: true, outcome: "ok" });
    expect(removeCalls).toEqual(["t-1"]);
  });
});

it("exposes upstream reopening without exposing flow versions or cascade cancellation", async () => {
  installBridge();
  const tools = captureTools();
  expect([...tools.keys()].sort()).toEqual(["task_collaborate", "task_delete", "task_plan", "task_read", "task_update"]);
  const collaborate = tools.get("task_collaborate")!;
  await collaborate.execute("reopen", { action: "reopen_upstream", id: "parent", operationId: "decision-1",
    reopenRequest: { targetTaskIds: ["upstream"], evidenceRefs: ["task:downstream"] }, reason: "Correct the contract" },
    new AbortController().signal, undefined, ctx);
  expect(reopenCalls).toEqual([{ parentTaskId: "parent", operationId: "decision-1", targetTaskIds: ["upstream"],
    feedback: "Correct the contract", evidenceRefs: ["task:downstream"] }]);
  await expect(collaborate.execute("invalid", { action: "reopen_upstream", id: "parent",
    operationId: "decision-1", reopenRequest: { targetTaskIds: ["upstream"] }, reason: "Fix", expectedRevision: 1 },
    new AbortController().signal, undefined, ctx)).rejects.toThrow();
});
