import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { createClient, type Client } from "@libsql/client";
import type { MemorySearchHit, MemorySearchSourceKind } from "@shared/hostBridge";
import { preservedArchives } from "./memoryArchiveUpgrade";
import { ARCHIVE_FILE_NAME } from "./memoryConsolidator";
import { readKnowledgeContent, type KnowledgeDocument } from "./knowledgeLibrary";
import { redactLikelySecrets } from "../storage/redaction";

/**
 * A derived, throwaway full-text index over the memory and skills files. It lives in its own
 * SQLite database (`memory-index.sqlite`), never in the business database: deleting it loses
 * nothing but the index, and `syncNow()` rebuilds it from the files. A file is re-read only when
 * its mtime or size changed, and a source that disappeared is dropped.
 */

export interface MemoryIndexRecord {
  readonly path: string;
  readonly kind: MemorySearchSourceKind;
  readonly title: string;
  readonly body: string;
  readonly mtimeMs: number;
  readonly sizeBytes: number;
  /** The canonical `kind:target` reference, when the kind has one (review #4). */
  readonly ref?: string;
  /** Optional full file/workspace location preserved verbatim alongside search snippets. */
  readonly location?: string;
}

export interface MemorySearchIndexOptions {
  readonly databaseFile: string;
  readonly mainMemoryFile: string;
  readonly memoryDir: string;
  readonly skillsDir: string;
  /** Native Pi skill offering: only enabled, model-visible skills, after name collision resolution. */
  readonly collectSkills?: () => readonly { readonly name: string; readonly path: string; readonly offeredToModel?: boolean }[];
  readonly collectKnowledge?: () => readonly KnowledgeDocument[];
  /** Optional provider for cross-source records (inbox items, artifacts, threads). */
  readonly collectRecords?: () => Promise<readonly MemoryIndexRecord[]>;
}

export interface MemorySyncSummary {
  readonly indexed: number;
  readonly skipped: number;
  readonly removed: number;
}

interface SourceFile {
  readonly path: string;
  readonly kind: MemorySearchSourceKind;
  readonly title: string;
  /** The canonical `kind:target` reference, when the kind has one (review #4). */
  readonly ref?: string;
  readonly knowledgeDoc?: KnowledgeDocument;
}

const HAN = /\p{Script=Han}/u;
const HAN_RUN = /[\p{Script=Han}]+/gu;
const QUERY_TERM = /[\p{Script=Han}]+|[A-Za-z0-9_]+/gu;

/** Adjacent-character pairs: how two characters of a Chinese word become one searchable token. */
function bigrams(run: string): string[] {
  const chars = Array.from(run);
  if (chars.length < 2) return [run];
  const grams: string[] = [];
  for (let index = 0; index < chars.length - 1; index += 1) grams.push(`${chars[index]}${chars[index + 1]}`);
  return grams;
}

/** What gets written: each Han run becomes its characters and their bigrams, space-separated. */
function expandForIndex(text: string): string {
  return text.replace(HAN_RUN, (run) => [...Array.from(run), ...bigrams(run)].join(" "));
}

/** What a query becomes: single Han characters, bigrams, and the Latin/number words as typed. */
function queryTerms(text: string): string[] {
  const terms: string[] = [];
  for (const match of text.matchAll(QUERY_TERM)) {
    const run = match[0];
    terms.push(...(HAN.test(run) ? bigrams(run) : [run]));
  }
  return terms;
}

function toKind(value: unknown, ref?: string | null): MemorySearchSourceKind {
  if (
    value === "memory" ||
    value === "knowledge" ||
    value === "note" ||
    value === "skill" ||
    value === "inbox" ||
    value === "artifact" ||
    value === "task" ||
    value === "goal" ||
    value === "asset" ||
    value === "partner" ||
    value === "rhythm" ||
    value === "app"
  ) {
    return value;
  }
  if (value === "thread") {
    if (ref?.startsWith("task:")) return "task";
    if (ref?.startsWith("goal:")) return "goal";
    return "thread";
  }
  return "note";
}

