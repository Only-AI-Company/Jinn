import { describe, expect, it } from "vitest";
import type { GoalRecord, ThreadRecord } from "../../src/shared/domain";
import { groupChannelThreads, groupDailyThreads, groupSidebarThreads, sortThreadsForDisplay } from "../../src/renderer/src/lib/threadGrouping";

function makeThread(overrides: Partial<ThreadRecord> & Pick<ThreadRecord, "id" | "title">): ThreadRecord {
  return {
    id: overrides.id,
    title: overrides.title,
    partnerId: overrides.partnerId ?? "boss",
    goalId: overrides.goalId ?? null,
    rhythmId: overrides.rhythmId ?? null,
    workspacePath: overrides.workspacePath ?? null,
    workspacePaths: overrides.workspacePaths ?? [],
    piSessionPath: overrides.piSessionPath ?? `/tmp/${overrides.id}.jsonl`,
    state: overrides.state ?? "idle",
    pinned: overrides.pinned ?? false,
    updatedAt: overrides.updatedAt ?? "2026-12-11T08:00:00.000Z",
    ...(overrides.channelBinding ? { channelBinding: overrides.channelBinding } : {}),
  };
}


function base(id: string): ThreadRecord {
  return {
    id,
    title: id,
    partnerId: "boss",
    goalId: null,
    workspacePath: null,
    workspacePaths: [],
    piSessionPath: `/tmp/${id}.jsonl`,
    state: "idle",
    pinned: false,
    updatedAt: "2026-12-25T08:00:00.000Z",
  };
}

function makeGoal(id: string, title: string): GoalRecord {
  return {
    id,
    title,
    objective: "推进目标",
    successCriteria: "达成结果",
    boundaries: "",
    stage: "执行",
    status: "active",
    workspacePath: "/ws/biz",
    threadId: `thr-${id}`,
    assets: [],
    updatedAt: "2026-12-11T08:00:00.000Z",
  };
}

