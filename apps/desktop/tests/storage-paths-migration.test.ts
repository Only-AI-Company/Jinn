import { describe, expect, it } from "vitest";
import { copyFileSync, existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { resolveJinnPaths } from "../src/main/storage/paths";
import {
  migrateLegacyDatabaseIfNeeded,
  migrateLegacyUserDataIfNeeded,
  resolveCanonicalUserDataDir,
} from "../src/main/storage/pathMigration";

describe("storage paths & canonical userData contract", () => {
  it("routes macOS cacheDir under Library/Caches/Jinn and aligns runtime-data under homeDir", () => {
    const paths = resolveJinnPaths({
      homeDir: "/tmp/jinn-home",
      platform: "darwin",
    });
    expect(paths.homeDir).toBe("/tmp/jinn-home");
    expect(paths.userDataDir).toBe("/tmp/jinn-home/runtime-data");
    expect(paths.databaseFile).toBe("/tmp/jinn-home/runtime-data/jinn-v2.sqlite");
    expect(paths.cacheDir).toBe(join(homedir(), "Library", "Caches", "Jinn"));
  });

  it("honors JINN_USER_DATA_DIR override and otherwise delegates to resolveJinnPaths", () => {
    expect(
      resolveCanonicalUserDataDir({
        env: { JINN_USER_DATA_DIR: "/tmp/custom-ud" },
      }),
    ).toBe("/tmp/custom-ud");

    expect(
      resolveCanonicalUserDataDir({
        env: { JINN_HOME_DIR: "/tmp/custom-home" },
      }),
    ).toBe("/tmp/custom-home/runtime-data");
  });

  it("migrates legacy sqlite + wal/shm once without overwriting existing target", () => {
    const dir = mkdtempSync(join(tmpdir(), "jinn-path-mig-"));
    const legacyDir = join(dir, "legacy");
    mkdirSync(legacyDir, { recursive: true });
    const legacyDb = join(legacyDir, "jinn-v2.sqlite");
    writeFileSync(legacyDb, "legacy-db");
    writeFileSync(`${legacyDb}-wal`, "legacy-wal");
    writeFileSync(`${legacyDb}-shm`, "legacy-shm");

    const targetDb = join(dir, "runtime-data", "jinn-v2.sqlite");
    const first = migrateLegacyDatabaseIfNeeded(
      {
        targetDatabaseFile: targetDb,
        legacyDatabaseFiles: [legacyDb],
      },
      { copyFileSync },
    );
    expect(first.migratedFrom).toBe(legacyDb);
    expect(readFileSync(targetDb, "utf8")).toBe("legacy-db");
    expect(readFileSync(`${targetDb}-wal`, "utf8")).toBe("legacy-wal");
    expect(readFileSync(`${targetDb}-shm`, "utf8")).toBe("legacy-shm");

    writeFileSync(legacyDb, "newer-legacy");
    const second = migrateLegacyDatabaseIfNeeded(
      {
        targetDatabaseFile: targetDb,
        legacyDatabaseFiles: [legacyDb],
      },
      { copyFileSync },
    );
    expect(second.migratedFrom).toBeNull();
    expect(readFileSync(targetDb, "utf8")).toBe("legacy-db");
  });

  it("migrates DB + sidecars + vault + config JSONs together and is idempotent on rerun", () => {
    const dir = mkdtempSync(join(tmpdir(), "jinn-ud-mig-"));
    const legacyDir = join(dir, "legacy");
    const targetDir = join(dir, "runtime-data");
    mkdirSync(join(legacyDir, "jinn", "vault"), { recursive: true });
    writeFileSync(join(legacyDir, "jinn-v2.sqlite"), "db-bytes");
    writeFileSync(join(legacyDir, "jinn-v2.sqlite-wal"), "wal-bytes");
    writeFileSync(join(legacyDir, "jinn-v2.sqlite-shm"), "shm-bytes");
    writeFileSync(join(legacyDir, "jinn", "vault", "dek.wrapped"), "dek-bytes");
    writeFileSync(join(legacyDir, "jinn", "vault", "provider-store.enc"), "enc-bytes");
    writeFileSync(join(legacyDir, "providers.json"), "{\"providers\":[]}");
    writeFileSync(join(legacyDir, "enabled-models.json"), "[\"m1\"]");
    writeFileSync(join(legacyDir, "mcpServers.json"), "{}");
    writeFileSync(join(legacyDir, "jinn", "browser-identities.json"), "[]");

    const first = migrateLegacyUserDataIfNeeded({
      targetUserDataDir: targetDir,
      legacyUserDataDirs: [legacyDir],
    });
    expect(first.migratedFrom).toBe(legacyDir);
    expect(first.copiedDatabase).toBe(true);
    expect(first.copiedVault).toBe(true);
    expect(first.copiedConfigs).toEqual([
      "providers.json",
      "enabled-models.json",
      "mcpServers.json",
      join("jinn", "browser-identities.json"),
    ]);
    expect(readFileSync(join(targetDir, "jinn", "vault", "dek.wrapped"), "utf8")).toBe("dek-bytes");
    expect(readFileSync(join(targetDir, "jinn", "vault", "provider-store.enc"), "utf8")).toBe("enc-bytes");
    expect(readFileSync(join(targetDir, "providers.json"), "utf8")).toBe("{\"providers\":[]}");

    writeFileSync(join(targetDir, "providers.json"), "{\"providers\":[\"new\"]}");
    const second = migrateLegacyUserDataIfNeeded({
      targetUserDataDir: targetDir,
      legacyUserDataDirs: [legacyDir],
    });
    expect(second.migratedFrom).toBeNull();
    expect(second.copiedDatabase).toBe(false);
    expect(second.copiedVault).toBe(false);
    expect(second.copiedConfigs).toEqual([]);
    expect(readFileSync(join(targetDir, "providers.json"), "utf8")).toBe("{\"providers\":[\"new\"]}");
  });

  it("refuses partial vault backfill when target vault already has any key material", () => {
    const dir = mkdtempSync(join(tmpdir(), "jinn-ud-half-"));
    const legacyDir = join(dir, "legacy");
    const targetDir = join(dir, "runtime-data");
    mkdirSync(join(legacyDir, "jinn", "vault"), { recursive: true });
    mkdirSync(join(targetDir, "jinn", "vault"), { recursive: true });

    writeFileSync(join(legacyDir, "jinn", "vault", "dek.wrapped"), "legacy-dek");
    writeFileSync(join(legacyDir, "jinn", "vault", "provider-store.enc"), "legacy-enc");
    writeFileSync(join(legacyDir, "providers.json"), "{\"from\":\"legacy\"}");
    writeFileSync(join(targetDir, "jinn", "vault", "dek.wrapped"), "target-dek");

    const res = migrateLegacyUserDataIfNeeded({
      targetUserDataDir: targetDir,
      legacyUserDataDirs: [legacyDir],
    });
    expect(res.copiedVault).toBe(false);
    expect(res.skippedExisting).toContain(join("jinn", "vault"));
    expect(existsSync(join(targetDir, "jinn", "vault", "provider-store.enc"))).toBe(false);
    expect(res.copiedConfigs).toEqual(["providers.json"]);
  });

  it("leaves no partial database or staging temp shell behind when copy fails mid-flight", () => {
    const dir = mkdtempSync(join(tmpdir(), "jinn-ud-fail-"));
    const legacyDir = join(dir, "legacy");
    const targetDir = join(dir, "runtime-data");
    mkdirSync(legacyDir, { recursive: true });
    writeFileSync(join(legacyDir, "jinn-v2.sqlite"), "db-bytes");
    writeFileSync(join(legacyDir, "jinn-v2.sqlite-wal"), "wal-bytes");

    expect(() =>
      migrateLegacyUserDataIfNeeded({
        targetUserDataDir: targetDir,
        legacyUserDataDirs: [legacyDir],
        copyFileSync: (src, dest) => {
          if (src.endsWith("-wal")) throw new Error("disk full");
          copyFileSync(src, dest);
        },
      }),
    ).toThrow("disk full");

    expect(existsSync(join(targetDir, "jinn-v2.sqlite"))).toBe(false);
    expect(existsSync(join(targetDir, "jinn-v2.sqlite-wal"))).toBe(false);
    const remaining = existsSync(targetDir) ? readdirSync(targetDir) : [];
    expect(remaining).toEqual([]);
  });
});
