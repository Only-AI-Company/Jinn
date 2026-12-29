import { describe, expect, it } from "vitest";
import { notDoneReason, stopKindOf } from "../src/main/safety/notDone";

describe("What the model is told when an outward action was not approved", () => {
  const decision = (fields: { status: "approved" | "denied" | "expired" | "deferred"; note?: string | null; decidedByPerson?: boolean }) => ({
    approvalId: "ap-1",
    note: null,
    ...fields,
  });

  it("carries the person's note with the fact that nothing ran", () => {
    expect(notDoneReason(decision({ status: "denied", note: "先别推。", decidedByPerson: true }))).toBe(
      "这次操作没有执行：被打回了，修改意见是「先别推。」。没有任何外部改动。",
    );
  });

  it("says so plainly when the person simply did not approve", () => {
    expect(notDoneReason(decision({ status: "denied", decidedByPerson: true }))).toBe(
      "这次操作没有执行：没有得到批准。没有任何外部改动。",
    );
  });

  it("keeps the system's own account of a timeout or a lock, never dressed up as the person's words", () => {
    expect(notDoneReason(decision({ status: "denied", note: "幂等锁已阻止重复外发操作 (k)；该操作已于 t 执行成功。" }))).toBe(
      "幂等锁已阻止重复外发操作 (k)；该操作已于 t 执行成功。",
    );
    expect(notDoneReason(decision({ status: "expired" }))).toBe("这次操作没有执行：这个决定没有完成。没有任何外部改动。");
    // A card that timed out says so itself, and with the lead: until 2026-12-13 its note went out bare,
    // so the step showed as a call that failed.
    expect(notDoneReason(decision({ status: "expired", note: "审批已超时未确认，本次不可逆外发操作未执行。" }))).toBe(
      "这次操作没有执行：审批已超时未确认，本次不可逆外发操作未执行。",
    );
    expect(notDoneReason(decision({ status: "expired", note: "这一轮已经结束，它请求的权限已自动作废；未执行任何操作。" }))).toMatch(
      /^这次操作没有执行：这一轮已经结束/,
    );
  });

  it("hands a nobody-watching step back as not done, never as someone's refusal", () => {
    expect(notDoneReason(decision({ status: "deferred", note: "当前运行无人值守。" }))).toBe(
      "这次操作没有执行：当前运行无人值守。",
    );
    expect(notDoneReason(decision({ status: "deferred" }))).toMatch(/^这次操作没有执行：当前运行无人值守/);
  });
});

describe("How a turn counts a call that was not let through", () => {
  const decision = (fields: { status: "denied" | "expired" | "deferred" | "held"; decidedByPerson?: boolean }) => ({ approvalId: "ap-1", note: null, ...fields });

  it("a step parked for the person is neither a rule's block nor the person's refusal", () => {
    expect(stopKindOf(decision({ status: "deferred" }))).toBe("deferred");
    expect(stopKindOf(decision({ status: "held" }))).toBe("blocked");
  });

  it("counts as the person's refusal only what the person refused", () => {
    expect(stopKindOf(decision({ status: "denied", decidedByPerson: true }))).toBe("rejected");
    // Until 2026-12-13 a card nobody answered in time was counted as a refusal, and a rhythm's
    // record read "1 次未批准" for a run where nobody had said anything.
    expect(stopKindOf(decision({ status: "expired" }))).toBe("blocked");
    // A "no" that is not a person's — a lock's, a rule's — is the host's stop.
    expect(stopKindOf(decision({ status: "denied" }))).toBe("blocked");
  });
});
