import { afterEach, describe, expect, it } from "vitest";
import { sseFinish, sseStart, sseText, sseToolCalls, toolResultTexts } from "./helpers/fakeModel";
import { bootLiveHost, type LiveHostRig } from "./helpers/liveHost";
import type { ChatStreamEvent } from "../src/shared/chatStream";

/**
 * S0 单 Turn 防空转：模型整轮 0 工具调用却明确「承诺下一步动作」时，宿主在存在活跃未完成任务的
 * 会话里自动续推（上限 3 次），到顶后显式阻塞结束；正常问答、被拦截/已用工具与截断不误触发。
 */

let rig: LiveHostRig | null = null;

afterEach(async () => {
  if (rig) {
    await rig.close();
    rig = null;
  }
});

async function createThreadWithActiveTask(current: LiveHostRig, title: string): Promise<string> {
  const thread = await current.sessionHost.createThread({ title });
  await current.taskService.upsertTask({
    id: `t-stall-${thread.id.slice(-6)}`,
    title: "修复登录缺陷",
    threadId: thread.id,
    status: "running",
    boundaries: "只动登录模块",
    acceptanceCriteria: "登录链路可用且测试全绿",
  });
  return thread.id;
}

async function acceptAndWait(current: LiveHostRig, threadId: string) {
  const accepted = await current.sessionHost.acceptMessage({
    threadId,
    text: "继续任务",
    model: current.model,
  });
  expect(accepted.kind).toBe("started");
  if (accepted.kind !== "started") throw new Error("turn did not start");
  return accepted.outcome;
}

