import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatStreamEvent } from "../src/shared/chatStream";
import { UNATTENDED_NOTE } from "../src/main/safety/approvalNotes";
import { heldStepOfText } from "../src/main/safety/notDone";
import { TurnEvents, failureReason, toolEndSummary } from "../src/main/pi/turnEvents";

/** Synthetic Pi events carry only the fields `TurnEvents` reads; one cast keeps each case one line. */
function ev(event: unknown): AgentSessionEvent {
  return event as AgentSessionEvent;
}

const textResult = (text: string): unknown => ({ content: [{ type: "text", text }] });

describe("TurnEvents: Pi events → UI stream events and telemetry counters", () => {
  let events: ChatStreamEvent[];
  let turn: TurnEvents;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    events = [];
    turn = new TurnEvents("thr-1", (event) => events.push(event));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("announces that it is waiting for the model as soon as the turn begins", () => {
    expect(events).toEqual([{ type: "activity", threadId: "thr-1", phase: "waiting_model" }]);
  });

  it("reports thinking and writing as phases with a size — never the content", () => {
    turn.handle(ev({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "秘密推理" } }));
    turn.handle(ev({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "答案" } }));

    expect(events[1]).toEqual({ type: "activity", threadId: "thr-1", phase: "thinking", chars: 4 });
    expect(events[2]).toEqual({ type: "text_delta", threadId: "thr-1", delta: "答案" });
    expect(events[3]).toEqual({ type: "activity", threadId: "thr-1", phase: "writing", chars: 2 });
    // The reasoning text itself never leaves the main process.
    expect(JSON.stringify(events)).not.toContain("秘密推理");
  });

  it("throttles size updates inside a phase, and counts them cumulatively", () => {
    turn.handle(ev({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "ab" } }));
    vi.advanceTimersByTime(200);
    turn.handle(ev({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "cd" } }));
    expect(events.filter((event) => event.type === "activity")).toHaveLength(2);

    vi.advanceTimersByTime(400);
    turn.handle(ev({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "ef" } }));
    const activities = events.filter((event) => event.type === "activity");
    expect(activities).toHaveLength(3);
    expect(activities[2]).toMatchObject({ phase: "thinking", chars: 6 });
  });

  it("names the running tool, then goes back to waiting once the result returns to the model", () => {
    turn.handle(ev({ type: "tool_execution_start", toolCallId: "c1", toolName: "bash", args: { command: "ls" } }));
    turn.handle(ev({ type: "tool_execution_end", toolCallId: "c1", toolName: "bash", isError: false, result: textResult("a.txt") }));

    expect(events[1]).toMatchObject({ type: "tool_start", toolName: "bash", argsPreview: '{"command":"ls"}' });
    expect(events[2]).toEqual({ type: "activity", threadId: "thr-1", phase: "running_tool", toolName: "bash" });
    expect(events[3]).toMatchObject({ type: "tool_end", ok: true, summary: "bash 已完成", outputPreview: "a.txt" });
    expect(events[4]).toEqual({ type: "activity", threadId: "thr-1", phase: "waiting_model" });
    expect(turn.counters).toMatchObject({ toolCalls: 1, toolErrors: 0, errorBreakdown: {} });
  });

  it("puts the real reason of a failed tool into the digest and the error counters", () => {
    turn.handle(ev({ type: "tool_execution_start", toolCallId: "c1", toolName: "bash", args: { command: "x" } }));
    turn.handle(
      ev({
        type: "tool_execution_end",
        toolCallId: "c1",
        toolName: "bash",
        isError: true,
        result: textResult("noise line\nzsh: operation not permitted: security\nCommand exited with code 126"),
      }),
    );

    // The incident's own wording: a command the sandbox refused is named as such, not by its raw error line.
    expect(events[3]).toMatchObject({ type: "tool_end", ok: false, summary: "bash 失败：命令被安全策略拦截" });
    expect(turn.counters).toMatchObject({ toolCalls: 1, toolErrors: 1, errorBreakdown: { bash: 1 } });
  });

  it("says a call the person did not approve was not done, not that it failed; a call a rule stopped is still a failed one", () => {
    turn.handle(ev({ type: "tool_execution_start", toolCallId: "c1", toolName: "bash", args: { command: "git push" } }));
    turn.handle(
      ev({
        type: "tool_execution_end",
        toolCallId: "c1",
        toolName: "bash",
        isError: true,
        result: textResult("这次操作没有执行：被打回了，修改意见是「先别推」。没有任何外部改动。"),
      }),
    );

    expect(events[3]).toMatchObject({
      type: "tool_end",
      ok: false,
      held: "not-run",
      summary: "bash 未执行：被打回了，修改意见是「先别推」。没有任何外部改动。",
    });
    expect(toolEndSummary("write", false, textResult("这次操作没有执行：没有得到批准。没有任何外部改动。"))).toBe(
      "write 未执行：没有得到批准。没有任何外部改动。",
    );
    // The workspace boundary writes its own sentence, and what it stopped is a failed call.
    const outside = "已阻止写入授权工作目录之外的路径（/etc/hosts）。请在输入栏绑定对应目录后再重试；原文件未受影响。";
    expect(heldStepOfText(outside)).toBeUndefined();
    expect(toolEndSummary("write", false, textResult(outside))).toBe(`write 失败：${outside}`);
  });

  it("a step parked for the person waits for them: apart from a refusal, and apart from a tool that failed", () => {
    const end = (toolCallId: string, toolName: string, text: string): void => {
      turn.handle(ev({ type: "tool_execution_start", toolCallId, toolName, args: {} }));
      turn.handle(ev({ type: "tool_execution_end", toolCallId, toolName, isError: true, result: textResult(text) }));
    };
    end("c1", "bash", `这次操作没有执行：${UNATTENDED_NOTE}`);
    end("c2", "write", "这次操作没有执行：没有得到批准。没有任何外部改动。");
    end("c3", "bash", "fatal: not a git repository");
    // A card nobody answered in time is a step that was not let through, not a call that failed.
    end("c4", "gmail_send", "这次操作没有执行：审批已超时未确认，本次不可逆外发操作未执行。");

    const ended = events.filter((event) => event.type === "tool_end");
    // What follows the lead in the result is written for the model (what to put in its report); the
    // row says only what the person needs. Until 2026-12-13 it quoted all of it.
    // Said to the person who may be sitting right there (a run they started by hand parks steps too),
    // so it does not claim nobody was watching; and it says what to do about it.
    expect(ended[0]).toMatchObject({ ok: false, held: "parked", summary: "bash 等你决定：这一步没有执行；要做的话，在这里回复一句" });
    expect(ended[1]).toMatchObject({ ok: false, held: "not-run", summary: "write 未执行：没有得到批准。没有任何外部改动。" });
    expect(ended[2]).toMatchObject({ ok: false, summary: "bash 失败：fatal: not a git repository" });
    expect(ended[2]?.held).toBeUndefined();
    expect(ended[3]).toMatchObject({ ok: false, held: "not-run", summary: "gmail_send 未执行：审批已超时未确认，本次不可逆外发操作未执行。" });
  });

  it("opens a new paragraph when the model writes again after a tool call", () => {
    turn.handle(ev({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "先查一下。" } }));
    turn.handle(ev({ type: "tool_execution_start", toolCallId: "c1", toolName: "read", args: {} }));
    turn.handle(ev({ type: "tool_execution_end", toolCallId: "c1", toolName: "read", isError: false, result: textResult("ok") }));
    turn.handle(ev({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "结论是…" } }));
    turn.handle(ev({ type: "tool_execution_start", toolCallId: "c2", toolName: "read", args: {} }));
    turn.handle(ev({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "\n- 项目" } }));

    const deltas = events.flatMap((event) => (event.type === "text_delta" ? [event.delta] : []));
    // A delta that already starts with a newline is not doubled.
    expect(deltas).toEqual(["先查一下。", "\n\n结论是…", "\n- 项目"]);
  });

  it("sums usage over every model round and keeps the last stop reason", () => {
    turn.handle(ev({ type: "message_end", message: { role: "assistant", usage: { input: 10, output: 5 }, stopReason: "toolUse" } }));
    turn.handle(ev({ type: "message_end", message: { role: "assistant", usage: { input: 20, output: 7 }, stopReason: "length" } }));
    turn.handle(ev({ type: "message_end", message: { role: "user", content: [] } }));

    expect(turn.counters).toMatchObject({ totalInputTokens: 30, totalOutputTokens: 12, lastStopReason: "length" });
  });
});

