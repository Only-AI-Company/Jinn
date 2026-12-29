import { mkdtempSync, rmSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { sseFinish, sseStart, sseText, sseToolCalls, userTexts } from "./helpers/fakeModel";
import { bootLiveHost, type LiveHostRig } from "./helpers/liveHost";

let rig: LiveHostRig | null = null;

afterEach(async () => {
  if (rig) {
    await rig.close();
    rig = null;
  }
});

/**
 * Found on 2026-12-18 by the acceptance suite's steer scenario (02 C4), which fails only after the
 * scenario that stops a silent turn (02 C3b) and passes on its own.
 */
describe("a steer in a turn that follows a stopped one", () => {
  /**
   * `silent`: a held request sends nothing, not even its headers, until released — how the acceptance
   * stand-in holds an answer back (`delayMs`). Otherwise the stream opens first and only the text waits.
   */
  async function run(
    stopFirstTurn: boolean,
    silent: boolean,
  ): Promise<{ kind: string; requests: number; steersDelivered: number; status: string }> {
    rig = await bootLiveHost();
    const dir = mkdtempSync(join(tmpdir(), "jinn-steer-ws-"));
    try {
      let releaseFirst!: () => void;
      const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
      let firstArrived!: () => void;
      const firstSeen = new Promise<void>((resolve) => { firstArrived = resolve; });
      let releaseHeld!: () => void;
      const heldGate = new Promise<void>((resolve) => { releaseHeld = resolve; });
      let heldArrived!: () => void;
      const heldSeen = new Promise<void>((resolve) => { heldArrived = resolve; });
      // One answer per request, in the order the turns make them.
      const answers: ((res: ServerResponse) => void)[] = [];
      if (stopFirstTurn) {
        answers.push((res) => {
          if (!silent) sseStart(res);
          firstArrived();
          // Open until the test says so: this is the turn the person stops.
          void firstGate.then(() => { if (silent) sseStart(res); sseText(res, "第一轮的回答"); sseFinish(res, "stop"); });
        });
      }
      answers.push(
        (res) => {
          sseStart(res);
          sseToolCalls(res, [["r1", "read", { path: join(dir, "README.md") }]]);
          sseFinish(res, "tool_calls");
        },
        (res) => {
          if (!silent) sseStart(res);
          heldArrived();
          // Open until the test says so: the steer lands while this request is being answered.
          void heldGate.then(() => { if (silent) sseStart(res); sseText(res, "第二段。"); sseFinish(res, "stop"); });
        },
        (res) => {
          sseStart(res);
          sseText(res, "收到插话。");
          sseFinish(res, "stop");
        },
      );
      rig.onRespond(({ res }) => {
        (answers.shift() ?? ((closed) => { sseStart(closed); sseFinish(closed, "stop"); }))(res);
      });
      const thread = await rig.sessionHost.createThread({ title: "插话", workspacePath: dir });
      if (stopFirstTurn) {
        const stopped = await rig.sessionHost.acceptMessage({ threadId: thread.id, text: "第一轮", model: rig.model });
        await Promise.race([firstSeen, new Promise<void>((resolve) => setTimeout(resolve, 10_000))]);
        await rig.sessionHost.stop(thread.id);
        releaseFirst();
        if (stopped.kind === "started") await stopped.outcome;
      }
      const second = await rig.sessionHost.acceptMessage({ threadId: thread.id, text: "开始第二步", model: rig.model });
      if (second.kind !== "started") throw new Error(`the second turn did not start (${second.kind})`);
      await Promise.race([heldSeen, new Promise<void>((resolve) => setTimeout(resolve, 10_000))]);
      const steered = await rig.sessionHost.acceptMessage({ threadId: thread.id, text: "插话：看看 README", model: rig.model });
      releaseHeld();
      const outcome = await second.outcome;
      // A steer travels in the prompt envelope, marked as one.
      const steersDelivered = rig.requests.filter((request) => userTexts(request).some((text) => text.includes('"source":"steer"'))).length;
      return { kind: steered.kind, requests: rig.requests.length, steersDelivered, status: outcome.status };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it("reaches the model as it does in any other turn", async () => {
    const afterStop = await run(true, false);
    // What the person was told: delivered into the running turn. The turn must then carry it to the model.
    expect(afterStop.kind).toBe("steered");
    expect(afterStop.status).toBe("completed");
    expect(afterStop.requests, "no request carried the steer").toBe(4);
    expect(afterStop.steersDelivered).toBe(1);
  }, 30_000);

  it("is the same when no turn was stopped before it (the control)", async () => {
    const control = await run(false, false);
    expect(control.kind).toBe("steered");
    expect(control.requests).toBe(3);
    expect(control.steersDelivered).toBe(1);
  }, 30_000);

  it("is carried by the next request when the answer was held back without headers, after a stop", async () => {
    const silent = await run(true, true);
    expect(silent.kind).toBe("steered");
    expect(silent.status).toBe("completed");
    expect(silent.requests, "no request carried the steer").toBe(4);
    expect(silent.steersDelivered).toBe(1);
  }, 30_000);

  it("is carried the same way without a stop before it (the control for held-back answers)", async () => {
    const silent = await run(false, true);
    expect(silent.kind).toBe("steered");
    expect(silent.requests).toBe(3);
    expect(silent.steersDelivered).toBe(1);
  }, 30_000);
});
