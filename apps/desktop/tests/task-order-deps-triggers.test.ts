import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DomainChanges } from "../src/main/domain/domainChanges";
import { GoalService } from "../src/main/domain/goalService";
import { TaskService } from "../src/main/domain/taskService";
import { NotificationService } from "../src/main/notifications/notificationService";
import { createRhythmDispatcher } from "../src/main/scheduler/rhythmDispatcher";
import { RhythmScheduler } from "../src/main/scheduler/rhythmScheduler";
import { resolveOrCreateTaskThread } from "../src/main/scheduler/plainTaskDispatcher";
import { TaskTriggerDrain, executeTaskTickWake, startTaskImmediately } from "../src/main/scheduler/taskTriggerDrain";
import { openJinnDatabase, type JinnDatabase } from "../src/main/storage/database";
import { JinnRepositories } from "../src/main/storage/repositories";
import { TaskRepository } from "../src/main/storage/taskRepository";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), "jinn-v21-"));
  const db: JinnDatabase = await openJinnDatabase(join(dir, "jinn.sqlite"));
  const repo = new TaskRepository(db.client);
  const repos = new JinnRepositories(db.client);
  const changes = new DomainChanges();
  const notifications = new NotificationService(join(dir, "notifications.json"));
  const drainTriggered = vi.fn();
  const service = new TaskService(repo, changes, undefined, undefined, undefined, undefined, undefined, drainTriggered);
  const goalService = new GoalService(repos, changes, () => new Date("2026-12-23T08:00:00.000Z"));
  cleanups.push(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, db, repo, repos, changes, service, goalService, notifications, drainTriggered };
}

