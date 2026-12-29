import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DomainChanges } from "../src/main/domain/domainChanges";
import { TaskService } from "../src/main/domain/taskService";
import { collectCrossSourceRecords } from "../src/main/memory/crossSourceRecords";
import { MemorySearchIndex } from "../src/main/memory/memorySearchIndex";
import { openJinnDatabase } from "../src/main/storage/database";
import { resolveJinnPaths } from "../src/main/storage/paths";
import { JinnRepositories } from "../src/main/storage/repositories";
import { RunLifecycleRepository } from "../src/main/storage/runLifecycleRepository";
import { TaskRepository } from "../src/main/storage/taskRepository";

const cleanupDirs: string[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("Phase 1 Batch 3: Partner-Task linkage, Autonomy wait/resume, and Cross-Source Search", () => {
  it("TaskService.reconcilePartnerJobFinished updates waiting/pending tasks without marking them done and leaves terminal tasks untouched", async () => {
    const db = await openJinnDatabase(":memory:");
    try {
      const repos = new JinnRepositories(db.client);
      const taskRepo = new TaskRepository(db.client);
      const runs = new RunLifecycleRepository(db.client);
      const changes = new DomainChanges();
      const notified: string[] = [];
      changes.onChanged((domain) => notified.push(domain));
      const service = new TaskService(taskRepo, changes, runs);

      const jobOk = await repos.createPartnerJob({
        parentThreadId: "thr-1",
        partnerId: "claude-dev",
        runtime: "cli",
        prompt: "implement api",
        cwd: "/tmp",
        externalSessionId: null,
      });
      const waitingTask = await service.upsertTask({
        title: "实现导出接口",
        status: "waiting",
        blockedReason: "等待伙伴完成",
        partnerJobId: jobOk.id,
      });
      const doneTask = await service.upsertTask(
        { title: "已完成任务", status: "done", partnerJobId: jobOk.id, completionNote: "ok" },
        "user",
      );

      // 1. Completed job -> waiting task becomes pending (never done), done task stays done.
      const finishedOk = await repos.finishPartnerJob(jobOk.id, "completed", "接口实现完成");
      const updatedOk = await service.reconcilePartnerJobFinished(finishedOk);
      expect(updatedOk.map((t) => t.id)).toEqual([waitingTask.id]);

      const afterOk = await service.getTask(waitingTask.id);
      expect(afterOk?.status).toBe("pending");
      expect(afterOk?.blockedReason).toBeNull();
      expect(afterOk?.progressSummary).toContain("claude-dev");
      expect(afterOk?.nextAction).toContain(jobOk.id);
      expect((await service.getTask(doneTask.id))?.status).toBe("done");
      expect(notified).toContain("goals");

      // 2. needs_user / failed job -> task becomes blocked with clear reason.
      const jobNeedsUser = await repos.createPartnerJob({
        parentThreadId: "thr-1",
        partnerId: "codex-dev",
        runtime: "acp",
        prompt: "deploy",
        cwd: "/tmp",
        externalSessionId: null,
      });
      const pendingTask = await service.upsertTask({
        title: "等待确认部署",
        status: "pending",
        partnerJobId: jobNeedsUser.id,
      });
      const finishedNeeds = await repos.finishPartnerJob(jobNeedsUser.id, "needs_user", "需要确认生产环境变量");
      await service.reconcilePartnerJobFinished(finishedNeeds);
      const afterNeeds = await service.getTask(pendingTask.id);
      expect(afterNeeds?.status).toBe("blocked");
      expect(afterNeeds?.blockedReason).toContain("暂停等待用户确认");
      expect(afterNeeds?.blockedReason).toContain("需要确认生产环境变量");

      // 3. cancelled job -> waiting task returns to pending.
      const jobCancel = await repos.createPartnerJob({
        parentThreadId: "thr-1",
        partnerId: "claude-dev",
        runtime: "cli",
        prompt: "audit",
        cwd: "/tmp",
        externalSessionId: null,
      });
      const cancelTask = await service.upsertTask({
        title: "安全巡检",
        status: "waiting",
        blockedReason: "等待中",
        partnerJobId: jobCancel.id,
      });
      const finishedCancel = await repos.finishPartnerJob(jobCancel.id, "cancelled", "用户取消");
      await service.reconcilePartnerJobFinished(finishedCancel);
      const afterCancel = await service.getTask(cancelTask.id);
      expect(afterCancel?.status).toBe("pending");
      expect(afterCancel?.blockedReason).toBeNull();
    } finally {
      db.close();
    }
  });

  it("collectCrossSourceRecords indexes Asset/Partner/Rhythm with true task/goal kinds and enforces SearchAccess", async () => {
    const root = tempDir("jinn-b3-search-");
    const paths = resolveJinnPaths({ homeDir: join(root, "home"), userDataDir: join(root, "ud") });
    mkdirSync(paths.memoryDir, { recursive: true });
    mkdirSync(paths.skillsDir, { recursive: true });
    const db = await openJinnDatabase(paths.databaseFile);

    const index = new MemorySearchIndex({
      databaseFile: join(paths.userDataDir, "memory-index.sqlite"),
      mainMemoryFile: paths.mainMemoryFile,
      memoryDir: paths.memoryDir,
      skillsDir: paths.skillsDir,
      collectRecords: () =>
        collectCrossSourceRecords(db.client, paths.appsDir, {
          listPartners: () => [
            {
              id: "sec-auditor",
              name: "安全审计专家",
              role: "worker",
              runtime: "pi-session",
              description: "负责零信任与密钥边界代码审查",
              capabilities: ["review", "security"],
              defaultCwd: "/work/security",
              enabled: true,
            },
          ],
          listAssets: async () => [
            {
              id: "019b-asset-prod-db",
              type: "database",
              name: "生产主库连接说明",
              locator: "postgres://prod-db.internal/jinn",
              content: "位于华东机房主集群，维护窗口周日凌晨",
              aliases: ["主库", "prod-pg"],
              tags: ["infra", "critical"],
              updatedAt: "2026-12-20T01:00:00.000Z",
            },
          ],
        }),
    });

    try {
      const now = "2026-12-20T01:00:00.000Z";
      await db.client.execute({
        sql: `INSERT INTO goals (id, title, objective, success_criteria, boundaries, stage, status, thread_id, updated_at)
              VALUES ('goal-k1', '商业化上线', '完成第一阶段验收', '全量通过', '', '冲刺', 'active', 'thr-1', ?)`,
        args: [now],
      });
      await db.client.execute({
        sql: `INSERT INTO tasks (id, goal_id, title, description, status, priority, created_at, updated_at)
              VALUES ('tsk-k1', 'goal-k1', '补齐跨源搜索', '支持资产与伙伴检索', 'pending', 1, ?, ?)`,
        args: [now, now],
      });
      await db.client.execute({
        sql: `INSERT INTO rhythms (id, goal_id, partner_id, title, cron_expr, prompt, enabled, dedupe_key)
              VALUES ('rhy-k1', 'goal-k1', 'boss', '每日晨间巡检', '0 9 * * *', '汇总昨日成交与异常告警', 1, 'rhy-k1')`,
      });
      // Action rhythm should NOT be indexed as a conversational rhythm.
      await db.client.execute({
        sql: `INSERT INTO rhythms (id, title, cron_expr, prompt, enabled, dedupe_key, action_json)
              VALUES ('rhy-act', '系统同步', '*/15 * * * *', '', 1, 'rhy-act', '{"kind":"inbox_sync","sourceId":"gmail"}')`,
      });

      await index.syncNow();

      // True kinds for task & goal (no longer disguised as "thread").
      const taskHits = await index.search("跨源搜索");
      expect(taskHits[0]).toMatchObject({ kind: "task", ref: "task:tsk-k1" });

      const goalHits = await index.search("商业化上线");
      expect(goalHits[0]).toMatchObject({ kind: "goal", ref: "goal:goal-k1" });

      // Newly indexed Asset, Partner, Rhythm entities.
      const assetHits = await index.search("华东机房主集群");
      expect(assetHits[0]).toMatchObject({ kind: "asset", ref: "asset:019b-asset-prod-db" });

      const partnerHits = await index.search("零信任");
      expect(partnerHits[0]).toMatchObject({ kind: "partner", ref: "partner:sec-auditor" });

      const rhythmHits = await index.search("异常告警");
      expect(rhythmHits[0]).toMatchObject({ kind: "rhythm", ref: "rhythm:rhy-k1" });
      expect(await index.search("系统同步")).toEqual([]);

      // Access gating hides denied entity kinds.
      const denied = await index.search("华东机房主集群", 8, "all", {
        notes: true,
        knowledge: true,
        inbox: true,
        artifacts: true,
        apps: true,
        threads: true,
        goals: true,
        tasks: true,
        assets: false,
        partners: false,
        rhythms: false,
        skillPaths: [],
      });
      expect(denied).toEqual([]);
    } finally {
      index.close();
      db.close();
    }
  });
});
