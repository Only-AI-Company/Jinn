import type { RhythmRecord } from "@shared/domain";
import type { HostRhythmRecord, JinnHostBridge } from "@shared/hostBridge";
import type { GoalService, RhythmTrigger } from "../domain/goalService";
import type { JinnRepositories } from "../storage/repositories";
import { inspectThreadRun } from "./threadInspect";

async function withGoalScheduleLock<T>(locks: Map<string, Promise<void>>, goalId: string, work: () => Promise<T>): Promise<T> {
  const previous = locks.get(goalId) ?? Promise.resolve();
  let release = (): void => undefined;
  const current = new Promise<void>((resolve) => { release = resolve; });
  locks.set(goalId, current);
  await previous;
  try {
    return await work();
  } finally {
    release();
    if (locks.get(goalId) === current) locks.delete(goalId);
  }
}

/** The model-facing shape needs a partner; only conversational rhythms reach it. */
function toHostRhythm(rhythm: RhythmRecord): HostRhythmRecord {
  if (!rhythm.partnerId) throw new Error("这条定时任务没有绑定伙伴，模型侧不可用。");
  return { ...rhythm, partnerId: rhythm.partnerId };
}

/** Action rhythms are the page's system tasks; the model may not touch one by id. */
async function assertConversationalRhythm(repos: JinnRepositories, rhythmId: string): Promise<void> {
  const rhythm = await repos.getRhythm(rhythmId);
  if (rhythm && (rhythm.action || rhythm.actionInvalid)) {
    throw new Error("系统任务由收件箱的来源卡片管理，模型不能启停、删除或立即运行。");
  }
}

/**
 * The rhythms facet the model sees. Action rhythms are the host's own system tasks: they are
 * filtered out of the list, cannot be written, and cannot be toggled, deleted or run by id.
 */
export function rhythmBridge(
  goalService: GoalService,
  repos: JinnRepositories,
  scheduler: RhythmTrigger | undefined,
  /** Whether the host is running schedules at all, read when asked: the person's global switch. */
  schedulesOn: () => boolean = () => true,
  canUseOwnerTool?: (sessionId: string, toolName: string) => boolean,
): JinnHostBridge["rhythms"] {
  const requireOwnerTool = (sessionId: string | undefined, toolName: string, message: string): void => {
    if (sessionId === undefined) return;
    if (!sessionId || !canUseOwnerTool?.(sessionId, toolName)) {
      throw new Error(message);
    }
  };
  const goalScheduleWrites = new Map<string, Promise<void>>();
  return {
    list: async (sessionId) => {
      requireOwnerTool(sessionId, "rhythm_manage", "当前会话无权读取定时任务。");
      return (await goalService.listRhythms()).flatMap((rhythm): HostRhythmRecord[] =>
        rhythm.action || rhythm.actionInvalid || !rhythm.partnerId
          ? []
          : [{ ...rhythm, partnerId: rhythm.partnerId }],
      );
    },
    upsert: async (rhythm, sessionId) => {
      requireOwnerTool(sessionId, "rhythm_manage", "当前会话无权管理定时任务。");
      const prior = rhythm.id ? await repos.getRhythm(rhythm.id) : null;
      const runOnce = rhythm.runOnce ?? prior?.runOnce ?? false;
      const goalId = rhythm.goalId !== undefined ? rhythm.goalId : prior?.goalId ?? null;
      const write = async (): Promise<HostRhythmRecord> => {
        if (sessionId !== undefined) {
          const rhythms = await goalService.listRhythms();
          const existing = rhythm.id ? rhythms.find((item) => item.id === rhythm.id) : undefined;
          const activeGoalId = rhythm.goalId !== undefined ? rhythm.goalId : existing?.goalId ?? null;
          const activeRunOnce = rhythm.runOnce ?? existing?.runOnce ?? false;
          const enabled = rhythm.enabled ?? existing?.enabled ?? true;
          const runAt = rhythm.runAt ?? existing?.runAt ?? null;
          if (activeRunOnce && activeGoalId && enabled) {
            const activeForGoal = rhythms.filter((item) => item.id !== rhythm.id && item.goalId === activeGoalId && item.enabled && item.runOnce).length;
            if (activeForGoal >= 2) throw new Error("该目标已有 2 条启用的一次性定时任务；先等待或停用一条再安排。");
            const due = runAt ? Date.parse(runAt) : Number.NaN;
            if (!Number.isFinite(due) || due < Date.now() + 10 * 60_000) throw new Error("面向目标的一次性定时任务至少需要安排在 10 分钟后；没有保存。");
          }
        }
        return toHostRhythm(await goalService.upsertRhythm(rhythm, true));
      };
      if (sessionId !== undefined && runOnce && goalId) return withGoalScheduleLock(goalScheduleWrites, goalId, write);
      return write();
    },
    remove: async (rhythmId, sessionId) => {
      requireOwnerTool(sessionId, "rhythm_manage", "当前会话无权删除定时任务。");
      await assertConversationalRhythm(repos, rhythmId);
      return goalService.deleteRhythm(rhythmId);
    },
    toggle: async (rhythmId, enabled, sessionId) => {
      requireOwnerTool(sessionId, "rhythm_manage", "当前会话无权启停定时任务。");
      await assertConversationalRhythm(repos, rhythmId);
      return toHostRhythm(await goalService.toggleRhythm(rhythmId, enabled));
    },
    triggerNow: async (rhythmId, sessionId) => {
      requireOwnerTool(sessionId, "rhythm_manage", "当前会话无权触发定时任务。");
      if (!scheduler) throw new Error("这个环境没有调度器，定时任务无法立刻运行；定时任务本身没有改动。");
      await assertConversationalRhythm(repos, rhythmId);
      await goalService.triggerRhythmNow(rhythmId, scheduler);
    },
    cancel: async (rhythmId, sessionId) => {
      requireOwnerTool(sessionId, "rhythm_manage", "当前会话无权取消定时任务。");
      if (!scheduler) return false;
      await assertConversationalRhythm(repos, rhythmId);
      return goalService.cancelRhythm(rhythmId, scheduler);
    },
    inspectRun: async (input, sessionId) => {
      requireOwnerTool(sessionId, "thread_inspect", "当前会话无权检索历史对话与运行记录。");
      return inspectThreadRun(repos, input);
    },
    // What a run asked for by hand is told of the next one: on its own switch alone it promised a run
    // while no schedule was being run at all (until 2026-12-14).
    scheduled: async (sessionId) => {
      requireOwnerTool(sessionId, "rhythm_manage", "当前会话无权查询定时任务调度状态。");
      return scheduler !== undefined && schedulesOn();
    },
  };
}
