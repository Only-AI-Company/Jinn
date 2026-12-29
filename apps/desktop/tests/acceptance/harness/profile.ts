import { createClient } from "@libsql/client";
import { copyFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AppDirs } from "./launchApp";

export interface ProfileRow {
  readonly [column: string]: unknown;
}

/**
 * Reads what the app recorded in its own database (approvals, the audit of outward actions, jobs) the
 * way an outsider must: a copy of the files, opened on its own, never the one the app has open.
 */
export async function readProfileRows(dirs: AppDirs, sql: string, args: readonly string[] = []): Promise<ProfileRow[]> {
  const dir = mkdtempSync(join(tmpdir(), "jinn-acceptance-db-"));
  const source = join(dirs.userData, "jinn-v2.sqlite");
  const copy = join(dir, "jinn-v2.sqlite");
  try {
    copyFileSync(source, copy);
    for (const suffix of ["-wal", "-shm"]) {
      if (existsSync(source + suffix)) copyFileSync(source + suffix, copy + suffix);
    }
    const client = createClient({ url: `file:${copy}` });
    try {
      const result = await client.execute({ sql, args: [...args] });
      return result.rows.map((row) => ({ ...row }));
    } finally {
      await client.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
