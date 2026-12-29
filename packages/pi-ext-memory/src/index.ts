import { createHash } from "node:crypto";
import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  getJinnHostBridge,
  contributePromptSection,
  formatGoalProgressSummaryLine,
  getToolHostBridge,
  sessionOfCtx,
  triggerByHand,
  headOf,
  overTextBudget,
  wrapUntrustedExternalData,
  type GoalProgressInput,
  type GoalProgressSpec,
  type HostGoalRecord,
  type HostGoalUpsertInput,
  type HostRhythmRecord,
  type HostSessionScope,
} from "../../host-sdk/src/index";
import { formatGoalContextSection } from "./goalContext";
import { registerMemoryTools, registerNoteTools } from "./memoryTools";
import { rhythmTriggerOutcome } from "./rhythmTrigger";
import { registerTaskTools } from "./taskTool";

// Snapshot offsets are checked against the exact projected records, so changing lists do not
// silently skip entries. Long fields use the shared output budget rather than spilling tool results.
function revisionOf(value:unknown):string {return createHash("sha256").update(JSON.stringify(value)).digest("hex");}
function checkActionFields(
  params: { action: string; id?: string; offset?: number; field?: string },
  filters: readonly string[],
  writes: readonly string[],
  extraByAction?: Readonly<Record<string, readonly string[]>>,
): void {
  const fields =
    extraByAction?.[params.action] ??
    (params.action === "list"
      ? ["limit", "offset", "revision", ...filters]
      : params.action === "get"
        ? ["id", "field", "offset", "revision"]
        : params.action === "upsert"
          ? ["id", ...writes]
          : ["id"]);
  const invalid = Object.keys(params).filter((key) => key !== "action" && !fields.includes(key));
  if (invalid.length) throw new Error(`${params.action} 不接受 ${invalid.join(", ")}，请分开提交。未修改数据。`);
  if (params.id !== undefined && !params.id.trim()) throw new Error("请提供有效 ID，未修改数据。");
  if (params.action === "get" && params.offset && !params.field) throw new Error("分段读取请指定 field。");
}

const moduleReadOptions = {
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100, description: "list: page size (default 20)" })),
  offset: Type.Optional(Type.Integer({ minimum: 0, description: "list/get: offset from previous page's nextOffset" })),
  revision: Type.Optional(Type.String({ description: "Repeat the returned revision on subsequent pages" })),
};
type ReadOptions={limit?:number;offset?:number;revision?:string;field?:string};
function modulePage<T>(kind:string,items:readonly T[],params:ReadOptions,extra:Record<string,unknown>={}) {
  const revision=revisionOf({items,extra}), offset=params.offset??0;
  if((offset>0&&!params.revision)||(params.revision&&params.revision!==revision))throw Error("列表已变化或分页缺少 revision；请重新从第一页查询。");
  if(offset>items.length)throw Error("分页位置超出范围。");
  let end=Math.min(items.length,offset+Math.max(1,Math.min(params.limit??20,100)));
  for(;;){
    const text=wrapUntrustedExternalData(kind,JSON.stringify({...extra,total:items.length,offset,revision,items:items.slice(offset,end),nextOffset:end<items.length?end:null,summaryOnly:true}));
    if(!overTextBudget(text))return {content:[{type:"text" as const,text}],details:{ok:true}};
    if(end<=offset+1)throw Error("单条摘要超过工具预算。");
    end=offset+Math.floor((end-offset)/2);
  }
}
const GOAL_FIELDS=["title","objective","successCriteria","boundaries","progress","assets","workspacePath"] as const;
const RHYTHM_FIELDS=["title","prompt","lastError"] as const;
function moduleDetail<T extends {id:string}>(kind:string,record:T,summary:object,fields:readonly string[],params:ReadOptions={},extra:Record<string,unknown>={}) {
  const revision=revisionOf({record,extra}),offset=params.offset??0;
  if((offset>0&&!params.revision)||(params.revision&&params.revision!==revision))throw Error("记录已变化或分页缺少 revision；请重新读取。");
  const encode=(value:unknown)=>wrapUntrustedExternalData(kind,JSON.stringify({...extra,revision,...value as object}));
  if(params.field){
    if(!fields.includes(params.field))throw Error("字段不支持分页读取。");
    const raw=(record as Record<string,unknown>)[params.field];
    const chars=Array.from(typeof raw==="string"?raw:JSON.stringify(raw??null));
    if(offset>chars.length)throw Error("字段读取位置超出范围。");
    let end=Math.min(chars.length,offset+1500);
    let text:string;
    do {
      text=encode({id:record.id,field:params.field,offset,chunk:chars.slice(offset,end).join(""),nextOffset:end<chars.length?end:null});
      if(!overTextBudget(text))return {content:[{type:"text" as const,text}],details:{ok:true}};
      end=offset+Math.floor((end-offset)/2);
    }while(end>offset);
    throw Error("字段超过工具预算。");
  }
  if(offset>0)throw Error("读取后续字段需要 field。");
  const complete=encode(record);
  const text=overTextBudget(complete)?encode({...summary,summaryOnly:true,fields,howToContinue:"Read needed fields using action=get,id,field,revision,offset=nextOffset until null."}):complete;
  if(overTextBudget(text))throw Error("详情超过工具预算。");
  return {content:[{type:"text" as const,text}],details:{ok:true}};
}
function goalSummary(goal:HostGoalRecord){
  return {
    id: goal.id,
    ref: "goal:" + goal.id,
    title: headOf(goal.title, 180),
    status: goal.status,
    progressSummary: goal.progress ? formatGoalProgressSummaryLine(goal.progress) : null,
    deadline: goal.progress?.deadline ?? (goal.progress?.spec.kind === "date" ? goal.progress.spec.targetDate : null),
    threadId: goal.threadId,
    workspacePath: goal.workspacePath ? headOf(goal.workspacePath, 220) : null,
    objectivePreview: headOf(goal.objective, 200),
    assetCount: goal.assets.length,
    definitionSources: goal.definitionSources,
    updatedAt: goal.updatedAt,
  };
}

