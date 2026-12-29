import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatResource } from "@shared/chatResource";
import type { ChatStreamEvent } from "@shared/chatStream";
import { reduceChatStreamEvent, type ChatReducerSlice } from "@/store/chatEventReducer";
import { stepOutcome } from "@/components/domains/stepLabels";

const FILE: ChatResource = {
  id: "att-1",
  kind: "file",
  name: "简历.pdf",
  size: 1_400_000,
  mimeType: "application/pdf",
  summary: "1.4 MB · 读出 4,120 字",
};
const IMAGE: ChatResource = { id: "img-1", kind: "image", name: "图片.png", size: 2_000, mimeType: "image/png", dataUrl: "data:image/png;base64,AA==" };

function state(overrides: Partial<ChatReducerSlice> = {}): ChatReducerSlice {
  return {
    partners: [],
    messagesByThread: {},
    streamingByThread: {},
    activityByThread: {},
  turnOutcomeByThread: {},
    turnByThread: {},
    draftsByThread: {},
    draftResourcesByThread: {},
    pendingApprovals: [],
    handoffNotice: null,
    activeBrowserProfileId: "default",
    workbenchOpen: false,
    ...overrides,
  };
}

function userMessage(text: string, resources?: readonly ChatResource[], id = "u1") {
  return { id, role: "user" as const, authorName: "你", text, resources, createdAt: "2026-12-04T00:00:00.000Z" };
}

function apply(current: ChatReducerSlice, event: ChatStreamEvent): ChatReducerSlice {
  return { ...current, ...reduceChatStreamEvent(current, event).patch };
}

function startTurn(threadId: string, turnId: string, triggerSource: "user" | "rhythm" = "user"): ChatStreamEvent {
  return { type: "turn_start", threadId, turnId, partnerId: "boss", triggerSource };
}

