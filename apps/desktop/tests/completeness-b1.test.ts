import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { afterEach, describe, expect, it } from "vitest";
import { ConfigStore } from "../src/main/storage/configStore";
import { resolveJinnPaths } from "../src/main/storage/paths";
import { openJinnDatabase } from "../src/main/storage/database";
import { JinnRepositories } from "../src/main/storage/repositories";
import { TaskRepository } from "../src/main/storage/taskRepository";
import { TaskService } from "../src/main/domain/taskService";
import { RunLifecycleRepository } from "../src/main/storage/runLifecycleRepository";
import { ArtifactRepository } from "../src/main/storage/artifactRepository";
import { ApprovalService } from "../src/main/safety/approvalService";
import { applyPendingBackupRestore, exportBackupArchive, inspectBackupArchive, prepareBackupRestore, readBackupRestoreStatus } from "../src/main/backup/backupArchive";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function temp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}
function skillStore(): { store: ConfigStore; homeDir: string; userDataDir: string } {
  const homeDir = temp("jinn-b1-home-");
  const userDataDir = temp("jinn-b1-ud-");
  const store = new ConfigStore(resolveJinnPaths({ homeDir, userDataDir }));
  store.ensureInitialized();
  return { store, homeDir, userDataDir };
}

describe("B1 · C04/C05 skill creation, update, delete boundaries", () => {
  it("create refuses duplicate/case/slug collisions without touching the original, and validates frontmatter identity", () => {
    const { store, homeDir } = skillStore();
    const first = store.saveSkill("same-name", "---\nname: same-name\ndescription: 原技能\ncustom-key: keep\n---\n\nOriginal body");
    expect(readFileSync(first, "utf8")).toContain("Original body");
    expect(() => store.saveSkill("same-name", "SECOND BODY")).toThrow(/未覆盖|已存在/);
    expect(() => store.saveSkill("Same-Name", "SECOND BODY")).toThrow(/未覆盖|已存在/);
    expect(readFileSync(first, "utf8")).toContain("Original body");
    expect(readFileSync(first, "utf8")).not.toContain("SECOND BODY");
    expect(() => store.saveSkill("other", "---\nname: different\ndescription: x\n---\n\nbody")).toThrow(/不一致/);
    expect(existsSync(join(homeDir, ".jinn", "skills", "other"))).toBe(false);
    // Different raw names normalizing to the same slug also collide.
    store.saveSkill("SEO Coach!", "body one");
    expect(() => store.saveSkill("seo-coach", "body two")).toThrow(/未覆盖|已存在/);
  });

  it("update requires the current revision, preserves custom frontmatter, and rejects symlink escape", () => {
    const { store, homeDir } = skillStore();
    const file = store.saveSkill("rev-skill", "---\nname: rev-skill\ndescription: desc\ndisable-model-invocation: true\ncustom: value\n---\n\nBody 1");
    const doc = store.readSkillFile(file, { allowedRoots: [store.getPaths().skillsDir] });
    expect(doc.revision).toBeTruthy();
    const updated = store.updateSkillFile(file, "Body 2", { revision: doc.revision });
    const nextDoc = store.readSkillFile(updated, { allowedRoots: [store.getPaths().skillsDir] });
    expect(nextDoc.content).toContain("Body 2");
    expect(nextDoc.content).toContain("disable-model-invocation: true");
    expect(nextDoc.content).toContain("custom: value");
    expect(() => store.updateSkillFile(file, "Stale overwrite", { revision: doc.revision })).toThrow(/已被其他操作/);
    expect(store.readSkillFile(file, { allowedRoots: [store.getPaths().skillsDir] }).content).toContain("Body 2");

    // Symlink inside skills/ pointing outside must not be read/updated/deleted.
    const outside = temp("jinn-b1-outside-");
    mkdirSync(join(outside, "victim"), { recursive: true });
    writeFileSync(join(outside, "victim", "SKILL.md"), "---\nname: victim\ndescription: x\n---\noutside");
    const skillsDir = store.getPaths().skillsDir;
    symlinkSync(join(outside, "victim"), join(skillsDir, "linked"));
    expect(() => store.readSkillFile(join(skillsDir, "linked", "SKILL.md"))).toThrow();
    expect(() => store.updateSkillFile(join(skillsDir, "linked", "SKILL.md"), "hack")).toThrow();
  });

  it("delete moves the whole personal skill directory to trash, counts resources and can restore; external paths refused", () => {
    const { store, homeDir } = skillStore();
    const file = store.saveSkill("resource-skill", "# Body");
    const baseDir = join(store.getPaths().skillsDir, "resource-skill");
    mkdirSync(join(baseDir, "references"), { recursive: true });
    mkdirSync(join(baseDir, "scripts"), { recursive: true });
    writeFileSync(join(baseDir, "references", "guide.md"), "guide");
    writeFileSync(join(baseDir, "scripts", "run.sh"), "echo hi\n");
    writeFileSync(join(baseDir, ".env"), "TOKEN=secret\n");
    const outside = temp("jinn-b1-link-target-");
    writeFileSync(join(outside, "notes.txt"), "do not read");
    symlinkSync(outside, join(baseDir, "linked-outside"));

    const impact = store.skillDeleteImpact(file);
    expect(impact).toMatchObject({ editable: true, canDelete: true, files: 4, resources: 3, linksSkipped: 1 });

    // Resource reader refuses traversal, symlink escape and secret-shaped files.
    expect(() => store.readSkillResource(baseDir, "../escape.md")).toThrow();
    expect(() => store.readSkillResource(baseDir, "linked-outside/notes.txt")).toThrow(/符号链接/);
    expect(() => store.readSkillResource(baseDir, ".env")).toThrow(/凭据|密钥/);
    expect(store.readSkillResource(baseDir, "references/guide.md")).toMatchObject({ kind: "text", text: "guide" });

    const outcome = store.trashSkill(file);
    expect(outcome.trashed).toBe(true);
    expect(outcome.trashPath).toBeTruthy();
    expect(existsSync(baseDir)).toBe(false);
    expect(existsSync(outcome.trashPath!)).toBe(true);
    expect(existsSync(join(outcome.trashPath!, "references", "guide.md"))).toBe(true);
    const restored = store.restoreTrashedSkill(outcome.trashPath!);
    expect(restored).toBe(file);
    expect(readFileSync(join(baseDir, "scripts", "run.sh"), "utf8")).toContain("echo hi");
    expect(() => store.restoreTrashedSkill(join(outside, "evil"))).toThrow();

    const externalDir = temp("jinn-b1-external-");
    const externalFile = join(externalDir, "SKILL.md");
    writeFileSync(externalFile, "---\nname: ext\ndescription: x\n---\nbody");
    expect(() => store.readSkillFile(externalFile)).toThrow();
    expect(() => store.updateSkillFile(externalFile, "hack")).toThrow();
    expect(() => store.trashSkill(externalFile)).toThrow();
    expect(store.skillDeleteImpact(externalFile).canDelete).toBe(false);
  });
});

