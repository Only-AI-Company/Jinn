import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { INBOX_STALE_AFTER_MS, inboxSourceFreshness, type InboxSourceStatus } from "@jinn/host-sdk";
import { expectLog } from "./helpers/strictLogs";
import { STUCK_TASK_AFTER_MS, goalHandoffBlock, goalHandoffFor, goalHandoffLines } from "../src/main/scheduler/goalHandoff";
import { createRhythmDispatcher } from "../src/main/scheduler/rhythmDispatcher";
import { createRhythmWake, defaultGoalPrompt } from "../src/main/scheduler/rhythmWake";
import { openJinnDatabase } from "../src/main/storage/database";
import { resolveJinnPaths } from "../src/main/storage/paths";
import { JinnRepositories } from "../src/main/storage/repositories";
import { computeProposalInputDigest } from "../src/main/safety/redlines";
import type { ActionProposalRecord, RhythmRecord, TaskRecord } from "../src/shared/domain";
import type { InboxSourceFreshness } from "../src/shared/hostBridge";

/**
 * What a run that serves a goal is told before it starts: to move the goal rather than look it over,
 * and what the host holds that the run would otherwise not know — steps waiting for the person or
 * refused, tasks stuck for a day, inbox sources that stopped bringing items in.
 */

const NOW = new Date("2026-12-26T15:40:00.000Z");
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const iso = (msAgo: number): string => new Date(NOW.getTime() - msAgo).toISOString();

/**
 * A moment as the person's clock writes it. The block writes local time on purpose — a model has no
 * clock and the person reads their own — so a test must not assume a zone either.
 */
