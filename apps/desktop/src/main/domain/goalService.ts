import { newId } from "@shared/ids";
import {
  applyGoalProgressReading,
  validateGoalProgressRecord,
  type GoalProgressActor,
  type GoalProgressReadingInput,
  type GoalProgressRecord,
  type GoalRecord,
  type GoalWorkingState,
  type GoalWorkingStatePatch,
  type GoalUpsertInput,
  type RhythmRecord,
} from "@shared/domain";
import { inboxSyncDedupeKey, intervalToCron, isRhythmInterval } from "@shared/sourceSchedule";
import { computeNextCronTime, isValidTimeZone } from "../scheduler/rhythmScheduler";
import type { JinnRepositories } from "../storage/repositories";
import type { DomainChanges } from "./domainChanges";

/** What a rhythm needs of the scheduler: to run one now or cancel a running one, as the person asks. */
export interface RhythmTrigger {
  triggerNow(rhythmId: string): Promise<void>;
  cancelRhythm?(rhythmId: string): Promise<boolean>;
  inflightIds?(): readonly string[];
}

export type GoalPatch = GoalUpsertInput;
export type RhythmPatch = Partial<RhythmRecord> & { readonly id?: string };

const CHARTER_FIELD_LABELS: Readonly<Record<"title" | "objective" | "successCriteria" | "boundaries", string>> = {
  title: "目标标题",
  objective: "目标说明",
  successCriteria: "衡量标准说明",
  boundaries: "边界与约束",
};

function progressDefinitionKey(progress: GoalProgressRecord | null | undefined): string {
  if (!progress) return "null";
  return JSON.stringify({
    spec: progress.spec,
    startDate: progress.startDate ?? null,
    deadline: progress.deadline ?? null,
  });
}

/** What the source card may say about its one action rhythm; everything else is derived here. */
export interface ActionRhythmInput {
  readonly sourceId: string;
  readonly sourceName: string;
  readonly intervalMinutes: 5 | 15 | 30 | 60 | 180;
  readonly enabled: boolean;
  readonly maxResults?: number;
}

/** Pure Tick schedule bound to one Task (`targetRef = 'task:<id>'`), mirrors `ActionRhythmInput`. */
export interface TaskScheduleRhythmInput {
  readonly taskId: string;
  readonly taskTitle: string;
  readonly goalId?: string | null;
  readonly enabled: boolean;
  readonly runOnce: boolean;
  readonly runAt?: string | null;
  readonly cronExpr?: string | null;
  readonly timezone?: string | null;
}

export function taskScheduleDedupeKey(taskId: string): string {
  return `task_schedule:${taskId}`;
}

const ACTION_RHYTHM_MANAGED = "系统任务只能在收件箱的来源卡片里管理。";

function normalizeIso(value: string, fallback: Date): string {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : fallback.toISOString();
}

const BAD_CRON = (cronExpr: string): Error =>
  new Error(`无效的 Cron 表达式：'${cronExpr}'。请提供标准 5 段格式，例如 '0 9 * * *'。`);

const BAD_TIMEZONE = (tz: string): Error =>
  new Error(`无效的 IANA 时区名称：'${tz}'。请提供标准时区名（如 'Asia/Shanghai'、'America/New_York'、'UTC'），或留空以沿用系统时区。`);

/**
 * Goals and their rhythms: the one way in from the page, the settings and the model's tools. Fields
 * left out of a patch keep their values — the page sends what the person edited, never the run state
 * it read when the dialog opened — and every write here is told to the pages. (The scheduler writes
 * the run state of a rhythm itself after a run, and tells of it the same way.)
 */
export class GoalService {
  /** One in-flight action write per source; the next waits, so a plan is never created twice. */
  private readonly actionWrites = new Map<string, Promise<unknown>>();

  constructor(
    private readonly repos: JinnRepositories,
    private readonly changes: DomainChanges,
    private readonly now: () => Date = () => new Date(),
  ) {}

  listGoals(): Promise<readonly GoalRecord[]> {
    return this.repos.listGoals();
  }

  getGoal(id: string): Promise<GoalRecord | null> {
    return this.repos.getGoal(id);
  }

