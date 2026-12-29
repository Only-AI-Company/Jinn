import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { applyPendingBackupRestore, exportBackupArchive, prepareBackupRestore, readBackupRestoreStatus } from "../src/main/backup/backupArchive";
import { BackupService } from "../src/main/backup/backupService";
import { openJinnDatabase } from "../src/main/storage/database";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function temp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

const PRESET_POLICY = JSON.stringify({ schemaVersion: 1, mode: "skip", localExecution: "full", fileWriteAccess: { mode: "full" } });
const PRESETS = JSON.stringify({ schemaVersion: 1, presets: { "thr-wide": { preset: "full", revision: 1 } } });

describe("permission policy files in backup (S1 review R-7)", () => {
  it("exports permissions.json and the conversation presets with everything else", async () => {
    const home = temp("jinn-backup-perm-home-");
    writeFileSync(join(home, "permissions.json"), PRESET_POLICY);
    writeFileSync(join(home, "permissions.json.presets.json"), PRESETS);
    const db = await openJinnDatabase(join(home, "runtime-data", "jinn-v2.sqlite"));
    try {
      const document = await new BackupService({ homeDir: home }, db.client, "9.9.9").collect();
      const paths = document.files.map((file) => file.path);
      expect(paths).toContain("permissions.json");
      expect(paths).toContain("permissions.json.presets.json");
    } finally {
      db.close();
    }
  });

  it("restoring an older archive whose manifest no longer lists presets.json removes the current one (I-1, no stale grant)", async () => {
    // A genuinely older backup: exported from a home WITH presets (manifest includes the file),
    // then the presets entry is stripped from the archive's manifest — the shape an older app
    // version produced. Restoring it onto a machine with a WIDER presets file must move the file
    // out with the managed set, not leave a full-access preset silently in force.
    const sourceHome = temp("jinn-backup-old-src-");
    writeFileSync(join(sourceHome, "permissions.json"), PRESET_POLICY);
    writeFileSync(join(sourceHome, "permissions.json.presets.json"), PRESETS);
    const sourceDb = await openJinnDatabase(join(sourceHome, "runtime-data", "jinn-v2.sqlite"));
    const archiveDir = join(temp("jinn-backup-old-arc-"), "snapshot.jinnbackup");
    await exportBackupArchive({ homeDir: sourceHome, dbClient: sourceDb.client, appVersion: "test", targetDir: archiveDir });
    sourceDb.close();

    // Age the archive: drop the presets.json file and its manifest entry (GLM S2 复审指出的
    // 更真实旧档形态——manifest 明确不含，而不是源目录恰好没有).
    const manifestPath = join(archiveDir, "manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
      includedPaths: string[];
      files: { path: string; sha256: string; size: number }[];
    };
    manifest.includedPaths = manifest.includedPaths.filter((path) => path !== "permissions.json.presets.json");
    manifest.files = manifest.files.filter((file) => file.path !== "permissions.json.presets.json");
    writeFileSync(manifestPath, JSON.stringify(manifest));
    rmSync(join(archiveDir, "files", "permissions.json.presets.json"), { force: true });

    // The target machine has a WIDER presets file on disk.
    const targetHome = temp("jinn-backup-old-target-");
    writeFileSync(join(targetHome, "permissions.json"), JSON.stringify({ schemaVersion: 1, mode: "auto" }));
    writeFileSync(join(targetHome, "permissions.json.presets.json"), PRESETS);
    const targetDb = join(targetHome, "runtime-data", "jinn-v2.sqlite");
    const userDataDir = temp("jinn-backup-old-ud-");
    mkdirSync(join(userDataDir), { recursive: true });

    await prepareBackupRestore({ archiveDir, stagingRootDir: userDataDir, userDataDir, rollbackArchivePath: null });
    const applied = await applyPendingBackupRestore({ homeDir: targetHome, databaseFile: targetDb, userDataDir });
    expect(applied?.ok).toBe(true);
    expect(readBackupRestoreStatus(userDataDir).pending).toBeNull();

    // permissions.json came back from the archive; the presets file did not survive the restore.
    expect(JSON.parse(readFileSync(join(targetHome, "permissions.json"), "utf8"))).toMatchObject({ mode: "skip" });
    expect(existsSync(join(targetHome, "permissions.json.presets.json"))).toBe(false);
    // It is recoverable from the rollback copy, not destroyed (rollback dir is timestamped).
    const rollbackRoot = join(userDataDir, "restore-rollback");
    const stamps = readdirSync(rollbackRoot);
    expect(stamps.length).toBeGreaterThan(0);
    expect(existsSync(join(rollbackRoot, stamps[0]!, "home", "permissions.json.presets.json"))).toBe(true);
  });
});
