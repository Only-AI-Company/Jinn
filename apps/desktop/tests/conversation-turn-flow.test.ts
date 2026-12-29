import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ChatStreamEvent } from "../src/shared/chatStream";
import {
  sseFinish,
  sseStart,
  sseText,
  sseThinking,
  sseToolCalls,
  imageBlockCount,
  systemText,
  toolResultTexts,
  userTexts,
} from "./helpers/fakeModel";
import { bootLiveHost, type LiveHostRig } from "./helpers/liveHost";

const ONE_PIXEL_PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

let rig: LiveHostRig | null = null;

afterEach(async () => {
  if (rig) {
    await rig.close();
    rig = null;
  }
});

async function until(condition: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for the condition to become true.");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe("Conversation turn flow: acceptance, live phases, end states", () => {
  it("accepts a message before the model answers, streams what the turn is doing, and delivers a steer sent right after the start", async () => {
    rig = await bootLiveHost();
    const events: ChatStreamEvent[] = [];
    rig.sessionHost.onChatEvent((event) => events.push(event));

    let releaseFirstResponse: () => void = () => undefined;
    const firstResponseGate = new Promise<void>((resolve) => {
      releaseFirstResponse = resolve;
    });
    rig.onRespond(({ res, index }) => {
      sseStart(res);
      if (index === 1) {
        // Held open: the test acts while the first model request is still unanswered.
        void firstResponseGate.then(() => {
          sseThinking(res, "先看记忆，再回答。");
          sseText(res, "好的。");
          sseFinish(res, "stop");
        });
        return;
      }
      sseText(res, "收到插话。");
      sseFinish(res, "stop");
    });

    const thread = await rig.sessionHost.createThread({ title: "受理与过程" });

    const acceptance = await rig.sessionHost.acceptMessage({ threadId: thread.id, text: "第一条", model: rig.visionModel });
    expect(acceptance.kind).toBe("started");
    // Accepted, yet nothing has come back: the model request is still open.
    expect(events.some((event) => event.type === "turn_end")).toBe(false);
    expect((await rig.repos.getThread(thread.id))?.state).toBe("active");

    // A second message during the running turn is a steer — images included, not refused.
    const steer = await rig.sessionHost.acceptMessage({
      threadId: thread.id,
      text: "插话：补充一句",
      model: rig.visionModel,
      images: [{ dataBase64: ONE_PIXEL_PNG, mimeType: "image/png" }],
    });
    expect(steer.kind).toBe("steered");

    releaseFirstResponse();
    await until(() => events.some((event) => event.type === "turn_end"));

    // Plain user text reaches the model as typed: no machine header.
    expect(userTexts(rig.requests[0]!)[0]).toBe("第一条");
    // The steer reached the model inside this same turn — text and image both. It rides the next
    // request whenever that request happens to be made, so read the final request's full history.
    const lastRequest = rig.requests[rig.requests.length - 1]!;
    const deliveredUsers = userTexts(lastRequest);
    expect(deliveredUsers.some((text) => text.includes("插话：补充一句"))).toBe(true);
    expect(imageBlockCount(lastRequest)).toBe(1);

    // The live line always knew what was happening, in order.
    const phases = events.flatMap((event) => (event.type === "activity" ? [event.phase] : []));
    expect(phases[0]).toBe("waiting_model");
    expect(phases).toContain("thinking");
    expect(phases).toContain("writing");
    expect(events.filter((event) => event.type === "text_delta").map((event) => (event.type === "text_delta" ? event.delta : "")).join("")).toContain("好的。");

    const end = events.find((event) => event.type === "turn_end");
    expect(end).toMatchObject({ type: "turn_end", status: "completed" });
    expect((await rig.repos.getThread(thread.id))?.state).toBe("idle");
  }, 20_000);

  it("refuses a scheduled message on a busy thread rather than steering it into the current work", async () => {
    rig = await bootLiveHost();
    let releaseResponse!: () => void;
    const gate = new Promise<void>((resolve) => { releaseResponse = resolve; });
    rig.onRespond(({ res, index }) => {
      sseStart(res);
      if (index === 1) {
        void gate.then(() => { sseText(res, "Original result"); sseFinish(res, "stop"); });
      } else {
        sseText(res, "Unexpected second turn"); sseFinish(res, "stop");
      }
    });
    const thread = await rig.sessionHost.createThread({ title: "Scheduled admission" });
    const first = await rig.sessionHost.acceptMessage({ threadId: thread.id, text: "Original user work", model: rig.model });
    expect(first.kind).toBe("started");
    const scheduled = rig.sessionHost.acceptMessage({
      threadId: thread.id, text: "SCHEDULED_MARKER", model: rig.model,
      triggerSource: "rhythm", rhythmId: "scheduled",
    });
    const result = await scheduled.then(
      (value) => ({ refused: false, kind: value.kind }),
      () => ({ refused: true, kind: null }),
    );
    releaseResponse();
    if (first.kind === "started") await first.outcome;
    expect(result.refused).toBe(true);
    expect(rig.requests.flatMap(userTexts).join("\n")).not.toContain("SCHEDULED_MARKER");
    expect(rig.requests).toHaveLength(1);
  }, 20_000);

  it("refuses to send an image to a model without image input instead of letting it be silently dropped", async () => {
    rig = await bootLiveHost();
    const events: ChatStreamEvent[] = [];
    rig.sessionHost.onChatEvent((event) => events.push(event));

    const thread = await rig.sessionHost.createThread({ title: "不支持图片的模型" });
    await expect(
      rig.sessionHost.acceptMessage({
        threadId: thread.id,
        text: "看看这张图",
        model: rig.model,
        images: [{ dataBase64: ONE_PIXEL_PNG, mimeType: "image/png" }],
      }),
    ).rejects.toThrow(/没有声明能看图.*你的输入已保留/);

    // Nothing was sent: no turn started, no request made, the thread is untouched.
    expect(events).toHaveLength(0);
    expect(rig.requests).toHaveLength(0);
    expect((await rig.repos.getThread(thread.id))?.state).toBe("idle");
  }, 20_000);

  it("ends a length-limited turn as `truncated`: nothing throws, telemetry counts it as completed and flags it, and the notice survives a reload", async () => {
    rig = await bootLiveHost();
    const events: ChatStreamEvent[] = [];
    rig.sessionHost.onChatEvent((event) => events.push(event));
    rig.onRespond(({ res }) => {
      sseStart(res);
      sseText(res, "写到一半");
      sseFinish(res, "length");
    });

    const thread = await rig.sessionHost.createThread({ title: "截断" });
    await rig.sessionHost.sendMessage({ threadId: thread.id, text: "写一份长报告", model: rig.model });

    const end = events.find((event) => event.type === "turn_end");
    expect(end).toMatchObject({ type: "turn_end", status: "truncated" });
    expect(end?.type === "turn_end" ? end.error : "unexpected").toBeUndefined();

    const streamed = events.flatMap((event) => (event.type === "text_delta" ? [event.delta] : [])).join("");
    expect(streamed).toContain("写到一半");
    expect(streamed).toContain("已被截断。回复「继续」可接着输出剩余内容");

    const telemetry = await rig.repos.getTelemetrySummary();
    expect(telemetry.failedRuns).toBe(0);
    expect(telemetry.recentRuns[0]?.status).toBe("completed");
    expect(telemetry.recentRuns[0]?.errorBreakdownJson).toContain("truncated_length");

    const history = await rig.sessionHost.loadThreadMessages(thread.id);
    const answer = history.find((message) => message.role === "assistant")?.text ?? "";
    expect(answer).toContain("写到一半");
    expect(answer).toContain("回复「继续」");
    // The flag, not the wording, is what lets the timeline offer to go on after a reload.
    expect(history.find((message) => message.role === "assistant")?.truncated).toBe(true);
  }, 20_000);

  it("ends a turn the model service fails as `failed` with the provider's reason, and records the failure", async () => {
    rig = await bootLiveHost();
    const events: ChatStreamEvent[] = [];
    rig.sessionHost.onChatEvent((event) => events.push(event));
    rig.onRespond(({ res }) => {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "upstream rejected the key" } }));
    });

    const thread = await rig.sessionHost.createThread({ title: "服务失败" });
    await rig.sessionHost.sendMessage({ threadId: thread.id, text: "会失败的一条", model: rig.model });

    const end = events.find((event) => event.type === "turn_end");
    expect(end).toMatchObject({ type: "turn_end", status: "failed" });
    expect(end?.type === "turn_end" ? end.error : "").toContain("upstream rejected the key");
    expect((await rig.repos.getTelemetrySummary()).failedRuns).toBe(1);
    expect((await rig.repos.getThread(thread.id))?.state).toBe("idle");
  }, 30_000);

  it("runs bash inside the sandbox, told by the prompt that file search goes through bash, and returns a kernel refusal with its reason", async () => {
    rig = await bootLiveHost();
    const events: ChatStreamEvent[] = [];
    rig.sessionHost.onChatEvent((event) => events.push(event));
    const workspace = mkdtempSync(join(tmpdir(), "jinn-live-ws-"));
    try {
      rig.onRespond(({ res, index }) => {
        sseStart(res);
        if (index === 1) {
          sseToolCalls(res, [
            ["call_denied", "bash", { command: "security find-generic-password -s jinn-live-probe" }],
            ["call_ok", "bash", { command: "echo ok > note.txt && cat note.txt" }],
          ]);
          sseFinish(res, "tool_calls");
          return;
        }
        sseText(res, "完成。");
        sseFinish(res, "stop");
      });

      const thread = await rig.sessionHost.createThread({ title: "沙箱内命令", workspacePath: workspace });
      await rig.sessionHost.sendMessage({ threadId: thread.id, text: "跑两条命令", model: rig.model });

      // The prompt is the host's and tells the model to prefer the unlocked read-only search tools.
      expect(systemText(rig.requests[0]!)).toContain("查找文件、搜索内容优先使用只读内置工具 find、grep、ls");

      const results = toolResultTexts(rig.requests[1]!);
      expect(results).toHaveLength(2);
      const denied = results.find((text) => text.includes("钥匙串工具 security"));
      const allowed = results.find((text) => text.includes("ok"));
      expect(denied).toBeDefined();
      expect(denied).toMatch(/operation not permitted/i);
      expect(allowed).toBeDefined();
      expect(allowed).not.toContain("系统沙箱拒绝");

      // What the timeline shows is the cause in words; the raw kernel line is still in the step's output.
      const failedEnd = events.find((event) => event.type === "tool_end" && !event.ok);
      expect(failedEnd?.type === "tool_end" ? failedEnd.summary : "").toBe("bash 失败：命令被安全策略拦截（运行「钥匙串工具 security」被拒绝）");
      expect(failedEnd?.type === "tool_end" ? failedEnd.outputPreview ?? "" : "").toMatch(/operation not permitted/i);
      const okEnd = events.find((event) => event.type === "tool_end" && event.ok);
      expect(okEnd?.type === "tool_end" ? okEnd.summary : "").toBe("bash 已完成");
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  }, 20_000);

  it("queues messages in FIFO order on a busy thread, supports reorder/remove, and drains after turn settle", async () => {
    rig = await bootLiveHost();
    const events: ChatStreamEvent[] = [];
    rig.sessionHost.onChatEvent((event) => events.push(event));

    let releaseFirst!: () => void;
    const gate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    let turnIndex = 0;
    rig.onRespond(({ res }) => {
      turnIndex += 1;
      sseStart(res);
      if (turnIndex === 1) {
        void gate.then(() => {
          sseText(res, "第一轮完成");
          sseFinish(res, "stop");
        });
        return;
      }
      sseText(res, `队列第${turnIndex - 1}条完成`);
      sseFinish(res, "stop");
    });

    const thread = await rig.sessionHost.createThread({ title: "FIFO 队列" });
    const first = await rig.sessionHost.enqueueMessage({ threadId: thread.id, text: "首轮任务", model: rig.model });
    expect(first.kind).toBe("started");

    const q1 = await rig.sessionHost.enqueueMessage({ threadId: thread.id, text: "排队-A", model: rig.model });
    const q2 = await rig.sessionHost.enqueueMessage({ threadId: thread.id, text: "排队-B", model: rig.model });
    const q3 = await rig.sessionHost.enqueueMessage({ threadId: thread.id, text: "排队-C", model: rig.model });
    expect(q1).toMatchObject({ kind: "queued", queueSize: 1 });
    expect(q2).toMatchObject({ kind: "queued", queueSize: 2 });
    expect(q3).toMatchObject({ kind: "queued", queueSize: 3 });

    expect(rig.sessionHost.promoteQueuedMessage(thread.id, 2)).toBe(true);
    expect(rig.sessionHost.removeQueuedMessage(thread.id, 2)).toBe(true);
    expect(rig.sessionHost.queueState(thread.id).map((m) => m.text)).toEqual(["排队-C", "排队-A"]);

    await expect(
      rig.sessionHost.enqueueMessage({ threadId: thread.id, text: "定时抢占", model: rig.model, triggerSource: "rhythm" }),
    ).rejects.toThrow("正在执行其他工作");

    releaseFirst();
    await until(() => events.filter((e) => e.type === "turn_end").length >= 3, 15_000);
    expect(rig.sessionHost.queueState(thread.id)).toHaveLength(0);
    // A drained message is a turn of the same conversation: its request carries what was said before,
    // so the message delivered in that turn is the last user text, not the first.
    expect(userTexts(rig.requests[1]!).at(-1)).toBe("排队-C");
    expect(userTexts(rig.requests[2]!).at(-1)).toBe("排队-A");
  }, 25_000);
});
