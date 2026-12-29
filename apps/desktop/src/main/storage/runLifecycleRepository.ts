import { createHash } from "node:crypto";
import { newId } from "@shared/ids";
import type { Client } from "@libsql/client";
import type { RunTelemetryRecord, TelemetryTriggerSource } from "@shared/domain";
import { cutByStopOf, heldStepRecord } from "../safety/notDone";
import type { TurnObserver } from "../pi/turnRunner";
import { withSqliteWriteRetry } from "./database";
import { rowToTelemetry } from "./rowMappers";
import type { RunTelemetryInput } from "./telemetryInput";

const STEP_SUMMARY_MAX_CHARS = 200;

function clampSummary(text: string): string {
  const compact = text.replace(/\s+/g, " ").trim();
  return compact.length <= STEP_SUMMARY_MAX_CHARS ? compact : `${compact.slice(0, STEP_SUMMARY_MAX_CHARS - 1)}…`;
}

export interface RunStartInput {
  readonly threadId: string;
  readonly partnerId: string;
  readonly triggerSource: TelemetryTriggerSource;
  readonly modelId: string;
  readonly startContextTokens: number;
  readonly turnId?: string | null;
  readonly rhythmId?: string | null;
  readonly goalId?: string | null;
  readonly taskId?: string | null;
}

/**
 * Persists live run lifecycle transitions directly on `run_telemetry` without creating a parallel
 * `runs` table: `startRun` writes `running`, `updateStep` records the latest step summary, `finishRun`
 * settles the same row to its terminal status, and `reconcileInterruptedRuns` marks stale `running`
 * rows left behind by a crash/forced quit as `interrupted`.
 */
export class RunLifecycleRepository {
  constructor(
    private readonly client: Client,
    /** Told after a settled or interrupted run released its Task, so open pages read it again. */
    private readonly onTasksReleased?: () => void,
    /** Told AFTER an autonomous claim committed a task's pending → running write, so a staged
     * flow's first eligible stage still opens (V2.1 §3.3: this write path bypasses the ordinary
     * upsert door). Runs in its own transaction — never inside the claim's. */
    private readonly onTaskStarted?: (taskId: string) => Promise<void>,
  ) {}

  async startRun(input: RunStartInput): Promise<RunTelemetryRecord> {
    const now = new Date().toISOString();
    const record: RunTelemetryRecord = {
      id: newId("tel"),
      threadId: input.threadId,
      partnerId: input.partnerId,
      triggerSource: input.triggerSource,
      rhythmId: input.rhythmId ?? null,
      goalId: input.goalId ?? null,
      taskId: input.taskId ?? null,
      modelId: input.modelId,
      startContextTokens: input.startContextTokens,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      toolCalls: 0,
      toolErrors: 0,
      blockedToolCalls: 0,
      rejectedToolCalls: 0,
      errorBreakdownJson: "{}",
      browserJson: "{}",
      status: "running",
      durationMs: 0,
      createdAt: now,
      turnId: input.turnId ?? null,
      startedAt: now,
      finishedAt: null,
      lastStepSummary: null,
      costUsd: 0,
    };

    const insert = {
      sql: `INSERT INTO run_telemetry (
              id, thread_id, partner_id, trigger_source, rhythm_id, goal_id, model_id,
              start_context_tokens, total_input_tokens, total_output_tokens,
              tool_calls, tool_errors, blocked_tool_calls, rejected_tool_calls,
              error_breakdown_json, browser_json, status, duration_ms, created_at,
              turn_id, task_id, started_at, finished_at, last_step_summary, cost_usd
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, 0, 0, 0, '{}', '{}', 'running', 0, ?, ?, ?, ?, NULL, NULL, 0)`,
      args: [
        record.id,
        record.threadId,
        record.partnerId,
        record.triggerSource,
        record.rhythmId ?? null,
        record.goalId ?? null,
        record.modelId,
        record.startContextTokens,
        record.createdAt,
        record.turnId ?? null,
        record.taskId ?? null,
        record.startedAt ?? now,
      ],
    };
    await withSqliteWriteRetry(() => this.client.execute(insert));
    return record;
  }

