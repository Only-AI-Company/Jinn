import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { createClient, type Client } from "@libsql/client";
import {
  BACKUP_ARCHIVE_FORMAT,
  BACKUP_ARCHIVE_VERSION,
  type BackupArchiveFileEntry,
  type BackupArchiveInspection,
  type BackupArchiveManifest,
  type BackupArchiveSummary,
  type BackupRestorePreparation,
  type BackupRestoreResult,
  type BackupRestoreStatus,
} from "@shared/backup";
import { CANONICAL_TABLE_NAMES, openJinnDatabase } from "../storage/database";
import { LATEST_VERSION } from "../storage/migrations";
import { redactJsonFile, redactMcpJson } from "./backupService";

export const BACKUP_ARCHIVE_DATABASE_PATH = "database/jinn-v2.sqlite";
export const BACKUP_ARCHIVE_INCLUDED_PATHS: readonly string[] = [
  "config.json",
  "permissions.json",
  "permissions.json.presets.json",
  "partners.json",
  "partners",
  "pi/settings.json",
  "pi/mcp.json",
  "MEMORY.md",
  "memory",
  "skills",
  "extensions",
  "sessions",
  "blobs",
  "apps",
  "workspaces.json",
  "browser-mandates.json",
  "inbox-sources.json",
  "notifications.json",
];
const BACKUP_ARCHIVE_INCLUDED_SET: ReadonlySet<string> = new Set(BACKUP_ARCHIVE_INCLUDED_PATHS);

function isAllowedArchiveFilePath(rel: string): boolean {
  return BACKUP_ARCHIVE_INCLUDED_PATHS.some((root) => rel === root || rel.startsWith(`${root}/`));
}

const EXCLUDES: readonly string[] = [
  "macOS 钥匙串与 Jinn 凭据库（API Key、加密密钥）不包含；恢复后需重新授权或填写",
  "供应商/模型配置与浏览器身份登录态不包含；恢复后需重新配置或登录",
  "文本配置文件中的明文凭据形状的值以及 MCP env/headers 中非 keychain: 的值已替换为占位符；恢复后需重新绑定",
  "可恢复归档包含完整 SQLite 业务数据库快照以保证可恢复性，未对数据库单元格改写脱敏（如需全表脱敏可读导出请使用 JSON 备份）；请妥善保管归档目录",
  "符号链接不跟随，列在 skipped 中；不会删除或恢复链接指向的真实目录",
];
const MARKER_FILE = "restore-pending.json";
const RESULT_FILE = "restore-result.json";

