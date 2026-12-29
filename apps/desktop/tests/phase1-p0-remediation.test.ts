import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { afterEach, describe, expect, it } from "vitest";
import {
  applyPendingBackupRestore,
  exportBackupArchive,
  inspectBackupArchive,
  prepareBackupRestore,
  readBackupRestoreStatus,
} from "../src/main/backup/backupArchive";
import { TaskService } from "../src/main/domain/taskService";
import { collectCrossSourceRecords } from "../src/main/memory/crossSourceRecords";
import { MemorySearchIndex } from "../src/main/memory/memorySearchIndex";
import { ProviderManager } from "../src/main/providers/providerManager";
import { CredentialVault, type VaultKeyProtector } from "../src/main/storage/credentialVault";
import { openJinnDatabase } from "../src/main/storage/database";
import { resolveJinnPaths } from "../src/main/storage/paths";
import { JinnRepositories } from "../src/main/storage/repositories";
import { RunLifecycleRepository } from "../src/main/storage/runLifecycleRepository";
import { TaskRepository } from "../src/main/storage/taskRepository";
import { VaultCredentialStore } from "../src/main/storage/vaultCredentialStore";
import { WorkspaceStore } from "../src/main/storage/workspaceStore";

const memoryProtector: VaultKeyProtector = {
  async wrap(dek) {
    return Buffer.from(dek);
  },
  async unwrap(wrapped) {
    return Buffer.from(wrapped);
  },
};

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

