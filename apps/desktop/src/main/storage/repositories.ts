import { charter } from "../room/charter";
import type { Client } from "@libsql/client";
import type { CursorPage } from "@shared/pagination";
import type {
  ActionAuditListQuery,
  RunTelemetryListQuery,
  ActionAuditRecord,
  ActionAuditStatus,
  ApprovalRecord,
  ApprovalStatus,
  ExtensionCursorRecord,
  GoalRecord,
  InboxItemRecord,
  InboxItemStatus,
  InboxListQuery,
  InboxStatusCounts,
  PartnerJobEventRecord,
  PartnerJobEventType,
  PartnerJobRecord,
  PartnerJobStatus,
  RhythmLastStatus,
  RhythmRecord,
  RunTelemetryRecord,
  TaskRecord,
  ThreadGravityState,
  ThreadRecord,
} from "@shared/domain";
import type { InboxIngestInput, InboxSourceSyncStatus, HostPartnerJobListQuery } from "@shared/hostBridge";
import type { TelemetrySummary } from "@shared/ipc";
import { JinnOpsRepositories } from "./opsRepositories";
import { withSqliteWriteRetry } from "./database";
import type { RuntimeOverviewCounts } from "../pi/runtimeOverview";
import { writeInboxSyncStatusRow } from "./inboxSyncStatusStore";
import { rowToGoal, rowToRhythm, rowToThread } from "./rowMappers";
import { TaskRepository } from "./taskRepository";
import { ProposalRepository } from "./proposalRepository";
import type { RunTelemetryInput } from "./telemetryInput";

/** What both the client and a write transaction can do; the rhythm row is written the same way in both. */
type RhythmWriteExecutor = {
  execute(statement: { sql: string; args: Array<string | number | null> }): Promise<unknown>;
};

function normalizeRhythm(rhythm: RhythmRecord): RhythmRecord {
  const sessionMode =
    rhythm.sessionMode === "dedicated" || rhythm.sessionMode === "fresh" || rhythm.sessionMode === "goal"
      ? rhythm.sessionMode
      : null;
  return {
    ...rhythm,
    timezone: rhythm.timezone ?? null,
    timeoutMinutes: rhythm.timeoutMinutes ?? null,
    model: rhythm.model ?? null,
    runningSince: rhythm.runningSince ?? null,
    lastStatus: rhythm.lastStatus ?? null,
    lastThreadId: rhythm.lastThreadId ?? null,
    sessionMode,
    action: rhythm.action ?? null,
    targetRef: rhythm.targetRef ?? null,
    runOnce: rhythm.runOnce === true,
    runAt: rhythm.runAt ?? null,
    lastCompletedAt: rhythm.lastCompletedAt ?? null,
  };
}

async function writeRhythmRow(exec: RhythmWriteExecutor, rhythm: RhythmRecord): Promise<void> {
  await exec.execute({
    sql: `INSERT INTO rhythms (id, goal_id, partner_id, title, cron_expr, prompt, enabled, last_run_at, next_run_at, consecutive_failures, last_error, dedupe_key, timezone, timeout_minutes, model_json, running_since, last_status, last_thread_id, action_json, session_mode, target_ref, run_once, run_at, last_completed_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            goal_id = excluded.goal_id,
            partner_id = excluded.partner_id,
            title = excluded.title,
            cron_expr = excluded.cron_expr,
            prompt = excluded.prompt,
            enabled = excluded.enabled,
            last_run_at = excluded.last_run_at,
            next_run_at = excluded.next_run_at,
            consecutive_failures = excluded.consecutive_failures,
            last_error = excluded.last_error,
            dedupe_key = excluded.dedupe_key,
            timezone = excluded.timezone,
            timeout_minutes = excluded.timeout_minutes,
            model_json = excluded.model_json,
            running_since = excluded.running_since,
            last_status = excluded.last_status,
            last_thread_id = excluded.last_thread_id,
            action_json = excluded.action_json,
            session_mode = excluded.session_mode,
            target_ref = excluded.target_ref,
            run_once = excluded.run_once,
            run_at = excluded.run_at,
            last_completed_at = excluded.last_completed_at`,
    args: [
      rhythm.id,
      rhythm.goalId,
      rhythm.partnerId,
      rhythm.title,
      rhythm.cronExpr,
      rhythm.prompt,
      rhythm.enabled ? 1 : 0,
      rhythm.lastRunAt,
      rhythm.nextRunAt,
      rhythm.consecutiveFailures,
      rhythm.lastError,
      rhythm.dedupeKey,
      rhythm.timezone ?? null,
      rhythm.timeoutMinutes ?? null,
      rhythm.model ? JSON.stringify(rhythm.model) : null,
      rhythm.runningSince ?? null,
      rhythm.lastStatus ?? null,
      rhythm.lastThreadId ?? null,
      rhythm.action ? JSON.stringify(rhythm.action) : null,
      rhythm.sessionMode ?? null,
      rhythm.targetRef ?? null,
      rhythm.runOnce ? 1 : 0,
      rhythm.runAt ?? null,
      rhythm.lastCompletedAt ?? null,
    ],
  });
}

