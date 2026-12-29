import { newId } from "@shared/ids";
import type { Client } from "@libsql/client";
import type { ArtifactCreateInput, ArtifactRecord, ArtifactStatus } from "@shared/domain";
import { decodeCursor, encodeCursor, pageLimit, type CursorPage } from "@shared/pagination";
import { rowToArtifact } from "./rowMappers";

export interface ArtifactListFilter {
  readonly threadId?: string;
  readonly goalId?: string;
  readonly taskId?: string;
  readonly runId?: string;
  readonly partnerJobId?: string;
  readonly status?: ArtifactStatus;
  readonly search?: string;
  readonly limit?: number;
  readonly cursor?: string | null;
}

const VALID_ARTIFACT_STATUSES: ReadonlySet<ArtifactStatus> = new Set([
  "produced",
  "verified",
  "superseded",
  "missing",
  "archived",
]);

interface ArtifactCursor {
  readonly createdAt: string;
  readonly id: string;
}

function escapeLike(query: string): string {
  return query.replace(/[\\%_]/gu, (char) => `\\${char}`);
}

/**
 * Persistence layer for the generic `artifacts` index table.
 * Stores metadata and locations only — never file contents.
 */
export class ArtifactRepository {
  constructor(private readonly client: Client) {}

  private buildRecord(input: ArtifactCreateInput): ArtifactRecord {
    const title = input.title.trim();
    const location = input.location.trim();
    const kind = input.kind.trim();
    if (!kind || kind.length > 64 || /[\u0000-\u001f]/u.test(kind)) {
      throw new Error("交付物分类（kind）必须为 1-64 字符的非空字符串。");
    }
    if (!title) throw new Error("交付物标题不能为空。");
    if (!location) throw new Error("交付物位置不能为空。");
    const status = input.status ?? "produced";
    if (!VALID_ARTIFACT_STATUSES.has(status)) {
      throw new Error(`无效的产物状态：${String(status)}。`);
    }
    const now = new Date().toISOString();
    const record: ArtifactRecord = {
      id: newId("art"),
      runId: input.runId ?? null,
      threadId: input.threadId,
      goalId: input.goalId ?? null,
      taskId: input.taskId ?? null,
      partnerJobId: input.partnerJobId ?? null,
      kind,
      title,
      location,
      mimeType: input.mimeType ?? null,
      sizeBytes: input.sizeBytes ?? null,
      producer: input.producer.trim() || "boss",
      status,
      summary: (input.summary ?? "").trim(),
      createdAt: now,
    };

    return record;
  }

  private insertStatement(record:ArtifactRecord,guard?:{sql:string;args:readonly (string|null)[]}) {
    return {
      sql: `INSERT INTO artifacts (
              id, run_id, thread_id, goal_id, task_id, partner_job_id,
              kind, title, location, mime_type, size_bytes,
              producer, status, summary, created_at
            ) ${guard?`SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${guard.sql}`:'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'}`,
      args: [
        record.id, record.runId, record.threadId, record.goalId, record.taskId ?? null, record.partnerJobId,
        record.kind, record.title, record.location, record.mimeType, record.sizeBytes,
        record.producer, record.status, record.summary, record.createdAt,...(guard?.args??[]),
      ],
    };
  }

  async record(input:ArtifactCreateInput):Promise<ArtifactRecord> {
    const record=this.buildRecord(input);
    await this.client.execute(this.insertStatement(record));
    return record;
  }

  /** Atomically register a new file observation per actual run, retiring previous metadata for
   * the same mutable location only when the new row was inserted. This is not a historical file backup. */
  async recordTurnFile(input:ArtifactCreateInput):Promise<ArtifactRecord|null> {
    const record=this.buildRecord(input);
    const guard={sql:`NOT EXISTS (SELECT 1 FROM artifacts WHERE thread_id = ? AND location = ? AND kind = 'file' AND partner_job_id IS NULL${record.runId?" AND run_id = ?":""})`,
      args:[record.threadId,record.location,...(record.runId?[record.runId]:[])]};
    const insert=this.insertStatement(record,guard);
    const steps=record.runId?[insert,{
      sql:`UPDATE artifacts SET status='superseded' WHERE thread_id=? AND location=? AND kind='file' AND partner_job_id IS NULL
           AND id<>? AND status IN ('produced','verified') AND EXISTS (SELECT 1 FROM artifacts WHERE id=?)`,
      args:[record.threadId,record.location,record.id,record.id],
    }]:[insert];
    const results=await this.client.batch(steps,"write");
    return results[0]?.rowsAffected===1?record:null;
  }

  async get(id: string): Promise<ArtifactRecord | null> {
    const res = await this.client.execute({ sql: "SELECT * FROM artifacts WHERE id = ?", args: [id] });
    return res.rows[0] ? rowToArtifact(res.rows[0]) : null;
  }

