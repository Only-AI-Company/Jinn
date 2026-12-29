import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { afterEach, describe, expect, it } from "vitest";
import { LightAppRunner } from "../src/main/apps/lightAppRunner";
import { LightAppService } from "../src/main/apps/lightAppService";
import { ArtifactService } from "../src/main/domain/artifactService";
import { DomainChanges } from "../src/main/domain/domainChanges";
import { ResourceResolver } from "../src/main/domain/resourceResolver";
import { TaskService } from "../src/main/domain/taskService";
import { createCommercialWiring } from "../src/main/lifecycle/commercialWiring";
import { ArtifactRepository } from "../src/main/storage/artifactRepository";
import { ConfigStore } from "../src/main/storage/configStore";
import { openJinnDatabase } from "../src/main/storage/database";
import { LATEST_VERSION } from "../src/main/storage/migrations";
import { resolveJinnPaths } from "../src/main/storage/paths";
import { JinnRepositories } from "../src/main/storage/repositories";
import { RunLifecycleRepository } from "../src/main/storage/runLifecycleRepository";
import { TaskRepository } from "../src/main/storage/taskRepository";
import type { TurnObserverFactory } from "../src/main/pi/sessionHost";

const cleanupDirs: string[] = [];
const activeRunners: LightAppRunner[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (activeRunners.length > 0) {
    const runner = activeRunners.pop();
    if (runner) await runner.stopAll().catch(() => undefined);
  }
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("Phase 1 P1: Light App uninstall & Artifact task_id / archived / edit capture / detail aggregation", () => {
  it("LightAppService.uninstall enforces confirmation, refuses symlinks, stops runtime, deletes dir, and clears autoStart", async () => {
    const root = tempDir("jinn-p1-lightapp-");
    const paths = resolveJinnPaths({ homeDir: join(root, "home"), userDataDir: join(root, "ud") });
    const config = new ConfigStore(paths);
    config.ensureInitialized([]);
    const runner = new LightAppRunner();
    activeRunners.push(runner);
    const service = new LightAppService(paths.homeDir, runner, config);

    // 1. Seed a valid static light app
    const appDir = join(paths.homeDir, "apps", "demo-app");
    mkdirSync(appDir, { recursive: true });
    writeFileSync(
      join(appDir, "app.json"),
      JSON.stringify({
        schemaVersion: 1,
        id: "demo-app",
        name: "Demo Light App",
        description: "Test static app",
        kind: "static",
        entry: "index.html",
      }),
    );
    writeFileSync(join(appDir, "index.html"), "<h1>demo</h1>");

    const launched = await service.control("demo-app", "launch");
    expect(launched.status).toBe("running");
    expect(launched.url).toMatch(/^http:\/\/127\.0\.0\.1:/);
    service.setAutoStart("demo-app", true);
    expect(config.autoStartLightAppIds()).toContain("demo-app");

    // Confirmation required & invalid id rejected
    await expect(service.uninstall("demo-app")).rejects.toThrow(/确认/);
    await expect(service.uninstall("../escape", { confirmed: true })).rejects.toThrow(/无效/);

    // Confirmed uninstall: stops live server -> removes directory -> clears autoStart
    const outcome = await service.uninstall("demo-app", { confirmed: true });
    expect(outcome).toMatchObject({
      uninstalled: true,
      id: "demo-app",
      stoppedRuntime: true,
      removedDirectory: true,
      clearedAutoStart: true,
    });
    expect(runner.getRuntime("demo-app").status).toBe("stopped");
    expect(existsSync(appDir)).toBe(false);
    expect(config.autoStartLightAppIds()).not.toContain("demo-app");
    expect(service.get("demo-app")).toBeNull();

    // Uninstalling a non-existent app fails cleanly
    await expect(service.uninstall("demo-app", { confirmed: true })).rejects.toThrow(/没有找到/);

    // 2. Symlink directory is refused without touching external target
    const externalDir = join(root, "external-target");
    mkdirSync(externalDir, { recursive: true });
    writeFileSync(join(externalDir, "keep.txt"), "do-not-delete");
    symlinkSync(externalDir, join(paths.homeDir, "apps", "linked-app"));
    await expect(service.uninstall("linked-app", { confirmed: true })).rejects.toThrow(/符号链接/);
    expect(existsSync(join(externalDir, "keep.txt"))).toBe(true);

    // 3. Orphan autoStart entry (dir already gone) is cleaned up
    config.setLightAppAutoStart("orphan-app", true);
    const orphanOutcome = await service.uninstall("orphan-app", { confirmed: true });
    expect(orphanOutcome).toMatchObject({
      uninstalled: true,
      id: "orphan-app",
      stoppedRuntime: false,
      removedDirectory: false,
      clearedAutoStart: true,
    });
    expect(config.autoStartLightAppIds()).not.toContain("orphan-app");
  });

  it("migrates v14 artifacts table to v15 (task_id + archived status) and preserves existing rows", async () => {
    const dir = tempDir("jinn-p1-migrate-v15-");
    const dbPath = join(dir, "jinn-v2.sqlite");

    // Seed a database at v14 shape (without task_id and without 'archived' in CHECK)
    const dbInit = await openJinnDatabase(dbPath);
    dbInit.close();

    const raw = createClient({ url: `file:${dbPath}` });
    try {
      await raw.executeMultiple(`
        DROP TABLE artifacts;
        CREATE TABLE artifacts (
          id TEXT PRIMARY KEY,
          run_id TEXT,
          thread_id TEXT NOT NULL,
          goal_id TEXT,
          partner_job_id TEXT,
          kind TEXT NOT NULL,
          title TEXT NOT NULL,
          location TEXT NOT NULL,
          mime_type TEXT,
          size_bytes INTEGER,
          producer TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'produced' CHECK (status IN ('produced', 'verified', 'superseded', 'missing')),
          summary TEXT NOT NULL DEFAULT '',
          created_at TEXT NOT NULL
        );
        INSERT INTO artifacts (id, run_id, thread_id, goal_id, partner_job_id, kind, title, location, producer, status, summary, created_at)
        VALUES ('art-v14', 'tel-1', 'thr-1', 'goal-1', NULL, 'file', 'legacy.md', '/tmp/legacy.md', 'boss', 'produced', 'old', '2026-12-19T00:00:00Z');
        PRAGMA user_version = 14;
      `);
    } finally {
      raw.close();
    }

    const upgraded = await openJinnDatabase(dbPath);
    try {
      const ver = Number((await upgraded.client.execute("PRAGMA user_version")).rows[0]?.user_version ?? 0);
      expect(ver).toBe(LATEST_VERSION);
      expect(LATEST_VERSION).toBeGreaterThanOrEqual(15);

      const repo = new ArtifactRepository(upgraded.client);
      const legacy = await repo.get("art-v14");
      expect(legacy).toMatchObject({ id: "art-v14", title: "legacy.md", taskId: null, status: "produced" });

      const archived = await repo.updateStatus("art-v14", "archived");
      expect(archived?.status).toBe("archived");

      const withTask = await repo.record({
        threadId: "thr-1",
        goalId: "goal-1",
        taskId: "tsk-1",
        runId: "tel-2",
        kind: "file",
        title: "v15.md",
        location: "/tmp/v15.md",
        producer: "boss",
        status: "produced",
      });
      expect(withTask.taskId).toBe("tsk-1");
      const filtered = await repo.listPage({ taskId: "tsk-1" });
      expect(filtered.total).toBe(1);
      expect(filtered.items[0]?.id).toBe(withTask.id);
    } finally {
      upgraded.close();
    }
  });

  it("captures edit-tool deliverables with taskId/runId via commercialWiring and clears artifacts.task_id on task delete", async () => {
    const root = tempDir("jinn-p1-edit-capture-");
    const paths = resolveJinnPaths({ homeDir: join(root, "home"), userDataDir: join(root, "ud") });
    const ws = join(root, "workspace");
    mkdirSync(ws, { recursive: true });
    const editedFile = join(ws, "notes.md");
    writeFileSync(editedFile, "# updated content\n");

    const db = await openJinnDatabase(":memory:");
    const configStore = new ConfigStore(paths);
    configStore.ensureInitialized([]);
    const repos = new JinnRepositories(db.client);
    const artifactRepo = new ArtifactRepository(db.client);
    const artifactService = new ArtifactService(artifactRepo);
    const domainChanges = new DomainChanges();

    let capturedFactory: TurnObserverFactory | undefined;
    const fakeSessionHost = {
      setTurnObserverFactory: (factory: TurnObserverFactory | undefined) => {
        capturedFactory = factory;
      },
      emitEvent: () => undefined,
      createThread: async () => {
        throw new Error("unused");
      },
      acceptMessage: async () => {
        throw new Error("unused");
      },
    };
    const fakeExtManager = {
      listSkills: () => [],
      onReload: () => () => undefined,
    };

    const wiring = createCommercialWiring({
      db: db.client,
      paths,
      configStore,
      repos,
      sessionHost: fakeSessionHost as never,
      extensionManager: fakeExtManager as never,
      domainChanges,
      memoryService: { onChanged: () => () => undefined } as never,
      artifactService,
      notify: () => undefined,
    });

    try {
      expect(capturedFactory).toBeDefined();
      const thread = await repos.upsertThread({
        id: "thr-edit-1",
        title: "编辑产物对话",
        partnerId: "boss",
        goalId: "goal-edit-1",
        workspacePath: ws,
        workspacePaths: [ws],
        piSessionPath: join(paths.sessionsDir, "thr-edit-1.jsonl"),
        state: "idle",
        pinned: false,
        updatedAt: "2026-12-20T00:00:00.000Z",
      });
      const task = await wiring.taskService.upsertTask({
        title: "修改说明文档",
        goalId: "goal-edit-1",
        threadId: thread.id,
      });

      const observers = capturedFactory!(
        { cwd: ws, session: {} as never, running: true, lastUsedAt: Date.now() } as never,
        "turn-edit-1",
        {
          thread,
          modelId: "anthropic/claude",
          triggerSource: "user",
          startContextTokens: 100,
          goalId: "goal-edit-1",
          text: "修改 notes.md",
          images: undefined,
        },
      );

      for (const obs of observers) await obs.onStart?.();
      // Attach the task to the active run just as task_manage(status="running") does mid-turn.
      expect(await wiring.runLifecycle.attachTaskToActiveRun(thread.id, task.id)).toBe(true);

      // Simulate Pi edit tool start + end
      for (const obs of observers) {
        obs.onEvent?.(
          { type: "tool_execution_start", toolCallId: "call-edit-1", toolName: "edit", args: { path: "notes.md" } } as never,
          {} as never,
          () => undefined,
        );
        obs.onEvent?.(
          { type: "tool_execution_end", toolCallId: "call-edit-1", toolName: "edit", isError: false, result: {} } as never,
          {} as never,
          () => undefined,
        );
      }

      const telemetry = {
        threadId: thread.id,
        partnerId: "boss",
        triggerSource: "user" as const,
        modelId: "anthropic/claude",
        startContextTokens: 100,
        totalInputTokens: 200,
        totalOutputTokens: 50,
        toolCalls: 1,
        toolErrors: 0,
        errorBreakdownJson: "{}",
        status: "completed" as const,
        durationMs: 120,
      };
      for (const obs of observers) {
        await obs.onFinish?.(telemetry, { status: "completed" });
      }

      const byTask = await artifactRepo.listPage({ taskId: task.id });
      expect(byTask.total).toBe(1);
      expect(byTask.items[0]).toMatchObject({
        title: "notes.md",
        taskId: task.id,
        goalId: "goal-edit-1",
        summary: "会话编辑文件",
        status: "produced",
      });
      expect(byTask.items[0]?.runId).toMatch(/^tel-/);

      // Deleting the task clears artifacts.task_id while preserving the artifact row.
      await wiring.taskService.removeTask(task.id, { confirmed: true });
      const surviving = await artifactRepo.get(byTask.items[0]!.id);
      expect(surviving).not.toBeNull();
      expect(surviving?.taskId).toBeNull();
    } finally {
      wiring.disposeMemorySearch();
      db.close();
    }
  });

  it("ResourceResolver aggregates runs & artifacts on taskDetail and task & run on artifactDetail", async () => {
    const dir = tempDir("jinn-p1-detail-agg-");
    const reportPath = join(dir, "summary.md");
    writeFileSync(reportPath, "# summary\n");
    const db = await openJinnDatabase(":memory:");
    try {
      const repos = new JinnRepositories(db.client);
      const taskRepo = new TaskRepository(db.client);
      const artifactRepo = new ArtifactRepository(db.client);
      const runs = new RunLifecycleRepository(db.client);
      const paths = resolveJinnPaths({ homeDir: join(dir, "home"), userDataDir: join(dir, "ud") });
      const now = "2026-12-20T00:00:00.000Z";

      await repos.upsertThread({
        id: "thr-agg",
        title: "聚合测试对话",
        partnerId: "boss",
        goalId: "goal-agg",
        workspacePath: dir,
        workspacePaths: [dir],
        piSessionPath: join(paths.sessionsDir, "thr-agg.jsonl"),
        state: "idle",
        pinned: false,
        updatedAt: now,
      });
      await repos.upsertGoal({
        id: "goal-agg",
        title: "聚合目标",
        objective: "obj",
        successCriteria: "crit",
        boundaries: "",
        stage: "执行中",
        status: "active",
        workspacePath: dir,
        threadId: "thr-agg",
        assets: [],
        definitionSources: {},
      });
      const task = await taskRepo.upsert({
        title: "产出总结报告",
        goalId: "goal-agg",
        threadId: "thr-agg",
      });
      const run = await runs.startRun({
        threadId: "thr-agg",
        partnerId: "boss",
        triggerSource: "user",
        modelId: "anthropic/claude",
        startContextTokens: 50,
        goalId: "goal-agg",
        taskId: task.id,
      });
      await runs.finishRun(run.id, {
        threadId: "thr-agg",
        partnerId: "boss",
        triggerSource: "user",
        modelId: "anthropic/claude",
        startContextTokens: 50,
        totalInputTokens: 100,
        totalOutputTokens: 30,
        toolCalls: 1,
        toolErrors: 0,
        errorBreakdownJson: "{}",
        status: "completed",
        durationMs: 250,
        lastStepSummary: "write 已完成",
      });

      const artifact = await artifactRepo.record({
        threadId: "thr-agg",
        goalId: "goal-agg",
        taskId: task.id,
        runId: run.id,
        kind: "report",
        title: "summary.md",
        location: reportPath,
        producer: "boss",
        status: "verified",
      });
      const orphanedArtifact = await artifactRepo.record({
        threadId: "thr-agg",
        taskId: "tsk-missing",
        runId: "tel-missing",
        kind: "file",
        title: "orphan.md",
        location: reportPath,
        producer: "boss",
        status: "archived",
      });

      const resolver = new ResourceResolver({
        repos,
        tasks: taskRepo,
        artifacts: artifactRepo,
        configStore: {} as never,
        memoryService: {} as never,
        extensionManager: {} as never,
        providerManager: {} as never,
        partnerManager: {} as never,
        approvalService: {} as never,
        attachmentService: {} as never,
        paths,
        shell: { openPath: async () => "", openExternal: async () => undefined, showItemInFolder: () => undefined },
      });

      const taskDetail = await resolver.taskDetail(task.id);
      expect(taskDetail?.artifactsTotal).toBe(1);
      expect(taskDetail?.artifacts[0]).toMatchObject({ id: artifact.id, title: "summary.md", status: "verified" });
      expect(taskDetail?.runsTotal).toBe(1);
      expect(taskDetail?.runs[0]).toMatchObject({ id: run.id, status: "completed", lastStepSummary: "write 已完成" });

      const artDetail = await resolver.artifactDetail(artifact.id);
      expect(artDetail).toMatchObject({
        task: { id: task.id, title: "产出总结报告" },
        taskMissing: false,
        run: { id: run.id, status: "completed", modelId: "anthropic/claude" },
        runMissing: false,
      });

      const orphanDetail = await resolver.artifactDetail(orphanedArtifact.id);
      expect(orphanDetail).toMatchObject({
        task: null,
        taskMissing: true,
        run: null,
        runMissing: true,
      });
    } finally {
      db.close();
    }
  });
});