export class JinnRepositories {
  private readonly ops: JinnOpsRepositories;
  private readonly taskReader: TaskRepository;
  /** Outward actions kept for the person's word; their status changes are compare-and-set. */
  readonly proposals: ProposalRepository;

  constructor(private readonly client: Client) {
    this.ops = new JinnOpsRepositories(client);
    this.taskReader = new TaskRepository(client);
    this.proposals = new ProposalRepository(client);
  }

  async hasCommittedActionSince(threadId: string, since: string): Promise<boolean> {
    const result = await this.client.execute({ sql: "SELECT 1 FROM action_audit WHERE thread_id = ? AND status = 'committed' AND created_at >= ? LIMIT 1", args: [threadId, since] });
    return result.rows.length > 0;
  }

  async hasOpenProposalSince(goalId: string, threadId: string, since: string): Promise<boolean> {
    const result = await this.client.execute({ sql: "SELECT 1 FROM action_proposals WHERE goal_id = ? AND thread_id = ? AND created_at >= ? AND status IN ('pending', 'approved', 'executing') LIMIT 1", args: [goalId, threadId, since] });
    return result.rows.length > 0;
  }

  async hasArtifactSince(goalId: string, threadId: string, since: string): Promise<boolean> {
    const result = await this.client.execute({ sql: "SELECT 1 FROM artifacts WHERE created_at >= ? AND (goal_id = ? OR thread_id = ?) LIMIT 1", args: [since, goalId, threadId] });
    return result.rows.length > 0;
  }

  /** Bounded read-only task lookup for per-turn context assembly (current thread or bound goal). */
  listContextTasks(filter: {
    readonly threadId?: string;
    readonly goalId?: string;
    readonly openOnly?: boolean;
    readonly limit?: number;
  }): Promise<readonly TaskRecord[]> {
    return this.taskReader.list(filter);
  }

  /** Recent tasks whose thread or goal the caller already resolved to the same canonical project root. */
  listRecentContextTasks(query: {
    readonly threadIds: readonly string[];
    readonly goalIds: readonly string[];
    readonly limit?: number;
  }): Promise<readonly TaskRecord[]> {
    return this.taskReader.listForContext(query);
  }

  // 1. threads
  async listThreads(options?: { readonly includeSystem?: boolean }): Promise<readonly ThreadRecord[]> {
    const res = await this.client.execute(`
      SELECT * FROM threads
      ${options?.includeSystem ? "" : "WHERE system_kind IS NULL"}
      ORDER BY
        CASE state WHEN 'waiting' THEN 0 WHEN 'active' THEN 1 WHEN 'idle' THEN 2 ELSE 3 END ASC,
        pinned DESC,
        updated_at DESC
    `);
    return res.rows.map(rowToThread);
  }

  async getThread(id: string): Promise<ThreadRecord | null> {
    const res = await this.client.execute({ sql: "SELECT * FROM threads WHERE id = ?", args: [id] });
    return res.rows[0] ? rowToThread(res.rows[0]) : null;
  }

  /** The dedicated conversation a rhythm runs in, by the foreign key — never by deriving id text. */
  async getThreadByRhythmId(rhythmId: string): Promise<ThreadRecord | null> {
    const res = await this.client.execute({
      sql: "SELECT * FROM threads WHERE rhythm_id = ? ORDER BY updated_at DESC LIMIT 1",
      args: [rhythmId],
    });
    return res.rows[0] ? rowToThread(res.rows[0]) : null;
  }

  async upsertThread(thread: ThreadRecord): Promise<ThreadRecord> {
    // The first directory is the working directory; the list is what the session may write to. A
    // caller that still names only one is read as a list of one.
    const workspacePaths =
      thread.workspacePaths.length > 0
        ? thread.workspacePaths
        : thread.workspacePath
          ? [thread.workspacePath]
          : [];
    const workspacePath = workspacePaths[0] ?? null;
    await this.client.execute({
      sql: `INSERT INTO threads (id, title, partner_id, goal_id, rhythm_id, workspace_path, workspace_paths_json, pi_session_path, state, pinned, updated_at, session_status, session_generation, system_kind)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
              title = excluded.title,
              partner_id = excluded.partner_id,
              goal_id = excluded.goal_id,
              rhythm_id = excluded.rhythm_id,
              workspace_path = excluded.workspace_path,
              workspace_paths_json = excluded.workspace_paths_json,
              pi_session_path = excluded.pi_session_path,
              state = excluded.state,
              pinned = excluded.pinned,
              updated_at = excluded.updated_at,
              system_kind = excluded.system_kind`,
      args: [
        thread.id,
        thread.title,
        thread.partnerId,
        thread.goalId,
        thread.rhythmId ?? null,
        workspacePath,
        JSON.stringify(workspacePaths),
        thread.piSessionPath,
        thread.state,
        thread.pinned ? 1 : 0,
        thread.updatedAt,
        thread.sessionStatus ?? "ready",
        thread.sessionGeneration ?? 0,
        thread.systemKind ?? null,
      ],
    });
    return { ...thread, workspacePath, workspacePaths };
  }

