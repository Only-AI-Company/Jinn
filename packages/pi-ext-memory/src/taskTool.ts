import { createHash } from "node:crypto";
import { defineTool, type ExtensionAPI, type ToolNamespace } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  getToolHostBridge,
  headOf,
  overTextBudget,
  wrapUntrustedExternalData,
  type HostTaskRecord,
  type HostTaskStatus,
} from "../../host-sdk/src/index";

const TASKS_NAMESPACE: ToolNamespace = {
  name: "tasks",
  aliases: ["任务", "工作台", "工作流", "编排", "task", "plan", "workflow"],
  description: "任务工作台：查询任务与协作状态、单任务更新与完成、多阶段工作流与并行编排、伙伴协作流转及删除",
};

const TASK_STATUSES: readonly HostTaskStatus[] = [
  "pending",
  "running",
  "waiting",
  "blocked",
  "done",
  "cancelled",
];

export { formatGoalContextSection } from "./goalContext";

const DETAIL_FIELDS = [
  "title",
  "description",
  "boundaries",
  "acceptanceCriteria",
  "progressSummary",
  "blockedReason",
  "nextAction",
  "completionNote",
] as const;
type DetailField = (typeof DETAIL_FIELDS)[number];

function taskSummary(task: HostTaskRecord) {
  return {
    id: task.id,
    ref: "task:" + task.id,
    goalId: task.goalId,
    parentTaskId: task.parentTaskId,
    threadId: task.threadId,
    title: headOf(task.title, 240),
    status: task.status,
    priority: task.priority,
    sortOrder: task.sortOrder ?? 0,
    startMode: task.startMode ?? "manual",
    triggerState: task.triggerState ?? "idle",
    updatedAt: task.updatedAt,
    progressPreview: headOf(task.progressSummary, 240),
    nextActionPreview: task.nextAction ? headOf(task.nextAction, 240) : null,
  };
}

function encoded(value: unknown): string {
  return wrapUntrustedExternalData("task-records", JSON.stringify(value));
}

function taskDetail(
  task: HostTaskRecord,
  params: { field?: DetailField; offset?: number; expectedUpdatedAt?: string } = {},
): string {
  const { field, expectedUpdatedAt } = params;
  const offset = params.offset ?? 0;
  if (expectedUpdatedAt && expectedUpdatedAt !== task.updatedAt) throw Error("任务已变化，请重新读取。");
  if (offset > 0 && (!field || !expectedUpdatedAt)) throw Error("继续读取需要 field 与 expectedUpdatedAt。");
  if (field) {
    const value = task[field] ?? "";
    const chars = Array.from(value);
    if (offset > chars.length || offset < 0 || !Number.isSafeInteger(offset)) throw Error("字段读取位置无效。");
    const end = Math.min(offset + 1500, chars.length);
    return encoded({
      id: task.id,
      field,
      updatedAt: task.updatedAt,
      offset,
      chunk: chars.slice(offset, end).join(""),
      nextOffset: end < chars.length ? end : null,
    });
  }
  const whole = encoded(task);
  if (!overTextBudget(whole)) return whole;
  return encoded({
    ...taskSummary(task),
    complete: false,
    fields: DETAIL_FIELDS,
    howToContinue:
      "Read each needed field via task_read(action='get', id, field, expectedUpdatedAt=updatedAt); continue offset=nextOffset until null.",
  });
}

/**
 * Collaboration writes promise "requestDigest optional; the host derives one" — make that true:
 * the digest covers the operation's own content, so a replay with different content is still
 * refused while an omitted digest no longer fails the write.
 */
function deriveRequestDigest(action: string, params: { readonly [key: string]: unknown }): string {
  return createHash("sha256").update(JSON.stringify({ action, ...params })).digest("hex");
}

const COLLAB_BASE_FIELDS = ["id", "expectedRevision", "operationId", "requestDigest"] as const;

interface ActionFieldSpec {
  readonly allowed: readonly string[];
  readonly required?: readonly string[];
  readonly hint?: string;
}

const READ_ACTION_SPECS: Readonly<Record<string, ActionFieldSpec>> = {
  list: {
    allowed: ["goalId", "threadId", "parentTaskId", "status", "openOnly", "search", "sortBy", "cursor", "limit"],
  },
  get: {
    allowed: ["id", "field", "offset", "expectedUpdatedAt"],
    required: ["id"],
  },
  card: {
    allowed: ["id"],
    required: ["id"],
  },
  history: {
    allowed: ["id", "cursor", "historyLimit"],
    required: ["id"],
  },
};

const UPDATE_ACTION_SPECS: Readonly<Record<string, ActionFieldSpec>> = {
  upsert: {
    allowed: [
      "id",
      "goalId",
      "parentTaskId",
      "title",
      "description",
      "boundaries",
      "acceptanceCriteria",
      "progressSummary",
      "status",
      "priority",
      "sortOrder",
      "startMode",
      "dependsOnTaskIds",
      "blockedReason",
      "nextAction",
      "partnerJobId",
      "dueAt",
    ],
    hint: "普通任务结项请用 task_update(action='complete', id, completionNote)（勿把 completionNote 混入普通 upsert）；如需转协作请勿先设为 running，请先通过 tool_search 加载 task_collaborate 并调用 action='arrange'。",
  },
  complete: {
    allowed: ["id", "completionNote"],
    required: ["id", "completionNote"],
    hint: "普通任务结项用 task_update(action='complete', id, completionNote)；协作任务请先通过 tool_search 加载 task_collaborate，改用 action='settle' 并传 completionNote。",
  },
  start_now: {
    allowed: ["id"],
    required: ["id"],
  },
};

const PLAN_ACTION_SPECS: Readonly<Record<string, ActionFieldSpec>> = {
  plan: {
    allowed: ["goalId", "parentTaskId", "planParent", "planStages", "planTasks"],
    required: ["planTasks"],
  },
  reorder: {
    allowed: ["orderedIds"],
    required: ["orderedIds"],
  },
  update_stages: {
    allowed: ["id", "expectedFlowVersion", "stageOperation"],
    required: ["id", "expectedFlowVersion", "stageOperation"],
  },
  move_stage: {
    allowed: ["id", "expectedFlowVersion", "toStepId"],
    required: ["id", "expectedFlowVersion", "toStepId"],
  },
  update_input_refs: {
    allowed: ["id", "expectedFlowVersion", "addRefs", "removeRefs"],
    required: ["id", "expectedFlowVersion"],
  },
};

