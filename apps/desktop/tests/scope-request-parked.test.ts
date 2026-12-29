import { NOT_DONE_LEAD, UNATTENDED_NOTE } from "@jinn/host-sdk";
import { afterEach, describe, expect, it } from "vitest";
import type { ApprovalParkedEvent } from "../src/main/safety/approvalEvents";
import type { ChatStreamEvent } from "../src/shared/chatStream";
import { sseFinish, sseStart, sseText, sseToolCalls, toolResultTexts } from "./helpers/fakeModel";
import { bootLiveHost, type LiveHostRig } from "./helpers/liveHost";

/**
 * A run nobody watches — a schedule's, a background job's — that asks for a wider allowance is
 * handed back instead of shown a card: what it asked for waits for the person. Until 2026-12-14 the
 * request came back from the host as "nobody answered" of no kind in particular, the tool reported
 * a call that went well, and the run ended as completed while a notification said a step was
 * waiting.
 */

let rig: LiveHostRig | null = null;

afterEach(async () => {
  if (rig) {
    await rig.close();
    rig = null;
  }
});

const SCOPE_CALL = ["call-scope-1", "browser_request_scope", { sites: ["notion.so"], categories: ["send"], reason: "你说这个站点交给你" }] as const;

/** A model that activates browser_request_scope, asks for the allowance once, and then stops. */
function modelAskingForScope(): void {
  rig!.onRespond(({ res, index }) => {
    sseStart(res);
    if (index === 1) {
      sseToolCalls(res, [["load-scope", "tool_search", { query: "browser_request_scope" }]]);
      sseFinish(res, "tool_calls", [5, 2]);
      return;
    }
    if (index === 2) {
      sseToolCalls(res, [SCOPE_CALL]);
      sseFinish(res, "tool_calls", [5, 2]);
      return;
    }
    sseText(res, "好，那一步我先不做。");
    sseFinish(res, "stop", [5, 2]);
  });
}

describe("A request for a wider allowance that nobody was there to answer", () => {
  it("is a step waiting for the person: said so in the conversation, counted in the run, and told to the model", async () => {
    rig = await bootLiveHost();
    // Wired as the app wires it: asked for an approval, the service asks which run the session is in.
    rig.approvalService.useRunSource((sessionId) => rig!.trust.source(sessionId));
    const parked: ApprovalParkedEvent[] = [];
    rig.approvalService.onApprovalDeferred((step) => parked.push(step));
    modelAskingForScope();
    const events: ChatStreamEvent[] = [];
    rig.sessionHost.onChatEvent((event) => events.push(event));
    const thread = await rig.sessionHost.createThread({ title: "定时任务要授权", workspacePath: rig.paths.homeDir });

    const accepted = await rig.sessionHost.acceptMessage({ threadId: thread.id, text: "把周报发到 Notion", model: rig.model, triggerSource: "rhythm" });
    if (accepted.kind !== "started") throw new Error("the turn did not start");
    const outcome = await accepted.outcome;

    // The run ended as one with a step waiting, not as one that went well and not as one that failed.
    expect(outcome).toMatchObject({ status: "completed", deferredToolCalls: 1 });
    for (const count of ["toolErrors", "blockedToolCalls", "rejectedToolCalls"]) expect(outcome, count).not.toHaveProperty(count);
    expect(parked).toEqual([{ threadId: thread.id, toolName: "browser_request_scope", actionSummary: expect.stringContaining("notion.so"), payloadJson: expect.any(String) }]);
    // The conversation says the step waits for the person, in the words every parked step has.
    const ended = events.find((event) => event.type === "tool_end" && event.toolName === "browser_request_scope");
    expect(ended).toMatchObject({
      type: "tool_end",
      toolName: "browser_request_scope",
      ok: false,
      held: "parked",
      summary: "browser_request_scope 等你决定：这一步没有执行；要做的话，在这里回复一句",
    });
    // What the model read is the held-back sentence, then what was not granted.
    const told = toolResultTexts(rig.requests[2]!).at(-1)!;
    expect(told).toBe(
      `${NOT_DONE_LEAD}${UNATTENDED_NOTE}\n没有获准：「发送」仍然每次先问。这次授权请求没有人回复，不是用户拒绝了。需要确认的步骤不要做：把要做的那一步（在哪个站点、做什么、为什么）写进最终汇报，或当着用户再问一次，然后继续做其余不需要确认的步骤。\n用户列进「总是先问我的操作」的步骤不在授权范围内，仍然会先问。`,
    );
    // No card exists for it: nothing waits for the run.
    expect(await rig.approvalService.listPending(thread.id)).toEqual([]);
  }, 30_000);

  it("is asked on a card, and nothing is parked, when the person is there", async () => {
    rig = await bootLiveHost();
    rig.approvalService.useRunSource((sessionId) => rig!.trust.source(sessionId));
    const parked: ApprovalParkedEvent[] = [];
    rig.approvalService.onApprovalDeferred((step) => parked.push(step));
    modelAskingForScope();
    const events: ChatStreamEvent[] = [];
    rig.sessionHost.onChatEvent((event) => events.push(event));
    const thread = await rig.sessionHost.createThread({ title: "当面要授权", workspacePath: rig.paths.homeDir });

    const asking = rig.sessionHost.acceptMessage({ threadId: thread.id, text: "把周报发到 Notion", model: rig.model });
    // The card is the person's to answer; it is turned down.
    await until(async () => (await rig!.approvalService.listPending(thread.id)).length === 1);
    await rig.approvalService.resolve((await rig.approvalService.listPending(thread.id))[0]!.id, "denied", "先别发");
    const accepted = await asking;
    if (accepted.kind !== "started") throw new Error("the turn did not start");
    const outcome = await accepted.outcome;

    expect(parked).toEqual([]);
    expect(outcome).toMatchObject({ status: "completed" });
    for (const count of ["toolErrors", "deferredToolCalls"]) expect(outcome, count).not.toHaveProperty(count);
    const ended = events.find((event) => event.type === "tool_end" && event.toolName === "browser_request_scope");
    expect(ended).toMatchObject({ type: "tool_end", ok: true, summary: "browser_request_scope 已完成" });
    expect(ended).not.toHaveProperty("held");
    // The person's word is passed on as theirs, with no held-back sentence before it.
    const told = toolResultTexts(rig.requests[2]!).at(-1)!;
    expect(told).not.toContain(NOT_DONE_LEAD);
    expect(told).toContain("用户的话：先别发");
  }, 30_000);

  it("is still answered for a package that names no call, as packages written before 2026-12-14 do", async () => {
    rig = await bootLiveHost();
    rig.approvalService.useRunSource(() => "rhythm");
    const parked: ApprovalParkedEvent[] = [];
    rig.approvalService.onApprovalDeferred((step) => parked.push(step));
    // Two arguments, with no call to remember the request against. The same answer; only the run's
    // count of waiting steps cannot include it, and the tool's own report says the request was handed back.
    const decision = await rig.bridge.browser.requestScope("sess-old-package", { sites: ["notion.so"], categories: ["send"], reason: "你说这个站点交给你" });
    expect(decision).toMatchObject({ granted: [], parked: true });
    expect(parked).toHaveLength(1);
  }, 30_000);
});

/** Waits until `condition` holds; the card is written some moments after the model asks for it. */
async function until(condition: () => Promise<boolean>, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for the condition to become true.");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
