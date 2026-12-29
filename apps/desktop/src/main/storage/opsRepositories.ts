import { newId } from "@shared/ids";
import type { Client } from "@libsql/client";
import type {
  ActionAuditListQuery,
  RunTelemetryListQuery,
  TelemetryRunFilter,
  ActionAuditRecord,
  ActionAuditStatus,
  ActionAuditVerification,
  ActionAuditVerificationOutcome,
  ApprovalRecord,
  ApprovalStatus,
  ExtensionCursorRecord,
  InboxItemRecord,
  InboxItemStatus,
  InboxListQuery,
  InboxStatusCounts,
  PartnerJobEventRecord,
  PartnerJobEventType,
  PartnerJobRecord,
  PartnerJobStatus,
  RunTelemetryRecord,
} from "@shared/domain";
import { decodeCursor, encodeCursor, pageLimit, type CursorPage } from "@shared/pagination";
import type { InboxIngestInput, HostPartnerJobListQuery } from "@shared/hostBridge";
import type { TelemetryGroupSummary, TelemetrySummary } from "@shared/ipc";
import type { RunTelemetryInput } from "./telemetryInput";
import {
  asNumber,
  rowToApproval,
  rowToAudit,
  rowToCursor,
  rowToInbox,
  rowToPartnerJob,
  rowToTelemetry,
} from "./rowMappers";
/**
 * Operational transactional repositories:
 * `inbox_items`, `extension_cursors`, `approvals`, `action_audit`, `partner_jobs`, `run_telemetry`.
 */
export class JinnOpsRepositories {
  constructor(private readonly client: Client) {}

  // 4. inbox_items (deduplicated per `(source_extension_id, external_id)`)
  async listInbox(status?: InboxItemStatus, limit = 100): Promise<readonly InboxItemRecord[]> {
    const bounded = Math.max(1, Math.min(200, limit));
    const res = await this.client.execute({
      sql: status
        ? "SELECT * FROM inbox_items WHERE status = ? ORDER BY created_at DESC, id ASC LIMIT ?"
        : "SELECT * FROM inbox_items ORDER BY created_at DESC, id ASC LIMIT ?",
      args: status ? [status, bounded] : [bounded],
    });
    return res.rows.map(rowToInbox);
  }

  private inboxWhere(query: InboxListQuery): { readonly sql: string; readonly args: Array<string | number> } {
    const clauses: string[] = [];
    const args: Array<string | number> = [];
    if (query.status) { clauses.push("status = ?"); args.push(query.status); }
    if (query.sourceExtensionId) { clauses.push("source_extension_id = ?"); args.push(query.sourceExtensionId); }
    const needle = query.search?.trim();
    if (needle) {
      clauses.push("(LOWER(title) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(snapshot_text, '')) LIKE ? ESCAPE '\\' OR LOWER(parts_json) LIKE ? ESCAPE '\\' OR id = ?)");
      const escaped = needle.toLocaleLowerCase().replace(/[\\%_]/gu, (char) => `\\${char}`);
      const pattern = `%${escaped}%`;
      args.push(pattern, pattern, pattern, needle);
    }
    if (query.from) { clauses.push("created_at >= ?"); args.push(query.from); }
    if (query.to) {
      const normalizedTo = /^\d{4}-\d{2}-\d{2}$/u.test(query.to.trim())
        ? `${query.to.trim()}T23:59:59.999Z`
        : query.to;
      clauses.push("created_at <= ?");
      args.push(normalizedTo);
    }
    return { sql: clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "", args };
  }

