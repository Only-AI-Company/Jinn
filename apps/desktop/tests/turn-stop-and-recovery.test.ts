import { readFileSync, writeFileSync } from "node:fs";
import type { AgentSession, AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RunTelemetryRecord, ThreadRecord } from "../src/shared/domain";
import type { RunTelemetryInput } from "../src/main/storage/telemetryInput";
import type { ChatStreamEvent } from "../src/shared/chatStream";
import type { MessageAcceptance } from "../src/main/pi/turnInput";
import { BrowserHandoffs } from "../src/main/browser/browserHandoff";
import { startModelTurn, stopTurn, type ModelTurnContext, type TurnOutcome } from "../src/main/pi/turnRunner";
import { sseFinish, sseStart, sseText, sseToolCalls, toolResultTexts, userTexts } from "./helpers/fakeModel";
import { bootLiveHost, type LiveHostRig } from "./helpers/liveHost";

let rig: LiveHostRig | null = null;

afterEach(async () => {
  if (rig) {
    await rig.close();
    rig = null;
  }
});

/** The outcome of whichever acceptance started a turn; resolves at once when none did. */
function started(...acceptances: readonly MessageAcceptance[]): Promise<TurnOutcome | null> {
  for (const acceptance of acceptances) {
    if (acceptance.kind === "started") return acceptance.outcome;
  }
  return Promise.resolve(null);
}

async function until(condition: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for the condition to become true.");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe("Stop always ends the turn", () => {
  it("ends a turn whose tool call never returns, at once, and the thread goes on", async () => {
    rig = await bootLiveHost();
    // A browser identity switch that hangs must still cancel cleanly on Stop.
    rig.browser.switchIdentity = () => new Promise(() => undefined);
    rig.onRespond(({ res, index }) => {
      sseStart(res);
      if (index === 1) {
        sseToolCalls(res, [["load_bi", "tool_search", { query: "browser_identity" }]]);
        sseFinish(res, "tool_calls", [5, 2]);
        return;
      }
      if (index === 2) {
        sseToolCalls(res, [["call_hang", "browser_identity", { action: "switch", profileId: "default" }]]);
        sseFinish(res, "tool_calls", [5, 2]);
        return;
      }
      sseText(res, "好的，停下了。");
      sseFinish(res, "stop", [5, 2]);
    });
    const events: ChatStreamEvent[] = [];
    rig.sessionHost.onChatEvent((event) => events.push(event));
    const thread = await rig.sessionHost.createThread({ title: "停不下来" });

    const accepted = await rig.sessionHost.acceptMessage({ threadId: thread.id, text: "读一下右侧的页面", model: rig.model });
    await until(() => events.some((event) => event.type === "tool_start" && event.toolName === "browser_identity"));

    const stoppedAt = Date.now();
    await rig.sessionHost.stop(thread.id);
    await started(accepted);

    // The tool honours the cancel signal, so the turn ends without waiting for the forced-stop grace.
    expect(Date.now() - stoppedAt).toBeLessThan(2_000);
    expect(events.filter((event) => event.type === "turn_end")).toEqual([
      expect.objectContaining({ type: "turn_end", threadId: thread.id, status: "cancelled" }),
    ]);
    expect((await rig.repos.getThread(thread.id))?.state).toBe("idle");

    // The next message is an ordinary new turn; the cancelled call is on record as cancelled.
    const next = await rig.sessionHost.acceptMessage({ threadId: thread.id, text: "继续", model: rig.model });
    expect(next.kind).toBe("started");
    expect((await started(next))?.status).toBe("completed");
    expect(toolResultTexts(rig.requests[rig.requests.length - 1]!).at(-1)).toContain("已取消");
  }, 20_000);

  it("a steer that never reached the model is given back when the turn is stopped, not carried into the next one", async () => {
    rig = await bootLiveHost();
    rig.browser.switchIdentity = () => new Promise(() => undefined);
    rig.onRespond(({ res, index }) => {
      sseStart(res);
      if (index === 1) {
        sseToolCalls(res, [["load_bi", "tool_search", { query: "browser_identity" }]]);
        sseFinish(res, "tool_calls", [5, 2]);
        return;
      }
      if (index === 2) {
        sseToolCalls(res, [["call_hang", "browser_identity", { action: "switch", profileId: "default" }]]);
        sseFinish(res, "tool_calls", [5, 2]);
        return;
      }
      sseText(res, "好的。");
      sseFinish(res, "stop", [5, 2]);
    });
    const events: ChatStreamEvent[] = [];
    rig.sessionHost.onChatEvent((event) => events.push(event));
    const thread = await rig.sessionHost.createThread({ title: "插话后停止" });
    const accepted = await rig.sessionHost.acceptMessage({ threadId: thread.id, text: "读一下右侧的页面", model: rig.model });
    await until(() => events.some((event) => event.type === "tool_start" && event.toolName === "browser_identity"));

    // No model round follows the hanging call, so the steer only ever sits in Pi's queue.
    expect((await rig.sessionHost.acceptMessage({ threadId: thread.id, text: "只看未读的", model: rig.model })).kind).toBe("steered");
    await rig.sessionHost.stop(thread.id);
    expect((await started(accepted))?.undeliveredSteers).toBe(1);
    expect(events.filter((event) => event.type === "turn_end")).toEqual([
      expect.objectContaining({ type: "turn_end", threadId: thread.id, status: "cancelled", undeliveredSteers: 1 }),
    ]);

    const next = await rig.sessionHost.acceptMessage({ threadId: thread.id, text: "继续", model: rig.model });
    expect((await started(next))?.status).toBe("completed");
    const texts = userTexts(rig.requests[rig.requests.length - 1]!);
    expect(texts.some((text) => text.endsWith("只看未读的"))).toBe(false);
  }, 20_000);
});

