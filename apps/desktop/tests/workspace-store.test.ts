import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WorkspaceStore } from "../src/main/storage/workspaceStore";

const tempDirs: string[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/** The store keeps one spelling per directory; on macOS the temp root is itself a symlink. */
function canonical(path: string): string {
  return realpathSync.native(path);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("Workspaces as a file", () => {
  it("saves a named group, replaces it by id, and removes it", () => {
    const home = tempDir("jinn-ws-");
    const a = join(home, "a");
    const b = join(home, "b");
    mkdirSync(a);
    mkdirSync(b);
    const store = new WorkspaceStore(join(home, "workspaces.json"));

    const saved = store.save({ name: "项目", dirs: [a, b] });
    expect(saved.workspaces).toHaveLength(1);
    expect(saved.workspaces[0]!.dirs).toEqual([canonical(a), canonical(b)]);
    // Saving a group also remembers its directories as individual choices.
    expect(saved.recent).toEqual([canonical(a), canonical(b)]);

    const id = saved.workspaces[0]!.id;
    const renamed = store.save({ id, name: "项目 2", dirs: [a] });
    expect(renamed.workspaces).toHaveLength(1);
    expect(renamed.workspaces[0]).toMatchObject({ id, name: "项目 2", dirs: [canonical(a)] });

    expect(store.remove(id).workspaces).toEqual([]);
  });

  it("keeps recent directories newest first, once each, and capped", () => {
    const home = tempDir("jinn-recent-");
    const store = new WorkspaceStore(join(home, "workspaces.json"));
    for (let n = 0; n < 25; n += 1) {
      const dir = join(home, `d${n}`);
      mkdirSync(dir);
      store.touchRecent(dir);
    }
    expect(store.list().recent).toHaveLength(20);
    const last = canonical(join(home, "d24"));
    expect(store.list().recent[0]).toBe(last);
    store.touchRecent(join(home, "d24"));
    expect(store.list().recent.filter((path) => path === last)).toHaveLength(1);
  });

  it("refuses a group with no directory, and reads a corrupt file as empty", () => {
    const home = tempDir("jinn-ws-bad-");
    const file = join(home, "workspaces.json");
    const store = new WorkspaceStore(file);
    expect(() => store.save({ name: "空", dirs: [] })).toThrow();
    writeFileSync(file, "{not json");
    expect(store.list()).toEqual({ workspaces: [], recent: [] });
  });

  it("dedupes the same directory written two ways", () => {
    const home = tempDir("jinn-ws-dup-");
    const a = join(home, "a");
    mkdirSync(a);
    const store = new WorkspaceStore(join(home, "workspaces.json"));
    const saved = store.save({ name: "x", dirs: [a, `${a}/`, a] });
    expect(saved.workspaces[0]!.dirs).toEqual([canonical(a)]);
  });
});
