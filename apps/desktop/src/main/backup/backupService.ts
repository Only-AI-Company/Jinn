import { randomUUID } from "node:crypto";
import { closeSync, fsyncSync, lstatSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeSync } from "node:fs";
import { join, relative } from "node:path";
import type { Client } from "@libsql/client";
import { CANONICAL_TABLE_NAMES } from "../storage/database";
import type { JinnPaths } from "../storage/paths";
import { REDACTED_PLACEHOLDER_PATTERN, redactLikelySecrets } from "../storage/redaction";
import type { BackupArchiveSummary } from "@shared/backup";
import { exportBackupArchive } from "./backupArchive";

/**
 * One file holding what the person would hate to lose: the small, human-readable settings and
 * knowledge under `~/.jinn`, and every row of the canonical tables (see CANONICAL_TABLE_NAMES). Read back by eye, copied anywhere.
 *
 * Left out on purpose: conversations and their large outputs (`sessions/`, `blobs/`) — a backup of
 * settings is not an archive of every run — and the Keychain: no key stored there goes out, in any
 * form. What is also guarded is what the person typed straight into a file: a literal token in an
 * MCP server's `env` or `headers`, or a value anywhere in the exported text that looks like a
 * credential, is replaced by a placeholder, and the number of replacements is said in the document
 * and in the dialog. The file is safe to keep with the person's notes; it is still not for sharing.
 */

const ONE_FILE_LIMIT_BYTES = 1024 * 1024;
/** What is exported, by where it lives under the Jinn home. */
export const BACKUP_EXPORTED_PATHS: readonly string[] = [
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
];

export interface BackupExportFile {
  readonly path: string;
  readonly content: string;
}

export interface BackupDocument {
  readonly app: string;
  readonly exportedAt: string;
  /** What was left out and why, said in the file itself. */
  readonly excludes: readonly string[];
  readonly files: readonly BackupExportFile[];
  readonly database: Readonly<Record<string, readonly Record<string, unknown>[]>>;
  /** What was not kept, with why: too large, not text, or a link to somewhere else. */
  readonly skipped: { readonly path: string; readonly reason: "too-large" | "binary" | "link" }[];
  /** How many values looked like credentials and were replaced; the person can check them in the file. */
  readonly redactedValues: number;
}

export type BackupExportResult =
  | { readonly kind: "written"; readonly path: string; readonly files: number; readonly rows: number; readonly skipped: number; readonly redactedValues: number }
  | { readonly kind: "cancelled" };

const KEYCHAIN_REF_PREFIX = "keychain:";
export const REDACTED_PLACEHOLDER = "[not exported: 像是凭据的值，已替换。到原文件里找。]";
export const MCP_REDACTED_PLACEHOLDER = "[not exported: 明文值。密钥请改存钥匙串后用 keychain: 引用。]";

/** What a credential looks like, at the risk of a false positive: replaced, never guessed silently. */
const CREDENTIAL_SHAPES: readonly RegExp[] = [
  /sk-[A-Za-z0-9_-]{20,}/g,
  /\b(?:ghp|gho|ghu|ghs|github_pat)_[A-Za-z0-9_]{20,}/g,
  /\bAIza[A-Za-z0-9_-]{30,}/g,
  /\bGOCSPX-[A-Za-z0-9_-]{16,}/g,
  /\bxai-[A-Za-z0-9_-]{20,}/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /Bearer\s+[A-Za-z0-9._~+/=-]{20,}/gi,
  /(?:api[_-]?key|token|secret|password)["']?\s*[:=]\s*["']?[A-Za-z0-9._~+/=-]{16,}/gi,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_.~-]{10,}/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
];

/**
 * Every string in a value is redacted, however it is nested — a table cell may hold JSON with
 * escaped quotes inside, where a text-level pass sees none of it. Objects and arrays are walked;
 * strings are redacted; anything else passes.
 */
function redactValue(value: unknown): { readonly value: unknown; readonly count: number } {
  if (typeof value === "string") {
    const result = redactText(value);
    return { value: result.text, count: result.count };
  }
  if (Array.isArray(value)) {
    let count = 0;
    const items = value.map((item) => {
      const result = redactValue(item);
      count += result.count;
      return result.value;
    });
    return { value: items, count };
  }
  if (value !== null && typeof value === "object") {
    let count = 0;
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      const result = redactValue(item);
      count += result.count;
      out[key] = result.value;
    }
    return { value: out, count };
  }
  return { value, count: 0 };
}

