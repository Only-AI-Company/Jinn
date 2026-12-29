import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ChatStreamEvent } from "../src/shared/chatStream";
import type { MessageAcceptance } from "../src/main/pi/turnInput";
import type { TurnOutcome } from "../src/main/pi/turnRunner";
import { sseFinish, sseStart, sseText, sseToolCalls } from "./helpers/fakeModel";
import { bootLiveHost, type LiveHostRig } from "./helpers/liveHost";

/**
 * Whether a call that ended badly is a tool that failed or was cut by the run's stop is read from
 * the host's own stop — did it ask the engine to stop before the call ended — never from the words
 * the call left. Until 2026-12-14 it was read from the words: a test run whose failure happened to
 * mention `AbortError` was passed over as stopped, and a call the engine skipped after Stop
 * ("Operation aborted") was counted as a tool that failed. The counts, the conversation's lines and
 * the run's record must say the same of a call.
 */

let rig: LiveHostRig | null = null;

afterEach(async () => {
  if (rig) {
    await rig.close();
    rig = null;
  }
});

function started(acceptance: MessageAcceptance): Promise<TurnOutcome> {
  if (acceptance.kind !== "started") throw new Error("the turn did not start");
  return acceptance.outcome;
}

async function until(condition: () => boolean | Promise<boolean>, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for the condition to become true.");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const endedSteps = (events: readonly ChatStreamEvent[]): string[] =>
  events.flatMap((event) => (event.type === "tool_end" && !event.ok ? [event.summary] : []));

describe("A call that ended badly", () => {
  it("is a tool that failed when it says AbortError and nobody stopped anything: counted, and said so in the conversation and the record", async () => {
    rig = await bootLiveHost();
    const events: ChatStreamEvent[] = [];
    rig.sessionHost.onChatEvent((event) => events.push(event));
    const workspace = mkdtempSync(join(tmpdir(), "jinn-live-ws-"));
    try {
      rig.onRespond(({ res, index }) => {
        sseStart(res);
        if (index === 1) {
          sseToolCalls(res, [["call_tests", "bash", { command: "echo 'AssertionError: expected 1 to be 2: AbortError: The operation was aborted'; exit 1" }]]);
          sseFinish(res, "tool_calls");
          return;
        }
        sseText(res, "测试没过。");
        sseFinish(res, "stop");
      });
      const thread = await rig.sessionHost.createThread({ title: "跑一下测试", workspacePath: workspace });

      const outcome = await started(await rig.sessionHost.acceptMessage({ threadId: thread.id, text: "跑一下测试", model: rig.model }));

      // One tool that failed — until 2026-12-14 none was counted, and the step read as stopped.
      expect(outcome).toMatchObject({ status: "completed", toolErrors: 1 });
      expect(endedSteps(events)).toEqual([expect.stringMatching(/^bash 失败：/u)]);
      const { recentRuns } = await rig.repos.getTelemetrySummary(5);
      expect(recentRuns.find((record) => record.threadId === thread.id)).toMatchObject({ status: "completed", toolErrors: 1 });
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  }, 20_000);

  it("is cut by the stop when the host stopped the run: the engine's own 'Operation aborted' is not a tool that failed", async () => {
    rig = await bootLiveHost();
    const events: ChatStreamEvent[] = [];
    rig.sessionHost.onChatEvent((event) => events.push(event));
    rig.onRespond(({ res, index }) => {
      sseStart(res);
      if (index === 1) {
        // The first call waits for the person's card; the second is prepared only after it.
        sseToolCalls(res, [
          ["call_push", "bash", { command: "git push origin main" }],
          ["call_after", "bash", { command: "echo second" }],
        ]);
        sseFinish(res, "tool_calls");
        return;
      }
      sseText(res, "推上去了。");
      sseFinish(res, "stop");
    });
    const workspace = mkdtempSync(join(tmpdir(), "jinn-live-ws-"));
    try {
      const thread = await rig.sessionHost.createThread({ title: "停下等待批准的一轮", workspacePath: workspace });

      const accepted = await rig.sessionHost.acceptMessage({ threadId: thread.id, text: "推代码", model: rig.model });
      await until(async () => (await rig!.approvalService.listPending(thread.id)).length === 1);
      await rig.sessionHost.stop(thread.id);
      const outcome = await started(accepted);

      // Until 2026-12-14 the call the engine skipped came back "Operation aborted" and was counted as a tool
      // that failed. The one that waited for the card had it taken back by the same stop: it is not a rule's.
      expect(outcome).toMatchObject({ status: "cancelled" });
      for (const count of ["toolErrors", "blockedToolCalls", "rejectedToolCalls", "deferredToolCalls"]) expect(outcome, count).not.toHaveProperty(count);
      const steps = endedSteps(events);
      expect(steps).toHaveLength(2);
      for (const step of steps) expect(step).toBe("bash 已停止：这一轮被停止");
      const { recentRuns } = await rig.repos.getTelemetrySummary(5);
      expect(recentRuns.find((record) => record.threadId === thread.id)).toMatchObject({ status: "cancelled", toolErrors: 0 });
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  }, 30_000);

  it("is cut by the stop while it ran: the counts and the conversation agree it was stopped, not failed", async () => {
    rig = await bootLiveHost();
    const events: ChatStreamEvent[] = [];
    rig.sessionHost.onChatEvent((event) => events.push(event));
    const workspace = mkdtempSync(join(tmpdir(), "jinn-live-ws-"));
    try {
      rig.onRespond(({ res, index }) => {
        sseStart(res);
        if (index === 1) {
          sseToolCalls(res, [["call_wait", "bash", { command: "sleep 20" }]]);
          sseFinish(res, "tool_calls");
          return;
        }
        sseText(res, "等完了。");
        sseFinish(res, "stop");
      });
      const thread = await rig.sessionHost.createThread({ title: "停在一次等待上", workspacePath: workspace });

      const accepted = await rig.sessionHost.acceptMessage({ threadId: thread.id, text: "等一会儿", model: rig.model });
      await until(() => events.some((event) => event.type === "tool_start" && event.toolName === "bash"));
      await rig.sessionHost.stop(thread.id);
      const outcome = await started(accepted);

      expect(outcome).toMatchObject({ status: "cancelled" });
      expect(outcome).not.toHaveProperty("toolErrors");
      expect(endedSteps(events)).toEqual(["bash 已停止：这一轮被停止"]);
      const { recentRuns } = await rig.repos.getTelemetrySummary(5);
      expect(recentRuns.find((record) => record.threadId === thread.id)).toMatchObject({ status: "cancelled", toolErrors: 0 });
      // The conversation is told it was the stop, structurally: the step is interrupted, not failed. Until
      // 2026-12-14 it came back `ok: false` and nothing else, and the timeline showed and counted a failure.
      // What the interface reduces that into — a step interrupted, counted with no failure — is held
      // beside the other timeline cases (`tests/renderer/chat-event-reducer.test.ts`).
      const ended = events.find((event) => event.type === "tool_end");
      expect(ended).toMatchObject({ type: "tool_end", ok: false, stopped: true });
      expect(ended).not.toHaveProperty("held");
      // Read back from its file, the conversation says the same: the engine's sentence is all it has.
      const history = await rig.sessionHost.loadThreadMessages(thread.id);
      const cut = history.flatMap((message) => message.steps ?? []).find((step) => step.status !== "done");
      expect(cut).toMatchObject({ status: "interrupted", summary: "bash 已停止：这一轮被停止" });
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  }, 30_000);
});