  async recoverThreadSessionRotation(threadId: string, sessionPath: string, generation: number): Promise<boolean> {
    const result = await this.client.execute({
      sql: "UPDATE threads SET session_status = 'ready' WHERE id = ? AND pi_session_path = ? AND session_generation = ? AND session_status = 'rotating'",
      args: [threadId, sessionPath, generation],
    });
    return (result.rowsAffected ?? 0) === 1;
  }

  async beginThreadSessionRotation(threadId: string, sessionPath: string, generation: number): Promise<boolean> {
    const result = await this.client.execute({
      sql: "UPDATE threads SET session_status = 'rotating' WHERE id = ? AND pi_session_path = ? AND session_generation = ? AND session_status = 'ready'",
      args: [threadId, sessionPath, generation],
    });
    return (result.rowsAffected ?? 0) === 1;
  }

  async commitThreadSessionRotation(input: {
    readonly threadId: string;
    readonly oldPath: string;
    readonly newPath: string;
    readonly oldGeneration: number;
    readonly newGeneration: number;
    readonly archivedAt: string;
  }): Promise<boolean> {
    const tx = await this.client.transaction("write");
    try {
      const update = await tx.execute({
        sql: "UPDATE threads SET pi_session_path = ?, session_generation = ?, session_status = 'ready', updated_at = ? WHERE id = ? AND pi_session_path = ? AND session_generation = ? AND session_status = 'rotating'",
        args: [input.newPath, input.newGeneration, input.archivedAt, input.threadId, input.oldPath, input.oldGeneration],
      });
      if ((update.rowsAffected ?? 0) !== 1) {
        await tx.rollback();
        return false;
      }
      await tx.execute({
        sql: "INSERT INTO thread_session_segments (id, thread_id, session_path, generation, archived_at) VALUES (?, ?, ?, ?, ?)",
        args: [`${input.threadId}:${input.oldGeneration}`, input.threadId, input.oldPath, input.oldGeneration, input.archivedAt],
      });
      await tx.commit();
      return true;
    } catch (error) {
      await tx.rollback().catch(() => undefined);
      throw error;
    }
  }

  async abortThreadSessionRotation(threadId: string, sessionPath: string, generation: number): Promise<void> {
    await this.client.execute({
      sql: "UPDATE threads SET session_status = 'ready' WHERE id = ? AND pi_session_path = ? AND session_generation = ? AND session_status = 'rotating'",
      args: [threadId, sessionPath, generation],
    });
  }

  /**
   * Records a rotated-away Pi session file so its transcript stays reachable from the thread's
   * history (and local memory search) after `threads.pi_session_path` moves on. Idempotent per
   * (thread, path); the generation is the next free slot for that thread.
   */
  async archiveThreadSessionSegment(
    threadId: string,
    sessionPath: string,
    archivedAt: string = new Date().toISOString(),
  ): Promise<boolean> {
    const trimmedPath = sessionPath.trim();
    if (!trimmedPath) return false;
    const existing = await this.client.execute({
      sql: "SELECT 1 FROM thread_session_segments WHERE thread_id = ? AND session_path = ? LIMIT 1",
      args: [threadId, trimmedPath],
    });
    if (existing.rows.length > 0) return false;
    const maxGen = await this.client.execute({
      sql: "SELECT COALESCE(MAX(generation), 0) AS max_gen FROM thread_session_segments WHERE thread_id = ?",
      args: [threadId],
    });
    const nextGeneration = Number(maxGen.rows[0]?.max_gen ?? 0) + 1;
    const result = await this.client.execute({
      sql: "INSERT OR IGNORE INTO thread_session_segments (id, thread_id, session_path, generation, archived_at) VALUES (?, ?, ?, ?, ?)",
      args: [`${threadId}:${nextGeneration}`, threadId, trimmedPath, nextGeneration, archivedAt],
    });
    return (result.rowsAffected ?? 0) === 1;
  }

  listThreadSessionSegments(threadId: string): Promise<readonly { readonly sessionPath: string; readonly generation: number }[]> {
    return this.client.execute({
      sql: "SELECT session_path, generation FROM thread_session_segments WHERE thread_id = ? ORDER BY generation ASC",
      args: [threadId],
    }).then((result) => result.rows.map((row) => ({ sessionPath: String(row.session_path), generation: Number(row.generation) })));
  }

  async updateThread(
    id: string,
    patch: {
      readonly title?: string;
      readonly partnerId?: string;
      readonly pinned?: boolean;
      readonly state?: ThreadGravityState;
      readonly workspacePath?: string | null;
      readonly workspacePaths?: readonly string[];
    },
  ): Promise<ThreadRecord> {
    const existing = await this.getThread(id);
    if (!existing) throw new Error(`未找到对话 ${id}`);
    // A caller naming the whole list wins; one naming a single directory replaces the list with it
    // (the old "pick a directory" gesture); one naming neither leaves it as it was.
    const workspacePaths =
      patch.workspacePaths !== undefined
        ? patch.workspacePaths
        : patch.workspacePath !== undefined
          ? patch.workspacePath
            ? [patch.workspacePath]
            : []
          : existing.workspacePaths;
    const updated: ThreadRecord = {
      ...existing,
      title: patch.title !== undefined ? patch.title.trim() || existing.title : existing.title,
      partnerId: patch.partnerId !== undefined ? patch.partnerId.trim() || existing.partnerId : existing.partnerId,
      pinned: patch.pinned !== undefined ? patch.pinned : existing.pinned,
      state: patch.state !== undefined ? patch.state : existing.state,
      workspacePath: workspacePaths[0] ?? null,
      workspacePaths,
      updatedAt: new Date().toISOString(),
    };
    return this.upsertThread(updated);
  }

