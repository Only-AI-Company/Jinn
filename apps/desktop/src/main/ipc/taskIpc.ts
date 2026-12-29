import type { TaskUpsertInput } from "@shared/domain";
import type {
  ResourceLeaseReconcileDecision,
  ResourceLeaseView,
  TaskArrangeCollaborationInput,
  TaskChangeCollaborationInput,
  TaskCollaborationHistoryQuery,
  TaskCollaborationPauseInput,
  TaskCollaborationReconcileInput,
  TaskCollaborationResumeInput,
  TaskListFilter,
  TaskMoveToStageInput,
  TaskReassignCollaborationInput,
  TaskRemoveOptions,
  TaskScheduleSetInput,
  TaskSettleCollaborationInput,
  TaskStartCollaborationInput,
  TaskStartNowResult,
  TaskUpdateFlowStagesInput,
  TaskUpdateInputRefsInput,
  UserVerdictInput,
} from "@shared/taskIpc";
import type { CollaborationSubject, TaskScheduleSummary } from "@shared/domain";
import type { TaskWorkbenchService } from "../domain/taskWorkbenchService";
import type { TaskService } from "../domain/taskService";
import type { TrustedIpcHandle } from "./trustedHandle";

/**
 * Resolves a CHOSEN partner id into the REAL subject (id + source fingerprint) against the live
 * partner config. The renderer sends only the id; the identity a card records is host-derived
 * (V2.1 §5.2), so a client can never self-report a subject or fingerprint.
 */
export type PartnerSubjectResolver = (partnerId: string, role: string) => CollaborationSubject;

export interface TaskIpcDeps {
  readonly tasks: Pick<
    TaskService,
    | "listTasks"
    | "listTasksPage"
    | "upsertTask"
    | "getTaskDeleteImpact"
    | "removeTask"
    | "collaborationDetail"
    | "collaborationEventsPage"
    | "pauseCollaborationByUser"
    | "resumeCollaborationByUser"
    | "resolveCollaborationReconcileByUser"
    | "applyUserVerdictByUser"
    | "arrangeCollaborationByUser"
    | "startCollaborationByUser"
    | "changeCollaborationByUser"
    | "reassignCollaborationByUser"
    | "settleCollaborationByUser"
    | "updateTaskFlowStages"
    | "moveTaskToStage"
    | "updateTaskInputRefs"
    | "getTask"
    | "reorderTasks"
    | "moveTaskToTop"
    | "setTaskDependencies"
  >;
  /** Aggregated reads; absent only where no workbench host assembled one. */
  readonly workbench?: Pick<TaskWorkbenchService, "detail" | "listPartnerLiveStates">;
  /** Resolves real partner subjects for arrange/reassign; absent = those writes refuse. */
  readonly partnerSubject?: PartnerSubjectResolver;
  /** Immediate execution trigger (`▶ 立即执行` & `startMode === 'immediate'`, v21). */
  readonly startTaskNow?: (taskId: string) => Promise<TaskStartNowResult>;
  /** Pure Tick composition: binds/clears a `rhythms` trigger targeting `task:<id>` (v21). */
  readonly setTaskSchedule?: (taskId: string, input: TaskScheduleSetInput) => Promise<TaskScheduleSummary>;
  readonly clearTaskSchedule?: (taskId: string) => Promise<boolean>;
  /** Persistent workspace lease inspection & explicit owner reconciliation. */
  readonly resourceLeases?: {
    listActiveLeases(): Promise<readonly ResourceLeaseView[]>;
    resolveReconciliation(leaseToken: string, decision: ResourceLeaseReconcileDecision): Promise<ResourceLeaseView | null>;
  };
  readonly onLeaseResolved?: () => void;
}