describe("Phase 1 P0 remediation regressions", () => {
  it("P0-1: setModelAcceptsImage preserves reasoning and cost on all built-in provider models", async () => {
    const userData = tempDir("jinn-p0-provider-");
    const vault = new CredentialVault(userData, memoryProtector);
    await vault.initialize({ createIfMissing: true });
    const manager = new ProviderManager(userData, vault, new VaultCredentialStore(userData, vault));
    const runtime = await manager.ensureRuntime();

    // Find a built-in provider that has at least one reasoning model with non-zero cost.
    let targetProviderId: string | null = null;
    let reasoningModelId: string | null = null;
    let originalCostInput = 0;
    let toggledModelId: string | null = null;
    for (const provider of runtime.getProviders()) {
      const models = provider.getModels();
      const reasoning = models.find((m) => m.reasoning === true && m.cost.input > 0);
      if (reasoning && models.length >= 2) {
        targetProviderId = provider.id;
        reasoningModelId = reasoning.id;
        originalCostInput = reasoning.cost.input;
        toggledModelId = models.find((m) => m.id !== reasoning.id)!.id;
        break;
      }
    }
    expect(targetProviderId).not.toBeNull();
    expect(reasoningModelId).not.toBeNull();
    expect(toggledModelId).not.toBeNull();

    await manager.setModelAcceptsImage(targetProviderId!, toggledModelId!, true);

    const updatedReasoning = runtime.getModel(targetProviderId!, reasoningModelId!);
    const updatedToggled = runtime.getModel(targetProviderId!, toggledModelId!);
    expect(updatedReasoning?.reasoning).toBe(true);
    expect(updatedReasoning?.cost.input).toBe(originalCostInput);
    expect(updatedToggled?.input).toContain("image");
  });

  it("P0-2: MemorySearchIndex and crossSourceRecords redact secrets on write and read", async () => {
    const root = tempDir("jinn-p0-search-redact-");
    const paths = resolveJinnPaths({ homeDir: join(root, "home"), userDataDir: join(root, "data") });
    mkdirSync(paths.memoryDir, { recursive: true });
    mkdirSync(paths.skillsDir, { recursive: true });

    const noteSecret = "sk-proj-secretValue1234567890abcdef";
    const taskSecret = "ghp_1234567890abcdefghijklmnopqrstuvwx";
    const legacySecret = "sk-ant-legacySecretValue1234567890abcd";

    writeFileSync(
      join(paths.memoryDir, "ops-creds.md"),
      `# 运维记录\n\n网关节点 alpha-gw 部署检查口令：token=${noteSecret}。\n`,
    );

    const db = await openJinnDatabase(paths.databaseFile);
    const indexDbPath = join(paths.userDataDir, "memory-index.sqlite");
    const index = new MemorySearchIndex({
      databaseFile: indexDbPath,
      mainMemoryFile: paths.mainMemoryFile,
      memoryDir: paths.memoryDir,
      skillsDir: paths.skillsDir,
      collectRecords: () => collectCrossSourceRecords(db.client, paths.appsDir),
    });
    try {
      const now = "2026-12-20T00:00:00.000Z";
      await db.client.execute({
        sql: `INSERT INTO tasks (id, title, description, status, priority, created_at, updated_at)
              VALUES ('tsk-sec', '排查发布脚本', ?, 'pending', 2, ?, ?)`,
        args: [`节点 beta-gw 发布检查遇到令牌 ${taskSecret} 导致鉴权失败`, now, now],
      });

      await index.syncNow();

      // Search hits never disclose raw secrets.
      const noteHits = await index.search("alpha-gw");
      expect(noteHits.length).toBeGreaterThan(0);
      expect(noteHits[0]!.snippet).not.toContain(noteSecret);
      expect(noteHits[0]!.snippet).toContain("[REDACTED");

      const taskHits = await index.search("beta-gw");
      expect(taskHits.length).toBeGreaterThan(0);
      expect(taskHits[0]!.snippet).not.toContain(taskSecret);
      expect(taskHits[0]!.snippet).toContain("[REDACTED");

      // Even the underlying FTS table on disk must not retain plaintext secrets.
      const rawClient = createClient({ url: `file:${indexDbPath}` });
      try {
        const stored = await rawClient.execute("SELECT body, tokens FROM memory_fts");
        const dumped = stored.rows.map((r) => `${String(r.body)} ${String(r.tokens)}`).join("\n");
        expect(dumped).not.toContain(noteSecret);
        expect(dumped).not.toContain(taskSecret);

        // Simulate a legacy unredacted row already sitting in memory-index.sqlite: read-side redaction still protects output.
        await rawClient.execute({
          sql: `INSERT INTO indexed_files (path, mtime_ms, size_bytes, kind, title, ref, updated_at)
                VALUES ('note:legacy', 1, 10, 'note', 'legacy-note', 'note:legacy', ?)`,
          args: [now],
        });
        await rawClient.execute({
          sql: `INSERT INTO memory_fts (rowid, body, tokens)
                SELECT id, ?, ? FROM indexed_files WHERE path = 'note:legacy'`,
          args: [`历史节点 gamma-gw 密钥 ${legacySecret}`, `gamma-gw ${legacySecret}`],
        });
      } finally {
        rawClient.close();
      }

      const legacyHits = await index.search("gamma-gw");
      expect(legacyHits.length).toBeGreaterThan(0);
      expect(legacyHits[0]!.snippet).not.toContain(legacySecret);
      expect(legacyHits[0]!.snippet).toContain("[REDACTED");
    } finally {
      index.close();
      db.close();
    }
  });

  it("P0-3: deleteThread transactionally clears dependent links and expires pending approvals", async () => {
    const db = await openJinnDatabase(":memory:");
    try {
      const repos = new JinnRepositories(db.client);
      const now = "2026-12-20T00:00:00.000Z";
      await repos.upsertThread({
        id: "thr-del-1",
        title: "待删除对话",
        partnerId: "boss",
        goalId: "goal-del-1",
        workspacePath: null,
        workspacePaths: [],
        piSessionPath: "/tmp/thr-del-1.jsonl",
        state: "idle",
        pinned: false,
        updatedAt: now,
      });
      await repos.upsertGoal({
        id: "goal-del-1",
        title: "关联目标",
        objective: "obj",
        successCriteria: "crit",
        boundaries: "",
        stage: "进行中",
        status: "active",
        workspacePath: null,
        threadId: "thr-del-1",
        assets: [],
        definitionSources: {},
      });
      await db.client.execute({
        sql: `INSERT INTO tasks (id, goal_id, title, status, priority, thread_id, created_at, updated_at)
              VALUES ('tsk-del-1', 'goal-del-1', '关联任务', 'pending', 2, 'thr-del-1', ?, ?)`,
        args: [now, now],
      });
      await repos.ingestInboxItem({
        sourceExtensionId: "test",
        externalId: "ext-1",
        title: "收件箱条目",
        parts: [{ kind: "text", text: "hi" }],
      });
      const inboxItem = (await repos.listInbox())[0]!;
      await repos.updateInboxStatus(inboxItem.id, "processed", "thr-del-1");
      await repos.upsertRhythm({
        id: "rhy-del-1",
        goalId: "goal-del-1",
        partnerId: "boss",
        title: "巡检",
        cronExpr: "0 9 * * *",
        prompt: "check",
        enabled: true,
        lastRunAt: now,
        nextRunAt: null,
        consecutiveFailures: 0,
        lastError: null,
        dedupeKey: "rhy-del-1",
        lastThreadId: "thr-del-1",
      });
      const approval = await repos.createApproval({
        threadId: "thr-del-1",
        partnerId: "boss",
        toolName: "gmail_send",
        actionSummary: "send",
        payloadJson: "{}",
        idempotencyKey: "idem-del-1",
      });

      expect(await repos.deleteThread("thr-del-1")).toBe(true);
      expect(await repos.getThread("thr-del-1")).toBeNull();

      const goal = await repos.getGoal("goal-del-1");
      expect(goal?.threadId).toBe("");

      const taskRow = (await db.client.execute({ sql: "SELECT thread_id FROM tasks WHERE id = 'tsk-del-1'", args: [] })).rows[0]!;
      expect(taskRow.thread_id).toBeNull();

      const refreshedInbox = await repos.getInboxItem(inboxItem.id);
      expect(refreshedInbox?.threadId).toBeNull();

      const rhythm = await repos.getRhythm("rhy-del-1");
      expect(rhythm?.lastThreadId).toBeNull();

      const pendingApprovals = await repos.listPendingApprovals("thr-del-1");
      expect(pendingApprovals).toHaveLength(0);
      const approvalRow = (await db.client.execute({ sql: "SELECT status FROM approvals WHERE id = ?", args: [approval.id] })).rows[0]!;
      expect(approvalRow.status).toBe("expired");
    } finally {
      db.close();
    }
  });

  it("P0-4: Task cascade delete checks descendant partner jobs atomically and restoreStatus preserves completedBy/note", async () => {
    const db = await openJinnDatabase(":memory:");
    try {
      const repos = new JinnRepositories(db.client);
      const taskRepo = new TaskRepository(db.client);
      const runs = new RunLifecycleRepository(db.client);
      const service = new TaskService(taskRepo, undefined, runs);

      const activeJob = await repos.createPartnerJob({
        parentThreadId: "thr-1",
        partnerId: "worker-1",
        runtime: "pi-session",
        prompt: "work",
        cwd: "/tmp",
        externalSessionId: null,
      });

      const root = await service.upsertTask({ title: "root" });
      const child = await service.upsertTask({ title: "child", parentTaskId: root.id });
      const grand = await service.upsertTask({
        title: "grandchild",
        parentTaskId: child.id,
        partnerJobId: activeJob.id,
      });

      // Recursive impact includes grandchild and reports canDelete=false due to grandchild's active job.
      const impact = await service.getTaskDeleteImpact(root.id);
      expect(impact?.children.map((c) => c.id)).toEqual([child.id, grand.id]);
      expect(impact?.canDelete).toBe(false);
      expect(impact?.reason).toContain(activeJob.id);

      // Cascade delete must be refused and leave the whole subtree intact.
      await expect(
        service.removeTask(root.id, { confirmed: true, cascadeChildren: true }),
      ).rejects.toThrow(/伙伴任务/);
      expect(await service.getTask(root.id)).not.toBeNull();
      expect(await service.getTask(child.id)).not.toBeNull();
      expect(await service.getTask(grand.id)).not.toBeNull();

      // Atomic removeBatch refuses if a child is missing from the batch (TOCTOU protection).
      await repos.finishPartnerJob(activeJob.id, "completed", "ok");
      await expect(taskRepo.removeBatch([root.id, child.id])).rejects.toThrow(/新增子任务/);
      expect(await service.getTask(root.id)).not.toBeNull();

      // Once settled, full subtree deletes atomically.
      expect(await service.removeTask(root.id, { confirmed: true, cascadeChildren: true })).toBe(true);
      expect(await service.getTask(root.id)).toBeNull();
      expect(await service.getTask(child.id)).toBeNull();
      expect(await service.getTask(grand.id)).toBeNull();

      // Rolling back a done task that failed to attach to an active run preserves completedBy and completionNote.
      const doneTask = await service.upsertTask(
        { title: "already done", status: "done", completionNote: "verified evidence 123" },
        "agent",
      );
      expect(doneTask.completedBy).toBe("agent");
      expect(doneTask.completionNote).toBe("verified evidence 123");

      await expect(
        service.upsertTask({ id: doneTask.id, status: "running", threadId: "thr-no-live-run" }, "user"),
      ).rejects.toThrow(/无法关联到任务/);

      const afterRollback = await service.getTask(doneTask.id);
      expect(afterRollback?.status).toBe("done");
      expect(afterRollback?.completedBy).toBe("agent");
      expect(afterRollback?.completionNote).toBe("verified evidence 123");
    } finally {
      db.close();
    }
  });

  it("P0-5: Backup rejects non-whitelisted manifest paths and auto-rolls back an interrupted apply on restart", async () => {
    const sourceHome = tempDir("jinn-p0-bkp-src-");
    const userDataDir = tempDir("jinn-p0-bkp-ud-");
    writeFileSync(join(sourceHome, "MEMORY.md"), "# 备份记忆\nnew-memory-content\n");
    writeFileSync(join(sourceHome, "config.json"), JSON.stringify({ schemaVersion: 1, theme: "dark" }));
    const sourceDbPath = join(sourceHome, "runtime-data", "jinn-v2.sqlite");
    const sourceDb = await openJinnDatabase(sourceDbPath);
    const archiveDir = join(tempDir("jinn-p0-bkp-arc-"), "snap.jinnbackup");
    try {
      await exportBackupArchive({
        homeDir: sourceHome,
        dbClient: sourceDb.client,
        appVersion: "test",
        targetDir: archiveDir,
      });
    } finally {
      sourceDb.close();
    }

    const originalManifestText = readFileSync(join(archiveDir, "manifest.json"), "utf8");
    const originalManifest = JSON.parse(originalManifestText) as {
      includedPaths: string[];
      files: Array<{ path: string; size: number; sha256: string }>;
      excluded: string[];
    };
    expect(originalManifest.excluded.join("\n")).toContain("未对数据库单元格改写脱敏");

    // 1. Non-whitelisted includedPaths is rejected.
    const badIncludedDir = tempDir("jinn-p0-bkp-bad-inc-");
    writeFileSync(
      join(badIncludedDir, "manifest.json"),
      JSON.stringify({ ...originalManifest, includedPaths: [...originalManifest.includedPaths, "evil-dir"] }),
    );
    const badIncInspect = await inspectBackupArchive(badIncludedDir);
    expect(badIncInspect.ok).toBe(false);
    expect(badIncInspect.issues.join(" ")).toMatch(/白名单/);

    // 2. Non-whitelisted files[*].path is rejected.
    const badFileDir = tempDir("jinn-p0-bkp-bad-file-");
    writeFileSync(
      join(badFileDir, "manifest.json"),
      JSON.stringify({
        ...originalManifest,
        files: [...originalManifest.files, { path: "vault/secret.enc", size: 1, sha256: "a".repeat(64) }],
      }),
    );
    const badFileInspect = await inspectBackupArchive(badFileDir);
    expect(badFileInspect.ok).toBe(false);
    expect(badFileInspect.issues.join(" ")).toMatch(/白名单/);

    // 3. Simulate a crash midway through applyPendingBackupRestore (after live MEMORY.md was moved out and partial staged file moved in).
    const targetHome = tempDir("jinn-p0-bkp-target-");
    const targetDbPath = join(targetHome, "runtime-data", "jinn-v2.sqlite");
    writeFileSync(join(targetHome, "MEMORY.md"), "# 恢复前记忆\noriginal-live-memory\n");
    const targetDb = await openJinnDatabase(targetDbPath);
    targetDb.close();

    await prepareBackupRestore({
      archiveDir,
      stagingRootDir: userDataDir,
      userDataDir,
      rollbackArchivePath: null,
    });

    const markerFile = join(userDataDir, "restore-pending.json");
    const marker = JSON.parse(readFileSync(markerFile, "utf8")) as {
      stageDir: string;
      stagedHomeDir: string;
      phase?: string;
      rollbackDir?: string | null;
      movedOut?: string[];
      movedIn?: string[];
    };
    const crashRollbackDir = join(userDataDir, "restore-rollback", "crash-test");
    mkdirSync(join(crashRollbackDir, "home"), { recursive: true });
    mkdirSync(join(crashRollbackDir, "database"), { recursive: true });
    // Simulate: MEMORY.md was moved to rollbackDir, staged MEMORY.md was moved into targetHome, then process crashed.
    renameSync(join(targetHome, "MEMORY.md"), join(crashRollbackDir, "home", "MEMORY.md"));
    renameSync(join(marker.stagedHomeDir, "MEMORY.md"), join(targetHome, "MEMORY.md"));
    writeFileSync(
      markerFile,
      JSON.stringify(
        {
          ...marker,
          phase: "applying",
          rollbackDir: crashRollbackDir,
          movedOut: ["home:MEMORY.md"],
          movedIn: ["home:MEMORY.md"],
        },
        null,
        2,
      ),
    );

    const recovered = await applyPendingBackupRestore({
      homeDir: targetHome,
      databaseFile: targetDbPath,
      userDataDir,
    });
    expect(recovered?.ok).toBe(false);
    expect(recovered?.error).toContain("自动回滚");
    expect(readFileSync(join(targetHome, "MEMORY.md"), "utf8")).toContain("original-live-memory");
    expect(readBackupRestoreStatus(userDataDir).pending).toBeNull();
    expect(existsSync(marker.stageDir)).toBe(false);
  });

  it("P0-6: WorkspaceStore.touchRecent skips redundant disk writes when top directory is unchanged", () => {
    const home = tempDir("jinn-p0-ws-");
    const dirA = join(home, "a");
    mkdirSync(dirA);
    const file = join(home, "workspaces.json");
    const store = new WorkspaceStore(file);

    store.touchRecent(dirA);
    const statBefore = statSync(file);
    const next = store.touchRecent(dirA);
    const statAfter = statSync(file);

    expect(next.recent).toHaveLength(1);
    expect(statAfter.ino).toBe(statBefore.ino);
    expect(statAfter.mtimeMs).toBe(statBefore.mtimeMs);
  });
});
