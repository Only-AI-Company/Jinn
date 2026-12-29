import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { preserveLegacyArchive, preservedArchives } from "../src/main/memory/memoryArchiveUpgrade";

/**
 * The archive an earlier version wrote under the notes, where it could replace one. Its opening
 * says the system wrote it; it does not say the rest can be rebuilt. Until 2026-12-14 the file was
 * renamed onto the system archive and rebuilt from the ledger at once, and whatever the person had
 * added to it was gone.
 */

const OPENING = "# 记忆归档\n\n从 MEMORY.md 移出的低频或长篇条目，按需读取。\n";
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function make(): string {
  const dir = mkdtempSync(join(tmpdir(), "jinn-archive-upgrade-"));
  dirs.push(dir);
  return dir;
}

describe("an archive an earlier version wrote under the notes", () => {
  it("is kept whole under a name no note has, and only then taken out of the notes", () => {
    const dir = make();
    const old = `${OPENING}\n## 规则\n\n- 一条旧归档\n\n手写的一行\n`;
    writeFileSync(join(dir, "archive.md"), old);
    expect(preserveLegacyArchive(dir)).toBe(".archive.before-upgrade.md");
    expect(existsSync(join(dir, "archive.md"))).toBe(false);
    expect(readFileSync(join(dir, ".archive.before-upgrade.md"), "utf8")).toBe(old);
    // Nothing is in a ledger: the next starts find the copy and make no other.
    expect(preserveLegacyArchive(dir)).toBe(".archive.before-upgrade.md");
    expect(preservedArchives(dir)).toEqual([".archive.before-upgrade.md"]);
  });

  it("is left as it is when it does not open as the system's own", () => {
    const dir = make();
    writeFileSync(join(dir, "archive.md"), "my own note under that name\n");
    expect(preserveLegacyArchive(dir)).toBeNull();
    expect(readFileSync(join(dir, "archive.md"), "utf8")).toBe("my own note under that name\n");
    expect(readdirSync(dir)).toEqual(["archive.md"]);
  });

  it("finishes a start that was cut after the copy, and never writes over a copy that differs", () => {
    const dir = make();
    const old = `${OPENING}\n## 规则\n\n- 一条旧归档\n`;
    // Cut between the copy and the removal: both are there and hold the same bytes.
    writeFileSync(join(dir, "archive.md"), old);
    writeFileSync(join(dir, ".archive.before-upgrade.md"), old);
    expect(preserveLegacyArchive(dir)).toBe(".archive.before-upgrade.md");
    expect(existsSync(join(dir, "archive.md"))).toBe(false);
    expect(preservedArchives(dir)).toEqual([".archive.before-upgrade.md"]);

    // A copy cut in the middle, or an older original brought back by a backup, is not written over.
    writeFileSync(join(dir, ".archive.before-upgrade.md"), OPENING);
    writeFileSync(join(dir, "archive.md"), old);
    expect(preserveLegacyArchive(dir)).toBe(".archive.before-upgrade.2.md");
    expect(readFileSync(join(dir, ".archive.before-upgrade.md"), "utf8")).toBe(OPENING);
    expect(readFileSync(join(dir, ".archive.before-upgrade.2.md"), "utf8")).toBe(old);
    expect(preservedArchives(dir)).toEqual([".archive.before-upgrade.md", ".archive.before-upgrade.2.md"]);
  });

  it("lists the copies in the order they were made, past nine", () => {
    const dir = make();
    for (const name of [".archive.before-upgrade.10.md", ".archive.before-upgrade.2.md", ".archive.before-upgrade.md"]) {
      writeFileSync(join(dir, name), OPENING);
    }
    expect(preservedArchives(dir)).toEqual([".archive.before-upgrade.md", ".archive.before-upgrade.2.md", ".archive.before-upgrade.10.md"]);
  });
});