function redactText(text: string): { readonly text: string; readonly count: number } {
  let count = 0;
  let out = text;
  for (const shape of CREDENTIAL_SHAPES) {
    out = out.replace(shape, (matched) => {
      count += 1;
      return matched.replace(/[A-Za-z0-9._~+/=-]{8,}/g, REDACTED_PLACEHOLDER);
    });
  }
  // The one rule for what is written under a secret's name, as everywhere else (`redaction.ts`). The
  // shape above sees a value only from sixteen characters of letters and digits: until 2026-12-14
  // `password=Blue!Moon` and `{"apiKey":"BlueMoon"}` were exported as they were.
  let added = 0;
  const masked = redactLikelySecrets(out).replace(REDACTED_PLACEHOLDER_PATTERN, () => {
    added += 1;
    return REDACTED_PLACEHOLDER;
  });
  count += added;
  return { text: masked, count };
}

/**
 * A file that is JSON is redacted by what it holds — each value on its own, as the database's rows
 * are — and written back the way the app writes its files. Read as text instead, a line break inside
 * one of its strings is `\n`, two characters and no space, so the value after `password=` ran on
 * across the next line and took it along; until 2026-12-14 that was how every file was read. A file
 * that is not JSON is read as text.
 */
export function redactJsonFile(text: string): { readonly text: string; readonly count: number } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return redactText(text);
  }
  const result = redactValue(parsed);
  return { text: `${JSON.stringify(result.value, null, 2)}\n`, count: result.count };
}

/**
 * A value the person typed into an MCP server's env or headers — in `pi/mcp.json`, or in
 * `pi/settings.json`, where entries lived before the native file — is replaced; the key and any
 * `keychain:` reference are kept. A file with no such map gets the pattern pass instead.
 */
export function redactMcpJson(text: string): { readonly text: string; readonly count: number } {
  let entry: unknown;
  try {
    entry = JSON.parse(text);
  } catch {
    return redactText(text);
  }
  let count = 0;
  const scrub = (map: unknown): unknown => {
    if (map === null || typeof map !== "object" || Array.isArray(map)) return map;
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(map as Record<string, unknown>)) {
      if (typeof value === "string" && !value.startsWith(KEYCHAIN_REF_PREFIX)) {
        out[key] = MCP_REDACTED_PLACEHOLDER;
        count += 1;
      } else {
        out[key] = value;
      }
    }
    return out;
  };
  const at = (root: unknown): { mcpServers?: unknown } | null =>
    root !== null && typeof root === "object" && "mcpServers" in root ? (root as { mcpServers?: unknown }) : null;
  const holder = at(entry) ?? at((entry as Record<string, unknown> | null)?.servers);
  const servers = holder?.mcpServers;
  if (servers && typeof servers === "object") {
    holder!.mcpServers = Object.fromEntries(
      Object.entries(servers as Record<string, Record<string, unknown>>).map(([id, server]) => [id, { ...server, env: scrub(server.env), headers: scrub(server.headers) }]),
    );
    // Always run pattern redaction AFTER env/header scrubbing so tokens in `args`, `url`, or `packages` are caught too.
    const patterned = redactJsonFile(JSON.stringify(entry));
    return { text: patterned.text, count: count + patterned.count };
  }
  return redactJsonFile(text);
}

export class BackupService {
  constructor(
    private readonly paths: Pick<JinnPaths, "homeDir">,
    private readonly db: Client,
    private readonly appVersion: string,
  ) {}

