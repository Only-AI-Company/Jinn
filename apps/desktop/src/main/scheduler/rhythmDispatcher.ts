import type { RhythmRecord } from "@shared/domain";
import type { InboxService } from "../domain/inboxService";
import { createHostActionRunner } from "./hostActionRunner";
import { RhythmRunError, type RhythmExecutionContext, type RhythmExecutor, type RhythmRunResult } from "./rhythmScheduler";
import { createRhythmWake, type RhythmWakeDeps } from "./rhythmWake";

export interface RhythmDispatcherDeps {
  readonly wake: RhythmWakeDeps;
  readonly inbox: Pick<InboxService, "syncSource" | "whenSyncSettled">;
  /** Pure Tick → Task dispatch (`target_ref = 'task:<id>'`), keeping Task execution decoupled from Tick timing. */
  readonly runTaskTick?: (taskId: string, rhythm: RhythmRecord, ctx?: RhythmExecutionContext) => Promise<void | RhythmRunResult>;
}

/**
 * Unified pure-Tick dispatcher:
 * - `rhythm.action` (`inbox_source:<id>`) → host-lane Inbox sync (zero LLM calls).
 * - `targetRef = "task:<id>"` → delegates to Task execution (honors task dependencies & handoff).
 * - `targetRef = "goal:<id>"` → wakes Boss using the Goal's own objective/criteria (zero duplicated prompt).
 * - Legacy `targetRef == null` → existing standalone prompt wake (backward compatibility).
 */
export function createRhythmDispatcher(deps: RhythmDispatcherDeps): RhythmExecutor {
  const wake = createRhythmWake(deps.wake);
  const runHostAction = createHostActionRunner(deps.inbox);
  return async (rhythm, ctx) => {
    if (rhythm.actionInvalid) throw new RhythmRunError("skipped", "动作配置无法识别；没有执行。");
    if (rhythm.action) {
      return runHostAction(rhythm.action, {
        ...(ctx?.signal ? { signal: ctx.signal } : {}),
        ...(ctx?.holdUntilSettled ? { holdUntilSettled: ctx.holdUntilSettled } : {}),
      });
    }
    const targetRef = rhythm.targetRef?.trim() || null;
    if (targetRef?.startsWith("task:")) {
      const taskId = targetRef.slice("task:".length).trim();
      if (!taskId || !deps.runTaskTick) {
        throw new RhythmRunError("skipped", "任务触发执行器不可用；已跳过。");
      }
      return deps.runTaskTick(taskId, rhythm, ctx);
    }
    if (targetRef?.startsWith("goal:")) {
      const goalId = targetRef.slice("goal:".length).trim();
      const goal = goalId ? await deps.wake.repos.getGoal(goalId) : null;
      if (!goal) {
        throw new RhythmRunError("skipped", `关联目标「${goalId}」不存在；本次触发已跳过。`);
      }
      if (goal.status === "achieved" || goal.status === "archived") {
        throw new RhythmRunError("skipped", `目标「${goal.title}」已结束；本次触发已跳过。`);
      }
      // What the run is asked is settled where the run starts: the person's words for this schedule
      // when they wrote any, else the goal's own ask.
      return wake({ ...rhythm, goalId: goal.id }, ctx);
    }
    return wake(rhythm, ctx);
  };
}