  async updateStep(runId: string, summary: string): Promise<void> {
    const clamped = clampSummary(summary);
    if (!clamped) return;
    // A bare write can still lose the lock race (probe-verified: the busy handler does not save a
    // write issued inside another connection's transaction) — the retry lands it (S1 review R-2).
    await withSqliteWriteRetry(async () => {
      await this.client.execute({
        sql: "UPDATE run_telemetry SET last_step_summary = ? WHERE id = ? AND status = 'running'",
        args: [clamped, runId],
      });
    });
  }

  async finishRun(runId: string, settlement: RunTelemetryInput): Promise<RunTelemetryRecord | null> {
    const finishedAt = settlement.finishedAt ?? new Date().toISOString();
    const clampedStep = settlement.lastStepSummary ? clampSummary(settlement.lastStepSummary) : null;

    // The run's terminal state and the Task it held are one fact: a commit of one without the other
    // would leave a Task running with no live run (startup recovery only looks at run rows). The
    // Task is read inside the same transaction, so an attach committing in between cannot be lost.
    // Every turn settles through here and multi-batch autonomy makes concurrent settlements real
    // (S1 review R-2): contention retries the whole transaction instead of leaving a "running" row.
    let releasedTask = false;
    await withSqliteWriteRetry(async () => {
      const tx = await this.client.transaction("write");
      try {
        const prior = await tx.execute({
          sql: "SELECT task_id FROM run_telemetry WHERE id = ?",
          args: [runId],
        });
        const taskId = prior.rows[0]?.task_id ? String(prior.rows[0].task_id) : null;
        await tx.execute({
          sql: `UPDATE run_telemetry
                SET model_id = ?,
                    total_input_tokens = ?,
                    total_output_tokens = ?,
                    tool_calls = ?,
                    tool_errors = ?,
                    blocked_tool_calls = ?,
                    rejected_tool_calls = ?,
                    error_breakdown_json = ?,
                    browser_json = ?,
                    status = ?,
                    duration_ms = ?,
                    finished_at = ?,
                    last_step_summary = COALESCE(?, last_step_summary),
                    cost_usd = ?
                WHERE id = ?`,
          args: [
            settlement.modelId,
            settlement.totalInputTokens,
            settlement.totalOutputTokens,
            settlement.toolCalls,
            settlement.toolErrors,
            settlement.blockedToolCalls ?? 0,
            settlement.rejectedToolCalls ?? 0,
            settlement.errorBreakdownJson,
            settlement.browserJson ?? "{}",
            settlement.status,
            settlement.durationMs,
            finishedAt,
            clampedStep,
            settlement.costUsd ?? 0,
            runId,
          ],
        });
        if (taskId) {
          // Release only a Task still waiting on this execution, and only when no other live run
          // carries it: another conversation's run that took the Task keeps it.
          const released = await tx.execute({
            sql: `UPDATE tasks
                  SET status = 'pending', updated_at = ?, completed_at = NULL
                  WHERE id = ? AND status = 'running'
                    AND NOT EXISTS (SELECT 1 FROM run_telemetry WHERE task_id = ? AND status = 'running')`,
            args: [finishedAt, taskId, taskId],
          });
          releasedTask = (released.rowsAffected ?? 0) > 0;
        }
        await tx.commit();
      } catch (error) {
        await tx.rollback().catch(() => undefined);
        throw error;
      } finally {
        tx.close();
      }
    });
    if (releasedTask) this.onTasksReleased?.();
    return this.getRun(runId);
  }