  async deleteThread(id: string): Promise<boolean> {
    return withSqliteWriteRetry(async () => {
      const now = new Date().toISOString();
      const txn = await this.client.transaction("write");
      try {
        await txn.execute({
          sql: "UPDATE goals SET thread_id = '', updated_at = ? WHERE thread_id = ?",
          args: [now, id],
        });
        await txn.execute({
          sql: `UPDATE tasks
                SET thread_id = NULL,
                    updated_at = ?
                WHERE thread_id = ?`,
          args: [now, id],
        });
        await txn.execute({
          sql: "UPDATE inbox_items SET thread_id = NULL, updated_at = ? WHERE thread_id = ?",
          args: [now, id],
        });
        await txn.execute({
          sql: "UPDATE rhythms SET last_thread_id = NULL WHERE last_thread_id = ?",
          args: [id],
        });
        await txn.execute({
          sql: "UPDATE approvals SET status = 'expired', resolved_at = ? WHERE thread_id = ? AND status = 'pending'",
          args: [now, id],
        });
        const res = await txn.execute({ sql: "DELETE FROM threads WHERE id = ?", args: [id] });
        await txn.commit();
        return (res.rowsAffected ?? 0) > 0;
      } catch (err) {
        await txn.rollback().catch(() => undefined);
        throw err;
      } finally {
        txn.close();
      }
    });
  }

  async updateThreadState(id: string, state: ThreadGravityState, title?: string): Promise<void> {
    const now = new Date().toISOString();
    if (title !== undefined) {
      await this.client.execute({
        sql: "UPDATE threads SET state = ?, title = ?, updated_at = ? WHERE id = ?",
        args: [state, title, now, id],
      });
    } else {
      await this.client.execute({
        sql: "UPDATE threads SET state = ?, updated_at = ? WHERE id = ?",
        args: [state, now, id],
      });
    }
  }

  // 2. goals
  async listGoals(): Promise<readonly GoalRecord[]> {
    const res = await this.client.execute("SELECT * FROM goals ORDER BY updated_at DESC");
    return res.rows.map(rowToGoal);
  }

  async getGoal(id: string): Promise<GoalRecord | null> {
    const res = await this.client.execute({ sql: "SELECT * FROM goals WHERE id = ?", args: [id] });
    return res.rows[0] ? rowToGoal(res.rows[0]) : null;
  }

  async mergeCharter(id:string, expectedDigest:string, field:"objective"|"successCriteria"|"boundaries", text:string, append:boolean):Promise<void>{
    const tx=await this.client.transaction("write");
    try {
      const row=(await tx.execute({sql:"SELECT * FROM goals WHERE id=?",args:[id]})).rows[0];
      const goal=row?rowToGoal(row):null;
      if(!goal || goal.status==="archived" || charter(goal).digest!==expectedDigest)
        throw Error("目标章程已变化，请核对新内容再确认。编辑草稿仍保留。");
      const column={objective:"objective",successCriteria:"success_criteria",boundaries:"boundaries"}[field];
      const value=append && goal[field] ? goal[field]+"\n"+text : text;
      await tx.execute({sql:`UPDATE goals SET ${column}=?,definition_sources_json=?,updated_at=? WHERE id=?`,
        args:[value,JSON.stringify({...goal.definitionSources,[field]:"owner"}),new Date(Math.max(Date.now(),Date.parse(goal.updatedAt)+1)).toISOString(),id]});
      await tx.commit();
    } finally {tx.close()}
  }

