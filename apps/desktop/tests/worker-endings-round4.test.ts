import { describe, expect, it } from "vitest";
import { acpRunEnd, parkedNote, type WorkerRunEnd } from "../src/main/partners/workerRunEnd";

/**
 * How a partner agent's run ended when something stronger than its last words came first (until
 * 2026-12-14 a step handed back was dropped from a report that also said "cut off", and an agent
 * that reached its own limit, or refused to go on, came back completed).
 */

describe("a handed-back step on every ending", () => {
  it("is still said when the run was cut off, stopped or failed", () => {
    for (const status of ["needs_user", "completed", "failed", "cancelled"] as const) {
      const end: WorkerRunEnd = { status, parkedSteps: 2 };
      expect(parkedNote(end), status).toBe("\n\n另有 2 步需要用户决定，没有执行。");
      expect(parkedNote({ status, parkedSteps: 0 }), status).toBe("");
    }
  });
});

describe("how a partner agent's run ended", () => {
  const outcome = (stopReason: string, text = ""): { readonly stopReason: string; readonly exitCode: number; readonly text: string; readonly stderr: string } => ({
    stopReason,
    exitCode: 0,
    text,
    stderr: "",
  });

  it("reads an answer the agent's own limit cut off, and a refusal to go on, as not done", () => {
    for (const stopReason of ["max_tokens", "max_turn_requests", "refusal"]) {
      const result = acpRunEnd(outcome(stopReason, "第一步做完了，第二步"), false, 0);
      expect(result.end.status, stopReason).toBe("failed");
    }
    expect(acpRunEnd(outcome("max_tokens", "第一步做完了，第二步"), false, 0).summary).toBe(
      "模型输出被截断，任务可能没有做完；它写到这里的：第一步做完了，第二步",
    );
    expect(acpRunEnd(outcome("refusal"), false, 0).summary).toBe("ACP Agent 执行失败。");
  });

  it("claims nothing for an agent that wrote nothing, and keeps a handed-back step on every ending", () => {
    // Until 2026-12-14 this read "ACP Agent 已完成委派任务。" beside a step waiting for the person.
    expect(acpRunEnd(outcome("end_turn"), false, 1)).toEqual({ end: { status: "needs_user", parkedSteps: 1 }, summary: "（它没有留下文字汇报。）\n\n另有 1 步需要用户决定，没有执行。" });
    expect(acpRunEnd(outcome("cancelled"), false, 0).summary).toBe("任务已取消。");
    expect(acpRunEnd(outcome("max_tokens", "做到一半"), false, 1).summary).toBe(
      "模型输出被截断，任务可能没有做完；它写到这里的：做到一半\n\n另有 1 步需要用户决定，没有执行。",
    );
    expect(acpRunEnd(outcome("end_turn", "都做好了。"), false, 0).summary).toBe("都做好了。");
  });
});
