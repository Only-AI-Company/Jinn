import type { RhythmRecord, TaskRecord } from "@shared/domain";
import type { TaskStartNowResult } from "@shared/taskIpc";
import type { NotificationService } from "../notifications/notificationService";
import type { PiSessionHost } from "../pi/sessionHost";
import type { ArtifactRepository } from "../storage/artifactRepository";
import type { JinnRepositories } from "../storage/repositories";
import type { TaskRepository } from "../storage/taskRepository";
import { RhythmRunError, type RhythmExecutionContext, type RhythmRunResult } from "./rhythmScheduler";
import { resolveRhythmTimeoutMs } from "./rhythmWake";
import { PlainTaskDispatcher, resolveOrCreateTaskThread, buildUpstreamHandoffBlock, buildTaskStartPrompt } from "./plainTaskDispatcher";

/**
 * Resident locked 10-second system Task Dispatch Tick + pure wake consumer (v21/v22):
 * - Creating a task (`upsert` / `plan`) NEVER starts execution directly; it only writes durable
 *   state (`start_mode = 'immediate'` -> `pending_wake`, `on_dependencies` -> `waiting_deps`).
 * - A single built-in, non-deletable 10s system Tick (`TASK_DISPATCH_TICK_MS`) sweeps eligible
 *   `pending_wake` tasks in `sort_order ASC, priority ASC` order and starts them cleanly.
 * - Time-based scheduling (`cron` / `run_once`) lives strictly in `RhythmScheduler` (Tick);
 *   when a Tick targeting `task:<id>` fires, `RhythmDispatcher` delegates here (`executeTaskTickWake`).
 * - Explicit manual `▶ 立即执行` uses `startTaskImmediately`.
 */

export const TASK_DISPATCH_TICK_MS = 10_000;

export interface TaskTriggerDrainDeps {
  readonly reconcileWorkflow?: () => Promise<void>;
  readonly requestWorkflowStart?: (taskId: string) => Promise<TaskRecord>;
  readonly tasks: Pick<
    TaskRepository,
    | "get"
    | "upsert"
    | "listPendingTaskTriggers"
    | "listDependenciesOf"
    | "listUnfinishedDependencies"
    | "bindPendingTaskThread"
    | "completeTaskTriggerWake"
    | "rollbackStaleTaskTrigger"
    | "getCollaboration"
  > & Partial<Pick<TaskRepository, "promoteSatisfiedWaitingTasks">>;
  readonly repos: Pick<JinnRepositories, "getGoal" | "getThread">;
  readonly artifacts?: Pick<ArtifactRepository, "listByTaskIds">;
  readonly notifications: Pick<NotificationService, "publish"> & {
    readonly hasGroupKey: (groupKey: string) => boolean;
  };
  readonly sessionHost: Pick<PiSessionHost, "createThread" | "acceptMessage"> &
    Partial<Pick<PiSessionHost, "stop" | "isTurnRunning" | "roomBlocked">>;
  readonly defaultWorkspacePath: string;
  readonly changes?: { readonly notify: (domain: "goals") => void };
  readonly leaseCoordinator?: import("../domain/resourceLeaseCoordinator").ResourceLeaseCoordinator;
  readonly now?: () => Date;
  /** Optional extra work sharing the same 10-second resident tick (e.g. pending stage unlocks). */
  readonly onTickExtra?: (now: Date) => Promise<void> | void;
}

export interface TaskTriggerDrainReport {
  readonly scanned: number;
  readonly woken: number;
  readonly rolledBack: number;
  readonly keptPending: number;
}

/**
 * Called by `RhythmDispatcher` when a pure Tick targeting `task:<taskId>` fires.
 * Honors all Task invariants (cancelled, already running, unfinished dependencies) cleanly.
 */
