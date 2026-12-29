import { describe, expect, it } from "vitest";
import type { ChatToolStep } from "@shared/chatStream";
import { stepOutcome } from "@/components/domains/stepLabels";

const step = (status: ChatToolStep["status"]): ChatToolStep => ({
  id: `s-${status}-${Math.random()}`,
  toolName: "bash",
  status,
  summary: "",
});

describe("step outcome summary", () => {
  it("reports one failure among successes without collapsing the run into a failure", () => {
    const steps = [...Array.from({ length: 13 }, () => step("done")), step("error")];
    expect(stepOutcome(steps)).toEqual({
      done: 13,
      failed: 1,
      interrupted: 0,
      held: 0,
      parked: 0,
      running: 0,
      total: 14,
    });
  });

  it("keeps a step the host held back apart from failures, and says how many of them wait for the person", () => {
    const parked: ChatToolStep = { ...step("held"), held: "parked" };
    expect(stepOutcome([step("done"), step("held"), parked])).toEqual({
      done: 1,
      failed: 0,
      interrupted: 0,
      held: 2,
      parked: 1,
      running: 0,
      total: 3,
    });
  });

  it("keeps interrupted steps apart from failures", () => {
    const outcome = stepOutcome([step("done"), step("done"), step("interrupted")]);
    expect(outcome.done).toBe(2);
    expect(outcome.interrupted).toBe(1);
    expect(outcome.failed).toBe(0);
  });

  it("counts running steps without treating them as done or failed", () => {
    expect(stepOutcome([step("done"), step("running")])).toMatchObject({ done: 1, running: 1, failed: 0 });
  });

  it("handles an empty run", () => {
    expect(stepOutcome([])).toMatchObject({ total: 0, done: 0, failed: 0, interrupted: 0, running: 0 });
  });
});