/** The excerpt shown for a hit: the original text around the first matched term, not the token stream. */
function snippetOf(body: string, terms: readonly string[], maxChars = 120): string {
  const text = body.replace(/\s+/gu, " ").trim();
  let at = -1;
  for (const term of terms) {
    const index = text.toLocaleLowerCase().indexOf(term.toLocaleLowerCase());
    if (index >= 0 && (at < 0 || index < at)) at = index;
  }
  if (at < 0) return text.length > maxChars ? `${text.slice(0, maxChars)}…` : text;
  const start = Math.max(0, at - 30);
  const end = Math.min(text.length, at + maxChars - 30);
  return `${start > 0 ? "…" : ""}${text.slice(start, end)}${end < text.length ? "…" : ""}`;
}

interface SearchAccess {
  readonly notes: boolean;
  readonly knowledge: boolean;
  readonly inbox: boolean;
  readonly artifacts: boolean;
  readonly apps: boolean;
  readonly threads: boolean;
  readonly goals: boolean;
  readonly tasks: boolean;
  readonly assets?: boolean;
  readonly partners?: boolean;
  readonly rhythms?: boolean;
  readonly skillPaths: readonly string[];
}

export class MemorySearchIndex {
  readonly databaseFile: string;
  private readonly client: Client;
  private readonly sources: Omit<MemorySearchIndexOptions, "databaseFile" | "collectRecords" | "collectSkills" | "collectKnowledge">;
  private readonly collectSkills?: MemorySearchIndexOptions["collectSkills"];
  private readonly collectKnowledge?: MemorySearchIndexOptions["collectKnowledge"];
  private readonly collectRecords?: () => Promise<readonly MemoryIndexRecord[]>;
  private schemaReady = false;
  private closed = false;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(options: MemorySearchIndexOptions) {
    this.databaseFile = options.databaseFile;
    this.sources = {
      mainMemoryFile: options.mainMemoryFile,
      memoryDir: options.memoryDir,
      skillsDir: options.skillsDir,
    };
    this.collectSkills = options.collectSkills;
    this.collectKnowledge = options.collectKnowledge;
    this.collectRecords = options.collectRecords;
    mkdirSync(dirname(options.databaseFile), { recursive: true });
    this.client = createClient({ url: `file:${options.databaseFile}` });
  }

  /** Indexes what changed, skips what did not, and drops files that are gone. */
  async syncNow(): Promise<MemorySyncSummary> {
    if (this.closed) return { indexed: 0, skipped: 0, removed: 0 };
    const run = this.queue.then(() => this.syncOnce(), () => this.syncOnce());
    this.queue = run.catch(() => undefined);
    return run;
  }

  async search(query: string, limit = 8, scope: "all" | "knowledge" = "all", access?: SearchAccess): Promise<readonly MemorySearchHit[]> {
    if (this.closed) throw new Error("检索服务已关闭，未执行查询。");
    const terms = queryTerms(query);
    if (terms.length === 0) return [];
    const refreshAndSearch = async () => {
      if (this.collectKnowledge && (!access || access.knowledge)) await this.syncOnce(true);
      return this.searchOnce(query, terms, limit, scope, access);
    };
    const run = this.queue.then(refreshAndSearch, refreshAndSearch);
    this.queue = run.catch(() => undefined);
    return run;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.client.close();
  }

