import { describe, expect, it } from "vitest";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
  MAX_GOAL_PROGRESS_HISTORY,
  applyGoalProgressReading,
  evaluateGoalProgress,
  formatGoalProgressSummaryLine,
  formatGoalReadingDelta,
  parseGoalProgressRecord,
  setJinnHostBridge,
  validateGoalProgressRecord,
  type JinnHostBridge,
} from "@jinn/host-sdk";
import registerMemoryExtension from "../../../packages/pi-ext-memory/src/index";
import { DomainChanges } from "../src/main/domain/domainChanges";
import { GoalService } from "../src/main/domain/goalService";
import { openJinnDatabase } from "../src/main/storage/database";
import { JinnRepositories } from "../src/main/storage/repositories";

describe("Goal progress model (pure evaluation, pacing, validation & readings)", () => {
  it("evaluates number goals in both increase and decrease directions and preserves >100% readout with clamped bar", () => {
    const books = validateGoalProgressRecord(
      {
        spec: { kind: "number", current: 14, target: 24, unit: "本" },
        startDate: "2026-01-01",
        deadline: "2026-12-31",
      },
      "owner",
      new Date("2026-06-01T00:00:00Z"),
    );
    const midYear = evaluateGoalProgress(books, { now: new Date("2026-07-02T12:00:00Z") });
    expect(midYear.primaryText).toBe("14 / 24 本");
    expect(midYear.percent).toBe(58);
    expect(midYear.reached).toBe(false);
    expect(midYear.pacing?.status).toBe("ahead");
    expect(midYear.pacing?.label).toContain("领先节奏");

    const surpassed = applyGoalProgressReading(
      books,
      { mode: "set", amount: 26, note: "超额完成全年阅读" },
      "owner",
      new Date("2026-12-10T00:00:00Z"),
    );
    const doneEval = evaluateGoalProgress(surpassed, { now: new Date("2026-12-10T00:00:00Z") });
    expect(doneEval.reached).toBe(true);
    expect(doneEval.ratio).toBe(1);
    expect(doneEval.percent).toBe(108);
    expect(formatGoalProgressSummaryLine(surpassed)).toContain("已达标（待 Owner 确认结项）");

    // Decrease direction: weight 80kg -> 70kg, current 75kg = 50%
    const weight = validateGoalProgressRecord(
      { spec: { kind: "number", startValue: 80, current: 75, target: 70, unit: "kg", direction: "decrease" } },
      "owner",
    );
    const weightEval = evaluateGoalProgress(weight);
    expect(weightEval.percent).toBe(50);
    expect(weightEval.reached).toBe(false);
    expect(weightEval.secondaryText).toContain("80 kg → 目标 70 kg");
  });

  it("evaluates currency, duration (unit conversion), date span, and task-derived fallback", () => {
    const revenue = validateGoalProgressRecord(
      {
        spec: { kind: "currency", current: 18500, target: 30000, currency: "cny", period: "monthly" },
        startDate: "2026-12-01",
        deadline: "2026-12-31",
      },
      "owner",
    );
    const revEval = evaluateGoalProgress(revenue, { now: new Date("2026-12-25T12:00:00Z") });
    expect(revEval.primaryText).toBe("¥18,500 / ¥30,000");
    expect(revEval.secondaryText).toBe("月度");
    expect(revEval.pacing?.status).toBe("behind");

    const overdueEval = evaluateGoalProgress(revenue, { now: new Date("2027-01-03T12:00:00Z") });
    expect(overdueEval.pacing?.status).toBe("overdue");
    expect(overdueEval.pacing?.label).toBe("已超期 3 天");

    const study = validateGoalProgressRecord(
      { spec: { kind: "duration", currentMinutes: 90, targetMinutes: 600, displayUnit: "hours" } },
      "owner",
    );
    const added = applyGoalProgressReading(study, { mode: "delta", amount: 30, durationUnit: "minutes", note: "晨读" }, "owner");
    expect(added.spec.kind === "duration" ? added.spec.currentMinutes : -1).toBe(120);
    const studyEval = evaluateGoalProgress(added);
    expect(studyEval.primaryText).toBe("2 小时 / 10 小时");
    expect(studyEval.percent).toBe(20);
    expect(formatGoalReadingDelta(added.spec, 30)).toBe("+0.5 小时");

    const challenge = validateGoalProgressRecord(
      { spec: { kind: "date", startDate: "2026-12-01", targetDate: "2026-12-31" } },
      "owner",
    );
    const challengeEval = evaluateGoalProgress(challenge, { now: new Date("2026-12-16T12:00:00Z") });
    expect(challengeEval.percent).toBe(50);
    expect(challengeEval.daysRemaining).toBe(15);
    expect(challengeEval.canRecordReading).toBe(false);

    const tasksEval = evaluateGoalProgress(null, { taskCounts: { done: 3, total: 5 } });
    expect(tasksEval.kind).toBe("tasks");
    expect(tasksEval.primaryText).toBe("已完成 3 / 5 个任务");
    expect(tasksEval.percent).toBe(60);
  });

  it("fails closed on invalid specs/dates, lazy-fails malformed persisted JSON, and caps history at 20", () => {
    expect(() =>
      validateGoalProgressRecord({ spec: { kind: "date", startDate: "2026-02-30", targetDate: "2026-03-10" } }, "owner"),
    ).toThrow(/格式无效/);
    expect(() =>
      validateGoalProgressRecord({ spec: { kind: "number", current: 0, target: 0, unit: "本" } }, "owner"),
    ).toThrow(/必须大于起始值/);
    expect(parseGoalProgressRecord({ spec: { kind: "bogus" } })).toBeNull();
    expect(parseGoalProgressRecord("not-an-object")).toBeNull();

    let rec = validateGoalProgressRecord({ spec: { kind: "number", current: 0, target: 50, unit: "篇" } }, "owner");
    for (let i = 1; i <= 25; i += 1) {
      rec = applyGoalProgressReading(rec, { mode: "delta", amount: 1, note: `第 ${i} 篇` }, "agent");
    }
    expect(rec.history?.length).toBe(MAX_GOAL_PROGRESS_HISTORY);
    expect(rec.history?.at(-1)?.note).toBe("第 25 篇");

    const tasksRec = validateGoalProgressRecord({ spec: { kind: "tasks" } }, "owner");
    expect(() => applyGoalProgressReading(tasksRec, { mode: "delta", amount: 1 }, "agent")).toThrow(/关联任务/);
  });
});

