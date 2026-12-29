import { createClient, type Client } from "@libsql/client";

/**
 * The last line of defence for the storage contract: after migration, the database must contain
 * every table, column and index the fresh-install schema declares. A mismatch means a schema change
 * skipped versioning — the failure starts here instead of as an "undefined column" crash in a page
 * much later. Extra columns are tolerated: old releases have left harmless leftovers the app no
 * longer reads.
 */

export interface SchemaDrift {
  readonly table: string;
  readonly missingTable: boolean;
  readonly missingColumns: readonly string[];
  readonly missingIndexes: readonly string[];
}

/**
 * Creates any table the database does not have yet, so the versioned steps can act on it. Runs
 * before the steps: an unversioned database may predate a whole table. `stripColumns` names the
 * columns that still-pending migrations will ADD COLUMN — a released `INSERT … SELECT *` rebuild
 * assumes the table's shape matches its own step, so a table created for THIS database's version
 * must not carry them yet (its own step adds them in turn). Indexes are deliberately not created
 * here — an index over a column an old table has not gained yet would fail; the full schema runs
 * after the steps.
 */
export async function createMissingTables(
  client: Client,
  freshSchemaSql: string,
  stripColumns?: ReadonlyMap<string, readonly string[]>,
): Promise<readonly string[]> {
  const reference = createClient({ url: ":memory:" });
  try {
    await reference.executeMultiple(freshSchemaSql);
    const existing = new Set(await tableNames(client));
    const created: string[] = [];
    for (const table of await tableNames(reference)) {
      if (existing.has(table)) continue;
      const definition = await reference.execute({
        sql: "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?",
        args: [table],
      });
      const sql = definition.rows[0]?.sql;
      if (typeof sql === "string" && sql.length > 0) {
        await client.execute(stripPendingColumns(sql, table, stripColumns?.get(table)));
        created.push(table);
      }
    }
    return created;
  } finally {
    reference.close();
  }
}

/**
 * Removes the given column definitions from a CREATE TABLE body. schema.sql writes one column per
 * line, so dropping whole lines is exact; a column not present in the statement changes nothing.
 * A removed line can leave the new last column line with a dangling comma before the closer —
 * that trailing comma is cleaned too.
 */
function stripPendingColumns(createSql: string, table: string, columns?: readonly string[]): string {
  if (!columns?.length) return createSql;
  const names = new Set(columns.map((column) => column.toLowerCase()));
  const lines = createSql.split("\n");
  const kept = lines.filter((line) => {
    const match = line.trim().match(/^"?([a-zA-Z_][a-zA-Z0-9_]*)"?\b/);
    return !(match && names.has(match[1]!.toLowerCase()));
  });
  if (kept.length === lines.length) return createSql;
  for (let index = kept.length - 1; index >= 0; index -= 1) {
    const line = kept[index]!;
    if (/^\s*\)/.test(line)) continue; // the closing line itself
    if (line.trimEnd().endsWith(",")) kept[index] = line.replace(/,\s*$/, "");
    break;
  }
  return kept.join("\n");
}

export async function findSchemaDrift(client: Client, freshSchemaSql: string): Promise<readonly SchemaDrift[]> {
  const reference = createClient({ url: ":memory:" });
  try {
    await reference.executeMultiple(freshSchemaSql);
    const expectedTables = await tableNames(reference);
    const actualTables = new Set(await tableNames(client));
    const drift: SchemaDrift[] = [];
    for (const table of expectedTables) {
      if (!actualTables.has(table)) {
        drift.push({ table, missingTable: true, missingColumns: [], missingIndexes: [] });
        continue;
      }
      const expectedColumns = await columnNames(reference, table);
      const actualColumns = new Set(await columnNames(client, table));
      const missingColumns = expectedColumns.filter((column) => !actualColumns.has(column));
      const actualIndexes = new Set(await indexNames(client, table));
      const missingIndexes = (await indexNames(reference, table)).filter((index) => !actualIndexes.has(index));
      if (missingColumns.length > 0 || missingIndexes.length > 0) {
        drift.push({ table, missingTable: false, missingColumns, missingIndexes });
      }
    }
    return drift;
  } finally {
    reference.close();
  }
}

export function schemaDriftMessage(drift: readonly SchemaDrift[], backupPath: string | null): string {
  const parts = drift.map((entry) => {
    if (entry.missingTable) return `缺少表「${entry.table}」`;
    const missing = [
      ...entry.missingColumns.map((column) => `列 ${column}`),
      ...entry.missingIndexes.map((index) => `索引 ${index}`),
    ];
    return `表「${entry.table}」缺少${missing.join("、")}`;
  });
  const backup = backupPath ? `升级前的数据库副本在 ${backupPath}，可用它恢复。` : "";
  return `数据库结构与当前应用不一致：${parts.join("；")}。为避免带着错误的结构启动，应用没有打开这份数据；数据库文件没有被修改。${backup}请确认这次结构变更是否补了迁移后再启动。`;
}

async function tableNames(client: Client): Promise<string[]> {
  const result = await client.execute("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name");
  return result.rows.map((row) => String(row.name));
}

async function columnNames(client: Client, table: string): Promise<string[]> {
  const result = await client.execute(`PRAGMA table_info(${table})`);
  return result.rows.map((row) => String(row.name));
}

async function indexNames(client: Client, table: string): Promise<string[]> {
  const result = await client.execute({
    sql: "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL ORDER BY name",
    args: [table],
  });
  return result.rows.map((row) => String(row.name));
}