/** A Pi session that does only what a test tells it: no model, no tools, just what the turn runner calls. */
function fakeSession(options: { readonly prompt: () => Promise<void>; readonly sessionFile?: string }) {
  let listener: ((event: AgentSessionEvent) => void) | undefined;
  let queuedSteers = 0;
  const calls = { abort: 0, dispose: 0, unsubscribe: 0 };
  const session = {
    sessionId: "sess-forced",
    sessionFile: options.sessionFile,
    sessionManager: { appendCustomMessageEntry: () => undefined },
    // A real session's extensions are told as it is retired; this one has none to tell.
    extensionRunner: { hasHandlers: () => false },
    subscribe: (handler: (event: AgentSessionEvent) => void) => {
      listener = handler;
      return () => {
        calls.unsubscribe += 1;
        listener = undefined;
      };
    },
    prompt: options.prompt,
    abort: async () => {
      calls.abort += 1;
    },
    clearQueue: () => {
      const steering = Array.from({ length: queuedSteers }, () => ({}));
      queuedSteers = 0;
      return { steering, followUp: [] };
    },
    dispose: () => {
      calls.dispose += 1;
    },
  } as unknown as AgentSession;
  return {
    session,
    calls,
    emit: (event: AgentSessionEvent): void => listener?.(event),
    setQueuedSteers: (count: number): void => {
      queuedSteers = count;
    },
  };
}

function turnContext(session: AgentSession) {
  const events: ChatStreamEvent[] = [];
  const recorded: RunTelemetryInput[] = [];
  const calls = { abandon: 0, rebinds: [] as string[] };
  const ctx: ModelTurnContext = {
    thread: { id: "thr-forced", partnerId: "boss" } as unknown as ThreadRecord,
    session,
    turnId: "turn-7",
    modelId: "provider/model",
    triggerSource: "user",
    startContextTokens: 0,
    emit: (event) => events.push(event),
    settle: async () => undefined,
    onSessionFileChanged: async (sessionFile) => {
      calls.rebinds.push(sessionFile);
    },
    markUntrusted: () => undefined,
    abandon: () => {
      calls.abandon += 1;
    },
    recordTelemetry: async (record) => {
      recorded.push(record);
    },
  };
  return { ctx, events, recorded, calls };
}