  /** Resolve the actual active execution, refusing ambiguous threads instead of guessing a task. */
  async activeBrowserScope(threadId: string): Promise<string | undefined> {
    const result = await this.client.execute({
      sql: `SELECT r.id, r.task_id, t.status AS task_status, t.title, t.description, t.boundaries,
                   t.acceptance_criteria, t.thread_id AS task_thread_id, t.goal_id, t.parent_task_id
            FROM run_telemetry r
            LEFT JOIN tasks t ON t.id = r.task_id
            WHERE r.thread_id = ? AND r.status = 'running' LIMIT 2`,
      args: [threadId],
    });
    if (result.rows.length !== 1) return undefined;
    const row = result.rows[0]!;
    if (row.task_id) {
      if (!["pending", "running", "waiting", "blocked"].includes(String(row.task_status))) return undefined;
      const revision = createHash("sha256").update(JSON.stringify([
        row.title, row.description, row.boundaries, row.acceptance_criteria,
        row.task_thread_id, row.goal_id, row.parent_task_id,
      ])).digest("hex");
      return "task:" + String(row.task_id) + ":" + revision;
    }
    return "run:" + String(row.id);
  }

  /** Whether a live Run still holds this Task; its own status may already be waiting or blocked. */
  async hasLiveRunForTask(taskId: string): Promise<boolean> {
    const result = await this.client.execute({
      sql: "SELECT id FROM run_telemetry WHERE task_id = ? AND status = 'running' LIMIT 1",
      args: [taskId],
    });
    return result.rows.length > 0;
  }

  /** Associates one primary Task with the active Run for this thread; a Run is not a task batch. */
  async attachTaskToActiveRun(threadId: string, taskId: string): Promise<boolean> {
    // A Task already held by a live Run (this conversation's or another's) needs no new link; a
    // progress update must neither move it nor fail.
    const attached = await this.client.execute({
      sql: "SELECT id FROM run_telemetry WHERE task_id = ? AND status = 'running' LIMIT 1",
      args: [taskId],
    });
    if (attached.rows.length > 0) return true;

    // A thread can have more than one live run during recovery or concurrent lifecycle transitions.
    // Refuse ambiguity instead of attaching one Task to every matching row.
    const candidates = await this.client.execute({
      sql: "SELECT id FROM run_telemetry WHERE thread_id = ? AND status = 'running' AND task_id IS NULL LIMIT 2",
      args: [threadId],
    });
    if (candidates.rows.length !== 1) return false;
    const runId = String(candidates.rows[0]?.id ?? "");
    if (!runId) return false;
    const result = await this.client.execute({
      sql: "UPDATE run_telemetry SET task_id = ? WHERE id = ? AND thread_id = ? AND status = 'running' AND task_id IS NULL",
      args: [taskId, runId, threadId],
    });
    return (result.rowsAffected ?? 0) === 1;
  }

