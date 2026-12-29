import { resolveNativeRealpathWithTail } from "../safety/pathPolicy";
import type { TaskRecord } from "@shared/domain";
import type { TaskTriggerDrainDeps, TaskTriggerDrainReport } from "./taskTriggerDrain";

export async function resolveOrCreateTaskThread(
  deps: Pick<TaskTriggerDrainDeps, "repos" | "sessionHost" | "defaultWorkspacePath">,
  task: TaskRecord,
): Promise<string> {
  // A read failure is not proof that the thread is gone. Let the caller retry.
  const existing = task.threadId ? await deps.repos.getThread(task.threadId) : null;
  if (existing && !deps.sessionHost.roomBlocked?.(existing.id)) return existing.id;
  const goal = task.goalId ? await deps.repos.getGoal(task.goalId) : null;
  const goalThread = goal?.threadId ? await deps.repos.getThread(goal.threadId) : null;
  const workspace = task.executionCwd || existing?.workspacePath || existing?.workspacePaths?.[0];
  const goalDirectory = goalThread?.workspacePath || goalThread?.workspacePaths?.[0];
  const compatible = !workspace || (goalDirectory &&
    resolveNativeRealpathWithTail(workspace) === resolveNativeRealpathWithTail(goalDirectory));
  if (goalThread && compatible && !deps.sessionHost.roomBlocked?.(goalThread.id)) return goalThread.id;
  const created = await deps.sessionHost.createThread({
    partnerId: "boss",
    title: `任务：${task.title.slice(0, 48)}`,
    ...(task.goalId ? { goalId: task.goalId } : {}),
    workspacePath: workspace || goal?.workspacePath || goalDirectory || deps.defaultWorkspacePath,
  });
  return created.id;
}

export async function buildUpstreamHandoffBlock(
  deps: Pick<TaskTriggerDrainDeps, "tasks" | "artifacts">,
  taskId: string,
): Promise<string | null> {
  const depsList = await deps.tasks.listDependenciesOf(taskId);
  if (depsList.length === 0) return null;
  const fullDeps = (
    await Promise.all(depsList.map((dep) => deps.tasks.get(dep.id)))
  ).filter((row): row is TaskRecord => row !== null);
  const artifacts = deps.artifacts && fullDeps.length > 0
    ? await deps.artifacts.listByTaskIds(fullDeps.map((d) => d.id), 20).catch((error: unknown) => {
        console.warn(
          `[Jinn TaskTrigger] listByTaskIds failed for ${taskId}: ${error instanceof Error ? error.message : String(error)}`,
        );
        return [];
      })
    : [];
  const lines: string[] = ["前置任务已全部完成，交接上下文如下："];
  for (const dep of fullDeps) {
    lines.push(`- [task:${dep.id}] ${dep.title}（状态：${dep.status}）`);
    if (dep.completionNote?.trim()) lines.push(`  - 完成结论：${dep.completionNote.trim().slice(0, 500)}`);
    if (dep.progressSummary.trim()) lines.push(`  - 执行摘要：${dep.progressSummary.trim().slice(0, 500)}`);
  }
  if (artifacts.length > 0) {
    lines.push("前置交付产物引用：");
    for (const item of artifacts.slice(0, 12)) {
      lines.push(`- [artifact:${item.id}] ${item.title}（${item.location}）`);
    }
  }
  return lines.join("\n");
}