  async upsertGoal(input: Omit<GoalRecord, "updatedAt">, expected?: GoalRecord|null): Promise<GoalRecord> {
    const now = new Date(Math.max(Date.now(), expected ? Date.parse(expected.updatedAt)+1 : 0)).toISOString();
    const record: GoalRecord = {
      ...input,
      definitionSources: input.definitionSources ?? {},
      progress: input.progress ?? null,
      workingState: input.workingState ?? null,
      updatedAt: now,
    };
    if(expected){
      const result=await this.client.execute({
        sql:`UPDATE goals SET title=?,objective=?,success_criteria=?,boundaries=?,stage=?,status=?,workspace_path=?,thread_id=?,assets_json=?,definition_sources_json=?,progress_json=?,working_state_json=?,updated_at=?
          WHERE id=? AND updated_at=? AND thread_id=?`,
        args:[record.title,record.objective,record.successCriteria,record.boundaries,record.stage,record.status,record.workspacePath,
          record.threadId,JSON.stringify(record.assets),JSON.stringify(record.definitionSources),record.progress?JSON.stringify(record.progress):null,record.workingState?JSON.stringify(record.workingState):null,now,record.id,expected.updatedAt,expected.threadId],
      });
      if(result.rowsAffected!==1)throw Error("目标有新变化，请刷新后重新确认。已有内容仍保留。");
      return record;
    }
    const inserted=await this.client.execute({
      sql: `INSERT INTO goals (id, title, objective, success_criteria, boundaries, stage, status, workspace_path, thread_id, assets_json, definition_sources_json, progress_json, working_state_json, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
              title = excluded.title,
              objective = excluded.objective,
              success_criteria = excluded.success_criteria,
              boundaries = excluded.boundaries,
              stage = excluded.stage,
              status = excluded.status,
              workspace_path = excluded.workspace_path,
              thread_id = excluded.thread_id,
              assets_json = excluded.assets_json,
              definition_sources_json = excluded.definition_sources_json,
              progress_json = excluded.progress_json,
              working_state_json = excluded.working_state_json,
              updated_at = excluded.updated_at ${expected === null ? "WHERE 0" : ""}`,
      args: [
        record.id,
        record.title,
        record.objective,
        record.successCriteria,
        record.boundaries,
        record.stage,
        record.status,
        record.workspacePath,
        record.threadId,
        JSON.stringify(record.assets),
        JSON.stringify(record.definitionSources),
        record.progress ? JSON.stringify(record.progress) : null,
        record.workingState ? JSON.stringify(record.workingState) : null,
        record.updatedAt,
      ],
    });
    if(inserted.rowsAffected!==1)throw Error("目标已存在，请刷新后重新确认。已有内容仍保留。");
    return record;
  }

  async deleteGoal(id: string): Promise<boolean> {
    // libsql pools connections per-execute: atomic multi-statement work must pin one via transaction().
    // Contention (another pool connection mid-write) retries the whole transaction instead of failing
    // a goal deletion outright (S1 review R-2).
    return withSqliteWriteRetry(async () => {
      const now = new Date().toISOString();
      const txn = await this.client.transaction("write");
      try {
        await txn.execute({ sql: "UPDATE rhythms SET goal_id = NULL WHERE goal_id = ?", args: [id] });
        await txn.execute({ sql: "UPDATE threads SET goal_id = NULL WHERE goal_id = ?", args: [id] });
        await txn.execute({ sql: "UPDATE tasks SET goal_id = NULL, updated_at = ? WHERE goal_id = ?", args: [now, id] });
        await txn.execute({ sql: "UPDATE artifacts SET goal_id = NULL WHERE goal_id = ?", args: [id] });
        const res = await txn.execute({ sql: "DELETE FROM goals WHERE id = ?", args: [id] });
        await txn.commit();
        return (res.rowsAffected ?? 0) > 0;
      } catch (err) {
        await txn.rollback().catch(() => undefined);
        throw err;
      } finally {
        txn.close();
      }
    });
  }

  // 3. rhythms
  async listRhythms(): Promise<readonly RhythmRecord[]> {
    const res = await this.client.execute("SELECT * FROM rhythms ORDER BY enabled DESC, next_run_at ASC");
    return res.rows.map(rowToRhythm);
  }

  async getRhythm(id: string): Promise<RhythmRecord | null> {
    const res = await this.client.execute({ sql: "SELECT * FROM rhythms WHERE id = ?", args: [id] });
    return res.rows[0] ? rowToRhythm(res.rows[0]) : null;
  }

  async upsertRhythm(rhythm: RhythmRecord): Promise<RhythmRecord> {
    const normalized = normalizeRhythm(rhythm);
    await withSqliteWriteRetry(() => writeRhythmRow(this.client, normalized));
    return normalized;
  }

  /** Configuration edits merge with the latest scheduler state inside the same transaction. */
  async editRhythm(id: string, dedupeKey: string | undefined, build: (existing: RhythmRecord | null) => RhythmRecord): Promise<RhythmRecord> {
    return withSqliteWriteRetry(async () => {
      const txn = await this.client.transaction("write");
      try {
        const res = await txn.execute({sql:"SELECT * FROM rhythms WHERE id = ?",args:[id]});
        const existing = res.rows[0] ? rowToRhythm(res.rows[0]) : null;
        if (!existing && dedupeKey?.trim()) {
          const duplicate = await txn.execute({sql:"SELECT * FROM rhythms WHERE dedupe_key = ? AND id <> ? ORDER BY rowid LIMIT 1",args:[dedupeKey.trim(),id]});
          if (duplicate.rows[0]) {
            const record = rowToRhythm(duplicate.rows[0]);
            await txn.commit();
            return record;
          }
        }
        const record = normalizeRhythm(build(existing));
        await writeRhythmRow(txn, record);
        await txn.commit();
        return record;
      } catch (error) {
        await txn.rollback().catch(() => undefined);
        throw error;
      }
    });
  }