describe("S0 单 Turn 分类防空转（needs_action 自动续推）", () => {
  it("0 工具调用却承诺行动：自动续推一次，模型随后真实调用工具，Turn 收敛", async () => {
    rig = await bootLiveHost();
    rig.onRespond(({ res, index }) => {
      sseStart(res);
      if (index === 1) {
        sseText(res, "我现在就去读取登录模块并修复这个问题。");
        sseFinish(res, "stop");
        return;
      }
      if (index === 2) {
        sseToolCalls(res, [["call_fix", "bash", { command: "echo fixed > fix-note.txt" }]]);
        sseFinish(res, "tool_calls");
        return;
      }
      sseText(res, "修复完成。");
      sseFinish(res, "stop");
    });
    const threadId = await createThreadWithActiveTask(rig, "防空转-会执行");

    const outcome = await acceptAndWait(rig, threadId);
    expect(outcome.status).toBe("completed");
    // 初始回复 + 1 次续推 + 执行轮收尾。
    expect(rig.requests.length).toBe(3);
    // 模型在续推轮真的调用了工具：第三次请求带着工具结果回来。
    expect(toolResultTexts(rig.requests[2]!).length).toBeGreaterThan(0);
    expect(outcome.needsActionContinues).toBe(1);
    expect(outcome.stalled).toBeUndefined();
    // 续推指令作为宿主自定义消息进入了第二次模型请求。
    expect(JSON.stringify(rig.requests[1])).toContain("承诺了下一步动作");
  }, 30_000);

  it("第 1 轮承诺行动、第 2 轮明确说明阻塞：立即停止续推，绝不误标 stalled", async () => {
    rig = await bootLiveHost();
    rig.onRespond(({ res, index }) => {
      sseStart(res);
      if (index === 1) {
        sseText(res, "我马上开始执行这个任务。");
        sseFinish(res, "stop");
        return;
      }
      // 第 2 轮改口说明阻塞原因（仍是 0 工具调用）：判定必须只看本轮文本。
      sseText(res, "抱歉，这个任务我无法继续执行：测试账号还没开通。请你先开通测试账号，之后再回来处理。");
      sseFinish(res, "stop");
    });
    const threadId = await createThreadWithActiveTask(rig, "防空转-改口阻塞");

    const outcome = await acceptAndWait(rig, threadId);
    expect(outcome.status).toBe("completed");
    // 初始回复 + 1 次续推；第 2 轮说明阻塞后立即收口，不再吃第 1 轮的残文。
    expect(rig.requests.length).toBe(2);
    expect(outcome.needsActionContinues).toBe(1);
    expect(outcome.stalled).toBeUndefined();
  }, 30_000);

  it("连续承诺不执行：续推 3 次到顶后显式阻塞结束，不再无限空转", async () => {
    rig = await bootLiveHost();
    rig.onRespond(({ res }) => {
      sseStart(res);
      sseText(res, "我马上开始执行这个任务。");
      sseFinish(res, "stop");
    });
    const events: ChatStreamEvent[] = [];
    rig.sessionHost.onChatEvent((event) => events.push(event));
    const threadId = await createThreadWithActiveTask(rig, "防空转-一直拖");

    const outcome = await acceptAndWait(rig, threadId);
    expect(outcome.status).toBe("completed");
    expect(rig.requests.length).toBe(4); // 初始 + 3 次续推，绝不无限循环。
    expect(outcome.needsActionContinues).toBe(3);
    expect(outcome.stalled).toBe(true);
    // 阻塞提示进入对话流，让排队的人知道这轮停在原地。
    expect(
      events.some((event) => event.type === "text_delta" && event.delta.includes("没有执行任何工具调用")),
    ).toBe(true);
  }, 30_000);

  it("活跃任务下的正常知识问答不误触发续推", async () => {
    rig = await bootLiveHost();
    rig.onRespond(({ res }) => {
      sseStart(res);
      sseText(res, "这个函数返回输入值的平方；它是纯函数，没有副作用。");
      sseFinish(res, "stop");
    });
    const threadId = await createThreadWithActiveTask(rig, "防空转-正常问答");

    const outcome = await acceptAndWait(rig, threadId);
    expect(outcome.status).toBe("completed");
    expect(rig.requests.length).toBe(1);
    expect(outcome.needsActionContinues).toBeUndefined();
    expect(outcome.stalled).toBeUndefined();
  }, 30_000);

  it("截断的 Turn 不误触发续推", async () => {
    rig = await bootLiveHost();
    rig.onRespond(({ res }) => {
      sseStart(res);
      sseText(res, "我先读取配置文件，然后修改以下这些字段：");
      sseFinish(res, "length");
    });
    const threadId = await createThreadWithActiveTask(rig, "防空转-截断");

    const outcome = await acceptAndWait(rig, threadId);
    expect(outcome.status).toBe("truncated");
    expect(rig.requests.length).toBe(1);
    expect(outcome.needsActionContinues).toBeUndefined();
  }, 30_000);

  it("本轮已有工具调用（含被拦截）时不误触发续推", async () => {
    rig = await bootLiveHost();
    rig.onRespond(({ res, index }) => {
      sseStart(res);
      if (index === 1) {
        sseToolCalls(res, [["call_denied", "bash", { command: "security find-generic-password -s jinn-live-probe" }]]);
        sseFinish(res, "tool_calls");
        return;
      }
      sseText(res, "我接下来就去修复它。");
      sseFinish(res, "stop");
    });
    const threadId = await createThreadWithActiveTask(rig, "防空转-已动过工具");

    const outcome = await acceptAndWait(rig, threadId);
    expect(outcome.status).toBe("completed");
    // 工具轮 + 收尾，没有第三次请求：动过工具（哪怕被拦）的 Turn 不归防空转管。
    expect(rig.requests.length).toBe(2);
    expect(outcome.needsActionContinues).toBeUndefined();
    expect(outcome.stalled).toBeUndefined();
    expect((outcome.blockedToolCalls ?? 0) + (outcome.toolErrors ?? 0)).toBeGreaterThanOrEqual(1);
  }, 30_000);

  it("没有活跃任务的会话不误触发续推（哪怕文本承诺了行动）", async () => {
    rig = await bootLiveHost();
    rig.onRespond(({ res }) => {
      sseStart(res);
      sseText(res, "我马上开始执行。");
      sseFinish(res, "stop");
    });
    const thread = await rig.sessionHost.createThread({ title: "防空转-无活跃任务" });
    const threadId = thread.id;

    const outcome = await acceptAndWait(rig, threadId);
    expect(outcome.status).toBe("completed");
    expect(rig.requests.length).toBe(1);
    expect(outcome.needsActionContinues).toBeUndefined();
    expect(outcome.stalled).toBeUndefined();
  }, 30_000);
});
