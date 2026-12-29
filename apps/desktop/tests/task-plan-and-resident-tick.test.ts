import { describe, expect, it, vi } from "vitest";
import { DomainChanges } from "../src/main/domain/domainChanges";
import { GoalService } from "../src/main/domain/goalService";
import { TaskService } from "../src/main/domain/taskService";
import { executeTaskPlan, getTaskRichDetail } from "../src/main/domain/taskPlanService";
import { buildContextSections } from "../src/main/pi/projectContext";
import { TaskTriggerDrain } from "../src/main/scheduler/taskTriggerDrain";
import { openJinnDatabase } from "../src/main/storage/database";
import { resolveJinnPaths } from "../src/main/storage/paths";
import { JinnRepositories } from "../src/main/storage/repositories";
import { TaskRepository } from "../src/main/storage/taskRepository";
import type { HostCollaborationSubject } from "@jinn/host-sdk";

const AGENT: HostCollaborationSubject = { kind: "agent", id: "main-agent", displayName: "主 Agent" };

function partnerResolver(partnerId: string): HostCollaborationSubject {
  if (partnerId === "codex") {
    return { kind: "partner", id: "codex", displayName: "Codex", sourceFingerprint: "fp-codex" };
  }
  if (partnerId === "claude") {
    return { kind: "partner", id: "claude", displayName: "Claude Code", sourceFingerprint: "fp-claude" };
  }
  if (partnerId === "codex-alias") {
    return { kind: "partner", id: "codex-alias", displayName: "Codex 别名", sourceFingerprint: "fp-codex" };
  }
  throw new Error(`伙伴 ${partnerId} 不存在。`);
}