  /**
   * The one atomic writer of an action rhythm. Reads and writes inside one write transaction, so a
   * concurrent call cannot pass the same check and insert a second plan; duplicate action rows left
   * by an older race collapse onto the first one here. `build` derives the row from the existing one.
   */
  async upsertActionRhythmRow(
    dedupeKey: string,
    build: (existing: RhythmRecord | null) => RhythmRecord,
  ): Promise<RhythmRecord> {
    return withSqliteWriteRetry(async () => {
      const txn = await this.client.transaction("write");
      try {
        const res = await txn.execute({
          sql: "SELECT * FROM rhythms WHERE dedupe_key = ? ORDER BY rowid ASC",
          args: [dedupeKey],
        });
        const rows = res.rows.map(rowToRhythm);
        if (rows.some((row) => !row.action && !row.actionInvalid)) {
          throw new Error("这个来源的定时键已被另一条定时任务占用；请先删除那条任务。");
        }
        const [existing, ...duplicates] = rows;
        const record = normalizeRhythm(build(existing ?? null));
        for (const duplicate of duplicates) {
          await txn.execute({ sql: "DELETE FROM rhythms WHERE id = ?", args: [duplicate.id] });
        }
        await writeRhythmRow(txn, record);
        await txn.commit();
        return record;
      } catch (error) {
        await txn.rollback().catch(() => undefined);
        throw error;
      }
    });
  }

  async deleteRhythm(id: string): Promise<boolean> {
    const res = await withSqliteWriteRetry(() =>
      this.client.execute({ sql: "DELETE FROM rhythms WHERE id = ?", args: [id] }),
    );
    return (res.rowsAffected ?? 0) > 0;
  }

  /** Finds a rhythm bound to a specific resource target (`task:<id>`, `goal:<id>`, `inbox_source:<id>`). */
  async findRhythmByTargetRef(targetRef: string): Promise<RhythmRecord | null> {
    const res = await this.client.execute({
      sql: "SELECT * FROM rhythms WHERE target_ref = ? ORDER BY enabled DESC, rowid ASC LIMIT 1",
      args: [targetRef],
    });
    return res.rows[0] ? rowToRhythm(res.rows[0]) : null;
  }

  /** Batched lookup of bound rhythms by target_ref (zero N+1 for list views). */
  async listRhythmsByTargetRefs(targetRefs: readonly string[]): Promise<readonly RhythmRecord[]> {
    const unique = [...new Set(targetRefs.filter(Boolean))];
    if (unique.length === 0) return [];
    const placeholders = unique.map(() => "?").join(", ");
    const res = await this.client.execute({
      sql: `SELECT * FROM rhythms WHERE target_ref IN (${placeholders}) ORDER BY enabled DESC, rowid ASC`,
      args: unique,
    });
    return res.rows.map(rowToRhythm);
  }

  /** Deletes any rhythm bound to the given target_ref (called when target resource is deleted). */
  async deleteRhythmsByTargetRef(targetRef: string): Promise<number> {
    const res = await withSqliteWriteRetry(() =>
      this.client.execute({ sql: "DELETE FROM rhythms WHERE target_ref = ?", args: [targetRef] }),
    );
    return res.rowsAffected ?? 0;
  }

  /**
   * Targeted scheduler run-state update that NEVER overwrites user edits (title, prompt, cronExpr, enabled)
   * unless circuit-breaker explicitly disables the rhythm.
   */
  async updateRhythmRunState(
    id: string,
    patch: {
      readonly lastRunAt?: string | null;
      readonly nextRunAt?: string | null;
      readonly consecutiveFailures?: number;
      readonly enabled?: boolean;
      readonly lastError?: string | null;
      readonly runningSince?: string | null;
      readonly lastStatus?: RhythmLastStatus | null;
      readonly lastThreadId?: string | null;
      readonly lastCompletedAt?: string | null;
    },
  ): Promise<void> {
    const sets: string[] = [];
    const args: Array<string | number | null> = [];
    if (patch.lastRunAt !== undefined) {
      sets.push("last_run_at = ?");
      args.push(patch.lastRunAt);
    }
    if (patch.nextRunAt !== undefined) {
      sets.push("next_run_at = ?");
      args.push(patch.nextRunAt);
    }
    if (patch.consecutiveFailures !== undefined) {
      sets.push("consecutive_failures = ?");
      args.push(patch.consecutiveFailures);
    }
    if (patch.enabled !== undefined) {
      sets.push("enabled = ?");
      args.push(patch.enabled ? 1 : 0);
    }
    if (patch.lastError !== undefined) {
      sets.push("last_error = ?");
      args.push(patch.lastError);
    }
    if (patch.runningSince !== undefined) {
      sets.push("running_since = ?");
      args.push(patch.runningSince);
    }
    if (patch.lastStatus !== undefined) {
      sets.push("last_status = ?");
      args.push(patch.lastStatus);
    }
    if (patch.lastThreadId !== undefined) {
      sets.push("last_thread_id = ?");
      args.push(patch.lastThreadId);
    }
    if (patch.lastCompletedAt !== undefined) {
      sets.push("last_completed_at = ?");
      args.push(patch.lastCompletedAt);
    }
    if (sets.length === 0) return;
    args.push(id);
    await withSqliteWriteRetry(() =>
      this.client.execute({
        sql: `UPDATE rhythms SET ${sets.join(", ")} WHERE id = ?`,
        args,
      }),
    );
  }

