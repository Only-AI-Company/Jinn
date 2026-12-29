import type { Client } from "@libsql/client";
import { stripUntrustedSpans } from "./sessionTranscriptExtractor";

export interface ActivityBucket {
  readonly lines: readonly string[];
  readonly latestMs: number;
}

export interface CrossSourceActivityIndex {
  readonly threadActivity: ReadonlyMap<string, ActivityBucket>;
  readonly goalActivity: ReadonlyMap<string, ActivityBucket>;
  readonly rhythmActivity: ReadonlyMap<string, ActivityBucket>;
  readonly threadSegments: ReadonlyMap<string, readonly string[]>;
}

interface MutableBucket {
  lines: string[];
  latestMs: number;
}

function timestampMs(value: unknown): number {
  const parsed = typeof value === "string" ? Date.parse(value) : Number.NaN;
  return Number.isFinite(parsed) ? Math.floor(parsed) : 0;
}

function clean(value: unknown, limit: number): string {
  const text = typeof value === "string" ? value : value == null ? "" : String(value);
  const normalized = stripUntrustedSpans(text);
  return normalized.length > limit ? `${normalized.slice(0, limit)}…` : normalized;
}

function shortWhen(value: unknown): string {
  const ms = timestampMs(value);
  return ms > 0 ? new Date(ms).toISOString().slice(0, 16).replace("T", " ") : "";
}

function add(
  map: Map<string, MutableBucket>,
  counts: Map<string, number>,
  source: string,
  key: string,
  line: string,
  at: unknown,
  limit: number,
): void {
  if (!key || !line) return;
  const bucket = map.get(key) ?? { lines: [], latestMs: 0 };
  const countKey = `${source}:${key}`;
  const count = counts.get(countKey) ?? 0;
  if (count < limit) {
    bucket.lines.push(line);
    counts.set(countKey, count + 1);
  }
  bucket.latestMs = Math.max(bucket.latestMs, timestampMs(at));
  map.set(key, bucket);
}

function freezeBuckets(source: Map<string, MutableBucket>): ReadonlyMap<string, ActivityBucket> {
  return new Map(Array.from(source, ([key, bucket]) => [key, { lines: bucket.lines, latestMs: bucket.latestMs }]));
}