  private async ensureSchema(): Promise<void> {
    if (this.schemaReady) return;
    await this.client.execute("PRAGMA busy_timeout = 5000");
    await this.client.execute("PRAGMA journal_mode = WAL");
    await this.client.execute(
      `CREATE TABLE IF NOT EXISTS indexed_files (
         id INTEGER PRIMARY KEY AUTOINCREMENT,
         path TEXT NOT NULL UNIQUE,
         mtime_ms INTEGER NOT NULL,
         size_bytes INTEGER NOT NULL,
         kind TEXT NOT NULL,
         title TEXT NOT NULL,
         ref TEXT,
         location TEXT,
         updated_at TEXT NOT NULL
       )`,
    );
    // Existing databases: add newer metadata columns if missing.
    try {
      await this.client.execute("ALTER TABLE indexed_files ADD COLUMN ref TEXT");
    } catch {
      // Column already exists — expected on databases created after the rollout.
    }
    try {
      await this.client.execute("ALTER TABLE indexed_files ADD COLUMN location TEXT");
    } catch {
      // Column already exists.
    }
    // `body` is kept for readable excerpts; the tokens are what matches. unicode61 splits on Latin
    // word boundaries; the Han bigrams above make Chinese a token stream too.
    await this.client.execute(
      "CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(body UNINDEXED, tokens, tokenize='unicode61')",
    );
    this.schemaReady = true;
  }