function endTurn(
  turnId: string,
  status: "completed" | "truncated" | "failed" | "cancelled",
  extra: { error?: string; forced?: true; undeliveredSteers?: number; assistantResources?: readonly ChatResource[] } = {},
): ChatStreamEvent {
  return { type: "turn_end", threadId: "t", turnId, status, ...extra };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("chat event reducer: a turn from start to end", () => {
  it("does not create a second timeline receipt; the durable worker callback owns the visible result", () => {
    const event: ChatStreamEvent = {
      type: "partner_job_finished",
      threadId: "t",
      job: {
        id: "job-42",
        parentThreadId: "t",
        partnerId: "claude-dev",
        runtime: "acp",
        prompt: "核验平台",
        cwd: "/tmp/work",
        externalSessionId: "external-42",
        status: "completed",
        resultSummary: "核验完成",
        artifacts: [],
        tokenUsageJson: null,
        createdAt: "2026-12-27T10:00:00.000Z",
        finishedAt: "2026-12-27T10:05:00.000Z",
      },
    };

    const current = apply(state(), event);
    expect(current.messagesByThread.t ?? []).toHaveLength(0);
    expect(current).toBeDefined();
  });
  it("a running turn records what it is doing, and its own end clears it", () => {
    let current = apply(state(), startTurn("t", "turn-1"));
    expect(current.streamingByThread.t).toBe(true);
    expect(current.messagesByThread.t).toHaveLength(1);

    current = apply(current, { type: "activity", threadId: "t", phase: "thinking", chars: 120 });
    expect(current.activityByThread.t).toMatchObject({ phase: "thinking", chars: 120 });

    current = apply(current, { type: "activity", threadId: "t", phase: "running_tool", toolName: "bash" });
    expect(current.activityByThread.t).toMatchObject({ phase: "running_tool", toolName: "bash", chars: undefined });

    current = apply(current, endTurn("turn-1", "completed"));
    expect(current.streamingByThread.t).toBe(false);
    expect(current.activityByThread.t).toBeUndefined();
    expect(current.turnByThread.t).toBeUndefined();
  });

  it("the clock of a phase starts once: size updates inside a phase keep it, a new phase restarts it", () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    let current = apply(state(), startTurn("t", "turn-1"));
    current = apply(current, { type: "activity", threadId: "t", phase: "thinking", chars: 100 });
    const startedAt = current.activityByThread.t?.at;

    // The main process repeats the phase every half second with the new size.
    vi.setSystemTime(10_500);
    current = apply(current, { type: "activity", threadId: "t", phase: "thinking", chars: 180 });
    vi.setSystemTime(11_000);
    current = apply(current, { type: "activity", threadId: "t", phase: "thinking", chars: 260 });
    expect(current.activityByThread.t).toMatchObject({ at: startedAt, chars: 260 });

    vi.setSystemTime(12_000);
    current = apply(current, { type: "activity", threadId: "t", phase: "running_tool", toolName: "bash" });
    expect(current.activityByThread.t?.at).toBe(12_000);
  });

  it("after a steer in the middle of a turn, the rest of the answer continues after it instead of being dropped", () => {
    let current = apply(state({ messagesByThread: { t: [userMessage("写一份报告")] } }), startTurn("t", "turn-1"));
    current = apply(current, { type: "text_delta", threadId: "t", delta: "好的，" });

    // What the user typed while the turn was running is appended at once, as is any notice.
    current = { ...current, messagesByThread: { t: [...current.messagesByThread.t!, userMessage("只写要点", undefined, "u2")] } };
    current = apply(current, { type: "text_delta", threadId: "t", delta: "只写要点。" });

    const messages = current.messagesByThread.t ?? [];
    expect(messages.map((message) => [message.role, message.text])).toEqual([
      ["user", "写一份报告"],
      ["assistant", "好的，"],
      ["user", "只写要点"],
      ["assistant", "只写要点。"],
    ]);
    // The turn now writes into the continuation, and still ends as one turn.
    expect(current.turnByThread.t?.assistantMessageId).toBe(messages[3]?.id);
    expect(current.streamingByThread.t).toBe(true);
  });

  it("a step that began before a steer ends in the message it began in", () => {
    let current = apply(state(), startTurn("t", "turn-1"));
    current = apply(current, { type: "tool_start", threadId: "t", toolCallId: "c1", toolName: "bash", summary: "调用 bash" });
    current = { ...current, messagesByThread: { t: [...current.messagesByThread.t!, userMessage("慢一点", undefined, "u2")] } };
    current = apply(current, { type: "tool_start", threadId: "t", toolCallId: "c2", toolName: "read", summary: "调用 read" });
    current = apply(
      current,
      { type: "tool_end", threadId: "t", toolCallId: "c1", toolName: "bash", ok: true, summary: "bash 已完成" },
    );

    const messages = current.messagesByThread.t ?? [];
    expect(messages[0]?.steps?.[0]).toMatchObject({ id: "c1", status: "done" });
    // A later step goes to the continuation, after the user's message.
    expect(messages[2]?.steps?.[0]).toMatchObject({ id: "c2", status: "running" });
  });

  it("a step the host held back before it ran is not a failure, and one parked for the person waits for them", () => {
    let current = apply(state(), startTurn("t", "turn-1"));
    current = apply(current, { type: "tool_start", threadId: "t", toolCallId: "c1", toolName: "bash", summary: "调用 bash" });
    current = apply(current, { type: "tool_start", threadId: "t", toolCallId: "c2", toolName: "write", summary: "调用 write" });
    current = apply(current, { type: "tool_end", threadId: "t", toolCallId: "c1", toolName: "bash", ok: false, held: "parked", summary: "bash 等你决定：没有人守着这次运行" });
    current = apply(current, { type: "tool_end", threadId: "t", toolCallId: "c2", toolName: "write", ok: false, held: "not-run", summary: "write 未执行：被打回了" });

    expect(current.messagesByThread.t?.[0]?.steps).toMatchObject([
      { id: "c1", status: "held", held: "parked", summary: "bash 等你决定：没有人守着这次运行" },
      { id: "c2", status: "held", held: "not-run", summary: "write 未执行：被打回了" },
    ]);
  });

  it("a step the host cut by stopping the turn is interrupted, not failed; one that broke on its own still is a failure", () => {
    let current = apply(state(), startTurn("t", "turn-1"));
    current = apply(current, { type: "tool_start", threadId: "t", toolCallId: "c1", toolName: "bash", summary: "调用 bash" });
    current = apply(current, { type: "tool_start", threadId: "t", toolCallId: "c2", toolName: "bash", summary: "调用 bash" });
    current = apply(current, { type: "tool_end", threadId: "t", toolCallId: "c1", toolName: "bash", ok: false, stopped: true, summary: "bash 已停止：这一轮被停止" });
    current = apply(current, { type: "tool_end", threadId: "t", toolCallId: "c2", toolName: "bash", ok: false, summary: "bash 失败：exit 1" });

    // Until 2026-12-14 the stopped one was shown and counted as a failure, against its own summary and the run's counts.
    const steps = current.messagesByThread.t?.[0]?.steps ?? [];
    expect(steps.map((step) => step.status)).toEqual(["interrupted", "error"]);
    expect(stepOutcome(steps)).toMatchObject({ failed: 1, interrupted: 1 });
  });

  it("keeps one handoff notice per identity so a second handoff never overwrites the first", () => {
    let current = apply(state({ handoffNotices: {} }), {
      type: "handoff_requested",
      threadId: "t1",
      profileId: "p1",
      reason: "登录 A",
      url: "https://a.example/login",
    });
    current = apply(current, {
      type: "handoff_requested",
      threadId: "t2",
      profileId: "p2",
      reason: "登录 B",
      url: "https://b.example/login",
    });
    expect(Object.keys(current.handoffNotices ?? {}).sort()).toEqual(["p1", "p2"]);
    expect(current.handoffNotice?.profileId).toBe("p2");

    current = apply(current, { type: "handoff_expired", threadId: "t1", profileId: "p1", url: "https://a.example/login" });
    expect(Object.keys(current.handoffNotices ?? {})).toEqual(["p2"]);
    expect(current.handoffNotice?.profileId).toBe("p2");
  });

  it("a streaming message that is still empty moves after a notice instead of leaving an empty bubble", () => {
    let current = apply(state(), startTurn("t", "turn-1"));
    current = apply(current, { type: "handoff_expired", threadId: "t", profileId: "default", url: "https://example.com/login" });
    current = apply(current, { type: "text_delta", threadId: "t", delta: "继续。" });

    const messages = current.messagesByThread.t ?? [];
    expect(messages).toHaveLength(2);
    expect(messages.map((message) => message.role)).toEqual(["system", "assistant"]);
    expect(messages[1]?.text).toBe("继续。");
  });

  it("two turns that start in the same millisecond get messages of their own", () => {
    vi.useFakeTimers();
    let current = apply(state(), startTurn("t", "turn-1"));
    current = apply(current, endTurn("turn-1", "completed"));
    current = apply(current, startTurn("t", "turn-2"));

    current = apply(current, { type: "text_delta", threadId: "t", delta: "第二轮。" });

    const messages = current.messagesByThread.t ?? [];
    expect(new Set(messages.map((message) => message.id)).size).toBe(2);
    expect(messages[0]?.text).toBe("");
    expect(messages[1]?.text).toBe("第二轮。");
  });

  it("output of a turn that never started here changes nothing", () => {
    const before = state({ messagesByThread: { t: [userMessage("上一条")] } });
    expect(reduceChatStreamEvent(before, { type: "text_delta", threadId: "t", delta: "多余" }).patch).toEqual({});
    expect(
      reduceChatStreamEvent(before, { type: "tool_start", threadId: "t", toolCallId: "c9", toolName: "bash", summary: "x" }).patch,
    ).toEqual({});
  });
});