const assistantEnded = (stopReason: string): AgentSessionEvent =>
  ({ type: "message_end", message: { role: "assistant", stopReason } }) as unknown as AgentSessionEvent;

describe("Stop against a run that does not cooperate", () => {
  it("force-ends a run that ignores the cancel once the grace is over, and bookkeeps it exactly once", async () => {
    const fake = fakeSession({
      prompt: () => new Promise<void>(() => undefined),
      sessionFile: "/tmp/thread-session.jsonl",
    });
    const { ctx, events, recorded, calls } = turnContext(fake.session);
    const turn = startModelTurn(ctx, { text: "去读一个永远不会返回的页面" });
    fake.emit({ type: "agent_start" });

    expect(await stopTurn(turn, 30)).toBe("forced");
    expect(turn.stopping).toBe(true);
    expect(await turn.outcome).toEqual({ status: "cancelled", forced: true });
    // Pi was asked once; the run had started, so the session is handed over and disposed for good.
    expect(fake.calls.abort).toBe(1);
    expect(calls.abandon).toBe(1);
    expect(calls.rebinds).toEqual(["/tmp/thread-session.jsonl"]);
    expect(fake.calls).toMatchObject({ dispose: 1, unsubscribe: 1 });
    expect(events.filter((event) => event.type === "turn_end")).toEqual([
      expect.objectContaining({ type: "turn_end", turnId: "turn-7", status: "cancelled", forced: true }),
    ]);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]?.status).toBe("cancelled");
    expect(JSON.parse(recorded[0]?.errorBreakdownJson ?? "{}")).toEqual({ forced_stop: 1 });
  });

  it("a Stop that lands before the run exists stops that run when it starts; the session lives until then", async () => {
    let releasePrompt: () => void = () => undefined;
    const fake = fakeSession({ prompt: () => new Promise<void>((resolve) => (releasePrompt = resolve)) });
    const { ctx, events, calls } = turnContext(fake.session);
    const turn = startModelTurn(ctx, { text: "开始" });

    expect(await stopTurn(turn, 30)).toBe("forced");
    // Pi drops an abort for a run that does not exist yet. Disposing the session now would remove the
    // listener that stops the run when it finally starts, so it is only taken out of use.
    expect(fake.calls.abort).toBe(1);
    expect(calls.abandon).toBe(1);
    expect(fake.calls).toMatchObject({ dispose: 0, unsubscribe: 0 });

    fake.emit({ type: "agent_start" });
    expect(fake.calls.abort).toBe(2);
    releasePrompt();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fake.calls).toMatchObject({ dispose: 1, unsubscribe: 1 });
    expect(events.filter((event) => event.type === "turn_end")).toHaveLength(1);
  });

  it("a run that honours the cancel ends its turn without the forced stop, and keeps its session", async () => {
    let finishRun: () => void = () => undefined;
    const fake = fakeSession({ prompt: () => new Promise<void>((resolve) => (finishRun = resolve)) });
    const { ctx, calls } = turnContext(fake.session);
    const turn = startModelTurn(ctx, { text: "开始" });
    fake.emit({ type: "agent_start" });
    const stopping = stopTurn(turn, 2_000);
    await Promise.resolve();
    expect(fake.calls.abort).toBe(1);
    fake.emit(assistantEnded("aborted"));
    finishRun();

    expect(await stopping).toBe("ended");
    expect(turn.forced).toBe(false);
    expect(await turn.outcome).toEqual({ status: "cancelled" });
    expect(calls.abandon).toBe(0);
    expect(fake.calls.dispose).toBe(0);
    expect(fake.calls.unsubscribe).toBe(1);
  });

  it("steers still waiting in Pi's queue are taken back at Stop and counted", async () => {
    let finishRun: () => void = () => undefined;
    const fake = fakeSession({ prompt: () => new Promise<void>((resolve) => (finishRun = resolve)) });
    const { ctx, events } = turnContext(fake.session);
    const turn = startModelTurn(ctx, { text: "开始" });
    fake.emit({ type: "agent_start" });
    fake.setQueuedSteers(2);
    const stopping = stopTurn(turn, 2_000);
    await Promise.resolve();
    fake.emit(assistantEnded("aborted"));
    finishRun();

    expect(await stopping).toBe("ended");
    expect(await turn.outcome).toEqual({ status: "cancelled", undeliveredSteers: 2 });
    expect(events.at(-1)).toEqual(expect.objectContaining({ type: "turn_end", status: "cancelled", undeliveredSteers: 2 }));
  });

  it("a turn stopped on a tool call counts as stopped, not as completed", async () => {
    const run = async (stopped: boolean): Promise<TurnOutcome> => {
      let finishRun: () => void = () => undefined;
      const fake = fakeSession({ prompt: () => new Promise<void>((resolve) => (finishRun = resolve)) });
      const { ctx } = turnContext(fake.session);
      const turn = startModelTurn(ctx, { text: "开始" });
      fake.emit({ type: "agent_start" });
      fake.emit(assistantEnded("toolUse"));
      if (stopped) {
        const stopping = stopTurn(turn, 2_000);
        await Promise.resolve();
        finishRun();
        await stopping;
      } else {
        finishRun();
      }
      return turn.outcome;
    };
    expect(await run(true)).toEqual({ status: "cancelled" });
    expect(await run(false)).toEqual({ status: "completed" });
  });

  it("starts post-turn maintenance only after emitting turn_end", async () => {
    let emitSessionEvent: (event: AgentSessionEvent) => void = () => undefined;
    const fake = fakeSession({
      prompt: async () => {
        emitSessionEvent({ type: "agent_start" });
        emitSessionEvent(assistantEnded("stop"));
      },
    });
    emitSessionEvent = fake.emit;
    const base = turnContext(fake.session);
    const sequence: string[] = [];
    const ctx: ModelTurnContext = {
      ...base.ctx,
      emit: (event) => {
        base.events.push(event);
        if (event.type === "turn_end") sequence.push("turn_end");
      },
      afterTurnEnd: () => {
        sequence.push("maintenance");
      },
    };

    expect((await startModelTurn(ctx, { text: "完成一轮" }).outcome).status).toBe("completed");
    expect(sequence).toEqual(["turn_end", "maintenance"]);
  });

  it("a prompt an extension command took, with no model round, is a failure rather than a completed turn", async () => {
    const fake = fakeSession({ prompt: () => Promise.resolve() });
    const { ctx } = turnContext(fake.session);
    expect(await startModelTurn(ctx, { text: "/reload" }).outcome).toEqual({
      status: "failed",
      error: expect.stringContaining("扩展命令"),
    });
  });
});

