import type { Client } from "@libsql/client";
import type { ActionProposalRecord, ProposalStatus } from "@shared/domain";
import { newId } from "@shared/ids";
import { withSqliteWriteRetry } from "./database";
import { asNullableString, asNumber, asString } from "./rowMappers";

type Row = Record<string, unknown>;

/** The statuses in which a proposal still stands for a step that may yet go out. */
const LIVE_STATUSES: ReadonlySet<ProposalStatus> = new Set<ProposalStatus>(["pending", "approved", "executing"]);

export interface ProposalInsert {
  readonly threadId: string;
  readonly partnerId: string;
  readonly goalId: string | null;
  readonly rhythmId: string | null;
  readonly toolName: string;
  readonly actionSummary: string;
  readonly payloadJson: string;
  readonly inputDigest: string;
  readonly rawInputJson: string;
}

/** What a transition may write beside the status. */
export interface ProposalTransitionPatch {
  readonly note?: string | null;
  readonly approvalId?: string | null;
  readonly reviseRequested?: boolean;
  readonly decidedAt?: string | null;
  readonly executedAt?: string | null;
}

function rowToProposal(row: Row): ActionProposalRecord {
  return {
    id: asString(row.id),
    threadId: asString(row.thread_id),
    partnerId: asString(row.partner_id),
    goalId: asNullableString(row.goal_id),
    rhythmId: asNullableString(row.rhythm_id),
    toolName: asString(row.tool_name),
    actionSummary: asString(row.action_summary),
    payloadJson: asString(row.payload_json),
    inputDigest: asString(row.input_digest),
    rawInputJson: asString(row.raw_input_json),
    status: asString(row.status, "pending") as ProposalStatus,
    reviseRequested: asNumber(row.revise_requested) === 1,
    note: asNullableString(row.note),
    approvalId: asNullableString(row.approval_id),
    createdAt: asString(row.created_at),
    decidedAt: asNullableString(row.decided_at),
    executedAt: asNullableString(row.executed_at),
  };
}

/**
 * Outward actions kept for the person's word (`action_proposals`). Every status change is a
 * compare-and-set on the status it was read in: two readers that both think a step is `approved`
 * cannot both take it, and a step already taken is never taken again.
 */
export class ProposalRepository {
  constructor(private readonly client: Client) {}

  async insert(input: ProposalInsert): Promise<ActionProposalRecord> {
    const record: ActionProposalRecord = {
      id: newId("prp"),
      ...input,
      status: "pending",
      reviseRequested: false,
      note: null,
      approvalId: null,
      createdAt: new Date().toISOString(),
      decidedAt: null,
      executedAt: null,
    };
    await withSqliteWriteRetry(() =>
      this.client.execute({
        sql: `INSERT INTO action_proposals (id, thread_id, partner_id, goal_id, rhythm_id, tool_name, action_summary, payload_json, input_digest, raw_input_json, status, revise_requested, note, approval_id, created_at, decided_at, executed_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)`,
        args: [
          record.id,
          record.threadId,
          record.partnerId,
          record.goalId,
          record.rhythmId,
          record.toolName,
          record.actionSummary,
          record.payloadJson,
          record.inputDigest,
          record.rawInputJson,
          record.status,
          0,
          null,
          null,
          record.createdAt,
        ],
      }),
    );
    return record;
  }

  async findById(id: string): Promise<ActionProposalRecord | null> {
    const res = await this.client.execute({ sql: "SELECT * FROM action_proposals WHERE id = ?", args: [id] });
    return res.rows[0] ? rowToProposal(res.rows[0]) : null;
  }

  /** The proposal still standing for exactly this call, if the run offers it again. */
  async findLive(threadId: string, toolName: string, inputDigest: string): Promise<ActionProposalRecord | null> {
    const res = await this.client.execute({
      sql: `SELECT * FROM action_proposals
            WHERE thread_id = ? AND tool_name = ? AND input_digest = ? AND status IN ('pending', 'approved', 'executing')
            ORDER BY created_at DESC LIMIT 1`,
      args: [threadId, toolName, inputDigest],
    });
    return res.rows[0] ? rowToProposal(res.rows[0]) : null;
  }

  /** The newest proposal for exactly this call, whatever became of it: the person's latest word on it. */
  async findLatest(threadId: string, toolName: string, inputDigest: string): Promise<ActionProposalRecord | null> {
    const res = await this.client.execute({
      sql: `SELECT * FROM action_proposals
            WHERE thread_id = ? AND tool_name = ? AND input_digest = ?
            ORDER BY created_at DESC LIMIT 1`,
      args: [threadId, toolName, inputDigest],
    });
    return res.rows[0] ? rowToProposal(res.rows[0]) : null;
  }

