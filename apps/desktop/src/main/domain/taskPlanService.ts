import { samePartnerSource } from "../partners/partnerSubjects";
import { createHash } from "node:crypto";
import { idToken, newId } from "@shared/ids";
import type {
  HostCollaborationSubject,
  HostTaskPlanInput,
  HostTaskPlanItemInput,
  HostTaskPlanResult,
  HostTaskRichDetail,
} from "@jinn/host-sdk";
import { parseResourceRef } from "@shared/resourceRefs";
import { computeNextCronTime } from "../scheduler/rhythmCron";
import type { GoalService } from "./goalService";
import type { TaskService } from "./taskService";

export interface TaskPlanDeps {
  readonly taskService: TaskService;
  readonly goalService: GoalService;
  readonly actor: HostCollaborationSubject;
  readonly partnerSubject?: (partnerId: string, role: string) => HostCollaborationSubject;
}

const MAX_PLAN_ITEMS = 30;

function digestOf(tag: string, value: unknown): string {
  return createHash("sha256").update(JSON.stringify({ tag, value })).digest("hex");
}

function validateSchedulePreflight(
  key: string,
  schedule: NonNullable<HostTaskPlanItemInput["schedule"]>,
): void {
  const runOnce = schedule.runOnce === true;
  if (runOnce) {
    const runAt = schedule.runAt?.trim() ?? "";
    if (!runAt || !Number.isFinite(Date.parse(runAt))) {
      throw new Error(`任务「${key}」的一次性定时缺少有效 ISO 时间 runAt；整个编排未写入。`);
    }
    return;
  }
  const cronExpr = schedule.cronExpr?.trim() ?? "";
  if (!cronExpr) {
    throw new Error(`任务「${key}」的循环定时缺少 cronExpr（或设置 runOnce=true + runAt）；整个编排未写入。`);
  }
  const next = computeNextCronTime(cronExpr, new Date(), schedule.timezone?.trim() || null);
  if (!next) {
    throw new Error(`任务「${key}」的定时表达式「${cronExpr}」无效；整个编排未写入。`);
  }
}

/**
 * Compiles and persists a multi-step task plan in ONE atomic call using caller-chosen local keys.
 *
 * Fail-closed preflight checks EVERYTHING before writing a single row:
 * - Unique local keys, valid parentKey hierarchy (acyclic), valid stage names
 * - Dependencies resolving to local keys OR existing real task IDs, with full cycle detection
 * - Valid `kind:target` inputRefs, valid enabled partners (with alias-bypass check), valid tick schedule
 *
 * Creation only persists durable state (`startMode='immediate'` -> `pending_wake`); the locked
 * 10-second resident system Task Tick picks up ready tasks without colliding with the current turn.
 */