describe("Task batch plan (local keys), locked 10s resident tick, and ref-only context", () => {
  it("defaults staged partner cards to dependency scheduling and persists execution cwd", async () => {
    const db = await openJinnDatabase(":memory:");
    try {
      const repos = new JinnRepositories(db.client);
      const repo = new TaskRepository(db.client);
      const result = await executeTaskPlan({
        taskService: new TaskService(repo), goalService: new GoalService(repos, new DomainChanges()),
        actor: AGENT, partnerSubject: partnerResolver,
      }, {
        parent: { title: "Flow", stages: ["Build"] },
        tasks: [
          { key: "auto", title: "Auto", stage: "Build", executionCwd: "/tmp/work",
            collaboration: { executorPartnerId: "codex", reviewFree: true } },
          { key: "manual", title: "Manual", stage: "Build", startMode: "manual",
            collaboration: { executorPartnerId: "codex", reviewFree: true } },
        ],
      });
      expect(await repo.get(result.keyToId.auto!)).toMatchObject({
        startMode: "on_dependencies", triggerState: "waiting_deps", executionCwd: "/tmp/work",
      });
      expect(await repo.get(result.keyToId.manual!)).toMatchObject({ startMode: "manual" });
    } finally { db.close(); }
  });
  it("compiles a multi-stage, parallel + dependent, partner-assigned & scheduled plan in ONE call using local keys", async () => {
    const db = await openJinnDatabase(":memory:");
    try {
      const repos = new JinnRepositories(db.client);
      const taskRepo = new TaskRepository(db.client);
      const changes = new DomainChanges();
      const taskService = new TaskService(taskRepo, changes);
      const goalService = new GoalService(repos, changes);

      const goal = await goalService.upsertGoal({
        title: "任务工作台交付",
        objective: "完成编排与测试",
        successCriteria: "全部绿灯",
        threadId: "thr-goal",
      });

      const result = await executeTaskPlan(
        { taskService, goalService, actor: AGENT, partnerSubject: (id) => partnerResolver(id) },
        {
          goalId: goal.id,
          threadId: "thr-goal",
          parent: {
            title: "V2.2 编排升级",
            stages: ["设计", "并行开发", "验收"],
          },
          tasks: [
            {
              key: "design",
              title: "输出技术方案",
              stage: "设计",
              priority: 1,
              startMode: "immediate",
              collaboration: {
                executorPartnerId: "codex",
                reviewFree: true,
                criteria: [{ id: "c1", text: "方案覆盖所有边界" }],
                startNow: true,
              },
            },
            {
              key: "dev-a",
              title: "实现后端 API",
              stage: "并行开发",
              dependsOn: ["design"],
              collaboration: {
                executorPartnerId: "claude",
                reviewerPartnerId: "codex",
                criteria: [{ id: "c-api", text: "单测通过" }],
              },
            },
            {
              key: "dev-b",
              title: "实现前端界面",
              stage: "并行开发",
              dependsOn: ["design"],
            },
            {
              key: "verify",
              title: "联合回归验收",
              stage: "验收",
              dependsOn: ["dev-a", "dev-b"],
              schedule: { cronExpr: "0 9 * * *", timezone: "Asia/Shanghai" },
            },
          ],
        },
      );

      expect(result.parentTaskId).toBeTruthy();
      expect(Object.keys(result.stageIds)).toEqual(["设计", "并行开发", "验收"]);
      expect(Object.keys(result.keyToId)).toEqual(["design", "dev-a", "dev-b", "verify"]);

      // Pure creation: `design` with startMode='immediate' persisted durable `pending_wake` (waiting for 10s tick).
      const design = result.tasks.find((t) => t.key === "design")!;
      expect(design.startMode).toBe("immediate");
      expect(design.triggerState).toBe("pending_wake");
      expect(design.collaborationArranged).toBe(true);

      // Downstream tasks auto-defaulted to `on_dependencies` and mapped local keys -> real IDs!
      const devA = result.tasks.find((t) => t.key === "dev-a")!;
      const devB = result.tasks.find((t) => t.key === "dev-b")!;
      const verify = result.tasks.find((t) => t.key === "verify")!;
      expect(devA.dependsOn).toEqual([design.id]);
      expect(devA.startMode).toBe("on_dependencies");
      expect(devA.triggerState).toBe("waiting_deps");
      expect(devB.dependsOn).toEqual([design.id]);
      expect(verify.dependsOn).toEqual([devA.id, devB.id]);
      expect(verify.scheduleBound).toBe(true);

      // Rich `get` returns dependencies, dependents, bound Tick schedule, and collaboration card!
      const verifyRich = await getTaskRichDetail(taskService, verify.id);
      expect(verifyRich?.dependencies.map((d) => d.id).sort()).toEqual([devA.id, devB.id].sort());
      expect(verifyRich?.schedule?.cronExpr).toBe("0 9 * * *");
      const devARich = await getTaskRichDetail(taskService, devA.id);
      expect(devARich?.dependents.map((d) => d.id)).toEqual([verify.id]);
      expect(devARich?.collaboration?.roles.executor.id).toBe("claude");
      expect(devARich?.collaboration?.roles.reviewer?.id).toBe("codex");
    } finally {
      db.close();
    }
  });

  it("is fail-closed on cyclic dependencies, alias reviewers, or unknown keys — writing ZERO rows", async () => {
    const db = await openJinnDatabase(":memory:");
    try {
      const repos = new JinnRepositories(db.client);
      const taskRepo = new TaskRepository(db.client);
      const taskService = new TaskService(taskRepo);
      const goalService = new GoalService(repos, new DomainChanges());

      // 1. Cycle across local keys
      await expect(
        executeTaskPlan(
          { taskService, goalService, actor: AGENT, partnerSubject: (id) => partnerResolver(id) },
          {
            tasks: [
              { key: "a", title: "A", dependsOn: ["b"] },
              { key: "b", title: "B", dependsOn: ["a"] },
            ],
          },
        ),
      ).rejects.toThrow("循环");

      // 2. Alias bypass (same sourceFingerprint)
      await expect(
        executeTaskPlan(
          { taskService, goalService, actor: AGENT, partnerSubject: (id) => partnerResolver(id) },
          {
            tasks: [
              {
                key: "a",
                title: "A",
                collaboration: { executorPartnerId: "codex", reviewerPartnerId: "codex-alias" },
              },
            ],
          },
        ),
      ).rejects.toThrow("别名不得绕过独立验收");

      // 3. Unknown dependency key/id
      await expect(
        executeTaskPlan(
          { taskService, goalService, actor: AGENT, partnerSubject: (id) => partnerResolver(id) },
          {
            tasks: [{ key: "a", title: "A", dependsOn: ["does-not-exist"] }],
          },
        ),
      ).rejects.toThrow("does-not-exist");

      expect(await taskService.listTasks()).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  it("rolls back created parent, child tasks, and schedules if a later step in Phase 2 fails", async () => {
    const db = await openJinnDatabase(":memory:");
    try {
      const repos = new JinnRepositories(db.client);
      const taskRepo = new TaskRepository(db.client);
      const changes = new DomainChanges();
      const taskService = new TaskService(taskRepo, changes);
      const goalService = new GoalService(repos, changes);

      const originalUpsert = goalService.upsertTaskScheduleRhythm.bind(goalService);
      let callCount = 0;
      goalService.upsertTaskScheduleRhythm = async (input) => {
        callCount += 1;
        if (callCount === 2) throw new Error("模拟第二个定时触发器写入失败");
        return originalUpsert(input);
      };

      await expect(
        executeTaskPlan(
          { taskService, goalService, actor: AGENT, partnerSubject: (id) => partnerResolver(id) },
          {
            threadId: "thr-rollback",
            parent: { title: "需要回滚的父任务", stages: ["阶段一"] },
            tasks: [
              {
                key: "step-1",
                title: "第一步",
                stage: "阶段一",
                schedule: { cronExpr: "0 9 * * *" },
              },
              {
                key: "step-2",
                title: "第二步",
                stage: "阶段一",
                dependsOn: ["step-1"],
                schedule: { cronExpr: "0 10 * * *" },
              },
            ],
          },
        ),
      ).rejects.toThrow("模拟第二个定时触发器写入失败");

      expect(await taskService.listTasks()).toHaveLength(0);
      expect(await repos.listRhythms()).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  it("resident Task Dispatch Tick sweeps immediate tasks in sort_order, defers while thread is busy, and self-heals waiting_deps", async () => {
    const db = await openJinnDatabase(":memory:");
    try {
      const repos = new JinnRepositories(db.client);
      const taskRepo = new TaskRepository(db.client);
      const taskService = new TaskService(taskRepo);

      await repos.upsertThread({
        id: "thr-1",
        title: "主对话",
        partnerId: "boss",
        goalId: null,
        workspacePath: null,
        workspacePaths: [],
        piSessionPath: "/tmp/thr-1.jsonl",
        state: "idle",
        pinned: false,
        updatedAt: "2026-12-23T00:00:00.000Z",
      });

      // Pure creation: writes pending_wake without invoking execution!
      const second = await taskService.upsertTask({
        title: "排在第二的高优任务",
        priority: 1,
        sortOrder: 2000,
        startMode: "immediate",
        threadId: "thr-1",
      });
      const first = await taskService.upsertTask({
        title: "排在第一的普通任务",
        priority: 2,
        sortOrder: 1000,
        startMode: "immediate",
        threadId: "thr-1",
      });
      expect(first.triggerState).toBe("pending_wake");
      expect(second.triggerState).toBe("pending_wake");

      const startedTitles: string[] = [];
      const seenKeys = new Set<string>();
      let busy = true;
      const acceptMessage = vi.fn(async (input: { readonly text: string }) => {
        startedTitles.push(input.text);
        return { kind: "started" as const, outcome: Promise.resolve({ status: "completed" as const }) };
      });

      const drain = new TaskTriggerDrain({
        tasks: taskRepo,
        repos,
        notifications: {
          hasGroupKey: (k) => seenKeys.has(k),
          publish: (n) => {
            if (n.groupKey) seenKeys.add(n.groupKey);
            return null;
          },
        },
        sessionHost: {
          createThread: async () => ({
            id: "thr-1",
            title: "主对话",
            partnerId: "boss",
            goalId: null,
            workspacePath: null,
            workspacePaths: [],
            piSessionPath: "/tmp/thr-1.jsonl",
            state: "idle",
            pinned: false,
            updatedAt: "2026-12-23T00:00:00.000Z",
          }),
          acceptMessage: acceptMessage as never,
          isTurnRunning: () => busy,
        },
        defaultWorkspacePath: "/tmp",
      });

      // Tick 1 while thread is busy -> skips cleanly without stealing turn
      const busyReport = await drain.tick();
      expect(busyReport.woken).toBe(0);
      expect(busyReport.keptPending).toBe(2);
      expect(acceptMessage).not.toHaveBeenCalled();

      // Tick 2 once idle -> picks up BOTH in manual sort_order ASC (first before second!)
      busy = false;
      const idleReport = await drain.tick();
      expect(idleReport.woken).toBe(2);
      expect(startedTitles[0]).toContain("排在第一的普通任务");
      expect(startedTitles[1]).toContain("排在第二的高优任务");

      // Self-healing sweep: a waiting_deps row whose upstream is already done gets promoted and woken on next tick.
      const doneUp = await taskService.upsertTask({ title: "已完成前置", status: "done", threadId: "thr-1" });
      const stuckDown = await taskService.upsertTask({
        title: "卡在等待的前置下游",
        startMode: "on_dependencies",
        threadId: "thr-1",
      });
      await db.client.execute({
        sql: "INSERT INTO task_dependencies (task_id, depends_on_task_id, created_at) VALUES (?, ?, ?)",
        args: [stuckDown.id, doneUp.id, "2026-12-23T00:00:00.000Z"],
      });
      const healReport = await drain.tick();
      expect(healReport.woken).toBe(1);
      expect(startedTitles[2]).toContain("卡在等待的前置下游");
    } finally {
      db.close();
    }
  });

  it("buildContextSections emits ref-only task metadata instead of dumping full task prose", async () => {
    const sections = await buildContextSections({
      threadId: "thr-ctx",
      role: "boss",
      interactive: true,
      workspaces: [],
      scratch: false,
      cwd: "/tmp",
      paths: resolveJinnPaths({ homeDir: "/tmp", userDataDir: "/tmp" }),
      repos: {
        getThread: async () => ({
          id: "thr-ctx",
          title: "对话",
          partnerId: "boss",
          goalId: null,
          workspacePath: null,
          workspacePaths: [],
          piSessionPath: "/tmp/t.jsonl",
          state: "idle",
          pinned: false,
          updatedAt: "2026-12-23T00:00:00.000Z",
        }),
        listContextTasks: async () => [
          {
            id: "tsk-slim-1",
            goalId: null,
            parentTaskId: null,
            stepId: null,
            flowVersion: 1,
            stages: { schemaVersion: 1, items: [{ id: "s1", label: "设计", round: 1, unlockStatus: "locked", unlockKey: null, unlockedAt: null }] },
            inputRefs: null,
            title: "重构调度器",
            description: "这是一段不应该被硬灌进每轮系统提示词的长说明文本。",
            boundaries: "长边界约束正文。",
            acceptanceCriteria: "长验收标准正文。",
            progressSummary: "长进度摘要正文。",
            status: "pending",
            priority: 1,
            sortOrder: 1000,
            startMode: "on_dependencies",
            triggerState: "waiting_deps",
            triggerKey: null,
            lastTriggeredAt: null,
            blockedReason: null,
            nextAction: "旧版下一步文本",
            threadId: "thr-ctx",
            partnerJobId: null,
            dueAt: "2026-12-30T00:00:00.000Z",
            createdAt: "2026-12-23T00:00:00.000Z",
            updatedAt: "2026-12-23T00:00:00.000Z",
            completedAt: null,
            completedBy: null,
            completionNote: null,
          },
        ],
      },
    });

    expect(sections.task.text).toContain("{{task:tsk-slim-1}}");
    expect(sections.task.text).toContain("1 阶段");
    expect(sections.task.text).toContain("等前置");
    expect(sections.task.text).not.toContain("这是一段不应该被硬灌进每轮系统提示词的长说明文本");
    expect(sections.task.text).not.toContain("旧版下一步文本");
  });
});
