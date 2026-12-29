import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { retireSession } from "../src/main/pi/sessionRetire";
import type { ChatStreamEvent } from "../src/shared/chatStream";
import { getJinnHostBridge, type JinnHostBridge } from "../src/shared/hostBridge";
import { sseFinish, sseStart, sseText, sseToolCalls } from "./helpers/fakeModel";
import { seamFactory } from "./helpers/seamFactory";
import { bootLiveHost, type LiveHostRig } from "./helpers/liveHost";
import type { MessageAcceptance } from "../src/main/pi/turnInput";
import type { TurnOutcome } from "../src/main/pi/turnRunner";

/**
 * What belongs to a session stays with it until the session is retired: its risk classifiers, the
 * approvals its run waits for, the partner its approvals are recorded under, its in-flight locks.
 */

let rig: LiveHostRig | null = null;

afterEach(async () => {
  if (rig) {
    await rig.close();
    rig = null;
  }
});

function bridge(): JinnHostBridge {
  if (!rig) throw new Error("the host bridge is not installed");
  return rig.bridge;
}

/** The outcome of whichever acceptance started a turn; resolves at once when none did. */
function started(...acceptances: readonly MessageAcceptance[]): Promise<TurnOutcome | null> {
  for (const acceptance of acceptances) {
    if (acceptance.kind === "started") return acceptance.outcome;
  }
  return Promise.resolve(null);
}

async function until(condition: () => boolean | Promise<boolean>, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for the condition to become true.");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe("A stopped run takes back the approval it was waiting for", () => {
  it("ends the card when the turn is stopped while an approval is open, instead of leaving it to time out", async () => {
    rig = await bootLiveHost();
    // An outward git push asks for the person's approval: the call waits in the approval hook.
    rig.onRespond(({ res, index }) => {
      sseStart(res);
      if (index === 1) {
        sseToolCalls(res, [["call_push", "bash", { command: "git push origin main" }]]);
        sseFinish(res, "tool_calls", [5, 2]);
        return;
      }
      sseText(res, "好的。");
      sseFinish(res, "stop", [5, 2]);
    });
    const events: ChatStreamEvent[] = [];
    rig.sessionHost.onChatEvent((event) => events.push(event));
    const thread = await rig.sessionHost.createThread({ title: "停在一次审批上", workspacePath: rig.paths.homeDir });

    const accepted = await rig.sessionHost.acceptMessage({ threadId: thread.id, text: "推送代码", model: rig.model });
    await until(async () => (await bridge().safety.listPendingApprovals(thread.id)).length === 1);
    const [card] = await bridge().safety.listPendingApprovals(thread.id);

    // The hook is still waiting for a person, so Pi never settles this run: the forced stop retires
    // the session, and retiring is what takes the card back.
    const stoppedAt = Date.now();
    await rig.sessionHost.stop(thread.id);
    await started(accepted);

    expect(await bridge().safety.listPendingApprovals(thread.id)).toEqual([]);
    expect(events.filter((event) => event.type === "turn_end")).toEqual([
      expect.objectContaining({ type: "turn_end", threadId: thread.id, status: "cancelled" }),
    ]);
    // An approval given after that is not one that will run: it changes nothing and says so.
    await expect(rig.approvalService.resolve(card!.id, "approved")).rejects.toThrow(/已经结束|已随上次会话结束/);
    expect(Date.now() - stoppedAt).toBeLessThan(12_000);
    // Nothing was clicked: no tool result speaks of a click.
    expect(JSON.stringify(rig.requests)).not.toContain("clicked");
  }, 20_000);
});