export function buildTaskStartPrompt(
  task: TaskRecord,
  reason: "manual" | "immediate" | "scheduled" | "dependencies",
): {
  readonly text: string;
  readonly authorLabel: string;
  readonly body: string;
} {
  const reasonLabel =
    reason === "scheduled"
      ? "定时触发器到点"
      : reason === "dependencies"
        ? "全部前置依赖任务已完成"
        : reason === "immediate"
          ? "已标记为立即执行（系统调度拾取）"
          : "用户已点击立即执行";
  const authorLabel =
    reason === "scheduled"
      ? "定时触发任务"
      : reason === "dependencies"
        ? "前置完成自动接力"
        : reason === "immediate"
          ? "自动调度任务"
          : "立即执行任务";
  const bodyLines = [
    `任务编号：task:${task.id}`,
    `标题：${task.title}`,
    `优先级：P${task.priority}`,
    ...(task.description.trim() ? [`说明：${task.description.trim()}`] : []),
    ...(task.boundaries.trim() ? [`约束条件：${task.boundaries.trim()}`] : []),
    ...(task.acceptanceCriteria.trim() ? [`验收标准：${task.acceptanceCriteria.trim()}`] : []),
    ...(task.dueAt ? [`截止时间：${task.dueAt}`] : []),
  ];
  const actionGuide = "请先用 task_update 将该任务状态更新为 running 并关联本次执行，完成后附上真实核验依据调用 task_update(action='complete', completionNote=...) 标记完成；如遇需决策或不可逆操作，请先向用户确认。";
  return {
    text: `任务「${task.title}」（task:${task.id}）触发启动（原因：${reasonLabel}）。${actionGuide}`,
    authorLabel,
    body: bodyLines.join("\n"),
  };
}

/** Conversation execution for ordinary tasks. Collaboration cards are always handled by the workflow. */
export class PlainTaskDispatcher {
  private readonly waking = new Set<string>();
  constructor(private readonly deps: TaskTriggerDrainDeps, private readonly isStopped: () => boolean) {}