describe("chat event reducer: steps and their outcomes", () => {
  it("a failed step keeps the reason the main process sent", () => {
    let current = apply(state(), startTurn("t", "turn-1"));
    current = apply(current, { type: "tool_start", threadId: "t", toolCallId: "c1", toolName: "bash", summary: "调用 bash" });
    current = apply(
      current,
      {
        type: "tool_end",
        threadId: "t",
        toolCallId: "c1",
        toolName: "bash",
        ok: false,
        summary: "bash 失败：命令被安全策略拦截",
        outputPreview: "zsh: operation not permitted: security",
      },
    );
    expect(current.messagesByThread.t?.[0]?.steps?.[0]).toMatchObject({
      status: "error",
      summary: "bash 失败：命令被安全策略拦截",
      outputPreview: "zsh: operation not permitted: security",
    });
  });

  it("a step still marked running when its turn ended is shown as interrupted, never as busy forever", () => {
    let current = apply(state(), startTurn("t", "turn-1"));
    current = apply(current, { type: "tool_start", threadId: "t", toolCallId: "c1", toolName: "browser_inspect", summary: "调用 browser_inspect" });
    current = apply(current, endTurn("turn-1", "cancelled", { forced: true }));

    expect(current.messagesByThread.t?.[0]?.steps?.[0]).toMatchObject({
      status: "interrupted",
      summary: "browser_inspect 没有返回结果（这一轮已经结束）",
    });
  });

  it("a result goes to the first call with its id still waiting, so ids that repeat close in order", () => {
    const start = { type: "tool_start" as const, threadId: "t", toolCallId: "call_1", toolName: "bash", summary: "调用 bash" };
    let current = apply(apply(state(), startTurn("t", "turn-1")), start);
    current = apply(current, start);
    expect(current.messagesByThread.t?.[0]?.steps?.map((step) => step.status)).toEqual(["running", "running"]);

    current = apply(current, { type: "tool_end", threadId: "t", toolCallId: "call_1", toolName: "bash", ok: true, summary: "bash 已完成" });
    expect(current.messagesByThread.t?.[0]?.steps?.map((step) => step.status)).toEqual(["done", "running"]);
  });

  it("the end of a turn that a newer one already replaced leaves the newer one running", () => {
    let current = apply(state(), startTurn("t", "turn-1"));
    current = apply(current, { type: "tool_start", threadId: "t", toolCallId: "c1", toolName: "bash", summary: "调用 bash" });
    // The bookkeeping of the first turn releases the thread just before it reports its end.
    current = apply(current, startTurn("t", "turn-2"));
    current = apply(current, { type: "tool_start", threadId: "t", toolCallId: "c2", toolName: "read", summary: "调用 read" });

    current = apply(current, endTurn("turn-1", "cancelled"));

    expect(current.streamingByThread.t).toBe(true);
    expect(current.turnByThread.t?.turnId).toBe("turn-2");
    // The old turn's step is closed as interrupted; the new turn's is still running; the card is still there.
    expect(current.messagesByThread.t?.flatMap((message) => message.steps ?? []).map((step) => [step.id, step.status])).toEqual([
      ["c1", "interrupted"],
      ["c2", "running"],
    ]);
    expect(current.messagesByThread.t?.at(-1)).toMatchObject({ role: "system", authorName: "已停止" });
  });
});