const COLLABORATE_ACTION_SPECS: Readonly<Record<string, ActionFieldSpec>> = {
  arrange: {
    allowed: [
      ...COLLAB_BASE_FIELDS,
      "executorPartnerId",
      "reviewerPartnerId",
      "reviewerIsUser",
      "reviewFree",
      "criteria",
    ],
    required: ["id", "operationId", "executorPartnerId"],
    hint: "建立协作卡前勿先用 task_update 设为 running；需提供非空 operationId，并明确 reviewerPartnerId / reviewerIsUser / reviewFree 之一。",
  },
  start: {
    allowed: [...COLLAB_BASE_FIELDS, "reworkLimit"],
    required: ["id", "expectedRevision", "operationId"],
    hint: "需先调用 task_collaborate(action='arrange') 建卡。",
  },
  change: {
    allowed: [...COLLAB_BASE_FIELDS, "title", "description", "boundaries", "criteria"],
    required: ["id", "expectedRevision", "operationId"],
  },
  delivery: {
    allowed: [...COLLAB_BASE_FIELDS, "deliveryItems"],
    required: ["id", "expectedRevision", "operationId", "deliveryItems"],
  },
  request_review: {
    allowed: COLLAB_BASE_FIELDS,
    required: ["id", "expectedRevision", "operationId"],
  },
  apply_verdict: {
    allowed: ["id", "jobId"],
    required: ["id", "jobId"],
  },
  pause: {
    allowed: [...COLLAB_BASE_FIELDS, "reason"],
    required: ["id", "expectedRevision", "operationId"],
    hint: "pause 仅适用于已 arrange 建卡的协作任务，且必须传 expectedRevision（由 task_read(action='card') 读取）与非空 operationId。",
  },
  resume: {
    allowed: [...COLLAB_BASE_FIELDS, "reason"],
    required: ["id", "expectedRevision", "operationId"],
  },
  reassign: {
    allowed: [...COLLAB_BASE_FIELDS, "executorPartnerId", "reviewerPartnerId", "reviewerIsUser", "reviewFree", "reason"],
    required: ["id", "expectedRevision", "operationId"],
  },
  reopen: {
    allowed: [...COLLAB_BASE_FIELDS, "reason"],
    required: ["id", "expectedRevision", "operationId"],
  },
  reopen_upstream: {
    allowed: ["id", "operationId", "reopenRequest", "reason"],
    required: ["id", "operationId", "reopenRequest", "reason"],
  },
  settle: {
    allowed: [...COLLAB_BASE_FIELDS, "completionNote", "expectedFlowVersion"],
    required: ["id", "expectedRevision", "operationId", "completionNote"],
    hint: "协作任务结算统一使用 completionNote（挂载父阶段时还需 expectedFlowVersion）；普通任务结项请用 task_update(action='complete', id, completionNote)。",
  },
};

function fieldRejectionMessage(
  action: string,
  invalid: readonly string[],
  spec: ActionFieldSpec,
  completingViaUpsert = false,
): string {
  const tips: string[] = [];
  if (action === "upsert" && completingViaUpsert) {
    tips.push("新建或编辑任务时不能直接传 status='done'：请先去掉 status='done'（或改用 pending/running）创建或更新任务，完成后再单独调用 task_update(action='complete', id, completionNote) 结项");
  }
  if (invalid.includes("completedNote")) {
    tips.push("请将 completedNote 改为 completionNote（普通结项与协作结算统一使用 completionNote）");
  }
  if (action === "upsert" && !completingViaUpsert && invalid.includes("completionNote")) {
    tips.push("结项请单独调用 task_update(action='complete', id, completionNote)，协作结算请用 task_collaborate(action='settle', completionNote)");
  }
  if (spec.hint) tips.push(spec.hint);
  const reqText = spec.required && spec.required.length > 0 ? `；必填：${spec.required.join(", ")}` : "";
  const tipText = tips.length > 0 ? ` 提示：${tips.join("；")}` : "";
  return `当前操作不接受 ${invalid.join(", ")}。请分开提交，任务未修改。（操作：${action}；允许字段：${spec.allowed.join(", ")}${reqText}）${tipText}`;
}

function assertAllowedFields(
  action: string,
  params: Readonly<Record<string, unknown>>,
  spec: ActionFieldSpec,
  completingViaUpsert = false,
): void {
  const invalid = Object.keys(params).filter((key) => key !== "action" && !spec.allowed.includes(key));
  if (invalid.length > 0) {
    throw new Error(fieldRejectionMessage(action, invalid, spec, completingViaUpsert));
  }
  const id = params.id;
  if (typeof id === "string" && !id.trim()) {
    throw new Error("任务 id 不能为空，任务未修改。");
  }
}

function summarizeCollaborationPayload(payload: unknown): unknown {
  if (payload === null || typeof payload !== "object") return payload;
  const record = payload as { readonly schemaVersion?: unknown; readonly fields?: unknown };
  if (record.schemaVersion !== 1 || record.fields === null || typeof record.fields !== "object") {
    return { schemaVersion: record.schemaVersion ?? null, fields: null };
  }
  const fields = record.fields as Record<string, unknown>;
  const isVerdict = typeof fields.status === "string";
  const verdictItems =
    isVerdict && Array.isArray(fields.items)
      ? (fields.items as readonly Record<string, unknown>[]).slice(0, 10).map((item) => ({
          criterionId: item.criterionId,
          decision: item.decision,
          reason: headOf(String(item.reason ?? ""), 120),
        }))
      : undefined;
  const isDelivery = typeof fields.manifestSha256 === "string";
  const deliveryItems =
    isDelivery && Array.isArray(fields.items)
      ? (fields.items as readonly Record<string, unknown>[]).slice(0, 10).map((item) => ({
          purpose: item.purpose,
          ref: item.ref,
          sha256: item.sha256,
          bytes: item.bytes,
        }))
      : undefined;
  return {
    schemaVersion: 1,
    manifestSha256: typeof fields.manifestSha256 === "string" ? fields.manifestSha256 : undefined,
    status: typeof fields.status === "string" ? fields.status : undefined,
    reason: typeof fields.reason === "string" ? headOf(fields.reason, 160) : undefined,
    summary: typeof fields.summary === "string" ? headOf(fields.summary, 200) : undefined,
    note: typeof fields.note === "string" ? headOf(fields.note, 120) : undefined,
    by: typeof fields.by === "string" ? fields.by : undefined,
    ...(verdictItems !== undefined ? { items: verdictItems } : {}),
    ...(deliveryItems !== undefined ? { delivered: deliveryItems } : {}),
  };
}