export async function executeTaskTickWake(
  deps: TaskTriggerDrainDeps,
  taskId: string,
  rhythm: RhythmRecord,
  ctx?: RhythmExecutionContext,
): Promise<void | RhythmRunResult> {
  const task = await deps.tasks.get(taskId);
  if (!task) throw new RhythmRunError("skipped", `关联任务 ${taskId} 不存在；本次触发已跳过。`);
  if (task.status === "cancelled") throw new RhythmRunError("skipped", `任务「${task.title}」已取消；本次触发已跳过。`);
  if (task.status === "running" || task.status === "waiting") {
    throw new RhythmRunError("skipped", `任务「${task.title}」已在执行中；本次触发已跳过。`);
  }
  if (task.status === "done" && rhythm.runOnce) {
    throw new RhythmRunError("skipped", `任务「${task.title}」已完成；一次性定时触发已跳过。`);
  }
  const unfinishedDeps = await deps.tasks.listUnfinishedDependencies(taskId);
  if (unfinishedDeps.length > 0) {
    const names = unfinishedDeps.slice(0, 3).map((d) => `「${d.title}」`).join("、");
    throw new RhythmRunError("skipped", `任务「${task.title}」的前置任务尚未完成（${names}）；本次触发已跳过。`);
  }

  const threadId = await resolveOrCreateTaskThread(deps, task);
  const card = await deps.tasks.getCollaboration(taskId);
  if (card && deps.requestWorkflowStart && deps.reconcileWorkflow) {
    if (task.threadId !== threadId) await deps.tasks.upsert({ id: task.id, threadId });
    if (ctx?.signal.aborted) throw new RhythmRunError("cancelled", "定时触发已被手动停止。");
    await ctx?.onThreadBound(threadId);
    await deps.requestWorkflowStart(taskId);
    await deps.reconcileWorkflow();
    deps.changes?.notify("goals");
    return;
  }
  if (card) throw new Error("协作工作流尚未装配；未启动。");
  const saved = task.threadId === threadId
    ? task
    : await deps.tasks.upsert({ id: task.id, threadId });

  if (ctx?.signal.aborted) throw new RhythmRunError("cancelled", "定时触发已被手动停止。");
  await ctx?.onThreadBound(threadId);
  if (deps.sessionHost.stop) {
    ctx?.registerCancel(() => deps.sessionHost.stop?.(threadId));
  }

  const upstream = await buildUpstreamHandoffBlock(deps, saved.id);
  const prompt = buildTaskStartPrompt(saved, "scheduled");
  const untrustedBlocks: Array<{ readonly source: string; readonly content: string }> = [
    { source: `rhythm_task:${rhythm.id}:${saved.id}`, content: prompt.body },
  ];
  if (upstream) {
    untrustedBlocks.push({ source: `task_deps:${saved.id}`, content: upstream });
  }

  const accepted = await deps.sessionHost.acceptMessage({
    threadId,
    text: prompt.text,
    authorLabel: prompt.authorLabel,
    untrustedBlocks,
    triggerSource: "rhythm",
    rhythmId: rhythm.id,
    goalId: saved.goalId,
    model: rhythm.model ?? undefined,
    timeoutMs: resolveRhythmTimeoutMs(rhythm),
  });
  let result: RhythmRunResult | undefined;
  if (accepted.kind === "started") {
    const outcome = await accepted.outcome;
    if (outcome.timedOut) throw new RhythmRunError("timeout", outcome.error ?? "任务执行超时，已自动中止。");
    if (outcome.status === "cancelled") throw new RhythmRunError("cancelled", "定时触发已被手动停止。");
    if (outcome.status === "failed" || outcome.status === "truncated") {
      throw new RhythmRunError("failed", outcome.error ?? "任务执行未完成。");
    }
    if (outcome.summary) result = { summary: outcome.summary };
  }
  deps.changes?.notify("goals");
  return result;
}

/**
 * Trusted immediate-execution door (`▶ 立即执行` and `startMode === 'immediate'`).
 * Fail-closed when the task is already running/done/cancelled or has unfinished upstream dependencies.
 */
export async function startTaskImmediately(
  deps: TaskTriggerDrainDeps,
  taskId: string,
): Promise<TaskStartNowResult> {
  const task = await deps.tasks.get(taskId);
  if (!task) throw new Error("未找到该任务；未启动。");
  if (task.status === "running") throw new Error("任务已经在执行中；请到关联对话查看进度。");
  if (task.status === "done") throw new Error("任务已完成；如需再次执行，请先重开为待开始。");
  if (task.status === "cancelled") throw new Error("已取消的任务不能直接执行；请先恢复为待开始。");

  const unfinishedDeps = await deps.tasks.listUnfinishedDependencies(taskId);
  if (unfinishedDeps.length > 0) {
    const names = unfinishedDeps.slice(0, 3).map((d) => `「${d.title}」`).join("、");
    throw new Error(`前置任务尚未完成（${names}${unfinishedDeps.length > 3 ? " 等" : ""}）；请等前置完成或移除该依赖后再启动。`);
  }

  const card = await deps.tasks.getCollaboration(taskId);
  if (!card && task.status === "waiting") {
    throw new Error("任务正在等待执行结果；请稍候或点进详情查看进度，任务保持原状态。");
  }
  if (card && deps.requestWorkflowStart && deps.reconcileWorkflow) {
    // Validate & persist workflow wake BEFORE creating/binding a thread (fail-closed, zero orphan threads).
    const saved = await deps.requestWorkflowStart(taskId);
    const threadId = await resolveOrCreateTaskThread(deps, saved);
    const bound = saved.threadId === threadId ? saved : await deps.tasks.upsert({ id: saved.id, threadId });
    void deps.reconcileWorkflow().catch(error => console.warn("[Jinn TaskStart] workflow reconcile failed", error));
    deps.changes?.notify("goals");
    return { task: bound, threadId };
  }
  if (card) throw new Error("协作工作流尚未装配；未启动。");
  const threadId = await resolveOrCreateTaskThread(deps, task);
  const saved = task.threadId === threadId
    ? task
    : await deps.tasks.upsert({ id: task.id, threadId });

  const upstream = await buildUpstreamHandoffBlock(deps, task.id);
  const prompt = buildTaskStartPrompt(saved, "manual");
  const untrustedBlocks: Array<{ readonly source: string; readonly content: string }> = [
    { source: `task:${saved.id}`, content: prompt.body },
  ];
  if (upstream) {
    untrustedBlocks.push({ source: `task_deps:${saved.id}`, content: upstream });
  }

  const accepted = await deps.sessionHost.acceptMessage({
    threadId,
    text: prompt.text,
    authorLabel: prompt.authorLabel,
    untrustedBlocks,
    triggerSource: "user",
  });
  if (accepted.kind === "started") {
    void accepted.outcome.catch((error: unknown) => {
      console.warn(`[Jinn TaskStart] immediate turn failed for ${saved.id}: ${error instanceof Error ? error.message : String(error)}`);
    });
  }
  deps.changes?.notify("goals");
  return { task: saved, threadId };
}