describe("B1 · C08 task lifecycle protection and deletion impact", () => {
  it("blocks completing/deleting a task held by a live run; records completion actor; protects references", async () => {
    const db = await openJinnDatabase(":memory:");
    try {
      const repos = new JinnRepositories(db.client);
      const runs = new RunLifecycleRepository(db.client);
      const service = new TaskService(new TaskRepository(db.client), undefined, runs);
      await runs.startRun({ threadId: "thr", partnerId: "boss", triggerSource: "user", modelId: "m", startContextTokens: 0 });
      const task = await service.upsertTask({ title: "running work", status: "running", threadId: "thr" }, "agent");
      await expect(service.upsertTask({ id: task.id, status: "done" })).rejects.toThrow(/执行中/);
      await expect(service.removeTask(task.id, { confirmed: true })).rejects.toThrow(/执行持有/);
      // Progress/blocked checkpoint while held is allowed.
      const blocked = await service.upsertTask({ id: task.id, status: "blocked", blockedReason: "等确认" }, "agent");
      expect(blocked.status).toBe("blocked");
      await expect(service.upsertTask({ id: task.id, status: "done" })).rejects.toThrow(/执行持有/);

      const simple = await service.upsertTask({ title: "manual work", status: "pending" });
      const done = await service.upsertTask({ id: simple.id, status: "done", progressSummary: "verified" }, "user");
      expect(done.completedBy).toBe("user");
      const agentDone = await service.upsertTask({ title: "agent work", status: "waiting" }, "user");
      const byAgent = await service.upsertTask({ id: agentDone.id, status: "done" }, "agent");
      expect(byAgent.completedBy).toBe("agent");
      const reopened = await service.upsertTask({ id: byAgent.id, status: "pending" });
      expect(reopened.completedAt).toBeNull();
      expect(reopened.completedBy).toBeNull();

      const parent = await service.upsertTask({ title: "parent" });
      const child = await service.upsertTask({ title: "child", parentTaskId: parent.id });
      const impact = await service.getTaskDeleteImpact(parent.id);
      expect(impact?.children.map((item) => item.id)).toEqual([child.id]);
      await expect(service.removeTask(parent.id, { confirmed: true })).rejects.toThrow(/子任务/);
      expect(await service.removeTask(parent.id, { confirmed: true, cascadeChildren: true })).toBe(true);
      expect(await service.getTask(parent.id)).toBeNull();
      expect(await service.getTask(child.id)).toBeNull();

      const linked = await repos.createPartnerJob({
        parentThreadId: "thr", partnerId: "boss", runtime: "pi-session", prompt: "do", cwd: "/tmp",
        externalSessionId: null,
      });
      const jobTask = await service.upsertTask({ title: "job task", partnerJobId: linked.id });
      await expect(service.removeTask(jobTask.id, { confirmed: true })).rejects.toThrow(/伙伴任务/);
      await repos.finishPartnerJob(linked.id, "completed", "done");
      expect(await service.removeTask(jobTask.id, { confirmed: true })).toBe(true);
    } finally {
      db.close();
    }
  });
});