function sha256(bytes: Buffer | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function safeRelative(raw: string): string | null {
  if (!raw || raw.includes("\0") || raw.includes("\\") || raw.startsWith("/") || isAbsolute(raw)) return null;
  const parts = raw.split("/");
  if (parts.some((part) => part === "" || part === "." || part === "..")) return null;
  return parts.join("/");
}

function isInside(root: string, target: string): boolean {
  const rel = relative(resolve(root), resolve(target));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function mkdirFresh(dir: string): void {
  if (existsSync(dir)) {
    if (lstatSync(dir).isSymbolicLink()) throw new Error(`目标位置是符号链接，已拒绝写入：${dir}`);
    if (readdirSync(dir).length > 0) throw new Error(`目标位置已存在且不是空目录，未覆盖：${dir}`);
    return;
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
}

function copyTreeToArchive(
  homeDir: string,
  archiveDir: string,
  sourcePath: string,
  files: BackupArchiveFileEntry[],
  skipped: { path: string; reason: string }[],
  redactedFiles: string[],
  state: { redactedValues: number },
): void {
  const full = join(homeDir, ...sourcePath.split("/"));
  let stat;
  try { stat = lstatSync(full); } catch { return; }
  if (stat.isSymbolicLink()) {
    skipped.push({ path: sourcePath, reason: "link" });
    return;
  }
  if (stat.isDirectory()) {
    for (const name of readdirSync(full).sort()) {
      if (name === ".git" || name === "node_modules") {
        skipped.push({ path: `${sourcePath}/${name}`, reason: "excluded-directory" });
        continue;
      }
      copyTreeToArchive(homeDir, archiveDir, `${sourcePath}/${name}`, files, skipped, redactedFiles, state);
    }
    return;
  }
  if (!stat.isFile()) {
    skipped.push({ path: sourcePath, reason: "special-file" });
    return;
  }
  const raw = readFileSync(full);
  let output: Buffer = raw;
  const isBinary = raw.includes(0);
  if (!isBinary) {
    const text = raw.toString("utf8");
    const mcp = sourcePath === "pi/mcp.json" || sourcePath === "pi/settings.json";
    const result = mcp ? redactMcpJson(text) : redactJsonFile(text);
    if (result.count > 0) {
      state.redactedValues += result.count;
      redactedFiles.push(sourcePath);
    }
    output = Buffer.from(result.text, "utf8");
  }
  const target = join(archiveDir, "files", ...sourcePath.split("/"));
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  writeFileSync(target, output, { mode: 0o600 });
  files.push({ path: sourcePath, size: output.byteLength, sha256: sha256(output) });
}

async function snapshotDatabase(client: Client, targetFile: string): Promise<void> {
  mkdirSync(dirname(targetFile), { recursive: true, mode: 0o700 });
  if (existsSync(targetFile)) rmSync(targetFile, { force: true });
  await client.execute(`VACUUM INTO '${targetFile.replaceAll("'", "''")}'`);
}

/**
 * Collaboration history is logically referenced (no SQL foreign keys, like the rest of the
 * schema): a snapshot whose events lost their card, or whose card lost its Task, must not restore
 * silently — the deletion rules prevent this while live, so finding one here means the snapshot
 * was already broken when it was taken. Absent or pre-v18 snapshots have nothing to check.
 */
export async function collaborationOrphanIssues(client: Client, version: number): Promise<readonly string[]> {
  if (version < 18) return [];
  const tables = new Set(
    (await client.execute("SELECT name FROM sqlite_master WHERE type = 'table'")).rows.map((row) => String(row.name)),
  );
  if (!tables.has("task_collaboration") || !tables.has("task_collaboration_events")) return [];
  const issues: string[] = [];
  const orphanEvents = await client.execute(
    "SELECT DISTINCT task_id FROM task_collaboration_events WHERE task_id NOT IN (SELECT task_id FROM task_collaboration) LIMIT 5",
  );
  if (orphanEvents.rows.length > 0) {
    issues.push(`协作事件没有对应的协作卡：${orphanEvents.rows.map((row) => String(row.task_id)).join("、")}`);
  }
  const orphanSnapshots = await client.execute(
    "SELECT task_id FROM task_collaboration WHERE task_id NOT IN (SELECT id FROM tasks) LIMIT 5",
  );
  if (orphanSnapshots.rows.length > 0) {
    issues.push(`协作卡指向的任务已不存在：${orphanSnapshots.rows.map((row) => String(row.task_id)).join("、")}`);
  }
  return issues;
}

export async function exportBackupArchive(input: {
  readonly homeDir: string;
  readonly dbClient: Client;
  readonly appVersion: string;
  readonly targetDir: string;
}): Promise<BackupArchiveSummary> {
  const targetDir = resolve(input.targetDir);
  const homeDir = resolve(input.homeDir);
  if (BACKUP_ARCHIVE_INCLUDED_PATHS.some((rel) => isInside(join(homeDir, ...rel.split("/")), targetDir))) {
    throw new Error("可恢复备份目标不能放在会被备份的 Jinn 数据目录内，否则会把备份套进自己；请选择数据目录之外的位置。");
  }
  mkdirFresh(targetDir);
  const files: BackupArchiveFileEntry[] = [];
  const skipped: { path: string; reason: string }[] = [];
  const redactedFiles: string[] = [];
  const state = { redactedValues: 0 };
  const includedPaths = [...BACKUP_ARCHIVE_INCLUDED_PATHS];
  for (const path of includedPaths) {
    copyTreeToArchive(homeDir, targetDir, path, files, skipped, redactedFiles, state);
  }
  const dbTarget = join(targetDir, ...BACKUP_ARCHIVE_DATABASE_PATH.split("/"));
  await snapshotDatabase(input.dbClient, dbTarget);
  const dbBytes = readFileSync(dbTarget);
  const probeClient = createReadOnlyDb(dbTarget);
  let schemaVersion = 0;
  try {
    const versionRes = await probeClient.execute("PRAGMA user_version");
    schemaVersion = Number(versionRes.rows[0]?.user_version ?? 0);
  } finally {
    probeClient.close();
  }
  const createdAt = new Date().toISOString();
  const manifest: BackupArchiveManifest = {
    format: BACKUP_ARCHIVE_FORMAT,
    version: BACKUP_ARCHIVE_VERSION,
    createdAt,
    appVersion: input.appVersion,
    databaseVersion: schemaVersion,
    includedPaths,
    files,
    database: { path: BACKUP_ARCHIVE_DATABASE_PATH, size: dbBytes.byteLength, sha256: sha256(dbBytes), schemaVersion },
    skipped,
    redactedValues: state.redactedValues,
    redactedFiles: [...new Set(redactedFiles)].sort(),
    excluded: [...EXCLUDES],
  };
  const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
  const temp = join(targetDir, `.manifest-${randomUUID()}.tmp`);
  writeFileSync(temp, manifestText, { mode: 0o600 });
  renameSync(temp, join(targetDir, "manifest.json"));
  return {
    path: targetDir,
    files: files.length,
    bytes: files.reduce((sum, file) => sum + file.size, 0) + dbBytes.byteLength,
    databaseVersion: schemaVersion,
    redactedValues: state.redactedValues,
    skipped: skipped.length,
    createdAt,
  };
}

function createReadOnlyDb(path: string): Client {
  return createClient({ url: `file:${path}` });
}

function parseManifest(raw: unknown): BackupArchiveManifest {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("manifest.json 不是对象。");
  const m = raw as Partial<BackupArchiveManifest>;
  if (m.format !== BACKUP_ARCHIVE_FORMAT) throw new Error("这不是 Jinn 的可恢复备份（format 不匹配）。");
  if (m.version !== BACKUP_ARCHIVE_VERSION) throw new Error(`不支持的可恢复备份版本：${String(m.version)}（当前只支持 v${BACKUP_ARCHIVE_VERSION}）。`);
  if (typeof m.createdAt !== "string" || typeof m.appVersion !== "string") throw new Error("manifest 缺少创建时间或应用版本。");
  if (typeof m.databaseVersion !== "number" || !Number.isFinite(m.databaseVersion)) throw new Error("manifest 缺少数据库版本。");
  if (
    !Array.isArray(m.includedPaths) ||
    m.includedPaths.some((p) => {
      const rel = typeof p === "string" ? safeRelative(p) : null;
      return rel === null || !BACKUP_ARCHIVE_INCLUDED_SET.has(rel);
    })
  ) {
    throw new Error("manifest 的 includedPaths 路径不安全或超出备份白名单。");
  }
  if (!Array.isArray(m.files)) throw new Error("manifest 缺少文件清单。");
  for (const file of m.files) {
    const rel = typeof file?.path === "string" ? safeRelative(file.path) : null;
    if (rel === null || !isAllowedArchiveFilePath(rel) || typeof file.size !== "number" || typeof file.sha256 !== "string") {
      throw new Error(`manifest 的文件路径不安全或超出备份白名单：${String(file?.path)}`);
    }
  }
  if (!m.database || typeof m.database !== "object" || safeRelative(m.database.path) !== BACKUP_ARCHIVE_DATABASE_PATH) {
    throw new Error("manifest 的数据库快照路径不安全或不合法。");
  }
  if (typeof m.database.size !== "number" || typeof m.database.sha256 !== "string" || typeof m.database.schemaVersion !== "number") {
    throw new Error("manifest 的数据库快照条目不完整。");
  }
  if (!Array.isArray(m.skipped) || !Array.isArray(m.redactedFiles) || !Array.isArray(m.excluded) || typeof m.redactedValues !== "number") {
    throw new Error("manifest 缺少跳过/脱敏/排除说明。");
  }
  return m as BackupArchiveManifest;
}

function readManifest(archiveDir: string): BackupArchiveManifest {
  const manifestPath = join(archiveDir, "manifest.json");
  if (!existsSync(manifestPath)) throw new Error("备份目录里没有 manifest.json；无法识别这份备份。");
  const stat = lstatSync(manifestPath);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("manifest.json 不是普通文件，已拒绝读取。");
  return parseManifest(JSON.parse(readFileSync(manifestPath, "utf8")) as unknown);
}

async function inspectArchive(archiveDir: string, maxSupportedVersion: number): Promise<{
  readonly manifest: BackupArchiveManifest;
  readonly issues: string[];
  readonly warnings: string[];
  readonly totalBytes: number;
}> {
  const abs = resolve(archiveDir);
  const issues: string[] = [];
  const warnings: string[] = [];
  let manifest: BackupArchiveManifest;
  try {
    if (!existsSync(abs)) throw new Error("备份目录不存在。");
    if (lstatSync(abs).isSymbolicLink() || !statSync(abs).isDirectory()) throw new Error("备份目录不是普通目录。");
    manifest = readManifest(abs);
  } catch (error) {
    return {
      manifest: { format: BACKUP_ARCHIVE_FORMAT, version: BACKUP_ARCHIVE_VERSION, createdAt: "", appVersion: "", databaseVersion: 0, includedPaths: [], files: [], database: { path: "", size: 0, sha256: "", schemaVersion: 0 }, skipped: [], redactedValues: 0, redactedFiles: [], excluded: [] },
      issues: [error instanceof Error ? error.message : String(error)],
      warnings: [],
      totalBytes: 0,
    };
  }
  let totalBytes = 0;
  for (const file of manifest.files) {
    const rel = safeRelative(file.path);
    if (!rel) { issues.push(`文件路径不安全：${file.path}`); continue; }
    const full = join(abs, "files", ...rel.split("/"));
    try {
      const stat = lstatSync(full);
      if (!stat.isFile() || stat.isSymbolicLink()) { issues.push(`备份文件不是普通文件：${rel}`); continue; }
      const bytes = readFileSync(full);
      if (bytes.byteLength !== file.size) issues.push(`文件大小不符：${rel}（清单 ${file.size}，实际 ${bytes.byteLength}）`);
      if (sha256(bytes) !== file.sha256) issues.push(`文件校验和不符：${rel}`);
      totalBytes += bytes.byteLength;
    } catch {
      issues.push(`备份文件缺失：${rel}`);
    }
  }
  const dbRel = safeRelative(manifest.database.path);
  if (!dbRel) issues.push("数据库快照路径不安全。");
  else {
    const dbFull = join(abs, ...dbRel.split("/"));
    try {
      const stat = lstatSync(dbFull);
      if (!stat.isFile() || stat.isSymbolicLink()) issues.push("数据库快照不是普通文件。");
      else {
        const bytes = readFileSync(dbFull);
        if (bytes.byteLength !== manifest.database.size) issues.push("数据库快照大小与清单不符。");
        if (sha256(bytes) !== manifest.database.sha256) issues.push("数据库快照校验和与清单不符。");
        const client = createReadOnlyDb(dbFull);
        try {
          const integrity = await client.execute("PRAGMA integrity_check");
          const ok = String(integrity.rows[0]?.integrity_check ?? "");
          if (ok !== "ok") issues.push(`数据库快照完整性检查失败：${ok}`);
          const versionRes = await client.execute("PRAGMA user_version");
          const version = Number(versionRes.rows[0]?.user_version ?? 0);
          if (version !== manifest.database.schemaVersion) issues.push(`数据库快照版本 ${version} 与清单 ${manifest.database.schemaVersion} 不符。`);
          if (version > maxSupportedVersion) issues.push(`备份数据库版本 ${version} 高于当前应用最高支持版本 ${maxSupportedVersion}；请升级应用后再恢复。`);
          const tables = new Set((await client.execute("SELECT name FROM sqlite_master WHERE type = 'table'")).rows.map((row) => String(row.name)));
          // Canonical tables added by later migrations may lawfully be absent from older snapshots:
          // a v16 backup must still restore. Keep this map in sync with `migrations.ts`.
          const introducedByMigration: Readonly<Record<string, number>> = {
            partner_job_events: 17,
            task_collaboration: 18,
            task_collaboration_events: 18,
            thread_session_segments: 19,
            task_dependencies: 21,
            resource_leases: 24,
            action_proposals: 25,
          };
          for (const table of CANONICAL_TABLE_NAMES) {
            const since = introducedByMigration[table];
            if (since !== undefined && version < since) continue;
            if (!tables.has(table)) issues.push(`数据库快照缺少核心表：${table}`);
          }
          issues.push(...(await collaborationOrphanIssues(client, version)));
        } finally {
          client.close();
        }
      }
    } catch (error) {
      issues.push(`数据库快照无法读取：${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (manifest.skipped.length > 0) warnings.push(`导出时有 ${manifest.skipped.length} 个条目未包含（${manifest.skipped.slice(0, 3).map((s) => `${s.path}:${s.reason}`).join("、")}${manifest.skipped.length > 3 ? " 等" : ""}）。`);
  if (manifest.redactedValues > 0) warnings.push(`有 ${manifest.redactedValues} 处像凭据的值已替换为占位符；恢复后需要重新填写或绑定密钥。`);
  if (manifest.excluded.length > 0) warnings.push(...manifest.excluded);
  return { manifest, issues, warnings, totalBytes };
}

export async function inspectBackupArchive(archiveDir: string, maxSupportedVersion = LATEST_VERSION): Promise<BackupArchiveInspection> {
  const result = await inspectArchive(archiveDir, maxSupportedVersion);
  return {
    ok: result.issues.length === 0,
    archivePath: resolve(archiveDir),
    manifest: result.issues.length === 0 ? result.manifest : (result.manifest.createdAt ? result.manifest : null),
    issues: result.issues,
    warnings: result.warnings,
    totalBytes: result.totalBytes,
    canRestore: result.issues.length === 0,
  };
}

interface PendingRestoreMarker {
  archivePath: string;
  stageDir: string;
  stagedHomeDir: string;
  stagedDbPath: string;
  stagedDbSha256: string;
  stagedDatabaseVersion: number;
  manifest: BackupArchiveManifest;
  preparedAt: string;
  rollbackArchivePath: string | null;
  phase?: "prepared" | "applying";
  rollbackDir?: string | null;
  movedOut?: string[];
  movedIn?: string[];
}

function markerPath(userDataDir: string): string {
  return join(userDataDir, MARKER_FILE);
}

function writeMarker(userDataDir: string, marker: PendingRestoreMarker): void {
  const targetMarker = markerPath(userDataDir);
  mkdirSync(dirname(targetMarker), { recursive: true, mode: 0o700 });
  writeFileSync(`${targetMarker}.tmp`, `${JSON.stringify(marker, null, 2)}\n`, { mode: 0o600 });
  renameSync(`${targetMarker}.tmp`, targetMarker);
}

export function resultPath(userDataDir: string): string {
  return join(userDataDir, RESULT_FILE);
}

export async function prepareBackupRestore(input: {
  readonly archiveDir: string;
  readonly stagingRootDir: string;
  readonly userDataDir: string;
  readonly rollbackArchivePath?: string | null;
  readonly maxSupportedVersion?: number;
}): Promise<BackupRestorePreparation> {
  const maxVersion = input.maxSupportedVersion ?? LATEST_VERSION;
  const inspected = await inspectArchive(input.archiveDir, maxVersion);
  if (inspected.issues.length > 0) {
    throw new Error(`这份备份不能恢复，未改动当前数据：${inspected.issues.join("；")}`);
  }
  const manifest = inspected.manifest;
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const stageDir = join(input.stagingRootDir, `restore-stage-${stamp}-${randomUUID().slice(0, 6)}`);
  const stagedHomeDir = join(stageDir, "home");
  const stagedDbPath = join(stageDir, "database", basename(BACKUP_ARCHIVE_DATABASE_PATH));
  mkdirSync(stagedHomeDir, { recursive: true, mode: 0o700 });
  mkdirSync(dirname(stagedDbPath), { recursive: true, mode: 0o700 });
  const archiveAbs = resolve(input.archiveDir);
  try {
    for (const file of manifest.files) {
      const rel = safeRelative(file.path)!;
      const source = join(archiveAbs, "files", ...rel.split("/"));
      const bytes = readFileSync(source);
      if (sha256(bytes) !== file.sha256) throw new Error(`恢复暂存时文件校验失败：${rel}`);
      const destination = join(stagedHomeDir, ...rel.split("/"));
      mkdirSync(dirname(destination), { recursive: true, mode: 0o700 });
      writeFileSync(destination, bytes, { mode: 0o600 });
    }
    const dbSource = join(archiveAbs, ...safeRelative(manifest.database.path)!.split("/"));
    const dbBytes = readFileSync(dbSource);
    if (sha256(dbBytes) !== manifest.database.sha256) throw new Error("恢复暂存时数据库快照校验失败。");
    writeFileSync(stagedDbPath, dbBytes, { mode: 0o600 });
    // Opening through the storage gate proves the snapshot migrates, matches schema.sql and has intact tables.
    const stagedDb = await openJinnDatabase(stagedDbPath);
    let stagedDatabaseVersion = manifest.database.schemaVersion;
    try {
      const integrity = await stagedDb.client.execute("PRAGMA integrity_check");
      if (String(integrity.rows[0]?.integrity_check ?? "") !== "ok") throw new Error("暂存数据库完整性检查失败。");
      const versionRes = await stagedDb.client.execute("PRAGMA user_version");
      stagedDatabaseVersion = Number(versionRes.rows[0]?.user_version ?? 0);
    } finally {
      stagedDb.close();
    }
    const stagedDbSha256 = sha256(readFileSync(stagedDbPath));
    const marker: PendingRestoreMarker = {
      archivePath: archiveAbs,
      stageDir,
      stagedHomeDir,
      stagedDbPath,
      stagedDbSha256,
      stagedDatabaseVersion,
      manifest,
      preparedAt: new Date().toISOString(),
      rollbackArchivePath: input.rollbackArchivePath ? resolve(input.rollbackArchivePath) : null,
      phase: "prepared",
      rollbackDir: null,
      movedOut: [],
      movedIn: [],
    };
    writeMarker(input.userDataDir, marker);
    return {
      ok: true,
      archivePath: archiveAbs,
      requiresRestart: true,
      manifest,
      rollbackArchivePath: marker.rollbackArchivePath,
      warnings: inspected.warnings,
    };
  } catch (error) {
    rmSync(stageDir, { recursive: true, force: true });
    throw error;
  }
}

function readMarker(userDataDir: string): PendingRestoreMarker | null {
  const path = markerPath(userDataDir);
  if (!existsSync(path)) return null;
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as PendingRestoreMarker;
    if (!raw || typeof raw.stageDir !== "string" || typeof raw.stagedHomeDir !== "string" || typeof raw.stagedDbPath !== "string") return null;
    raw.manifest = parseManifest(raw.manifest);
    return raw;
  } catch {
    return null;
  }
}

function writeResult(userDataDir: string, result: BackupRestoreResult): void {
  mkdirSync(userDataDir, { recursive: true, mode: 0o700 });
  const path = resultPath(userDataDir);
  writeFileSync(`${path}.tmp`, `${JSON.stringify(result, null, 2)}\n`, { mode: 0o600 });
  renameSync(`${path}.tmp`, path);
}

function rollbackArchivePathFor(userDataDir: string): string {
  return join(userDataDir, "restore-rollback", new Date().toISOString().replace(/[:.]/g, "-"));
}

/**
 * Applies a prepared restore before the app opens its database or reads its home files. Each live
 * path is moved into an isolated rollback directory first; any failure moves everything back.
 */
export async function applyPendingBackupRestore(input: {
  readonly homeDir: string;
  readonly databaseFile: string;
  readonly userDataDir: string;
}): Promise<BackupRestoreResult | null> {
  const marker = readMarker(input.userDataDir);
  if (!marker) return null;
  const resultBase = {
    archivePath: marker.archivePath,
    rollbackArchivePath: marker.rollbackArchivePath,
    databaseVersion: null as number | null,
    warnings: [] as string[],
  };
  const stageRoot = resolve(marker.stageDir);
  const includedPaths = marker.manifest.includedPaths.filter((p) => BACKUP_ARCHIVE_INCLUDED_SET.has(p));
  // Move out every currently managed path AND every whitelisted path the archive includes: a restore of
  // an older archive must not leave a file the archive does not manage silently in force afterwards.
  const managed = new Set<string>([...BACKUP_ARCHIVE_INCLUDED_PATHS, ...includedPaths]);
  const dbSuffixes = ["", "-wal", "-shm"];
  const rollbackDir =
    marker.phase === "applying" && typeof marker.rollbackDir === "string" && isInside(input.userDataDir, marker.rollbackDir)
      ? resolve(marker.rollbackDir)
      : rollbackArchivePathFor(input.userDataDir);
  const movedOut: string[] = Array.isArray(marker.movedOut) ? [...marker.movedOut] : [];
  const movedIn: string[] = Array.isArray(marker.movedIn) ? [...marker.movedIn] : [];

  const rollbackSwap = (sweepingInterrupted: boolean): void => {
    const targetsToRemove = new Set<string>(movedIn);
    if (sweepingInterrupted) {
      for (const rel of includedPaths) {
        const rollbackPath = join(rollbackDir, "home", ...rel.split("/"));
        const stagedPath = join(marker.stagedHomeDir, ...rel.split("/"));
        if (existsSync(rollbackPath) || !existsSync(stagedPath)) {
          targetsToRemove.add(`home:${rel}`);
        }
      }
      for (const suffix of dbSuffixes) {
        const rollbackDb = join(rollbackDir, "database", `${basename(input.databaseFile)}${suffix}`);
        if (existsSync(rollbackDb) || !existsSync(`${marker.stagedDbPath}${suffix}`)) {
          targetsToRemove.add(`db:${suffix}`);
        }
      }
    }
    for (const label of targetsToRemove) {
      const [kind, ...rest] = label.split(":");
      const target =
        kind === "home"
          ? join(input.homeDir, ...rest.join(":").split("/"))
          : `${input.databaseFile}${label === "db:" ? "" : label.slice(3)}`;
      try { rmSync(target, { recursive: true, force: true }); } catch { /* best effort */ }
    }
    const homeToRestore = new Set<string>();
    for (const label of movedOut) {
      if (label.startsWith("home:")) homeToRestore.add(label.slice(5));
    }
    if (sweepingInterrupted) {
      for (const rel of managed) homeToRestore.add(rel);
    }
    for (const rel of homeToRestore) {
      const rollback = join(rollbackDir, "home", ...rel.split("/"));
      const target = join(input.homeDir, ...rel.split("/"));
      try {
        if (existsSync(rollback)) {
          if (existsSync(target)) rmSync(target, { recursive: true, force: true });
          mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
          renameSync(rollback, target);
        }
      } catch { /* best effort */ }
    }
    const dbToRestore = new Set<string>();
    for (const label of movedOut) {
      if (label.startsWith("db:")) dbToRestore.add(label.slice(3));
    }
    if (sweepingInterrupted) {
      for (const suffix of dbSuffixes) dbToRestore.add(suffix);
    }
    for (const suffix of dbToRestore) {
      const rollback = join(rollbackDir, "database", `${basename(input.databaseFile)}${suffix}`);
      const target = `${input.databaseFile}${suffix}`;
      try {
        if (existsSync(rollback)) {
          if (existsSync(target)) rmSync(target, { force: true });
          mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
          renameSync(rollback, target);
        }
      } catch { /* best effort */ }
    }
  };

  if (marker.phase === "applying") {
    rollbackSwap(true);
    const recovered: BackupRestoreResult = {
      ...resultBase,
      ok: false,
      appliedAt: new Date().toISOString(),
      error: "检测到上次恢复中途中断，已自动回滚至恢复前的数据。",
    };
    rmSync(markerPath(input.userDataDir), { force: true });
    if (isInside(input.userDataDir, stageRoot)) rmSync(stageRoot, { recursive: true, force: true });
    writeResult(input.userDataDir, recovered);
    return recovered;
  }

  const persistProgress = (): void => {
    writeMarker(input.userDataDir, {
      ...marker,
      phase: "applying",
      rollbackDir,
      movedOut: [...movedOut],
      movedIn: [...movedIn],
    });
  };
  const moveIfExists = (source: string, destination: string, label: string, track: string[]): void => {
    if (!existsSync(source)) return;
    mkdirSync(dirname(destination), { recursive: true, mode: 0o700 });
    renameSync(source, destination);
    track.push(label);
    persistProgress();
  };
  try {
    if (!isInside(input.userDataDir, stageRoot) || !existsSync(stageRoot)) throw new Error("恢复暂存目录缺失或不在预期位置。");
    for (const file of marker.manifest.files) {
      const rel = safeRelative(file.path);
      if (!rel || !isAllowedArchiveFilePath(rel)) throw new Error(`恢复清单包含非法路径：${file.path}`);
      const staged = join(marker.stagedHomeDir, ...rel.split("/"));
      if (!existsSync(staged)) throw new Error(`恢复暂存缺少文件：${rel}`);
      const bytes = readFileSync(staged);
      if (sha256(bytes) !== file.sha256) throw new Error(`恢复暂存文件校验失败：${rel}`);
    }
    if (!existsSync(marker.stagedDbPath) || sha256(readFileSync(marker.stagedDbPath)) !== marker.stagedDbSha256) {
      throw new Error("恢复暂存的数据库快照缺失或已变化。");
    }
    mkdirSync(join(rollbackDir, "home"), { recursive: true, mode: 0o700 });
    mkdirSync(join(rollbackDir, "database"), { recursive: true, mode: 0o700 });
    // Persist the rollback root and applying phase BEFORE moving any live file so a mid-swap crash
    // can deterministically restore the pre-restore state on next launch.
    persistProgress();
    for (const rel of managed) {
      const destination = join(input.homeDir, ...rel.split("/"));
      const rollback = join(rollbackDir, "home", ...rel.split("/"));
      moveIfExists(destination, rollback, `home:${rel}`, movedOut);
    }
    for (const suffix of dbSuffixes) {
      moveIfExists(`${input.databaseFile}${suffix}`, join(rollbackDir, "database", `${basename(input.databaseFile)}${suffix}`), `db:${suffix}`, movedOut);
    }
    for (const rel of includedPaths) {
      const staged = join(marker.stagedHomeDir, ...rel.split("/"));
      if (!existsSync(staged)) continue;
      const destination = join(input.homeDir, ...rel.split("/"));
      mkdirSync(dirname(destination), { recursive: true, mode: 0o700 });
      renameSync(staged, destination);
      movedIn.push(`home:${rel}`);
      persistProgress();
    }
    mkdirSync(dirname(input.databaseFile), { recursive: true, mode: 0o700 });
    for (const suffix of dbSuffixes) {
      const staged = `${marker.stagedDbPath}${suffix}`;
      if (!existsSync(staged)) continue;
      renameSync(staged, `${input.databaseFile}${suffix}`);
      movedIn.push(`db:${suffix}`);
      persistProgress();
    }
    const result: BackupRestoreResult = {
      ok: true,
      appliedAt: new Date().toISOString(),
      archivePath: marker.archivePath,
      rollbackArchivePath: marker.rollbackArchivePath ?? rollbackDir,
      databaseVersion: marker.stagedDatabaseVersion,
      warnings: [
        ...(marker.manifest.skipped.length > 0 ? [`备份中未包含 ${marker.manifest.skipped.length} 个条目（如符号链接），保持未恢复。`] : []),
        ...(marker.manifest.redactedValues > 0 ? [`有 ${marker.manifest.redactedValues} 处凭据占位符需要重新绑定。`] : []),
        ...marker.manifest.excluded,
      ],
    };
    rmSync(markerPath(input.userDataDir), { force: true });
    rmSync(stageRoot, { recursive: true, force: true });
    writeResult(input.userDataDir, result);
    return result;
  } catch (error) {
    // Put the original state back before reporting the failure.
    rollbackSwap(false);
    const failure: BackupRestoreResult = {
      ...resultBase,
      ok: false,
      appliedAt: new Date().toISOString(),
      error: `恢复没有完成，已回到恢复前的数据：${error instanceof Error ? error.message : String(error)}`,
    };
    rmSync(markerPath(input.userDataDir), { force: true });
    rmSync(stageRoot, { recursive: true, force: true });
    writeResult(input.userDataDir, failure);
    return failure;
  }
}

export function readBackupRestoreStatus(userDataDir: string): BackupRestoreStatus {
  const marker = readMarker(userDataDir);
  let lastResult: BackupRestoreResult | null = null;
  const path = resultPath(userDataDir);
  if (existsSync(path)) {
    try {
      lastResult = JSON.parse(readFileSync(path, "utf8")) as BackupRestoreResult;
    } catch {
      lastResult = null;
    }
  }
  return {
    pending: marker
      ? {
          archivePath: marker.archivePath,
          preparedAt: marker.preparedAt,
          rollbackArchivePath: marker.rollbackArchivePath,
          manifest: marker.manifest,
        }
      : null,
    lastResult,
    currentSchemaVersion: LATEST_VERSION,
  };
}

export function cancelPendingBackupRestore(userDataDir: string): boolean {
  const marker = readMarker(userDataDir);
  if (!marker) return false;
  rmSync(markerPath(userDataDir), { force: true });
  rmSync(marker.stageDir, { recursive: true, force: true });
  return true;
}

export function clearBackupRestoreResult(userDataDir: string): void {
  rmSync(resultPath(userDataDir), { force: true });
}

export function rollbackArchiveTarget(userDataDir: string): string {
  return rollbackArchivePathFor(userDataDir);
}

export function removeEmptyDirectory(path: string): void {
  try { if (existsSync(path) && readdirSync(path).length === 0) rmSync(path, { recursive: true, force: true }); } catch { /* ignore */ }
}
