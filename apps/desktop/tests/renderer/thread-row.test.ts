import { describe, expect, it } from "vitest";
import type { ThreadRecord } from "@shared/domain";
import { formatRelativeMoment } from "@/lib/datetime";
import { threadRowMeta, threadRowTitle } from "@/lib/threadRow";

function makeThread(overrides: Partial<ThreadRecord> & Pick<ThreadRecord, "id" | "title" | "updatedAt">): ThreadRecord {
  return {
    partnerId: "boss",
    goalId: null,
    workspacePath: null,
    workspacePaths: [],
    piSessionPath: `/tmp/${overrides.id}.jsonl`,
    state: "idle",
    pinned: false,
    ...overrides,
  };
}

const now = new Date(2026, 11, 25, 19, 30); // local time, so the relative labels are TZ-stable
const iso = (d: Date): string => d.toISOString();

describe("session row, line 1: the conversation's own name", () => {
  it("strips the scheduling stamp off rhythm lanes — 「定时任务：」 is what it is, not its name", () => {
    expect(threadRowTitle("定时任务：定期巡检：Jinn 自我进化")).toBe("定期巡检：Jinn 自我进化");
    expect(threadRowTitle("定时任务:赚 1 美元·每日推进")).toBe("赚 1 美元·每日推进");
    expect(threadRowTitle("定时任务：  $1 ")).toBe("$1");
  });

  it("keeps every other title as it is, and never empties out", () => {
    expect(threadRowTitle("[商业 · G-COM-01] 营收与现金流推进")).toBe("[商业 · G-COM-01] 营收与现金流推进");
    expect(threadRowTitle("定时任务：")).toBe("定时任务：");
  });
});

describe("session row, line 2: the relation and the moment, at a glance", () => {
  it("a rhythm lane says 定时, a goal conversation says 目标, a channel names its channel", () => {
    const lane = makeThread({ id: "thr-a1", title: "x", updatedAt: iso(now), rhythmId: "rhy-1" });
    const goalThread = makeThread({ id: "thr-a2", title: "x", updatedAt: iso(now), goalId: "goal-1" });
    const channel = makeThread({
      id: "thr-a3", title: "x", updatedAt: iso(now),
      channelBinding: { channelName: "Slack", channelId: "slack", bindingKey: "slack:T1" },
    });
    expect(threadRowMeta(lane, now)).toBe("定时 · 今天 19:30");
    expect(threadRowMeta(goalThread, now)).toBe("目标 · 今天 19:30");
    expect(threadRowMeta(channel, now)).toBe("Slack · 今天 19:30");
  });

  it("a lane in service of a goal is 定时 first — the stronger relation decides", () => {
    const lane = makeThread({ id: "thr-a4", title: "x", updatedAt: iso(now), goalId: "goal-1", rhythmId: "rhy-1" });
    expect(threadRowMeta(lane, now).startsWith("定时")).toBe(true);
  });

  it("a daily conversation shows just the moment", () => {
    const daily = makeThread({ id: "thr-a5", title: "x", updatedAt: iso(new Date(2026, 11, 24, 9, 5)) });
    expect(threadRowMeta(daily, now)).toBe("昨天 09:05");
  });

  it("a daily row names its counterpart, then what it was last about, then when", () => {
    const codex = makeThread({ id: "thr-a8", title: "x", updatedAt: iso(now) });
    expect(
      threadRowMeta(codex, now, { partnerName: "Codex", preview: "帮我分析一下最新的异常对话" }),
    ).toBe("Codex · 帮我分析一下最新的异常对话 · 今天 19:30");
  });

  it("a running row drops the state word — the breathing light says it; waiting keeps 「等你处理」", () => {
    const running = makeThread({ id: "thr-a9", title: "x", state: "active", updatedAt: iso(now) });
    const waiting = makeThread({ id: "thr-a10", title: "x", state: "waiting", updatedAt: iso(now) });
    expect(threadRowMeta(running, now, { preview: "旧的最后一句话" })).toBe("今天 19:30");
    expect(threadRowMeta(waiting, now, { preview: "旧的最后一句话" })).toBe("等你处理 · 今天 19:30");
    // the live streaming signal counts as running even before the record flips
    expect(threadRowMeta(makeThread({ id: "thr-a11", title: "x", updatedAt: iso(now) }), now, { running: true, preview: "p" })).toBe(
      "今天 19:30",
    );
  });

  it("a rhythm lane names the goal it serves wherever the rhythm is already the context", () => {
    const lane = makeThread({ id: "thr-a12", title: "x", goalId: "goal-9", rhythmId: "rhy-9", updatedAt: iso(now) });
    // 定时栏：组头已说节奏，行上说的是它服务的目标
    expect(threadRowMeta(lane, now, { inRhythmBucket: true, goalTitle: "赚 1 美元" })).toBe("赚 1 美元 · 今天 19:30");
    // 无上下文（待处理/搜索）：关系链全展示
    expect(threadRowMeta(lane, now, { goalTitle: "赚 1 美元" })).toBe("定时 · 赚 1 美元 · 今天 19:30");
    // 目标栏：组头已说目标，行上说的是触发方式
    expect(threadRowMeta(lane, now, { inGoalGroup: true, goalTitle: "赚 1 美元" })).toBe("定时 · 今天 19:30");
  });

  it("inside a goal group the 「目标」 word is dropped — the header already says it; lanes keep 定时", () => {
    const goalThread = makeThread({ id: "thr-a6", title: "x", goalId: "goal-1", updatedAt: iso(now) });
    const lane = makeThread({ id: "thr-a7", title: "x", goalId: "goal-1", rhythmId: "rhy-1", updatedAt: iso(now) });
    expect(threadRowMeta(goalThread, now, { inGoalGroup: true })).toBe("今天 19:30");
    expect(threadRowMeta(lane, now, { inGoalGroup: true })).toBe("定时 · 今天 19:30");
    // Outside the goals tab the word stays.
    expect(threadRowMeta(goalThread, now)).toBe("目标 · 今天 19:30");
  });
});

describe("the moment, written the way the person reads it", () => {
  it("today and yesterday carry a clock, older days carry a date, other years carry the year", () => {
    expect(formatRelativeMoment(new Date(2026, 11, 25, 16, 3), now)).toBe("今天 16:03");
    expect(formatRelativeMoment(new Date(2026, 11, 24, 9, 0), now)).toBe("昨天 09:00");
    expect(formatRelativeMoment(new Date(2026, 11, 18, 22, 15), now)).toBe("12-18");
    expect(formatRelativeMoment(new Date(2025, 11, 18, 22, 15), now)).toBe("2025-12-18");
    expect(formatRelativeMoment("not-a-time", now)).toBe("时间未知");
  });
});