describe("chat event reducer: how a turn ends", () => {
  it("a failed turn explains itself in plain words and hands the message that started it back — text and resources alike", () => {
    let current = state({ messagesByThread: { t: [userMessage("评价这份简历", [FILE])] }, draftsByThread: { t: "" }, draftResourcesByThread: { t: [] } });
    current = apply(current, startTurn("t", "turn-1"));
    current = apply(current, endTurn("turn-1", "failed", { error: "upstream request timed out after 60000ms" }));

    const messages = current.messagesByThread.t ?? [];
    const card = messages[2];
    expect(card).toMatchObject({ role: "system", authorName: "执行受阻", retryOfMessageId: "u1" });
    expect(card?.text).toContain("本轮未能完成：模型服务响应超时。");
    expect(card?.text).toContain("具体信息：upstream request timed out after 60000ms");
    expect(card?.text).toContain("已经放回输入框");
    expect(current.draftsByThread.t).toBe("评价这份简历");
    expect(current.draftResourcesByThread.t).toEqual([FILE]);
  });

  it("a failure that sending again cannot fix offers no retry", () => {
    let current = apply(state({ messagesByThread: { t: [userMessage("评价这份简历")] }, draftsByThread: { t: "" }, draftResourcesByThread: { t: [] } }), startTurn("t", "turn-1"));
    current = apply(current, endTurn("turn-1", "failed", { error: "Request failed with status 401 Unauthorized" }));

    const card = current.messagesByThread.t?.[2];
    expect(card?.text).toContain("本轮未能完成：模型服务拒绝了这次请求。");
    expect(card?.retryOfMessageId).toBeUndefined();
    // The message is still handed back: it was not consumed.
    expect(current.draftsByThread.t).toBe("评价这份简历");
  });

  it("a turn nobody typed (a rhythm's) puts nothing back and offers nothing to resend", () => {
    let current = state({ messagesByThread: { t: [userMessage("昨天的一条")] } });
    current = apply(current, startTurn("t", "turn-1", "rhythm"));
    current = apply(current, endTurn("turn-1", "failed", { error: "network error" }));

    expect(current.draftsByThread).toEqual({});
    expect(current.draftResourcesByThread).toEqual({});
    expect(current.messagesByThread.t?.[2]?.retryOfMessageId).toBeUndefined();
  });

  it("a message that carried only attachments goes back too", () => {
    let current = state({ messagesByThread: { t: [userMessage("", [FILE])] }, draftsByThread: { t: "" }, draftResourcesByThread: { t: [] } });
    current = apply(current, startTurn("t", "turn-1"));
    current = apply(current, endTurn("turn-1", "failed", { error: "ECONNRESET" }));

    expect(current.draftResourcesByThread.t).toEqual([FILE]);
    expect(current.messagesByThread.t?.[2]?.retryOfMessageId).toBe("u1");
  });

  it("never overwrites what the user is already typing", () => {
    let current = state({
      messagesByThread: { t: [userMessage("上一条", [FILE, IMAGE])] },
      draftsByThread: { t: "正在写的新内容" },
      draftResourcesByThread: { t: [] },
    });
    current = apply(current, startTurn("t", "turn-1"));
    current = apply(current, endTurn("turn-1", "failed", { error: "网络超时" }));

    expect(current.draftsByThread.t).toBe("正在写的新内容");
    expect(current.draftResourcesByThread.t).toEqual([]);
    // Nothing went back on its own. The card says where the message is, and is where it can be put back from.
    expect(current.messagesByThread.t?.[2]).toMatchObject({
      tone: "failure",
      retryOfMessageId: "u1",
      restoreMessageIds: ["u1"],
      text: expect.stringContaining("没有自动放回"),
    });
  });

  it("text goes back even when attachments are already waiting — and the card claims no more than that", () => {
    let current = state({
      messagesByThread: { t: [userMessage("评价这份简历", [FILE])] },
      draftsByThread: { t: "" },
      draftResourcesByThread: { t: [IMAGE] },
    });
    current = apply(current, startTurn("t", "turn-1"));
    current = apply(current, endTurn("turn-1", "failed", { error: "ECONNRESET" }));

    expect(current.draftsByThread.t).toBe("评价这份简历");
    expect(current.draftResourcesByThread.t).toEqual([IMAGE]);
    const card = current.messagesByThread.t?.[2];
    expect(card?.text).toContain("文字已经放回输入框");
    expect(card?.text).not.toContain("附件已经放回");
    expect(card).toMatchObject({ restoreMessageIds: ["u1"] });
  });

  it("the end of a turn a newer one replaced puts nothing back: the newer turn's message is not its to hand back", () => {
    let current = state({
      messagesByThread: { t: [userMessage("第一条", undefined, "u1")] },
      draftsByThread: { t: "" },
      draftResourcesByThread: { t: [] },
    });
    current = apply(current, startTurn("t", "turn-1"));
    current = { ...current, messagesByThread: { t: [...current.messagesByThread.t!, userMessage("第二条", undefined, "u2")] } };
    current = apply(current, startTurn("t", "turn-2"));
    current = apply(current, endTurn("turn-1", "failed", { error: "network error" }));

    expect(current.turnByThread.t?.turnId).toBe("turn-2");
    expect(current.draftsByThread.t).toBe("");
    expect(current.messagesByThread.t?.at(-1)).toMatchObject({
      retryOfMessageId: undefined,
      restoreMessageIds: undefined,
      text: expect.stringContaining("历史记录与草稿不受影响"),
    });
  });

  it("steers that never reached the model go back when the turn is stopped: the newest, which are the ones still queued", () => {
    const steered = (text: string, id: string) => ({ ...userMessage(text, undefined, id), authorName: "你（插话）" });
    let current = apply(
      state({ messagesByThread: { t: [userMessage("看收件箱", undefined, "u0")] }, draftsByThread: { t: "" }, draftResourcesByThread: { t: [] } }),
      startTurn("t", "turn-1"),
    );
    current = {
      ...current,
      messagesByThread: { t: [...current.messagesByThread.t!, steered("只看未读的", "s1"), steered("按优先级排", "s2")] },
      turnByThread: { t: { ...current.turnByThread.t!, steerMessageIds: ["s1", "s2"] } },
    };
    const stopped = apply(current, endTurn("turn-1", "cancelled", { undeliveredSteers: 1 }));

    expect(stopped.draftsByThread.t).toBe("按优先级排");
    expect(stopped.messagesByThread.t?.at(-1)).toMatchObject({
      tone: "warning",
      restoreMessageIds: undefined,
      text: expect.stringContaining("有 1 条插话没来得及交给模型"),
    });

    // A composer holding something is left alone; the card offers to put the steer back instead.
    const busy = apply({ ...current, draftsByThread: { t: "正在写" } }, endTurn("turn-1", "cancelled", { undeliveredSteers: 2 }));
    expect(busy.draftsByThread.t).toBe("正在写");
    expect(busy.messagesByThread.t?.at(-1)).toMatchObject({
      restoreMessageIds: ["s1", "s2"],
      text: expect.stringContaining("有 2 条插话没来得及交给模型"),
    });
  });

  it("steers that never reached the model go back when the turn fails, with the message that started it", () => {
    const steered = (text: string, id: string) => ({ ...userMessage(text, undefined, id), authorName: "你（插话）" });
    let current = apply(
      state({ messagesByThread: { t: [userMessage("看收件箱", undefined, "u0")] }, draftsByThread: { t: "" }, draftResourcesByThread: { t: [] } }),
      startTurn("t", "turn-1"),
    );
    current = {
      ...current,
      messagesByThread: { t: [...current.messagesByThread.t!, steered("只看未读的", "s1"), steered("按优先级排", "s2")] },
      turnByThread: { t: { ...current.turnByThread.t!, steerMessageIds: ["s1", "s2"] } },
    };
    const failed = apply(current, endTurn("turn-1", "failed", { error: "模型服务调用失败", undeliveredSteers: 1 }));

    // The starter and the steer are both in the composer, and the card says so.
    expect(failed.draftsByThread.t).toBe("看收件箱\n\n按优先级排");
    expect(failed.messagesByThread.t?.at(-1)).toMatchObject({
      tone: "failure",
      restoreMessageIds: undefined,
      text: expect.stringContaining("有 1 条插话没来得及交给模型"),
    });
    expect(failed.messagesByThread.t?.at(-1)?.text).toContain("那条消息和没发到的插话都已经放回输入框");

    // A composer holding something is left alone; the card offers to put both back.
    const busy = apply({ ...current, draftsByThread: { t: "正在写" } }, endTurn("turn-1", "failed", { error: "模型服务调用失败", undeliveredSteers: 2 }));
    expect(busy.draftsByThread.t).toBe("正在写");
    expect(busy.messagesByThread.t?.at(-1)).toMatchObject({ restoreMessageIds: ["u0", "s1", "s2"] });
  });

  it("restores undelivered steers back to the composer even when the turn ends as completed (13)", () => {
    const steered = (text: string, id: string) => ({ ...userMessage(text, undefined, id), authorName: "你（插话）" });
    let current = apply(
      state({ messagesByThread: { t: [userMessage("帮我查一下", undefined, "u0")] }, draftsByThread: { t: "" }, draftResourcesByThread: { t: [] } }),
      startTurn("t", "turn-1"),
    );
    current = {
      ...current,
      messagesByThread: { t: [...current.messagesByThread.t!, steered("顺便看下附件", "s1")] },
      turnByThread: { t: { ...current.turnByThread.t!, steerMessageIds: ["s1"] } },
    };
    const done = apply(current, endTurn("turn-1", "completed", { undeliveredSteers: 1 }));
    expect(done.draftsByThread.t).toBe("顺便看下附件");
    expect(done.messagesByThread.t?.at(-1)).toMatchObject({
      role: "system",
      authorName: "插话未送达",
      tone: "warning",
      restoreMessageIds: undefined,
    });

    // When the user is already typing a new draft, preserve it and offer restoreMessageIds.
    const busy = apply({ ...current, draftsByThread: { t: "新草稿" } }, endTurn("turn-1", "completed", { undeliveredSteers: 1 }));
    expect(busy.draftsByThread.t).toBe("新草稿");
    expect(busy.messagesByThread.t?.at(-1)).toMatchObject({ restoreMessageIds: ["s1"] });
  });

  it("a truncated turn leaves its answer marked, so the timeline can offer to go on", () => {
    let current = apply(state(), startTurn("t", "turn-1"));
    current = apply(current, { type: "text_delta", threadId: "t", delta: "写到一半" });
    current = apply(current, endTurn("turn-1", "truncated"));

    expect(current.messagesByThread.t?.at(-1)).toMatchObject({ role: "assistant", text: "写到一半", truncated: true });
  });

  it("a truncated turn adds no card and refills nothing", () => {
    let current = state({
      messagesByThread: { t: [userMessage("写一份长报告", [FILE])] },
      draftsByThread: { t: "" },
      draftResourcesByThread: { t: [] },
    });
    current = apply(current, startTurn("t", "turn-1"));
    const before = current;
    current = apply(current, endTurn("turn-1", "truncated"));

    expect(current.streamingByThread.t).toBe(false);
    expect(current.activityByThread.t).toBeUndefined();
    expect(current.messagesByThread.t).toHaveLength(before.messagesByThread.t!.length);
    expect(current.draftsByThread.t).toBe("");
    expect(current.draftResourcesByThread.t).toEqual([]);
  });

  it("tracks distinct retrying phase and notice on stream interruption recovery", () => {
    const current = apply(state(), {
      type: "activity",
      threadId: "t",
      phase: "retrying",
      notice: "原模型 claude 因断流中断，稍后将基于已完成结果续跑（第 1 次，最多 3 次）",
    });
    expect(current.activityByThread.t?.phase).toBe("retrying");
    expect(current.activityByThread.t?.notice).toContain("第 1 次");
  });

  it("turn_end 带来的助手资源卡挂到本轮回答上（直聊图片的 live 呈现），历史资源不受影响", () => {
    let current = apply(state({ messagesByThread: { t: [userMessage("画一只猫")] } }), startTurn("t", "turn-1"));
    current = apply(current, { type: "text_delta", threadId: "t", delta: "画好了。" });
    current = apply(
      current,
      endTurn("turn-1", "completed", { assistantResources: [{ ...IMAGE, id: "att-img-1", dataUrl: undefined }] }),
    );

    const assistant = current.messagesByThread.t?.find((message) => message.role === "assistant");
    expect(assistant?.text).toBe("画好了。");
    expect(assistant?.resources).toEqual([{ ...IMAGE, id: "att-img-1", dataUrl: undefined }]);
    // 用户消息不带这些卡片。
    expect(current.messagesByThread.t?.find((message) => message.role === "user")?.resources).toBeUndefined();
  });

  it("a stopped turn says so; a forced stop also says the operation may have taken effect", () => {
    let current = apply(state(), startTurn("t", "turn-1"));
    const stopped = apply(current, endTurn("turn-1", "cancelled"));
    expect(stopped.messagesByThread.t?.at(-1)).toMatchObject({ role: "system", authorName: "已停止", text: expect.stringContaining("已停止这一轮") });
    expect(stopped.messagesByThread.t?.at(-1)?.text).not.toContain("没有响应取消");

    const forced = apply(current, endTurn("turn-1", "cancelled", { forced: true }));
    expect(forced.messagesByThread.t?.at(-1)?.text).toContain("有一项操作没有响应取消");
    expect(forced.messagesByThread.t?.at(-1)?.text).toContain("可能已经生效");
  });
});