/** Positive-integer optimistic lock or a clear refusal; the renderer keeps its draft either way. */
function requireRevision(value: unknown, what: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${what}缺少任务版本；未执行。`);
  }
  return value;
}

function requireOperationId(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error("缺少操作键；未执行。");
  }
  return value.trim();
}

/**
 * The renderer's one door to Tasks: thin, straight through the one service that writes them.
 * Reads are plain; writes are TRUSTED USER actions — the person's identity (and every partner
 * subject + fingerprint) is injected here, never taken from the renderer. Card writes carry the
 * revision the renderer saw (a stale one is the recoverable conflict error and keeps the draft)
 * and a fresh operation key (the same key replays; the same key with different content refuses).
 */
export function registerTaskIpcHandlers(deps: TaskIpcDeps, handle: TrustedIpcHandle): void {
  handle("jinn:tasks:list", (_event, filter?: TaskListFilter) => deps.tasks.listTasks(filter));
  handle("jinn:tasks:page", (_event, filter?: TaskListFilter) => deps.tasks.listTasksPage(filter));
  handle("jinn:tasks:upsert", (_event, input: TaskUpsertInput) => deps.tasks.upsertTask(input, "user"));
  handle("jinn:tasks:deleteImpact", (_event, taskId: string) => deps.tasks.getTaskDeleteImpact(taskId));
  handle("jinn:tasks:remove", (_event, taskId: string, options?: TaskRemoveOptions) =>
    deps.tasks.removeTask(taskId, options),
  );
  // Collaboration (C06b): reads are plain; writes are TRUSTED USER actions — the person's
  // identity is injected here, never taken from the renderer. Every write carries the card
  // revision the user saw; a stale one is refused with the recoverable conflict error.
  handle("jinn:tasks:collaboration", (_event, taskId: string) => deps.tasks.collaborationDetail(taskId));
  handle("jinn:tasks:collaborationHistory", (_event, taskId: string, query?: TaskCollaborationHistoryQuery) =>
    deps.tasks.collaborationEventsPage(taskId, query),
  );
  handle("jinn:tasks:pauseCollaboration", (_event, taskId: string, input: TaskCollaborationPauseInput) => {
    if (!input || typeof input.expectedRevision !== "number" || !input.operationId.trim()) {
      throw new Error("暂停缺少任务版本或操作键；未暂停。");
    }
    return deps.tasks.pauseCollaborationByUser({
      taskId,
      expectedRevision: input.expectedRevision,
      operationId: input.operationId.trim(),
      reason: input.reason,
    });
  });
  handle("jinn:tasks:resumeCollaboration", (_event, taskId: string, input: TaskCollaborationResumeInput) => {
    if (!input || typeof input.expectedRevision !== "number" || !input.operationId.trim()) {
      throw new Error("恢复缺少任务版本或操作键；未恢复。");
    }
    return deps.tasks.resumeCollaborationByUser({
      taskId,
      expectedRevision: input.expectedRevision,
      operationId: input.operationId.trim(),
    });
  });
  handle("jinn:tasks:resolveCollaborationReconcile", (_event, taskId: string, input: TaskCollaborationReconcileInput) => {
    if (!input || typeof input.expectedRevision !== "number" || !input.operationId.trim()) {
      throw new Error("核对解除缺少任务版本或操作键；未解除。");
    }
    return deps.tasks.resolveCollaborationReconcileByUser({
      taskId,
      expectedRevision: input.expectedRevision,
      operationId: input.operationId.trim(),
      ...(typeof input.reason === "string" ? { reason: input.reason } : {}),
    });
  });
  handle("jinn:tasks:listResourceLeases", async () => {
    if (!deps.resourceLeases) return [] as readonly ResourceLeaseView[];
    return deps.resourceLeases.listActiveLeases();
  });
  handle("jinn:tasks:resolveResourceLease", async (_event, leaseToken: string, decision: ResourceLeaseReconcileDecision) => {
    if (!deps.resourceLeases) throw new Error("资源租约服务暂不可用。");
    if (typeof leaseToken !== "string" || !leaseToken.trim()) {
      throw new Error("缺少租约令牌；未执行。");
    }
    if (decision !== "release" && decision !== "keep_blocked") {
      throw new Error("无效的租约核对决定；仅支持 release 或 keep_blocked。");
    }
    const resolved = await deps.resourceLeases.resolveReconciliation(leaseToken.trim(), decision);
    if (resolved && decision === "release") deps.onLeaseResolved?.();
    return resolved;
  });
  handle("jinn:tasks:applyUserVerdict", (_event, taskId: string, input: UserVerdictInput) => {
    if (!input || typeof input.expectedRevision !== "number" || !input.operationId.trim() || !Array.isArray(input.items)) {
      throw new Error("验收提交不完整；未写入。");
    }
    return deps.tasks.applyUserVerdictByUser({
      taskId,
      expectedRevision: input.expectedRevision,
      operationId: input.operationId.trim(),
      items: input.items,
    });
  });
  // V2.1 §5.2 card writes: the same lock + idempotency口径; arrange/reassign resolve partner
  // subjects host-side — a payload claiming an `actor` is ignored, never recorded.
  handle("jinn:tasks:arrangeCollaboration", (_event, taskId: string, input: TaskArrangeCollaborationInput) => {
    if (!deps.partnerSubject) throw new Error("伙伴服务暂不可用；无法安排协作。");
    if (!input || !input.operationId?.trim() || !input.executorPartnerId?.trim()) {
      throw new Error("安排协作缺少操作键或执行伙伴；未安排。");
    }
    if (input.reviewFree !== true && input.reviewerIsUser !== true && !input.reviewerPartnerId?.trim()) {
      throw new Error("安排协作需要验收者（选择伙伴、本人验收，或选择免验收）；未安排。");
    }
    return deps.tasks.arrangeCollaborationByUser({
      taskId,
      operationId: input.operationId.trim(),
      executor: deps.partnerSubject(input.executorPartnerId, "执行者"),
      reviewer: input.reviewFree === true
        ? null
        : input.reviewerIsUser === true
          ? { kind: "user", id: "owner", displayName: "Owner" }
          : deps.partnerSubject(input.reviewerPartnerId ?? "", "验收者"),
      ...(Array.isArray(input.criteria) ? { criteria: input.criteria } : {}),
    });
  });
  handle("jinn:tasks:startCollaboration", (_event, taskId: string, input: TaskStartCollaborationInput) => {
    if (!input) throw new Error("开始协作缺少参数；未开始。");
    return deps.tasks.startCollaborationByUser({
      taskId,
      expectedRevision: requireRevision(input.expectedRevision, "开始协作"),
      operationId: requireOperationId(input.operationId),
      ...(typeof input.reworkLimit === "number" ? { reworkLimit: input.reworkLimit } : {}),
    });
  });
  handle("jinn:tasks:changeCollaboration", (_event, taskId: string, input: TaskChangeCollaborationInput) => {
    if (!input) throw new Error("变更协作缺少参数；未变更。");
    return deps.tasks.changeCollaborationByUser({
      taskId,
      expectedRevision: requireRevision(input.expectedRevision, "变更协作"),
      operationId: requireOperationId(input.operationId),
      ...(Array.isArray(input.criteria) ? { criteria: input.criteria } : {}),
      ...(input.title !== undefined ? { title: input.title } : {}),
      ...(input.description !== undefined ? { description: input.description } : {}),
      ...(input.boundaries !== undefined ? { boundaries: input.boundaries } : {}),
    });
  });
  handle("jinn:tasks:reassignCollaboration", (_event, taskId: string, input: TaskReassignCollaborationInput) => {
    if (!deps.partnerSubject) throw new Error("伙伴服务暂不可用；无法改派。");
    if (!input) throw new Error("改派缺少参数；未改派。");
    const reviewerGiven = input.reviewFree !== undefined || input.reviewerIsUser !== undefined || input.reviewerPartnerId !== undefined;
    const reviewer: CollaborationSubject | null | undefined = !reviewerGiven
      ? undefined
      : input.reviewFree === true
        ? null
        : input.reviewerIsUser === true
          ? { kind: "user", id: "owner", displayName: "Owner" }
          : deps.partnerSubject(input.reviewerPartnerId ?? "", "验收者");
    return deps.tasks.reassignCollaborationByUser({
      taskId,
      expectedRevision: requireRevision(input.expectedRevision, "改派"),
      operationId: requireOperationId(input.operationId),
      ...(input.executorPartnerId !== undefined ? { executor: deps.partnerSubject(input.executorPartnerId, "执行者") } : {}),
      ...(reviewer !== undefined ? { reviewer } : {}),
    });
  });
  handle("jinn:tasks:settleCollaboration", (_event, taskId: string, input: TaskSettleCollaborationInput) => {
    if (!input) throw new Error("结算缺少参数；未结算。");
    return deps.tasks.settleCollaborationByUser({
      taskId,
      expectedRevision: requireRevision(input.expectedRevision, "结算"),
      operationId: requireOperationId(input.operationId),
      ...(typeof input.expectedFlowVersion === "number" ? { expectedFlowVersion: input.expectedFlowVersion } : {}),
      completedNote: typeof input.completedNote === "string" ? input.completedNote : "",
    });
  });
  // Stage + input writes (V2.1 §3.2/§4.2): validated shapes; the flow-version CAS and every
  // coordination guard live inside the repository's own write transaction.
  handle("jinn:tasks:updateFlowStages", (_event, input: TaskUpdateFlowStagesInput) => {
    if (!input || !input.taskId?.trim() || typeof input.expectedFlowVersion !== "number"
      || !Number.isSafeInteger(input.expectedFlowVersion) || input.expectedFlowVersion < 1
      || !input.operation || typeof input.operation.kind !== "string") {
      throw new Error("阶段变更参数不完整；阶段未改动。");
    }
    return deps.tasks.updateTaskFlowStages({
      taskId: input.taskId.trim(),
      expectedFlowVersion: input.expectedFlowVersion,
      operation: input.operation,
    });
  });
  handle("jinn:tasks:moveToStage", (_event, input: TaskMoveToStageInput) => {
    if (!input || !input.taskId?.trim() || typeof input.expectedFlowVersion !== "number"
      || !Number.isSafeInteger(input.expectedFlowVersion) || input.expectedFlowVersion < 1
      || !input.toStepId?.trim()) {
      throw new Error("阶段挂接参数不完整；挂接未改动。");
    }
    return deps.tasks.moveTaskToStage({
      taskId: input.taskId.trim(),
      expectedFlowVersion: input.expectedFlowVersion,
      toStepId: input.toStepId.trim(),
    });
  });
  handle("jinn:tasks:updateInputRefs", (_event, taskId: string, input: TaskUpdateInputRefsInput) => {
    if (!input || (input.add === undefined && input.removeRefs === undefined)) {
      throw new Error("输入资料变更缺少内容；未写入。");
    }
    if (!Number.isSafeInteger(input.expectedFlowVersion) || input.expectedFlowVersion < 1) {
      throw new Error("输入资料变更缺少有效的流程版本；未写入。");
    }
    return deps.tasks.updateTaskInputRefs({
      taskId,
      expectedFlowVersion: input.expectedFlowVersion,
      ...(Array.isArray(input.add) ? { add: input.add } : {}),
      ...(Array.isArray(input.removeRefs) ? { removeRefs: input.removeRefs } : {}),
      addedBy: "user",
      originThreadId: null,
    });
  });
  // Aggregated reads (V2.1 §5.2): one call per view; ref availability only, content stays behind
  // the resolver doors.
  handle("jinn:tasks:workbenchDetail", async (_event, taskId: string) => {
    if (!deps.workbench) throw new Error("工作台聚合读暂不可用。");
    return deps.workbench.detail(taskId);
  });
  handle("jinn:tasks:partnerLiveStates", async () => {
    if (!deps.workbench) throw new Error("工作台聚合读暂不可用。");
    return deps.workbench.listPartnerLiveStates();
  });
  // v21: manual execution order, peer dependencies, and immediate task execution trigger.
  handle("jinn:tasks:reorder", (_event, orderedIds: readonly string[]) => {
    if (!Array.isArray(orderedIds)) throw new Error("排序参数无效；任务顺序未改动。");
    return deps.tasks.reorderTasks(orderedIds);
  });
  handle("jinn:tasks:moveToTop", (_event, taskId: string) => {
    if (typeof taskId !== "string" || !taskId.trim()) throw new Error("缺少任务编号；任务顺序未改动。");
    return deps.tasks.moveTaskToTop(taskId.trim());
  });
  handle("jinn:tasks:setDependencies", (_event, taskId: string, dependsOnTaskIds: readonly string[]) => {
    if (typeof taskId !== "string" || !taskId.trim() || !Array.isArray(dependsOnTaskIds)) {
      throw new Error("前置依赖参数不完整；依赖未改动。");
    }
    return deps.tasks.setTaskDependencies(taskId.trim(), dependsOnTaskIds);
  });
  handle("jinn:tasks:startNow", (_event, taskId: string) => {
    if (!deps.startTaskNow) throw new Error("立即执行服务暂不可用。");
    if (typeof taskId !== "string" || !taskId.trim()) throw new Error("缺少任务编号；未启动。");
    return deps.startTaskNow(taskId.trim());
  });
  handle("jinn:tasks:setSchedule", (_event, taskId: string, input: TaskScheduleSetInput) => {
    if (!deps.setTaskSchedule) throw new Error("任务定时触发服务暂不可用。");
    if (typeof taskId !== "string" || !taskId.trim() || !input) {
      throw new Error("定时触发参数不完整；未保存。");
    }
    return deps.setTaskSchedule(taskId.trim(), input);
  });
  handle("jinn:tasks:clearSchedule", (_event, taskId: string) => {
    if (!deps.clearTaskSchedule) throw new Error("任务定时触发服务暂不可用。");
    if (typeof taskId !== "string" || !taskId.trim()) throw new Error("缺少任务编号；未清除。");
    return deps.clearTaskSchedule(taskId.trim());
  });
}