describe("B1 · C10 task and artifact keyset pagination with totals", () => {
  it("traverses more than 300 tasks and artifacts with no duplicates or gaps, search and goal filters", async () => {
    const db = await openJinnDatabase(":memory:");
    try {
      const tasks = new TaskService(new TaskRepository(db.client));
      for (let i = 0; i < 305; i += 1) {
        await tasks.upsertTask({ title: `task-${String(i).padStart(3, "0")}`, goalId: i % 5 === 0 ? "goal-x" : "goal-y", priority: (i % 3) + 1 });
      }
      const seen = new Set<string>();
      let cursor: string | null = null;
      let total = 0;
      let pages = 0;
      for (;;) {
        const page = await tasks.listTasksPage({ limit: 70, cursor });
        total = page.total;
        pages += 1;
        for (const item of page.items) {
          expect(seen.has(item.id)).toBe(false);
          seen.add(item.id);
        }
        if (!page.hasMore) break;
        cursor = page.nextCursor;
      }
      expect(total).toBe(305);
      expect(seen.size).toBe(305);
      expect(pages).toBe(5);
      expect((await tasks.listTasksPage({ goalId: "goal-x", limit: 10 })).total).toBe(61);
      const found = await tasks.listTasksPage({ search: "task-204", limit: 10 });
      expect(found.total).toBe(1);
      expect(found.items[0]?.title).toBe("task-204");
      // Concurrent insert after first page does not duplicate the cursor walk.
      const first = await tasks.listTasksPage({ limit: 50 });
      await tasks.upsertTask({ title: "brand new task" });
      const second = await tasks.listTasksPage({ limit: 50, cursor: first.nextCursor });
      expect(second.items.some((item) => first.items.some((old) => old.id === item.id))).toBe(false);
      expect(second.total).toBe(306);

      const artifacts = new ArtifactRepository(db.client);
      for (let i = 0; i < 305; i += 1) {
        await artifacts.record({
          threadId: "thr", goalId: i % 5 === 0 ? "goal-x" : null, kind: "file",
          title: `artifact-${String(i).padStart(3, "0")}`, location: `/tmp/a-${i}.txt`, producer: "boss",
        });
      }
      const artifactSeen = new Set<string>();
      let artifactCursor: string | null = null;
      let artifactTotal = 0;
      for (;;) {
        const page = await artifacts.listPage({ limit: 80, cursor: artifactCursor });
        artifactTotal = page.total;
        for (const item of page.items) {
          expect(artifactSeen.has(item.id)).toBe(false);
          artifactSeen.add(item.id);
        }
        if (!page.hasMore) break;
        artifactCursor = page.nextCursor;
      }
      expect(artifactTotal).toBe(305);
      expect(artifactSeen.size).toBe(305);
      expect((await artifacts.listPage({ goalId: "goal-x" })).total).toBe(61);
      expect((await artifacts.listPage({ search: "artifact-301" })).items.map((item) => item.title)).toEqual(["artifact-301"]);
    } finally {
      db.close();
    }
  });
});