describe("v21 decoupled pure Task + pure Tick (Rhythm) architecture", () => {
  it("persists manual sort_order and moveTaskToTop across default/manual sort modes and keyset pagination", async () => {
    const { repo, service } = await setup();
    const t1 = await service.upsertTask({ title: "P1 任务甲", priority: 1 });
    const t2 = await service.upsertTask({ title: "P1 任务乙", priority: 1 });
    const t3 = await service.upsertTask({ title: "P1 任务丙", priority: 1 });

    await service.reorderTasks([t3.id, t1.id, t2.id]);
    const page1 = await repo.listPage({ sortBy: "default", limit: 2 });
    const page2 = await repo.listPage({ sortBy: "default", limit: 2, cursor: page1.nextCursor });
    expect([...page1.items, ...page2.items].map((t) => t.id)).toEqual([t3.id, t1.id, t2.id]);

    // Cross-priority manual drag: dragging a P2 task above P1 tasks sticks in default manual order!
    const p2 = await service.upsertTask({ title: "P2 临时插队", priority: 2 });
    await service.reorderTasks([p2.id, t3.id, t1.id, t2.id]);
    const crossPriority = await repo.listPage({ sortBy: "default", limit: 10 });
    expect(crossPriority.items.map((t) => t.id)).toEqual([p2.id, t3.id, t1.id, t2.id]);

    // Explicit `priority` sort still groups P1 before P2
    const byPriority = await repo.listPage({ sortBy: "priority", limit: 10 });
    expect(byPriority.items[byPriority.items.length - 1]?.id).toBe(p2.id);

    await service.moveTaskToTop(t2.id);
    const manual = await repo.listPage({ sortBy: "default", limit: 10 });
    expect(manual.items[0]?.id).toBe(t2.id);
  });

  it("enforces acyclic peer dependencies and cascades cleanup on delete", async () => {
    const { repo, service } = await setup();
    const a = await service.upsertTask({ title: "任务 A" });
    const b = await service.upsertTask({ title: "任务 B" });
    const c = await service.upsertTask({ title: "任务 C" });

    await expect(service.setTaskDependencies(a.id, [a.id])).rejects.toThrow("不能依赖自身");

    await service.setTaskDependencies(b.id, [a.id]);
    await service.setTaskDependencies(c.id, [b.id]);

    await expect(service.setTaskDependencies(a.id, [c.id])).rejects.toThrow("循环依赖");

    const map = await repo.listDependencySummaryMap([a.id, b.id, c.id]);
    expect(map.get(a.id)).toEqual({ blockedByTotal: 0, blockedByUnfinished: 0, blocksTotal: 1 });
    expect(map.get(b.id)).toEqual({ blockedByTotal: 1, blockedByUnfinished: 1, blocksTotal: 1 });
    expect(map.get(c.id)).toEqual({ blockedByTotal: 1, blockedByUnfinished: 1, blocksTotal: 0 });

    await service.removeTask(b.id, { confirmed: true });
    expect(await repo.listDependenciesOf(c.id)).toEqual([]);
    expect(await repo.listDependentsOf(a.id)).toEqual([]);
  });

  it("blocks immediate start while upstream is unfinished, never wakes on cancel, and auto-relays with upstream handoff when upstream finishes", async () => {
    const { dir, repo, service, notifications, drainTriggered } = await setup();
    const task1 = await service.upsertTask({
      title: "任务 1：抓取行业数据",
      progressSummary: "已完成原始 CSV 抓取",
    });
    const task2 = await service.upsertTask({
      title: "任务 2：基于数据生成报告",
      startMode: "on_dependencies",
      dependsOnTaskIds: [task1.id],
    });

    expect((await repo.get(task2.id))?.triggerState).toBe("waiting_deps");

    const acceptMessage = vi.fn(async () => ({
      kind: "started" as const,
      outcome: Promise.resolve({ status: "completed" as const }),
    }));
    const createThread = vi.fn(async (input: { readonly title?: string }) => ({
      id: "thr-relay-1",
      title: input.title ?? "任务对话",
      partnerId: "boss",
      goalId: null,
      workspacePath: dir,
      piSessionPath: "",
      status: "idle" as const,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }));

    const drainDeps = {
      tasks: repo,
      repos: {
        getGoal: async () => null,
        getThread: async (id: string) => (id === "thr-relay-1" ? { id } : null),
      } as never,
      notifications,
      sessionHost: { createThread, acceptMessage } as never,
      defaultWorkspacePath: dir,
    };

    await expect(startTaskImmediately(drainDeps, task2.id)).rejects.toThrow("前置任务尚未完成");

    // Cancelled upstream NEVER triggers downstream
    await service.upsertTask({ id: task1.id, status: "cancelled" });
    expect((await repo.get(task2.id))?.triggerState).toBe("waiting_deps");

    // Reopen & complete Task 1 -> promotes Task 2 to durable pending_wake (consumed by the locked 10s resident tick)
    await service.upsertTask({ id: task1.id, status: "pending" });
    await service.upsertTask({ id: task1.id, status: "done", completionNote: "已输出 data.csv 共 120 行" });
    expect((await repo.get(task2.id))?.triggerState).toBe("pending_wake");
    void drainTriggered;

    const drain = new TaskTriggerDrain(drainDeps);
    const report = await drain.drainNow(new Date("2026-12-23T12:00:00.000Z"));
    expect(report.woken).toBe(1);
    expect(acceptMessage).toHaveBeenCalledTimes(1);

    const callArg = (acceptMessage.mock.calls[0] as unknown as [{ untrustedBlocks: Array<{ content: string }> }])[0];
    expect(callArg.untrustedBlocks.some((b) => b.content.includes("已输出 data.csv 共 120 行"))).toBe(true);
    expect((await repo.get(task2.id))?.triggerState).toBe("triggered");

    // Second drain is idempotent (zero double wake)
    const report2 = await drain.drainNow(new Date("2026-12-23T12:01:00.000Z"));
    expect(report2.woken).toBe(0);
    expect(acceptMessage).toHaveBeenCalledTimes(1);
  });

  it("does not redirect a room task into the goal's different workspace", async () => {
    const { dir, repo } = await setup();
    const task = await repo.upsert({ title: "保留目录", threadId: "room", goalId: "goal" });
    const other = join(dir, "other");
    const createThread = vi.fn(async () => ({ id: "replacement" }));
    const deps = {
      defaultWorkspacePath: join(dir, "system"),
      repos: {
        getGoal: async () => ({ threadId: "goal-chat", workspacePath: other }),
        getThread: async (id: string) => ({ id, workspacePath: id === "room" ? dir : other }),
      } as never,
      sessionHost: { roomBlocked: (id: string) => id === "room", createThread } as never,
    };
    expect(await resolveOrCreateTaskThread(deps, task)).toBe("replacement");
    expect(createThread).toHaveBeenCalledWith(expect.objectContaining({ workspacePath: dir }));
    expect(await resolveOrCreateTaskThread(deps, { ...task, threadId: null, executionCwd: dir })).toBe("replacement");
    expect(await resolveOrCreateTaskThread(deps, { ...task, threadId: null, executionCwd: other })).toBe("goal-chat");
  });

  it("binds a replacement thread before retry and retains the room project", async () => {
    const { dir, repo, service, notifications } = await setup();
    const task = await service.upsertTask({ title: "恢复执行", threadId: "room", startMode: "immediate" });
    const createThread = vi.fn(async () => ({ id: "replacement" }));
    let busy = true;
    const drain = new TaskTriggerDrain({
      tasks: repo, notifications, defaultWorkspacePath: join(dir, "system"),
      repos: { getGoal: async () => null, getThread: async (id: string) => ({ id, workspacePath: dir }) } as never,
      sessionHost: {
        roomBlocked: (id: string) => id === "room", createThread, isTurnRunning: () => busy,
        acceptMessage: async () => ({ kind: "started", outcome: Promise.resolve({ status: "completed" }) }),
      } as never,
    });
    await drain.drainNow();
    await drain.drainNow();
    expect(createThread).toHaveBeenCalledTimes(1);
    expect(createThread).toHaveBeenCalledWith(expect.objectContaining({ workspacePath: dir }));
    expect(await repo.get(task.id)).toMatchObject({ threadId: "replacement", triggerState: "pending_wake" });
    busy = false;
    expect((await drain.drainNow()).woken).toBe(1);
    expect(await repo.get(task.id)).toMatchObject({ threadId: "replacement", triggerState: "triggered" });
  });

  it("does not wake a task that is blocked when its trigger comes due: the trigger is rolled back, as for one cancelled or already running", async () => {
    const { dir, db, repo, service, notifications } = await setup();
    const upstream = await service.upsertTask({ title: "任务 1：发出询价" });
    const blocked = await service.upsertTask({ title: "任务 2：等回价后下单", startMode: "on_dependencies", dependsOnTaskIds: [upstream.id] });
    const acceptMessage = vi.fn(async () => ({
      kind: "started" as const,
      outcome: Promise.resolve({ status: "completed" as const }),
    }));
    const drainDeps = {
      tasks: repo,
      repos: { getGoal: async () => null, getThread: async () => null } as never,
      notifications,
      sessionHost: { acceptMessage } as never,
      defaultWorkspacePath: dir,
    };

    // The upstream finishes and the task is due to start; before the tick gets to it, the task is blocked.
    // A collaboration card's report writes the status straight onto the row and leaves the trigger in place.
    await service.upsertTask({ id: upstream.id, status: "done", completionNote: "已发出询价" });
    expect((await repo.get(blocked.id))?.triggerState).toBe("pending_wake");
    await db.client.execute({
      sql: "UPDATE tasks SET status = 'blocked', blocked_reason = ?, updated_at = ? WHERE id = ?",
      args: ["等对方确认交期", "2026-12-23T11:00:00.000Z", blocked.id],
    });
    expect(await repo.get(blocked.id)).toMatchObject({ status: "blocked", triggerState: "pending_wake" });

    // Until 2026-12-26 only cancelled, running, waiting and done were rolled back, and a blocked task was woken.
    const report = await new TaskTriggerDrain(drainDeps).drainNow(new Date("2026-12-23T12:00:00.000Z"));
    expect(report).toMatchObject({ woken: 0, rolledBack: 1 });
    expect(acceptMessage).not.toHaveBeenCalled();
    expect(await repo.get(blocked.id)).toMatchObject({ status: "blocked", triggerState: "idle" });
  });

  it("a task's schedule says which model and how long, and its wake carries both just like a regular schedule", async () => {
    const { dir, repo, service, notifications } = await setup();
    const task = await service.upsertTask({ title: "每日经营汇总" });
    const acceptMessage = vi.fn(async () => ({
      kind: "started" as const,
      outcome: Promise.resolve({ status: "completed" as const }),
    }));
    const drainDeps = {
      tasks: repo,
      repos: { getGoal: async () => null, getThread: async () => null } as never,
      notifications,
      sessionHost: { createThread: async () => ({ id: "thr-tick", title: "任务对话", partnerId: "boss", goalId: null, workspacePath: dir, piSessionPath: "", status: "idle" as const, createdAt: "", updatedAt: "" }), acceptMessage } as never,
      defaultWorkspacePath: dir,
    };
    const rhythm = {
      id: "rhy-tick", goalId: null, partnerId: "boss", title: "定时触发：每日经营汇总", cronExpr: "0 9 * * *", prompt: "",
      enabled: true, lastRunAt: null, nextRunAt: "2026-12-24T01:00:00.000Z", consecutiveFailures: 0, lastError: null, dedupeKey: "rhy-tick",
      targetRef: `task:${task.id}`, runOnce: false, runAt: null, timezone: null, model: { provider: "stand-in", modelId: "fast" }, timeoutMinutes: 5,
    };
    await executeTaskTickWake(drainDeps, task.id, rhythm);
    expect(acceptMessage).toHaveBeenCalledTimes(1);
    // Until 2026-12-26 the model and the time limit a person set on a task's schedule were silently ignored.
    expect((acceptMessage.mock.calls[0] as unknown as [{ model?: { provider: string; modelId: string }; timeoutMs?: number }])[0]).toMatchObject({
      model: { provider: "stand-in", modelId: "fast" },
      timeoutMs: 5 * 60_000,
    });
  });

  it("composes pure Tick (RhythmScheduler) with pure Task for both one-shot and recurring cron, honoring dependencies and cascading delete", async () => {
    const { dir, repo, repos, changes, service, goalService, notifications } = await setup();

    // 1. Recurring daily Task + pure Tick (target_ref = 'task:<id>', zero duplicated prompt)
    const recurringTask = await service.upsertTask({ title: "每日经营汇总" });
    const recurringTick = await goalService.upsertTaskScheduleRhythm({
      taskId: recurringTask.id,
      taskTitle: recurringTask.title,
      enabled: true,
      runOnce: false,
      cronExpr: "0 9 * * *",
      timezone: "UTC",
    });
    expect(recurringTick.targetRef).toBe(`task:${recurringTask.id}`);
    expect(recurringTick.prompt).toBe("");
    expect(recurringTick.nextRunAt).toBe("2026-12-23T09:00:00.000Z");

    // Batched list projection attaches schedule without storing cron on tasks table
    const page = await service.listTasksPage({ limit: 10 });
    expect(page.items.find((t) => t.id === recurringTask.id)?.schedule?.cronExpr).toBe("0 9 * * *");

    // 2. One-shot Task + pure Tick (auto-disables after firing)
    const oneShotTask = await service.upsertTask({ title: "一次性发布检查" });
    const oneShotTick = await goalService.upsertTaskScheduleRhythm({
      taskId: oneShotTask.id,
      taskTitle: oneShotTask.title,
      enabled: true,
      runOnce: true,
      runAt: "2026-12-23T09:00:00.000Z",
    });
    expect(oneShotTick.runOnce).toBe(true);
    expect(oneShotTick.nextRunAt).toBe("2026-12-23T09:00:00.000Z");

    const acceptMessage = vi.fn(async () => ({
      kind: "started" as const,
      outcome: Promise.resolve({ status: "completed" as const }),
    }));
    const drainDeps = {
      tasks: repo,
      repos,
      notifications,
      sessionHost: {
        createThread: async (input: { readonly title?: string }) => ({ id: `thr-${Math.random().toString(36).slice(2, 8)}`, title: input.title ?? "任务" }),
        acceptMessage,
      } as never,
      defaultWorkspacePath: dir,
      changes,
    };

    const dispatcher = createRhythmDispatcher({
      wake: { paths: { homeDir: dir } as never, repos, sessionHost: { sendMessage: vi.fn(), isTurnRunning: () => false } as never },
      inbox: { syncSource: vi.fn(), whenSyncSettled: vi.fn() } as never,
      runTaskTick: (taskId, rhythm, ctx) => executeTaskTickWake(drainDeps, taskId, rhythm, ctx),
    });

    const fireClock = new Date("2026-12-23T09:01:00.000Z");
    const scheduler = new RhythmScheduler(
      { getConfig: () => ({ rhythmsEnabled: true, maxConcurrentRhythms: 3 }) } as never,
      changes,
      repos,
      dispatcher,
      30_000,
      () => fireClock,
    );

    const fired = await scheduler.tick(fireClock);
    await scheduler.whenIdle();
    expect([...fired].sort()).toEqual([recurringTick.id, oneShotTick.id].sort());
    expect(acceptMessage).toHaveBeenCalledTimes(2);

    // Recurring tick advances to next day's 09:00 UTC and stays enabled
    const recurringAfter = await repos.getRhythm(recurringTick.id);
    expect(recurringAfter?.enabled).toBe(true);
    expect(recurringAfter?.nextRunAt).toBe("2026-12-24T09:00:00.000Z");
    expect(recurringAfter?.lastStatus).toBe("completed");

    // One-shot tick auto-disables after firing once
    const oneShotAfter = await repos.getRhythm(oneShotTick.id);
    expect(oneShotAfter?.enabled).toBe(false);
    expect(oneShotAfter?.nextRunAt).toBeNull();
    expect(oneShotAfter?.lastStatus).toBe("completed");

    // Deleting a Task cascades away its bound pure Tick (zero orphan ticks!)
    await service.removeTask(recurringTask.id, { confirmed: true });
    expect(await repos.getRhythm(recurringTick.id)).toBeNull();
  });
});