/**
 * Resident locked 10-second system Task Dispatch Tick + durable `pending_wake` consumer.
 * Always-on, non-deletable, hidden from user-editable rhythms; sweeps both `immediate` tasks
 * and satisfied `on_dependencies` tasks in `sort_order ASC, priority ASC` order.
 */
export class TaskTriggerDrain {
  private draining: Promise<TaskTriggerDrainReport> | null = null;
  private readonly inflight = new Set<Promise<unknown>>();
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;
  private readonly dispatcher: PlainTaskDispatcher;
  private readonly plainFlights = new Set<string>();

  constructor(private readonly deps: TaskTriggerDrainDeps) {
    this.dispatcher = new PlainTaskDispatcher(deps, () => this.stopped);
  }

  private trackInflight<T>(promise: Promise<T>): Promise<T> {
    this.inflight.add(promise);
    const cleanup = (): void => {
      this.inflight.delete(promise);
    };
    promise.then(cleanup, cleanup);
    return promise;
  }

  /** Starts the built-in locked 10-second resident sweep tick. Idempotent. */
  start(intervalMs = TASK_DISPATCH_TICK_MS): void {
    this.stopped = false;
    if (this.timer) return;
    const ms = Math.max(500, Math.floor(intervalMs));
    this.timer = setInterval(() => {
      if (this.stopped) return;
      void this.tick().catch((error: unknown) => {
        console.warn(`[Jinn TaskTick] resident sweep failed: ${error instanceof Error ? error.message : String(error)}`);
      });
    }, ms);
    this.timer.unref?.();
  }

  /** Stops the resident sweep timer cleanly on app shutdown. */
  stop(): void {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** Resolves once all in-flight tick / drain / extra-sweep passes have settled. */
  async whenIdle(): Promise<void> {
    while (this.inflight.size > 0) {
      await Promise.allSettled([...this.inflight]);
    }
  }

  /** One resident tick cycle: drain eligible tasks + optional stage-unlock sweep. */
  tick(now?: Date): Promise<TaskTriggerDrainReport> {
    return this.trackInflight(
      (async () => {
        const at = now ?? (this.deps.now ? this.deps.now() : new Date());
        const report = await this.drainNow(at);
        if (this.deps.onTickExtra && !this.stopped) {
          await Promise.resolve(this.deps.onTickExtra(at)).catch((error: unknown) => {
            console.warn(`[Jinn TaskTick] extra tick work failed: ${error instanceof Error ? error.message : String(error)}`);
          });
        }
        return report;
      })(),
    );
  }

  drainNow(now?: Date): Promise<TaskTriggerDrainReport> {
    if (this.draining) return this.draining;
    const pass = (this.deps.reconcileWorkflow
      ? this.deps.reconcileWorkflow().then(() => ({ scanned: 0, woken: 0, rolledBack: 0, keptPending: 0 }))
      : this.dispatcher.run(now ?? (this.deps.now ? this.deps.now() : new Date()))).finally(() => {
      this.draining = null;
    });
    this.draining = this.trackInflight(pass);
    return this.draining;
  }

  /** Launch the existing plain-task conversation path without holding a workflow lock for a turn. */
  async dispatchPlainTask(taskId: string): Promise<boolean> {
    if (this.stopped || this.plainFlights.has(taskId)) return false;
    this.plainFlights.add(taskId);
    const work = this.dispatcher.run(this.deps.now?.() ?? new Date(), taskId)
      .then(async report => { if (report.woken) await this.deps.reconcileWorkflow?.(); })
      .catch(error => console.warn("[Jinn TaskTrigger] plain task dispatch failed", taskId, error))
      .finally(() => this.plainFlights.delete(taskId));
    this.trackInflight(work);
    return false;
  }

}