describe("B1 · C11 inbox pagination, filters and counts", () => {
  it("keeps >250 items per status traversable with search/source/date and accurate totals", async () => {
    const db = await openJinnDatabase(":memory:");
    try {
      const repos = new JinnRepositories(db.client);
      for (let i = 0; i < 260; i += 1) {
        await repos.ingestInboxItem({
          sourceExtensionId: i % 2 === 0 ? "manual" : "ext-a",
          externalId: `ext-${i}`,
          title: i === 210 ? "rare needle title" : `item-${String(i).padStart(3, "0")}`,
          parts: [{ kind: "text", text: i === 210 ? "needle body" : `body ${i}` }],
        });
      }
      for (let i = 0; i < 7; i += 1) {
        const item = await repos.ingestInboxItem({ sourceExtensionId: "manual", externalId: null, title: `processed-${i}`, parts: [] });
        await repos.updateInboxStatus(item.item.id, "processed");
      }
      for (let i = 0; i < 3; i += 1) {
        const item = await repos.ingestInboxItem({ sourceExtensionId: "manual", externalId: null, title: `archived-${i}`, parts: [] });
        await repos.updateInboxStatus(item.item.id, "archived");
      }
      const counts = await repos.countInbox();
      expect(counts).toEqual({ unread: 260, processed: 7, archived: 3, all: 270 });
      const seen = new Set<string>();
      let cursor: string | null = null;
      let total = 0;
      for (;;) {
        const page = await repos.listInboxPage({ status: "unread", limit: 90, cursor });
        total = page.total;
        for (const item of page.items) {
          expect(seen.has(item.id)).toBe(false);
          seen.add(item.id);
        }
        if (!page.hasMore) break;
        cursor = page.nextCursor;
      }
      expect(total).toBe(260);
      expect(seen.size).toBe(260);
      const search = await repos.listInboxPage({ search: "rare needle" });
      expect(search.total).toBe(1);
      expect(search.items[0]?.title).toBe("rare needle title");
      expect((await repos.listInboxPage({ sourceExtensionId: "ext-a" })).total).toBe(130);
      expect((await repos.listInboxPage({ from: "2999-01-01T00:00:00.000Z" })).total).toBe(0);
      expect((await repos.countInbox({ sourceExtensionId: "ext-a" })).unread).toBe(130);
    } finally {
      db.close();
    }
  });
});