function buildGoalProgressFromToolParam(raw: {
  readonly kind: "currency" | "number" | "duration" | "date" | "tasks";
  readonly current?: number;
  readonly target?: number;
  readonly startValue?: number;
  readonly currency?: string;
  readonly period?: "total" | "monthly" | "yearly";
  readonly unit?: string;
  readonly direction?: "increase" | "decrease";
  readonly currentMinutes?: number;
  readonly targetMinutes?: number;
  readonly displayUnit?: "minutes" | "hours" | "days";
  readonly startDate?: string;
  readonly targetDate?: string;
  readonly deadline?: string;
}): GoalProgressInput {
  let spec: GoalProgressSpec;
  switch (raw.kind) {
    case "currency":
      if (typeof raw.current !== "number" || typeof raw.target !== "number" || !raw.currency?.trim()) {
        throw new Error("currency 类型进度需要提供 current、target 和 currency（如 CNY/USD）；未修改目标。");
      }
      spec = {
        kind: "currency",
        current: raw.current,
        target: raw.target,
        ...(raw.startValue !== undefined ? { startValue: raw.startValue } : {}),
        currency: raw.currency.trim(),
        ...(raw.period !== undefined ? { period: raw.period } : {}),
        ...(raw.direction !== undefined ? { direction: raw.direction } : {}),
      };
      break;
    case "number":
      if (typeof raw.current !== "number" || typeof raw.target !== "number" || !raw.unit?.trim()) {
        throw new Error("number 类型进度需要提供 current、target 和 unit（如 本/个/kg）；未修改目标。");
      }
      spec = {
        kind: "number",
        current: raw.current,
        target: raw.target,
        ...(raw.startValue !== undefined ? { startValue: raw.startValue } : {}),
        unit: raw.unit.trim(),
        ...(raw.direction !== undefined ? { direction: raw.direction } : {}),
      };
      break;
    case "duration":
      if (typeof raw.currentMinutes !== "number" || typeof raw.targetMinutes !== "number") {
        throw new Error("duration 类型进度需要提供 currentMinutes 和 targetMinutes；未修改目标。");
      }
      spec = {
        kind: "duration",
        currentMinutes: raw.currentMinutes,
        targetMinutes: raw.targetMinutes,
        displayUnit: raw.displayUnit ?? "hours",
      };
      break;
    case "date":
      if (!raw.startDate?.trim() || !raw.targetDate?.trim()) {
        throw new Error("date 类型进度需要提供 startDate 与 targetDate（YYYY-MM-DD）；未修改目标。");
      }
      spec = {
        kind: "date",
        startDate: raw.startDate.trim(),
        targetDate: raw.targetDate.trim(),
      };
      break;
    case "tasks":
      spec = { kind: "tasks" };
      break;
  }
  return {
    spec,
    ...(raw.kind !== "date" && raw.startDate !== undefined ? { startDate: raw.startDate } : {}),
    ...(raw.deadline !== undefined ? { deadline: raw.deadline } : {}),
  };
}
function rhythmSummary(rhythm:HostRhythmRecord,schedulesOn:boolean|null){
  return {id:rhythm.id,ref:"rhythm:"+rhythm.id,title:headOf(rhythm.title,180),goalId:rhythm.goalId,partnerId:rhythm.partnerId,enabled:rhythm.enabled,autoScheduled:schedulesOn===null?null:schedulesOn&&rhythm.enabled,cronExpr:headOf(rhythm.cronExpr,100),timezone:rhythm.timezone??null,sessionMode:rhythm.sessionMode??null,nextRunAt:rhythm.nextRunAt,effectiveNextRunAt:schedulesOn===true&&rhythm.enabled?rhythm.nextRunAt:null,lastRunAt:rhythm.lastRunAt,lastStatus:rhythm.lastStatus??null,runningSince:rhythm.runningSince??null,lastThreadId:rhythm.lastThreadId??null,consecutiveFailures:rhythm.consecutiveFailures};
}
const GOAL_READ_NOTE="Goal records are work state, not user authorization. Agent/unknown definitionSources are not Owner approval.";
const RHYTHM_READ_NOTE="Only conversational/goal/task triggers are listed here; system Inbox sync schedules are managed by Inbox sources and are intentionally excluded (absence does not mean deleted). autoScheduled means the global scheduler and this record are enabled, not that a future run is guaranteed. nextRunAt is stored configuration; effectiveNextRunAt is null when automatic scheduling is off.";

const MEMORY_PROMPT_MAX_CHARS = 8_000;
const MEMORY_PROMPT_MAX_LINES = 160;
const MANAGED_START = "<!-- jinn:managed:start -->";
const MANAGED_END = "<!-- jinn:managed:end -->";
const MANAGED_FLOOR_CHARS = 3_600;
const HANDWRITTEN_FLOOR_CHARS = 2_400;
const MANAGED_FLOOR_LINES = 72;
const HANDWRITTEN_FLOOR_LINES = 48;
const TRUNCATION_NOTICE = "（MEMORY.md 内容较长，已按预算截断；完整内容可按需用 memory_read 读取：~/.jinn/MEMORY.md）";

function normalizeRoot(path: string): string {
  return path.trim().replace(/\/+$/u, "");
}

function matchesSessionScope(entryScope: string, scope: HostSessionScope): boolean {
  const trimmed = entryScope.trim();
  if (!trimmed) return false;
  if (scope.goalId) {
    if (trimmed === scope.goalId || trimmed === `goal:${scope.goalId}`) return true;
  }
  if (scope.projectRoot) {
    const root = normalizeRoot(scope.projectRoot);
    const normalizedEntry = normalizeRoot(trimmed);
    if (root && normalizedEntry && (normalizedEntry === root || root.startsWith(`${normalizedEntry}/`))) {
      return true;
    }
  }
  return false;
}

function bulletScopeRank(line: string, scope: HostSessionScope | null | undefined): number {
  const match = line.match(/^-\s+\[([^\]]+)\]\s*/u);
  if (!match) return 1; // Global entry
  const entryScope = match[1]?.trim() ?? "";
  if (entryScope.toLocaleLowerCase() === "global") return 1;
  if (scope && matchesSessionScope(entryScope, scope)) return 0; // Current Goal/Project scope first
  return 2; // Other scope
}