  /** Gathers everything now, with every value that looks like a credential replaced; nothing is written until `write`. */
  async collect(): Promise<BackupDocument> {
    const files: BackupExportFile[] = [];
    const skipped: { path: string; reason: "too-large" | "binary" | "link" }[] = [];
    for (const name of BACKUP_EXPORTED_PATHS) this.collectPath(join(this.paths.homeDir, name), files, skipped);
    let redactedValues = 0;
    const mcpFiles = new Set(["pi/mcp.json", "pi/settings.json"]);
    const redacted = files.map((file) => {
      const result = mcpFiles.has(file.path) ? redactMcpJson(file.content) : redactJsonFile(file.content);
      redactedValues += result.count;
      return { ...file, content: result.text };
    });
    const database: Record<string, readonly Record<string, unknown>[]> = {};
    for (const table of CANONICAL_TABLE_NAMES) {
      const rows = (await this.db.execute(`SELECT * FROM ${table}`)).rows as Record<string, unknown>[];
      let count = 0;
      // Per value, not per dump: a cell's own JSON with escaped quotes is invisible to a text pass.
      database[table] = rows.map((row) => {
        const result = redactValue(row);
        count += result.count;
        return result.value as Record<string, unknown>;
      });
      redactedValues += count;
    }
    return {
      app: this.appVersion,
      exportedAt: new Date().toISOString(),
      excludes: [
        "sessions/ 与 blobs/：对话记录与大文件，不在这份备份里",
        "钥匙串里的密钥：任何情况下都不导出",
        "像凭据的值已替换为占位符（见 redactedValues）；明文密钥请改存钥匙串后用 keychain: 引用",
      ],
      files: redacted,
      skipped,
      redactedValues,
      database,
    };
  }

  /** Writes a versioned restorable archive under `targetDir`; readable export stays `collect`/`write`. */
  exportArchive(targetDir: string): Promise<BackupArchiveSummary> {
    return exportBackupArchive({ homeDir: this.paths.homeDir, dbClient: this.db, appVersion: this.appVersion, targetDir });
  }

  async write(document: BackupDocument, target: string): Promise<BackupExportResult> {
    const rows = Object.values(document.database).reduce((sum, table) => sum + table.length, 0);
    const body = `${JSON.stringify(document, null, 2)}\n`;
    // Written beside the target and moved over it: a crash halfway leaves the old backup as it was.
    const temp = `${target}.${process.pid}-${randomUUID()}.tmp`;
    const fd = openSync(temp, "wx", 0o600);
    try {
      writeSync(fd, body, undefined, "utf8");
      fsyncSync(fd);
    } catch (error) {
      try { closeSync(fd); } catch { /* ignore */ }
      rmSync(temp, { force: true });
      throw error;
    }
    closeSync(fd);
    if (statSync(temp).size !== Buffer.byteLength(body, "utf8")) {
      rmSync(temp, { force: true });
      throw new Error("备份文件没有完整写入：请检查磁盘空间后重试。原来的文件没有被改动。");
    }
    try {
      renameSync(temp, target);
      // Clean up any stale legacy `<target>.tmp` left by an interrupted older run.
      rmSync(`${target}.tmp`, { force: true });
    } catch (error) {
      rmSync(temp, { force: true });
      throw error;
    }
    return {
      kind: "written",
      path: target,
      files: document.files.length,
      rows,
      skipped: document.skipped.length,
      redactedValues: document.redactedValues,
    };
  }

  /**
   * Every text file under `path`, within the size one entry may have. A link is never followed —
   * where it points is not this backup's business — and what is not kept is said, not dropped.
   */
  private collectPath(path: string, files: BackupExportFile[], skipped: BackupDocument["skipped"]): void {
    let stats;
    try {
      stats = lstatSync(path);
    } catch {
      return; // not there: nothing of it to keep
    }
    if (stats.isSymbolicLink()) {
      skipped.push({ path: relative(this.paths.homeDir, path), reason: "link" });
      return;
    }
    if (stats.isDirectory()) {
      for (const entry of readdirSync(path).sort()) this.collectPath(join(path, entry), files, skipped);
      return;
    }
    if (stats.size > ONE_FILE_LIMIT_BYTES) {
      skipped.push({ path: relative(this.paths.homeDir, path), reason: "too-large" });
      return;
    }
    const content = readFileSync(path);
    if (content.includes(0)) {
      skipped.push({ path: relative(this.paths.homeDir, path), reason: "binary" });
      return;
    }
    files.push({ path: relative(this.paths.homeDir, path), content: content.toString("utf8") });
  }
}