describe("B1 · C19/C20 action audit verification and complete history", () => {
  it("finds old unknown audits beyond 50 rows, records verification idempotently without rewriting status", async () => {
    const db = await openJinnDatabase(":memory:");
    try {
      const repos = new JinnRepositories(db.client);
      for (let i = 0; i < 60; i += 1) {
        await db.client.execute({
          sql: `INSERT INTO action_audit (id, idempotency_key, approval_id, thread_id, tool_name, target_summary, status, external_receipt_json, created_at)
                VALUES (?, ?, NULL, 't1', 'ext_send', ?, 'committed', NULL, ?)`,
          args: [`aud-ok-${i}`, `key-ok-${i}`, `target ${i}`, `2026-01-01T00:00:${String(i).padStart(2, "0")}.000Z`],
        });
      }
      await db.client.execute({
        sql: `INSERT INTO action_audit (id, idempotency_key, approval_id, thread_id, tool_name, target_summary, status, external_receipt_json, created_at)
              VALUES ('aud-old-unknown', 'key-old', NULL, 't1', 'bash', 'old target', 'unknown', '{"phase":"reconciled"}', '2025-01-01T00:00:00.000Z')`,
      });
      const service = new ApprovalService(repos);
      expect(await service.countUnresolvedActionAudits()).toBe(1);
      const unresolved = await service.listActionAuditsPage({ filter: "unresolved", limit: 20 });
      expect(unresolved.total).toBe(1);
      expect(unresolved.items[0]?.id).toBe("aud-old-unknown");
      // Complete history traverses >50 with no duplicates.
      const ids = new Set<string>();
      let cursor: string | null = null;
      let total = 0;
      for (;;) {
        const page = await service.listActionAuditsPage({ limit: 25, cursor });
        total = page.total;
        for (const item of page.items) {
          expect(ids.has(item.id)).toBe(false);
          ids.add(item.id);
        }
        if (!page.hasMore) break;
        cursor = page.nextCursor;
      }
      expect(total).toBe(61);
      expect(ids.has("aud-old-unknown")).toBe(true);

      const events: string[] = [];
      service.onActionAudit((audit) => events.push(`${audit.id}:${audit.verification?.outcome ?? "none"}`));
      const verified = await service.verifyActionAudit({
        auditId: "aud-old-unknown",
        outcome: "confirmed_not_executed",
        evidence: "目标平台没有发送记录",
        note: "已核对已发送列表",
      });
      expect(verified.status).toBe("unknown");
      expect(verified.verification).toMatchObject({ outcome: "confirmed_not_executed", evidence: "目标平台没有发送记录", operator: "user" });
      expect(await service.countUnresolvedActionAudits()).toBe(0);
      expect(events).toEqual(["aud-old-unknown:confirmed_not_executed"]);
      // Repeat same request is idempotent.
      const repeat = await service.verifyActionAudit({
        auditId: "aud-old-unknown",
        outcome: "confirmed_not_executed",
        evidence: "目标平台没有发送记录",
        note: "已核对已发送列表",
      });
      expect(repeat.verification?.outcome).toBe("confirmed_not_executed");
      // Conflicting final outcome is refused; missing evidence is refused.
      await expect(service.verifyActionAudit({
        auditId: "aud-old-unknown", outcome: "confirmed_executed", evidence: "different",
      })).rejects.toThrow(/已经核验过/);
      await expect(service.verifyActionAudit({
        auditId: "aud-old-unknown", outcome: "still_unknown", evidence: "   ",
      })).rejects.toThrow(/依据/);
      // Unknown with still_unknown stays in unresolved until a final outcome is recorded.
      await db.client.execute({
        sql: `INSERT INTO action_audit (id, idempotency_key, approval_id, thread_id, tool_name, target_summary, status, external_receipt_json, created_at)
              VALUES ('aud-old-2', 'key-old-2', NULL, 't1', 'bash', 'old target 2', 'unknown', NULL, '2025-01-02T00:00:00.000Z')`,
      });
      await service.verifyActionAudit({ auditId: "aud-old-2", outcome: "still_unknown", evidence: "平台暂时打不开" });
      expect(await service.countUnresolvedActionAudits()).toBe(1);
      const final = await service.verifyActionAudit({ auditId: "aud-old-2", outcome: "confirmed_executed", evidence: "后来看到回执" });
      expect(final.verification?.outcome).toBe("confirmed_executed");
      expect(await service.countUnresolvedActionAudits()).toBe(0);
      await expect(service.verifyActionAudit({ auditId: "aud-ok-0", outcome: "confirmed_executed", evidence: "x" })).rejects.toThrow(/确定执行结果/);
    } finally {
      db.close();
    }
  });
});