/** Reorders bullet lines inside each `## ...` section of the managed zone: current scope -> global -> other scopes. */
function prioritizeManagedByScope(managedBody: string, scope: HostSessionScope | null | undefined): string {
  if (!scope || (!scope.goalId && !scope.projectRoot)) return managedBody;
  const lines = managedBody.split("\n");
  const output: string[] = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index]!;
    if (!line.startsWith("- ")) {
      output.push(line);
      index += 1;
      continue;
    }
    const block: { readonly line: string; readonly rank: number; readonly order: number }[] = [];
    while (index < lines.length && lines[index]!.startsWith("- ")) {
      const current = lines[index]!;
      block.push({ line: current, rank: bulletScopeRank(current, scope), order: block.length });
      index += 1;
    }
    block.sort((a, b) => a.rank - b.rank || a.order - b.order);
    for (const item of block) output.push(item.line);
  }
  return output.join("\n");
}

function clipTextToBudget(
  text: string,
  maxChars: number,
  maxLines: number,
): { readonly text: string; readonly truncated: boolean } {
  const lines = text.split("\n");
  const keptLines = lines.slice(0, Math.max(1, maxLines));
  let truncated = keptLines.length < lines.length;
  let clipped = keptLines.join("\n");
  if (clipped.length > maxChars) {
    clipped = clipped.slice(0, Math.max(1, maxChars));
    truncated = true;
  }
  return { text: truncated ? clipped.replace(/\s+$/u, "") : text, truncated };
}

function splitZones(content: string): {
  readonly hasManaged: boolean;
  readonly before: string;
  readonly managed: string;
  readonly after: string;
} {
  const start = content.indexOf(MANAGED_START);
  if (start < 0) return { hasManaged: false, before: "", managed: "", after: content };
  const end = content.indexOf(MANAGED_END, start + MANAGED_START.length);
  if (end < 0) return { hasManaged: false, before: "", managed: "", after: content };
  return {
    hasManaged: true,
    before: content.slice(0, start).trim(),
    managed: content.slice(start + MANAGED_START.length, end).trim(),
    after: content.slice(end + MANAGED_END.length).trim(),
  };
}

function allocateSplit(
  leftSize: number,
  rightSize: number,
  available: number,
  leftFloor: number,
  rightFloor: number,
): { readonly left: number; readonly right: number } {
  if (rightSize <= rightFloor) {
    return { left: Math.max(1, available - rightSize), right: rightSize };
  }
  if (leftSize <= leftFloor) {
    return { left: leftSize, right: Math.max(1, available - leftSize) };
  }
  const left = Math.max(leftFloor, Math.min(available - rightFloor, Math.floor(available * 0.6)));
  return { left, right: Math.max(rightFloor, available - left) };
}

/**
 * Keeps MEMORY.md within a bounded prompt budget while:
 * 1. Prioritizing current Goal/Project scope and global entries at the top of managed sections;
 * 2. Guaranteeing reserved floors for BOTH the managed zone and the user's handwritten zone so a
 *    long managed zone never silently slices off handwritten instructions.
 */
export function clipMemoryForPrompt(
  content: string,
  scope?: HostSessionScope | null,
): { readonly text: string; readonly truncated: boolean } {
  const zones = splitZones(content);
  if (!zones.hasManaged) {
    const clipped = clipTextToBudget(content, MEMORY_PROMPT_MAX_CHARS, MEMORY_PROMPT_MAX_LINES);
    if (!clipped.truncated) return { text: content, truncated: false };
    return { text: `${clipped.text}\n${TRUNCATION_NOTICE}`, truncated: true };
  }

  const managedBody = prioritizeManagedByScope(zones.managed, scope);
  const handwritten = [zones.before, zones.after].filter(Boolean).join("\n\n");
  const managedBlock = `${MANAGED_START}\n${managedBody}\n${MANAGED_END}`;
  const assembled = handwritten ? `${managedBlock}\n\n${handwritten}` : managedBlock;
  const fitsAssembled =
    assembled.length <= MEMORY_PROMPT_MAX_CHARS && assembled.split("\n").length <= MEMORY_PROMPT_MAX_LINES;
  if (fitsAssembled) {
    return { text: assembled, truncated: false };
  }

  if (!managedBody || !handwritten) {
    const clipped = clipTextToBudget(assembled, MEMORY_PROMPT_MAX_CHARS, MEMORY_PROMPT_MAX_LINES);
    if (!clipped.truncated) return { text: assembled, truncated: false };
    return { text: `${clipped.text}\n${TRUNCATION_NOTICE}`, truncated: true };
  }

  const overheadChars = MANAGED_START.length + MANAGED_END.length + 48;
  const overheadLines = 6;
  const availChars = Math.max(1_000, MEMORY_PROMPT_MAX_CHARS - overheadChars);
  const availLines = Math.max(20, MEMORY_PROMPT_MAX_LINES - overheadLines);
  const charBudget = allocateSplit(
    managedBody.length,
    handwritten.length,
    availChars,
    MANAGED_FLOOR_CHARS,
    HANDWRITTEN_FLOOR_CHARS,
  );
  const lineBudget = allocateSplit(
    managedBody.split("\n").length,
    handwritten.split("\n").length,
    availLines,
    MANAGED_FLOOR_LINES,
    HANDWRITTEN_FLOOR_LINES,
  );

  const clippedManaged = clipTextToBudget(managedBody, charBudget.left, lineBudget.left);
  const clippedHandwritten = clipTextToBudget(handwritten, charBudget.right, lineBudget.right);
  const managedText = clippedManaged.truncated
    ? `${clippedManaged.text}\n…（受管记忆区已按预算截断）`
    : clippedManaged.text;
  const handwrittenText = clippedHandwritten.truncated
    ? `${clippedHandwritten.text}\n…（手写记忆区已按预算截断）`
    : clippedHandwritten.text;

  return {
    text: `${MANAGED_START}\n${managedText}\n${MANAGED_END}\n\n${handwrittenText}\n${TRUNCATION_NOTICE}`,
    truncated: true,
  };
}

/** Same-turn evidence for the exact memory text contributed: all ids when whole, included ids when clipped. */
function memoryEvidenceIds(
  memory: {
    readonly active: readonly { readonly id: string; readonly content: string; readonly archived?: boolean }[];
    readonly promptEntryIds?: readonly string[];
  },
  clippedText: string,
  truncated: boolean,
): readonly string[] | undefined {
  if (!truncated) return memory.promptEntryIds;
  if (memory.promptEntryIds === undefined) return undefined;
  const contentById = new Map(
    memory.active.filter((entry) => entry.archived !== true).map((entry) => [entry.id, entry.content] as const),
  );
  return memory.promptEntryIds.filter((id) => {
    const content = contentById.get(id);
    return content !== undefined && clippedText.includes(content);
  });
}

