import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BrowserMandateStore } from "../src/main/storage/browserMandateStore";
import { describe, expect, it } from "vitest";
import { openJinnDatabase } from "../src/main/storage/database";
import { JinnRepositories } from "../src/main/storage/repositories";
import { DomainChanges } from "../src/main/domain/domainChanges";
import { GoalService } from "../src/main/domain/goalService";
import { goalContextOf } from "../src/main/scheduler/rhythmWake";
import { TaskRepository } from "../src/main/storage/taskRepository";
import { TaskService } from "../src/main/domain/taskService";
import { RunLifecycleRepository } from "../src/main/storage/runLifecycleRepository";
import { createSessionToolPolicy } from "../src/main/pi/toolPolicy";
import { formatGoalContextSection } from "../../../packages/pi-ext-memory/src/taskTool";

describe("Slice 2B — Lightweight Task coordination & Goal context injection", () => {
  it("ordinary completion fails closed without uniquely owned live execution or evidence",async()=>{
    const db=await openJinnDatabase(":memory:");
    try{
      const runs=new RunLifecycleRepository(db.client);
      const service=new TaskService(new TaskRepository(db.client),new DomainChanges(),runs);
      const task=await service.upsertTask({title:"有证据才完成",threadId:"thr-owner"});
      const start={threadId:"thr-owner",partnerId:"boss",triggerSource:"user" as const,modelId:"test",startContextTokens:0};
      const first=await runs.startRun(start);
      await service.upsertTask({id:task.id,threadId:"thr-owner",status:"running"},"agent");
      await expect(service.completeCurrentTask(task.id,"thr-other","有证据")).rejects.toThrow();
      await expect(service.completeCurrentTask(task.id,"thr-owner","  ")).rejects.toThrow();
      const ambiguous=await runs.startRun(start);
      await expect(service.completeCurrentTask(task.id,"thr-owner","有证据")).rejects.toThrow();
      expect((await service.getTask(task.id))?.status).toBe("running");
      await db.client.execute({sql:"UPDATE run_telemetry SET status='completed' WHERE id=?",args:[ambiguous.id]});
      await expect(service.completeCurrentTask(task.id,"thr-owner","实际验收通过")).resolves.toMatchObject({status:"done",completedBy:"agent"});
      await expect(service.completeCurrentTask(task.id,"thr-owner","重复完成")).rejects.toThrow();
      expect((await runs.getRun(first.id))?.taskId).toBe(task.id);
    }finally{db.close();}
  });
  it("edits rhythm configuration without rewriting scheduler receipts, including stale form fields",async()=>{
    const db=await openJinnDatabase(":memory:");
    try{
      const repos=new JinnRepositories(db.client);
      const goals=new GoalService(repos,new DomainChanges(),()=>new Date("2026-12-16T00:00:00Z"));
      const original=await goals.upsertRhythm({title:"Original",prompt:"old",cronExpr:"0 9 * * *",timezone:"UTC"});
      await repos.updateRhythmRunState(original.id,{lastRunAt:"2026-12-15T09:00:00Z",nextRunAt:"2026-12-16T09:00:00Z",consecutiveFailures:2,lastError:"真实超时回执",lastStatus:"timeout",lastThreadId:"thr-timeout"});
      const edited=await goals.upsertRhythm({id:original.id,title:"New",prompt:"new",lastError:null,consecutiveFailures:0,lastRunAt:null,nextRunAt:null});
      expect(edited).toMatchObject({title:"New",prompt:"new",lastRunAt:"2026-12-15T09:00:00Z",nextRunAt:"2026-12-16T09:00:00Z",consecutiveFailures:2,lastError:"真实超时回执",lastStatus:"timeout",lastThreadId:"thr-timeout"});
      await goals.toggleRhythm(original.id,false);
      const enabled=await goals.toggleRhythm(original.id,true);
      expect(enabled).toMatchObject({consecutiveFailures:0,lastError:"真实超时回执",lastStatus:"timeout"});
      expect((await repos.getRhythm(original.id))?.lastError).toBe("真实超时回执");
    }finally{db.close();}
  });

  it("supports task upsert, field-preserving updates, done completion timestamps, priority sorting, and openOnly filter", async () => {
    const db = await openJinnDatabase(":memory:");
    try {
      const notified: string[] = [];
      const service = new TaskService(new TaskRepository(db.client), {
        notify: (domain) => notified.push(domain),
      });

      const low = await service.upsertTask({
        goalId: "goal-sales",
        title: "整理案例文档",
        description: "汇总并整理客户案例，形成可复用的案例材料。",
        boundaries: "只使用已确认的客户数据，不披露客户隐私。",
        acceptanceCriteria: "至少形成 3 个可复用案例。",
        progressSummary: "已收集 2 个案例，尚缺 1 个。",
        priority: 3,
        nextAction: "汇总 3 个客户 ROI 数据",
        threadId: "thr-1",
      });
      const high = await service.upsertTask({
        goalId: "goal-sales",
        title: "跟进 A 客户报价反馈",
        status: "waiting",
        priority: 1,
        blockedReason: "等待对方采购审批",
        nextAction: "周五前发一封简短跟进邮件",
        threadId: "thr-1",
      });

      expect(notified).toEqual(["goals", "goals"]);
      const open = await service.listTasks({ goalId: "goal-sales", openOnly: true });
      expect(open.map((t) => t.id)).toEqual([high.id, low.id]);
      expect(open[0]?.blockedReason).toBe("等待对方采购审批");
      expect(low.description).toContain("客户案例");
      expect(low.boundaries).toContain("客户隐私");
      expect(low.acceptanceCriteria).toContain("3 个");
      expect(low.progressSummary).toContain("尚缺 1 个");
      const checkpointed = await service.upsertTask({ id: low.id, progressSummary: "案例已全部收集，正在统一格式。" });
      expect(checkpointed.description).toBe(low.description);
      expect(checkpointed.boundaries).toBe(low.boundaries);
      expect(checkpointed.acceptanceCriteria).toBe(low.acceptanceCriteria);
      expect(checkpointed.progressSummary).toContain("统一格式");

      // Patching status to done preserves existing fields and stamps completedAt
      const completed = await service.upsertTask({ id: high.id, status: "done" });
      expect(completed.title).toBe("跟进 A 客户报价反馈");
      expect(completed.nextAction).toBe("周五前发一封简短跟进邮件");
      expect(completed.completedAt).not.toBeNull();

      // openOnly excludes done tasks
      const stillOpen = await service.listTasks({ goalId: "goal-sales", openOnly: true });
      expect(stillOpen.map((t) => t.id)).toEqual([low.id]);

      // Reopening clears completedAt
      const reopened = await service.upsertTask({ id: high.id, status: "running" });
      expect(reopened.completedAt).toBeNull();

      expect(await service.removeTask(low.id)).toBe(true);
      expect(await service.getTask(low.id)).toBeNull();
    } finally {
      db.close();
    }
  });

  it("links active Runs to Tasks and releases only still-running Tasks when execution settles", async () => {
    const db = await openJinnDatabase(":memory:");
    try {
      const runs = new RunLifecycleRepository(db.client);
      const service = new TaskService(new TaskRepository(db.client), undefined, runs);
      const run = await runs.startRun({
        threadId: "thr-run",
        partnerId: "boss",
        triggerSource: "user",
        modelId: "test/model",
        startContextTokens: 0,
      });
      const task = await service.upsertTask({
        title: "实现权限模块",
        description: "完成权限模型和接口。",
        status: "running",
        threadId: "thr-run",
      });
      expect((await runs.getRun(run.id))?.taskId).toBe(task.id);

      await service.upsertTask({ id: task.id, status: "blocked", blockedReason: "等待接口约定" });
      await runs.finishRun(run.id, {
        threadId: "thr-run",
        partnerId: "boss",
        triggerSource: "user",
        modelId: "test/model",
        startContextTokens: 0,
        totalInputTokens: 0,
        totalOutputTokens: 0,
        toolCalls: 0,
        toolErrors: 0,
        errorBreakdownJson: "{}",
        status: "failed",
        durationMs: 100,
      });
      expect((await service.getTask(task.id))?.status).toBe("blocked");

      const nextRun = await runs.startRun({
        threadId: "thr-run",
        partnerId: "boss",
        triggerSource: "user",
        modelId: "test/model",
        startContextTokens: 0,
      });
      const resumable = await service.upsertTask({ title: "补充自动化测试", status: "running", threadId: "thr-run" });
      await runs.finishRun(nextRun.id, {
        threadId: "thr-run",
        partnerId: "boss",
        triggerSource: "user",
        modelId: "test/model",
        startContextTokens: 0,
        totalInputTokens: 0,
        totalOutputTokens: 0,
        toolCalls: 0,
        toolErrors: 0,
        errorBreakdownJson: "{}",
        status: "completed",
        durationMs: 100,
      });
      expect((await service.getTask(resumable.id))?.status).toBe("pending");
    } finally {
      db.close();
    }
  });

  it("resolves the actual claimed task, preserves a grant over progress/resume, and invalidates changed or terminal tasks", async () => {
    const db = await openJinnDatabase(":memory:");
    const dir = mkdtempSync(join(tmpdir(), "jinn-task-mandate-"));
    try {
      const runs = new RunLifecycleRepository(db.client);
      const store = new BrowserMandateStore(join(dir, "grants.json"));
      const tasks = new TaskService(new TaskRepository(db.client), undefined, runs, (id) => store.revokeTask(id));
      const start = { threadId: "thr", partnerId: "boss", triggerSource: "user" as const, modelId: "test/model", startContextTokens: 0 };
      const finish = { ...start, totalInputTokens: 0, totalOutputTokens: 0, toolCalls: 0, toolErrors: 0, errorBreakdownJson: "{}", status: "completed" as const, durationMs: 1 };
      const run = await runs.startRun(start);
      expect(await runs.activeBrowserScope("thr")).toBe("run:" + run.id);
      const task = await tasks.upsertTask({ title: "发送客户资料", boundaries: "仅 A 客户", threadId: "thr", status: "running" });
      const scope = (await runs.activeBrowserScope("thr"))!;
      expect(scope).toMatch(/^task:/u);
      const step = { profileId: "p", site: "example.com", category: "send" };
      store.grant({ threadId: "thr", scopeId: scope, profileId: "p", sites: ["example.com"], categories: ["send"] });
      await tasks.upsertTask({ id: task.id, progressSummary: "准备完毕" });
      expect(await runs.activeBrowserScope("thr")).toBe(scope);
      await runs.finishRun(run.id, finish);
      expect(await runs.activeBrowserScope("thr")).toBeUndefined();
      const next = await runs.startRun(start);
      expect(store.has("thr", step, await runs.activeBrowserScope("thr"))).toBe(false);
      await tasks.upsertTask({ id: task.id, status: "running" });
      expect(await runs.activeBrowserScope("thr")).toBe(scope);
      expect(store.has("thr", step, scope)).toBe(true);
      const ambiguous = await runs.startRun(start);
      expect(await runs.activeBrowserScope("thr")).toBeUndefined();
      await runs.finishRun(ambiguous.id, finish);
      await tasks.upsertTask({ id: task.id, boundaries: "仅 B 客户" });
      const changed = (await runs.activeBrowserScope("thr"))!;
      expect(changed).not.toBe(scope);
      expect(store.has("thr", step, scope)).toBe(false);
      store.grant({ threadId: "thr", scopeId: changed, profileId: "p", sites: ["example.com"], categories: ["send"] });
      await runs.finishRun(next.id, finish);
      await tasks.upsertTask({ id: task.id, status: "done" });
      expect(store.list()).toEqual([]);
      await tasks.upsertTask({ id: task.id, status: "pending" });
      const reopened = await runs.startRun(start);
      await tasks.upsertTask({ id: task.id, status: "running" });
      expect(store.has("thr", step, await runs.activeBrowserScope("thr"))).toBe(false);
      await runs.finishRun(reopened.id, finish);
    } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it("does not leave a Task running when no active Run can claim it", async () => {
    const db = await openJinnDatabase(":memory:");
    try {
      const runs = new RunLifecycleRepository(db.client);
      const service = new TaskService(new TaskRepository(db.client), undefined, runs);
      await expect(
        service.upsertTask({ title: "没有执行实例的任务", status: "running", threadId: "thr-idle" }),
      ).rejects.toThrow("任务已恢复为待开始");
      const tasks = await service.listTasks({ openOnly: true });
      expect(tasks).toHaveLength(1);
      expect(tasks[0]?.status).toBe("pending");
    } finally {
      db.close();
    }
  });

  it("refuses to attach a Task when multiple active Runs share the same thread", async () => {
    const db = await openJinnDatabase(":memory:");
    try {
      const runs = new RunLifecycleRepository(db.client);
      const service = new TaskService(new TaskRepository(db.client), undefined, runs);
      const first = await runs.startRun({
        threadId: "thr-ambiguous",
        partnerId: "boss",
        triggerSource: "user",
        modelId: "test/model",
        startContextTokens: 0,
      });
      const second = await runs.startRun({
        threadId: "thr-ambiguous",
        partnerId: "boss",
        triggerSource: "user",
        modelId: "test/model",
        startContextTokens: 0,
      });

      await expect(
        service.upsertTask({ title: "不要关联到不确定的执行", status: "running", threadId: "thr-ambiguous" }),
      ).rejects.toThrow("任务已恢复为待开始");
      const firstAfter = await runs.getRun(first.id);
      const secondAfter = await runs.getRun(second.id);
      expect(firstAfter?.taskId).toBeNull();
      expect(secondAfter?.taskId).toBeNull();
      const tasks = await service.listTasks({ openOnly: true });
      expect(tasks).toHaveLength(1);
      expect(tasks[0]?.status).toBe("pending");
    } finally {
      db.close();
    }
  });

  it("keeps a running Task with the run that holds it when another conversation updates it, and announces the release once", async () => {
    const db = await openJinnDatabase(":memory:");
    try {
      let released = 0;
      const runs = new RunLifecycleRepository(db.client, () => { released += 1; });
      const service = new TaskService(new TaskRepository(db.client), undefined, runs);
      const owner = await runs.startRun({
        threadId: "thr-owner",
        partnerId: "boss",
        triggerSource: "user",
        modelId: "test/model",
        startContextTokens: 0,
      });
      const task = await service.upsertTask({ title: "跨对话推进的工作", status: "running", threadId: "thr-owner" });
      expect((await runs.getRun(owner.id))?.taskId).toBe(task.id);

      // Another conversation's live run exists; an update there must not rebind or fail the Task.
      const bystander = await runs.startRun({
        threadId: "thr-bystander",
        partnerId: "boss",
        triggerSource: "user",
        modelId: "test/model",
        startContextTokens: 0,
      });
      const updated = await service.upsertTask({ id: task.id, progressSummary: "来自另一条对话的进度", threadId: "thr-bystander" });
      expect(updated.threadId).toBe("thr-owner");
      expect(updated.status).toBe("running");
      expect((await runs.getRun(owner.id))?.taskId).toBe(task.id);
      expect((await runs.getRun(bystander.id))?.taskId).toBeNull();

      const settled = {
        threadId: "thr-owner",
        partnerId: "boss",
        triggerSource: "user" as const,
        modelId: "test/model",
        startContextTokens: 0,
        totalInputTokens: 0,
        totalOutputTokens: 0,
        toolCalls: 0,
        toolErrors: 0,
        errorBreakdownJson: "{}",
        status: "completed" as const,
        durationMs: 50,
      };
      await runs.finishRun(bystander.id, settled);
      expect((await service.getTask(task.id))?.status).toBe("running");
      expect(released).toBe(0);
      await runs.finishRun(owner.id, settled);
      expect((await service.getTask(task.id))?.status).toBe("pending");
      expect(released).toBe(1);
    } finally {
      db.close();
    }
  });

  it("does not release a Task while another live Run still carries it", async () => {
    const db = await openJinnDatabase(":memory:");
    try {
      const runs = new RunLifecycleRepository(db.client);
      const service = new TaskService(new TaskRepository(db.client), undefined, runs);
      const owner = await runs.startRun({
        threadId: "thr-a",
        partnerId: "boss",
        triggerSource: "user",
        modelId: "test/model",
        startContextTokens: 0,
      });
      const other = await runs.startRun({
        threadId: "thr-b",
        partnerId: "boss",
        triggerSource: "user",
        modelId: "test/model",
        startContextTokens: 0,
      });
      const task = await service.upsertTask({ title: "两个执行都指向的工作", status: "running", threadId: "thr-a" });
      // Simulate a second holder that predates the ownership rule (old data, recovery, a manual fix).
      await db.client.execute({ sql: "UPDATE run_telemetry SET task_id = ? WHERE id = ?", args: [task.id, other.id] });

      await runs.finishRun(owner.id, {
        threadId: "thr-a",
        partnerId: "boss",
        triggerSource: "user",
        modelId: "test/model",
        startContextTokens: 0,
        totalInputTokens: 0,
        totalOutputTokens: 0,
        toolCalls: 0,
        toolErrors: 0,
        errorBreakdownJson: "{}",
        status: "failed",
        durationMs: 20,
      });
      expect((await service.getTask(task.id))?.status).toBe("running");

      await runs.finishRun(other.id, {
        threadId: "thr-b",
        partnerId: "boss",
        triggerSource: "user",
        modelId: "test/model",
        startContextTokens: 0,
        totalInputTokens: 0,
        totalOutputTokens: 0,
        toolCalls: 0,
        toolErrors: 0,
        errorBreakdownJson: "{}",
        status: "completed",
        durationMs: 30,
      });
      expect((await service.getTask(task.id))?.status).toBe("pending");
    } finally {
      db.close();
    }
  });

  it("treats an already attached Task as linked even when its thread has several live runs", async () => {
    const db = await openJinnDatabase(":memory:");
    try {
      const runs = new RunLifecycleRepository(db.client);
      const service = new TaskService(new TaskRepository(db.client), undefined, runs);
      const owner = await runs.startRun({
        threadId: "thr-many",
        partnerId: "boss",
        triggerSource: "user",
        modelId: "test/model",
        startContextTokens: 0,
      });
      const task = await service.upsertTask({ title: "同一对话的进度更新", status: "running", threadId: "thr-many" });
      await runs.startRun({
        threadId: "thr-many",
        partnerId: "boss",
        triggerSource: "user",
        modelId: "test/model",
        startContextTokens: 0,
      });

      const updated = await service.upsertTask({ id: task.id, progressSummary: "继续推进" });
      expect(updated.status).toBe("running");
      expect((await runs.getRun(owner.id))?.taskId).toBe(task.id);
    } finally {
      db.close();
    }
  });

  it("releases Tasks associated with interrupted Runs during startup recovery", async () => {
    const db = await openJinnDatabase(":memory:");
    try {
      const runs = new RunLifecycleRepository(db.client);
      const service = new TaskService(new TaskRepository(db.client), undefined, runs);
      const run = await runs.startRun({
        threadId: "thr-recovery",
        partnerId: "boss",
        triggerSource: "user",
        modelId: "test/model",
        startContextTokens: 0,
      });
      const task = await service.upsertTask({ title: "恢复中断工作", status: "running", threadId: "thr-recovery" });
      const interrupted = await runs.reconcileInterruptedRuns("应用异常退出");
      expect(interrupted.map((item) => item.id)).toContain(run.id);
      expect((await service.getTask(task.id))?.status).toBe("pending");
      expect((await runs.getRun(run.id))?.taskId).toBe(task.id);
    } finally {
      db.close();
    }
  });

  it("forbids workers from accessing task tools while allowing boss sessions", () => {
    const boss = createSessionToolPolicy({ role: "boss", hasWorkspace: false });
    const worker = createSessionToolPolicy({ role: "worker", hasWorkspace: true });
    for (const name of ["task_read", "task_update", "task_plan", "task_collaborate", "task_delete"]) {
      expect(boss.isAllowed(name), name).toBe(true);
      expect(worker.isAllowed(name), name).toBe(false);
    }
  });

  it("formats bound goal and open tasks cleanly for boss system prompt injection", () => {
    expect(formatGoalContextSection(null)).toBe("");

    const section = formatGoalContextSection({
      goal: {
        id: "goal-rev",
        title: "Q4 B2B 商业化破冰",
        objective: "签下 3 家试点客户",
        successCriteria: "回款 15 万",
        boundaries: "不接定制外包",
        stage: "外联推进中",
        status: "active",
        workspacePath: "/work/sales",
        threadId: "thr-rev",
        assets: [],
        updatedAt: "2026-12-10T00:00:00Z",
      },
      openTasks: [
        {
          id: "tsk-1",
          goalId: "goal-rev",
          parentTaskId: null,
          title: "发出 5 份定制方案",
          description: "根据客户需求制作并发送方案。",
          boundaries: "不主动承诺未核实的交付周期。",
          acceptanceCriteria: "5 份方案均发送并记录反馈。",
          progressSummary: "已完成 2 份，剩余 3 份。",
          status: "blocked",
          priority: 1,
          blockedReason: "等价格确认",
          nextAction: "确认后由主 Agent 发草稿",
          threadId: "thr-rev",
          partnerJobId: null,
          dueAt: "2026-12-15",
          createdAt: "2026-12-10T00:00:00Z",
          updatedAt: "2026-12-10T00:00:00Z",
          completedAt: null,
        },
      ],
    });

    expect(section).toContain("## 当前对话所属目标");
    expect(section).toContain("jinn-goal-execution");
    expect(section).toContain("不能只分析、规划或汇报");
    expect(section).toContain("非编码目标不得套用编码流程");
    expect(section).toContain("Q4 B2B 商业化破冰");
    expect(section).toContain("- 目标状态：active");
    expect(section).toContain("boundaries=unknown");
    expect(section).toContain("不代表用户授权");
    expect(section).toContain("回款 15 万");
    expect(section).toContain("不接定制外包");
    // Tasks are owned by the ref-only `task` context section, never dumped into `goal`.
    expect(section).not.toContain("### 未完成任务");
  });

  it("includes linked unread inbox items in formatted goal context when present", () => {
    const section = formatGoalContextSection({
      goal: {
        id: "goal-acme",
        title: "Acme 报价跟进",
        objective: "确认报价并推进签约",
        successCriteria: "客户确认方案",
        boundaries: "",
        stage: "沟通中",
        status: "active",
        workspacePath: null,
        threadId: "thr-acme",
        assets: [],
        updatedAt: "2026-12-12T00:00:00Z",
      },
      openTasks: [],
      pendingInbox: [
        { id: "inb-101", title: "Acme 回复：补充 Q1 交付排期要求", status: "unread", threadId: "thr-acme" },
      ],
    });
    expect(section).toContain("### 关联未读收件箱（共 1 条）");
    expect(section).toContain("[inb-101] Acme 回复：补充 Q1 交付排期要求");
  });

  it("binds a newly created goal onto an unbound thread without overwriting an already-bound thread (11)", async () => {
    const db = await openJinnDatabase(":memory:");
    try {
      const repos = new JinnRepositories(db.client);
      const notified: string[] = [];
      const changes = new DomainChanges();
      changes.onChanged((d) => notified.push(d));
      const goalService = new GoalService(repos, changes);

      await repos.upsertThread({
        id: "thr-goal-bind",
        title: "新业务讨论",
        partnerId: "boss",
        goalId: null,
        workspacePath: null,
        workspacePaths: [],
        piSessionPath: "/tmp/thr-goal-bind.jsonl",
        state: "idle",
        pinned: false,
        updatedAt: "2026-12-12T00:00:00Z",
      });

      const goal1 = await goalService.upsertGoal({
        title: "首月签下 3 个客户",
        objective: "完成冷启动",
        threadId: "thr-goal-bind",
      });
      expect((await repos.getThread("thr-goal-bind"))?.goalId).toBe(goal1.id);
      expect(notified).toContain("goals");

      // Creating a second goal referencing the same already-bound thread must NOT silently hijack it.
      await goalService.upsertGoal({
        title: "另一个目标",
        objective: "不应覆盖",
        threadId: "thr-goal-bind",
      });
      expect((await repos.getThread("thr-goal-bind"))?.goalId).toBe(goal1.id);

      // Editing title alone keeps binding intact.
      const agentWritten = await goalService.upsertGoal({ id: goal1.id, title: "首月签下 5 个客户", boundaries: "Agent proposed constraint" }, "agent");
      expect(agentWritten.definitionSources?.title).toBe("agent");
      expect(agentWritten.definitionSources?.boundaries).toBe("agent");
      const ownerEdited = await goalService.upsertGoal({ id: goal1.id, title: "首月签下 5 个客户", objective: "Owner revised objective" }, "owner");
      expect(ownerEdited.definitionSources?.title).toBe("agent");
      expect(ownerEdited.definitionSources?.objective).toBe("owner");
      expect((await repos.getGoal(goal1.id))?.definitionSources?.boundaries).toBe("agent");
      expect((await repos.getThread("thr-goal-bind"))?.goalId).toBe(goal1.id);

      // Closing a goal (`achieved`) pauses bound conversational rhythms and injects status into context.
      await repos.upsertRhythm({
        id: "rhy-goal-1",
        goalId: goal1.id,
        partnerId: "boss",
        title: "目标进度巡检",
        cronExpr: "0 9 * * *",
        prompt: "检查进展",
        enabled: true,
        lastRunAt: null,
        nextRunAt: "2026-12-13T01:00:00.000Z",
        consecutiveFailures: 0,
        lastError: null,
        dedupeKey: "rhy-goal-1",
      });
      const achieved = await goalService.upsertGoal({ id: goal1.id, status: "achieved", stage: "已达成" });
      expect((await repos.getRhythm("rhy-goal-1"))?.enabled).toBe(false);
      expect(notified).toContain("rhythms");
      expect(goalContextOf(achieved)).toContain(`所属目标：${achieved.title}（${achieved.id}`);
      expect(goalContextOf(achieved)).toContain("状态：achieved");
    } finally {
      db.close();
    }
  });
});