export function registerTaskTools(pi: ExtensionAPI): void {
  // 1. task_read (direct, read-only)
  pi.registerTool(
    defineTool({
      name: "task_read",
      exposure: "direct",
      namespace: TASKS_NAMESPACE,
      label: "查看任务与协作状态",
      description:
        "Read tasks, dependencies, schedules, and collaboration cards/history. " +
        "Use list for paged summaries, get(id) for full task + deps/schedule/card (page long fields with field/offset/expectedUpdatedAt), " +
        "card(id) for live collaboration revision/phase, and history(id) for collaboration audit events (page with cursor/historyLimit).",
      annotations: { readOnlyHint: true, openWorldHint: false },
      parameters: Type.Object({
        action: Type.Union([
          Type.Literal("list"),
          Type.Literal("get"),
          Type.Literal("card"),
          Type.Literal("history"),
        ], { description: "list paged summaries, get full task + deps/schedule/card, card live collaboration state, or history audit log" }),
        id: Type.Optional(Type.String({ description: "Exact task id for get, card, or history" })),
        goalId: Type.Optional(Type.String({ description: "list: filter by Goal id" })),
        threadId: Type.Optional(Type.String({ description: "list: filter by thread id only, not authority to move a task" })),
        parentTaskId: Type.Optional(Type.String({ description: "list: filter by parent task id" })),
        status: Type.Optional(Type.Union(TASK_STATUSES.map((s) => Type.Literal(s)), { description: "list: filter by task status" })),
        openOnly: Type.Optional(Type.Boolean({ description: "list: only return non-done, non-cancelled tasks" })),
        search: Type.Optional(Type.String({ description: "list: keyword search across task titles and descriptions" })),
        sortBy: Type.Optional(
          Type.Union(
            [
              Type.Literal("default"),
              Type.Literal("manual"),
              Type.Literal("priority"),
              Type.Literal("updated"),
              Type.Literal("created"),
              Type.Literal("due"),
            ],
            { description: "list: sort order (default/manual = sortOrder ASC, priority ASC)" },
          ),
        ),
        cursor: Type.Optional(Type.String({ description: "list/history: nextCursor from the previous page with the same filters" })),
        limit: Type.Optional(
          Type.Integer({ minimum: 1, maximum: 100, description: "list: page size requested; actual page is bounded by tool budget" }),
        ),
        historyLimit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100, description: "history: page size" })),
        field: Type.Optional(Type.Union(DETAIL_FIELDS.map((f) => Type.Literal(f)), { description: "get: read one long field by chunk" })),
        offset: Type.Optional(Type.Integer({ minimum: 0, description: "get: character offset from nextOffset when reading a field" })),
        expectedUpdatedAt: Type.Optional(
          Type.String({ description: "get: updatedAt returned by the previous page when reading field chunks" }),
        ),
      }),
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        const bridge = getToolHostBridge(signal);
        if (!bridge?.goals.listTasks) {
          return { content: [{ type: "text", text: "任务查询仅在 Jinn 桌面宿主中可用。" }], details: { ok: false } };
        }
        const spec = READ_ACTION_SPECS[params.action] ?? READ_ACTION_SPECS.list!;
        assertAllowedFields(params.action, params as Record<string, unknown>, spec);
        const rawSessionId = ctx.sessionManager.getSessionId();

        if (params.action === "list") {
          if (!bridge.goals.listTasksPage) throw Error("任务分页查询暂不可用。");
          const filter = {
            goalId: params.goalId,
            threadId: params.threadId,
            parentTaskId: params.parentTaskId,
            status: params.status,
            openOnly: params.openOnly,
            search: params.search,
            sortBy: params.sortBy,
            cursor: params.cursor,
          };
          let limit = Math.max(1, Math.min(params.limit ?? 20, 100));
          for (;;) {
            const page = await bridge.goals.listTasksPage({ ...filter, limit }, rawSessionId);
            const text = encoded({ ...page, summaryOnly: true, items: page.items.map(taskSummary) });
            if (!overTextBudget(text)) {
              return { content: [{ type: "text", text }], details: { ok: true, total: page.total, nextCursor: page.nextCursor } };
            }
            if (limit === 1) throw Error("单条任务摘要超过工具预算。");
            limit = Math.max(1, Math.floor(limit / 2));
          }
        }

        if (params.action === "get") {
          if (!params.id || !bridge.goals.getTask) throw Error("读取任务需要准确 id 和任务查询服务。");
          if (!params.field && bridge.goals.getTaskRich) {
            const rich = await bridge.goals.getTaskRich(params.id, rawSessionId);
            if (!rich) return { content: [{ type: "text", text: "未找到该任务。" }], details: { ok: false } };
            const combined = encoded({
              ...rich.task,
              dependencies: rich.dependencies,
              dependents: rich.dependents,
              schedule: rich.schedule,
              collaboration: rich.collaboration,
            });
            if (!overTextBudget(combined)) return { content: [{ type: "text", text: combined }], details: { ok: true } };
            const summary = encoded({
              ...taskSummary(rich.task),
              complete: false,
              dependencies: rich.dependencies,
              dependents: rich.dependents,
              schedule: rich.schedule,
              collaboration: rich.collaboration
                ? {
                    phase: rich.collaboration.phase,
                    hold: rich.collaboration.hold,
                    revision: rich.collaboration.revision,
                    parentFlowVersion: rich.task.parentTaskId ? (await bridge.goals.getTask?.(rich.task.parentTaskId, rawSessionId))?.flowVersion ?? null : null,
                  }
                : null,
              fields: DETAIL_FIELDS,
              howToContinue:
                "Read each needed field via task_read(action='get', id, field, expectedUpdatedAt=updatedAt); continue offset=nextOffset until null.",
            });
            return { content: [{ type: "text", text: summary }], details: { ok: true } };
          }
          const task = await bridge.goals.getTask(params.id, rawSessionId);
          return { content: [{ type: "text", text: task ? taskDetail(task, params) : "未找到该任务。" }], details: { ok: !!task } };
        }

        if (!bridge.goals.collaboration) {
          throw new Error(`任务协作服务未装配，${params.action} 无法执行；任务未改动。`);
        }
        const collab = bridge.goals.collaboration as Required<NonNullable<typeof bridge.goals.collaboration>>;

        if (params.action === "card") {
          if (!params.id) throw new Error("card 需要任务 id。");
          const card = await collab.card(params.id, rawSessionId);
          return { content: [{ type: "text", text: card ? encoded(card) : "该任务尚未转入协作。" }], details: { ok: Boolean(card) } };
        }

        if (!params.id) throw new Error("history 需要任务 id。");
        const render = (
          limit: number,
          cursor: string | null,
        ): Promise<{ text: string; total: number; nextCursor: string | null }> =>
          collab.history(params.id!, { cursor, limit }, rawSessionId).then((page) => {
            const text = encoded({
              ...page,
              limit,
              items: page.items.map((row) => ({
                id: row.id,
                seq: row.seq,
                kind: row.kind,
                actor: row.actor,
                createdAt: row.createdAt,
                operationId: row.operationId,
                partnerJobId: row.partnerJobId,
                relatedEventId: row.relatedEventId,
                payload: summarizeCollaborationPayload(row.payload),
              })),
            });
            return { text, total: page.total, nextCursor: page.nextCursor };
          });
        let limit = Math.max(1, Math.min(params.historyLimit ?? 20, 100));
        let rendered = await render(limit, params.cursor ?? null);
        while (overTextBudget(rendered.text) && limit > 1) {
          limit = Math.floor(limit / 2);
          rendered = await render(limit, params.cursor ?? null);
        }
        if (overTextBudget(rendered.text) && limit === 1) {
          throw new Error("单条协作记录超过输出预算；请用 task_read(action='card') 读取当前状态。");
        }
        return {
          content: [{ type: "text", text: rendered.text }],
          details: { ok: true, total: rendered.total, nextCursor: rendered.nextCursor },
        };
      },
    }),
  );

  // 2. task_update (direct, single-task lifecycle writes)
  pi.registerTool(
    defineTool({
      name: "task_update",
      exposure: "direct",
      namespace: TASKS_NAMESPACE,
      label: "更新或完成单个任务",
      description:
        "Create, update, start, or complete a single task. " +
        "Use upsert for single-task fields/checkpoints, start_now(id) to trigger a manual task, and complete(id, completionNote) to finish an ordinary task. " +
        "Never upsert(status='running') before collaboration; for multi-step workflows, stages, or DAG plans load task_plan via tool_search, for collaboration lifecycle load task_collaborate, and for permanent deletion load task_delete.",
      annotations: { readOnlyHint: false, openWorldHint: false },
      parameters: Type.Object({
        action: Type.Union([Type.Literal("upsert"), Type.Literal("complete"), Type.Literal("start_now")], { description: "upsert single-task fields/checkpoints, start_now to trigger a manual task, or complete an ordinary task" }),
        id: Type.Optional(Type.String({ description: "Exact task id from task_read when updating, starting, or completing" })),
        goalId: Type.Optional(Type.String({ description: "upsert: optional Goal id to attach" })),
        parentTaskId: Type.Optional(Type.String({ description: "upsert: optional parent task id" })),
        title: Type.Optional(Type.String({ description: "upsert: short task title (required when creating)" })),
        description: Type.Optional(Type.String({ description: "upsert: concrete work to perform and relevant context" })),
        boundaries: Type.Optional(Type.String({ description: "upsert: constraints, exclusions, and execution boundaries" })),
        acceptanceCriteria: Type.Optional(
          Type.String({ description: "upsert: observable conditions for considering this work complete" }),
        ),
        progressSummary: Type.Optional(
          Type.String({ description: "upsert: durable checkpoint of completed work, decisions, open issues, and current state" }),
        ),
        status: Type.Optional(Type.Union(TASK_STATUSES.map((s) => Type.Literal(s)), { description: "upsert: task status" })),
        priority: Type.Optional(Type.Integer({ minimum: 1, maximum: 3, description: "upsert: 1=high, 2=normal, 3=low" })),
        sortOrder: Type.Optional(
          Type.Number({ description: "upsert: manual execution order (smaller runs earlier within same priority)" }),
        ),
        startMode: Type.Optional(
          Type.Union(
            [Type.Literal("manual"), Type.Literal("immediate"), Type.Literal("on_dependencies")],
            {
              description:
                "upsert: how this task starts — manual backlog, immediate, or on_dependencies (auto-relay after upstream tasks are done; time-based scheduling uses rhythm_manage with targetRef='task:<id>')",
            },
          ),
        ),
        dependsOnTaskIds: Type.Optional(
          Type.Array(Type.String(), {
            maxItems: 20,
            description: "upsert: peer task IDs that must all be done before this task starts (cycle-checked)",
          }),
        ),
        blockedReason: Type.Optional(Type.String({ description: "upsert: why the task is blocked or waiting" })),
        nextAction: Type.Optional(Type.String({ description: "upsert: concrete next step to advance this task" })),
        partnerJobId: Type.Optional(Type.String({ description: "upsert: optional linked partner job id" })),
        dueAt: Type.Optional(Type.String({ description: "upsert: optional ISO due date/time" })),
        completionNote: Type.Optional(
          Type.String({
            description: "complete: actual observed completion evidence (not a plan or model confidence)",
          }),
        ),
      }),
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        const bridge = getToolHostBridge(signal);
        if (!bridge?.goals.upsertTask) {
          return { content: [{ type: "text", text: "任务管理仅在 Jinn 桌面宿主中可用。" }], details: { ok: false } };
        }
        const completing = params.action === "complete" || (params.action === "upsert" && params.status === "done");
        const baseSpec = UPDATE_ACTION_SPECS[params.action] ?? UPDATE_ACTION_SPECS.upsert!;
        const spec: ActionFieldSpec = completing
          ? {
              allowed: ["id", "completionNote", ...(params.action === "upsert" ? ["status"] : [])],
              required: ["id", "completionNote"],
              hint: UPDATE_ACTION_SPECS.complete!.hint,
            }
          : baseSpec;
        assertAllowedFields(
          params.action,
          params as Record<string, unknown>,
          spec,
          params.action === "upsert" && params.status === "done",
        );
        const rawSessionId = ctx.sessionManager.getSessionId();

        if (params.action === "start_now") {
          if (!bridge.goals.startTaskNow) throw new Error("当前宿主未装配立即执行服务；任务未启动。");
          if (!params.id) throw new Error("action='start_now' 需要提供准确任务 id；任务未启动。");
          const started = await bridge.goals.startTaskNow(params.id, rawSessionId);
          return {
            content: [{ type: "text", text: encoded({ started: true, taskId: started.task.id, threadId: started.threadId }) }],
            details: { ok: true, taskId: started.task.id, threadId: started.threadId },
          };
        }

        if (completing) {
          if (!params.id || !params.completionNote?.trim() || !bridge.goals.completeTask) {
            throw Error(
              "确认任务完成需已有任务 id、具体 completionNote（可观察的核验依据），并由当前持有该任务的执行调用；其他字段请先单独更新。",
            );
          }
          const saved = await bridge.goals.completeTask({ sessionId: rawSessionId }, params.id, params.completionNote);
          return { content: [{ type: "text", text: taskDetail(saved) }], details: { ok: true } };
        }

        const threadId = bridge.resolveThreadId(rawSessionId, ctx.sessionManager.getSessionFile());
        const saved = await bridge.goals.upsertTask(
          {
            ...(params.id !== undefined ? { id: params.id } : {}),
            ...(params.goalId !== undefined ? { goalId: params.goalId } : {}),
            ...(params.parentTaskId !== undefined ? { parentTaskId: params.parentTaskId } : {}),
            ...(params.title !== undefined ? { title: params.title } : {}),
            ...(params.description !== undefined ? { description: params.description } : {}),
            ...(params.boundaries !== undefined ? { boundaries: params.boundaries } : {}),
            ...(params.acceptanceCriteria !== undefined ? { acceptanceCriteria: params.acceptanceCriteria } : {}),
            ...(params.progressSummary !== undefined ? { progressSummary: params.progressSummary } : {}),
            ...(params.status !== undefined ? { status: params.status } : {}),
            ...(params.priority !== undefined ? { priority: params.priority } : {}),
            ...(params.sortOrder !== undefined ? { sortOrder: params.sortOrder } : {}),
            ...(params.startMode !== undefined ? { startMode: params.startMode } : {}),
            ...(params.dependsOnTaskIds !== undefined ? { dependsOnTaskIds: params.dependsOnTaskIds } : {}),
            ...(params.blockedReason !== undefined ? { blockedReason: params.blockedReason } : {}),
            ...(params.nextAction !== undefined ? { nextAction: params.nextAction } : {}),
            ...(params.partnerJobId !== undefined ? { partnerJobId: params.partnerJobId } : {}),
            ...(params.dueAt !== undefined ? { dueAt: params.dueAt } : {}),
            threadId,
          },
          rawSessionId,
        );
        return { content: [{ type: "text", text: taskDetail(saved) }], details: { ok: true } };
      },
    }),
  );

  // 3. task_plan (deferred, multi-step DAG planning, ordering, stages, input refs)
  pi.registerTool(
    defineTool({
      name: "task_plan",
      exposure: "deferred",
      namespace: TASKS_NAMESPACE,
      label: "编排多步任务与阶段",
      description:
        "Compile multi-step workflows, parallel stages, and DAG task plans in one atomic call, or edit stages/input refs. " +
        "Use action='plan' with local keys, stages, dependsOn, and optional inline collaboration/schedule instead of repeated task_update upserts or ad-hoc scripts; " +
        "stage/ref writes (update_stages, move_stage, update_input_refs) require expectedFlowVersion read via task_read(action='get').",
      annotations: { readOnlyHint: false, openWorldHint: false },
      parameters: Type.Object({
        action: Type.Union([
          Type.Literal("plan"),
          Type.Literal("reorder"),
          Type.Literal("update_stages"),
          Type.Literal("move_stage"),
          Type.Literal("update_input_refs"),
        ]),
        goalId: Type.Optional(Type.String({ description: "plan: optional Goal id to attach all created tasks" })),
        parentTaskId: Type.Optional(Type.String({ description: "plan: optional existing parent task id" })),
        planParent: Type.Optional(
          Type.Object(
            {
              title: Type.String({ description: "Root parent task title" }),
              description: Type.Optional(Type.String({ description: "Single plain string describing parent task scope and context" })),
              boundaries: Type.Optional(Type.String({ description: "Single plain string stating constraints and exclusions" })),
              acceptanceCriteria: Type.Optional(Type.String({ description: "Single plain string (NOT an array) stating observable completion criteria" })),
              priority: Type.Optional(Type.Integer({ minimum: 1, maximum: 3 })),
              dueAt: Type.Optional(Type.String()),
              stages: Type.Optional(
                Type.Array(Type.String(), {
                  maxItems: 20,
                  description: "Ordered stage labels on this parent (e.g. ['设计','并行开发','验收'])",
                }),
              ),
            },
            { additionalProperties: false, description: "plan: create a new parent task + stages together with planTasks" },
          ),
        ),
        planStages: Type.Optional(
          Type.Array(Type.String(), {
            maxItems: 20,
            description: "plan: ordered stage labels to append onto parentTaskId or planParent",
          }),
        ),
        planTasks: Type.Optional(
          Type.Array(
            Type.Object(
              {
                key: Type.String({
                  description: "Unique local key inside this plan (e.g. 'step-1'), usable in parentKey and dependsOn",
                }),
                title: Type.String(),
                description: Type.Optional(Type.String({ description: "Single plain string describing the task work" })),
                boundaries: Type.Optional(Type.String({ description: "Single plain string stating constraints" })),
                acceptanceCriteria: Type.Optional(Type.String({ description: "Single plain string (NOT an array); structured criteria arrays belong only in collaboration.criteria" })),
                priority: Type.Optional(Type.Integer({ minimum: 1, maximum: 3 })),
                sortOrder: Type.Optional(Type.Number()),
                parentKey: Type.Optional(Type.String({ description: "Local key of another item in planTasks to nest under" })),
                executionCwd: Type.Optional(Type.String({ description: "Authorized directory for this task's execution" })),
                stage: Type.Optional(
                  Type.String({ description: "Stage label on the root parent task (tasks in the same stage execute in parallel)" }),
                ),
                dependsOn: Type.Optional(
                  Type.Array(Type.String(), {
                    maxItems: 20,
                    description: "Upstream dependencies: local keys from planTasks OR existing tsk-... IDs (field name is 'dependsOn', NOT 'dependencies'; cycle-checked before commit)",
                  }),
                ),
                startMode: Type.Optional(
                  Type.Union(
                    [Type.Literal("manual"), Type.Literal("immediate"), Type.Literal("on_dependencies")],
                    {
                      description:
                        "Defaults to on_dependencies when dependsOn is set, else manual; immediate is picked up by the resident 10s system tick",
                    },
                  ),
                ),
                dueAt: Type.Optional(Type.String()),
                inputRefs: Type.Optional(
                  Type.Array(
                    Type.Object({ ref: Type.String(), label: Type.Optional(Type.String()) }, { additionalProperties: false }),
                    { maxItems: 16 },
                  ),
                ),
                collaboration: Type.Optional(
                  Type.Object(
                    {
                      executorPartnerId: Type.String(),
                      reviewerPartnerId: Type.Optional(Type.String()),
                      reviewerIsUser: Type.Optional(Type.Boolean()),
                      reviewFree: Type.Optional(Type.Boolean()),
                      criteria: Type.Optional(
                        Type.Array(
                          Type.Object({ id: Type.String(), text: Type.String() }, { additionalProperties: false }),
                          { maxItems: 20 },
                        ),
                      ),
                      startNow: Type.Optional(Type.Boolean()),
                      reworkLimit: Type.Optional(Type.Integer({ minimum: 0 })),
                    },
                    { additionalProperties: false },
                  ),
                ),
                schedule: Type.Optional(
                  Type.Object(
                    {
                      cronExpr: Type.Optional(Type.String()),
                      runOnce: Type.Optional(Type.Boolean()),
                      runAt: Type.Optional(Type.String()),
                      timezone: Type.Optional(Type.String()),
                      title: Type.Optional(Type.String()),
                    },
                    { additionalProperties: false },
                  ),
                ),
              },
              { additionalProperties: false },
            ),
            {
              minItems: 1,
              maxItems: 30,
              description: "plan: batch of tasks with local keys, stages, dependencies, collaborations, and schedules",
            },
          ),
        ),
        orderedIds: Type.Optional(
          Type.Array(Type.String(), {
            minItems: 1,
            maxItems: 200,
            description: "reorder: complete ordered list of task IDs to persist as manual execution order",
          }),
        ),
        id: Type.Optional(
          Type.String({ description: "update_stages / move_stage / update_input_refs: exact target task id" }),
        ),
        expectedFlowVersion: Type.Optional(
          Type.Integer({
            minimum: 1,
            description:
              "Required for update_stages, move_stage, and update_input_refs: the task/parent flowVersion read via task_read(action='get')",
          }),
        ),
        stageOperation: Type.Optional(
          Type.Union(
            [
              Type.Object(
                { kind: Type.Literal("add_stage"), label: Type.String({ description: "New stage's name (appends last)" }) },
                { additionalProperties: false },
              ),
              Type.Object(
                {
                  kind: Type.Literal("rename_stage"),
                  stageId: Type.String(),
                  label: Type.String({ description: "Pure rename; never bumps the flow version" }),
                },
                { additionalProperties: false },
              ),
              Type.Object(
                {
                  kind: Type.Literal("reorder_stages"),
                  orderedStageIds: Type.Array(Type.String(), { description: "The COMPLETE new order" }),
                },
                { additionalProperties: false },
              ),
              Type.Object(
                {
                  kind: Type.Literal("remove_stage"),
                  stageId: Type.String({ description: "Only an EMPTY stage can be removed" }),
                },
                { additionalProperties: false },
              ),
            ],
            { description: "update_stages: one stage-list change" },
          ),
        ),
        toStepId: Type.Optional(
          Type.String({ description: "move_stage: the parent's stable stage id to attach/move this child to" }),
        ),
        addRefs: Type.Optional(
          Type.Array(
            Type.Object(
              {
                ref: Type.String({ description: "kind:target reference (closed kind set)" }),
                label: Type.Optional(Type.String({ description: "Optional display label (provenance metadata)" })),
              },
              { additionalProperties: false },
            ),
            { maxItems: 16, description: "update_input_refs: references to attach (refs only, never content)" },
          ),
        ),
        removeRefs: Type.Optional(
          Type.Array(Type.String(), { maxItems: 16, description: "update_input_refs: exact kind:target strings to remove" }),
        ),
      }),
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        const bridge = getToolHostBridge(signal);
        if (!bridge?.goals) {
          return { content: [{ type: "text", text: "任务编排仅在 Jinn 桌面宿主中可用。" }], details: { ok: false } };
        }
        const spec = PLAN_ACTION_SPECS[params.action] ?? PLAN_ACTION_SPECS.plan!;
        assertAllowedFields(params.action, params as Record<string, unknown>, spec);
        const rawSessionId = ctx.sessionManager.getSessionId();

        if (params.action === "plan") {
          if (!bridge.goals.planTasks) throw new Error("当前宿主未装配批量编排服务；未写入任务。");
          if (!params.planTasks?.length) throw new Error("action='plan' 需要提供非空的 planTasks 列表；未写入任务。");
          const threadId = bridge.resolveThreadId(rawSessionId, ctx.sessionManager.getSessionFile());
          const planResult = await bridge.goals.planTasks(
            {
              ...(params.goalId !== undefined ? { goalId: params.goalId } : {}),
              ...(params.parentTaskId !== undefined ? { parentTaskId: params.parentTaskId } : {}),
              ...(params.planParent !== undefined ? { parent: params.planParent } : {}),
              ...(params.planStages !== undefined ? { stages: params.planStages } : {}),
              tasks: params.planTasks,
              threadId,
            },
            rawSessionId,
          );
          return {
            content: [{ type: "text", text: encoded(planResult) }],
            details: { ok: true, count: planResult.tasks.length, parentTaskId: planResult.parentTaskId },
          };
        }

        if (params.action === "reorder") {
          if (!bridge.goals.reorderTasks) throw new Error("当前宿主未装配任务顺位服务；顺序未改动。");
          if (!params.orderedIds?.length) throw new Error("action='reorder' 需要提供非空的 orderedIds 列表；顺序未改动。");
          await bridge.goals.reorderTasks(params.orderedIds, rawSessionId);
          return {
            content: [{ type: "text", text: encoded({ reordered: true, count: params.orderedIds.length, orderedIds: params.orderedIds }) }],
            details: { ok: true, count: params.orderedIds.length },
          };
        }

        const flow = bridge.goals.taskFlow;
        if (!flow?.updateTaskFlowStages || !flow.moveTaskToStage || !flow.updateTaskInputRefs) {
          throw new Error("任务阶段服务未装配，无法执行阶段/输入资料操作；任务未改动。");
        }
        if (!params.id || typeof params.expectedFlowVersion !== "number") {
          throw new Error(
            "需要任务 id 与流程版本 expectedFlowVersion（阶段写用父任务的、输入资料写用被编辑任务自身的，先通过 task_read action='get' 读取 flowVersion），任务未改动。",
          );
        }
        if (params.action === "update_stages") {
          if (!params.stageOperation) throw new Error("update_stages 需要 stageOperation；阶段未改动。");
          const result = await flow.updateTaskFlowStages(
            { taskId: params.id, expectedFlowVersion: params.expectedFlowVersion, operation: params.stageOperation },
            rawSessionId,
          );
          return { content: [{ type: "text", text: encoded(result) }], details: { ok: true, flowVersion: result.flowVersion } };
        }
        if (params.action === "move_stage") {
          if (!params.toStepId?.trim()) throw new Error("move_stage 需要 toStepId（父任务的阶段 id）；挂接未改动。");
          const result = await flow.moveTaskToStage(
            { taskId: params.id, expectedFlowVersion: params.expectedFlowVersion, toStepId: params.toStepId.trim() },
            rawSessionId,
          );
          return { content: [{ type: "text", text: encoded(result) }], details: { ok: true, flowVersion: result.flowVersion } };
        }
        if (!params.addRefs?.length && !params.removeRefs?.length) {
          throw new Error("update_input_refs 需要 addRefs 或 removeRefs；引用未改动。");
        }
        const result = await flow.updateTaskInputRefs(
          {
            taskId: params.id,
            expectedFlowVersion: params.expectedFlowVersion,
            ...(params.addRefs?.length
              ? { add: params.addRefs.map((item) => ({ ref: item.ref, ...(item.label !== undefined ? { label: item.label } : {}) })) }
              : {}),
            ...(params.removeRefs?.length ? { removeRefs: params.removeRefs } : {}),
          },
          rawSessionId,
        );
        return {
          content: [{ type: "text", text: encoded(result) }],
          details: { ok: true, count: result.entries.length, flowVersion: result.flowVersion },
        };
      },
    }),
  );

  // 4. task_collaborate (deferred, partner collaboration state machine)
  pi.registerTool(
    defineTool({
      name: "task_collaborate",
      exposure: "deferred",
      namespace: TASKS_NAMESPACE,
      label: "驱动任务伙伴协作",
      description:
        "Drive collaborated task cards through arrange -> start -> delivery -> review -> settle and lifecycle holds. " +
        "Relay order: arrange(id, operationId, executorPartnerId, review mode) -> start -> partner_delegate(collaboration={taskId, expectedRevision, operationId}) -> delivery -> request_review/apply_verdict -> settle(id, expectedRevision, operationId, completionNote). " +
        "Read revision via task_read(action='card') before writing.",
      annotations: { readOnlyHint: false, openWorldHint: false },
      parameters: Type.Object({
        action: Type.Union([
          Type.Literal("arrange"),
          Type.Literal("start"),
          Type.Literal("change"),
          Type.Literal("delivery"),
          Type.Literal("request_review"),
          Type.Literal("apply_verdict"),
          Type.Literal("pause"),
          Type.Literal("resume"),
          Type.Literal("reassign"),
          Type.Literal("reopen"),
          Type.Literal("reopen_upstream"),
          Type.Literal("settle"),
        ]),
        id: Type.String({ minLength: 1, description: "Exact task id of the collaborated task" }),
        expectedRevision: Type.Optional(
          Type.Integer({
            minimum: 1,
            description:
              "Required for start, change, delivery, request_review, pause, resume, reassign, reopen, and settle (optional on arrange; unused on apply_verdict): pass the revision read from task_read(action='card')",
          }),
        ),
        operationId: Type.Optional(
          Type.String({
            minLength: 1,
            description:
              "Required for every collaboration write except apply_verdict (including arrange): supply a fresh non-empty idempotency key for THIS operation",
          }),
        ),
        requestDigest: Type.Optional(
          Type.String({ description: "Optional digest of request content (host derives automatically when omitted)" }),
        ),
        executorPartnerId: Type.Optional(Type.String({ description: "arrange (required) / reassign: the partner who executes" })),
        reviewerPartnerId: Type.Optional(Type.String({ description: "arrange / reassign: the partner who reviews" })),
        reviewerIsUser: Type.Optional(Type.Boolean({ description: "arrange / reassign: the USER reviews (no partner dispatch for review)" })),
        reviewFree: Type.Optional(
          Type.Boolean({ description: "arrange / reassign: 免验收 — no independent reviewer; settle verifies gates" }),
        ),
        criteria: Type.Optional(
          Type.Array(
            Type.Object(
              {
                id: Type.String({ description: "Stable criterion id (text changes make a new id)" }),
                text: Type.String({ description: "One checkable standard" }),
              },
              { additionalProperties: false },
            ),
            {
              maxItems: 20,
              description: "arrange: set per-criterion standards; change: replace them (previous version conclusions stop applying)",
            },
          ),
        ),
        title: Type.Optional(Type.String({ description: "change: updated task title" })),
        description: Type.Optional(Type.String({ description: "change: updated task description" })),
        boundaries: Type.Optional(Type.String({ description: "change: updated constraints and execution boundaries" })),
        deliveryItems: Type.Optional(
          Type.Array(
            Type.Object({
              purpose: Type.String({ description: "What this delivered item is for" }),
              ref: Type.String({ description: "Reviewer-facing reference (relative path / file: ref / display name)" }),
              absPath: Type.Optional(
                Type.String({
                  description: "Files only: real path inside the session's authorized workspaces; host refuses paths outside",
                }),
              ),
              text: Type.Optional(
                Type.String({ description: "Text items: full UTF-8 content (small rides inline, larger spills to a controlled blob)" }),
              ),
            }),
            { maxItems: 20, description: "delivery (required): delivered files or text items" },
          ),
        ),
        jobId: Type.Optional(
          Type.String({ description: "apply_verdict (required): exact review job id; host reads the stored FULL answer itself" }),
        ),
        reworkLimit: Type.Optional(Type.Integer({ minimum: 0, description: "start: max counted rejections before the card pauses" })),
        reason: Type.Optional(Type.String({ description: "pause: why the card is being paused" })),
        reopenRequest: Type.Optional(Type.Object({
          targetTaskIds: Type.Array(Type.String({ minLength: 1 }), { minItems: 1 }),
          evidenceRefs: Type.Optional(Type.Array(Type.String())),
        }, { additionalProperties: false, description: "reopen_upstream: upstream tasks and supporting references" })),
        completionNote: Type.Optional(
          Type.String({
            description:
              "settle (required): concrete completion evidence (unified with task_update complete; do not pass completedNote)",
          }),
        ),
        expectedFlowVersion: Type.Optional(
          Type.Integer({
            minimum: 1,
            description: "settle: REQUIRED when the collaborated card hangs on a parent stage (read parent flowVersion via task_read)",
          }),
        ),
      }),
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        const bridge = getToolHostBridge(signal);
        if (!bridge?.goals) {
          return { content: [{ type: "text", text: "任务协作仅在 Jinn 桌面宿主中可用。" }], details: { ok: false } };
        }
        const spec = COLLABORATE_ACTION_SPECS[params.action] ?? COLLABORATE_ACTION_SPECS.arrange!;
        assertAllowedFields(params.action, params as Record<string, unknown>, spec);
        if (!bridge.goals.collaboration) {
          throw new Error(`任务协作服务未装配，${params.action} 无法执行；任务未改动。`);
        }
        const collab = bridge.goals.collaboration as Required<NonNullable<typeof bridge.goals.collaboration>>;
        const rawSessionId = ctx.sessionManager.getSessionId();

        const requireKeys = (): { taskId: string; expectedRevision: number; operationId: string; requestDigest: string } => {
          if (!params.id || !params.expectedRevision || !params.operationId?.trim()) {
            throw new Error(
              "协作写入需要 id、expectedRevision（请先通过 task_read action='card' 读取）与非空 operationId；任务未修改。",
            );
          }
          return {
            taskId: params.id,
            expectedRevision: params.expectedRevision,
            operationId: params.operationId.trim(),
            requestDigest: params.requestDigest?.trim() || deriveRequestDigest(String(params.action), params),
          };
        };

        switch (params.action) {
          case "arrange": {
            if (!params.id?.trim() || !params.operationId?.trim() || !params.executorPartnerId?.trim()) {
              throw new Error("arrange 需要非空 id、operationId 与 executorPartnerId；任务未修改。");
            }
            const card = await collab.arrange(
              {
                taskId: params.id,
                expectedRevision: params.expectedRevision ?? 1,
                operationId: params.operationId.trim(),
                requestDigest: params.requestDigest?.trim() || deriveRequestDigest("arrange", params),
                executorPartnerId: params.executorPartnerId.trim(),
                reviewerPartnerId: params.reviewerPartnerId,
                reviewerIsUser: params.reviewerIsUser,
                reviewFree: params.reviewFree,
                ...(params.criteria !== undefined ? { criteria: params.criteria } : {}),
              },
              rawSessionId,
            );
            return { content: [{ type: "text", text: encoded(card) }], details: { ok: true } };
          }
          case "start": {
            const event = await collab.start({ ...requireKeys(), reworkLimit: params.reworkLimit }, rawSessionId);
            return {
              content: [{ type: "text", text: encoded({ started: true, seq: event.seq, startedEventId: event.id }) }],
              details: { ok: true },
            };
          }
          case "change": {
            const event = await collab.change(
              {
                ...requireKeys(),
                ...(params.title !== undefined ? { title: params.title } : {}),
                ...(params.description !== undefined ? { description: params.description } : {}),
                ...(params.boundaries !== undefined ? { boundaries: params.boundaries } : {}),
                ...(params.criteria !== undefined ? { criteria: params.criteria } : {}),
              },
              rawSessionId,
            );
            return {
              content: [{ type: "text", text: encoded({ changed: true, seq: event.seq, definitionVersion: event.definitionVersion }) }],
              details: { ok: true },
            };
          }
          case "delivery": {
            const result = await collab.delivery(
              {
                ...requireKeys(),
                items: (params.deliveryItems ?? []).map((item) => ({
                  purpose: item.purpose,
                  ref: item.ref,
                  absPath: item.absPath,
                  ...(item.text !== undefined ? { text: item.text } : {}),
                })),
              },
              rawSessionId,
            );
            return { content: [{ type: "text", text: encoded(result) }], details: { ok: true } };
          }
          case "request_review": {
            const event = await collab.requestReview(requireKeys(), rawSessionId);
            return { content: [{ type: "text", text: encoded({ review: true, seq: event.seq }) }], details: { ok: true } };
          }
          case "apply_verdict": {
            if (!params.id || !params.jobId) {
              throw new Error("apply_verdict 需要任务 id 与验收作业 jobId；宿主会自行读取该作业的完整答复存档。");
            }
            const result = await collab.applyVerdict(params.id, params.jobId, rawSessionId);
            return {
              content: [{ type: "text", text: encoded(result) }],
              details: { ok: result.outcome.status !== "invalid", outcome: result.outcome.status },
            };
          }
          case "pause": {
            await collab.pause({ ...requireKeys(), reason: params.reason }, rawSessionId);
            return { content: [{ type: "text", text: encoded({ paused: true, hold: "paused" }) }], details: { ok: true } };
          }
          case "resume": {
            await collab.resume({ ...requireKeys(), ...(params.reason !== undefined ? { reason: params.reason } : {}) }, rawSessionId);
            return { content: [{ type: "text", text: encoded({ resumed: true }) }], details: { ok: true } };
          }
          case "reassign": {
            const event = await collab.reassign(
              {
                ...requireKeys(),
                ...(params.executorPartnerId !== undefined ? { executorPartnerId: params.executorPartnerId } : {}),
                ...(params.reviewerPartnerId !== undefined ? { reviewerPartnerId: params.reviewerPartnerId } : {}),
                ...(params.reviewerIsUser !== undefined ? { reviewerIsUser: params.reviewerIsUser } : {}),
                ...(params.reviewFree !== undefined ? { reviewFree: params.reviewFree } : {}),
                ...(params.reason !== undefined ? { reason: params.reason } : {}),
              },
              rawSessionId,
            );
            return { content: [{ type: "text", text: encoded({ reassigned: true, seq: event.seq }) }], details: { ok: true } };
          }
          case "reopen": {
            const event = await collab.reopen({ ...requireKeys(), ...(params.reason !== undefined ? { reason: params.reason } : {}) }, rawSessionId);
            return { content: [{ type: "text", text: encoded({ reopened: true, seq: event.seq }) }], details: { ok: true } };
          }
          case "reopen_upstream": {
            if (!collab.reopenUpstream || !params.operationId?.trim() || !params.reason?.trim() || !params.reopenRequest?.targetTaskIds.length) {
              throw new Error("重开上游需要父任务 id、operationId、reopenRequest 和 reason。");
            }
            const result = await collab.reopenUpstream({
              parentTaskId: params.id, targetTaskIds: params.reopenRequest.targetTaskIds, operationId: params.operationId.trim(),
              feedback: params.reason, evidenceRefs: params.reopenRequest.evidenceRefs ?? [],
            }, rawSessionId);
            return { content: [{ type: "text", text: encoded(result) }], details: { ok: result.status === "reopened" } };
          }
          case "settle": {
            if (!params.completionNote?.trim()) {
              throw new Error("结算需要具体完成证据 completionNote（请勿传旧名 completedNote）。");
            }
            const result = await collab.settle(
              {
                ...requireKeys(),
                completedNote: params.completionNote,
                ...(params.expectedFlowVersion !== undefined ? { expectedFlowVersion: params.expectedFlowVersion } : {}),
              },
              rawSessionId,
            );
            return {
              content: [
                {
                  type: "text",
                  text: encoded({
                    settled: true,
                    taskId: result.task.id,
                    status: result.task.status,
                    completedBy: result.task.completedBy,
                  }),
                },
              ],
              details: { ok: true },
            };
          }
        }
      },
    }),
  );

  // 5. task_delete (deferred, destructive local delete)
  pi.registerTool(
    defineTool({
      name: "task_delete",
      exposure: "deferred",
      namespace: TASKS_NAMESPACE,
      label: "删除任务",
      description:
        "Permanently delete a task by exact id (cannot be undone). " +
        "Refuses tasks held by an active execution, active partner job, or unresolved collaboration/subtasks; inspect with task_read(action='get') first.",
      annotations: { readOnlyHint: false, openWorldHint: false, destructiveHint: true },
      parameters: Type.Object({
        id: Type.String({ description: "Exact task id to permanently delete" }),
      }),
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        const bridge = getToolHostBridge(signal);
        if (!bridge?.goals.removeTask) {
          return { content: [{ type: "text", text: "任务删除仅在 Jinn 桌面宿主中可用。" }], details: { ok: false } };
        }
        if (!params.id?.trim()) {
          return { content: [{ type: "text", text: "删除任务需要提供 id；什么都没有删。" }], details: { ok: false } };
        }
        const rawSessionId = ctx.sessionManager.getSessionId();
        const deleted = await bridge.goals.removeTask(params.id.trim(), rawSessionId);
        return {
          content: [{ type: "text", text: deleted ? `已删除任务 ${params.id}。` : `未找到任务 ${params.id}，什么都没有删。` }],
          details: { ok: deleted, outcome: deleted ? "ok" : "not_found" },
        };
      },
    }),
  );
}