function clock(msAgo: number): string {
  const at = new Date(NOW.getTime() - msAgo);
  const sameDay = at.toDateString() === NOW.toDateString();
  return new Intl.DateTimeFormat(
    "zh-CN",
    sameDay ? { hour: "2-digit", minute: "2-digit" } : { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" },
  ).format(at);
}

/** How the handoff names a fixture's step; fixtures are numbered in the order they are made. */
const stepOf = (row: { readonly id: string }): string => `运行命令：git push origin main:step-${row.id.slice(4)}`;

let serial = 0;
function proposal(patch: Partial<ActionProposalRecord> = {}): ActionProposalRecord {
  serial += 1;
  const args = { command: `git push origin main:step-${serial}` };
  return {
    id: `prp-${serial}`,
    threadId: "thr-1",
    partnerId: "boss",
    goalId: "goal-1",
    rhythmId: null,
    toolName: "bash",
    actionSummary: `bash: ${JSON.stringify(args)}`,
    payloadJson: JSON.stringify({ ...args, actionKind: "send" }),
    inputDigest: computeProposalInputDigest("bash", args),
    rawInputJson: JSON.stringify(args),
    status: "pending",
    reviseRequested: false,
    note: null,
    approvalId: null,
    createdAt: iso(HOUR),
    decidedAt: null,
    executedAt: null,
    ...patch,
  };
}

function task(patch: Partial<TaskRecord> = {}): TaskRecord {
  serial += 1;
  return {
    id: `tsk-${serial}`,
    goalId: "goal-1",
    parentTaskId: null,
    stepId: null,
    flowVersion: 1,
    stages: null,
    inputRefs: null,
    title: `任务 ${serial}`,
    description: "",
    boundaries: "",
    acceptanceCriteria: "",
    progressSummary: "",
    status: "blocked",
    priority: 2,
    blockedReason: "等对方回邮件",
    nextAction: null,
    threadId: null,
    partnerJobId: null,
    dueAt: null,
    createdAt: iso(3 * DAY),
    updatedAt: iso(2 * DAY),
    completedAt: null,
    completedBy: null,
    ...patch,
  };
}

function source(syncedMsAgo: number | null = HOUR, patch: Partial<InboxSourceStatus> = {}): InboxSourceStatus {
  const syncedAt = syncedMsAgo === null ? null : iso(syncedMsAgo);
  return {
    id: "src-mail",
    name: "Gmail",
    description: "",
    extensionId: "@jinn/pi-ext-gmail",
    sourceExtensionId: "@jinn/pi-ext-gmail",
    connected: true,
    accountSummary: null,
    lastSyncAt: syncedAt,
    errorMessage: null,
    connectFields: [],
    available: true,
    syncStatus: {
      lastAttemptAt: iso(HOUR),
      lastSuccessAt: syncedAt,
      lastResult: "ok",
      ingested: 0,
      deduplicated: 0,
      error: null,
      consecutiveFailures: 0,
    },
    schedule: {
      rhythmId: "rhy-sync",
      intervalMinutes: 60,
      nextRunAt: iso(-HOUR),
      enabled: true,
      lastStatus: "completed",
      lastError: null,
      consecutiveFailures: 0,
    },
    ...patch,
  };
}

describe("a schedule that serves a goal", () => {
  it("asks to move the goal one real step when the person wrote nothing — not to look it over and report", () => {
    const ask = defaultGoalPrompt({ title: "第四季增长" });
    expect(ask).toContain("请推进目标「第四季增长」");
    expect(ask).toContain("不要只做核对和汇报");
    expect(ask).toContain("jinn-goal-execution");
    // Until 2026-12-26 the default asked for a "routine progress check", and runs came back as summaries.
    expect(ask).not.toContain("例行进度核对");
    // It knows what becomes of a step that needs the person, and does not only describe it.
    expect(ask).toContain("作为提案交给本人");
    expect(ask).toContain("卡在哪");
  });

});

describe("how an inbox source's data stands", () => {
  const now = NOW.getTime();

  it("a plan that is on and synced within the day stands well", () => {
    const standing = inboxSourceFreshness(source(), now);
    expect(standing).toMatchObject({ standing: "ok", stalled: false, lastSyncedAt: iso(HOUR) });
    expect(standing.note).toBeUndefined();
  });

  it("a day or more without a sync that succeeded is stale, and says how long", () => {
    expect(inboxSourceFreshness(source(2 * DAY + HOUR), now)).toMatchObject({ standing: "stale", stalled: true, note: "已经 2 天没有同步成功。" });
    expect(inboxSourceFreshness(source(DAY + 1), now).note).toBe("已经一天没有同步成功。");
    expect(inboxSourceFreshness(source(INBOX_STALE_AFTER_MS - 1), now).standing).toBe("ok");
  });

  it("a plan that is on and never succeeded, or whose recent runs failed, is stalled", () => {
    const never = source(null);
    expect(inboxSourceFreshness(never, now)).toMatchObject({ standing: "never", stalled: true, lastSyncedAt: null });
    const failing = source(HOUR, {
      schedule: { rhythmId: "rhy-sync", intervalMinutes: 60, nextRunAt: null, enabled: true, lastStatus: "failed", lastError: "401: 令牌过期", consecutiveFailures: 2 },
    });
    expect(inboxSourceFreshness(failing, now)).toMatchObject({ standing: "failing", stalled: true, note: "401: 令牌过期" });
  });

  it("no plan at all, or one switched off by hand, is the person's own doing and is not a stall", () => {
    expect(inboxSourceFreshness(source(HOUR, { schedule: undefined }), now)).toMatchObject({ standing: "off", stalled: false });
    const pausedByHand = source(HOUR, { schedule: { rhythmId: "rhy-sync", intervalMinutes: 60, nextRunAt: null, enabled: false, lastStatus: "completed", lastError: null, consecutiveFailures: 0 } });
    expect(inboxSourceFreshness(pausedByHand, now)).toMatchObject({ standing: "off", stalled: false });
  });

  it("a plan that went off after failures is a stall, and so is a source that used to work and is now signed out or unloaded", () => {
    const pausedAfterFailures = source(HOUR, { schedule: { rhythmId: "rhy-sync", intervalMinutes: 60, nextRunAt: null, enabled: false, lastStatus: "failed", lastError: "连续失败，已暂停", consecutiveFailures: 3 } });
    expect(inboxSourceFreshness(pausedAfterFailures, now)).toMatchObject({ standing: "off", stalled: true, note: "自动同步已暂停：连续失败，已暂停" });
    expect(inboxSourceFreshness(source(HOUR, { connected: false }), now)).toMatchObject({ standing: "disconnected", stalled: true });
    expect(inboxSourceFreshness(source(null, { connected: false }), now)).toMatchObject({ standing: "disconnected", stalled: false });
    expect(inboxSourceFreshness(source(HOUR, { available: false }), now)).toMatchObject({ standing: "unavailable", stalled: true });
    expect(inboxSourceFreshness(source(null, { available: false }), now)).toMatchObject({ standing: "unavailable", stalled: false });
  });
});

describe("the handoff a goal's run starts with", () => {
  it("says nothing when there is nothing the run should know", () => {
    expect(goalHandoffLines({ proposals: [], blockedTasks: [], now: NOW })).toEqual([]);
    expect(goalHandoffBlock({ proposals: [], blockedTasks: [], now: NOW })).toBe("");
  });

  it("names the steps that wait for the person and the ones refused, with their address, in words the model will not take as its own", () => {
    const waiting = proposal();
    const refused = proposal({ status: "denied", note: "先别推，等老板看过", decidedAt: iso(HOUR / 2) });
    const lines = goalHandoffLines({ proposals: [waiting, refused], blockedTasks: [], now: NOW });
    expect(lines).toEqual([
      `- 等本人决定，不要再发起同样的调用：${stepOf(waiting)}（${clock(HOUR)} 交出，{{proposal:${waiting.id}}}）`,
      `- 被本人拒绝，要再做就先改：${stepOf(refused)}（本人的话：「先别推，等老板看过」，{{proposal:${refused.id}}}）`,
    ]);
    expect(lines.join("\n")).not.toContain("等你");
  });

  it("says what the person already let through, and leaves out what is older than a week", () => {
    const sent = proposal({ status: "executed", executedAt: iso(DAY), decidedAt: iso(DAY) });
    const old = proposal({ createdAt: iso(8 * DAY) });
    expect(goalHandoffLines({ proposals: [sent, old], blockedTasks: [], now: NOW })).toEqual([
      `- 本人已批准并执行，不必再做：${stepOf(sent)}（${clock(DAY)}）`,
    ]);
  });

  it("keeps to three lines of a kind and counts the rest", () => {
    const waiting = Array.from({ length: 5 }, () => proposal());
    const lines = goalHandoffLines({ proposals: waiting, blockedTasks: [], now: NOW });
    expect(lines).toHaveLength(4);
    expect(lines[3]).toBe("- 另有 2 步同类的事，没有一一列出");
  });

  it("names only the tasks blocked for a day or more, with why and since when", () => {
    const stuck = task();
    const lately = task({ updatedAt: iso(STUCK_TASK_AFTER_MS - 1) });
    const open = task({ status: "pending", blockedReason: null });
    const lines = goalHandoffLines({ proposals: [], blockedTasks: [stuck, lately, open], now: NOW });
    expect(lines).toEqual([`- 卡住超过一天的任务：「${stuck.title}」（{{task:${stuck.id}}}，原因：等对方回邮件；自 ${clock(2 * DAY)} 没有变化）`]);
  });

  it("names the inbox sources that stopped bringing items in, and only those", () => {
    const fine: InboxSourceFreshness = { sourceId: "a", sourceExtensionId: "a", name: "日历", standing: "ok", lastSyncedAt: iso(HOUR), stalled: false };
    const stale: InboxSourceFreshness = { sourceId: "b", sourceExtensionId: "b", name: "Gmail", standing: "stale", lastSyncedAt: iso(3 * DAY), stalled: true, note: "已经 3 天没有同步成功。" };
    const never: InboxSourceFreshness = { sourceId: "c", sourceExtensionId: "c", name: "旧邮箱", standing: "never", lastSyncedAt: null, stalled: true, note: "还没有同步成功过。" };
    expect(goalHandoffLines({ proposals: [], blockedTasks: [], sources: [fine, stale, never], now: NOW })).toEqual([
      `- 收件箱来源「Gmail」的数据不是最新的：已经 3 天没有同步成功；最后一次同步成功是 ${clock(3 * DAY)}`,
      "- 收件箱来源「旧邮箱」的数据不是最新的：还没有同步成功过",
    ]);
  });

  it("is one block under one heading, with the moment it was read", () => {
    const block = goalHandoffBlock({ proposals: [proposal()], blockedTasks: [], now: NOW });
    const stamp = new Intl.DateTimeFormat("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }).format(NOW);
    expect(block.startsWith(`这个目标里等本人的事、卡住的任务、不再更新的数据（宿主的记录，截至 ${stamp}；只是线索，以现在读到的为准）：\n`)).toBe(true);
    expect(block).toContain("{{proposal:prp-");
  });
});

describe("reading the handoff", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  async function rig() {
    const dir = mkdtempSync(join(tmpdir(), "jinn-handoff-"));
    dirs.push(dir);
    const paths = resolveJinnPaths({ homeDir: dir, userDataDir: join(dir, "data") });
    const db = await openJinnDatabase(":memory:");
    const repos = new JinnRepositories(db.client);
    return { paths, repos, close: () => db.close() };
  }

  it("reads a goal's own steps, and only those from the last week", async () => {
    const { repos, close } = await rig();
    try {
      const put = (goalId: string, branch: string): Promise<ActionProposalRecord> => {
        const args = { command: `git push origin main:${branch}` };
        return repos.proposals.insert({
          threadId: `thr-${branch}`, partnerId: "boss", goalId, rhythmId: null, toolName: "bash", actionSummary: `bash: ${branch}`,
          payloadJson: JSON.stringify({ ...args, actionKind: "send" }), inputDigest: computeProposalInputDigest("bash", args), rawInputJson: JSON.stringify(args),
        });
      };
      await put("goal-1", "one");
      await put("goal-2", "two");
      const block = await goalHandoffFor(repos, "goal-1", NOW);
      expect(block).toContain("git push origin main:one");
      expect(block).not.toContain("git push origin main:two");
    } finally {
      close();
    }
  });

  it("a handoff that cannot be read is logged and the run is not kept from starting", async () => {
    expectLog("could not read what waits for the person on goal goal-x");
    const broken = {
      proposals: {
        listByGoalSince: () => Promise.reject(new Error("database is locked")),
      },
      listContextTasks: async () => [],
    } as unknown as JinnRepositories;
    await expect(goalHandoffFor(broken, "goal-x", NOW)).resolves.toBe("");
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  it("goes into the message the run starts from, after the goal and what was asked", async () => {
    const { paths, repos, close } = await rig();
    try {
      await repos.upsertThread({
        id: "thr-goal", title: "目标对话", partnerId: "boss", goalId: "goal-1", workspacePath: null, workspacePaths: [],
        piSessionPath: join(paths.sessionsDir, "thr-goal.jsonl"), state: "idle", pinned: false, updatedAt: iso(0),
      });
      await repos.upsertGoal({ id: "goal-1", title: "第四季增长", objective: "", successCriteria: "", boundaries: "", stage: "进行中", status: "active", workspacePath: null, threadId: "thr-goal", assets: [] });
      const texts: string[] = [];
      const wake = createRhythmWake({
        paths,
        repos,
        sessionHost: { isTurnRunning: () => false, sendMessage: async (input) => { texts.push(input.text); } },
        inbox: {
          freshness: async () => ({ sources: [{ sourceId: "s", sourceExtensionId: "s", name: "Gmail", standing: "stale", lastSyncedAt: iso(3 * DAY), stalled: true, note: "已经 3 天没有同步成功。" }] }),
        },
      });
      const rhythm: RhythmRecord = {
        id: "rhy-1", goalId: "goal-1", partnerId: "boss", title: "推进", cronExpr: "0 9 * * *", prompt: defaultGoalPrompt({ title: "第四季增长" }),
        enabled: true, lastRunAt: null, nextRunAt: iso(-HOUR), consecutiveFailures: 0, lastError: null, dedupeKey: "rhy-1",
      };
      await wake(rhythm);
      expect(texts).toHaveLength(1);
      const [ask, handoff] = texts[0]!.split("\n\n这个目标里等本人的事");
      expect(ask).toContain("所属目标：第四季增长");
      expect(ask).toContain("请推进目标「第四季增长」");
      expect(`这个目标里等本人的事${handoff}`).toContain("收件箱来源「Gmail」的数据不是最新的");
    } finally {
      close();
    }
  });

  it("is asked for by the run itself when the schedule says nothing, whether it points at the goal or only names it", async () => {
    const { paths, repos, close } = await rig();
    try {
      await repos.upsertThread({
        id: "thr-goal", title: "目标对话", partnerId: "boss", goalId: "goal-1", workspacePath: null, workspacePaths: [],
        piSessionPath: join(paths.sessionsDir, "thr-goal.jsonl"), state: "idle", pinned: false, updatedAt: iso(0),
      });
      await repos.upsertGoal({ id: "goal-1", title: "第四季增长", objective: "", successCriteria: "", boundaries: "", stage: "进行中", status: "active", workspacePath: null, threadId: "thr-goal", assets: [] });
      const texts: string[] = [];
      const wakeDeps = {
        paths,
        repos,
        sessionHost: { isTurnRunning: () => false, sendMessage: async (input: { text: string }) => { texts.push(input.text); } },
      };
      const quiet: RhythmRecord = {
        id: "rhy-quiet", goalId: "goal-1", partnerId: "boss", title: "推进", cronExpr: "0 9 * * *", prompt: "", targetRef: null, sessionMode: "goal",
        enabled: true, lastRunAt: null, nextRunAt: iso(-HOUR), consecutiveFailures: 0, lastError: null, dedupeKey: "rhy-quiet",
      };
      // A schedule that only names the goal (the way the model's tool makes one) — until 2026-12-26 its
      // run was asked for a routine check of the goal and the inbox.
      await createRhythmWake(wakeDeps)(quiet);
      expect(texts[0]).toContain("请推进目标「第四季增长」");
      expect(texts[0]).not.toContain("巡检当前目标与收件箱进展");

      // One that points at the goal.
      const dispatch = createRhythmDispatcher({
        wake: wakeDeps,
        inbox: { syncSource: async () => ({ sourceId: "", ingestedCount: 0, deduplicatedCount: 0, summary: "" }), whenSyncSettled: async () => undefined },
      });
      await dispatch({ ...quiet, id: "rhy-pointed", targetRef: "goal:goal-1", dedupeKey: "rhy-pointed" });
      expect(texts[1]).toContain("请推进目标「第四季增长」");

      // What was written is asked as it was written.
      await createRhythmWake(wakeDeps)({ ...quiet, id: "rhy-written", prompt: "只整理本周进展。", dedupeKey: "rhy-written" });
      expect(texts[2]).toContain("只整理本周进展。");
      expect(texts[2]).not.toContain("请推进目标");
    } finally {
      close();
    }
  });
});