  async writeRoomConclusion(goal:GoalRecord,input:{digest:string;field:"objective"|"successCriteria"|"boundaries";text:string;append:boolean}):Promise<void>{
    await this.repos.mergeCharter(goal.id,input.digest,input.field,input.text,input.append);
    this.changes.notify("goals");
  }

  async upsertGoal(patch: GoalPatch, writer: "owner" | "agent" | "unknown" = "unknown"): Promise<GoalRecord> {
    const existing = patch.id ? await this.repos.getGoal(patch.id) : null;
    if (patch.expectedUpdatedAt !== undefined && patch.expectedUpdatedAt !== existing?.updatedAt) {
      throw new Error("目标已更新。请保留草稿，重新打开目标核对新内容后再保存。此次没有覆盖已有记录。");
    }
    const nextStatus = patch.status ?? existing?.status ?? "active";

    // Sovereignty gates: long-term Goal closure and Owner-authored charter/target definitions
    // belong exclusively to the Owner; Agents report readings via `recordGoalProgress`.
    if (writer === "agent") {
      if (
        (patch.status === "achieved" || patch.status === "archived") &&
        existing?.status !== patch.status
      ) {
        throw new Error(
          "长期目标的结项（achieved）或归档（archived）只能由 Owner 在「目标与定时任务」页确认。若指标已达标，请先用 record_progress 记录最新进度并向 Owner 汇报达成证据；原目标未改动。",
        );
      }
      if (existing) {
        for (const field of ["title", "objective", "successCriteria", "boundaries"] as const) {
          if (
            patch[field] !== undefined &&
            patch[field] !== existing[field] &&
            existing.definitionSources?.[field] === "owner"
          ) {
            throw new Error(
              `目标的「${CHARTER_FIELD_LABELS[field]}」由 Owner 亲自设定，Agent 不能直接覆写；如需调整请向 Owner 提出建议。原目标未改动。`,
            );
          }
        }
      }
    }

    let nextProgress: GoalProgressRecord | null = existing?.progress ?? null;
    if (patch.progress !== undefined) {
      const progressActor: GoalProgressActor = writer === "agent" ? "agent" : "owner";
      if (patch.progress === null) {
        nextProgress = null;
      } else {
        const preservedHistory =
          patch.progress.history !== undefined
            ? patch.progress.history
            : existing?.progress?.spec.kind === patch.progress.spec.kind
              ? existing.progress.history
              : undefined;
        nextProgress = validateGoalProgressRecord(
          {
            spec: patch.progress.spec,
            startDate: patch.progress.startDate,
            deadline: patch.progress.deadline,
            ...(preservedHistory !== undefined ? { history: preservedHistory } : {}),
          },
          progressActor,
          this.now(),
        );
      }
      const progressChanged = progressDefinitionKey(nextProgress) !== progressDefinitionKey(existing?.progress);
      if (writer === "agent" && existing && progressChanged && existing.definitionSources?.progress === "owner") {
        throw new Error(
          "目标的进度衡量标准由 Owner 设定，Agent 不能直接修改衡量定义；如需更新当前读数，请调用 record_progress。原目标未改动。",
        );
      }
    }

    const definitionSources = { ...existing?.definitionSources };
    for (const field of ["title", "objective", "successCriteria", "boundaries"] as const) {
      if (patch[field] !== undefined && patch[field] !== existing?.[field]) definitionSources[field] = writer;
    }
    if (
      patch.progress !== undefined &&
      progressDefinitionKey(nextProgress) !== progressDefinitionKey(existing?.progress)
    ) {
      definitionSources.progress = writer;
    }

    const saved = await this.repos.upsertGoal({
      id: patch.id ?? existing?.id ?? newId("goal"),
      title: patch.title ?? existing?.title ?? "未命名目标",
      objective: patch.objective ?? existing?.objective ?? "",
      successCriteria: patch.successCriteria ?? existing?.successCriteria ?? "",
      boundaries: patch.boundaries ?? existing?.boundaries ?? "",
      stage: patch.stage ?? existing?.stage ?? "",
      status: nextStatus,
      workspacePath: patch.workspacePath !== undefined ? patch.workspacePath : (existing?.workspacePath ?? null),
      threadId: patch.threadId !== undefined ? patch.threadId : (existing?.threadId ?? ""),
      assets: patch.assets ?? existing?.assets ?? [],
      definitionSources,
      progress: nextProgress,
      workingState: patch.workingState !== undefined ? patch.workingState : (existing?.workingState ?? null),
    }, existing);
    // Bind newly created or explicitly re-associated goals onto an unbound thread so subsequent turns
    // immediately inherit goal context, without silently overwriting a thread's existing goal (11).
    const threadId = saved.threadId.trim();
    const shouldBindThread =
      threadId.length > 0 && (!existing || (patch.threadId !== undefined && patch.threadId.trim() !== existing.threadId.trim()));
    if (shouldBindThread) {
      const thread = await this.repos.getThread(threadId);
      if (thread && !thread.goalId) {
        await this.repos.upsertThread({
          ...thread,
          goalId: saved.id,
          updatedAt: this.now().toISOString(),
        });
      }
    }
    // When a goal is closed (`achieved` or `archived`), pause bound conversational rhythms so
    // background schedules do not keep waking agents for an already-closed goal.
    if (
      (nextStatus === "achieved" || nextStatus === "archived") &&
      existing?.status !== nextStatus
    ) {
      const rhythms = await this.repos.listRhythms();
      let pausedAny = false;
      for (const rhythm of rhythms) {
        if (rhythm.goalId === saved.id && !rhythm.action && !rhythm.actionInvalid && rhythm.enabled) {
          await this.repos.updateRhythmRunState(rhythm.id, { enabled: false, nextRunAt: null });
          pausedAny = true;
        }
      }
      if (pausedAny) this.changes.notify("rhythms");
    }
    this.changes.notify("goals");
    return saved;
  }

