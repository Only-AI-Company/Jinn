import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isSystemArchive } from "./memoryConsolidator";

/** The name an earlier version wrote the system archive under — where the notes are listed. */
export const LEGACY_ARCHIVE_FILE_NAME = "archive.md";

/** What the copies of such an archive are called; no note is (they are hidden). */
export const PRESERVED_ARCHIVE_PREFIX = ".archive.before-upgrade";

/** The copies kept so far, first made first. */
export function preservedArchives(memoryDir: string): string[] {
  if (!existsSync(memoryDir)) return [];
  return readdirSync(memoryDir)
    .filter((name) => name.startsWith(PRESERVED_ARCHIVE_PREFIX) && name.endsWith(".md"))
    .sort((a, b) => copyNumber(a) - copyNumber(b));
}

function copyNumber(name: string): number {
  const n = Number(name.slice(PRESERVED_ARCHIVE_PREFIX.length, -".md".length).replace(/^\./u, ""));
  return Number.isInteger(n) && n >= 1 ? n : 1;
}

function freeName(memoryDir: string): string {
  for (let n = 1; ; n += 1) {
    const name = `${PRESERVED_ARCHIVE_PREFIX}${n === 1 ? "" : `.${n}`}.md`;
    if (!existsSync(join(memoryDir, name))) return name;
  }
}

/**
 * The archive an earlier version wrote under the notes, kept whole before anything is written over
 * it. Its opening says the system wrote its beginning; it does not say the rest can be rebuilt from
 * the ledger — the person may have added to it, and the archive is not among the kept versions. So
 * the file is copied first, under a name no note has, and only then, once the copy is on disk, is
 * the one under the notes removed. Until 2026-12-14 it was renamed onto the system archive and
 * rebuilt at once, and whatever had been appended to it was gone.
 *
 * Starting again finds the copy and only finishes. A copy that does not hold the same bytes is never
 * written over: it may be one the start was cut in the middle of, or an original brought back by an
 * older backup, and another copy is made beside it.
 *
 * The name of the copy to tell of, or null when there is none.
 */
export function preserveLegacyArchive(memoryDir: string): string | null {
  const kept = preservedArchives(memoryDir);
  const legacy = join(memoryDir, LEGACY_ARCHIVE_FILE_NAME);
  if (!existsSync(legacy) || !isSystemArchive(readFileSync(legacy, "utf8"))) return kept.at(-1) ?? null;
  const bytes = readFileSync(legacy);
  const same = kept.find((name) => readFileSync(join(memoryDir, name)).equals(bytes));
  if (same === undefined) {
    const name = freeName(memoryDir);
    writeFileSync(join(memoryDir, name), bytes, { flush: true });
    kept.push(name);
  }
  rmSync(legacy);
  return kept.at(-1) ?? null;
}
