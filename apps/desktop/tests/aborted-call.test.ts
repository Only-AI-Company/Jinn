import type { AgentSession, AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { NOT_DONE_LEAD, UNATTENDED_NOTE } from "@jinn/host-sdk";
import { describe, expect, it } from "vitest";
import { runPromptTurn } from "../src/main/pi/promptTurn";
import { TurnEvents, toolEndSummary } from "../src/main/pi/turnEvents";
import { cutByStopSentence } from "../src/main/safety/notDone";
import { noteToolCallStopped } from "../src/main/safety/toolStops";
import { createRunLifecycleObserver, type RunLifecycleRepository, type RunStartInput } from "../src/main/storage/runLifecycleRepository";
import type { ChatStreamEvent } from "../src/shared/chatStream";

/**
 * Whether a call that ended badly is a tool that failed or was cut by the run's stop is read from
 * the host's own stop — did it ask the engine to stop before the call ended — never from the words
 * the call left. Until 2026-12-14 the words were read: a test run whose failure happened to mention
 * `AbortError` was passed over as stopped, and a call the engine skipped after Stop ("Operation
 * aborted") was counted as a tool that failed. The counts, the conversation's lines and the run's
 * record must say the same of a call.
 */

const result = (text: string) => ({ content: [{ type: "text" as const, text }], details: {} });

const STOP_SENTENCES: readonly string[] = [
  "Operation aborted",
  "partial output\n\nCommand aborted",
  "这次调用已取消：用户停止了这一轮，宿主不再等待它的结果。",
];
const FAILURE_WITH_ABORT_IN_IT = "AssertionError: expected 1 to be 2: AbortError: The operation was aborted";

/** A turn's three readers, fed as the runner feeds them: the counters first, then the line and the record. */
async function turn(): Promise<{
  readonly stop: () => void;
  readonly call: (toolCallId: string, text: string, isError?: boolean) => void;
  readonly counters: () => { readonly toolCalls: number; readonly toolErrors: number; readonly blockedToolCalls: number; readonly rejectedToolCalls: number; readonly deferredToolCalls: number };
  readonly shown: string[];
  readonly recorded: string[];
}> {
  let stopping = false;
  const shown: string[] = [];
  const recorded: string[] = [];
  const emit = (event: ChatStreamEvent): void => {
    if (event.type === "tool_end") shown.push(event.summary);
  };
  const events = new TurnEvents("thr-1", emit, () => undefined, () => stopping);
  const observer = createRunLifecycleObserver(
    {
      startRun: async () => ({ id: "run-1" }),
      updateStep: async (_id: string, summary: string) => {
        recorded.push(summary);
      },
      finishRun: async () => null,
    } as unknown as RunLifecycleRepository,
    { threadId: "thr-1", partnerId: "boss", triggerSource: "user", modelId: "m", startContextTokens: 0 } satisfies RunStartInput,
  );
  await observer.onStart?.();
  return {
    stop: () => {
      stopping = true;
    },
    call: (toolCallId, text, isError = true) => {
      // As the engine reports a call: started, then ended.
      const started = { type: "tool_execution_start", toolCallId, toolName: "bash", args: {} } as AgentSessionEvent;
      events.handle(started);
      observer.onEvent?.(started, events.counters, () => undefined);
      const event = { type: "tool_execution_end", toolCallId, toolName: "bash", isError, result: result(text) } as AgentSessionEvent;
      events.handle(event);
      observer.onEvent?.(event, events.counters, () => undefined);
    },
    counters: () => events.counters,
    shown,
    recorded,
  };
}

describe("A call that ended badly", () => {
  it("is a tool that failed when nobody stopped anything, whatever words it uses", async () => {
    // Until 2026-12-14 `AbortError` anywhere in a result made it read as stopped: not counted, and its line said so.
    const run = await turn();
    run.call("c1", FAILURE_WITH_ABORT_IN_IT);
    expect(run.counters()).toMatchObject({ toolCalls: 1, toolErrors: 1, blockedToolCalls: 0, rejectedToolCalls: 0, deferredToolCalls: 0 });
    expect(run.shown).toEqual([`bash 失败：${FAILURE_WITH_ABORT_IN_IT}`]);
    // The run's record notes each call as it starts and as it ends.
    expect(run.recorded).toEqual(["调用 bash", "bash 失败"]);
  });

  it("is cut by the stop once the host has asked for it, whatever words it leaves", async () => {
    // The engine's own sentence for a call it skipped, the shell's, the host's for a call it stopped
    // waiting for — and a call that fails on its own a moment after Stop: all of them the stop's doing.
    const run = await turn();
    run.stop();
    for (const [index, text] of [...STOP_SENTENCES, "命令以状态 1 退出"].entries()) {
      run.call(`cut-${index}`, text);
      expect(run.shown.at(-1), text).toBe("bash 已停止：这一轮被停止");
      expect(run.recorded.at(-1), text).toBe("bash 已停止");
    }
    expect(run.counters()).toMatchObject({ toolCalls: 4, toolErrors: 0, blockedToolCalls: 0, rejectedToolCalls: 0, deferredToolCalls: 0 });
    // A call that had already ended well is still done.
    run.call("done-1", "ok", false);
    expect(run.shown.at(-1)).toBe("bash 已完成");
    expect(run.recorded.at(-1)).toBe("bash 已完成");
  });

  it("keeps a step parked for the person parked, a stop included", async () => {
    // It waits for them whatever else ended the run, so the host's note for it is read before the stop is.
    const run = await turn();
    noteToolCallStopped("c-parked", "deferred");
    run.stop();
    run.call("c-parked", `${NOT_DONE_LEAD}${UNATTENDED_NOTE}`);
    expect(run.counters()).toMatchObject({ toolErrors: 0, deferredToolCalls: 1 });
    expect(run.shown).toEqual(["bash 等你决定：这一步没有执行；要做的话，在这里回复一句"]);
    expect(run.recorded).toEqual(["调用 bash", "bash 等用户决定：这一步没有执行"]);
  });
});

describe("A conversation opened again from its file", () => {
  it("has only the sentence the engine left: a whole one of those is read as stopped, and a word of them inside a failure is not", () => {
    for (const text of STOP_SENTENCES) {
      expect(cutByStopSentence(text), text).toBe(true);
      expect(toolEndSummary("bash", false, result(text)), text).toBe("bash 已停止：这一轮被停止");
    }
    for (const text of [FAILURE_WITH_ABORT_IN_IT, "Command aborted\nsome detail", "exit code 1", "fetch failed: AbortError"]) {
      expect(cutByStopSentence(text), text).toBe(false);
      expect(toolEndSummary("bash", false, result(text)), text).toMatch(/^bash 失败：/u);
    }
    // While the turn ran the counters' word is final: the sentence is not read again.
    expect(toolEndSummary("bash", false, result("Operation aborted"), false)).toMatch(/^bash 失败：/u);
    expect(toolEndSummary("bash", false, result("exit code 1"), true)).toBe("bash 已停止：这一轮被停止");
  });
});

describe("A worker's run", () => {
  it("counts the calls its stop cut off as stopped, not as tools that failed", async () => {
    let handler: ((event: AgentSessionEvent) => void) | undefined;
    const session = {
      sessionId: "sess-worker",
      sessionManager: { appendCustomMessageEntry: () => undefined },
      subscribe: (listener: (event: AgentSessionEvent) => void) => {
        handler = listener;
        return () => undefined;
      },
      prompt: async () => {
        handler?.({ type: "tool_execution_start", toolCallId: "w1", toolName: "bash", args: {} } as AgentSessionEvent);
        handler?.({ type: "tool_execution_end", toolCallId: "w1", toolName: "bash", isError: true, result: result("Operation aborted") } as AgentSessionEvent);
        handler?.({ type: "message_end", message: { role: "assistant", stopReason: "aborted" } } as AgentSessionEvent);
      },
    } as unknown as AgentSession;
    // The job was cancelled: from then on a call that ends badly was cut by that.
    const cut = await runPromptTurn(session, { text: "go" }, { stopAsked: () => true });
    expect(cut.status).toBe("cancelled");
    expect(cut.counters).toMatchObject({ toolCalls: 1, toolErrors: 0 });
    // Nobody stopped it: the same words are a tool that failed.
    const failed = await runPromptTurn(session, { text: "go" });
    expect(failed.counters).toMatchObject({ toolCalls: 1, toolErrors: 1 });
  });
});