  async updateGoalWorkingState(goalId: string, patch: GoalWorkingStatePatch, options?: { readonly expectedUpdatedAt?: string }): Promise<GoalRecord> {
    const id = goalId.trim();
    if (!id) throw new Error("更新目标工作状态需要准确的目标 id。");
    const existing = await this.repos.getGoal(id);
    if (!existing) throw new Error(`未找到目标「${id}」；工作状态未更新。`);
    if (options?.expectedUpdatedAt !== undefined && options.expectedUpdatedAt !== existing.updatedAt) {
      throw new Error("目标已更新，请重新读取后再修改工作状态。");
    }
    const laneMap = new Map((existing.workingState?.lanes ?? []).map((lane) => [lane.id, lane]));
    for (const laneId of patch.removeLaneIds ?? []) laneMap.delete(laneId);
    for (const lane of patch.lanes ?? []) laneMap.set(lane.id, { ...lane, updatedAt: normalizeIso(lane.updatedAt ?? "", this.now()) });
    const blockerMap = new Map((existing.workingState?.blockers ?? []).map((blocker) => [blocker.id, blocker]));
    for (const blockerId of patch.removeBlockerIds ?? []) blockerMap.delete(blockerId);
    for (const blocker of patch.blockers ?? []) {
      const existingBlocker = blockerMap.get(blocker.id);
      const unchanged = existingBlocker && existingBlocker.summary === blocker.summary &&
        existingBlocker.ownerAction === blocker.ownerAction && existingBlocker.severity === blocker.severity;
      blockerMap.set(blocker.id, {
        ...blocker,
        raisedAt: unchanged && existingBlocker ? existingBlocker.raisedAt : this.now().toISOString(),
      });
    }
    const lanes = [...laneMap.values()];
    const blockers = [...blockerMap.values()];
    if (lanes.length > 8 || blockers.length > 8) throw new Error("工作泳道与阻塞项各最多保留 8 项；没有写入。");
    for (const lane of lanes) {
      if (!lane.id.trim() || !lane.title.trim() || !lane.hypothesis.trim()) throw new Error("工作泳道必须包含 id、标题和假设说明；没有写入。");
      if (lane.status === "falsified" && !lane.falsifiedReason?.trim()) throw new Error("已证伪的工作泳道必须记录原因；没有写入。");
    }
    for (const blocker of blockers) {
      if (!blocker.id.trim() || !blocker.summary.trim() || !blocker.ownerAction.trim()) throw new Error("阻塞项必须包含 id、摘要和本人解锁动作；没有写入。");
    }
    const previous = existing.workingState;
    const state: GoalWorkingState = {
      schemaVersion: 1,
      lanes,
      blockers,
      lastRunOutcome: patch.lastRunOutcome !== undefined ? patch.lastRunOutcome : (previous?.lastRunOutcome ?? null),
      consecutiveNoProgressRuns: patch.consecutiveNoProgressRuns ?? previous?.consecutiveNoProgressRuns ?? 0,
      updatedAt: this.now().toISOString(),
    };
    if (!Number.isSafeInteger(state.consecutiveNoProgressRuns) || state.consecutiveNoProgressRuns < 0) throw new Error("连续未推进次数无效；没有写入。");
    if (state.lastRunOutcome && (!state.lastRunOutcome.runId.trim() || !state.lastRunOutcome.summary.trim())) throw new Error("最近运行结果必须包含 id 和简要说明；没有写入。");
    const saved = await this.repos.upsertGoal({ ...existing, workingState: state }, existing);
    this.changes.notify("goals");
    return saved;
  }

