import { afterEach, describe, expect, it } from "vitest";
import { sseFinish, sseStart, sseText } from "./helpers/fakeModel";
import { bootLiveHost, type LiveHostRig } from "./helpers/liveHost";
import {
  effectivePermissionPolicy,
  loadPermissionPolicy,
  permissionPolicyFilePath,
} from "../src/main/safety/permissionPolicy";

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

/**
 * The first model answer is held open until the test releases it, so the turn is observable while
 * it runs; later answers answer at once.
 */
function holdFirstAnswer(current: LiveHostRig): () => void {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  current.onRespond(({ res, index }) => {
    sseStart(res);
    if (index === 1) {
      void gate.then(() => {
        sseText(res, "好的。");
        sseFinish(res, "stop");
      });
      return;
    }
    sseText(res, "后台工作完成。");
    sseFinish(res, "stop");
  });
  return release;
}

describe("S0 会话交互态判定（后台回调 / inbox / rhythm 绝不是用户在看着）", () => {
  it("hasActiveInteractiveTurn：用户 Turn 进行中为 true，后台与 rhythm Turn 进行中为 false", async () => {
    rig = await bootLiveHost();
    const releaseFirst = holdFirstAnswer(rig);

    const userThread = await rig.sessionHost.createThread({ title: "用户对话" });
    const userTurn = await rig.sessionHost.acceptMessage({
      threadId: userThread.id,
      text: "你好",
      model: rig.model,
    });
    expect(userTurn.kind).toBe("started");
    if (userTurn.kind !== "started") throw new Error("user turn did not start");
    // 用户自己的 Turn 在跑：调度器必须避让。
    await until(() => rig!.sessionHost.hasActiveInteractiveTurn() === true);
    releaseFirst();
    await userTurn.outcome;
    await until(() => rig!.sessionHost.hasActiveInteractiveTurn() === false);

    // ProposalService.queueRun 的 worker_callback 回调源：无人看着，不算交互中。
    const callbackThread = await rig.sessionHost.createThread({ title: "后台回调" });
    const callbackTurn = await rig.sessionHost.acceptMessage({
      threadId: callbackThread.id,
      text: "继续上一步",
      model: rig.model,
      triggerSource: "worker_callback",
    });
    expect(callbackTurn.kind).toBe("started");
    await until(() => rig!.sessionHost.isTurnRunning(callbackThread.id));
    expect(rig.sessionHost.hasActiveInteractiveTurn()).toBe(false);
    if (callbackTurn.kind === "started") await callbackTurn.outcome;
    await until(() => rig!.sessionHost.hasActiveInteractiveTurn() === false);

    // inbox 批处理来源同样无人看着。
    const inboxThread = await rig.sessionHost.createThread({ title: "收件箱批次" });
    const inboxTurn = await rig.sessionHost.acceptMessage({
      threadId: inboxThread.id,
      text: "处理这一批",
      model: rig.model,
      triggerSource: "inbox",
    });
    expect(inboxTurn.kind).toBe("started");
    await until(() => rig!.sessionHost.isTurnRunning(inboxThread.id));
    expect(rig.sessionHost.hasActiveInteractiveTurn()).toBe(false);
    if (inboxTurn.kind === "started") await inboxTurn.outcome;
    await until(() => rig!.sessionHost.hasActiveInteractiveTurn() === false);

    // rhythm 定时源（回归护栏：原本就排除）。
    const rhythmThread = await rig.sessionHost.createThread({ title: "定时触发" });
    const rhythmTurn = await rig.sessionHost.acceptMessage({
      threadId: rhythmThread.id,
      text: "到点了",
      model: rig.model,
      triggerSource: "rhythm",
      rhythmId: "r-s0",
    });
    expect(rhythmTurn.kind).toBe("started");
    await until(() => rig!.sessionHost.isTurnRunning(rhythmThread.id));
    expect(rig.sessionHost.hasActiveInteractiveTurn()).toBe(false);
    if (rhythmTurn.kind === "started") await rhythmTurn.outcome;
  }, 30_000);

  it("后台触发源构建的会话不吃线程级 full 预设（全局策略），用户 Turn 保留线程策略", async () => {
    rig = await bootLiveHost();
    rig.onRespond(({ res }) => {
      sseStart(res);
      sseText(res, "完成。");
      sseFinish(res, "stop");
    });
    const policyPath = permissionPolicyFilePath(rig.paths.homeDir);

    const userThread = await rig.sessionHost.createThread({ title: "用户对话-策略" });
    await rig.sessionHost.setConversationPermission(userThread.id, "full");
    const userTurn = await rig.sessionHost.acceptMessage({
      threadId: userThread.id,
      text: "帮我看看",
      model: rig.model,
    });
    if (userTurn.kind === "started") await userTurn.outcome;
    const userSession = rig.sessionHost.builtSession(userThread.id);
    expect(userSession).toBeDefined();
    // 前置自证：full 预设确实放大了该线程的策略，否则断言失去区分度。
    expect(effectivePermissionPolicy(policyPath, userThread.id).localExecution).toBe("full");
    expect(rig.sessionHost.sessionPermissionPolicy(userSession!.sessionId, userThread.id)).toEqual(
      effectivePermissionPolicy(policyPath, userThread.id),
    );

    const callbackThread = await rig.sessionHost.createThread({ title: "后台回调-策略" });
    await rig.sessionHost.setConversationPermission(callbackThread.id, "full");
    const callbackTurn = await rig.sessionHost.acceptMessage({
      threadId: callbackThread.id,
      text: "继续",
      model: rig.model,
      triggerSource: "worker_callback",
    });
    if (callbackTurn.kind === "started") await callbackTurn.outcome;
    const callbackSession = rig.sessionHost.builtSession(callbackThread.id);
    expect(callbackSession).toBeDefined();
    // 后台回调即使在 full 预设的对话里触发，也只拿全局默认策略——绝不继承完全本地执行。
    expect(rig.sessionHost.sessionPermissionPolicy(callbackSession!.sessionId, callbackThread.id)).toEqual(
      loadPermissionPolicy(policyPath),
    );
    expect(rig.sessionHost.sessionPermissionPolicy(callbackSession!.sessionId, callbackThread.id).localExecution).toBe(
      "sandboxed",
    );
  }, 30_000);
});