/** Reads concise, bounded activity records without exposing raw action payloads or receipts. */
export async function collectCrossSourceActivity(db: Client): Promise<CrossSourceActivityIndex> {
  const threads = new Map<string, MutableBucket>();
  const goals = new Map<string, MutableBucket>();
  const rhythms = new Map<string, MutableBucket>();
  const segments = new Map<string, string[]>();
  const lineCounts = new Map<string, number>();

  try {
    const rows = await db.execute({
      sql: `SELECT thread_id, tool_name, action_summary, status, created_at FROM approvals
            WHERE status IN ('pending', 'expired') ORDER BY created_at DESC LIMIT 100`,
      args: [],
    });
    for (const row of rows.rows) {
      const threadId = clean(row.thread_id, 200);
      const summary = clean(row.action_summary, 220);
      if (!threadId || !summary) continue;
      const statusLabel = row.status === "expired" ? "已过期审批" : "待审批";
      const toolName = clean(row.tool_name, 80);
      add(threads, lineCounts, "approvals", threadId, `${statusLabel}：${toolName ? `${toolName} ` : ""}${summary}`, row.created_at, 5);
    }
  } catch {
    // Optional table may be absent in legacy or minimal databases.
  }

  try {
    const rows = await db.execute({
      sql: `SELECT thread_id, tool_name, target_summary, status, created_at FROM action_audit
            WHERE status IN ('committed', 'failed', 'unknown') ORDER BY created_at DESC LIMIT 150`,
      args: [],
    });
    for (const row of rows.rows) {
      const status = clean(row.status, 32);
      const toolName = clean(row.tool_name, 80);
      const summary = clean(row.target_summary, 220);
      const when = shortWhen(row.created_at);
      const line = `已执行外发 [${status}] ${toolName}：${summary}${when ? ` ${when}` : ""}`;
      add(threads, lineCounts, "action_audit", clean(row.thread_id, 200), line, row.created_at, 8);
    }
  } catch {
    // Optional table may be absent in legacy or minimal databases.
  }

  try {
    const rows = await db.execute({
      sql: `SELECT thread_id, goal_id, tool_name, action_summary, status, note, created_at, decided_at, executed_at
            FROM action_proposals
            ORDER BY COALESCE(executed_at, decided_at, created_at) DESC LIMIT 120`,
      args: [],
    });
    for (const row of rows.rows) {
      const status = clean(row.status, 32);
      const toolName = clean(row.tool_name, 80);
      const summary = clean(row.action_summary, 180);
      const note = clean(row.note, 120);
      if (!summary) continue;
      const line = `对外提案 [${status}] ${toolName}：${summary}${note ? `（备注：${note}）` : ""}`;
      const at = row.executed_at ?? row.decided_at ?? row.created_at;
      add(threads, lineCounts, "action_proposals", clean(row.thread_id, 200), line, at, 6);
      add(goals, lineCounts, "action_proposals-goal", clean(row.goal_id, 200), line, at, 6);
    }
  } catch {
    // Optional table may be absent in legacy or minimal databases.
  }

  try {
    const rows = await db.execute({
      sql: `SELECT parent_thread_id, partner_id, status, result_summary, created_at, finished_at FROM partner_jobs
            WHERE status IN ('completed', 'failed', 'needs_user')
            ORDER BY COALESCE(finished_at, created_at) DESC LIMIT 120`,
      args: [],
    });
    for (const row of rows.rows) {
      const status = clean(row.status, 32);
      const summary = clean(row.result_summary, 220);
      if (!summary && status !== "failed" && status !== "needs_user") continue;
      const line = `伙伴结果 [${clean(row.partner_id, 100)}/${status}]：${summary}`;
      add(threads, lineCounts, "partner_jobs", clean(row.parent_thread_id, 200), line, row.finished_at ?? row.created_at, 6);
    }
  } catch {
    // Optional table may be absent in legacy or minimal databases.
  }

  try {
    const rows = await db.execute({
      sql: `SELECT rhythm_id, status, last_step_summary, created_at, finished_at FROM run_telemetry
            WHERE rhythm_id IS NOT NULL AND status != 'running'
            ORDER BY COALESCE(finished_at, created_at) DESC LIMIT 150`,
      args: [],
    });
    for (const row of rows.rows) {
      const status = clean(row.status, 32);
      const summary = clean(row.last_step_summary, 200);
      const when = shortWhen(row.finished_at ?? row.created_at);
      add(rhythms, lineCounts, "run_telemetry", clean(row.rhythm_id, 200), `运行记录 [${status}]${when ? ` ${when}` : ""}：${summary}`, row.finished_at ?? row.created_at, 4);
    }
  } catch {
    // Optional table may be absent in legacy or minimal databases.
  }

  try {
    const rows = await db.execute({
      sql: "SELECT thread_id, session_path, generation FROM thread_session_segments ORDER BY generation DESC LIMIT 200",
      args: [],
    });
    let total = 0;
    for (const row of rows.rows) {
      if (total >= 150) break;
      const threadId = clean(row.thread_id, 200);
      const path = typeof row.session_path === "string" ? row.session_path.trim() : "";
      if (!threadId || !path) continue;
      const bucket = segments.get(threadId) ?? [];
      if (bucket.length >= 3) continue;
      bucket.push(path);
      segments.set(threadId, bucket);
      total += 1;
    }
  } catch {
    // Optional table may be absent in legacy or minimal databases.
  }

  return {
    threadActivity: freezeBuckets(threads),
    goalActivity: freezeBuckets(goals),
    rhythmActivity: freezeBuckets(rhythms),
    threadSegments: new Map(segments),
  };
}