  async run(now: Date, plainTaskId?: string): Promise<TaskTriggerDrainReport> {
    const nowIso = now.toISOString();
    await this.deps.tasks.promoteSatisfiedWaitingTasks?.(nowIso).catch((error: unknown) => {
      console.warn(
        `[Jinn TaskTrigger] promoteSatisfiedWaitingTasks failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return 0;
    });
    const pending = await this.deps.tasks.listPendingTaskTriggers();
    let woken = 0;
    let rolledBack = 0;
    let keptPending = 0;

    for (const task of pending) {
      if (this.isStopped()) break;
      if (plainTaskId && task.id !== plainTaskId) continue;
      const triggerKey = task.triggerKey;
      if (!triggerKey || this.waking.has(triggerKey)) continue;
      const isImmediate = triggerKey.startsWith("task-immediate:");
      try {
        // A status a task must not start in. A collaboration card's report writes `blocked` or `waiting`
        // straight onto the row and leaves the trigger in place, so the marker is put back here.
        const notStartable =
          task.status === "cancelled" ||
          task.status === "running" ||
          task.status === "waiting" ||
          task.status === "done" ||
          task.status === "blocked";
        if (notStartable) {
          const ok = await this.deps.tasks.rollbackStaleTaskTrigger(task.id, triggerKey, "idle");
          if (ok) rolledBack += 1;
          continue;
        }
        const unfinished = await this.deps.tasks.listUnfinishedDependencies(task.id);
        if (unfinished.length > 0) {
          const ok = await this.deps.tasks.rollbackStaleTaskTrigger(
            task.id,
            triggerKey,
            task.startMode === "on_dependencies" ? "waiting_deps" : "idle",
          );
          if (ok) {
            rolledBack += 1;
            this.deps.changes?.notify("goals");
          }
          continue;
        }

        if (this.deps.notifications.hasGroupKey(triggerKey)) {
          await this.deps.tasks.completeTaskTriggerWake({
            taskId: task.id,
            triggerKey,
            now: nowIso,
          });
          this.deps.changes?.notify("goals");
          continue;
        }

        const card = await this.deps.tasks.getCollaboration(task.id);
        if (card) {
          keptPending += 1;
          continue;
        }

        const threadId = await resolveOrCreateTaskThread(this.deps, task);
        if (threadId !== task.threadId) {
          // Persist before a busy conversation, workspace conflict or failed turn defers this wake.
          const bound = await this.deps.tasks.bindPendingTaskThread(task.id, triggerKey, task.threadId, threadId);
          if (!bound) {
            keptPending += 1;
            continue;
          }
          this.deps.changes?.notify("goals");
        }
        if (this.deps.sessionHost.isTurnRunning?.(threadId)) {
          // Do not preempt or steer into an active turn — the next 10s tick will pick it up.
          keptPending += 1;
          continue;
        }

        this.waking.add(triggerKey);
        let taskLease: import("../domain/resourceLeaseCoordinator").ResourceLeaseRecord | null = null;
        let stopTaskHeartbeat: (() => void) | null = null;
        if (this.deps.leaseCoordinator) {
          const boundThread = await this.deps.repos.getThread(threadId).catch(() => null);
          const boundGoal = task.goalId ? await this.deps.repos.getGoal(task.goalId).catch(() => null) : null;
          const resourcePath = boundThread?.workspacePath?.trim() || boundGoal?.workspacePath?.trim() || null;
          if (resourcePath) {
            const leaseRes = await this.deps.leaseCoordinator.acquire({
              resourcePath,
              resourceKind: "workspace",
              mode: "shared_read",
              ownerKind: "task_trigger",
              ownerId: task.id,
              parentThreadId: threadId,
              policy: "skip",
            });
            if (leaseRes.outcome !== "acquired" || !leaseRes.lease) {
              this.waking.delete(triggerKey);
              keptPending += 1;
              continue;
            }
            taskLease = leaseRes.lease;
            stopTaskHeartbeat = this.deps.leaseCoordinator.startHeartbeat(
              { leaseToken: taskLease.leaseToken, ownerKind: taskLease.ownerKind, ownerId: taskLease.ownerId },
              {
                intervalMs: 30_000,
                ttlMs: 5 * 60_000,
                onFailure: (err) => {
                  console.warn(
                    `[Jinn TaskTrigger] Lease heartbeat failed for ${task.id}: ${err instanceof Error ? err.message : String(err)}`,
                  );
                },
                onLost: () => {
                  console.warn(`[Jinn TaskTrigger] Lease ownership lost for ${task.id}; stopping active turn to prevent split-brain.`);
                  void this.deps.sessionHost.stop?.(threadId);
                },
              },
            );
          }
        }
        try {
          const upstream = await buildUpstreamHandoffBlock(this.deps, task.id);
          const prompt = buildTaskStartPrompt(task, isImmediate ? "immediate" : "dependencies");
          const untrustedBlocks: Array<{ readonly source: string; readonly content: string }> = [
            { source: `task_trigger:${triggerKey}`, content: prompt.body },
          ];
          if (upstream) {
            untrustedBlocks.push({ source: `task_deps:${task.id}`, content: upstream });
          }
          const accepted = await this.deps.sessionHost.acceptMessage({
            threadId,
            text: prompt.text,
            authorLabel: prompt.authorLabel,
            untrustedBlocks,
            triggerSource: "worker_callback",
          });
          if (accepted.kind === "started") {
            const outcome = await accepted.outcome;
            if (outcome.status !== "completed") {
              throw new Error(`任务自动调度回合未完成（${outcome.status}${outcome.error ? `：${outcome.error}` : ""}）；保留待下轮重试。`);
            }
          }
          this.deps.notifications.publish({
            groupKey: triggerKey,
            kind: "stage_unlocked",
            source: `task:${task.id}`,
            title: isImmediate ? "任务已由系统调度启动" : "前置完成，任务已自动接力",
            detail: `已启动「${task.title}」。`,
            target: { page: "goals", ref: `task:${task.id}` },
          });
          await this.deps.tasks.completeTaskTriggerWake({
            taskId: task.id,
            triggerKey,
            now: nowIso,
            threadId,
          });
          woken += 1;
          this.deps.changes?.notify("goals");
        } finally {
          stopTaskHeartbeat?.();
          if (taskLease && this.deps.leaseCoordinator) {
            await this.deps.leaseCoordinator
              .releaseAfterCleanup({ leaseToken: taskLease.leaseToken, ownerKind: taskLease.ownerKind, ownerId: taskLease.ownerId }, true)
              .catch(() => undefined);
          }
          this.waking.delete(triggerKey);
        }
      } catch (error) {
        keptPending += 1;
        console.warn(
          `[Jinn TaskTrigger] ${task.id} kept pending_wake: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    return {
      scanned: pending.length,
      woken,
      rolledBack,
      keptPending,
    };
  }
}