describe("Failure reason: the first line that reads like an error", () => {
  it("skips earlier output that is not an error", () => {
    expect(failureReason(textResult("building…\nerror TS2322: Type 'string' is not assignable"))).toBe(
      "error TS2322: Type 'string' is not assignable",
    );
    expect(failureReason(textResult("没有权限写入该目录"))).toBe("没有权限写入该目录");
  });

  it("falls back to the first line and truncates long ones", () => {
    expect(failureReason(textResult("  just text  "))).toBe("just text");
    expect(failureReason(textResult("x".repeat(300)))).toHaveLength(161);
  });

  it("names a call the tool's own definition refused — for a browser call, by what was missing", () => {
    const noIntent = 'Validation failed for tool "mcp__browser__browser_click":\n  - intent: missing\n\nReceived arguments:\n{\n  "element": "归档"\n}';
    expect(failureReason(textResult(noIntent))).toBe("助手没有写对这次操作是哪一类，没有执行；它会补上以后重来");
    expect(toolEndSummary("mcp__browser__browser_click", false, textResult(noIntent))).toBe(
      "mcp__browser__browser_click 失败：助手没有写对这次操作是哪一类，没有执行；它会补上以后重来",
    );
    expect(failureReason(textResult('Validation failed for tool "read":\n  - path: Invalid input: expected string'))).toBe(
      "助手给出的参数不完整或不对，没有执行",
    );
  });

  it("is undefined when the tool said nothing", () => {
    expect(failureReason(textResult(""))).toBeUndefined();
    expect(failureReason(undefined)).toBeUndefined();
    expect(toolEndSummary("bash", false, undefined)).toBe("bash 执行出错");
    expect(toolEndSummary("read", true, textResult("anything"))).toBe("read 已完成");
  });

  it("says what the sandbox refused, when its own hint names it", () => {
    expect(
      failureReason(textResult("zsh: operation not permitted: cat\n系统沙箱拒绝读取「…/.ssh/id_rsa」：它属于凭据隔离范围，Jinn 不读取这类文件。")),
    ).toBe("命令被安全策略拦截（读取「…/.ssh/id_rsa」被拒绝）");
    expect(failureReason(textResult("沙箱里的命令连不上系统钥匙串：需要已保存凭据的操作在这里会失败。"))).toBe(
      "沙箱里连不上系统钥匙串，需要已保存凭据的命令在这里会失败",
    );
  });

  it("names failures met often in Chinese; anything else keeps its own line", () => {
    expect(failureReason(textResult("curl: (28) Connection timed out after 30001 milliseconds"))).toBe("等待超时，对方没有及时响应");
    expect(failureReason(textResult("curl: (6) Could not resolve host: example.com"))).toBe("域名解析失败，请检查网址和网络");
    expect(failureReason(textResult("cat: no such file or directory: a.txt"))).toBe("找不到文件或目录");
    expect(failureReason(textResult("zsh: command not found: foo"))).toBe("命令不存在或没有安装");
    expect(failureReason(textResult("Error: Unexpected token < in JSON at position 0"))).toBe("内容格式有误，无法解析");
    expect(failureReason(textResult("HTTP 429 Too Many Requests: daily quota exceeded"))).toBe("外部服务配额已用尽或触发限流，请稍后再试或切换工具");
    expect(failureReason(textResult("HTTP 401 Unauthorized: invalid_api_key"))).toBe("外部服务鉴权失败，请检查 API Key 或授权状态");
    expect(failureReason(textResult("npm ERR! code ELIFECYCLE"))).toBe("npm ERR! code ELIFECYCLE");
  });

  it("a call the person stopped is said as stopped, not as a failure", () => {
    expect(toolEndSummary("bash", false, "Command aborted")).toBe("bash 已停止：这一轮被停止");
    expect(toolEndSummary("bash", false, "output so far\n\nCommand aborted")).not.toMatch(/失败/u);
    expect(toolEndSummary("bash", false, "exit code 1")).toMatch(/失败/u);
    // The engine's sentence as the last line of its output is a stop; a word of it inside a failure is not.
    expect(toolEndSummary("bash", false, "Command aborted\nsome detail")).toMatch(/失败/u);
  });
});