export async function executeTaskPlan(
  deps: TaskPlanDeps,
  input: HostTaskPlanInput & { readonly threadId?: string | null },
): Promise<HostTaskPlanResult> {
  const items = input.tasks ?? [];
  if (!Array.isArray(items) || items.length === 0) {
    throw new Error("批量编排至少需要 1 条任务（tasks 不能为空）；未写入。");
  }
  if (items.length > MAX_PLAN_ITEMS) {
    throw new Error(`单次批量编排最多支持 ${MAX_PLAN_ITEMS} 条任务（当前 ${items.length} 条）；请拆分批次，未写入。`);
  }
  if (input.parentTaskId?.trim() && input.parent) {
    throw new Error("不能同时传 parentTaskId（挂载已有父任务）与 parent（新建父任务）；请二选一，未写入。");
  }

  // 1. Validate local keys & titles.
  const byKey = new Map<string, HostTaskPlanItemInput>();
  const keyOrder: string[] = [];
  for (const item of items) {
    const key = item.key?.trim();
    if (!key) throw new Error("批量编排中每条任务都必须有非空本地键 key；未写入。");
    if (byKey.has(key)) throw new Error(`批量编排存在重复本地键「${key}」；未写入。`);
    if (!item.title?.trim()) throw new Error(`任务「${key}」缺少标题 title；未写入。`);
    byKey.set(key, { ...item, key });
    keyOrder.push(key);
  }

  // 2. Validate existing parentTaskId (if provided) and collect declared stage names.
  const existingParentId = input.parentTaskId?.trim() || null;
  const existingParent = existingParentId ? await deps.taskService.getTask(existingParentId) : null;
  if (existingParentId && !existingParent) {
    throw new Error(`指定的父任务 ${existingParentId} 不存在；整个编排未写入。`);
  }
  if (input.parent && !input.parent.title?.trim()) {
    throw new Error("新建父任务 parent 缺少标题 title；整个编排未写入。");
  }

  const declaredStages: string[] = [];
  const stageNameSet = new Set<string>();
  for (const existingStage of existingParent?.stages?.items ?? []) {
    stageNameSet.add(existingStage.label);
  }
  const requestedStageLabels = [
    ...(input.parent?.stages ?? []),
    ...(input.stages ?? []),
  ];
  for (const rawLabel of requestedStageLabels) {
    const label = rawLabel.trim();
    if (!label) throw new Error("阶段名称不能为空；整个编排未写入。");
    if (!stageNameSet.has(label)) {
      stageNameSet.add(label);
      declaredStages.push(label);
    }
  }
  if (declaredStages.length > 0 && !existingParentId && !input.parent) {
    throw new Error("传入了阶段列表 stages，但未指定 parent 或 parentTaskId；整个编排未写入。");
  }

  // 3. Validate parentKey links (no missing target, no cycle) & stage assignments.
  for (const key of keyOrder) {
    const item = byKey.get(key)!;
    const parentKey = item.parentKey?.trim() || null;
    if (parentKey) {
      if (parentKey === key) throw new Error(`任务「${key}」不能以自己为 parentKey；整个编排未写入。`);
      if (!byKey.has(parentKey)) {
        throw new Error(`任务「${key}」的 parentKey「${parentKey}」不在本次编排中；整个编排未写入。`);
      }
      // Cycle check on parentKey chain.
      const seen = new Set<string>([key]);
      let cur: string | null = parentKey;
      while (cur) {
        if (seen.has(cur)) throw new Error(`parentKey 关系形成循环（涉及「${key}」）；整个编排未写入。`);
        seen.add(cur);
        cur = byKey.get(cur)?.parentKey?.trim() || null;
      }
    }
    const stageLabel = item.stage?.trim() || null;
    if (stageLabel) {
      if (parentKey) {
        throw new Error(`任务「${key}」同时指定了 parentKey 与 stage；只有直接挂在父任务下的子任务才能指定父任务阶段，整个编排未写入。`);
      }
      if (!existingParentId && !input.parent) {
        throw new Error(`任务「${key}」指定了阶段「${stageLabel}」，但编排未提供 parent 或 parentTaskId；整个编排未写入。`);
      }
      if (!stageNameSet.has(stageLabel)) {
        throw new Error(`任务「${key}」引用的阶段「${stageLabel}」未在父任务阶段列表中定义；整个编排未写入。`);
      }
    }
  }

  // 4. Validate dependencies (local keys OR existing task IDs) + full cycle detection.
  const depEdgesByKey = new Map<string, string[]>();
  const existingDepIdsToCheck = new Set<string>();
  for (const key of keyOrder) {
    const item = byKey.get(key)!;
    const resolvedRefs: string[] = [];
    const seen = new Set<string>();
    for (const rawDep of item.dependsOn ?? []) {
      const ref = rawDep.trim();
      if (!ref || seen.has(ref)) continue;
      if (ref === key) throw new Error(`任务「${key}」不能依赖自己；整个编排未写入。`);
      seen.add(ref);
      resolvedRefs.push(ref);
      if (!byKey.has(ref)) existingDepIdsToCheck.add(ref);
    }
    depEdgesByKey.set(key, resolvedRefs);
  }
  for (const existingId of existingDepIdsToCheck) {
    const exists = await deps.taskService.getTask(existingId);
    if (!exists) {
      throw new Error(`前置依赖「${existingId}」既不是本次编排的本地键，也不是已存在的任务编号；整个编排未写入。`);
    }
  }
  // DFS cycle detection over local dependency graph.
  const visitState = new Map<string, "visiting" | "done">();
  const dfsLocalDeps = (key: string): void => {
    visitState.set(key, "visiting");
    for (const dep of depEdgesByKey.get(key) ?? []) {
      if (!byKey.has(dep)) continue;
      const st = visitState.get(dep);
      if (st === "visiting") {
        throw new Error(`任务依赖存在循环（涉及「${key}」→「${dep}」）；整个编排未写入。`);
      }
      if (st !== "done") dfsLocalDeps(dep);
    }
    visitState.set(key, "done");
  };
  for (const key of keyOrder) {
    if (!visitState.has(key)) dfsLocalDeps(key);
  }

  // 5. Validate inputRefs, collaboration subjects (existence + enabled + non-alias), and schedules.
  const resolvedCollabs = new Map<
    string,
    {
      readonly executor: HostCollaborationSubject;
      readonly reviewer: HostCollaborationSubject | null;
      readonly criteria: readonly { readonly id: string; readonly text: string }[];
      readonly startNow: boolean;
      readonly reworkLimit?: number;
    }
  >();
  for (const key of keyOrder) {
    const item = byKey.get(key)!;
    for (const entry of item.inputRefs ?? []) {
      if (!parseResourceRef(entry.ref?.trim() ?? "")) {
        throw new Error(`任务「${key}」的输入资料引用「${entry.ref}」不符合 kind:target 格式；整个编排未写入。`);
      }
    }
    if (item.collaboration) {
      if (!deps.partnerSubject) {
        throw new Error(`当前宿主未装配伙伴服务，无法为任务「${key}」安排协作；整个编排未写入。`);
      }
      const c = item.collaboration;
      const execId = c.executorPartnerId?.trim();
      if (!execId) throw new Error(`任务「${key}」的协作配置缺少执行伙伴 executorPartnerId；整个编排未写入。`);
      const executor = deps.partnerSubject(execId, "执行者");
      let reviewer: HostCollaborationSubject | null;
      if (c.reviewFree === true) {
        reviewer = null;
      } else if (c.reviewerIsUser === true) {
        reviewer = { kind: "user", id: "owner", displayName: "Owner" };
      } else if (c.reviewerPartnerId?.trim()) {
        reviewer = deps.partnerSubject(c.reviewerPartnerId.trim(), "验收者");
        if (reviewer.id === executor.id) {
          throw new Error(`任务「${key}」的执行者与验收者不能是同一伙伴（${executor.displayName}）；整个编排未写入。`);
        }
        if (
          executor.sourceFingerprint &&
          reviewer.sourceFingerprint &&
          samePartnerSource(executor.sourceFingerprint, reviewer.sourceFingerprint)
        ) {
          throw new Error(
            `任务「${key}」的执行者「${executor.displayName}」与验收者「${reviewer.displayName}」指向同一底层代理配置，别名不得绕过独立验收；整个编排未写入。`,
          );
        }
      } else {
        throw new Error(
          `任务「${key}」的协作配置须明确验收方式：指定 reviewerPartnerId、设置 reviewerIsUser=true，或显式设置 reviewFree=true（免验收）；整个编排未写入。`,
        );
      }
      const criteria = (c.criteria ?? [])
        .map((crit, idx) => ({ id: crit.id?.trim() || `crit-${idx + 1}`, text: crit.text?.trim() ?? "" }))
        .filter((crit) => crit.text.length > 0);
      resolvedCollabs.set(key, {
        executor,
        reviewer,
        criteria,
        startNow: c.startNow === true,
        ...(c.reworkLimit !== undefined ? { reworkLimit: c.reworkLimit } : {}),
      });
    }
    if (item.schedule) {
      validateSchedulePreflight(key, item.schedule);
    }
  }

  // ---- Phase 2: All preflight checks passed; execute deterministically. ----
  const goalId = input.goalId !== undefined ? (input.goalId?.trim() || null) : (existingParent?.goalId ?? null);
  const threadId = input.threadId ?? null;

  // 1. Create parent task if requested, and add all requested stages in order.
  // Track every side effect created in Phase 2 so a mid-plan failure rolls back best-effort
  // instead of leaving orphaned tasks, stages, or Tick triggers behind.
  const createdTaskIds: string[] = [];
  const createdScheduleTaskIds: string[] = [];
  let rootParentId: string | null = existingParentId;
  let createdParentId: string | null = null;
  const createdStageIds: string[] = [];
  let parentFlowVersion = existingParent?.flowVersion ?? 1;
  const stageIds: Record<string, string> = {};
  for (const s of existingParent?.stages?.items ?? []) {
    stageIds[s.label] = s.id;
  }

  try {
    if (input.parent) {
      const createdParent = await deps.taskService.upsertTask(
        {
          goalId,
          threadId,
          title: input.parent.title.trim(),
          ...(input.parent.description !== undefined ? { description: input.parent.description } : {}),
          ...(input.parent.boundaries !== undefined ? { boundaries: input.parent.boundaries } : {}),
          ...(input.parent.acceptanceCriteria !== undefined ? { acceptanceCriteria: input.parent.acceptanceCriteria } : {}),
          ...(input.parent.priority !== undefined ? { priority: input.parent.priority } : {}),
          ...(input.parent.dueAt !== undefined ? { dueAt: input.parent.dueAt } : {}),
          startMode: "manual",
        },
        "agent",
      );
      rootParentId = createdParent.id;
      createdParentId = createdParent.id;
      parentFlowVersion = createdParent.flowVersion;
    }

    if (rootParentId && declaredStages.length > 0) {
      for (const label of declaredStages) {
        const res = await deps.taskService.updateTaskFlowStages({
          taskId: rootParentId,
          expectedFlowVersion: parentFlowVersion,
          operation: { kind: "add_stage", label },
        });
        parentFlowVersion = res.flowVersion;
        const added = res.stages.items.find((s) => s.label === label);
        if (added) {
          stageIds[label] = added.id;
          if (!createdParentId) createdStageIds.push(added.id);
        }
      }
    }

    // 2. Pre-allocate real IDs for every local key and sort topologically by parentKey (parents before children).
    const keyToId: Record<string, string> = {};
    for (const key of keyOrder) {
      keyToId[key] = newId("tsk");
    }

    const orderedForCreation: string[] = [];
    const emitted = new Set<string>();
    const emitKey = (key: string): void => {
      if (emitted.has(key)) return;
      const pk = byKey.get(key)?.parentKey?.trim();
      if (pk) emitKey(pk);
      emitted.add(key);
      orderedForCreation.push(key);
    };
    for (const key of keyOrder) emitKey(key);

    // 3. Create every task row first (without dependencies yet, so forward local keys always resolve).
    const createdRecords = new Map<string, Awaited<ReturnType<TaskService["upsertTask"]>>>();
    for (let index = 0; index < orderedForCreation.length; index += 1) {
      const key = orderedForCreation[index]!;
      const item = byKey.get(key)!;
      const realId = keyToId[key]!;
      const resolvedParentId = item.parentKey?.trim()
        ? keyToId[item.parentKey.trim()]!
        : rootParentId;
      const depRefs = depEdgesByKey.get(key) ?? [];
      const stagedExecutor = Boolean(item.stage?.trim() && item.collaboration?.executorPartnerId?.trim());
      const effectiveStartMode = item.startMode ?? (depRefs.length > 0 || stagedExecutor ? "on_dependencies" : "manual");
      const effectiveSortOrder = item.sortOrder !== undefined && Number.isFinite(item.sortOrder)
        ? item.sortOrder
        : (keyOrder.indexOf(key) + 1) * 1000;

      const saved = await deps.taskService.upsertTask(
        {
          id: realId,
          goalId,
          parentTaskId: resolvedParentId,
          threadId,
          title: item.title.trim(),
          ...(item.description !== undefined ? { description: item.description } : {}),
          ...(item.boundaries !== undefined ? { boundaries: item.boundaries } : {}),
          ...(item.acceptanceCriteria !== undefined ? { acceptanceCriteria: item.acceptanceCriteria } : {}),
          ...(item.priority !== undefined ? { priority: item.priority } : {}),
          sortOrder: effectiveSortOrder,
          startMode: effectiveStartMode,
          ...(item.executionCwd !== undefined ? { executionCwd: item.executionCwd } : {}),
          ...(item.dueAt !== undefined ? { dueAt: item.dueAt } : {}),
        },
        "agent",
      );
      createdTaskIds.push(saved.id);
      createdRecords.set(key, saved);

      // Attach to stage on root parent if specified.
      // Creating a child under `rootParentId` itself bumped the parent's flowVersion (+1), so read
      // the parent's current CAS version right before attaching the child to its stage.
      const stageLabel = item.stage?.trim();
      if (stageLabel && rootParentId && stageIds[stageLabel]) {
        const latestParent = await deps.taskService.getTask(rootParentId);
        const moved = await deps.taskService.moveTaskToStage({
          taskId: realId,
          expectedFlowVersion: latestParent?.flowVersion ?? parentFlowVersion,
          toStepId: stageIds[stageLabel]!,
        });
        parentFlowVersion = moved.flowVersion;
      }

      // Attach structured input refs if specified.
      if (item.inputRefs && item.inputRefs.length > 0) {
        const latest = await deps.taskService.getTask(realId);
        await deps.taskService.updateTaskInputRefs({
          taskId: realId,
          expectedFlowVersion: latest?.flowVersion ?? saved.flowVersion,
          add: item.inputRefs.map((entry) => ({
            ref: entry.ref.trim(),
            ...(entry.label !== undefined ? { label: entry.label } : {}),
          })),
          addedBy: "agent",
          originThreadId: threadId,
        });
      }
    }

    // 4. Wire dependencies (all local keys now exist as real task IDs!), collaboration cards, and Tick schedules.
    const planBatchId = idToken();
    const results: Array<HostTaskPlanResult["tasks"][number]> = [];

    for (const key of keyOrder) {
      const item = byKey.get(key)!;
      const realId = keyToId[key]!;
      const resolvedDepIds = (depEdgesByKey.get(key) ?? []).map((ref) => keyToId[ref] ?? ref);

      if (resolvedDepIds.length > 0) {
        await deps.taskService.setTaskDependencies(realId, resolvedDepIds);
      }

      let collaborationArranged = false;
      const collabCfg = resolvedCollabs.get(key);
      if (collabCfg) {
        const arrangeOp = `plan-arrange:${planBatchId}:${key}`;
        await deps.taskService.arrangeCollaboration({
          taskId: realId,
          proposer: null,
          registeredBy: deps.actor,
          planner: deps.actor,
          executor: collabCfg.executor,
          reviewer: collabCfg.reviewer,
          criteria: { schemaVersion: 1, items: collabCfg.criteria },
          operationId: arrangeOp,
          requestDigest: digestOf("plan-arrange", { realId, key, collabCfg }),
          payload: { schemaVersion: 1, fields: { fromPlan: planBatchId } },
        });
        collaborationArranged = true;
        if (collabCfg.startNow) {
          const startOp = `plan-start:${planBatchId}:${key}`;
          await deps.taskService.startCollaboration({
            taskId: realId,
            actor: deps.actor,
            operationId: startOp,
            requestDigest: digestOf("plan-start", { realId, key }),
            payload: {
              schemaVersion: 1,
              fields: {
                ...(collabCfg.reworkLimit !== undefined ? { reworkLimit: collabCfg.reworkLimit } : {}),
              },
            },
          });
        }
      }

      let scheduleBound = false;
      if (item.schedule) {
        await deps.goalService.upsertTaskScheduleRhythm({
          taskId: realId,
          taskTitle: item.schedule.title?.trim() || item.title.trim(),
          goalId,
          enabled: true,
          runOnce: item.schedule.runOnce === true,
          runAt: item.schedule.runOnce === true ? (item.schedule.runAt?.trim() ?? null) : null,
          cronExpr: item.schedule.runOnce === true ? null : (item.schedule.cronExpr?.trim() ?? null),
          timezone: item.schedule.timezone?.trim() || null,
        });
        createdScheduleTaskIds.push(realId);
        scheduleBound = true;
      }

      const latest = (await deps.taskService.getTask(realId)) ?? createdRecords.get(key)!;
      results.push({
        key,
        id: realId,
        ref: `task:${realId}`,
        title: latest.title,
        parentTaskId: latest.parentTaskId,
        stage: item.stage?.trim() || null,
        status: latest.status,
        startMode: latest.startMode ?? "manual",
        triggerState: latest.triggerState ?? "idle",
        dependsOn: resolvedDepIds,
        collaborationArranged,
        scheduleBound,
      });
    }

    return {
      parentTaskId: rootParentId,
      stageIds,
      keyToId,
      tasks: results,
    };
  } catch (error) {
    // Best-effort reverse rollback of everything created by this plan call.
    for (const scheduledTaskId of [...createdScheduleTaskIds].reverse()) {
      await deps.goalService.clearTaskScheduleRhythm(scheduledTaskId).catch((cleanupError: unknown) => {
        console.warn(`[Jinn TaskPlan] rollback clear schedule failed for ${scheduledTaskId}: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`);
      });
    }
    for (const taskId of [...createdTaskIds].reverse()) {
      await deps.taskService.removeTask(taskId, { confirmed: true, cascadeChildren: true }).catch((cleanupError: unknown) => {
        console.warn(`[Jinn TaskPlan] rollback remove task failed for ${taskId}: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`);
      });
    }
    if (createdParentId) {
      await deps.taskService.removeTask(createdParentId, { confirmed: true, cascadeChildren: true }).catch((cleanupError: unknown) => {
        console.warn(`[Jinn TaskPlan] rollback remove parent failed for ${createdParentId}: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`);
      });
    } else if (existingParentId && createdStageIds.length > 0) {
      for (const stageId of [...createdStageIds].reverse()) {
        const latestParent = await deps.taskService.getTask(existingParentId).catch(() => null);
        if (!latestParent) break;
        await deps.taskService.updateTaskFlowStages({
          taskId: existingParentId,
          expectedFlowVersion: latestParent.flowVersion,
          operation: { kind: "remove_stage", stageId },
        }).catch((cleanupError: unknown) => {
          console.warn(`[Jinn TaskPlan] rollback remove stage failed for ${stageId}: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`);
        });
      }
    }
    throw error;
  }
}