describe("A turn that runs past its time limit", () => {
  it("is stopped at the limit, reported as failed by timeout — never as completed — and the thread goes on", async () => {
    rig = await bootLiveHost();
    rig.browser.switchIdentity = () => new Promise(() => undefined);
    rig.onRespond(({ res, index }) => {
      sseStart(res);
      if (index === 1) {
        sseToolCalls(res, [["load_bi", "tool_search", { query: "browser_identity" }]]);
        sseFinish(res, "tool_calls", [5, 2]);
        return;
      }
      if (index === 2) {
        sseToolCalls(res, [["call_hang", "browser_identity", { action: "switch", profileId: "default" }]]);
        sseFinish(res, "tool_calls", [5, 2]);
        return;
      }
      sseText(res, "好的，接着做。");
      sseFinish(res, "stop", [5, 2]);
    });
    const events: ChatStreamEvent[] = [];
    rig.sessionHost.onChatEvent((event) => events.push(event));
    const thread = await rig.sessionHost.createThread({ title: "超时" });

    const startedAt = Date.now();
    const accepted = await rig.sessionHost.acceptMessage({
      threadId: thread.id,
      text: "读一下右侧的页面",
      model: rig.model,
      timeoutMs: 600,
      triggerSource: "rhythm",
      rhythmId: "rhy-limit",
    });
    const outcome = await started(accepted);

    // Nobody pressed Stop: the limit did it, well before any person would have.
    expect(Date.now() - startedAt).toBeLessThan(5_000);
    expect(outcome).toMatchObject({ status: "failed", timedOut: true });
    expect(events.filter((event) => event.type === "turn_end")).toEqual([
      expect.objectContaining({ type: "turn_end", status: "failed", error: expect.stringContaining("超时") }),
    ]);
    expect((await rig.repos.getThread(thread.id))?.state).toBe("idle");
    // The run is on record as failed, and can be traced back to the rhythm that started it.
    const runs = await rig.repos.getTelemetrySummary(10);
    expect(runs.recentRuns[0]).toMatchObject({ status: "failed", triggerSource: "rhythm", rhythmId: "rhy-limit" });
    expect(JSON.parse(runs.recentRuns[0]!.errorBreakdownJson).timeout).toBe(1);

    // The thread still works afterwards.
    const next = await rig.sessionHost.acceptMessage({ threadId: thread.id, text: "继续", model: rig.model });
    expect((await started(next))?.status).toBe("completed");
  }, 20_000);
});

