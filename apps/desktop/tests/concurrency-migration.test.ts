import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";
import { writeFileSync } from "node:fs";

import { DEFAULT_APP_CONFIG } from "../src/main/storage/configDefaults";
import { ConfigStore } from "../src/main/storage/configStore";
import { resolveJinnPaths } from "../src/main/storage/paths";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function rig(): { store: ConfigStore; configPath: string } {
  const dir = mkdtempSync(join(tmpdir(), "jinn-concurrency-migration-"));
  tempDirs.push(dir);
  const paths = resolveJinnPaths({ homeDir: join(dir, "home"), userDataDir: join(dir, "data") });
  const store = new ConfigStore(paths);
  return { store, configPath: paths.configFile };
}

describe("S1 rhythm concurrency migration (I-3)", () => {
  it("lifts a legacy default of 1 to 3 exactly once (S1 review R-1)", () => {
    const { store, configPath } = rig();
    store.ensureInitialized();
    // Simulate a pre-S1 install: the config carries the old default without the flag.
    const raw = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
    raw.maxConcurrentRhythms = 1;
    delete raw.legacyRhythmConcurrencyMigrated;
    writeFileSync(configPath, JSON.stringify({ ...raw, schemaVersion: 1 }), "utf8");

    store.ensureInitialized();
    expect(store.getConfig().maxConcurrentRhythms).toBe(3);
    const after = JSON.parse(readFileSync(configPath, "utf8")) as { legacyRhythmConcurrencyMigrated?: boolean };
    expect(after.legacyRhythmConcurrencyMigrated).toBe(true);

    // Re-running ensureInitialized is idempotent.
    store.ensureInitialized();
    expect(store.getConfig().maxConcurrentRhythms).toBe(3);
  });

  it("keeps a deliberate 1 that was set after the migration (S1 review I-3)", () => {
    const { store, configPath } = rig();
    store.ensureInitialized();
    // The user explicitly narrows to 1 after the migration.
    store.updateConfig({ maxConcurrentRhythms: 1 });
    // A restart must NOT lift it again: the flag marks the install as migrated.
    store.ensureInitialized();
    expect(store.getConfig().maxConcurrentRhythms).toBe(1);
    expect(JSON.parse(readFileSync(configPath, "utf8"))).toMatchObject({ maxConcurrentRhythms: 1, legacyRhythmConcurrencyMigrated: true });
  });

  it("keeps a deliberate 1 on a fresh install (flag ships pre-set)", () => {
    const { store, configPath } = rig();
    store.ensureInitialized();
    expect(store.getConfig().maxConcurrentRhythms).toBe(3);
    expect(JSON.parse(readFileSync(configPath, "utf8"))).toMatchObject({ legacyRhythmConcurrencyMigrated: true });
    store.updateConfig({ maxConcurrentRhythms: 1 });
    store.ensureInitialized();
    expect(store.getConfig().maxConcurrentRhythms).toBe(1);
  });

  it("marks a legacy non-1 config as migrated without touching its value (S1 review R-5)", () => {
    const { store, configPath } = rig();
    store.ensureInitialized();
    // A pre-S1 install that had an explicit non-default value: the flag is absent but the value
    // must survive the migration untouched, and a later deliberate 1 must then stick.
    const raw = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
    raw.maxConcurrentRhythms = 5;
    delete raw.legacyRhythmConcurrencyMigrated;
    writeFileSync(configPath, JSON.stringify({ ...raw, schemaVersion: 1 }), "utf8");

    store.ensureInitialized();
    expect(store.getConfig().maxConcurrentRhythms).toBe(5);
    expect(JSON.parse(readFileSync(configPath, "utf8"))).toMatchObject({ maxConcurrentRhythms: 5, legacyRhythmConcurrencyMigrated: true });
  });
});