  private whereFor(filter: ArtifactListFilter): { readonly sql: string; readonly args: Array<string | number> } {
    const clauses: string[] = [];
    const args: Array<string | number> = [];
    if (filter.threadId) { clauses.push("thread_id = ?"); args.push(filter.threadId); }
    if (filter.goalId) { clauses.push("goal_id = ?"); args.push(filter.goalId); }
    if (filter.taskId) { clauses.push("task_id = ?"); args.push(filter.taskId); }
    if (filter.runId) { clauses.push("run_id = ?"); args.push(filter.runId); }
    if (filter.partnerJobId) { clauses.push("partner_job_id = ?"); args.push(filter.partnerJobId); }
    if (filter.status) { clauses.push("status = ?"); args.push(filter.status); }
    const needle = filter.search?.trim();
    if (needle) {
      clauses.push("(LOWER(title) LIKE ? ESCAPE '\\' OR LOWER(summary) LIKE ? ESCAPE '\\' OR LOWER(location) LIKE ? ESCAPE '\\' OR id = ?)");
      const pattern = `%${escapeLike(needle.toLocaleLowerCase())}%`;
      args.push(pattern, pattern, pattern, needle);
    }
    return { sql: clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "", args };
  }

  async listPage(filter: ArtifactListFilter = {}): Promise<CursorPage<ArtifactRecord>> {
    const limit = pageLimit(filter.limit, 50, 200);
    const where = this.whereFor(filter);
    const countRes = await this.client.execute({
      sql: `SELECT COUNT(*) AS total FROM artifacts ${where.sql}`,
      args: where.args,
    });
    const total = Number(countRes.rows[0]?.total ?? 0);
    const args = [...where.args];
    let cursorClause = "";
    if (filter.cursor) {
      const cursor = decodeCursor<ArtifactCursor>(filter.cursor);
      if (!cursor) throw new Error("产物列表游标无法识别；请刷新列表后再试，产物本身未改动。");
      cursorClause = `${where.sql ? "AND" : "WHERE"} (created_at < ? OR (created_at = ? AND id > ?))`;
      args.push(cursor.createdAt, cursor.createdAt, cursor.id);
    }
    args.push(limit + 1);
    const res = await this.client.execute({
      sql: `SELECT * FROM artifacts ${where.sql} ${cursorClause} ORDER BY created_at DESC, id ASC LIMIT ?`,
      args,
    });
    const items = res.rows.slice(0, limit).map(rowToArtifact);
    const hasMore = res.rows.length > limit;
    const last = items[items.length - 1];
    return {
      items,
      total,
      limit,
      hasMore,
      nextCursor: hasMore && last ? encodeCursor({ createdAt: last.createdAt, id: last.id }) : null,
    };
  }

  async list(filter: ArtifactListFilter = {}): Promise<readonly ArtifactRecord[]> {
    const page = await this.listPage({ ...filter, cursor: null, limit: Math.min(filter.limit ?? 50, 200) });
    return page.items;
  }

  /**
   * Artifacts of many tasks in ONE IN-list query — the workbench detail aggregates a task and its
   * children without a query per task (V2.1 §5.2, zero N+1). Most recent first, hard-capped.
   */
  async listByTaskIds(taskIds: readonly string[], limit = 50): Promise<readonly ArtifactRecord[]> {
    const ids = [...new Set(taskIds.filter(Boolean))].slice(0, 100);
    if (ids.length === 0) return [];
    const placeholders = ids.map(() => "?").join(", ");
    const res = await this.client.execute({
      sql: `SELECT * FROM artifacts WHERE task_id IN (${placeholders}) ORDER BY created_at DESC, id ASC LIMIT ?`,
      args: [...ids, Math.max(1, Math.min(Math.floor(limit), 200))],
    });
    return res.rows.map(rowToArtifact);
  }

  /** Every location ever recorded for one partner job — the FULL set, so a replay of a 201-file
   * delivery deduplicates exactly like a replay of three files. */
  async listLocationsByPartnerJob(jobId: string): Promise<readonly string[]> {
    const res = await this.client.execute({
      sql: "SELECT DISTINCT location FROM artifacts WHERE partner_job_id = ?",
      args: [jobId],
    });
    return res.rows.map((row) => String(row.location));
  }

  async updateStatus(id: string, status: ArtifactStatus): Promise<ArtifactRecord | null> {
    if (!VALID_ARTIFACT_STATUSES.has(status)) {
      throw new Error(`无效的产物状态：${String(status)}。`);
    }
    await this.client.execute({ sql: "UPDATE artifacts SET status = ? WHERE id = ?", args: [status, id] });
    return this.get(id);
  }
}