describe("chat event reducer: an approval that left the pending state without the person acting", () => {
  const approval = (id: string, threadId: string) => ({
    id,
    threadId,
    partnerId: "boss",
    toolName: "mcp__gmail__send_email",
    actionSummary: "发送邮件",
    payloadJson: "{}",
    idempotencyKey: `key-${id}`,
    status: "pending" as const,
    createdAt: "2026-12-04T00:00:00.000Z",
    resolvedAt: null,
  });

  it("it leaves the pending list wherever it was shown, and the counts re-check the truth", () => {
    const current = state({ pendingApprovals: [approval("ap-1", "t"), approval("ap-2", "other")] });
    const { patch, shouldRefreshCounts } = reduceChatStreamEvent(current, {
      type: "approval_finished",
      threadId: "t",
      approvalId: "ap-1",
      status: "expired",
    });

    expect(patch.pendingApprovals).toEqual([approval("ap-2", "other")]);
    expect(shouldRefreshCounts).toBe(true);
    const notices = patch.messagesByThread?.t ?? [];
    expect(notices[notices.length - 1]).toMatchObject({
      role: "system",
      authorName: "审批未执行",
      tone: "warning",
      continuePrompt: expect.stringContaining("重新发起"),
    });
  });

  it("an approval this window never knew about changes nothing", () => {
    const current = state({ pendingApprovals: [approval("ap-1", "t")] });
    const { patch, shouldRefreshCounts } = reduceChatStreamEvent(current, {
      type: "approval_finished",
      threadId: "elsewhere",
      approvalId: "ap-unknown",
      status: "denied",
    });

    expect(patch).toEqual({});
    expect(shouldRefreshCounts).toBe(false);
  });
});

