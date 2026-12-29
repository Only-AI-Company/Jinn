import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CorruptJsonFileError,
  drainStartupWarnings,
  onStartupWarning,
  recordStartupWarning,
  ensureJsonFileSync,
  modifyJsonFile,
  modifyJsonFileSync,
  peekStartupWarnings,
  readJsonFileSync,
  readJsonFileSyncOrDefault,
} from "../src/main/storage/atomicJsonStore";
import { ConfigStore } from "../src/main/storage/configStore";
import { resolveJinnPaths } from "../src/main/storage/paths";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = join(tmpdir(), `${prefix}${Math.random().toString(36).slice(2)}`);
  mkdirSync(dir, { recursive: true });
  tempDirs.push(dir);
  return dir;
}

describe("AtomicJsonStore concurrency and corruption protection", () => {
  it("survives 20 concurrent read-modify-writes on one JSON file with no ELOCKED failure and a correct final value", async () => {
    const filePath = join(makeTempDir("jinn-atomic-concurrent-"), "counter.json");
    writeFileSync(filePath, '{"count":0}\n', "utf8");

    // All 20 writers start on the same stale snapshot; the retrying lock must serialize them so
    // every increment lands (proper-lockfile defaults to retries: 0, which dies with ELOCKED).
    const results = await Promise.all(
      Array.from({ length: 20 }, () =>
        modifyJsonFile<{ count: number }>(filePath, (current) => ({
          count: (current?.count ?? 0) + 1,
        })),
      ),
    );

    expect(results).toHaveLength(20);
    expect(new Set(results.map((r) => r.count))).toHaveLength(20);
    expect(readJsonFileSync<{ count: number }>(filePath)?.count).toBe(20);
  });

  it("serializes mixed sync and async writers through the same lock", async () => {
    const filePath = join(makeTempDir("jinn-atomic-mixed-"), "mixed.json");
    writeFileSync(filePath, '{"items":[]}\n', "utf8");

    const syncWriter = Promise.resolve().then(() => {
      for (let i = 0; i < 5; i++) {
        modifyJsonFileSync<{ items: string[] }>(filePath, (current) => ({
          items: [...(current?.items ?? []), `sync-${i}`],
        }));
      }
    });
    const asyncWriters = Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        modifyJsonFile<{ items: string[] }>(filePath, (current) => ({
          items: [...(current?.items ?? []), `async-${i}`],
        })),
      ),
    );
    await Promise.all([syncWriter, asyncWriters]);

    const final = readJsonFileSync<{ items: string[] }>(filePath);
    expect(final?.items).toHaveLength(10);
    expect(final?.items.filter((item) => item.startsWith("sync-"))).toHaveLength(5);
    expect(readdirSync(dirname(filePath)).filter((name) => name.endsWith(".lock"))).toHaveLength(0);
  });

  it("backs a corrupt file up as .corrupt-<ts> and throws a structured error carrying path, backupPath and cause", async () => {
    const dir = makeTempDir("jinn-atomic-corrupt-");
    const filePath = join(dir, "data.json");
    const corruptBody = '{"providers": [ BROKEN';
    writeFileSync(filePath, corruptBody, "utf8");

    // Strict read-modify-write refuses to run on a corrupt file, and the strict read preserves
    // the original bytes as a timestamped backup instead of silently returning a default.
    let thrown: unknown;
    try {
      await modifyJsonFile<{ providers: string[] }>(filePath, () => ({ providers: ["reset"] }));
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(CorruptJsonFileError);
    const corruptError = thrown as CorruptJsonFileError;
    expect(corruptError.path).toBe(filePath);
    expect(corruptError.backupPath).toBeTruthy();
    expect((corruptError.cause as Error).message).toBeTruthy();
    expect(corruptError.message).toContain("拒绝覆盖");

    expect(readFileSync(corruptError.backupPath!, "utf8")).toBe(corruptBody);
    // The corrupt original itself stays in place — it was never overwritten by a default value.
    expect(readFileSync(filePath, "utf8")).toBe(corruptBody);

    // A repeated corruption of the same path reuses the first backup instead of piling up copies.
    let second: CorruptJsonFileError | null = null;
    try {
      readJsonFileSync(filePath);
    } catch (error) {
      second = error as CorruptJsonFileError;
    }
    expect(second?.backupPath).toBe(corruptError.backupPath);
    expect(existsSync(`${filePath}.tmp`)).toBe(false);
  });

  it("lets boot-critical config fall back to defaults while recording a startup warning with the backup location", () => {
    const home = makeTempDir("jinn-atomic-config-home-");
    const userData = makeTempDir("jinn-atomic-config-ud-");
    const paths = resolveJinnPaths({ homeDir: home, userDataDir: userData });
    const corruptConfig = '{ "theme": "dark", OOPS';
    writeFileSync(paths.configFile, corruptConfig, "utf8");

    const store = new ConfigStore(paths);
    const config = store.getConfig();

    // The app keeps running on defaults instead of crashing, and the problem is not silent.
    expect(config.theme).toBe("dark");
    expect(config.schemaVersion).toBe(1);
    const warning = peekStartupWarnings().find((w) => w.path === paths.configFile);
    expect(warning?.backupPath).toBeTruthy();
    expect(warning?.backupPath).toContain(".corrupt-");
    expect(readFileSync(warning!.backupPath!, "utf8")).toBe(corruptConfig);

    expect(drainStartupWarnings().length).toBeGreaterThanOrEqual(1);
    expect(drainStartupWarnings()).toHaveLength(0);
  });

  it("a warning recorded after boot reaches whoever is watching, once per file", () => {
    const dir = makeTempDir("jinn-atomic-late-");
    const filePath = join(dir, "late.json");
    writeFileSync(filePath, "still not json", "utf8");
    const seen: string[] = [];
    const stop = onStartupWarning((warning) => seen.push(warning.path));
    try {
      readJsonFileSyncOrDefault<Record<string, unknown>>(filePath, {});
      // The same file again is not reported a second time.
      readJsonFileSyncOrDefault<Record<string, unknown>>(filePath, {});
      recordStartupWarning({ path: join(dir, "other.json"), backupPath: null, message: "another" });
    } finally {
      stop();
    }
    recordStartupWarning({ path: join(dir, "third.json"), backupPath: null, message: "after" });

    expect(seen).toEqual([filePath, join(dir, "other.json")]);
  });

  it("resilient reads record warnings while strict reads throw, for the same corrupt file", () => {
    const filePath = join(makeTempDir("jinn-atomic-flavors-"), "flags.json");
    writeFileSync(filePath, "not json at all", "utf8");

    expect(readJsonFileSyncOrDefault<{ models: string[] }>(filePath, { models: [] })).toEqual({ models: [] });
    expect(peekStartupWarnings().some((w) => w.path === filePath)).toBe(true);
    expect(() => readJsonFileSync(filePath)).toThrow(CorruptJsonFileError);
  });

  it("creates the initial file inside the lock and never rewrites an existing one", () => {
    const dir = makeTempDir("jinn-atomic-ensure-");
    const filePath = join(dir, "state.json");
    ensureJsonFileSync(filePath, { seeded: true });
    expect(readJsonFileSync<{ seeded: boolean }>(filePath)?.seeded).toBe(true);

    ensureJsonFileSync(filePath, { seeded: false });
    expect(readJsonFileSync<{ seeded: boolean }>(filePath)?.seeded).toBe(true);
    expect(readdirSync(dir).filter((name) => name.endsWith(".lock"))).toHaveLength(0);
  });
});