  async listInboxPage(query: InboxListQuery = {}): Promise<CursorPage<InboxItemRecord>> {
    const limit = pageLimit(query.limit, 50, 200);
    const where = this.inboxWhere(query);
    const countRes = await this.client.execute({
      sql: `SELECT COUNT(*) AS total FROM inbox_items ${where.sql}`,
      args: where.args,
    });
    const total = Number(countRes.rows[0]?.total ?? 0);
    const args = [...where.args];
    let cursorClause = "";
    if (query.cursor) {
      const cursor = decodeCursor<{ createdAt: string; id: string }>(query.cursor);
      if (!cursor) throw new Error("收件箱列表游标无法识别；请刷新列表后再试，条目本身未改动。");
      cursorClause = `${where.sql ? "AND" : "WHERE"} (created_at < ? OR (created_at = ? AND id > ?))`;
      args.push(cursor.createdAt, cursor.createdAt, cursor.id);
    }
    args.push(limit + 1);
    const res = await this.client.execute({
      sql: `SELECT * FROM inbox_items ${where.sql} ${cursorClause} ORDER BY created_at DESC, id ASC LIMIT ?`,
      args,
    });
    const items = res.rows.slice(0, limit).map(rowToInbox);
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

  async countInbox(query: Omit<InboxListQuery, "status" | "cursor" | "limit"> = {}): Promise<InboxStatusCounts> {
    const where = this.inboxWhere(query);
    const res = await this.client.execute({
      sql: `SELECT status, COUNT(*) AS n FROM inbox_items ${where.sql} GROUP BY status`,
      args: where.args,
    });
    const counts = { unread: 0, processed: 0, archived: 0, all: 0 };
    for (const row of res.rows) {
      const status = String(row.status);
      const n = Number(row.n ?? 0);
      if (status === "unread" || status === "processed" || status === "archived") counts[status] = n;
      counts.all += n;
    }
    return counts;
  }

  async getInboxItem(id: string): Promise<InboxItemRecord | null> {
    const res = await this.client.execute({ sql: "SELECT * FROM inbox_items WHERE id = ?", args: [id] });
    return res.rows[0] ? rowToInbox(res.rows[0]) : null;
  }

  /** One conversation's items, newest first, across all statuses (review #7) — never "newest 100 global". */
  async listInboxByThread(threadId: string): Promise<readonly InboxItemRecord[]> {
    const res = await this.client.execute({
      sql: "SELECT * FROM inbox_items WHERE thread_id = ? ORDER BY updated_at DESC LIMIT 200",
      args: [threadId],
    });
    return res.rows.map(rowToInbox);
  }

  async ingestInboxItem(
    input: InboxIngestInput,
  ): Promise<{ readonly item: InboxItemRecord; readonly deduplicated: boolean }> {
    const normalizedExternalId = input.externalId?.trim() || null;
    if (normalizedExternalId) {
      const existing = await this.client.execute({
        sql: "SELECT * FROM inbox_items WHERE source_extension_id = ? AND external_id = ?",
        args: [input.sourceExtensionId, normalizedExternalId],
      });
      if (existing.rows[0]) {
        return { item: rowToInbox(existing.rows[0]), deduplicated: true };
      }
    }
    const now = new Date().toISOString();
    const record: InboxItemRecord = {
      id: newId("inb"),
      sourceExtensionId: input.sourceExtensionId,
      externalId: normalizedExternalId,
      title: input.title.trim() || "未命名条目",
      parts: input.parts,
      snapshotText: input.snapshotText ?? null,
      snapshotStatus: input.snapshotText ? "ok" : "none",
      status: "unread",
      threadId: null,
      createdAt: now,
      updatedAt: now,
    };
    try {
      await this.client.execute({
        sql: `INSERT INTO inbox_items (id, source_extension_id, external_id, title, parts_json, snapshot_text, snapshot_status, status, thread_id, created_at, updated_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        args: [
          record.id,
          record.sourceExtensionId,
          record.externalId,
          record.title,
          JSON.stringify(record.parts),
          record.snapshotText,
          record.snapshotStatus,
          record.status,
          record.threadId,
          record.createdAt,
          record.updatedAt,
        ],
      });
    } catch (error) {
      if (normalizedExternalId && /UNIQUE constraint failed|SQLITE_CONSTRAINT_UNIQUE/iu.test(String(error))) {
        const existing = await this.client.execute({
          sql: "SELECT * FROM inbox_items WHERE source_extension_id = ? AND external_id = ?",
          args: [input.sourceExtensionId, normalizedExternalId],
        });
        if (existing.rows[0]) {
          return { item: rowToInbox(existing.rows[0]), deduplicated: true };
        }
      }
      throw error;
    }
    return { item: record, deduplicated: false };
  }

  async updateInboxStatus(id: string, status: InboxItemStatus, threadId?: string, preserveLinkedThread=false): Promise<InboxItemRecord> {
    const now = new Date().toISOString();
    await this.client.execute({
      sql: threadId !== undefined
        ? (preserveLinkedThread?"UPDATE inbox_items SET status = ?, thread_id = COALESCE(thread_id, ?), updated_at = ? WHERE id = ?":"UPDATE inbox_items SET status = ?, thread_id = ?, updated_at = ? WHERE id = ?")
        : "UPDATE inbox_items SET status = ?, updated_at = ? WHERE id = ?",
      args: threadId !== undefined ? [status, threadId, now, id] : [status, now, id],
    });
    const updated = await this.getInboxItem(id);
    if (!updated) throw new Error(`Inbox item ${id} not found.`);
    return updated;
  }

  // 5. extension_cursors
  async getCursor(extensionId: string, cursorKey: string): Promise<ExtensionCursorRecord | null> {
    const res = await this.client.execute({
      sql: "SELECT * FROM extension_cursors WHERE extension_id = ? AND cursor_key = ?",
      args: [extensionId, cursorKey],
    });
    return res.rows[0] ? rowToCursor(res.rows[0]) : null;
  }

  async setCursor(
    extensionId: string,
    cursorKey: string,
    cursorValue: string,
    watchedRefs: readonly string[] = [],
  ): Promise<ExtensionCursorRecord> {
    const now = new Date().toISOString();
    const record: ExtensionCursorRecord = {
      extensionId,
      cursorKey,
      cursorValue,
      watchedRefs,
      updatedAt: now,
      lastError: null,
      failCount: 0,
    };
    await this.client.execute({
      sql: `INSERT INTO extension_cursors (extension_id, cursor_key, cursor_value, watched_refs_json, updated_at, last_error, fail_count)
            VALUES (?, ?, ?, ?, ?, NULL, 0)
            ON CONFLICT(extension_id, cursor_key) DO UPDATE SET
              cursor_value = excluded.cursor_value,
              watched_refs_json = excluded.watched_refs_json,
              updated_at = excluded.updated_at,
              last_error = NULL,
              fail_count = 0`,
      args: [extensionId, cursorKey, cursorValue, JSON.stringify(watchedRefs), now],
    });
    return record;
  }

  // 6. approvals
  async createApproval(
    input: Omit<ApprovalRecord, "id" | "status" | "createdAt" | "resolvedAt">,
  ): Promise<ApprovalRecord> {
    const record: ApprovalRecord = {
      id: newId("apr"),
      ...input,
      status: "pending",
      createdAt: new Date().toISOString(),
      resolvedAt: null,
    };
    await this.client.execute({
      sql: `INSERT INTO approvals (id, thread_id, partner_id, tool_name, action_summary, payload_json, idempotency_key, status, created_at, resolved_at, destructive)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
      args: [
        record.id,
        record.threadId,
        record.partnerId,
        record.toolName,
        record.actionSummary,
        record.payloadJson,
        record.idempotencyKey,
        record.status,
        record.createdAt,
        record.destructive === true ? 1 : 0,
      ],
    });
    return record;
  }

  /** How the approvals of one thread ended, for rows created at or after `since`: what the person was asked and said. */
  async countApprovalsSince(threadId: string, since: string): Promise<Record<string, number>> {
    const res = await this.client.execute({
      sql: "SELECT status, COUNT(*) AS n FROM approvals WHERE thread_id = ? AND created_at >= ? GROUP BY status",
      args: [threadId, since],
    });
    const counts: Record<string, number> = {};
    for (const row of res.rows) counts[String(row.status)] = Number(row.n ?? 0);
    return counts;
  }

  async listPendingApprovals(threadId?: string): Promise<readonly ApprovalRecord[]> {
    if (threadId) {
      const res = await this.client.execute({
        sql: "SELECT * FROM approvals WHERE status = 'pending' AND thread_id = ? ORDER BY created_at ASC",
        args: [threadId],
      });
      return res.rows.map(rowToApproval);
    }
    const res = await this.client.execute(
      "SELECT * FROM approvals WHERE status = 'pending' ORDER BY created_at ASC",
    );
    return res.rows.map(rowToApproval);
  }

  async resolveApproval(id: string, status: Exclude<ApprovalStatus, "pending">): Promise<ApprovalRecord> {
    const now = new Date().toISOString();
    await this.client.execute({
      sql: "UPDATE approvals SET status = ?, resolved_at = ? WHERE id = ? AND status = 'pending'",
      args: [status, now, id],
    });
    const res = await this.client.execute({ sql: "SELECT * FROM approvals WHERE id = ?", args: [id] });
    if (!res.rows[0]) throw new Error(`Approval ${id} not found.`);
    return rowToApproval(res.rows[0]);
  }

  // 7. action_audit
  async findActionAuditByKey(idempotencyKey: string): Promise<ActionAuditRecord | null> {
    const res = await this.client.execute({
      sql: "SELECT * FROM action_audit WHERE idempotency_key = ?",
      args: [idempotencyKey],
    });
    return res.rows[0] ? rowToAudit(res.rows[0]) : null;
  }

  /** The newest audit row written under one approval: what became of the call it let through. */
  async findLatestActionAuditByApprovalId(approvalId: string): Promise<ActionAuditRecord | null> {
    const res = await this.client.execute({
      sql: "SELECT * FROM action_audit WHERE approval_id = ? ORDER BY created_at DESC, id DESC LIMIT 1",
      args: [approvalId],
    });
    return res.rows[0] ? rowToAudit(res.rows[0]) : null;
  }

  async listActionAudits(limit = 50, status?: ActionAuditStatus): Promise<readonly ActionAuditRecord[]> {
    const bounded = Math.max(1, Math.min(200, limit));
    const res = await this.client.execute({
      sql: `SELECT * FROM action_audit ${status ? "WHERE status = ?" : ""} ORDER BY created_at DESC, id DESC LIMIT ?`,
      args: status ? [status, bounded] : [bounded],
    });
    return res.rows.map(rowToAudit);
  }

  private auditWhere(query: ActionAuditListQuery): { readonly sql: string; readonly args: Array<string | number> } {
    const clauses: string[] = [];
    const args: Array<string | number> = [];
    if (query.status) { clauses.push("status = ?"); args.push(query.status); }
    if (query.filter === "unresolved") {
      clauses.push("status = 'unknown' AND (verification_json IS NULL OR json_extract(verification_json, '$.outcome') = 'still_unknown')");
    } else if (query.filter === "verified") {
      clauses.push("verification_json IS NOT NULL");
    }
    return { sql: clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "", args };
  }

  async listActionAuditsPage(query: ActionAuditListQuery = {}): Promise<CursorPage<ActionAuditRecord>> {
    const limit = pageLimit(query.limit, 50, 200);
    const where = this.auditWhere(query);
    const countRes = await this.client.execute({
      sql: `SELECT COUNT(*) AS total FROM action_audit ${where.sql}`,
      args: where.args,
    });
    const total = Number(countRes.rows[0]?.total ?? 0);
    const args = [...where.args];
    let cursorClause = "";
    if (query.cursor) {
      const cursor = decodeCursor<{ createdAt: string; id: string }>(query.cursor);
      if (!cursor) throw new Error("外发记录游标无法识别；请刷新后再试，记录本身未改动。");
      cursorClause = `${where.sql ? "AND" : "WHERE"} (created_at < ? OR (created_at = ? AND id < ?))`;
      args.push(cursor.createdAt, cursor.createdAt, cursor.id);
    }
    args.push(limit + 1);
    const res = await this.client.execute({
      sql: `SELECT * FROM action_audit ${where.sql} ${cursorClause} ORDER BY created_at DESC, id DESC LIMIT ?`,
      args,
    });
    const items = res.rows.slice(0, limit).map(rowToAudit);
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

  async countUnresolvedActionAudits(): Promise<number> {
    const res = await this.client.execute(
      "SELECT COUNT(*) AS n FROM action_audit WHERE status = 'unknown' AND (verification_json IS NULL OR json_extract(verification_json, '$.outcome') = 'still_unknown')",
    );
    return Number(res.rows[0]?.n ?? 0);
  }

  /**
   * Records the person's verification of an outward action whose outcome was unknown. The execution
   * row's `status` is never rewritten; only the first verification lands (a repeat of the same
   * outcome is idempotent, a conflicting one is refused).
   */
  async resolveActionAudit(input: {
    readonly auditId: string;
    readonly outcome: ActionAuditVerificationOutcome;
    readonly evidence: string;
    readonly note?: string;
  }): Promise<ActionAuditRecord> {
    const evidence = input.evidence.trim();
    if (!evidence) throw new Error("核验需要写明依据（例如在目标平台看到了什么）；没有写入任何核验结果。");
    if (input.outcome !== "confirmed_executed" && input.outcome !== "confirmed_not_executed" && input.outcome !== "still_unknown") {
      throw new Error("未知的核验结论；没有写入任何核验结果。");
    }
    const existingRes = await this.client.execute({ sql: "SELECT * FROM action_audit WHERE id = ?", args: [input.auditId] });
    const existing = existingRes.rows[0] ? rowToAudit(existingRes.rows[0]) : null;
    if (!existing) throw new Error("这条外发记录已不存在；没有写入任何核验结果。");
    if (existing.status !== "unknown") throw new Error("只有结果待核验（unknown）的外发记录可以核验；这条记录已有确定执行结果。");
    if (existing.verification) {
      if (existing.verification.outcome === input.outcome && existing.verification.evidence === evidence) return existing;
      if (existing.verification.outcome !== "still_unknown") {
        throw new Error("这条记录已经核验过；改动核验结论需要明确的新核验，不能被重复提交覆盖。");
      }
    }
    const now = new Date().toISOString();
    const verification: ActionAuditVerification = {
      outcome: input.outcome,
      evidence,
      ...(input.note?.trim() ? { note: input.note.trim() } : {}),
      verifiedAt: now,
      operator: "user",
      source: "manual_verification",
    };
    const updated = await this.client.execute({
      sql: `UPDATE action_audit SET verification_json = ?, verified_at = ?
            WHERE id = ? AND status = 'unknown'
              AND (verification_json IS NULL OR json_extract(verification_json, '$.outcome') = 'still_unknown')`,
      args: [JSON.stringify(verification), now, input.auditId],
    });
    if ((updated.rowsAffected ?? 0) === 1) {
      const fresh = await this.client.execute({ sql: "SELECT * FROM action_audit WHERE id = ?", args: [input.auditId] });
      return rowToAudit(fresh.rows[0]!);
    }
    const againRes = await this.client.execute({ sql: "SELECT * FROM action_audit WHERE id = ?", args: [input.auditId] });
    const again = againRes.rows[0] ? rowToAudit(againRes.rows[0]) : null;
    if (again?.verification?.outcome === input.outcome && again.verification.evidence === evidence) return again;
    throw new Error("这条记录刚刚已被核验或状态已变化；请刷新后查看最新结果，没有覆盖已有核验。");
  }

  /** The same action in this conversation whose result is still not known, if there was one. */
  async findUnknownActionAudit(threadId: string, toolName: string, targetSummary: string): Promise<ActionAuditRecord | null> {
    const res = await this.client.execute({
      sql: "SELECT * FROM action_audit WHERE thread_id = ? AND tool_name = ? AND target_summary = ? AND status = 'unknown' AND (verification_json IS NULL OR json_extract(verification_json, '$.outcome') != 'confirmed_not_executed') ORDER BY created_at DESC LIMIT 1",
      args: [threadId, toolName, targetSummary],
    });
    return res.rows[0] ? rowToAudit(res.rows[0]) : null;
  }
  async reconcilePendingActionAudits(reason: string): Promise<number> {
    const receipt = JSON.stringify({ phase: "reconciled_on_startup", reason });
    const res = await this.client.execute({
      sql: "UPDATE action_audit SET status = 'unknown', external_receipt_json = ? WHERE status = 'pending'",
      args: [receipt],
    });
    return res.rowsAffected ?? 0;
  }

  async markPendingActionAuditUnknown(idempotencyKey: string, receiptJson: string): Promise<boolean> {
    const res = await this.client.execute({
      sql: "UPDATE action_audit SET status = 'unknown', external_receipt_json = ? WHERE idempotency_key = ? AND status = 'pending'",
      args: [receiptJson, idempotencyKey],
    });
    return (res.rowsAffected ?? 0) > 0;
  }

  async recordActionAudit(input: Omit<ActionAuditRecord, "id" | "createdAt">): Promise<ActionAuditRecord> {
    const record: ActionAuditRecord = {
      id: newId("aud"),
      ...input,
      createdAt: new Date().toISOString(),
    };
    // Never let a late timeout/failure overwrite an already committed outward audit row.
    await this.client.execute({
      sql: `INSERT INTO action_audit (id, idempotency_key, approval_id, thread_id, tool_name, target_summary, status, external_receipt_json, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(idempotency_key) DO UPDATE SET
              approval_id = excluded.approval_id,
              status = excluded.status,
              target_summary = excluded.target_summary,
              external_receipt_json = excluded.external_receipt_json,
              created_at = excluded.created_at
            WHERE action_audit.status != 'committed'`,
      args: [
        record.id,
        record.idempotencyKey,
        record.approvalId,
        record.threadId,
        record.toolName,
        record.targetSummary,
        record.status,
        record.externalReceiptJson,
        record.createdAt,
      ],
    });
    return record;
  }

  // 8. partner_jobs
  async createPartnerJob(
    input: Omit<
      PartnerJobRecord,
      "id" | "status" | "resultSummary" | "artifacts" | "tokenUsageJson" | "createdAt" | "finishedAt"
    > & {
      /** The host may pre-generate the id (the collaboration dispatch does, before its transaction). */
      readonly id?: string;
      /** Ordinary delegation stays `running` (the historical shape); a two-phase collaboration
       * dispatch lands as `queued` so an unstarted job stays provably unstarted. */
      readonly initialStatus?: "queued" | "running";
    },
  ): Promise<PartnerJobRecord> {
    const record: PartnerJobRecord = {
      id: input.id?.trim() || newId("job"),
      ...input,
      expectedOutput: input.expectedOutput ?? null,
      contextRefs: input.contextRefs ?? [],
      dispatchManifestJson: input.dispatchManifestJson ?? null,
      status: input.initialStatus ?? "running",
      resultSummary: null,
      artifacts: [],
      tokenUsageJson: null,
      createdAt: new Date().toISOString(),
      finishedAt: null,
    };
    await this.client.execute({
      sql: `INSERT INTO partner_jobs (id, parent_thread_id, partner_id, runtime, prompt, cwd, expected_output, context_refs_json, dispatch_manifest_json, external_session_id, status, result_summary, artifacts_json, token_usage_json, created_at, finished_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, '[]', NULL, ?, NULL)`,
      args: [
        record.id,
        record.parentThreadId,
        record.partnerId,
        record.runtime,
        record.prompt,
        record.cwd,
        record.expectedOutput ?? null,
        JSON.stringify(record.contextRefs ?? []),
        record.dispatchManifestJson ?? null,
        record.externalSessionId,
        record.status,
        record.createdAt,
      ],
    });
    return record;
  }

  /** The second phase of the two-phase dispatch: exactly one caller moves queued to running;
   * a job that was already claimed, cancelled or finished refuses, and stays provably unstarted
   * while it is still `queued`. */
  async claimQueuedPartnerJob(jobId: string): Promise<boolean> {
    const res = await this.client.execute({
      sql: "UPDATE partner_jobs SET status = 'running' WHERE id = ? AND status = 'queued'",
      args: [jobId],
    });
    return (res.rowsAffected ?? 0) === 1;
  }

  async findRunningJobForCwd(cwd: string): Promise<PartnerJobRecord | null> {
    const res = await this.client.execute({
      sql: "SELECT * FROM partner_jobs WHERE status IN ('queued', 'running') AND cwd = ? LIMIT 1",
      args: [cwd],
    });
    return res.rows[0] ? rowToPartnerJob(res.rows[0]) : null;
  }

  /** Marks plain stale jobs failed. Collaboration jobs (dispatched through the collaboration
   * event table) are excluded — their recovery keeps the occupancy and follows its own scan. */
  async reconcileStalePartnerJobs(reason: string): Promise<number> {
    const now = new Date().toISOString();
    const res = await this.client.execute({
      sql: `UPDATE partner_jobs
            SET status = 'failed', result_summary = COALESCE(result_summary, ?), finished_at = ?
            WHERE status IN ('queued', 'running')
              AND id NOT IN (
                SELECT partner_job_id FROM task_collaboration_events
                WHERE kind = 'dispatch' AND partner_job_id IS NOT NULL
              )`,
      args: [reason, now],
    });
    return res.rowsAffected ?? 0;
  }

  /** Structured unknown-outcome check for the recovery paths — never a summary parse. */
  async hasPartnerJobEvent(jobId: string, eventType: PartnerJobEventType): Promise<boolean> {
    const res = await this.client.execute({
      sql: "SELECT 1 AS present FROM partner_job_events WHERE job_id = ? AND event_type = ? LIMIT 1",
      args: [jobId, eventType],
    });
    return res.rows.length > 0;
  }

  async getPartnerJob(id: string): Promise<PartnerJobRecord | null> {
    const res = await this.client.execute({ sql: "SELECT * FROM partner_jobs WHERE id = ?", args: [id] });
    return res.rows[0] ? rowToPartnerJob(res.rows[0]) : null;
  }

  /** Only active records participate in directory locking; never truncate by history recency. */
  async listActivePartnerJobs():Promise<readonly Pick<PartnerJobRecord,"id"|"partnerId"|"cwd">[]> {
    const res=await this.client.execute("SELECT id, partner_id, cwd FROM partner_jobs WHERE status IN ('queued','running')");
    return res.rows.map(row=>({id:String(row.id),partnerId:String(row.partner_id),cwd:String(row.cwd)}));
  }

  /** Lightweight active job states for live workbench panels and sidebar aggregation. */
  async listActivePartnerJobStates(): Promise<readonly Pick<PartnerJobRecord, "id" | "partnerId" | "status">[]> {
    const res = await this.client.execute(
      "SELECT id, partner_id, status FROM partner_jobs WHERE status IN ('queued', 'running')",
    );
    return res.rows.map((row) => ({
      id: String(row.id),
      partnerId: String(row.partner_id),
      status: String(row.status) as PartnerJobStatus,
    }));
  }

  async listPartnerJobsPage(query:HostPartnerJobListQuery={}):Promise<CursorPage<PartnerJobRecord>> {
    const limit=pageLimit(query.limit,50,200);
    const clauses:string[]=[],args:Array<string|number>=[];
    if(query.partnerId){clauses.push("partner_id = ?");args.push(query.partnerId);}
    if(query.parentThreadId){clauses.push("parent_thread_id = ?");args.push(query.parentThreadId);}
    if(query.status){clauses.push("status = ?");args.push(query.status);}
    const where=clauses.length?"WHERE "+clauses.join(" AND "):"";
    const totalResult=await this.client.execute({sql:"SELECT COUNT(*) AS total FROM partner_jobs "+where,args});
    const total=Number(totalResult.rows[0]?.total??0);
    const pageArgs=[...args];
    let cursorWhere="";
    if(query.cursor){
      const cursor=decodeCursor<{createdAt:string;id:string}>(query.cursor);
      if(!cursor||typeof cursor.createdAt!=="string"||typeof cursor.id!=="string"||!cursor.createdAt||!cursor.id)throw new Error("伙伴任务分页游标无效；请重新查询第一页。");
      cursorWhere=(where?" AND ":" WHERE ")+"(created_at < ? OR (created_at = ? AND id > ?))";
      pageArgs.push(cursor.createdAt,cursor.createdAt,cursor.id);
    }
    pageArgs.push(limit+1);
    const res=await this.client.execute({sql:"SELECT * FROM partner_jobs "+where+cursorWhere+" ORDER BY created_at DESC, id ASC LIMIT ?",args:pageArgs});
    const items=res.rows.slice(0,limit).map(rowToPartnerJob);
    const hasMore=res.rows.length>limit,last=items[items.length-1];
    return {items,total,limit,hasMore,nextCursor:hasMore&&last?encodeCursor({createdAt:last.createdAt,id:last.id}):null};
  }

  async listPartnerJobs(parentThreadId?: string): Promise<readonly PartnerJobRecord[]> {
    if (parentThreadId) {
      const res = await this.client.execute({
        sql: "SELECT * FROM partner_jobs WHERE parent_thread_id = ? ORDER BY created_at DESC LIMIT 100",
        args: [parentThreadId],
      });
      return res.rows.map(rowToPartnerJob);
    }
    const res = await this.client.execute("SELECT * FROM partner_jobs ORDER BY created_at DESC LIMIT 100");
    return res.rows.map(rowToPartnerJob);
  }

  private readonly lastFinishTransitions = new WeakMap<PartnerJobRecord, boolean>();

  /** Returns whether the given `PartnerJobRecord` returned by `finishPartnerJob` won the state transition. */
  didTransitionPartnerJob(record: PartnerJobRecord): boolean {
    return this.lastFinishTransitions.get(record) ?? true;
  }

  /**
   * Transitions a queued/running partner job to a terminal state exactly once.
   * Returns `transitioned: true` only for the caller whose conditional UPDATE matched a row,
   * preventing shutdown fallbacks and late-settling workers from racing on receipts or events.
   */
  async finishPartnerJobTransition(
    id: string,
    status: Exclude<PartnerJobStatus, "queued" | "running">,
    resultSummary: string,
    artifacts: readonly string[] = [],
    externalSessionId?: string | null,
    tokenUsage?: { readonly input: number; readonly output: number } | null,
  ): Promise<{ readonly transitioned: boolean; readonly job: PartnerJobRecord }> {
    const now = new Date().toISOString();
    const res = await this.client.execute({
      sql: `UPDATE partner_jobs
            SET status = ?, result_summary = ?, artifacts_json = ?, external_session_id = COALESCE(?, external_session_id),
                token_usage_json = COALESCE(?, token_usage_json), finished_at = ?
            WHERE id = ? AND status IN ('queued', 'running')`,
      args: [
        status,
        resultSummary,
        JSON.stringify(artifacts),
        externalSessionId ?? null,
        tokenUsage ? JSON.stringify(tokenUsage) : null,
        now,
        id,
      ],
    });
    const updated = await this.getPartnerJob(id);
    if (!updated) throw new Error(`Partner job ${id} not found.`);
    const transitioned = (res.rowsAffected ?? 0) === 1;
    this.lastFinishTransitions.set(updated, transitioned);
    return { transitioned, job: updated };
  }

  async finishPartnerJob(
    id: string,
    status: Exclude<PartnerJobStatus, "queued" | "running">,
    resultSummary: string,
    artifacts: readonly string[] = [],
    externalSessionId?: string | null,
    tokenUsage?: { readonly input: number; readonly output: number } | null,
  ): Promise<PartnerJobRecord> {
    const { job } = await this.finishPartnerJobTransition(
      id,
      status,
      resultSummary,
      artifacts,
      externalSessionId,
      tokenUsage,
    );
    return job;
  }

  /** Links the external thread as soon as it exists — before completion — so a crash can still reconcile. */
  async setPartnerJobExternalSession(id: string, externalSessionId: string): Promise<void> {
    await this.client.execute({
      sql: "UPDATE partner_jobs SET external_session_id = ? WHERE id = ? AND status IN ('queued', 'running')",
      args: [externalSessionId, id],
    });
  }

  async appendPartnerJobEvent(
    jobId: string,
    eventType: PartnerJobEventType,
    summary: string,
    metadata?: Readonly<Record<string, unknown>>,
  ): Promise<PartnerJobEventRecord> {
    const record: PartnerJobEventRecord = {
      id: newId("pje"),
      jobId,
      eventType,
      summary: summary.slice(0, 500),
      metadataJson: metadata && Object.keys(metadata).length > 0 ? JSON.stringify(metadata) : null,
      createdAt: new Date().toISOString(),
    };
    await this.client.execute({
      sql: "INSERT INTO partner_job_events (id, job_id, event_type, summary, metadata_json, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      args: [record.id, record.jobId, record.eventType, record.summary, record.metadataJson, record.createdAt],
    });
    return record;
  }

  async listPartnerJobEvents(jobId: string, limit = 100): Promise<readonly PartnerJobEventRecord[]> {
    const res = await this.client.execute({
      sql: "SELECT * FROM partner_job_events WHERE job_id = ? ORDER BY created_at ASC, id ASC LIMIT ?",
      args: [jobId, limit],
    });
    return res.rows.map((row) => ({
      id: String(row.id),
      jobId: String(row.job_id),
      eventType: String(row.event_type) as PartnerJobEventType,
      summary: String(row.summary ?? ""),
      metadataJson: row.metadata_json == null ? null : String(row.metadata_json),
      createdAt: String(row.created_at),
    }));
  }

  // 9. run_telemetry
  async recordRunTelemetry(input: RunTelemetryInput): Promise<RunTelemetryRecord> {
    const now = new Date().toISOString();
    const record: RunTelemetryRecord = {
      id: newId("tel"),
      blockedToolCalls: 0,
      rejectedToolCalls: 0,
      browserJson: "{}",
      rhythmId: null,
      goalId: null,
      turnId: null,
      startedAt: null,
      finishedAt: null,
      lastStepSummary: null,
      costUsd: 0,
      ...input,
      createdAt: now,
    };
    await this.client.execute({
      sql: `INSERT INTO run_telemetry (id, thread_id, partner_id, trigger_source, rhythm_id, goal_id, model_id, start_context_tokens, total_input_tokens, total_output_tokens, tool_calls, tool_errors, blocked_tool_calls, rejected_tool_calls, error_breakdown_json, browser_json, status, duration_ms, created_at, turn_id, task_id, started_at, finished_at, last_step_summary, cost_usd)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        record.id, record.threadId, record.partnerId, record.triggerSource, record.rhythmId ?? null, record.goalId ?? null,
        record.modelId, record.startContextTokens, record.totalInputTokens, record.totalOutputTokens,
        record.toolCalls, record.toolErrors, record.blockedToolCalls, record.rejectedToolCalls,
        record.errorBreakdownJson, record.browserJson, record.status, record.durationMs, record.createdAt,
        record.turnId ?? null, record.taskId ?? null, record.startedAt ?? null, record.finishedAt ?? null, record.lastStepSummary ?? null, record.costUsd ?? 0,
      ],
    });
    return record;
  }

  /**
   * F-03（S3）运行概览的四个计数；只读 COUNT，唯一事实源。
   * S3 复审修正：① threeDaysAgo 必须真的作为参数传入（此前恒 0）；② 对话计数排除 archived
   * 即可（idle/waiting 也是活对话）；③ activeRuns 排除调用方线程自己的 running 行——turnRunner
   * 在 before_agent_start 之前已写入本轮 run 行，不排除则恒 ≥1。
   */
  async runtimeOverviewCounts(excludeThreadId: string): Promise<{
    activeThreads: number;
    unreadInbox: number;
    openTasks: number;
    activeRuns: number;
  }> {
    const threeDaysAgo = new Date(Date.now() - 3 * 86_400_000).toISOString();
    const [threads, inbox, tasks, runs] = await Promise.all([
      this.client.execute({
        sql: "SELECT COUNT(*) AS c FROM threads WHERE state != 'archived' AND updated_at >= ?",
        args: [threeDaysAgo],
      }),
      this.client.execute("SELECT COUNT(*) AS c FROM inbox_items WHERE status = 'unread'"),
      this.client.execute("SELECT COUNT(*) AS c FROM tasks WHERE status NOT IN ('done', 'cancelled')"),
      this.client.execute({
        sql: "SELECT COUNT(*) AS c FROM run_telemetry WHERE status = 'running' AND (thread_id IS NULL OR thread_id <> ?)",
        args: [excludeThreadId],
      }),
    ]);
    const count = (result: { rows: readonly Record<string, unknown>[] }): number =>
      Number(result.rows[0]?.["c"] ?? 0);
    return {
      activeThreads: count(threads),
      unreadInbox: count(inbox),
      openTasks: count(tasks),
      activeRuns: count(runs),
    };
  }

  async getTelemetrySummary(limit = 50): Promise<TelemetrySummary> {
    const recentRes = await this.client.execute({
      sql: "SELECT * FROM run_telemetry ORDER BY created_at DESC LIMIT ?",
      args: [limit],
    });
    const recentRuns = recentRes.rows.map(rowToTelemetry);
    const now = new Date();
    const todayIso = new Date(now.getFullYear(), now.getMonth(), now.getDate()).toISOString();
    const weekOffset = (now.getDay() + 6) % 7;
    const weekIso = new Date(now.getFullYear(), now.getMonth(), now.getDate() - weekOffset).toISOString();
    const aggRes = await this.client.execute({
      sql: `SELECT COUNT(*) AS total_runs, SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed_runs,
        COALESCE(SUM(tool_calls), 0) AS total_tool_calls, COALESCE(SUM(tool_errors), 0) AS total_tool_errors,
        COALESCE(SUM(blocked_tool_calls), 0) AS total_blocked_tool_calls, COALESCE(SUM(rejected_tool_calls), 0) AS total_rejected_tool_calls,
        COALESCE(SUM(cost_usd), 0) AS total_cost_usd,
        COALESCE(SUM(CASE WHEN created_at >= ? THEN cost_usd ELSE 0 END), 0) AS today_cost_usd,
        COALESCE(SUM(CASE WHEN created_at >= ? THEN cost_usd ELSE 0 END), 0) AS week_cost_usd
      FROM run_telemetry WHERE status != 'running'`,
      args: [todayIso, weekIso],
    });
    const row = aggRes.rows[0];
    const totalRuns = asNumber(row?.total_runs);
    const failedRuns = asNumber(row?.failed_runs);
    const totalToolCalls = asNumber(row?.total_tool_calls);
    const totalToolErrors = asNumber(row?.total_tool_errors);
    const totalBlockedToolCalls = asNumber(row?.total_blocked_tool_calls);
    const totalRejectedToolCalls = asNumber(row?.total_rejected_tool_calls);
    const totalCostUsd = asNumber(row?.total_cost_usd);
    const todayCostUsd = asNumber(row?.today_cost_usd);
    const weekCostUsd = asNumber(row?.week_cost_usd);

    const tokenRes = await this.client.execute({
      sql: "SELECT start_context_tokens FROM run_telemetry WHERE status != 'running' AND start_context_tokens > 0 ORDER BY start_context_tokens",
    });
    const startTokens = tokenRes.rows.map((r) => asNumber(r.start_context_tokens));
    const medianStartContextTokens =
      startTokens.length === 0 ? 0 : (startTokens[Math.floor(startTokens.length / 2)] ?? 0);

    const groupSummaries = async (kind: "goal" | "rhythm"): Promise<readonly TelemetryGroupSummary[]> => {
      const idColumn = kind === "goal" ? "goal_id" : "rhythm_id";
      const titleTable = kind === "goal" ? "goals" : "rhythms";
      const res = await this.client.execute({
        sql: `SELECT r.${idColumn} AS group_id, COALESCE(t.title, r.${idColumn}) AS group_label,
          COUNT(*) AS runs, SUM(CASE WHEN r.status = 'failed' THEN 1 ELSE 0 END) AS failed_runs,
          COALESCE(SUM(r.total_input_tokens + r.total_output_tokens), 0) AS total_tokens,
          COALESCE(SUM(r.cost_usd), 0) AS cost_usd
          FROM run_telemetry r LEFT JOIN ${titleTable} t ON t.id = r.${idColumn}
          WHERE r.status != 'running' AND r.${idColumn} IS NOT NULL
          GROUP BY r.${idColumn}, t.title ORDER BY runs DESC, group_id ASC LIMIT 100`,
        args: [],
      });
      return res.rows.map((item): TelemetryGroupSummary => {
        const runs = asNumber(item.runs);
        const failedRuns = asNumber(item.failed_runs);
        return {
          id: String(item.group_id ?? ""),
          label: String(item.group_label ?? item.group_id ?? "未知"),
          runs,
          failedRuns,
          totalTokens: asNumber(item.total_tokens),
          costUsd: asNumber(item.cost_usd),
          successRate: runs > 0 ? (runs - failedRuns) / runs : 0,
        };
      });
    };
    const [goalSummaries, rhythmSummaries] = await Promise.all([groupSummaries("goal"), groupSummaries("rhythm")]);

    return {
      totalRuns,
      failedRuns,
      totalToolCalls,
      totalToolErrors,
      totalBlockedToolCalls,
      totalRejectedToolCalls,
      toolErrorRate: totalToolCalls > 0 ? totalToolErrors / totalToolCalls : 0,
      runFailureRate: totalRuns > 0 ? failedRuns / totalRuns : 0,
      medianStartContextTokens,
      totalCostUsd,
      todayCostUsd,
      weekCostUsd,
      goalSummaries,
      rhythmSummaries,
      recentRuns,
    };
  }

  private telemetryWhere(query: RunTelemetryListQuery): { readonly sql: string; readonly args: Array<string | number> } {
    const clauses: string[] = [];
    const args: Array<string | number> = [];
    const filter: TelemetryRunFilter = query.filter ?? "all";
    if (filter === "failed") clauses.push("status = 'failed'");
    if (filter === "blocked") clauses.push("blocked_tool_calls > 0");
    if (query.triggerSource) { clauses.push("trigger_source = ?"); args.push(query.triggerSource); }
    if (query.threadId) { clauses.push("thread_id = ?"); args.push(query.threadId); }
    if (query.taskId) { clauses.push("task_id = ?"); args.push(query.taskId); }
    if (query.rhythmId) { clauses.push("rhythm_id = ?"); args.push(query.rhythmId); }
    if (query.runId) { clauses.push("id = ?"); args.push(query.runId); }
    return { sql: clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "", args };
  }

  async pageRunTelemetry(query: RunTelemetryListQuery = {}): Promise<CursorPage<RunTelemetryRecord>> {
    const limit = pageLimit(query.limit, 50, 200);
    const where = this.telemetryWhere(query);
    const countRes = await this.client.execute({
      sql: `SELECT COUNT(*) AS total FROM run_telemetry ${where.sql}`,
      args: where.args,
    });
    const total = Number(countRes.rows[0]?.total ?? 0);
    const args = [...where.args];
    let cursorClause = "";
    if (query.cursor) {
      const cursor = decodeCursor<{ createdAt: string; id: string }>(query.cursor);
      if (!cursor) throw new Error("运行记录游标无法识别；请刷新后再试，记录本身未改动。");
      cursorClause = `${where.sql ? "AND" : "WHERE"} (created_at < ? OR (created_at = ? AND id < ?))`;
      args.push(cursor.createdAt, cursor.createdAt, cursor.id);
    }
    args.push(limit + 1);
    const res = await this.client.execute({
      sql: `SELECT * FROM run_telemetry ${where.sql} ${cursorClause} ORDER BY created_at DESC, id DESC LIMIT ?`,
      args,
    });
    const items = res.rows.slice(0, limit).map(rowToTelemetry);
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
}