describe("GoalService sovereignty, progress persistence (SQLite v23), and goal_manage tool", () => {
  it("persists progress_json, enforces Owner sovereignty, and allows Agent progress readings without closing the goal", async () => {
    const db = await openJinnDatabase(":memory:");
    try {
      const repos = new JinnRepositories(db.client);
      const changes = new DomainChanges();
      const service = new GoalService(repos, changes, () => new Date("2026-12-24T12:00:00.000Z"));

      const goal = await service.upsertGoal(
        {
          title: "2026 阅读计划",
          objective: "全年精读 24 本技术与商业书籍",
          boundaries: "只计完整读完并有笔记的书",
          progress: {
            spec: { kind: "number", current: 10, target: 24, unit: "本" },
            startDate: "2026-01-01",
            deadline: "2026-12-31",
          },
        },
        "owner",
      );
      expect(goal.definitionSources?.title).toBe("owner");
      expect(goal.definitionSources?.progress).toBe("owner");

      const reloaded = await service.getGoal(goal.id);
      expect(reloaded?.progress?.spec).toEqual({ kind: "number", current: 10, target: 24, unit: "本" });

      // Agent cannot close a Goal to achieved or archived.
      await expect(service.upsertGoal({ id: goal.id, status: "achieved" }, "agent")).rejects.toThrow(/Owner/);
      await expect(service.upsertGoal({ id: goal.id, status: "archived" }, "agent")).rejects.toThrow(/Owner/);

      // Agent cannot overwrite Owner-authored charter fields or progress target definition.
      await expect(service.upsertGoal({ id: goal.id, title: "被改写的标题" }, "agent")).rejects.toThrow(/Owner 亲自设定/);
      await expect(
        service.upsertGoal(
          { id: goal.id, progress: { spec: { kind: "number", current: 10, target: 5, unit: "本" } } },
          "agent",
        ),
      ).rejects.toThrow(/record_progress/);

      // Agent CAN record a progress reading even past target; status stays active and rhythms stay enabled.
      await repos.upsertRhythm({
        id: "rhy-books",
        goalId: goal.id,
        partnerId: "boss",
        title: "周度阅读复盘",
        cronExpr: "0 9 * * 0",
        prompt: "检查本周阅读进度",
        enabled: true,
        lastRunAt: null,
        nextRunAt: "2026-12-27T01:00:00.000Z",
        consecutiveFailures: 0,
        lastError: null,
        dedupeKey: "rhy-books",
      });
      const recorded = await service.recordGoalProgress(
        goal.id,
        { mode: "delta", amount: 14, note: "补录年底已读完书单", evidenceRef: "note:reading-2026" },
        "agent",
      );
      expect(recorded.status).toBe("active");
      expect(recorded.progress?.spec).toMatchObject({ kind: "number", current: 24, target: 24 });
      expect(recorded.progress?.history?.at(-1)).toMatchObject({
        value: 24,
        delta: 14,
        by: "agent",
        evidenceRef: "note:reading-2026",
      });
      expect((await repos.getRhythm("rhy-books"))?.enabled).toBe(true);

      // Owner adjusting target preserves existing reading history.
      const adjusted = await service.upsertGoal(
        {
          id: goal.id,
          progress: {
            spec: { kind: "number", current: 24, target: 30, unit: "本" },
            startDate: "2026-01-01",
            deadline: "2026-12-31",
          },
        },
        "owner",
      );
      expect(adjusted.progress?.history?.length).toBe(1);
      expect(adjusted.progress?.spec).toMatchObject({ target: 30 });

      // Owner CAN mark achieved (which pauses bound conversational rhythms).
      const achieved = await service.upsertGoal({ id: goal.id, status: "achieved" }, "owner");
      expect(achieved.status).toBe("achieved");
      expect((await repos.getRhythm("rhy-books"))?.enabled).toBe(false);
    } finally {
      db.close();
    }
  });

  it("goal_manage supports record_progress and rejects legacy stage field in upsert", async () => {
    const db = await openJinnDatabase(":memory:");
    try {
      const repos = new JinnRepositories(db.client);
      const changes = new DomainChanges();
      const service = new GoalService(repos, changes, () => new Date("2026-12-24T12:00:00.000Z"));
      const tools = new Map<string, ToolDefinition>();
      const fakePi = {
        registerTool(def: ToolDefinition) {
          tools.set(def.name, def);
        },
        on() {},
      } as unknown as ExtensionAPI;

      const bridge = {
        resolveThreadId: (s: string) => s,
        goals: {
          list: () => service.listGoals(),
          upsert: (patch: Parameters<GoalService["upsertGoal"]>[0]) => service.upsertGoal(patch, "agent"),
          recordProgress: (id: string, input: Parameters<GoalService["recordGoalProgress"]>[1]) =>
            service.recordGoalProgress(id, input, "agent"),
          remove: (id: string) => service.deleteGoal(id),
        },
      } as unknown as JinnHostBridge;
      setJinnHostBridge(bridge, () => ({ extensionId: "pi-ext-memory", facets: ["goals", "memory", "rhythms"] }));
      registerMemoryExtension(fakePi);

      const goalTool = tools.get("goal_manage")!;
      const ctx = { sessionManager: { getSessionId: () => "thr-1", getSessionFile: () => null } } as never;

      await expect(
        goalTool.execute("c1", { action: "upsert", title: "测试", stage: "旧字段" }, new AbortController().signal, undefined, ctx),
      ).rejects.toThrow(/不接受 stage/);

      const createdRes = await goalTool.execute(
        "c2",
        {
          action: "upsert",
          title: "月营收突破",
          progress: { kind: "currency", current: 5000, target: 30000, currency: "CNY", period: "monthly" },
        },
        new AbortController().signal,
        undefined,
        ctx,
      );
      expect(createdRes.details).toMatchObject({ ok: true });
      const [created] = await service.listGoals();
      expect(created?.progress?.spec).toMatchObject({ kind: "currency", current: 5000, target: 30000, currency: "CNY" });

      const updatedRes = await goalTool.execute(
        "c3",
        { action: "record_progress", id: created!.id, mode: "delta", amount: 3500, note: "新签约" },
        new AbortController().signal,
        undefined,
        ctx,
      );
      expect(updatedRes.details).toMatchObject({ ok: true });
      const after = await service.getGoal(created!.id);
      expect(after?.progress?.spec).toMatchObject({ current: 8500 });
    } finally {
      db.close();
    }
  });
});