describe("Risk classifiers belong to the session that registered them", () => {
  it("a reload of the extensions takes none away from a session, and gives none to one that never had them", async () => {
    rig = await bootLiveHost();
    const thread = await rig.sessionHost.createThread({ title: "分类器归属" });
    rig.sessionHost.registerSessionThreadMapping("sess-old", thread.id);
    bridge().safety.registerRiskClassifier("sess-old", "custom_act", () => ({ irreversibleOutward: true, labelHint: "外发" }));

    // Switching extensions re-registers every classifier there is; this one was registered by a session.
    await rig.extensionManager.reload({ probeMcp: false });

    const old = bridge().safety.evaluateToolCall({
      sessionId: "sess-old",
      toolCallId: "tc-old",
      toolName: "custom_act",
      input: { n: 1 },
      cwd: "/tmp",
      runKey: "r",
    });
    await new Promise((resolve) => setTimeout(resolve, 25));
    const pending = await bridge().safety.listPendingApprovals(thread.id);
    expect(pending.map((approval) => approval.actionSummary)).toEqual([expect.stringContaining("外发")]);
    await bridge().safety.endRun({ sessionId: "sess-old" });
    expect((await old).allow).toBe(false);

    // A session that never registered a classifier for the tool is not covered by another session's.
    const other = await bridge().safety.evaluateToolCall({
      sessionId: "sess-other",
      toolCallId: "tc-other",
      toolName: "custom_act",
      input: { n: 1 },
      cwd: "/tmp",
      runKey: "r",
    });
    expect(other.allow).toBe(true);
  }, 20_000);

  it("retiring a session drops its classifiers", async () => {
    rig = await bootLiveHost();
    const thread = await rig.sessionHost.createThread({ title: "分类器随会话退役" });
    // A real session: @jinn/pi-ext-terminal registers its dynamic classifier when the session starts.
    const session = await seamFactory(rig.paths, rig.configStore, rig.extensionManager).create({
      role: "boss",
      partnerId: "boss",
      threadId: thread.id,
      cwd: null,
      workspaces: [],
      model: rig.model,
      sessionManager: SessionManager.inMemory(rig.paths.homeDir),
    });
    const pushInTerm = (runKey: string) =>
      bridge().safety.evaluateToolCall({
        sessionId: session.sessionId,
        toolCallId: "tc-term-push",
        toolName: "terminal_start",
        input: { command: "git push origin main" },
        cwd: "/tmp",
        runKey,
      });
    rig.sessionHost.registerSessionThreadMapping(session.sessionId, thread.id);

    // While the session lives, the dynamic classifier asks; the run ends, and the card goes.
    const live = pushInTerm("r-1");
    await until(async () => (await bridge().safety.listPendingApprovals(thread.id)).length === 1);
    expect(await bridge().safety.listPendingApprovals(thread.id)).toHaveLength(1);
    await bridge().safety.endRun({ sessionId: session.sessionId });
    expect((await live).allow).toBe(false);

    await retireSession(session);
    // Classifier was dropped with the retired session: the non-MCP call is no longer classified.
    expect((await pushInTerm("r-2")).allow).toBe(true);
  }, 20_000);
});

describe("Approvals and locks are the session's own", () => {
  const send = (sessionId: string, toolCallId: string, runKey: string) => ({
    sessionId,
    toolCallId,
    toolName: "gmail_send",
    input: { to: "ceo@example.com", body: "a reply" },
    cwd: "/tmp",
    runKey,
  });

  it("a worker session's approval is recorded under the worker, not under the conversation it serves", async () => {
    rig = await bootLiveHost();
    const thread = await rig.sessionHost.createThread({ title: "工人要批准" });
    rig.sessionHost.registerSessionThreadMapping("sess-worker", thread.id);
    bridge().safety.registerSessionPartner("sess-worker", "writer-1");

    const waiting = bridge().safety.evaluateToolCall(send("sess-worker", "tc-w", "r"));
    await until(async () => (await bridge().safety.listPendingApprovals(thread.id)).length === 1);
    const [approval] = await bridge().safety.listPendingApprovals(thread.id);
    expect(approval?.partnerId).toBe("writer-1");
    expect((await rig.repos.getThread(thread.id))?.partnerId ?? "boss").toBe("boss");

    await bridge().safety.endRun({ sessionId: "sess-worker" });
    expect((await waiting).allow).toBe(false);
  }, 20_000);

  it("the same call id in another session neither reports nor releases this session's approved call", async () => {
    rig = await bootLiveHost();
    const threadA = await rig.sessionHost.createThread({ title: "甲" });
    const threadB = await rig.sessionHost.createThread({ title: "乙" });
    rig.sessionHost.registerSessionThreadMapping("sess-a", threadA.id);
    rig.sessionHost.registerSessionThreadMapping("sess-b", threadB.id);
    const pending = async (threadId: string) => bridge().safety.listPendingApprovals(threadId);

    const a = bridge().safety.evaluateToolCall(send("sess-a", "call_1", "r"));
    await until(async () => (await pending(threadA.id)).length === 1);
    await rig.approvalService.resolve((await pending(threadA.id))[0]!.id, "approved");
    expect((await a).allow).toBe(true);
    // Approved and running in session A; the same id is used by session B and reports there first.
    await bridge().safety.finishApprovedToolCall({
      sessionId: "sess-b",
      toolCallId: "call_1",
      toolName: "gmail_send",
      approvalId: "none",
      idempotencyKey: "none",
      targetSummary: "send",
      isError: false,
      receiptPreview: "none",
    });
    const again = await bridge().safety.evaluateToolCall(send("sess-a", "call_9", "r"));
    expect(again.allow).toBe(false);
    expect(again.reason).toContain("并发去重锁");
  }, 20_000);
});