  async reconcileInterruptedRuns(fallbackReason: string): Promise<readonly RunTelemetryRecord[]> {
    const stale = await this.client.execute(
      "SELECT * FROM run_telemetry WHERE status = 'running' ORDER BY created_at DESC",
    );
    const orphanCheck = await this.client.execute(
      `SELECT id FROM tasks
       WHERE status = 'running'
         AND NOT EXISTS (SELECT 1 FROM run_telemetry r WHERE r.task_id = tasks.id AND r.status = 'running')
         AND NOT EXISTS (SELECT 1 FROM partner_jobs p WHERE p.id = tasks.partner_job_id AND p.status IN ('queued', 'running'))
         AND NOT EXISTS (
           SELECT 1 FROM task_collaboration c
           JOIN partner_jobs p ON p.id = c.active_job_id
           WHERE c.task_id = tasks.id AND p.status IN ('queued', 'running')
         )
       LIMIT 1`,
    );
    // Avoid opening a write transaction on a clean boot (no stale runs and no orphan running tasks).
    if (stale.rows.length === 0 && orphanCheck.rows.length === 0) return [];
    const now = new Date().toISOString();
    const clampedReason = clampSummary(fallbackReason);
    const ids = stale.rows.map((row) => String(row.id));
    const taskIds = [...new Set(stale.rows.map((row) => String(row.task_id ?? "")).filter(Boolean))];
    // Marking the runs and releasing their Tasks is one repair — and we also sweep orphan
    // `tasks.status = 'running'` rows left behind by a double-write crash (W00 item 6) that have
    // neither a live telemetry run nor an active partner job attached.
    let releasedTask = false;
    const tx = await this.client.transaction("write");
    try {
      if (stale.rows.length > 0) {
        await tx.execute({
          sql: `UPDATE run_telemetry
                SET status = 'interrupted',
                    finished_at = ?,
                    last_step_summary = COALESCE(last_step_summary, ?)
                WHERE status = 'running'`,
          args: [now, clampedReason],
        });
      }
      if (taskIds.length > 0) {
        const taskPlaceholders = taskIds.map(() => "?").join(", ");
        const released = await tx.execute({
          sql: `UPDATE tasks SET status = 'pending', updated_at = ?, completed_at = NULL WHERE status = 'running' AND id IN (${taskPlaceholders})`,
          args: [now, ...taskIds],
        });
        releasedTask = (released.rowsAffected ?? 0) > 0;
      }
      const orphanReleased = await tx.execute({
        sql: `UPDATE tasks
              SET status = 'pending', updated_at = ?, completed_at = NULL
              WHERE status = 'running'
                AND NOT EXISTS (SELECT 1 FROM run_telemetry r WHERE r.task_id = tasks.id AND r.status = 'running')
                AND NOT EXISTS (SELECT 1 FROM partner_jobs p WHERE p.id = tasks.partner_job_id AND p.status IN ('queued', 'running'))
                AND NOT EXISTS (
                  SELECT 1 FROM task_collaboration c
                  JOIN partner_jobs p ON p.id = c.active_job_id
                  WHERE c.task_id = tasks.id AND p.status IN ('queued', 'running')
                )`,
        args: [now],
      });
      if ((orphanReleased.rowsAffected ?? 0) > 0) releasedTask = true;
      await tx.commit();
    } catch (error) {
      await tx.rollback().catch(() => undefined);
      throw error;
    } finally {
      tx.close();
    }
    if (releasedTask) this.onTasksReleased?.();
    if (ids.length === 0) return [];
    const placeholders = ids.map(() => "?").join(", ");
    const updated = await this.client.execute({
      sql: `SELECT * FROM run_telemetry WHERE id IN (${placeholders}) ORDER BY created_at DESC`,
      args: ids,
    });
    return updated.rows.map(rowToTelemetry);
  }

  async getRun(runId: string): Promise<RunTelemetryRecord | null> {
    const res = await this.client.execute({
      sql: "SELECT * FROM run_telemetry WHERE id = ?",
      args: [runId],
    });
    return res.rows[0] ? rowToTelemetry(res.rows[0]) : null;
  }
}

/**
 * Pluggable `TurnObserver` that persists `running -> step -> settled` transitions directly on
 * `run_telemetry` without coupling `turnRunner.ts` to SQLite storage.
 */
export function createRunLifecycleObserver(
  repo: RunLifecycleRepository,
  startInput: RunStartInput,
  onStarted?: (record: RunTelemetryRecord) => void,
): TurnObserver {
  let runId: string | null = null;
  let lastStepSummary: string | null = null;
  return {
    async onStart() {
      const row = await repo.startRun(startInput);
      runId = row.id;
      onStarted?.(row);
    },
    onEvent(event) {
      if (event.type === "tool_execution_start") {
        lastStepSummary = `调用 ${event.toolName}`;
        if (runId) void repo.updateStep(runId, lastStepSummary).catch(() => undefined);
      } else if (event.type === "tool_execution_end") {
        // A step held back — parked for the person, or not let through — and one the run's stop cut off are not written down as one that failed.
        // Cut by the run's stop is read off the event, where the counters — which saw it first — said it.
        lastStepSummary = !event.isError
          ? `${event.toolName} 已完成`
          : cutByStopOf(event)
            ? `${event.toolName} 已停止`
            : (heldStepRecord(event.toolName, event.result) ?? `${event.toolName} 失败`);
        if (runId) void repo.updateStep(runId, lastStepSummary).catch(() => undefined);
      }
    },
    async onFinish(telemetry) {
      if (!runId) return undefined;
      await repo.finishRun(runId, { ...telemetry, lastStepSummary });
      return { handled: true };
    },
  };
}