  private collectSources(): SourceFile[] {
    const sources: SourceFile[] = [];
    if (existsSync(this.sources.mainMemoryFile)) {
      sources.push({ path: this.sources.mainMemoryFile, kind: "memory", title: "长期记忆 (MEMORY.md)" });
    }
    if (existsSync(this.sources.memoryDir)) {
      // Hidden files are the system's, not notes; the archive is the one of them worth searching —
      // and so is an earlier version's archive kept whole: what the person had written in it is
      // nowhere else (until 2026-12-14 it was not searched from the upgrade on).
      const archive = join(this.sources.memoryDir, ARCHIVE_FILE_NAME);
      if (existsSync(archive)) sources.push({ path: archive, kind: "note", title: "记忆归档", ref: `file:${archive}` });
      preservedArchives(this.sources.memoryDir).forEach((name, at) => {
        const filePath = join(this.sources.memoryDir, name);
        sources.push({ path: filePath, kind: "note", title: `记忆归档（升级前的原件${at + 1}）`, ref: `file:${filePath}` });
      });
      for (const entry of readdirSync(this.sources.memoryDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (entry.isFile() && entry.name.endsWith(".md") && !entry.name.startsWith(".")) {
          const topic = entry.name.replace(/\.md$/u, "");
          sources.push({ path: join(this.sources.memoryDir, entry.name), kind: "note", title: topic, ref: `note:${topic}` });
        }
      }
    }
    if (this.collectSkills) {
      for (const skill of this.collectSkills()) {
        if (skill.offeredToModel !== true || !existsSync(skill.path)) continue;
        sources.push({ path: skill.path, kind: "skill", title: skill.name, ref: `skill:${skill.name}` });
      }
    } else if (existsSync(this.sources.skillsDir)) {
      for (const entry of readdirSync(this.sources.skillsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (!entry.isDirectory()) continue;
        const file = join(this.sources.skillsDir, entry.name, "SKILL.md");
        if (existsSync(file)) sources.push({ path: file, kind: "skill", title: entry.name, ref: `skill:${entry.name}` });
      }
    }
    const native = new Set(sources.map(source => source.path));
    return [...sources, ...this.knowledgeSources().filter(source => !native.has(source.path))];
  }

  private knowledgeSources(): SourceFile[] {
    return (this.collectKnowledge?.() ?? []).map((doc) => ({
      path: doc.path,
      kind: "knowledge",
      title: doc.title,
      ref: doc.ref,
      knowledgeDoc: doc,
    }));
  }

  private async syncOnce(knowledgeOnly = false): Promise<MemorySyncSummary> {
    if (this.closed) return { indexed: 0, skipped: 0, removed: 0 };
    try {
      return await this.syncOnceInner(knowledgeOnly);
    } catch (error) {
      if (this.closed && /CLIENT_CLOSED|closed/iu.test(String(error))) {
        return { indexed: 0, skipped: 0, removed: 0 };
      }
      throw error;
    }
  }

  private async syncOnceInner(knowledgeOnly = false): Promise<MemorySyncSummary> {
    if (this.closed) return { indexed: 0, skipped: 0, removed: 0 };
    await this.ensureSchema();
    const existing = await this.client.execute("SELECT id, path, mtime_ms, size_bytes, ref, location, kind FROM indexed_files");
    const byPath = new Map<
      string,
      { readonly id: number; readonly mtime: number; readonly size: number; readonly kind: string; readonly ref: string | null; readonly location: string | null }
    >();
    for (const row of existing.rows) {
      byPath.set(String(row.path), {
        id: Number(row.id),
        kind: String(row.kind),
        mtime: Number(row.mtime_ms),
        size: Number(row.size_bytes),
        ref: row.ref === null || row.ref === undefined ? null : String(row.ref),
        location: row.location === null || row.location === undefined ? null : String(row.location),
      });
    }

    const seen = new Set<string>();
    let indexed = 0;
    let skipped = 0;
    let removed = 0;
    for (const source of (knowledgeOnly ? this.knowledgeSources() : this.collectSources())) {
      const previous = byPath.get(source.path);
      if (knowledgeOnly && previous && previous.kind !== "knowledge") continue;
      let stat;
      try { stat = statSync(source.path); }
      catch (error) { if (source.kind === "knowledge") continue; throw error; }
      const mtime = Math.floor(stat.mtimeMs);
      const size = stat.size;
      if (
        previous && previous.kind === source.kind &&
        previous.mtime === mtime &&
        previous.size === size &&
        previous.ref === (source.ref ?? null) &&
        previous.location === null
      ) {
        seen.add(source.path);
        skipped += 1;
        continue;
      }
      let body: string;
      if (source.kind === "knowledge" && source.knowledgeDoc) {
        const doc = source.knowledgeDoc;
        if (doc.parseStatus === "indexed") {
          try {
            body = await readKnowledgeContent(doc);
          } catch {
            body = `[metadata-only] format=${doc.format} parseStatus=unsupported path=${doc.path}`;
          }
        } else {
          body = `[metadata-only] format=${doc.format} parseStatus=${doc.parseStatus} path=${doc.path}`;
        }
      } else {
        body = redactLikelySecrets(readFileSync(source.path, "utf8"));
      }
      const safeTitle = redactLikelySecrets(source.title);
      const raw = source.kind === "knowledge"
        ? `${safeTitle}\n${source.path}\n${body}`
        : `${safeTitle}\n${body}`;
      seen.add(source.path);
      await this.upsertEntry(source.path, mtime, size, source.kind, safeTitle, raw, previous?.id, source.ref, undefined);
      indexed += 1;
    }

    if (!knowledgeOnly && this.collectRecords) {
      const extraRecords = await this.collectRecords();
      for (const rec of extraRecords) {
        seen.add(rec.path);
        const previous = byPath.get(rec.path);
        if (
          previous &&
          previous.kind === rec.kind &&
          previous.mtime === rec.mtimeMs &&
          previous.size === rec.sizeBytes &&
          previous.ref === (rec.ref ?? null) &&
          previous.location === (rec.location ?? null)
        ) {
          skipped += 1;
          continue;
        }
        await this.upsertEntry(
          rec.path,
          rec.mtimeMs,
          rec.sizeBytes,
          rec.kind,
          redactLikelySecrets(rec.title),
          redactLikelySecrets(rec.body),
          previous?.id,
          rec.ref,
          rec.location,
        );
        indexed += 1;
      }
    }

    for (const [path, previous] of byPath) {
      if (seen.has(path) || (knowledgeOnly && previous.kind !== "knowledge")) continue;
      await this.client.batch([
        { sql: "DELETE FROM memory_fts WHERE rowid = ?", args: [previous.id] },
        { sql: "DELETE FROM indexed_files WHERE id = ?", args: [previous.id] },
      ], "write");
      removed += 1;
    }
    return { indexed, skipped, removed };
  }

  private async upsertEntry(
    path: string,
    mtime: number,
    size: number,
    kind: MemorySearchSourceKind,
    title: string,
    raw: string,
    previousId?: number,
    ref?: string,
    location?: string,
  ): Promise<void> {
    // Metadata and FTS content must change together; an interrupted refresh must not
    // leave a source missing from search or marked current without its searchable body.
    await this.client.batch([
      ...(previousId === undefined ? [] : [
        { sql: "DELETE FROM memory_fts WHERE rowid = ?", args: [previousId] },
        { sql: "DELETE FROM indexed_files WHERE id = ?", args: [previousId] },
      ]),
      {
        sql: "INSERT INTO indexed_files (path, mtime_ms, size_bytes, kind, title, ref, location, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        args: [path, mtime, size, kind, title, ref ?? null, location ?? null, new Date().toISOString()],
      },
      {
        sql: "INSERT INTO memory_fts (rowid, body, tokens) SELECT id, ?, ? FROM indexed_files WHERE path = ?",
        args: [raw, expandForIndex(raw), path],
      },
    ], "write");
  }

  private async searchOnce(
    rawQuery: string,
    terms: readonly string[],
    limit: number,
    scope: "all" | "knowledge",
    access?: SearchAccess,
  ): Promise<readonly MemorySearchHit[]> {
    if (this.closed) throw new Error("检索服务已关闭，未执行查询。");
    await this.ensureSchema();
    const capped = Math.max(1, Math.min(50, Math.floor(limit)));
    const uniqueTerms = Array.from(new Set(terms));
    const candidateLimit = Math.min(200, Math.max(capped * 4, 24));
    // Task, goal and conversation records share the historical "thread" kind.
    // Restrict both FTS passes before ranking, limiting and extracting excerpts.
    const sources = ["f.kind = 'memory'"];
    const bindings: string[] = [];
    if (!access || access.notes) sources.push("f.kind = 'note'");
    if (!access || access.knowledge) sources.push("f.kind = 'knowledge'");
    if (scope === "all") {
      if (!access || access.inbox) sources.push("f.kind = 'inbox'");
      if (!access || access.artifacts) sources.push("f.kind = 'artifact'");
      if (!access || access.apps) sources.push("f.kind = 'app'");
      if (!access || access.threads) sources.push("(f.kind = 'thread' AND f.ref LIKE 'thread:%')");
      if (!access || access.tasks) sources.push("(f.kind = 'task' OR (f.kind = 'thread' AND f.ref LIKE 'task:%'))");
      if (!access || access.goals) sources.push("(f.kind = 'goal' OR (f.kind = 'thread' AND f.ref LIKE 'goal:%'))");
      if (!access || access.assets !== false) sources.push("f.kind = 'asset'");
      if (!access || access.partners !== false) sources.push("f.kind = 'partner'");
      if (!access || access.rhythms !== false) sources.push("f.kind = 'rhythm'");
      if (!access) sources.push("f.kind = 'skill'");
      else if (access.skillPaths.length) {
        sources.push("(f.kind = 'skill' AND f.path IN (SELECT value FROM json_each(?)))");
        bindings.push(JSON.stringify(access.skillPaths));
      }
    }
    const querySql = `SELECT f.path AS path, f.title AS title, f.kind AS kind, f.ref AS ref, f.location AS location, f.mtime_ms AS mtime_ms, f.updated_at AS updated_at, memory_fts.body AS body, bm25(memory_fts) AS bm25_score
            FROM memory_fts
            JOIN indexed_files f ON f.id = memory_fts.rowid
            WHERE memory_fts MATCH ? AND (${sources.join(" OR ")})
            ORDER BY bm25(memory_fts)
            LIMIT ?`;
    const strictExpression = uniqueTerms.map((term) => `"${term}"`).join(" AND ");
    let result = await this.client.execute({ sql: querySql, args: [strictExpression, ...bindings, candidateLimit] });
    // Multi-term queries fall back from AND to OR when strict matching finds too few hits,
    // merging results so partial-term matches remain available without crowding out full matches.
    const seenPaths = new Set(result.rows.map((row) => String(row.path)));
    const combinedRows = [...result.rows];
    if (result.rows.length < capped && uniqueTerms.length > 1) {
      const relaxedExpression = uniqueTerms.map((term) => `"${term}"`).join(" OR ");
      const relaxed = await this.client.execute({ sql: querySql, args: [relaxedExpression, ...bindings, candidateLimit] });
      for (const row of relaxed.rows) {
        const key = String(row.path);
        if (!seenPaths.has(key)) {
          seenPaths.add(key);
          combinedRows.push(row);
        }
      }
    }

    const kindBoost = (kind: MemorySearchSourceKind, currentScope: "all" | "knowledge"): number => {
      if (currentScope === "knowledge") {
        if (kind === "memory") return 0.35;
        if (kind === "note") return 0.25;
        if (kind === "knowledge") return 0.2;
        return 0;
      }
      if (kind === "memory") return 0.3;
      if (kind === "note") return 0.22;
      if (kind === "knowledge") return 0.16;
      if (kind === "asset") return 0.12;
      if (kind === "goal" || kind === "task" || kind === "thread") return 0.08;
      return 0;
    };

    const normalizedPhrase = rawQuery.trim().replace(/\s+/gu, " ").toLocaleLowerCase();
    const nowMs = Date.now();
    const ranked = combinedRows
      .map((row, idx) => {
        const title = String(row.title ?? "");
        const body = String(row.body ?? "");
        const refStr = row.ref === null || row.ref === undefined ? null : String(row.ref);
        const kind = toKind(row.kind, refStr);
        const lowerTitle = title.toLocaleLowerCase();
        const lowerBody = body.toLocaleLowerCase();
        let matchedTerms = 0;
        let titleHits = 0;
        for (const term of uniqueTerms) {
          const needle = term.toLocaleLowerCase();
          const inTitle = lowerTitle.includes(needle);
          const inBody = inTitle || lowerBody.includes(needle);
          if (inBody) matchedTerms += 1;
          if (inTitle) titleHits += 1;
        }
        const coverage = uniqueTerms.length > 0 ? matchedTerms / uniqueTerms.length : 0;
        const titleRatio = uniqueTerms.length > 0 ? titleHits / uniqueTerms.length : 0;
        const exactPhraseBonus =
          normalizedPhrase.length >= 2 && (lowerTitle.includes(normalizedPhrase) || lowerBody.includes(normalizedPhrase))
            ? 0.25
            : 0;
        const bm25Raw = typeof row.bm25_score === "number" && Number.isFinite(row.bm25_score) ? row.bm25_score : 0;
        const bm25RankBonus = Math.max(0, 1 - idx / Math.max(1, combinedRows.length)) * 0.25;
        const bm25NegativeBonus = bm25Raw < 0 ? Math.min(0.25, Math.abs(bm25Raw) * 0.02) : 0;
        const mtimeNum = typeof row.mtime_ms === "number" && Number.isFinite(row.mtime_ms) && row.mtime_ms > 0 ? row.mtime_ms : Date.parse(String(row.updated_at ?? ""));
        const ageDays = Number.isFinite(mtimeNum) ? Math.max(0, (nowMs - mtimeNum) / 86_400_000) : 365;
        const recencyBonus = 0.12 / (1 + ageDays / 30);
        const score =
          coverage * 2.0 +
          titleRatio * 0.6 +
          exactPhraseBonus +
          kindBoost(kind, scope) +
          bm25RankBonus +
          bm25NegativeBonus +
          recencyBonus;
        return { row, score, idx };
      })
      .sort((a, b) => b.score - a.score || a.idx - b.idx)
      .slice(0, capped);

    return ranked.map(({ row }) => {
      const safeBody = redactLikelySecrets(String(row.body ?? ""));
      const excerpt = snippetOf(safeBody, terms, 160);
      const location = row.location === null || row.location === undefined ? "" : String(row.location).trim();
      const snippet = location && !excerpt.includes(location) ? `${excerpt} | 位置：${location}` : excerpt;
      const refStr = row.ref ? String(row.ref) : undefined;
      return {
        path: String(row.path),
        ...(refStr ? { ref: refStr } : {}),
        title: redactLikelySecrets(String(row.title)),
        kind: toKind(row.kind, refStr),
        snippet,
      };
    });
  }
}