describe("Sidebar thread grouping & ordering (daily / goal-aggregated / rhythm-folded)", () => {
  it("sorts active threads with pinned first and updatedAt descending", () => {
    const sorted = sortThreadsForDisplay([
      makeThread({ id: "t-old", title: "旧对话", updatedAt: "2026-12-11T01:00:00.000Z" }),
      makeThread({ id: "t-new", title: "新对话", updatedAt: "2026-12-11T09:00:00.000Z" }),
      makeThread({ id: "t-pin", title: "置顶对话", pinned: true, updatedAt: "2026-12-11T02:00:00.000Z" }),
    ]);
    expect(sorted.map((t) => t.id)).toEqual(["t-pin", "t-new", "t-old"]);
  });

  it("separates daily chats, aggregates goal threads, and folds repeated rhythm runs without losing sessions", () => {
    const goals: readonly GoalRecord[] = [
      makeGoal("goal-biz", "[商业] 营收与现金流闭环"),
      makeGoal("goal-ops", "[运营] 内容增长"),
    ];
    const threads: readonly ThreadRecord[] = [
      makeThread({ id: "thr-daily-1", title: "随便聊聊", updatedAt: "2026-12-11T10:00:00.000Z" }),
      makeThread({ id: "thr-goal-biz-1", title: "商业主线", goalId: "goal-biz", updatedAt: "2026-12-11T07:00:00.000Z" }),
      makeThread({ id: "thr-goal-biz-2", title: "商业报价拆解", goalId: "goal-biz", updatedAt: "2026-12-11T09:30:00.000Z" }),
      makeThread({ id: "thr-goal-ops-1", title: "内容排期", goalId: "goal-ops", updatedAt: "2026-12-11T06:00:00.000Z" }),
      // Simulate 3 sessions of the same rhythm lane over multiple days — grouped by the foreign
      // key `rhythm_id`, ids being plain generated ones; all sessions kept, latest shown + 2 folded in `earlier`
      makeThread({ id: "thr-a1b2c3", title: "定时任务：每日商业推进", rhythmId: "rhy-daily", updatedAt: "2026-12-09T00:30:00.000Z" }),
      makeThread({ id: "thr-a1b2c4", title: "定时任务：每日商业推进", rhythmId: "rhy-daily", updatedAt: "2026-12-10T00:30:00.000Z" }),
      makeThread({ id: "thr-a1b2c5", title: "定时任务：每日商业推进", rhythmId: "rhy-daily", state: "waiting", updatedAt: "2026-12-11T00:30:00.000Z" }),
      makeThread({ id: "thr-arch-1", title: "历史已归档", state: "archived", updatedAt: "2026-12-01T00:00:00.000Z" }),
    ];

    const grouped = groupSidebarThreads(threads, goals);

    expect(grouped.daily.map((t) => t.id)).toEqual(["thr-daily-1"]);
    expect(grouped.attention.map((t) => t.id)).toEqual(["thr-a1b2c5"]);

    // Goal groups ordered by latest activity (goal-biz at 09:30 ahead of goal-ops at 06:00)
    expect(grouped.goals.map((g) => g.goalId)).toEqual(["goal-biz", "goal-ops"]);
    expect(grouped.goals[0]?.goalTitle).toBe("[商业] 营收与现金流闭环");
    expect(grouped.goals[0]?.threads.map((t) => t.id)).toEqual(["thr-goal-biz-2", "thr-goal-biz-1"]);

    // Rhythm sessions preserve all 3 sessions while surfacing latest and folding earlier 2
    expect(grouped.totalRhythmSessions).toBe(3);
    expect(grouped.rhythmHasAttention).toBe(true);
    expect(grouped.rhythms).toHaveLength(1);
    expect(grouped.rhythms[0]?.latest.id).toBe("thr-a1b2c5");
    expect(grouped.rhythms[0]?.earlier.map((t) => t.id)).toEqual(["thr-a1b2c4", "thr-a1b2c3"]);
    expect(grouped.rhythms[0]?.label).toBe("每日商业推进");

    expect(grouped.archived.map((t) => t.id)).toEqual(["thr-arch-1"]);
  });

  it("falls back cleanly when goal title is missing or when 100 rhythm runs accumulate", () => {
    const manyRhythmRuns: ThreadRecord[] = Array.from({ length: 100 }, (_, i) =>
      makeThread({
        id: `thr-run-${i}`,
        title: "定时任务：高频巡检",
        rhythmId: "rhy-cron-99",
        updatedAt: new Date(Date.UTC(2026, 11, 11, 0, i, 0)).toISOString(),
      }),
    );
    const orphanGoalThread = makeThread({
      id: "thr-orphan-1",
      title: "孤儿目标线程",
      goalId: "goal-missing",
      updatedAt: "2026-12-11T11:00:00.000Z",
    });

    const grouped = groupSidebarThreads([...manyRhythmRuns, orphanGoalThread], []);
    expect(grouped.goals[0]?.goalTitle).toBe("目标 · goal-missing");
    expect(grouped.totalRhythmSessions).toBe(100);
    expect(grouped.rhythms[0]?.earlier).toHaveLength(99);
  });

  it("a goal group holds its own conversation first, then its rhythm lanes", () => {
    const threads: readonly ThreadRecord[] = [
      makeThread({ id: "thr-lane-b", title: "定时任务：每日推进", goalId: "goal-x", rhythmId: "rhy-x", updatedAt: "2026-12-25T18:00:00.000Z" }),
      makeThread({ id: "thr-goal-x", title: "赚 1 美元", goalId: "goal-x", updatedAt: "2026-12-25T10:00:00.000Z" }),
      makeThread({ id: "thr-lane-a", title: "定时任务：巡检", goalId: "goal-x", rhythmId: "rhy-y", updatedAt: "2026-12-25T20:00:00.000Z" }),
      // A lane without a goal stays out of goal groups entirely.
      makeThread({ id: "thr-lane-free", title: "定时任务：自由巡检", rhythmId: "rhy-free", updatedAt: "2026-12-25T21:00:00.000Z" }),
    ];
    const grouped = groupSidebarThreads(threads, [makeGoal("goal-x", "赚 1 美元")]);
    expect(grouped.goals).toHaveLength(1);
    expect(grouped.goals[0]?.threads.map((t) => t.id)).toEqual(["thr-goal-x", "thr-lane-a", "thr-lane-b"]);
    expect(grouped.totalRhythmSessions).toBe(3);
  });

  it("separates channel-bound threads via channelBinding metadata while keeping in-app partner chats in daily", () => {
    const threads: readonly ThreadRecord[] = [
      makeThread({ id: "thr-boss-1", title: "日常主对话", partnerId: "boss", updatedAt: "2026-12-11T10:00:00.000Z" }),
      makeThread({ id: "thr-partner-1", title: "Codex 直聊", partnerId: "partner-codex", updatedAt: "2026-12-11T10:05:00.000Z" }),
      makeThread({
        id: "thr-slack-1",
        title: "自定义重命名后的对话",
        state: "waiting",
        updatedAt: "2026-12-11T10:10:00.000Z",
        channelBinding: { channelName: "Slack", channelId: "slack", bindingKey: "slack:T1/D1" },
      }),
      makeThread({
        id: "thr-tg-1",
        title: "Telegram 远端",
        updatedAt: "2026-12-11T09:50:00.000Z",
        channelBinding: { channelName: "Telegram", channelId: "telegram", bindingKey: "tg:chat-99" },
      }),
    ];

    const grouped = groupSidebarThreads(threads, []);
    expect(grouped.daily.map((t) => t.id)).toEqual(["thr-partner-1", "thr-boss-1"]);
    expect(grouped.channels.map((t) => t.id)).toEqual(["thr-slack-1", "thr-tg-1"]);
    expect(grouped.channelHasAttention).toBe(true);
    expect(grouped.attention.map((t) => t.id)).toEqual(["thr-slack-1"]);
    const channelsByName = groupChannelThreads(grouped.channels);
    expect(channelsByName.map((channel) => channel.channelName)).toEqual(["Slack", "Telegram"]);
    expect(channelsByName[0]?.threads.map((thread) => thread.id)).toEqual(["thr-slack-1"]);
    expect(channelsByName[0]?.hasAttention).toBe(true);
  });
});