describe("One session, at most one turn per thread", () => {
  it("two messages sent together start one turn; the second is a steer", async () => {
    rig = await bootLiveHost();
    rig.onRespond(({ res }) => {
      sseStart(res);
      sseText(res, "收到。");
      sseFinish(res, "stop", [5, 2]);
    });
    const thread = await rig.sessionHost.createThread({ title: "并发" });
    const [first, second] = await Promise.all([
      rig.sessionHost.acceptMessage({ threadId: thread.id, text: "第一条", model: rig.model }),
      rig.sessionHost.acceptMessage({ threadId: thread.id, text: "第二条", model: rig.model }),
    ]);
    expect([first.kind, second.kind].sort()).toEqual(["started", "steered"]);
    await started(first, second);

    // Both reached the model; the steer inside its envelope, which is what labels it in history.
    const texts = rig.requests.flatMap((request) => userTexts(request));
    expect(texts).toContain("第一条");
    expect(texts.some((text) => text.includes('"source":"steer"') && text.endsWith("第二条"))).toBe(true);
  }, 20_000);

  it("a turn whose start failed leaves the thread idle, not steering into nothing", async () => {
    rig = await bootLiveHost();
    rig.onRespond(({ res }) => {
      sseStart(res);
      sseText(res, "好的。");
      sseFinish(res, "stop", [5, 2]);
    });
    const thread = await rig.sessionHost.createThread({ title: "启动失败" });
    const reconcile = vi.spyOn(rig.sessionHost, "reconcileThreadState").mockRejectedValueOnce(new Error("database is locked"));

    await expect(rig.sessionHost.acceptMessage({ threadId: thread.id, text: "开始", model: rig.model })).rejects.toThrow("database is locked");

    // No turn runs now, so the next message must start one instead of being queued as a steer.
    const again = await rig.sessionHost.acceptMessage({ threadId: thread.id, text: "再来", model: rig.model });
    expect(again.kind).toBe("started");
    expect((await started(again))?.status).toBe("completed");
    reconcile.mockRestore();
  }, 20_000);
});