  /**
   * Reconciles rhythms left with `running_since IS NOT NULL` after an abrupt quit or crash:
   * conversational ones become `needs_verification`; action rhythms are idempotent, so they are
   * marked `skipped` with a note and simply run again at their next slot.
   */
  async reconcileInterruptedRhythms(
    reason: string,
    actionReason: string = reason,
  ): Promise<readonly RhythmRecord[]> {
    const stale = await this.client.execute("SELECT * FROM rhythms WHERE running_since IS NOT NULL");
    if (stale.rows.length === 0) return [];
    const ids = stale.rows.map((row) => String(row.id));
    await this.client.execute({
      sql: `UPDATE rhythms SET
              running_since = NULL,
              last_status = CASE WHEN action_json IS NOT NULL THEN 'skipped' ELSE 'needs_verification' END,
              last_error = CASE WHEN action_json IS NOT NULL THEN ? ELSE ? END
            WHERE running_since IS NOT NULL`,
      args: [actionReason, reason],
    });
    const updated: RhythmRecord[] = [];
    for (const id of ids) {
      const row = await this.getRhythm(id);
      if (row) updated.push(row);
    }
    return updated;
  }

  // 4-9 delegated to JinnOpsRepositories
  listInbox = (status?: InboxItemStatus, limit = 100): Promise<readonly InboxItemRecord[]> =>
    this.ops.listInbox(status, limit);
  listInboxPage = (query: InboxListQuery): Promise<CursorPage<InboxItemRecord>> =>
    this.ops.listInboxPage(query);
  countInbox = (query: Omit<InboxListQuery, "status" | "cursor" | "limit"> = {}): Promise<InboxStatusCounts> =>
    this.ops.countInbox(query);
  listInboxByThread = (threadId: string): Promise<readonly InboxItemRecord[]> => this.ops.listInboxByThread(threadId);
  getInboxItem = (id: string): Promise<InboxItemRecord | null> => this.ops.getInboxItem(id);
  ingestInboxItem = (
    input: InboxIngestInput,
  ): Promise<{ readonly item: InboxItemRecord; readonly deduplicated: boolean }> =>
    this.ops.ingestInboxItem(input);
  updateInboxStatus = (id: string, status: InboxItemStatus, threadId?: string, preserveLinkedThread?:boolean): Promise<InboxItemRecord> =>
    this.ops.updateInboxStatus(id, status, threadId,preserveLinkedThread);
  async deleteInboxItem(id: string): Promise<boolean> {
    const res = await this.client.execute({ sql: "DELETE FROM inbox_items WHERE id = ?", args: [id] });
    return (res.rowsAffected ?? 0) > 0;
  }
  getCursor = (extensionId: string, cursorKey: string): Promise<ExtensionCursorRecord | null> =>
    this.ops.getCursor(extensionId, cursorKey);
  setCursor = (
    extensionId: string,
    cursorKey: string,
    cursorValue: string,
    watchedRefs: readonly string[] = [],
  ): Promise<ExtensionCursorRecord> => this.ops.setCursor(extensionId, cursorKey, cursorValue, watchedRefs);
  /** The host's own sync-status row: counters and errors only, watched references left alone. */
  writeInboxSyncStatus = (
    extensionId: string,
    cursorKey: string,
    value: InboxSourceSyncStatus,
  ): Promise<void> => writeInboxSyncStatusRow(this.client, extensionId, cursorKey, value);
  createApproval = (
    input: Omit<ApprovalRecord, "id" | "status" | "createdAt" | "resolvedAt">,
  ): Promise<ApprovalRecord> => this.ops.createApproval(input);
  listPendingApprovals = (threadId?: string): Promise<readonly ApprovalRecord[]> =>
    this.ops.listPendingApprovals(threadId);
  countApprovalsSince = (threadId: string, since: string): Promise<Record<string, number>> =>
    this.ops.countApprovalsSince(threadId, since);
  resolveApproval = (id: string, status: Exclude<ApprovalStatus, "pending">): Promise<ApprovalRecord> =>
    this.ops.resolveApproval(id, status);
  findActionAuditByKey = (idempotencyKey: string): Promise<ActionAuditRecord | null> =>
    this.ops.findActionAuditByKey(idempotencyKey);
  findLatestActionAuditByApprovalId = (approvalId: string): Promise<ActionAuditRecord | null> =>
    this.ops.findLatestActionAuditByApprovalId(approvalId);
  listActionAudits = (limit = 50, status?: ActionAuditStatus): Promise<readonly ActionAuditRecord[]> =>
    this.ops.listActionAudits(limit, status);
  listActionAuditsPage = (query: ActionAuditListQuery): Promise<CursorPage<ActionAuditRecord>> =>
    this.ops.listActionAuditsPage(query);
  countUnresolvedActionAudits = (): Promise<number> => this.ops.countUnresolvedActionAudits();
  resolveActionAudit = (input: Parameters<JinnOpsRepositories["resolveActionAudit"]>[0]): Promise<ActionAuditRecord> =>
    this.ops.resolveActionAudit(input);
  findUnknownActionAudit = (threadId: string, toolName: string, targetSummary: string): Promise<ActionAuditRecord | null> =>
    this.ops.findUnknownActionAudit(threadId, toolName, targetSummary);
  reconcilePendingActionAudits = (reason: string): Promise<number> =>
    this.ops.reconcilePendingActionAudits(reason);
  markPendingActionAuditUnknown = (idempotencyKey: string, receiptJson: string): Promise<boolean> =>
    this.ops.markPendingActionAuditUnknown(idempotencyKey, receiptJson);
  recordActionAudit = (input: Omit<ActionAuditRecord, "id" | "createdAt">): Promise<ActionAuditRecord> =>
    this.ops.recordActionAudit(input);
  createPartnerJob = (
    input: Omit<
      PartnerJobRecord,
      "id" | "status" | "resultSummary" | "artifacts" | "tokenUsageJson" | "createdAt" | "finishedAt"
    > & { readonly id?: string; readonly initialStatus?: "queued" | "running" },
  ): Promise<PartnerJobRecord> => this.ops.createPartnerJob(input);
  claimQueuedPartnerJob = (jobId: string): Promise<boolean> => this.ops.claimQueuedPartnerJob(jobId);
  findRunningJobForCwd = (cwd: string): Promise<PartnerJobRecord | null> => this.ops.findRunningJobForCwd(cwd);
  reconcileStalePartnerJobs = (reason: string): Promise<number> => this.ops.reconcileStalePartnerJobs(reason);
  getPartnerJob = (id: string): Promise<PartnerJobRecord | null> => this.ops.getPartnerJob(id);
  listActivePartnerJobs = ():Promise<readonly Pick<PartnerJobRecord,"id"|"partnerId"|"cwd">[]> => this.ops.listActivePartnerJobs();
  listActivePartnerJobStates = (): Promise<readonly Pick<PartnerJobRecord, "id" | "partnerId" | "status">[]> => this.ops.listActivePartnerJobStates();
  listPartnerJobsPage = (query:HostPartnerJobListQuery):Promise<CursorPage<PartnerJobRecord>> => this.ops.listPartnerJobsPage(query);
  listPartnerJobs = (parentThreadId?: string): Promise<readonly PartnerJobRecord[]> =>
    this.ops.listPartnerJobs(parentThreadId);
  didTransitionPartnerJob = (record: PartnerJobRecord): boolean => this.ops.didTransitionPartnerJob(record);
  finishPartnerJobTransition = (
    id: string,
    status: Exclude<PartnerJobStatus, "queued" | "running">,
    resultSummary: string,
    artifacts: readonly string[] = [],
    externalSessionId?: string | null,
    tokenUsage?: { readonly input: number; readonly output: number } | null,
  ): Promise<{ readonly transitioned: boolean; readonly job: PartnerJobRecord }> =>
    this.ops.finishPartnerJobTransition(id, status, resultSummary, artifacts, externalSessionId, tokenUsage);
  finishPartnerJob = (
    id: string,
    status: Exclude<PartnerJobStatus, "queued" | "running">,
    resultSummary: string,
    artifacts: readonly string[] = [],
    externalSessionId?: string | null,
    tokenUsage?: { readonly input: number; readonly output: number } | null,
  ): Promise<PartnerJobRecord> =>
    this.ops.finishPartnerJob(id, status, resultSummary, artifacts, externalSessionId, tokenUsage);
  setPartnerJobExternalSession = (id: string, externalSessionId: string): Promise<void> =>
    this.ops.setPartnerJobExternalSession(id, externalSessionId);
  appendPartnerJobEvent = (
    jobId: string,
    eventType: PartnerJobEventType,
    summary: string,
    metadata?: Readonly<Record<string, unknown>>,
  ): Promise<PartnerJobEventRecord> => this.ops.appendPartnerJobEvent(jobId, eventType, summary, metadata);
  listPartnerJobEvents = (jobId: string, limit?: number): Promise<readonly PartnerJobEventRecord[]> =>
    this.ops.listPartnerJobEvents(jobId, limit);
  hasPartnerJobEvent = (jobId: string, eventType: PartnerJobEventType): Promise<boolean> =>
    this.ops.hasPartnerJobEvent(jobId, eventType);
  recordRunTelemetry = (input: RunTelemetryInput): Promise<RunTelemetryRecord> =>
    this.ops.recordRunTelemetry(input);
  getTelemetrySummary = (limit = 50): Promise<TelemetrySummary> => this.ops.getTelemetrySummary(limit);
  runtimeOverviewCounts = (excludeThreadId: string): Promise<RuntimeOverviewCounts> =>
    this.ops.runtimeOverviewCounts(excludeThreadId);
  pageRunTelemetry = (query: RunTelemetryListQuery): Promise<CursorPage<RunTelemetryRecord>> =>
    this.ops.pageRunTelemetry(query);
}