  /** The proposal a card or a resume run took, by the approval its audit row is written under. */
  async findByApprovalId(approvalId: string): Promise<ActionProposalRecord | null> {
    const res = await this.client.execute({
      sql: "SELECT * FROM action_proposals WHERE approval_id = ? ORDER BY created_at DESC LIMIT 1",
      args: [approvalId],
    });
    return res.rows[0] ? rowToProposal(res.rows[0]) : null;
  }

  /** How many proposals are in one status — in one conversation, or everywhere. */
  async countByStatus(status: ProposalStatus, threadId?: string): Promise<number> {
    const res = await this.client.execute({
      sql: `SELECT COUNT(*) AS n FROM action_proposals WHERE status = ?${threadId ? " AND thread_id = ?" : ""}`,
      args: threadId ? [status, threadId] : [status],
    });
    return Number(res.rows[0]?.n ?? 0);
  }

  /** The same call, already taken on the person's word at or after `since`. */
  async findExecutedSince(threadId: string, toolName: string, inputDigest: string, since: string): Promise<ActionProposalRecord | null> {
    const res = await this.client.execute({
      sql: `SELECT * FROM action_proposals
            WHERE thread_id = ? AND tool_name = ? AND input_digest = ? AND status = 'executed' AND executed_at >= ?
            ORDER BY executed_at DESC LIMIT 1`,
      args: [threadId, toolName, inputDigest, since],
    });
    return res.rows[0] ? rowToProposal(res.rows[0]) : null;
  }

  async listByThread(threadId: string, limit = 50): Promise<readonly ActionProposalRecord[]> {
    const res = await this.client.execute({
      sql: "SELECT * FROM action_proposals WHERE thread_id = ? ORDER BY created_at DESC LIMIT ?",
      args: [threadId, limit],
    });
    return res.rows.map(rowToProposal);
  }

  /** The proposals not yet settled, oldest first: what a restart has to account for and what the person is still owed. */
  async listOpen(): Promise<readonly ActionProposalRecord[]> {
    const res = await this.client.execute(
      "SELECT * FROM action_proposals WHERE status IN ('pending', 'approved', 'executing', 'stale', 'failed') ORDER BY created_at ASC",
    );
    return res.rows.map(rowToProposal);
  }

  /** Proposals decided or offered since a time, for the conversation of one goal. */
  async listByGoalSince(goalId: string, since: string): Promise<readonly ActionProposalRecord[]> {
    const res = await this.client.execute({
      sql: "SELECT * FROM action_proposals WHERE goal_id = ? AND created_at >= ? ORDER BY created_at ASC",
      args: [goalId, since],
    });
    return res.rows.map(rowToProposal);
  }

  /**
   * Moves a proposal out of one of `from` into `to`. Returns the row as written, or null when the
   * proposal was no longer in `from`: whoever moved it first owns it.
   */
  async transition(
    id: string,
    from: readonly ProposalStatus[],
    to: ProposalStatus,
    patch: ProposalTransitionPatch = {},
  ): Promise<ActionProposalRecord | null> {
    const sets: string[] = ["status = ?"];
    const args: Array<string | number | null> = [to];
    if (patch.note !== undefined) {
      sets.push("note = ?");
      args.push(patch.note);
    }
    if (patch.approvalId !== undefined) {
      sets.push("approval_id = ?");
      args.push(patch.approvalId);
    }
    if (patch.reviseRequested !== undefined) {
      sets.push("revise_requested = ?");
      args.push(patch.reviseRequested ? 1 : 0);
    }
    if (patch.decidedAt !== undefined) {
      sets.push("decided_at = ?");
      args.push(patch.decidedAt);
    }
    if (patch.executedAt !== undefined) {
      sets.push("executed_at = ?");
      args.push(patch.executedAt);
    }
    const placeholders = from.map(() => "?").join(", ");
    args.push(id, ...from);
    const changed = await withSqliteWriteRetry(async () => {
      const res = await this.client.execute({
        sql: `UPDATE action_proposals SET ${sets.join(", ")} WHERE id = ? AND status IN (${placeholders})`,
        args,
      });
      return (res.rowsAffected ?? 0) > 0;
    });
    if (!changed) return null;
    return this.findById(id);
  }

  isLive(status: ProposalStatus): boolean {
    return LIVE_STATUSES.has(status);
  }
}