describe("Restart: nothing pretends a turn is still running or succeeded", () => {
  it("threads left active by a quit or a crash go back to idle at boot", async () => {
    rig = await bootLiveHost();
    const thread = await rig.sessionHost.createThread({ title: "遗留" });
    await rig.repos.updateThreadState(thread.id, "active");

    await rig.sessionHost.recoverInterruptedThreads();

    expect((await rig.repos.getThread(thread.id))?.state).toBe("idle");
  });

  it("a tool call that never got a result is shown as interrupted, and the thread still works", async () => {
    rig = await bootLiveHost();
    rig.onRespond(({ res, index }) => {
      sseStart(res);
      if (index === 1) {
        sseToolCalls(res, [["call_a1", "memory_read", {}]]);
        sseFinish(res, "tool_calls", [10, 3]);
        return;
      }
      sseText(res, "好的。");
      sseFinish(res, "stop", [20, 3]);
    });
    const thread = await rig.sessionHost.createThread({ title: "中断" });
    await rig.sessionHost.sendMessage({ threadId: thread.id, text: "读记忆", model: rig.model });

    // The app died while the tool was running: nothing follows the assistant's tool call.
    const file = (await rig.repos.getThread(thread.id))?.piSessionPath ?? thread.piSessionPath;
    const lines = readFileSync(file, "utf8").split("\n").filter((line) => line.trim().length > 0);
    const dangling = lines.findIndex((line) => JSON.parse(line).message?.role === "assistant");
    writeFileSync(file, `${lines.slice(0, dangling + 1).join("\n")}\n`);
    rig.sessionHost.dispose();

    const steps = (await rig.sessionHost.loadThreadMessages(thread.id)).flatMap((message) => message.steps ?? []);
    expect(steps).toHaveLength(1);
    expect(steps[0]).toMatchObject({ toolName: "memory_read", status: "interrupted" });
    expect(steps[0]?.summary).toContain("没有返回结果");

    // And the thread is not stuck: the next turn runs, with the unanswered call answered as "no result".
    const next = await rig.sessionHost.acceptMessage({ threadId: thread.id, text: "继续", model: rig.model });
    expect((await started(next))?.status).toBe("completed");
    expect(toolResultTexts(rig.requests[rig.requests.length - 1]!)).toEqual([expect.stringContaining("No result provided")]);
  }, 20_000);

  it("a steer keeps its label when the conversation is reloaded", async () => {
    rig = await bootLiveHost();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    rig.onRespond(({ res, index }) => {
      sseStart(res);
      if (index === 1) {
        void gate.then(() => sseFinish(res, "stop"));
        return;
      }
      sseText(res, "好。");
      sseFinish(res, "stop");
    });
    const thread = await rig.sessionHost.createThread({ title: "插话" });
    const accepted = await rig.sessionHost.acceptMessage({ threadId: thread.id, text: "开始", model: rig.model });
    const steered = await rig.sessionHost.acceptMessage({ threadId: thread.id, text: "补充一句", model: rig.model });
    expect(steered.kind).toBe("steered");
    release();
    await started(accepted);
    rig.sessionHost.dispose();

    const reloaded = await rig.sessionHost.loadThreadMessages(thread.id);
    expect(reloaded.filter((message) => message.role === "user").map((message) => message.authorName)).toEqual(["你", "你（插话）"]);
  }, 20_000);

  it("a steer (插话) immediately wakes a blocking browser_handoff wait so the model receives it without pressing Stop", async () => {
    rig = await bootLiveHost();
    const handoffs = new BrowserHandoffs();
    rig.browser.requestHandoff = (target, threadId, reason, signal) =>
      handoffs.start({ profileId: target ?? "default", threadId, reason, url: "https://app.notion.com/" }, signal);
    rig.onThreadSteered((threadId) => {
      handoffs.interruptForSteer(threadId);
    });
    rig.onRespond(({ res, index }) => {
      sseStart(res);
      if (index === 1) {
        sseToolCalls(res, [["load_hf", "tool_search", { query: "browser_handoff" }]]);
        sseFinish(res, "tool_calls", [5, 2]);
        return;
      }
      if (index === 2) {
        sseToolCalls(res, [["call_hf", "browser_handoff", { reason: "请登录 Notion", target: "prof-personal" }]]);
        sseFinish(res, "tool_calls", [5, 2]);
        return;
      }
      sseText(res, "收到插话，立刻切到 Personal 身份。");
      sseFinish(res, "stop", [5, 2]);
    });
    const events: ChatStreamEvent[] = [];
    rig.sessionHost.onChatEvent((event) => events.push(event));
    const thread = await rig.sessionHost.createThread({ title: "插话唤醒接管" });

    const accepted = await rig.sessionHost.acceptMessage({ threadId: thread.id, text: "继续处理 Notion 简历", model: rig.model });
    await until(() => events.some((event) => event.type === "tool_start" && event.toolName === "browser_handoff"));

    const steeredAt = Date.now();
    const steered = await rig.sessionHost.acceptMessage({
      threadId: thread.id,
      text: "我的 Notion 在 Personal 身份下面，请切换过去！",
      model: rig.model,
    });
    expect(steered.kind).toBe("steered");

    const outcome = await started(accepted);
    expect(Date.now() - steeredAt).toBeLessThan(3_000);
    expect(outcome?.status).toBe("completed");
    expect(outcome?.undeliveredSteers).toBeUndefined();
    const thirdReq = rig.requests[2]!;
    expect(toolResultTexts(thirdReq).join("\n")).toContain("插话");
    expect(userTexts(thirdReq).join("\n")).toContain("Personal 身份下面");
  }, 20_000);

  it("binds the real Pi session file to SQLite before the first turn completes so an abrupt crash mid-turn never loses the task", async () => {
    rig = await bootLiveHost();
    let releaseSecondRound: () => void = () => undefined;
    const holdSecondRound = new Promise<void>((resolve) => (releaseSecondRound = resolve));
    rig.onRespond(({ res, index }) => {
      sseStart(res);
      if (index === 1) {
        sseToolCalls(res, [["call_first", "memory_read", {}]]);
        sseFinish(res, "tool_calls", [10, 3]);
        return;
      }
      if (index === 2) {
        // Hold turn 1 open mid-flight (simulates an abrupt SIGKILL/quit before turn 1 ever settles).
        void holdSecondRound.then(() => {
          sseText(res, "被打断前不会走到这里。");
          sseFinish(res, "stop", [12, 3]);
        });
        return;
      }
      sseText(res, "已继续编写测试方案。");
      sseFinish(res, "stop", [20, 5]);
    });

    const thread = await rig.sessionHost.createThread({ title: "首轮崩溃恢复" });
    const placeholderPath = thread.piSessionPath;
    const accepted = await rig.sessionHost.acceptMessage({
      threadId: thread.id,
      text: "帮我设计 ~/code/sample-app 的完整测试方案",
      model: rig.model,
    });
    // Wait until round 2 request hits the model: turn 1 is still running and has NOT settled.
    await until(() => (rig?.requests.length ?? 0) >= 2);

    // SQLite MUST already point to the real Pi session file (not the placeholder `${id}.jsonl`).
    const persisted = await rig.repos.getThread(thread.id);
    expect(persisted?.piSessionPath).toBeTruthy();
    expect(persisted?.piSessionPath).not.toBe(placeholderPath);
    const midFlightHistory = await rig.sessionHost.loadThreadMessages(thread.id);
    expect(midFlightHistory.some((m) => m.role === "user" && m.text.includes("sample-app"))).toBe(true);

    // Simulate abrupt shutdown & cold restart: tear down host without waiting for turn 1 to finish.
    const disposePromise = rig.sessionHost.dispose();
    releaseSecondRound();
    await disposePromise;
    await started(accepted).catch(() => undefined);
    await rig.sessionHost.recoverInterruptedThreads();

    // After restart, the original task is still visible and "继续" resumes the SAME session with full context.
    const afterRestart = await rig.sessionHost.loadThreadMessages(thread.id);
    expect(afterRestart.some((m) => m.role === "user" && m.text.includes("sample-app"))).toBe(true);

    const resumed = await rig.sessionHost.acceptMessage({ threadId: thread.id, text: "继续", model: rig.model });
    expect((await started(resumed))?.status).toBe("completed");
    const resumedReq = rig.requests[rig.requests.length - 1]!;
    expect(userTexts(resumedReq).join("\n")).toContain("sample-app");
    expect(userTexts(resumedReq).join("\n")).toContain("继续");
  }, 20_000);
});
