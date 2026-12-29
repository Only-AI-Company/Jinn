import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { TaskService } from "../src/main/domain/taskService";
import {
  archiveKnowledge,
  listArchivedKnowledge,
  restoreArchivedKnowledge,
  scanKnowledge,
} from "../src/main/memory/knowledgeLibrary";
import { createSessionToolPolicy } from "../src/main/pi/toolPolicy";
import { ArtifactRepository } from "../src/main/storage/artifactRepository";
import { openJinnDatabase } from "../src/main/storage/database";
import { JinnRepositories } from "../src/main/storage/repositories";
import { TaskRepository } from "../src/main/storage/taskRepository";
import { bootLiveHost, type LiveHostRig } from "./helpers/liveHost";

const cleanupDirs: string[] = [];
let rig: LiveHostRig | null = null;

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

afterEach(async () => {
  if (rig) {
    await rig.close();
    rig = null;
  }
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("Phase 1 P1: Goal deletion integrity, Task completedBy preservation, and Knowledge archive restore", () => {
  it("deleteGoal transactionally clears rhythms, threads, tasks, and artifacts goal_id references", async () => {
    const db = await openJinnDatabase(":memory:");
    try {
      const repos = new JinnRepositories(db.client);
      const taskRepo = new TaskRepository(db.client);
      const artifactRepo = new ArtifactRepository(db.client);
      const now = "2026-12-20T00:00:00.000Z";

      await repos.upsertThread({
        id: "thr-g1",
        title: "目标对话",
        partnerId: "boss",
        goalId: "goal-del-refs",
        workspacePath: null,
        workspacePaths: [],
        piSessionPath: "/tmp/thr-g1.jsonl",
        state: "idle",
        pinned: false,
        updatedAt: now,
      });
      await repos.upsertGoal({
        id: "goal-del-refs",
        title: "待删除目标",
        objective: "obj",
        successCriteria: "crit",
        boundaries: "",
        stage: "执行中",
        status: "active",
        workspacePath: null,
        threadId: "thr-g1",
        assets: [],
        definitionSources: {},
      });
      await repos.upsertRhythm({
        id: "rhy-g1",
        goalId: "goal-del-refs",
        partnerId: "boss",
        title: "目标巡检",
        cronExpr: "0 9 * * *",
        prompt: "check",
        enabled: true,
        lastRunAt: null,
        nextRunAt: null,
        consecutiveFailures: 0,
        lastError: null,
        dedupeKey: "rhy-g1",
      });
      const task = await taskRepo.upsert({
        title: "目标关联任务",
        goalId: "goal-del-refs",
        threadId: "thr-g1",
      });
      const artifact = await artifactRepo.record({
        threadId: "thr-g1",
        goalId: "goal-del-refs",
        kind: "file",
        title: "report.md",
        location: "/tmp/report.md",
        producer: "boss",
      });

      expect(await repos.deleteGoal("goal-del-refs")).toBe(true);
      expect(await repos.getGoal("goal-del-refs")).toBeNull();
      expect((await repos.getThread("thr-g1"))?.goalId).toBeNull();
      expect((await repos.getRhythm("rhy-g1"))?.goalId).toBeNull();

      // Tasks and artifacts remain intact with goalId cleared (no dangling reference).
      const afterTask = await taskRepo.get(task.id);
      expect(afterTask).not.toBeNull();
      expect(afterTask?.goalId).toBeNull();

      const afterArtifact = await artifactRepo.get(artifact.id);
      expect(afterArtifact).not.toBeNull();
      expect(afterArtifact?.goalId).toBeNull();
    } finally {
      db.close();
    }
  });

  it("editing an already-completed Task preserves original completedBy, completedAt, and completionNote", async () => {
    const db = await openJinnDatabase(":memory:");
    try {
      const taskRepo = new TaskRepository(db.client);
      const service = new TaskService(taskRepo);

      const created = await service.upsertTask({ title: "核验接口", status: "pending" }, "user");
      const agentDone = await service.upsertTask(
        { id: created.id, status: "done", completionNote: "自动化验证通过" },
        "agent",
      );
      expect(agentDone.completedBy).toBe("agent");
      expect(agentDone.completedAt).toBeTruthy();
      expect(agentDone.completionNote).toBe("自动化验证通过");

      // Ordinary UI edit (IPC always passes actor="user") must NOT overwrite completedBy="agent".
      const userEdited = await service.upsertTask(
        { id: created.id, title: "核验接口（补充标题）", description: "补充备注" },
        "user",
      );
      expect(userEdited.status).toBe("done");
      expect(userEdited.completedBy).toBe("agent");
      expect(userEdited.completedAt).toBe(agentDone.completedAt);
      expect(userEdited.completionNote).toBe("自动化验证通过");

      // Autonomous run completion ("run") is also preserved across user edits.
      const runTask = await service.upsertTask(
        { title: "自主任务", status: "done", completionNote: "独立校准通过" },
        "run",
      );
      const runEdited = await service.upsertTask(
        { id: runTask.id, status: "done", priority: 1 },
        "user",
      );
      expect(runEdited.completedBy).toBe("run");

      // Reopening clears completion metadata, and re-completing by user records "user".
      const reopened = await service.upsertTask({ id: created.id, status: "pending" }, "user");
      expect(reopened.completedBy).toBeNull();
      expect(reopened.completedAt).toBeNull();
      expect(reopened.completionNote).toBeNull();

      const reDone = await service.upsertTask({ id: created.id, status: "done" }, "user");
      expect(reDone.completedBy).toBe("user");
      expect(reDone.completedAt).toBeTruthy();
    } finally {
      db.close();
    }
  });

  it("Knowledge supports listing archived documents, restoring safely with conflict/boundary checks, and HostBridge gating", async () => {
    const root = tempDir("jinn-p1-knowledge-archive-");
    const library = join(root, "library");
    const outside = join(root, "outside.md");
    mkdirSync(join(library, "guides"), { recursive: true });
    const docPath = join(library, "guides", "runbook.md");
    writeFileSync(docPath, "# 运维手册\n\n步骤一：检查健康接口。\n");
    writeFileSync(outside, "outside secret");

    // 1. Archive and enumerate via listArchivedKnowledge.
    const archived = archiveKnowledge([library], { ref: "file:" + docPath });
    expect(existsSync(docPath)).toBe(false);
    expect(existsSync(archived.archivedToPath)).toBe(true);

    // Plant a symlink inside .archive to confirm it is omitted and refused on restore.
    const evilLink = join(library, ".archive", "2026-12-20T00-00-00-000Z", "evil.md");
    mkdirSync(join(library, ".archive", "2026-12-20T00-00-00-000Z"), { recursive: true });
    symlinkSync(outside, evilLink);

    const listed = listArchivedKnowledge([library]);
    expect(listed.items).toHaveLength(1);
    expect(listed.items[0]).toMatchObject({
      archivePath: archived.archivedToPath,
      originalRelativePath: "guides/runbook.md",
      originalRef: "file:" + docPath,
      format: "markdown",
    });
    expect(listed.omitted).toBeGreaterThanOrEqual(1);

    // 2. Refuse symlink and out-of-archive paths.
    expect(() => restoreArchivedKnowledge([library], { archivePath: evilLink })).toThrow(/符号链接/);
    expect(() => restoreArchivedKnowledge([library], { archivePath: outside })).toThrow(/\.archive/);

    // 3. Conflict protection when a file already exists at the original path.
    writeFileSync(docPath, "# 新版本占位\n");
    expect(() =>
      restoreArchivedKnowledge([library], { archivePath: archived.archivedToPath }),
    ).toThrow(/已存在同名知识文档/);
    expect(existsSync(archived.archivedToPath)).toBe(true);

    // Restoring to an alternate relative path leaves the existing file untouched.
    const restoredAlt = restoreArchivedKnowledge([library], {
      archivePath: archived.archivedToPath,
      targetRelativePath: "guides/runbook-restored.md",
    });
    expect(restoredAlt.title).toBe("guides/runbook-restored.md");
    expect(readFileSync(restoredAlt.path, "utf8")).toContain("检查健康接口");
    expect(readFileSync(docPath, "utf8")).toContain("新版本占位");
    expect(existsSync(archived.archivedToPath)).toBe(false);

    // 4. Archive again and test end-to-end HostBridge listArchivedKnowledge / restoreArchivedKnowledge + worker gating.
    rig = await bootLiveHost();
    rig.configStore.updateConfig({ knowledgeRoots: [library] });
    const thread = await rig.sessionHost.createThread({ title: "知识归档恢复测试" });
    const bossPolicy = createSessionToolPolicy({ role: "boss", interactive: true, hasWorkspace: true });
    const workerPolicy = createSessionToolPolicy({ role: "worker", interactive: false, hasWorkspace: true });
    const sessionThreads = (rig.sessionHost as unknown as {
      sessionThreads: {
        register: (
          sessionId: string,
          threadId: string,
          sessionFile?: string | null,
          roots?: readonly string[],
          access?: {
            role: "boss" | "worker";
            interactive: boolean;
            canReadPromptContext: boolean;
            isToolAllowed: (name: string) => boolean;
          },
        ) => void;
      };
    }).sessionThreads;

    sessionThreads.register("ses-boss-k", thread.id, thread.piSessionPath, [rig.paths.homeDir], {
      role: "boss",
      interactive: true,
      canReadPromptContext: true,
      isToolAllowed: bossPolicy.isAllowed,
    });
    sessionThreads.register("ses-worker-k", thread.id, undefined, [rig.paths.homeDir], {
      role: "worker",
      interactive: false,
      canReadPromptContext: false,
      isToolAllowed: workerPolicy.isAllowed,
    });

    const bossScope = { sessionId: "ses-boss-k" };
    const workerScope = { sessionId: "ses-worker-k" };

    const archived2 = await rig.bridge.memory.archiveKnowledge!(bossScope, { ref: restoredAlt.ref });
    expect(scanKnowledge([library]).documents.some((d) => d.ref === restoredAlt.ref)).toBe(false);

    // Worker cannot list or restore archived knowledge.
    await expect(rig.bridge.memory.listArchivedKnowledge!(workerScope)).rejects.toThrow(/授权/);
    await expect(
      rig.bridge.memory.restoreArchivedKnowledge!(workerScope, { archivePath: archived2.archivedToPath }),
    ).rejects.toThrow(/授权/);

    const page = await rig.bridge.memory.listArchivedKnowledge!(bossScope, 0, undefined, 20);
    expect(page.total).toBe(1);
    expect(page.items[0]?.archivePath).toBe(archived2.archivedToPath);

    const restored2 = await rig.bridge.memory.restoreArchivedKnowledge!(bossScope, {
      archivePath: archived2.archivedToPath,
    });
    expect(restored2.ref).toBe(restoredAlt.ref);
    expect(scanKnowledge([library]).documents.some((d) => d.ref === restoredAlt.ref)).toBe(true);
    expect((await rig.bridge.memory.listArchivedKnowledge!(bossScope)).total).toBe(0);
  }, 20_000);
});