describe("chat event reducer: cards of self-change", () => {
  const update = {
    changeId: "per-1",
    target: "boss_persona" as const,
    reason: "老板要求",
    added: ["说话简短。"],
    removed: [],
    status: "proposal_open" as const,
    previousVersionId: null,
    at: "2026-12-05T00:00:00.000Z",
  };

  it("a card is a system message of the conversation, and a later decision updates it where it is", () => {
    let current = apply(state(), { type: "self_update", threadId: "t", update });
    const card = current.messagesByThread.t?.[0];
    expect(card).toMatchObject({ role: "system", authorName: "主 Agent 人设", selfUpdate: { status: "proposal_open" } });
    current = apply(current, { type: "self_update_settled", threadId: "t", changeId: "per-1", status: "undone" });
    expect(current.messagesByThread.t).toHaveLength(1);
    expect(current.messagesByThread.t?.[0]?.selfUpdate?.status).toBe("undone");
  });

  it("a decision on a card of another conversation changes nothing", () => {
    let current = apply(state(), { type: "self_update", threadId: "t", update });
    current = apply(current, { type: "self_update_settled", threadId: "t", changeId: "other", status: "undone" });
    expect(current.messagesByThread.t?.[0]?.selfUpdate?.status).toBe("proposal_open");
  });

  it("stamps the completed assistant message with turn completion time instead of turn start time", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-28T04:01:00.000Z"));
    let current = apply(state(), startTurn("t", "turn-long"));
    expect(current.messagesByThread.t?.[0]?.createdAt).toBe("2026-12-28T04:01:00.000Z");

    vi.setSystemTime(new Date("2026-12-28T04:31:35.000Z"));
    current = apply(current, { type: "text_delta", threadId: "t", delta: "全部执行完成。" });
    current = apply(current, {
      type: "turn_end",
      threadId: "t",
      turnId: "turn-long",
      status: "completed",
      finishedAt: "2026-12-28T04:31:35.154Z",
    });
    expect(current.messagesByThread.t?.[0]?.createdAt).toBe("2026-12-28T04:31:35.154Z");
  });
});