describe("对话 tab 的三个一级分组（置顶 / 最近 3 天 / 更早）", () => {
  const now = new Date(2026, 11, 25, 20, 0);
  const at = (day: number, h: number): string => new Date(2026, 11, day, h, 0).toISOString();

  it("pinned floats out first; the last three days stay open as one group; older folds away; empty groups never exist", () => {
    const groups = groupDailyThreads(
      [
        { ...base("t-recent-1"), updatedAt: at(25, 9) },
        { ...base("t-pin"), pinned: true, updatedAt: at(20, 9) },
        { ...base("t-recent-2"), updatedAt: at(23, 23) },
        { ...base("t-old"), updatedAt: at(1, 8) },
        { ...base("t-recent-3"), updatedAt: at(25, 12) },
      ],
      now,
    );
    expect(groups.map((g) => g.key)).toEqual(["pinned", "recent3", "older"]);
    expect(groups[0]?.threads.map((t) => t.id)).toEqual(["t-pin"]);
    // 最近 3 天 = 23/24/25 三天；组内保持传入的最近优先顺序
    expect(groups[1]?.threads.map((t) => t.id)).toEqual(["t-recent-1", "t-recent-2", "t-recent-3"]);
    expect(groups[2]?.threads.map((t) => t.id)).toEqual(["t-old"]);
  });

  it("keeps the incoming recency order inside each group and carries attention flags", () => {
    const groups = groupDailyThreads(
      [
        { ...base("b-late"), updatedAt: at(25, 18), state: "active" },
        { ...base("b-early"), updatedAt: at(25, 6) },
      ],
      now,
    );
    const recent = groups.find((g) => g.key === "recent3");
    expect(recent?.threads.map((t) => t.id)).toEqual(["b-late", "b-early"]);
    expect(recent?.hasAttention).toBe(true);
  });
});

describe("Live running threads in the sidebar (streaming without a persisted state bump)", () => {
  it("a streaming thread enters attention and leads it, ahead of a more recently touched idle thread", () => {
    const finished = makeThread({ id: "t-finished", title: "刚执行完", state: "idle", updatedAt: "2026-12-27T04:00:00.000Z" });
    const running = makeThread({ id: "t-running", title: "正在执行", state: "idle", updatedAt: "2026-12-27T02:41:00.000Z" });
    const grouped = groupSidebarThreads([finished, running], [], new Set(["t-running"]));
    expect(grouped.attention.map((t) => t.id)).toEqual(["t-running"]);
    // Not duplicated inside the date groups: the sidebar filters attention ids out of its groups
    // before rendering (the same filter the component applies), so a running thread shows once.
    const attentionIds = new Set(grouped.attention.map((t) => t.id));
    const recent = grouped.dailyDateGroups.find((g) => g.key === "recent3");
    expect(recent?.threads.filter((t) => !attentionIds.has(t.id)).map((t) => t.id)).toEqual(["t-finished"]);
  });

  it("orders attention by tier: running, then waiting, then the rest", () => {
    const running = makeThread({ id: "t-run", title: "跑", state: "idle", updatedAt: "2026-12-27T01:00:00.000Z" });
    const waiting = makeThread({ id: "t-wait", title: "等", state: "waiting", updatedAt: "2026-12-27T03:00:00.000Z" });
    const active = makeThread({ id: "t-act", title: "活跃", state: "active", updatedAt: "2026-12-27T02:00:00.000Z" });
    const grouped = groupSidebarThreads([waiting, active, running], [], new Set(["t-run"]));
    // Running leads; a thread waiting on the person outranks one merely active (amber is a to-do).
    expect(grouped.attention.map((t) => t.id)).toEqual(["t-run", "t-wait", "t-act"]);
  });

  it("without the streaming signal nothing changes: an idle thread stays out of attention", () => {
    const idle = makeThread({ id: "t-idle", title: "空闲", state: "idle", updatedAt: "2026-12-27T09:00:00.000Z" });
    const grouped = groupSidebarThreads([idle], []);
    expect(grouped.attention).toHaveLength(0);
  });
});
