import { describe, expect, it } from "vitest";
import type { GoalRecord, ThreadRecord } from "@shared/domain";
import { resolveGoalEntryThread } from "@/pages/goals/goalThread";

function thread(overrides: Partial<ThreadRecord> & Pick<ThreadRecord, "id" | "updatedAt">): ThreadRecord {
  return {
    title: overrides.id,
    partnerId: "boss",
    goalId: null,
    workspacePath: null,
    workspacePaths: [],
    piSessionPath: `/sessions/${overrides.id}.jsonl`,
    state: "idle",
    pinned: false,
    ...overrides,
  };
}

function goal(overrides: Partial<GoalRecord> & Pick<GoalRecord, "id">): GoalRecord {
  return {
    title: overrides.id,
    objective: "",
    successCriteria: "",
    boundaries: "",
    stage: "",
    status: "active",
    workspacePath: null,
    threadId: "",
    assets: [],
    updatedAt: "2026-12-25T07:13:43.344Z",
    ...overrides,
  };
}

describe("resolveGoalEntryThread — 「进入推进对话」 never lands in a hollow shell", () => {
  const goalId = "goal-1";

  it("prefers the goal-bound rhythm lane with real content over the hollow thread the pointer names", () => {
    // Reproduction of the reported bug: an earlier entry created `thr-shell` and re-pointed the
    // goal at it, while the rhythm lane keeps advancing the goal.
    const g = goal({ id: goalId, threadId: "thr-shell" });
    const threads = [
      thread({ id: "thr-shell", goalId, updatedAt: "2026-12-25T07:13:43.215Z", hasMessages: false }),
      thread({ id: "thr-rhy-rhy-1", goalId, updatedAt: "2026-12-25T07:13:10.359Z", hasMessages: true }),
    ];
    expect(resolveGoalEntryThread(g, threads)?.id).toBe("thr-rhy-rhy-1");
  });

  it("resolves the advancing lane when the goal has no pointer at all", () => {
    const g = goal({ id: goalId, threadId: "" });
    const threads = [
      thread({ id: "thr-rhy-rhy-1", goalId, updatedAt: "2026-12-25T07:13:10.359Z", hasMessages: true }),
      thread({ id: "thr-daily", updatedAt: "2026-12-25T09:00:00.000Z", hasMessages: true }),
    ];
    const picked = resolveGoalEntryThread(g, threads);
    expect(picked?.id).toBe("thr-rhy-rhy-1");
  });

  it("falls back to the pointed thread when it is the only candidate and has been used", () => {
    const g = goal({ id: goalId, threadId: "thr-own" });
    const threads = [
      thread({ id: "thr-own", goalId, updatedAt: "2026-12-24T10:00:00.000Z", hasMessages: true }),
      thread({ id: "thr-other-goal", updatedAt: "2026-12-25T10:00:00.000Z", hasMessages: true }),
    ];
    expect(resolveGoalEntryThread(g, threads)?.id).toBe("thr-own");
  });

  it("picks the most recently active used candidate among several lanes", () => {
    const g = goal({ id: goalId, threadId: "thr-own" });
    const threads = [
      thread({ id: "thr-own", goalId, updatedAt: "2026-12-24T10:00:00.000Z", hasMessages: true }),
      thread({ id: "thr-rhy-a", goalId, updatedAt: "2026-12-25T00:30:00.000Z", hasMessages: true }),
      thread({ id: "thr-rhy-b", goalId, updatedAt: "2026-12-25T07:13:10.359Z", hasMessages: true }),
    ];
    expect(resolveGoalEntryThread(g, threads)?.id).toBe("thr-rhy-b");
  });

  it("keeps a dangling pointer self-healing: bound lanes win, and the create path is only advised when nothing is bound", () => {
    const g = goal({ id: goalId, threadId: "thr-deleted" });
    const threads = [thread({ id: "thr-rhy-rhy-1", goalId, updatedAt: "2026-12-25T07:13:10.359Z", hasMessages: true })];
    expect(resolveGoalEntryThread(g, threads)?.id).toBe("thr-rhy-rhy-1");
    // Nothing bound anywhere and no live pointer: caller may create the first conversation.
    expect(
      resolveGoalEntryThread(goal({ id: goalId, threadId: "" }), [
        thread({ id: "thr-daily", updatedAt: "2026-12-25T09:00:00.000Z", hasMessages: true }),
      ]),
    ).toBeNull();
  });

  it("still opens the goal's own conversation when every candidate is hollow, and skips archived ones", () => {
    const g = goal({ id: goalId, threadId: "thr-shell-old" });
    const threads = [
      thread({ id: "thr-shell-old", goalId, updatedAt: "2026-12-24T08:00:00.000Z", hasMessages: false }),
      thread({ id: "thr-archived-lane", goalId, state: "archived", updatedAt: "2026-12-25T12:00:00.000Z", hasMessages: true }),
    ];
    expect(resolveGoalEntryThread(g, threads)?.id).toBe("thr-shell-old");
  });
});