  async recordGoalRunOutcome(goalId: string, outcome: NonNullable<GoalWorkingState["lastRunOutcome"]>): Promise<GoalRecord> {
    const normalized = { ...outcome, at: normalizeIso(outcome.at, this.now()) };
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const existing = await this.repos.getGoal(goalId);
      if (!existing) throw new Error(`未找到目标「${goalId}」；运行结果未记录。`);
      try {
        return await this.updateGoalWorkingState(goalId, {
          lastRunOutcome: normalized,
          consecutiveNoProgressRuns: outcome.verdict === "no_progress" ? (existing.workingState?.consecutiveNoProgressRuns ?? 0) + 1 : 0,
        }, { expectedUpdatedAt: existing.updatedAt });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const conflict = message.includes("目标已更新") || message.includes("目标有新变化");
        if (!conflict || attempt === 2) throw error;
      }
    }
    throw new Error("目标运行结果更新冲突，已达到重试上限；请重新读取状态。");
  }

  /**
   * Records a single progress reading (`set` or `delta`) on a measurable Goal without touching
   * its target definition, owner sovereignty markers, closing status, or bound rhythms.
   */
  async recordGoalProgress(
    goalId: string,
    input: GoalProgressReadingInput,
    actor: GoalProgressActor,
  ): Promise<GoalRecord> {
    const id = goalId.trim();
    if (!id) throw new Error("记录目标进度需要准确的目标 id；未修改数据。");
    const existing = await this.repos.getGoal(id);
    if (!existing) throw new Error(`未找到目标「${id}」；未记录进度。`);
    if (existing.status === "archived") {
      throw new Error(`目标「${existing.title}」已归档，无法继续记录进度。`);
    }
    if (!existing.progress) {
      throw new Error(
        `目标「${existing.title}」尚未配置可量化的进度指标（金额/数量/时长）；请先在目标设置中配置衡量方式，或通过推进关联任务更新进度。`,
      );
    }
    const nextProgress = applyGoalProgressReading(existing.progress, input, actor, this.now());
    const saved = await this.repos.upsertGoal({
      id: existing.id,
      title: existing.title,
      objective: existing.objective,
      successCriteria: existing.successCriteria,
      boundaries: existing.boundaries,
      stage: existing.stage,
      status: existing.status,
      workspacePath: existing.workspacePath,
      threadId: existing.threadId,
      assets: existing.assets,
      definitionSources: existing.definitionSources,
      progress: nextProgress,
      workingState: existing.workingState ?? null,
    }, existing);
    this.changes.notify("goals");
    return saved;
  }

  /** Gone for good, with its rhythms let loose of it (they stay, bound to nothing). */
  async deleteGoal(goalId: string): Promise<boolean> {
    const deleted = await this.repos.deleteGoal(goalId);
    if (deleted) {
      await this.repos.deleteRhythmsByTargetRef(`goal:${goalId}`);
      this.changes.notify("goals");
      this.changes.notify("rhythms");
    }
    return deleted;
  }

  listRhythms(): Promise<readonly RhythmRecord[]> {
    return this.repos.listRhythms();
  }

  async upsertRhythm(patch: RhythmPatch, requireExisting = false): Promise<RhythmRecord> {
    // Action rhythms are written by the source card alone; a boolean flag cannot prove a caller.
    if ("action" in patch || "actionInvalid" in patch) throw new Error(ACTION_RHYTHM_MANAGED);
    const normalizedGoalId =
      patch.goalId === undefined
        ? undefined
        : typeof patch.goalId === "string" && patch.goalId.trim()
          ? patch.goalId.trim()
          : null;
    if (normalizedGoalId) {
      const targetGoal = await this.repos.getGoal(normalizedGoalId);
      if (!targetGoal) {
        throw new Error(`指定的目标「${normalizedGoalId}」不存在；未保存定时任务。请先查询有效目标 id，或留空取消绑定。`);
      }
    }
    const id = patch.id ?? newId("rhy");
    const saved = await this.repos.editRhythm(id, patch.dedupeKey, existing => {
      if(requireExisting&&patch.id&&!existing)throw Error("指定定时任务不存在；没有创建新任务。请重新查询。");
      if (existing && (existing.action || existing.actionInvalid)) throw new Error(ACTION_RHYTHM_MANAGED);
      const partnerId = patch.partnerId !== undefined ? patch.partnerId : (existing?.partnerId ?? "boss");
      if (!partnerId || partnerId.trim() === "") throw new Error("对话型定时任务必须绑定一个伙伴。");
      const targetRef =
        patch.targetRef !== undefined
          ? (patch.targetRef?.trim() || null)
          : (existing?.targetRef ?? null);
      const runOnce = patch.runOnce !== undefined ? patch.runOnce === true : (existing?.runOnce === true);
      const rawTz = patch.timezone !== undefined ? patch.timezone : (existing?.timezone ?? null);
      const timezone = rawTz && rawTz.trim() ? rawTz.trim() : null;
      if (timezone !== null && !isValidTimeZone(timezone)) throw BAD_TIMEZONE(timezone);
      const runAt = runOnce
        ? (patch.runAt !== undefined ? (patch.runAt?.trim() || null) : (existing?.runAt ?? null))
        : null;
      let cronExpr = runOnce ? "" : (patch.cronExpr ?? existing?.cronExpr ?? "0 9 * * *").trim();
      let computedNext: string | null = null;
      if (runOnce) {
        if (!runAt || !Number.isFinite(Date.parse(runAt))) {
          throw new Error("一次性定时触发需要有效的执行时间；未保存。");
        }
        computedNext = new Date(runAt).toISOString();
        cronExpr = "";
      } else {
        const nextDate = computeNextCronTime(cronExpr, this.now(), timezone);
        if (!nextDate) throw BAD_CRON(cronExpr);
        computedNext = nextDate.toISOString();
      }
      const enabled = patch.enabled ?? existing?.enabled ?? true;
      const scheduleChanged =
        !existing ||
        existing.runOnce !== runOnce ||
        (existing.runAt ?? null) !== runAt ||
        existing.cronExpr !== cronExpr ||
        (existing.timezone ?? null) !== timezone;
      const reenabled = enabled && existing !== null && !existing.enabled;
      const dedupeKey = (patch.dedupeKey ?? existing?.dedupeKey ?? id).trim() || id;
      const rawTimeout = patch.timeoutMinutes !== undefined ? patch.timeoutMinutes : (existing?.timeoutMinutes ?? null);
      const timeoutMinutes = typeof rawTimeout === "number" && Number.isFinite(rawTimeout) && rawTimeout > 0
        ? Math.min(240, Math.floor(rawTimeout)) : null;
      const rawSessionMode = patch.sessionMode !== undefined ? patch.sessionMode : (existing?.sessionMode ?? null);
      const sessionMode =
        rawSessionMode === "dedicated" || rawSessionMode === "fresh" || rawSessionMode === "goal"
          ? rawSessionMode
          : null;
      const goalId = normalizedGoalId !== undefined ? normalizedGoalId : (existing?.goalId ?? null);
      // Target-bound ticks (`task:` / `goal:`) hold zero duplicated business prompt; legacy rows keep theirs.
      // A schedule that serves a goal keeps no words of its own unless some were written: its run is asked
      // for the goal's next step where the run starts, not by words stored here.
      const defaultPrompt = targetRef || goalId ? "" : "巡检当前目标与收件箱进展，有实质变化再汇报。";
      return {
        id,
        goalId,
        partnerId,
        title: patch.title ?? existing?.title ?? "定时触发",
        cronExpr,
        prompt: patch.prompt !== undefined ? patch.prompt : (existing?.prompt ?? defaultPrompt),
        enabled,
        // A configuration patch cannot replace scheduler-owned historical receipts.
        lastRunAt: existing?.lastRunAt ?? null,
        lastCompletedAt: existing?.lastCompletedAt ?? null,
        nextRunAt: enabled ? (scheduleChanged || reenabled || !existing?.nextRunAt ? computedNext : existing.nextRunAt) : null,
        consecutiveFailures: reenabled ? 0 : (existing?.consecutiveFailures ?? 0),
        lastError: existing?.lastError ?? null,
        dedupeKey,
        timezone,
        timeoutMinutes,
        model: patch.model !== undefined ? patch.model : (existing?.model ?? null),
        runningSince: existing?.runningSince ?? null,
        lastStatus: existing?.lastStatus ?? null,
        lastThreadId: existing?.lastThreadId ?? null,
        sessionMode,
        targetRef,
        runOnce,
        runAt,
      };
    });
    this.changes.notify("rhythms");
    return saved;
  }

  /**
   * The one writer of action rhythms, called by the source card's service alone. Everything an
   * action rhythm is — partner, prompt, cron, title, timeout — is derived here, so no caller can
   * write a row that runs as something else.
   */
  async upsertActionRhythm(input: ActionRhythmInput): Promise<RhythmRecord> {
    const sourceId = input.sourceId.trim();
    if (!sourceId) throw new Error("来源 id 不能为空。");
    if (!isRhythmInterval(input.intervalMinutes)) {
      throw new Error("自动同步间隔只能是 5/15/30/60/180 分钟。");
    }
    if (input.maxResults !== undefined && (!Number.isInteger(input.maxResults) || input.maxResults <= 0)) {
      throw new Error("单次拉取上限必须是正整数。");
    }
    const dedupeKey = inboxSyncDedupeKey(sourceId);
    return this.serializeActionWrite(dedupeKey, () => this.writeActionRhythm(input, sourceId, dedupeKey));
  }

  /** One write per source at a time: a second caller waits, then updates the row the first made. */
  private serializeActionWrite<T>(key: string, work: () => Promise<T>): Promise<T> {
    const previous = this.actionWrites.get(key) ?? Promise.resolve();
    const next = previous.then(work);
    const tail = next.then(
      () => undefined,
      () => undefined,
    );
    this.actionWrites.set(key, tail);
    void tail.finally(() => {
      if (this.actionWrites.get(key) === tail) this.actionWrites.delete(key);
    });
    return next;
  }

  private async writeActionRhythm(
    input: ActionRhythmInput,
    sourceId: string,
    dedupeKey: string,
  ): Promise<RhythmRecord> {
    const saved = await this.repos.upsertActionRhythmRow(dedupeKey, (existing) => {
      if (existing && !existing.action && !existing.actionInvalid) {
        throw new Error("这个来源的定时键已被另一条定时任务占用；请先删除那条任务。");
      }
      const cronExpr = intervalToCron(input.intervalMinutes);
      const nextDate = input.enabled ? computeNextCronTime(cronExpr, this.now(), null) : null;
      if (input.enabled && !nextDate) {
        throw new Error(`无法为间隔 ${input.intervalMinutes} 分钟计算下次运行时间。`);
      }
      const reenabled = input.enabled && existing !== null && !existing.enabled;
      return {
        id: existing?.id ?? newId("rhy"),
        goalId: null,
        partnerId: null,
        title: `同步 ${input.sourceName.trim() || sourceId} 到收件箱`,
        cronExpr,
        prompt: "",
        enabled: input.enabled,
        lastRunAt: existing?.lastRunAt ?? null,
        lastCompletedAt: existing?.lastCompletedAt ?? null,
        nextRunAt: nextDate ? nextDate.toISOString() : null,
        consecutiveFailures: reenabled ? 0 : (existing?.consecutiveFailures ?? 0),
        lastError: reenabled ? null : (existing?.lastError ?? null),
        dedupeKey,
        timezone: null,
        timeoutMinutes: 10,
        model: null,
        runningSince: existing?.runningSince ?? null,
        lastStatus: reenabled ? null : (existing?.lastStatus ?? null),
        lastThreadId: null,
        targetRef: `inbox_source:${sourceId}`,
        runOnce: false,
        runAt: null,
        action: {
          kind: "inbox_sync",
          sourceId,
          intervalMinutes: input.intervalMinutes,
          ...(input.maxResults !== undefined ? { maxResults: input.maxResults } : {}),
        },
      };
    });
    this.changes.notify("rhythms");
    return saved;
  }

  /**
   * Composes one Task with its single pure Tick trigger (`targetRef = 'task:<taskId>'`).
   * Timing lives strictly in `rhythms`; Task content lives strictly in `tasks` (zero prompt duplication).
   */
  async upsertTaskScheduleRhythm(input: TaskScheduleRhythmInput): Promise<RhythmRecord> {
    const taskId = input.taskId.trim();
    if (!taskId) throw new Error("任务编号不能为空；未设置定时触发。");
    const targetRef = `task:${taskId}`;
    const existing = await this.repos.findRhythmByTargetRef(targetRef);
    const saved = await this.upsertRhythm({
      ...(existing ? { id: existing.id } : {}),
      dedupeKey: taskScheduleDedupeKey(taskId),
      targetRef,
      goalId: input.goalId ?? null,
      partnerId: "boss",
      title: `定时触发：${input.taskTitle.trim() || taskId}`,
      prompt: "",
      enabled: input.enabled,
      runOnce: input.runOnce,
      runAt: input.runOnce ? (input.runAt ?? null) : null,
      cronExpr: input.runOnce ? "" : (input.cronExpr ?? "0 9 * * *"),
      timezone: input.timezone ?? null,
    });
    this.changes.notify("goals");
    return saved;
  }

  /** Removes the pure Tick trigger bound to one Task (the Task itself stays untouched). */
  async clearTaskScheduleRhythm(taskId: string): Promise<boolean> {
    const removed = await this.repos.deleteRhythmsByTargetRef(`task:${taskId.trim()}`);
    if (removed > 0) {
      this.changes.notify("rhythms");
      this.changes.notify("goals");
    }
    return removed > 0;
  }

  async deleteRhythm(rhythmId: string): Promise<boolean> {
    const deleted = await this.repos.deleteRhythm(rhythmId);
    if (deleted) {
      this.changes.notify("rhythms");
      this.changes.notify("goals");
    }
    return deleted;
  }

  async toggleRhythm(rhythmId: string, enabled: boolean): Promise<RhythmRecord> {
    const existing = await this.repos.getRhythm(rhythmId);
    if (!existing) throw new Error(`未找到定时任务 ${rhythmId}`);
    let nextIso: string | null = null;
    if (enabled) {
      if (existing.runOnce) {
        if (!existing.runAt || !Number.isFinite(Date.parse(existing.runAt))) {
          throw new Error("一次性触发缺少有效的执行时间，请编辑修正后再启用。");
        }
        nextIso = new Date(existing.runAt).toISOString();
      } else {
        const next = computeNextCronTime(existing.cronExpr, this.now(), existing.timezone);
        if (!next) {
          throw new Error(`无效的 Cron 表达式或时区：'${existing.cronExpr}' (${existing.timezone ?? "系统时区"})。请编辑修正后再启用。`);
        }
        nextIso = next.toISOString();
      }
    }
    const next = nextIso ? new Date(nextIso) : null;
    if (enabled && !next) {
      throw new Error(`无效的定时规则；请编辑修正后再启用。`);
    }
    // The scheduler's own run state is kept apart from what a page edits; a toggle is the scheduler's.
    await this.repos.updateRhythmRunState(
      rhythmId,
      enabled
        ? { enabled: true, nextRunAt: next!.toISOString(), ...(existing.enabled ? {} : { consecutiveFailures: 0 }) }
        : { enabled: false, nextRunAt: null },
    );
    const updated = await this.repos.getRhythm(rhythmId);
    if (!updated) throw new Error(`未找到定时任务 ${rhythmId}`);
    this.changes.notify("rhythms");
    return updated;
  }

  /** Runs a rhythm once now, outside its schedule. */
  triggerRhythmNow(rhythmId: string, trigger: RhythmTrigger): Promise<void> {
    return trigger.triggerNow(rhythmId);
  }

  /** Cancels a currently running rhythm. */
  cancelRhythm(rhythmId: string, trigger: RhythmTrigger): Promise<boolean> {
    return trigger.cancelRhythm ? trigger.cancelRhythm(rhythmId) : Promise.resolve(false);
  }
}