describe("B1 · C21 restorable backup archive and isolated restore", () => {
  it("exports a verifiable archive, rejects corruption/traversal/newer versions, restores into isolated targets, and rolls back a failed apply", async () => {
    const homeDir = temp("jinn-b1-backup-home-");
    const userDataDir = temp("jinn-b1-backup-ud-");
    const dbPath = join(homeDir, "runtime-data", "jinn-v2.sqlite");
    mkdirSync(join(homeDir, "skills", "keep-me", "references"), { recursive: true });
    writeFileSync(join(homeDir, "config.json"), JSON.stringify({ theme: "light", marker: "config-a" }));
    writeFileSync(join(homeDir, "MEMORY.md"), "# memory\nremember this\n");
    writeFileSync(join(homeDir, "skills", "keep-me", "SKILL.md"), "---\nname: keep-me\ndescription: keep\n---\n\nBody\n");
    writeFileSync(join(homeDir, "skills", "keep-me", "references", "r.md"), "reference content");
    mkdirSync(join(homeDir, "pi"), { recursive: true });
    writeFileSync(join(homeDir, "pi", "mcp.json"), JSON.stringify({ mcpServers: { gh: { command: "npx", env: { GITHUB_TOKEN: "ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789", ref: "keychain:gh" }, headers: {} } } }));
    mkdirSync(join(homeDir, "sessions"), { recursive: true });
    writeFileSync(join(homeDir, "sessions", "s1.jsonl"), '{"role":"user","text":"hello"}\n');
    symlinkSync(join(homeDir, "config.json"), join(homeDir, "partners.json"));

    const db = await openJinnDatabase(dbPath);
    await db.client.execute({
      sql: "INSERT INTO goals (id, title, objective, success_criteria, thread_id, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
      args: ["goal-restore", "恢复目标", "obj", "crit", "t1", "2026-01-01T00:00:00Z"],
    });
    const archiveDir = join(temp("jinn-b1-archives-"), "snapshot.jinnbackup");
    const summary = await exportBackupArchive({ homeDir, dbClient: db.client, appVersion: "test", targetDir: archiveDir });
    expect(summary.files).toBeGreaterThanOrEqual(4);
    expect(summary.redactedValues).toBeGreaterThanOrEqual(1);
    db.close();

    const manifestText = readFileSync(join(archiveDir, "manifest.json"), "utf8");
    expect(manifestText).toContain("sessions/s1.jsonl");
    expect(manifestText).not.toContain("ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789");
    expect(JSON.parse(readFileSync(join(archiveDir, "files", "pi", "mcp.json"), "utf8")).mcpServers.gh.env.ref).toBe("keychain:gh");
    expect(JSON.parse(manifestText)).toMatchObject({ format: "jinn-backup-archive", version: 1 });

    const okInspect = await inspectBackupArchive(archiveDir);
    expect(okInspect.ok).toBe(true);
    expect(okInspect.warnings.length).toBeGreaterThan(0);
    expect((await inspectBackupArchive(archiveDir, 9)).issues.join(" ")).toMatch(/高于当前应用/);

    // Corruption is refused before touching anything.
    const corrupted = join(temp("jinn-b1-corrupt-"), "corrupt.jinnbackup");
    mkdirSync(corrupted);
    mkdirSync(join(corrupted, "database"), { recursive: true });
    mkdirSync(join(corrupted, "files"), { recursive: true });
    const originalManifest = JSON.parse(manifestText) as { files: { path: string; size: number; sha256: string }[]; database: { path: string } } & Record<string, unknown>;
    writeFileSync(join(corrupted, "manifest.json"), JSON.stringify(originalManifest));
    copyDir(join(archiveDir, "files"), join(corrupted, "files"));
    copyDir(join(archiveDir, "database"), join(corrupted, "database"));
    writeFileSync(join(corrupted, "files", "MEMORY.md"), "tampered");
    const badInspect = await inspectBackupArchive(corrupted);
    expect(badInspect.ok).toBe(false);
    expect(badInspect.issues.join(" ")).toMatch(/校验和不符|大小不符/);

    // Path traversal in manifest is rejected.
    const traversal = join(temp("jinn-b1-traversal-"), "traversal.jinnbackup");
    mkdirSync(join(traversal, "database"), { recursive: true });
    mkdirSync(join(traversal, "files"), { recursive: true });
    const traversalManifest = JSON.parse(manifestText) as Record<string, unknown>;
    (traversalManifest.files as Array<Record<string, unknown>>)[0]!.path = "../escape.txt";
    writeFileSync(join(traversal, "manifest.json"), JSON.stringify(traversalManifest));
    copyDir(join(archiveDir, "files"), join(traversal, "files"));
    copyDir(join(archiveDir, "database"), join(traversal, "database"));
    expect((await inspectBackupArchive(traversal)).issues.join(" ")).toMatch(/路径不安全/);

    // Restore into a separate target profile (isolated staging -> apply).
    const targetHome = temp("jinn-b1-restore-home-");
    const targetDb = join(targetHome, "runtime-data", "jinn-v2.sqlite");
    writeFileSync(join(targetHome, "MEMORY.md"), "old memory\n");
    await prepareBackupRestore({
      archiveDir,
      stagingRootDir: userDataDir,
      userDataDir,
      rollbackArchivePath: null,
    });
    expect(readBackupRestoreStatus(userDataDir).pending).not.toBeNull();
    const applied = await applyPendingBackupRestore({ homeDir: targetHome, databaseFile: targetDb, userDataDir });
    expect(applied?.ok).toBe(true);
    expect(readFileSync(join(targetHome, "MEMORY.md"), "utf8")).toContain("remember this");
    expect(readFileSync(join(targetHome, "skills", "keep-me", "references", "r.md"), "utf8")).toBe("reference content");
    const restoredDb = await openJinnDatabase(targetDb);
    try {
      const rows = await restoredDb.client.execute("SELECT id, title FROM goals");
      expect(rows.rows).toMatchObject([{ id: "goal-restore", title: "恢复目标" }]);
    } finally {
      restoredDb.close();
    }
    expect(JSON.parse(readReadFileSafe(join(targetHome, "pi", "mcp.json"))).mcpServers.gh.env.GITHUB_TOKEN).toContain("not exported");
    expect(readBackupRestoreStatus(userDataDir).pending).toBeNull();

    // Failed apply: tamper with the staged file after prepare -> original target stays intact.
    writeFileSync(join(targetHome, "MEMORY.md"), "keep my current memory\n");
    await prepareBackupRestore({ archiveDir, stagingRootDir: userDataDir, userDataDir, rollbackArchivePath: null });
    const pending = readBackupRestoreStatus(userDataDir).pending;
    expect(pending).not.toBeNull();
    const marker = JSON.parse(readFileSync(join(userDataDir, "restore-pending.json"), "utf8")) as { stagedHomeDir: string };
    writeFileSync(join(marker.stagedHomeDir, "MEMORY.md"), "EVIL TAMPER");
    const failed = await applyPendingBackupRestore({ homeDir: targetHome, databaseFile: targetDb, userDataDir });
    expect(failed?.ok).toBe(false);
    expect(readFileSync(join(targetHome, "MEMORY.md"), "utf8")).toBe("keep my current memory\n");
    expect(readBackupRestoreStatus(userDataDir).pending).toBeNull();
  });
});

function readReadFileSafe(path: string): string {
  return existsSync(path) ? readFileSync(path, "utf8") : "{}";
}

function copyDir(source: string, destination: string): void {
  for (const name of readDirNames(source)) {
    const from = join(source, name);
    const to = join(destination, name);
    const stat = lstatSync(from);
    if (stat.isDirectory()) {
      mkdirSync(to, { recursive: true });
      copyDir(from, to);
    } else if (stat.isFile()) {
      writeFileSync(to, readFileSync(from));
    }
  }
}

function readDirNames(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}
