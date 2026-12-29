import { readdirSync, rmSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { Client } from "@libsql/client";

/**
 * A copy of the database as it was before a migration ran, written beside it with one `VACUUM INTO`
 * (a consistent snapshot that includes the WAL) and named for the versions it stood between. Keeps
 * the newest few and removes older ones, so an upgrade always has a way back without a growing pile.
 */

const MARKER = ".before-migration-";
const DEFAULT_KEEP = 5;

export async function writePreMigrationBackup(
  client: Client,
  databasePath: string,
  from: number,
  to: number,
  keep: number = DEFAULT_KEEP,
): Promise<string> {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const target = `${databasePath}${MARKER}v${from}-to-v${to}-${stamp}`;
  try {
    // The path is built here, never taken from input; still, quote it the way SQLite expects.
    await client.execute(`VACUUM INTO '${target.replaceAll("'", "''")}'`);
  } catch (error) {
    throw new Error(
      `升级前的数据库备份没有写成（${target}）：${String(error)}。为了数据安全，本次升级没有执行，数据库未被改动。请检查磁盘空间和目录权限后重试。`,
    );
  }
  prunePreMigrationBackups(databasePath, keep);
  return target;
}

function prunePreMigrationBackups(databasePath: string, keep: number): void {
  if (keep < 0) return;
  const dir = dirname(databasePath);
  const prefix = `${basename(databasePath)}${MARKER}`;
  try {
    const copies = readdirSync(dir)
      .filter((name) => name.startsWith(prefix))
      .map((name) => ({ name, modified: statSync(join(dir, name)).mtimeMs }))
      .sort((left, right) => right.modified - left.modified);
    for (const old of copies.slice(keep)) {
      rmSync(join(dir, old.name), { force: true });
    }
  } catch (error) {
    // A copy that cannot be pruned is clutter, never a reason to block the upgrade.
    console.warn(`[Jinn Storage] could not prune old migration backups: ${String(error)}`);
  }
}
