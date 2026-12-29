import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { afterEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { BackupService } from "../src/main/backup/backupService";
import { collaborationOrphanIssues, inspectBackupArchive, prepareBackupRestore } from "../src/main/backup/backupArchive";
import { CANONICAL_TABLE_NAMES, openJinnDatabase } from "../src/main/storage/database";
import { LATEST_VERSION } from "../src/main/storage/migrations";
import { TaskRepository } from "../src/main/storage/taskRepository";
import { expectNoSyntheticSecret, SYNTHETIC_TEXT } from "./helpers/redactionSamples";

/**
 * What a backup holds: the settings and knowledge under the Jinn home, and every row. What it never
 * holds: a secret, or the conversations.
 */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("backup export", () => {
  it("leaves out a value written under a secret's name whatever it is made of, and keeps a reference and a reason", async () => {
    const home = mkdtempSync(join(tmpdir(), "jinn-backup-home-"));
    dirs.push(home);
    // The export had a rule of its own that saw a value only from sixteen characters of letters and
    // digits: until 2026-12-14 both of these went out as they were.
    writeFileSync(join(home, "config.json"), JSON.stringify({ note: 'password=Blue!Moon {"apiKey":"BlueMoon"}', status: "token: expired", ref: "keychain:gh:token" }));
    const db = await openJinnDatabase(join(home, "runtime-data", "jinn-v2.sqlite"));
    const document = await new BackupService({ homeDir: home }, db.client, "9.9.9").collect();
    const config = document.files.find((file) => file.path === "config.json")!.content;
    expect(config).not.toContain("Blue!Moon");
    expect(config).not.toContain("BlueMoon");
    expect(config).toContain("token: expired");
    expect(config).toContain("keychain:gh:token");
    // Still a setting in JSON after masking.
    expect(JSON.parse(config)).toMatchObject({ note: expect.stringContaining("[not exported"), status: "token: expired", ref: "keychain:gh:token" });
  });

  it("leaves out the same synthetic secrets as every other way out, and keeps an ordinary line", async () => {
    const home = mkdtempSync(join(tmpdir(), "jinn-backup-home-"));
    dirs.push(home);
    writeFileSync(join(home, "config.json"), JSON.stringify({ note: SYNTHETIC_TEXT }));
    const db = await openJinnDatabase(join(home, "runtime-data", "jinn-v2.sqlite"));
    const document = await new BackupService({ homeDir: home }, db.client, "9.9.9").collect();
    const config = document.files.find((file) => file.path === "config.json")!.content;
    expectNoSyntheticSecret(config, "the export");
    expect(config).toContain("token: expired");
  });

  it("holds the settings and knowledge files and every row, and none of the conversations, the blobs or a binary", async () => {
    const home = mkdtempSync(join(tmpdir(), "jinn-backup-home-"));
    dirs.push(home);
    writeFileSync(join(home, "config.json"), '{"theme":"dark"}\n');
    // A literal token typed into an MCP server's env: the key is kept, the value must not go out.
    mkdirSync(join(home, "pi"), { recursive: true });
    writeFileSync(
      join(home, "pi", "mcp.json"),
      JSON.stringify({ mcpServers: { gh: { command: "npx", env: { GITHUB_TOKEN: "ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890", ok: "keychain:gh:token" } } } }),
    );
    writeFileSync(join(home, "MEMORY.md"), "# 记忆\n用中文回答。\n");
    mkdirSync(join(home, "partners"), { recursive: true });
    writeFileSync(join(home, "partners", "bob.md"), "你是测试员。\n");
    mkdirSync(join(home, "skills"), { recursive: true });
    writeFileSync(join(home, "skills", "x.md"), "skill");
    writeFileSync(join(home, "skills", "blob.bin"), Buffer.from([0, 1, 2, 0]));
    mkdirSync(join(home, "sessions"), { recursive: true });
    writeFileSync(join(home, "sessions", "t1.jsonl"), "a conversation");
    mkdirSync(join(home, "blobs"), { recursive: true });
    writeFileSync(join(home, "blobs", "big.txt"), "an output");
    // A secret as the config may name one: by reference only.
    writeFileSync(join(home, "pi", "settings.json"), "{}");

    const db = await openJinnDatabase(join(home, "runtime-data", "jinn-v2.sqlite"));
    await db.client.execute({
      sql: "INSERT INTO goals (id, title, objective, success_criteria, thread_id, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
      args: ["g1", "目标", "做成", "完成", "t1", "t"],
    });
    const service = new BackupService({ homeDir: home }, db.client, "9.9.9");
    const target = join(home, "out", "backup.json");
    mkdirSync(join(home, "out"));

    const result = await service.write(await service.collect(), target);
    expect(result).toMatchObject({ kind: "written", files: 6 });
    const text = readFileSync(target, "utf8");
    const document = JSON.parse(text) as { app: string; files: { path: string; content: string }[]; database: Record<string, unknown[]>; excludes: string[]; skipped: { path: string; reason: string }[]; redactedValues: number };
    expect(document.app).toBe("9.9.9");
    expect(document.files.map((file) => file.path)).toEqual(["config.json", "partners/bob.md", "pi/settings.json", "pi/mcp.json", "MEMORY.md", "skills/x.md"]);
    expect(document.files.find((file) => file.path === "partners/bob.md")?.content).toBe("你是测试员。\n");
    // The env value is gone; the key and the keychain reference remain.
    const mcp = document.files.find((file) => file.path === "pi/mcp.json")!.content;
    expect(mcp).toContain("GITHUB_TOKEN");
    expect(mcp).toContain("keychain:gh:token");
    expect(mcp).not.toContain("ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890");
    expect(document.redactedValues).toBeGreaterThanOrEqual(1);

    // A settings.json that kept MCP entries from before the native file gets the same treatment.
    writeFileSync(join(home, "pi", "settings.json"), JSON.stringify({ mcpServers: { old: { command: "run", env: { TOKEN: "ghp_QQRSTUVWXYZQRSTUVWXYZ1234567890" } } } }));
    const document3 = await new BackupService({ homeDir: home }, db.client, "9.9.9").collect();
    const settingsEntry = document3.files.find((file) => file.path === "pi/settings.json")!.content;
    expect(settingsEntry).toContain("TOKEN");
    expect(settingsEntry).not.toContain("ghp_QQRSTUVWXYZQRSTUVWXYZ1234567890");

    // A token buried in a table cell's own JSON — escaped quotes — is still caught, per value.
    await db.client.execute({ sql: "INSERT INTO approvals (id, thread_id, partner_id, tool_name, action_summary, payload_json, idempotency_key, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", args: ["a1", "t1", "p1", "send", "s", '{"note":"token=ghp_INNERCELL11111111111111111111"}', "k1", "approved", "t"] }).catch(async (error: unknown) => {
      const columns = (await db.client.execute("PRAGMA table_info(approvals)")).rows.map((row) => String(row.name));
      throw new Error(`approvals columns: ${columns.join(",")} / ${String(error)}`);
    });
    const document4 = await new BackupService({ homeDir: home }, db.client, "9.9.9").collect();
    expect(JSON.stringify(document4.database.approvals)).not.toContain("ghp_INNERCELL11111111111111111111");
    expect(Object.keys(document.database).sort()).toEqual([...CANONICAL_TABLE_NAMES].sort());
    expect(document.database.goals).toHaveLength(1);
    expect(document.excludes.length).toBeGreaterThan(0);
    for (const absent of ["a conversation", "an output"]) expect(text).not.toContain(absent);
    // The binary is not in the export, but its name is: what was not kept is said, not dropped.
    expect(document.skipped).toContainEqual({ path: "skills/blob.bin", reason: "binary" });

    // An overwrite goes beside the target and is moved over it: a failed write leaves the old file.
    writeFileSync(target, "the previous good backup", "utf8");
    const broken = new BackupService({ homeDir: home }, db.client, "9.9.9");
    const document2 = await broken.collect();
    const good = readFileSync(target, "utf8");
    rmSync(target);
    writeFileSync(`${target}.tmp`, "half");
    // A leftover temp file from a dead run is replaced, and the target is rewritten whole.
    const again = await broken.write(document2, target);
    expect(again.kind).toBe("written");
    expect(readFileSync(target, "utf8")).not.toBe(good);
    expect(existsSync(`${target}.tmp`)).toBe(false);
    db.close();
    expect(existsSync(join(home, "sessions", "t1.jsonl"))).toBe(true);
  });

  it("exports the collaboration tables and flags broken references in a snapshot", async () => {
    const home = mkdtempSync(join(tmpdir(), "jinn-backup-collab-"));
    dirs.push(home);
    const db = await openJinnDatabase(join(home, "runtime-data", "jinn-v2.sqlite"));
    try {
      const repo = new TaskRepository(db.client);
      await repo.upsert({ id: "t-1", title: "月报汇总" });
      await repo.createCollaboration({
        taskId: "t-1", phase: "plan", actor: { kind: "agent", id: "agent-1", displayName: "主 Agent" },
        operationId: "arrange:t-1", requestDigest: "d",
        roles: {
          schemaVersion: 1, proposer: null,
          registeredBy: { kind: "agent", id: "agent-1", displayName: "主 Agent" }, planner: null,
          executor: { kind: "partner", id: "p-a", displayName: "执行" },
          reviewer: { kind: "partner", id: "p-b", displayName: "验收" },
        },
        criteria: { schemaVersion: 1, items: [{ id: "crit-1", text: "可复算" }] },
        payload: { schemaVersion: 1, fields: { note: "安排" } },
      });

      const document = await new BackupService({ homeDir: home }, db.client, "9.9.9").collect();
      expect(Object.keys(document.database)).toEqual(expect.arrayContaining(["task_collaboration", "task_collaboration_events"]));
      expect(document.database.task_collaboration).toHaveLength(1);
      expect(document.database.task_collaboration_events).toHaveLength(1);
      expect(await collaborationOrphanIssues(db.client, 18)).toEqual([]);

      // A snapshot whose card vanished but its history stayed is flagged, not restored silently.
      await db.client.execute("DELETE FROM task_collaboration WHERE task_id = 't-1'");
      const issues = await collaborationOrphanIssues(db.client, 18);
      expect(issues.some((issue) => issue.includes("协作事件没有对应的协作卡"))).toBe(true);

      // Pre-v18 snapshots have nothing to check.
      expect(await collaborationOrphanIssues(db.client, 17)).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("a v18-era snapshot without the v19 table still inspects clean; a genuinely missing v18 table is flagged", async () => {
    const home = mkdtempSync(join(tmpdir(), "jinn-backup-v18-"));
    dirs.push(home);
    const db = await openJinnDatabase(join(home, "runtime-data", "jinn-v2.sqlite"));
    const archiveDir = join(home, "archive");
    const snapshotPath = join(archiveDir, "database", "jinn-v2.sqlite");
    const manifestPath = join(archiveDir, "manifest.json");
    try {
      const service = new BackupService({ homeDir: home }, db.client, "9.9.9");
      await service.exportArchive(archiveDir);
      const pristine = await inspectBackupArchive(archiveDir);
      expect(pristine.ok).toBe(true);

      // Downgrade the SNAPSHOT COPY to the v18 shape: no thread_session_segments, version 18.
      // The manifest is refreshed with the new size/checksum so only structural issues remain.
      const snapshot = createClient({ url: `file:${snapshotPath}` });
      await snapshot.execute("DROP TABLE thread_session_segments");
      await snapshot.execute("PRAGMA user_version = 18");
      snapshot.close();
      const bytes = readFileSync(snapshotPath);
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { database: { size: number; sha256: string; schemaVersion: number } };
      manifest.database = { ...manifest.database, size: bytes.byteLength, sha256: createHash("sha256").update(bytes).digest("hex"), schemaVersion: 18 };
      writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
      const v18 = await inspectBackupArchive(archiveDir);
      expect(v18.ok).toBe(true);
      expect(v18.issues.join("；")).not.toContain("thread_session_segments");

      // A table v18 genuinely owns, missing from a v18 snapshot, is still flagged.
      const snapshot2 = createClient({ url: `file:${snapshotPath}` });
      await snapshot2.execute("DROP TABLE task_collaboration");
      snapshot2.close();
      const bytes2 = readFileSync(snapshotPath);
      const manifest2 = JSON.parse(readFileSync(manifestPath, "utf8")) as { database: { size: number; sha256: string; schemaVersion: number } };
      manifest2.database = { ...manifest2.database, size: bytes2.byteLength, sha256: createHash("sha256").update(bytes2).digest("hex"), schemaVersion: 18 };
      writeFileSync(manifestPath, JSON.stringify(manifest2, null, 2));
      const broken = await inspectBackupArchive(archiveDir);
      expect(broken.ok).toBe(false);
      expect(broken.issues.join("；")).toContain("缺少核心表：task_collaboration");
    } finally {
      db.close();
    }
  });

  it("a v19 snapshot restores by auto-migrating to v20 through the storage gate", async () => {
    const home = mkdtempSync(join(tmpdir(), "jinn-backup-v19-"));
    dirs.push(home);
    const userData = mkdtempSync(join(tmpdir(), "jinn-backup-v19-data-"));
    dirs.push(userData);
    const db = await openJinnDatabase(join(home, "runtime-data", "jinn-v2.sqlite"));
    const archiveDir = join(home, "archive");
    const snapshotPath = join(archiveDir, "database", "jinn-v2.sqlite");
    const manifestPath = join(archiveDir, "manifest.json");
    try {
      const repo = new TaskRepository(db.client);
      await repo.upsert({ id: "t-v19", title: "上一版登记的任务" });
      await new BackupService({ homeDir: home }, db.client, "9.9.9").exportArchive(archiveDir);

      // Downgrade the SNAPSHOT COPY to the v19 shape and refresh the manifest, so only structural
      // differences remain: an archive the previous build took must still restore into this one.
      const snapshot = createClient({ url: `file:${snapshotPath}` });
      await snapshot.executeMultiple(`
        DROP TABLE IF EXISTS task_dependencies;
        DROP INDEX IF EXISTS idx_rhythms_target_ref;
        DROP INDEX IF EXISTS idx_tasks_sort_order;
        DROP INDEX IF EXISTS idx_tasks_trigger_state;
        DROP INDEX IF EXISTS idx_tasks_parent_step;
        ALTER TABLE rhythms DROP COLUMN target_ref;
        ALTER TABLE rhythms DROP COLUMN run_once;
        ALTER TABLE rhythms DROP COLUMN run_at;
        ALTER TABLE tasks DROP COLUMN sort_order;
        ALTER TABLE tasks DROP COLUMN start_mode;
        ALTER TABLE tasks DROP COLUMN trigger_state;
        ALTER TABLE tasks DROP COLUMN trigger_key;
        ALTER TABLE tasks DROP COLUMN last_triggered_at;
        ALTER TABLE tasks DROP COLUMN step_id;
        ALTER TABLE tasks DROP COLUMN flow_version;
        ALTER TABLE tasks DROP COLUMN stages_json;
        ALTER TABLE tasks DROP COLUMN input_refs_json;
      `);
      await snapshot.execute("PRAGMA user_version = 19");
      snapshot.close();
      const bytes = readFileSync(snapshotPath);
      // Patch the top-level version too: a real previous-build archive carries 19 in both places,
      // and the fixture must be isomorphic to one (production only compares database.schemaVersion,
      // but the manifest should not quietly claim a build that never wrote it).
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { databaseVersion: number; database: { size: number; sha256: string; schemaVersion: number } };
      manifest.databaseVersion = 19;
      manifest.database = { ...manifest.database, size: bytes.byteLength, sha256: createHash("sha256").update(bytes).digest("hex"), schemaVersion: 19 };
      writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
      const inspected = await inspectBackupArchive(archiveDir);
      expect(inspected.ok).toBe(true);
      expect(inspected.manifest?.databaseVersion).toBe(19);
      expect(inspected.manifest?.database.schemaVersion).toBe(19);

      // Staging opens the snapshot through openJinnDatabase: the pending steps run, schemaGuard
      // passes, and the marker records the migrated version — not the archive's.
      const preparation = await prepareBackupRestore({
        archiveDir,
        stagingRootDir: join(userData, "staging"),
        userDataDir: userData,
      });
      expect(preparation.ok).toBe(true);
      const marker = JSON.parse(readFileSync(join(userData, "restore-pending.json"), "utf8")) as { stagedDatabaseVersion: number; stagedDbPath: string };
      expect(marker.stagedDatabaseVersion).toBe(LATEST_VERSION);

      const staged = createClient({ url: `file:${marker.stagedDbPath}` });
      try {
        expect(Number((await staged.execute("PRAGMA user_version")).rows[0]?.user_version)).toBe(LATEST_VERSION);
        const columns = (await staged.execute("PRAGMA table_info(tasks)")).rows.map((row) => row.name);
        expect(columns).toEqual(expect.arrayContaining(["step_id", "flow_version", "stages_json", "input_refs_json", "sort_order", "start_mode", "trigger_state"]));
        expect(columns).not.toContain("autonomy_json");
        const rhythmCols = (await staged.execute("PRAGMA table_info(rhythms)")).rows.map((row) => row.name);
        expect(rhythmCols).toEqual(expect.arrayContaining(["target_ref", "run_once", "run_at"]));
        expect((await staged.execute("PRAGMA index_list(tasks)")).rows.map((entry) => entry.name)).toEqual(
          expect.arrayContaining(["idx_tasks_parent_step", "idx_tasks_sort_order", "idx_tasks_trigger_state"]),
        );
        // The restored historical row carries the v20/v21 defaults and its own data.
        const row = (await staged.execute("SELECT title, step_id, flow_version, stages_json, input_refs_json, sort_order, start_mode, trigger_state FROM tasks WHERE id = 't-v19'")).rows[0];
        expect(row).toEqual({
          title: "上一版登记的任务",
          step_id: null,
          flow_version: 1,
          stages_json: null,
          input_refs_json: null,
          sort_order: 0,
          start_mode: "manual",
          trigger_state: "idle",
        });
      } finally {
        staged.close();
      }
    } finally {
      db.close();
    }
  });
});