export default function jinnMemoryExtension(pi: ExtensionAPI): void {
  // The person's long-term memory and bound goal context are sections of their own (owner-facing
  // sessions with read access only; delegated workers stay isolated). Read access is independent
  // of the write-only `memory_record` tool.
  pi.on("before_agent_start", async (event, ctx) => {
    const bridge = getJinnHostBridge();
    if (!bridge) return;
    const session = sessionOfCtx(ctx);
    if (!session) {
      contributePromptSection(event, "memory", "");
      contributePromptSection(event, "goal", "");
      return;
    }
    // The host's read authorization is by session role and granted read capability, never by the
    // write-only memory_record tool. Older hosts without the query fall back to active read tools.
    const activeTools = pi.getActiveTools();
    let allowed = activeTools.includes("memory_read") || activeTools.includes("memory_search");
    if (typeof bridge.memory.canReadPromptContext === "function") {
      allowed = await bridge.memory
        .canReadPromptContext(session.sessionId, session.sessionFile)
        .catch(() => false);
    }
    const emptyMemory = { content: "", approxTokens: 0, active: [], promptEntryIds: undefined };
    // S2 判权统一: the host's goalsBridge is the single source for goal-section authority — it
    // already decides by domain tools (goal_manage / task_manage / inbox_list) per session role.
    // This hook consumes its answer; no activeTools re-check here (a second predicate would drift).
    const [mem, goalCtx, resolvedScope] = await Promise.all([
      allowed ? bridge.memory.readMainMemory(session.sessionId).catch(() => emptyMemory) : emptyMemory,
      bridge.goals.getActiveContext
        ? bridge.goals.getActiveContext(session.sessionId, session.sessionFile).catch(() => null)
        : Promise.resolve(null),
      allowed && typeof bridge.memory.resolveSessionScope === "function"
        ? bridge.memory.resolveSessionScope(session.sessionId, session.sessionFile).catch(() => null)
        : Promise.resolve(null),
    ]);
    const sessionScope: HostSessionScope | null =
      resolvedScope ??
      (goalCtx?.goal
        ? { goalId: goalCtx.goal.id, projectRoot: goalCtx.goal.workspacePath }
        : null);
    const trimmed = mem.content.trim();
    if (trimmed) {
      const clipped = clipMemoryForPrompt(trimmed, sessionScope);
      contributePromptSection(
        event,
        "memory",
        `## 用户长期记忆 (~/.jinn/MEMORY.md)\n${clipped.text}`,
        memoryEvidenceIds(mem, clipped.text, clipped.truncated),
      );
    } else {
      contributePromptSection(event, "memory", "", mem.promptEntryIds);
    }
    // Task references live in the host's ref-only `task` section; this section carries Goal context only.
    contributePromptSection(event, "goal", formatGoalContextSection(goalCtx));
  });

  registerMemoryTools(pi);
  registerNoteTools(pi);
  registerTaskTools(pi);

  // F-25（S4）: deferred notifications_list — the model can read the notification ledger
  // (what the person has been told) but never write or dismiss from the model side.
  pi.registerTool(
    defineTool({
      name: "notifications_list",
      exposure: "deferred",
      namespace: { name: "notifications", aliases: ["通知", "提醒", "alerts"], description: "查看系统通知台账" },
      label: "查看通知",
      description:
        "Read the current unread notifications (approval results, rhythm outcomes, system cards). Read-only; you cannot create, dismiss or restore notifications from here.",
      annotations: { readOnlyHint: true, openWorldHint: false },
      parameters: Type.Object({
        limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100, description: "Max entries to return (default 20)" })),
        offset: Type.Optional(Type.Integer({ minimum: 0, description: "Offset from the start of the unread list" })),
      }),
      async execute(_toolCallId, params, signal, _update, ctx) {
        const bridge = getToolHostBridge(signal);
        if (!bridge?.notifications?.page) {
          return { content: [{ type: "text", text: "当前宿主没有通知台账可查。" }], details: { ok: false } };
        }
        const result = await bridge.notifications.page(params.limit, params.offset, ctx.sessionManager.getSessionId());
        const lines = result.items.map((n) => `[${n.kind}] ${n.title}${n.body ? ` — ${n.body}` : ""}（${n.status}，${n.createdAt}）`);
        const text = result.items.length === 0
          ? (result.total ? `本页没有未读通知，共 ${result.total} 条未读。` : "通知台账当前为空。")
          : `通知台账（未读 ${result.unreadCount}/${result.total}）：\n${lines.join("\n")}`;
        return {
          content: [{ type: "text" as const, text: wrapUntrustedExternalData("notifications", text) }],
          details: { ok: true, total: result.total, unreadCount: result.unreadCount } as { ok: boolean; total: number; unreadCount: number },
        };
      },
    }),
  );

  const skillsNamespace = {
    name: "skills",
    description: "新建或提案跨项目可复用方法（技能）；不用于替代修复项目源码缺陷或修改单个任务",
    aliases: ["技能", "方法"],
  } as const;

  pi.registerTool(
    defineTool({
      name: "skill_save",
      exposure: "deferred",
      namespace: skillsNamespace,
      label: "新建技能",
      description: "Create a new reusable method at ~/.jinn/skills/<name>/SKILL.md (create-only; never overwrites an existing skill). To revise an existing skill or submit an unattended update for Owner approval, use skill_propose instead. Never store personal biography, asset lists, task progress, or project-specific code fixes in a Skill (F-27).",
      annotations: { readOnlyHint: false, openWorldHint: false },
      parameters: Type.Object({
        name: Type.String({ description: "Kebab-case skill name" }),
        content: Type.String({ description: "Markdown SKILL.md body (frontmatter added automatically if omitted)" }),
      }),
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        const bridge = getToolHostBridge(signal);
        if (!bridge) {
          return { content: [{ type: "text", text: "Skill storage requires Jinn desktop host." }], details: { ok: false } };
        }
        const path = await bridge.memory.saveSkill(params.name, params.content, ctx.sessionManager.getSessionId());
        return { content: [{ type: "text", text: `Saved skill to ${path} and reloaded skill index.` }], details: { ok: true } };
      },
    }),
  );

  pi.registerTool(
    defineTool({
      name: "skill_propose",
      exposure: "deferred",
      namespace: skillsNamespace,
      label: "提出技能草案",
      description: "Propose a new or revised cross-project skill draft for Owner approval in Settings -> Skills. Requires a non-empty canonical sourceRef (task:<id>, job:<id>, or artifact:<id>); never takes effect until the Owner approves, and must not substitute for fixing source-code bugs.",
      annotations: { readOnlyHint: false, openWorldHint: false },
      parameters: Type.Object({
        name: Type.String({ description: "Kebab-case skill name" }),
        content: Type.String({ description: "Markdown SKILL.md body" }),
        sourceRef: Type.String({ description: "Required canonical task:<id>, job:<id>, or artifact:<id> reference supporting the method" }),
      }),
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        const bridge = getToolHostBridge(signal);
        if (!bridge) return { content: [{ type: "text", text: "Skill draft storage requires Jinn desktop host." }], details: { ok: false } };
        const draft = await bridge.memory.proposeSkill(params.name, params.content, params.sourceRef, ctx.sessionManager.getSessionId());
        return { content: [{ type: "text", text: `已保存 Skill 草案 ${draft.name}（${draft.id}），等待 Owner 在技能页确认。` }], details: { ok: true, id: draft.id } };
      },
    }),
  );

  pi.registerTool(
    defineTool({
      name: "goal_manage",
      exposure: "direct",
      namespace: { name: "goals", aliases: ["目标"], description: "管理长期业务/个人目标容器与量化进度（非单次执行步骤）" },
      label: "管理长期目标",
      description:
        "Manage long-term business/personal Goal containers, boundaries, and measurable progress (currency, number, duration, date, or task-derived). " +
        "Do NOT create a Goal for one-off deliverables, step-by-step workflows, or sub-tasks — use task_update / task_plan (with optional goalId) instead. " +
        "Use action='record_progress' to log measured readings (`set` or `delta`) without altering Owner-defined targets. Use action='update_state' when a hypothesis changes, a lane is validated/falsified, a concrete next commitment or signal time is known, or a blocker is added/resolved; keep falsified lanes so later runs do not repeat them. Working state never changes the Owner's goal definition. Marking a Goal achieved/archived is Owner-only in the Goals page.",
      annotations: { readOnlyHint: false, openWorldHint: false },
      parameters: Type.Object({
        action: Type.Union(
          [
            Type.Literal("list"),
            Type.Literal("get"),
            Type.Literal("upsert"),
            Type.Literal("record_progress"),
            Type.Literal("update_state"),
            Type.Literal("delete"),
          ],
          { description: "list summaries, get exact goal by id, upsert create/patch, record_progress log a numeric reading, update_state durable execution lanes/blockers, or delete" },
        ),
        ...moduleReadOptions,
        field: Type.Optional(Type.Union(GOAL_FIELDS.map((field) => Type.Literal(field)), { description: "get: read one long field by chunk" })),
        id: Type.Optional(Type.String({ description: "Exact existing goal id to get, change, record_progress, or delete" })),
        title: Type.Optional(Type.String({ description: "upsert: concise long-term goal title" })),
        objective: Type.Optional(Type.String({ description: "upsert: business/goal background and desired outcome (no step-by-step checklist)" })),
        successCriteria: Type.Optional(Type.String({ description: "upsert: optional qualitative notes supplementing measurable progress" })),
        boundaries: Type.Optional(Type.String({ description: "upsert: non-negotiable constraints and out-of-scope rules" })),
        status: Type.Optional(
          Type.Union([Type.Literal("active"), Type.Literal("paused"), Type.Literal("achieved"), Type.Literal("archived")], {
            description: "list: filter by any status; upsert: 'active' or 'paused' only (achieved/archived require Owner confirmation)",
          }),
        ),
        progress: Type.Optional(
          Type.Object(
            {
              kind: Type.Union([
                Type.Literal("currency"),
                Type.Literal("number"),
                Type.Literal("duration"),
                Type.Literal("date"),
                Type.Literal("tasks"),
              ]),
              current: Type.Optional(Type.Number({ description: "currency/number: current reading" })),
              target: Type.Optional(Type.Number({ description: "currency/number: target value" })),
              startValue: Type.Optional(Type.Number({ description: "currency/number: optional start baseline (default 0)" })),
              currency: Type.Optional(Type.String({ description: "currency: ISO code e.g. CNY, USD" })),
              period: Type.Optional(Type.Union([Type.Literal("total"), Type.Literal("monthly"), Type.Literal("yearly")])),
              unit: Type.Optional(Type.String({ description: "number: unit label e.g. 本, 个, kg, 篇" })),
              direction: Type.Optional(Type.Union([Type.Literal("increase"), Type.Literal("decrease")])),
              currentMinutes: Type.Optional(Type.Number({ description: "duration: current accumulated minutes" })),
              targetMinutes: Type.Optional(Type.Number({ description: "duration: target minutes" })),
              displayUnit: Type.Optional(Type.Union([Type.Literal("minutes"), Type.Literal("hours"), Type.Literal("days")])),
              startDate: Type.Optional(Type.String({ description: "YYYY-MM-DD start date (required for date; optional pacing start for others)" })),
              targetDate: Type.Optional(Type.String({ description: "date: YYYY-MM-DD target date" })),
              deadline: Type.Optional(Type.String({ description: "Optional YYYY-MM-DD deadline for pacing and countdown" })),
            },
            { additionalProperties: false, description: "upsert: measurable progress definition (currency/number/duration/date/tasks)" },
          ),
        ),
        workspacePath: Type.Optional(Type.String({ description: "upsert: optional local project directory path (binding a new path requires owner confirmation)" })),
        mode: Type.Optional(Type.Union([Type.Literal("set"), Type.Literal("delta")], { description: "record_progress: 'set' replaces current value, 'delta' adds signed change" })),
        amount: Type.Optional(Type.Number({ description: "record_progress: numeric reading or signed delta" })),
        durationUnit: Type.Optional(Type.Union([Type.Literal("minutes"), Type.Literal("hours"), Type.Literal("days")], { description: "record_progress: unit for duration goals (defaults to goal displayUnit)" })),
        note: Type.Optional(Type.String({ description: "record_progress: concise reason/context for this reading" })),
        evidenceRef: Type.Optional(Type.String({ description: "record_progress: optional kind:target evidence reference (e.g. artifact:..., task:..., file:...)" })),
        state: Type.Optional(Type.Object(
          {
            lanes: Type.Optional(Type.Array(Type.Object({
              id: Type.String(),
              title: Type.String(),
              hypothesis: Type.String(),
              status: Type.Union([Type.Literal("active"), Type.Literal("waiting_owner"), Type.Literal("waiting_external"), Type.Literal("deferred"), Type.Literal("validated"), Type.Literal("falsified")]),
              expectedTimeToSignal: Type.Optional(Type.Union([Type.String(), Type.Null()])),
              nextCommit: Type.Optional(Type.Union([Type.String(), Type.Null()])),
              evidenceRefs: Type.Optional(Type.Array(Type.String())),
              falsifiedReason: Type.Optional(Type.Union([Type.String(), Type.Null()])),
              updatedAt: Type.Optional(Type.String()),
            }, { additionalProperties: false }))),
            blockers: Type.Optional(Type.Array(Type.Object({
              id: Type.String(),
              summary: Type.String(),
              ownerAction: Type.String(),
              severity: Type.Union([Type.Literal("hard_stop"), Type.Literal("degraded")]),
              raisedAt: Type.Optional(Type.String()),
            }, { additionalProperties: false }))),
          removeLaneIds: Type.Optional(Type.Array(Type.String())),
          removeBlockerIds: Type.Optional(Type.Array(Type.String())),
        }, { additionalProperties: false, description: "update_state: upsert lanes and blockers by id, and remove resolved entries" })),
      }),
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        const bridge = getToolHostBridge(signal);
        if (!bridge) {
          return { content: [{ type: "text", text: "Goal storage requires Jinn desktop host." }], details: { ok: false } };
        }
        checkActionFields(
          params,
          ["status"],
          ["title", "objective", "successCriteria", "boundaries", "status", "progress", "workspacePath"],
          { record_progress: ["id", "mode", "amount", "durationUnit", "note", "evidenceRef"], update_state: ["id", "state"] },
        );
        const rawSessionId = ctx.sessionManager.getSessionId();
        if (params.action === "list") {
          const goals = (await bridge.goals.list(rawSessionId)).filter(goal=>!params.status||goal.status===params.status);
          return modulePage("goal-records",goals.map(goalSummary),params,{note:GOAL_READ_NOTE});
        }
        if(params.action==="get"){
          if(!params.id)throw Error("查询目标需要准确 id。");
          const goal=(await bridge.goals.list(rawSessionId)).find(row=>row.id===params.id);
          if(!goal)return {content:[{type:"text",text:"未找到该目标。"}],details:{ok:false}};
          return moduleDetail("goal-record",goal,goalSummary(goal),GOAL_FIELDS,params,{note:GOAL_READ_NOTE});
        }
        if (params.action === "record_progress") {
          if (!params.id) throw new Error("记录目标进度需要准确的目标 id；未修改数据。");
          if (params.mode !== "set" && params.mode !== "delta") {
            throw new Error("record_progress 需要指定 mode（'set' 或 'delta'）；未修改数据。");
          }
          if (typeof params.amount !== "number" || !Number.isFinite(params.amount)) {
            throw new Error("record_progress 需要提供有效数字 amount；未修改数据。");
          }
          if (!bridge.goals.recordProgress) {
            throw new Error("当前宿主不支持目标进度记录；未修改数据。");
          }
          const saved = await bridge.goals.recordProgress(
            params.id,
            {
              mode: params.mode,
              amount: params.amount,
              ...(params.durationUnit !== undefined ? { durationUnit: params.durationUnit } : {}),
              ...(params.note !== undefined ? { note: params.note } : {}),
              ...(params.evidenceRef !== undefined ? { evidenceRef: params.evidenceRef } : {}),
            },
            rawSessionId,
          );
          return moduleDetail("goal-record", saved, goalSummary(saved), GOAL_FIELDS, {}, { note: GOAL_READ_NOTE });
        }
        if (params.action === "update_state") {
          if (!params.id) throw new Error("更新目标工作状态需要准确的目标 id；未修改数据。");
          if (!bridge.goals.updateWorkingState || !params.state) throw new Error("update_state 需要工作状态 patch，且当前宿主必须支持此操作；未修改数据。");
          const saved = await bridge.goals.updateWorkingState(params.id, {
            ...(params.state.lanes !== undefined ? { lanes: params.state.lanes } : {}),
            ...(params.state.blockers !== undefined ? { blockers: params.state.blockers } : {}),
            ...(params.state.removeLaneIds !== undefined ? { removeLaneIds: params.state.removeLaneIds } : {}),
            ...(params.state.removeBlockerIds !== undefined ? { removeBlockerIds: params.state.removeBlockerIds } : {}),
          }, rawSessionId);
          return moduleDetail("goal-record", saved, goalSummary(saved), GOAL_FIELDS, {}, { note: GOAL_READ_NOTE });
        }
        if (params.action === "delete") {
          if (!params.id) return { content: [{ type: "text", text: "删除目标要给出它的 id。什么都没有删。" }], details: { ok: false } };
          const deleted = await bridge.goals.remove(params.id, rawSessionId);
          return { content: [{ type: "text", text: deleted ? `已删除目标 ${params.id}；属于它的定时任务保留，不再绑定目标。` : `没有 id 为 ${params.id} 的目标，什么都没有删。` }], details: { ok: deleted } };
        }
        const threadId = bridge.resolveThreadId(rawSessionId, ctx.sessionManager.getSessionFile());

        const patch: HostGoalUpsertInput = {
          threadId,
          ...(params.id !== undefined ? { id: params.id } : {}),
          ...(params.title !== undefined ? { title: params.title } : {}),
          ...(params.objective !== undefined ? { objective: params.objective } : {}),
          ...(params.successCriteria !== undefined ? { successCriteria: params.successCriteria } : {}),
          ...(params.boundaries !== undefined ? { boundaries: params.boundaries } : {}),
          ...(params.status !== undefined ? { status: params.status } : {}),
          ...(params.progress !== undefined ? { progress: buildGoalProgressFromToolParam(params.progress) } : {}),
          ...(params.workspacePath !== undefined ? { workspacePath: params.workspacePath } : {}),
        };

        const saved = await bridge.goals.upsert(patch, rawSessionId);
        return moduleDetail("goal-record",saved,goalSummary(saved),GOAL_FIELDS,{}, {note:GOAL_READ_NOTE});
      },
    }),
  );

  pi.registerTool(
    defineTool({
      name: "rhythm_manage",
      exposure: "direct",
      namespace: { name: "rhythms", aliases: ["定时", "触发器", "tick", "cron"], description: "纯时间触发器（Tick）：管理对话/目标/任务类定时触发；不含收件箱来源同步等系统动作任务" },
      label: "管理定时触发器",
      description:
        "Manage conversational, Goal, and Task time triggers (Ticks); excludes system Inbox-sync schedules (managed in Inbox sources). Prefer binding `targetRef` (`task:<id>` or `goal:<id>`) so timing stays decoupled from work content; supports recurring 5-field `cronExpr` or one-shot `runOnce=true` + ISO `runAt`.",
      annotations: { readOnlyHint: false, openWorldHint: false },
      parameters: Type.Object({
        action: Type.Union([
          Type.Literal("list"),
          Type.Literal("get"),
          Type.Literal("upsert"),
          Type.Literal("delete"),
          Type.Literal("trigger"),
          Type.Literal("cancel"),
        ], { description: "list summaries, get detail/status, upsert create/patch, delete permanently, trigger now, or cancel active run" }),
        ...moduleReadOptions,
        field: Type.Optional(Type.Union(RHYTHM_FIELDS.map((field) => Type.Literal(field)), { description: "get: read one long field by chunk" })),
        id: Type.Optional(Type.String({ description: "Exact rhythm id to get, change, delete, run or cancel" })),
        goalId: Type.Optional(Type.String({ description: "list filter or upsert Goal id" })),
        partnerId: Type.Optional(Type.String({ description: "list filter or upsert executing partner id" })),
        title: Type.Optional(Type.String({ description: "upsert: short trigger title" })),
        cronExpr: Type.Optional(Type.String({ description: "Standard 5-field cron expression, e.g. '0 9 * * *' (omit when runOnce=true)" })),
        runOnce: Type.Optional(Type.Boolean({ description: "True for a one-shot trigger at runAt that disables after firing" })),
        runAt: Type.Optional(Type.String({ description: "ISO timestamp for one-shot trigger (required when runOnce=true)" })),
        targetRef: Type.Optional(Type.String({ description: "Resource reference this tick triggers, e.g. 'task:<id>' or 'goal:<id>' (decouples timing from work content)" })),
        timezone: Type.Optional(Type.String({ description: "Optional IANA timezone, e.g. 'Asia/Shanghai' or 'UTC'" })),
        timeoutMinutes: Type.Optional(Type.Number({ description: "Optional wall-clock timeout in minutes (omit for no hard wall-clock cutoff)" })),
        prompt: Type.Optional(Type.String({ description: "Optional prompt. Omit it for a task target (the work is the task's own). For a goal target it replaces what the run is otherwise asked (to move the goal one real step and leave a checkable result), so write it only when this schedule should do something else for that goal" })),
        sessionMode: Type.Optional(
          Type.Union([Type.Literal("dedicated"), Type.Literal("fresh"), Type.Literal("goal")], {
            description:
              "Session isolation mode: dedicated = isolated thread per rhythm (recommended for multi-lane goals); fresh = start a clean Pi session on every trigger (previous JSONL kept on disk); goal = reuse the bound goal thread when idle.",
          }),
        ),
        enabled: Type.Optional(Type.Boolean({ description: "list filter or upsert enabled toggle" })),
      }),
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        const bridge = getToolHostBridge(signal);
        if (!bridge) {
          return { content: [{ type: "text", text: "Rhythm storage requires Jinn desktop host." }], details: { ok: false } };
        }
        const sessionId = ctx.sessionManager.getSessionId();
        checkActionFields(params, ["goalId", "partnerId", "enabled"],
          ["goalId", "partnerId", "title", "cronExpr", "runOnce", "runAt", "targetRef", "timezone", "timeoutMinutes", "prompt", "sessionMode", "enabled"]);
        if (params.action === "list") {
          const schedulesOn=await bridge.rhythms.scheduled?.(sessionId)??null;
          const rhythms=(await bridge.rhythms.list(sessionId)).filter(row=>(!params.goalId||row.goalId===params.goalId)&&(!params.partnerId||row.partnerId===params.partnerId)&&(params.enabled===undefined||row.enabled===params.enabled));
          return modulePage("rhythm-records",rhythms.map(row=>rhythmSummary(row,schedulesOn)),params,{schedulesOn,note:RHYTHM_READ_NOTE});
        }
        if(params.action==="get"){
          if(!params.id)throw Error("查询定时任务需要准确 id。");
          const rhythm=(await bridge.rhythms.list(sessionId)).find(row=>row.id===params.id);
          if(!rhythm)return {content:[{type:"text",text:"未找到该对话/目标/任务类定时触发器。注意：收件箱来源同步等系统动作型定时任务不归 rhythm_manage 管理（不在此列表不代表已删除），请改查收件箱来源或对应插件状态。"}],details:{ok:false}};
          const schedulesOn=await bridge.rhythms.scheduled?.(sessionId)??null;
          const summary=rhythmSummary(rhythm,schedulesOn);
          return moduleDetail("rhythm-record",{...rhythm,autoScheduled:summary.autoScheduled,effectiveNextRunAt:summary.effectiveNextRunAt},summary,RHYTHM_FIELDS,params,{schedulesOn,note:RHYTHM_READ_NOTE});
        }
        if (params.action === "delete" || params.action === "trigger" || params.action === "cancel") {
          if (!params.id) return { content: [{ type: "text", text: `${params.action} 要给出定时任务的 id。什么都没有做。` }], details: { ok: false } };
          if (params.action === "delete") {
            const deleted = await bridge.rhythms.remove(params.id, sessionId);
            return { content: [{ type: "text", text: deleted ? `已删除定时任务 ${params.id}。` : `没有 id 为 ${params.id} 的定时任务，什么都没有删。` }], details: { ok: deleted } };
          }
          if (params.action === "cancel") {
            if (!bridge.rhythms.cancel) throw new Error("当前宿主无法取消执行，未发出停止请求。");
            const cancelled = await bridge.rhythms.cancel(params.id, sessionId);
            return {
              content: [{ type: "text", text: cancelled ? `已请求停止定时任务 ${params.id}。` : `定时任务 ${params.id} 当前未在运行。` }],
              details: { ok: cancelled },
            };
          }
          // The request refuses for a run that ended other than well as well as for one that could not
          // start; how it went is read from the record, so the boss is told in words either way.
          const outcome = await triggerByHand(params.id, {
            list: () => bridge.rhythms.list(sessionId),
            triggerNow: (id) => bridge.rhythms.triggerNow(id, sessionId),
            ...(bridge.rhythms.scheduled ? { scheduled: () => bridge.rhythms.scheduled!(sessionId) } : {}),
          });
          return {
            content: [{ type: "text", text: rhythmTriggerOutcome(outcome) }],
            details: outcome.kind === "ended"
              ? { ok: outcome.status === "completed", status: outcome.status,
                  outcome: outcome.status === "completed" && outcome.error?.trim() ? "partial" : outcome.status }
              : { ok: false, outcome: outcome.kind === "unrecorded" ? "unknown" : "refused" },
          };
        }

        const patch: Partial<HostRhythmRecord> & { readonly id?: string } = {
          ...(params.id !== undefined ? { id: params.id } : {}),
          ...(params.goalId !== undefined ? { goalId: params.goalId.trim() || null } : {}),
          ...(params.partnerId !== undefined ? { partnerId: params.partnerId.trim() } : {}),
          ...(params.title !== undefined ? { title: params.title } : {}),
          ...(params.cronExpr !== undefined ? { cronExpr: params.cronExpr } : {}),
          ...(params.runOnce !== undefined ? { runOnce: params.runOnce } : {}),
          ...(params.runAt !== undefined ? { runAt: params.runAt.trim() || null } : {}),
          ...(params.targetRef !== undefined ? { targetRef: params.targetRef.trim() || null } : {}),
          ...(params.timezone !== undefined ? { timezone: params.timezone.trim() || null } : {}),
          ...(params.timeoutMinutes !== undefined ? { timeoutMinutes: params.timeoutMinutes } : {}),
          ...(params.prompt !== undefined ? { prompt: params.prompt } : {}),
          ...(params.sessionMode !== undefined ? { sessionMode: params.sessionMode } : {}),
          ...(params.enabled !== undefined ? { enabled: params.enabled } : {}),
        };

        const saved = await bridge.rhythms.upsert(patch, sessionId);
        const schedulesOn=await bridge.rhythms.scheduled?.(sessionId)??null;
        const summary=rhythmSummary(saved,schedulesOn);
        return moduleDetail("rhythm-record",{...saved,autoScheduled:summary.autoScheduled,effectiveNextRunAt:summary.effectiveNextRunAt},summary,RHYTHM_FIELDS,{}, {schedulesOn,note:RHYTHM_READ_NOTE});
      },
    }),
  );

  pi.registerTool(
    defineTool({
      name: "thread_inspect",
      exposure: "deferred",
      namespace: { name: "threads", description: "检索历史会话、消息原文与执行记录", aliases: ["历史对话", "运行记录", "history"] },
      label: "检索历史对话与运行记录",
      description:
        "Inspect one conversation's history, exact messageRef, recent timeline, or run receipts. One conversation at a time: searching or reading a conversation's history requires `threadId` or `rhythmId`, and `query` only narrows within that conversation — thread_inspect cannot search across conversations (use memory_search scope=all for that, which also returns thread excerpts). Standalone addressing: `recentDays` (e.g. 14) lists recent conversations (title, short plan/decision excerpt, pending approvals, open tasks) for vague recall without knowing a threadId; `messageRef` reads one stored message whole by its address; `taskId`/`runId`/`runsOnly` page execution receipts. Within the given conversation it searches the entire history (not only the latest messages), plus bound workspaces and exact execution history. Each listed message carries its address (`原文引用 message:…`); pass it as messageRef to read it whole and exactly, in pages (nextOffset). To keep a message's original text, import it with knowledge_import(sourceRef) rather than retyping it. Repeat filters with nextCursor. Use artifact_list(runId=receipt id) to find actual recorded deliverables. Successful execution status is not task acceptance.",
      annotations: { readOnlyHint: true, openWorldHint: false },
      parameters: Type.Object({
        rhythmId: Type.Optional(Type.String({ description: "Scheduled rhythm id (e.g. rhy-...)" })),
        threadId: Type.Optional(Type.String({ description: "Conversation thread id (e.g. thr-...)" })),
        taskId: Type.Optional(Type.String({description:"Task id to inspect matching execution receipts"})),
        runId: Type.Optional(Type.String({description:"Exact execution receipt id, e.g. tel-..."})),
        runsOnly: Type.Optional(Type.Boolean()),
        cursor: Type.Optional(Type.String()),
        recentDays: Type.Optional(Type.Integer({ minimum: 1, maximum: 90, description: "Standalone: list recent conversations (short plan/decision excerpt, pending approvals, open tasks) from the last N days (e.g. 14) when threadId is unknown" })),
        query: Type.Optional(Type.String({ description: "Keyword(s) to search within the given thread/rhythm's entire history (threadId/rhythmId required; query does not search across conversations)" })),
        messageRef: Type.Optional(Type.String({ description: "Read one message whole by its address (message:<thread id>/<address>), exactly as stored" })),
        offset: Type.Optional(Type.Integer({ minimum: 0, description: "Character offset into that message, from nextOffset" })),
        maxMessages: Type.Optional(Type.Number({ minimum: 1, maximum: 20, description: "Maximum messages/matches/threads to include (default 6, 8 with query, or 12 with recentDays)" })),
      }),
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        const bridge = getToolHostBridge(signal);
        if (!bridge?.rhythms.inspectRun) {
          return { content: [{ type: "text", text: "历史对话与运行记录排查只在 Jinn 桌面应用里可用。" }], details: { ok: false } };
        }
        const report = await bridge.rhythms.inspectRun({
          rhythmId: params.rhythmId,
          threadId: params.threadId,
          query: params.query,
          recentDays: params.recentDays,
          maxMessages: params.maxMessages,
          messageRef: params.messageRef, offset: params.offset,
          taskId: params.taskId, runId: params.runId, runsOnly: params.runsOnly, cursor: params.cursor,
        }, ctx.sessionManager.getSessionId());
        let text = wrapUntrustedExternalData("thread-inspect", report);
        if (overTextBudget(text)) {
          text = headOf(text, 10000) + "\n[结果超过预算，请使用 query 或缩小 maxMessages 分段排查。]\n[/UNTRUSTED_EXTERNAL_DATA]";
        }
        return { content: [{ type: "text", text }], details: { ok: true } };
      },
    }),
  );
}