/** Enriched read for `task_manage action=get` so the model sees dependencies, dependents, bound tick, and collaboration. */
export async function getTaskRichDetail(
  taskService: TaskService,
  taskId: string,
): Promise<HostTaskRichDetail | null> {
  const task = await taskService.getTask(taskId);
  if (!task) return null;
  const [dependencies, dependents, schedule, card] = await Promise.all([
    taskService.listDependenciesOf(taskId),
    taskService.listDependentsOf(taskId),
    taskService.getTaskScheduleSummary(taskId),
    taskService.repoCard(taskId),
  ]);
  return {
    task,
    dependencies: dependencies.map((d) => ({ id: d.id, title: d.title, status: d.status })),
    dependents: dependents.map((d) => ({ id: d.id, title: d.title, status: d.status })),
    schedule: schedule
      ? {
          rhythmId: schedule.rhythmId,
          enabled: schedule.enabled,
          runOnce: schedule.runOnce,
          runAt: schedule.runAt,
          cronExpr: schedule.cronExpr,
          timezone: schedule.timezone,
          nextRunAt: schedule.nextRunAt,
          lastRunAt: schedule.lastRunAt,
          lastStatus: schedule.lastStatus,
        }
      : null,
    collaboration: card
      ? {
          taskId: card.taskId,
          revision: card.revision,
          definitionVersion: card.definitionVersion,
          phase: card.phase,
          startedEventId: card.startedEventId,
          hold: card.hold,
          holdReason: card.holdReason,
          activeJobId: card.activeJobId,
          deliveryEventId: card.deliveryEventId,
          verdictEventId: card.verdictEventId,
          roles: card.roles,
          criteria: card.criteria.items,
          createdAt: card.createdAt,
          updatedAt: card.updatedAt,
        }
      : null,
  };
}
