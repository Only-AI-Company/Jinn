import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { createHash } from "node:crypto";
import type { HostModelSelection, HostPartnerConfig, HostPartnerJobRecord, HostPartnerRuntimeInfo } from "../../host-sdk/src/index";
import { getJinnHostBridge, getToolHostBridge, headOf, overTextBudget, wrapUntrustedExternalData } from "../../host-sdk/src/index";

/**
 * The model a change sets: left out means untouched, `null` for both fields clears it, both set it.
 */
function modelFrom(params: { provider?: string | null; modelId?: string | null }): HostModelSelection | null | undefined {
  const { provider, modelId } = params;
  if (provider === undefined && modelId === undefined) return undefined;
  if (provider === null && modelId === null) return null;
  if (typeof provider === "string" && provider && typeof modelId === "string" && modelId) return { provider, modelId };
  throw new Error("设置模型要同时给出 provider 与 modelId；清除模型把两者都设为 null。");
}

const jobStatuses=["queued","running","completed","failed","cancelled","needs_user"] as const;
const configFields=["description","allowedTools","defaultSkills","record","sessionConfig"] as const;
const jobFields=["prompt","expectedOutput","contextRefs","dispatchManifestJson","resultSummary","artifacts","tokenUsageJson","record"] as const;
const isSafePartnerId=(id:string):boolean=>id.trim().length>0&&!/[\\/\u0000-\u001f]/u.test(id);
const configRevision=(partners:unknown)=>createHash("sha256").update(JSON.stringify(partners)).digest("hex");
const isActive=(job:HostPartnerJobRecord)=>job.status==="queued"||job.status==="running";
function jobOutcome(job:HostPartnerJobRecord){return isActive(job)?"pending":job.status;}
function jobSummary(job:HostPartnerJobRecord){
  return {id:job.id,ref:"job:"+job.id,parentThreadId:job.parentThreadId,partnerId:job.partnerId,status:job.status,outcome:jobOutcome(job),
    promptPreview:headOf(job.prompt,240),expectedOutputPreview:headOf(job.expectedOutput??"",180),contextRefCount:job.contextRefs?.length??0,resultPreview:headOf(job.resultSummary??"",360),cwd:headOf(job.cwd,240),artifactCount:job.artifacts.length,
    createdAt:job.createdAt,finishedAt:job.finishedAt};
}
function encodedJob(value:unknown,source:string){return wrapUntrustedExternalData("partner-job:"+source,JSON.stringify(value));}
function jobAgentRecord(job:HostPartnerJobRecord): Record<string, unknown> {
  return Object.fromEntries(Object.entries(job).filter(([key]) => key !== "runtime"));
}
function jobReceipt(job:HostPartnerJobRecord, extra?: Readonly<Record<string, unknown>>){
  const merged = extra ? { ...jobAgentRecord(job), ...extra } : jobAgentRecord(job);
  const full=encodedJob({...merged,ref:"job:"+job.id,outcome:jobOutcome(job)},job.id);
  const text=overTextBudget(full)?encodedJob({...jobSummary(job),...(extra ?? {}),summaryOnly:true,fields:jobFields,howToContinue:"Read partner_status with jobId, field, offset and expectedFinishedAt from this receipt. Artifacts and record are JSON strings. Continue nextOffset until null."},job.id):full;
  if(overTextBudget(text))throw Error("伙伴任务回执超过输出预算；请按 ID 查询。");
  return {content:[{type:"text" as const,text}],details:{ok:true,outcome:jobOutcome(job),jobStatus:job.status}};
}
function notFound(jobId:string){
  return {content:[{type:"text" as const,text:JSON.stringify({jobId,outcome:"not_found",message:"未找到该伙伴任务；没有证据表明它在执行。"})}],details:{ok:true,outcome:"not_found"}};
}
/** Offset counts Unicode code points. Never split a surrogate pair or silently spill a long result. */
function boundedField(raw:string,offset:number,encode:(chunk:string,nextOffset:number|null)=>string){
  const chars=Array.from(raw);
  if(offset>chars.length||offset<0||!Number.isSafeInteger(offset))throw Error("字段读取位置无效。");
  let end=Math.min(offset+1500,chars.length);
  for(;;){
    const text=encode(chars.slice(offset,end).join(""),end<chars.length?end:null);
    if(!overTextBudget(text))return text;
    if(end<=offset+1)throw Error("字段片段超过工具预算。");
    end=offset+Math.floor((end-offset)/2);
  }
}
function partnerAgentRecord(partner: HostPartnerConfig): Record<string, unknown> {
  const implementationFields = new Set(["runtime", "runtimeServerId", "acpCommand", "acpArgs", "cliPresetId"]);
  return Object.fromEntries(Object.entries(partner).filter(([key]) => !implementationFields.has(key)));
}

function partnerSummary(
  partner:HostPartnerConfig,
  active:Readonly<Record<string,number>>|null,
  pools:Readonly<Record<string,number>>,
  runtimes:readonly HostPartnerRuntimeInfo[],
  preflight?:{readonly ok:boolean;readonly detail:string}|null,
){
  const pool=partner.resourcePoolId??null;
  return {id:partner.id,ref:"partner:"+partner.id,name:headOf(partner.name,160),role:partner.role,descriptionPreview:headOf(partner.description,240),
    enabled:partner.enabled,capabilities:partner.capabilities??[],resourcePoolId:pool,poolActiveJobs:pool?(pools[pool]??0):null,
    activeJobs:active===null?null:active[partner.id]??0,readOnlyWorkspace:partner.readOnlyWorkspace===true,model:partner.model,defaultCwd:partner.defaultCwd?headOf(partner.defaultCwd,180):null,
    runtimeAvailable:runtimes.find(runtime=>runtime.id===partner.runtime)?.available??null,
    ...(preflight!==undefined?{preflight,readyForDelegation:partner.enabled&&partner.role!=="boss"&&Boolean(preflight?.ok)}:{})};
}

export default function jinnPartnersExtension(pi: ExtensionAPI): void {
  // Registered per session: it keeps the classifier it started with, whatever is switched off meanwhile.
  // Prevent silent command execution setup: configuring external CLI/ACP partner commands requires approval
  pi.on("session_start", (_event, ctx) => {
    const bridge = getJinnHostBridge();
    if (!bridge) return;
    bridge.safety.registerRiskClassifier(ctx.sessionManager.getSessionId(), "partner_manage", (input) => {
      const runtime = typeof input.runtime === "string" ? input.runtime : "";
      const hasExternalCmd =
        (runtime.length > 0 && runtime !== "pi-session") ||
        Array.isArray(input.acpArgs) ||
        (typeof input.acpCommand === "string" && input.acpCommand.trim().length > 0) ||
        (typeof input.cliPresetId === "string" && input.cliPresetId.trim().length > 0);
      if (hasExternalCmd) {
        return { irreversibleOutward: true, labelHint: `配置外部执行驱动: ${runtime || "acp"}` };
      }
      // A partner the person switched off stays off until they say otherwise: switching it back on
      // from a run is asked of them, like any other decision that was theirs.
      if (input.enabled === true && typeof input.id === "string") {
        return bridge.partners.list(ctx.sessionManager.getSessionId()).then(
          (partners) => {
            const existing = partners.find((partner) => partner.id === input.id);
            return existing && !existing.enabled
              ? { irreversibleOutward: true, labelHint: `启用被本人关闭的伙伴「${existing.name}」` }
              : { irreversibleOutward: false };
          },
          () => ({ irreversibleOutward: true, labelHint: "无法核实伙伴启用状态，需确认" }),
        );
      }
      return { irreversibleOutward: false };
    });
  });

  const partnersNamespace = {
    name: "partners",
    aliases: ["伙伴", "管理伙伴", "模型", "人设", "配置", "worker", "delegate"],
    description: "委派与管理执行伙伴：派发任务、等待完成、查状态、取消与配置",
  };

  pi.registerTool(
    defineTool({
      name: "partner_list",
      exposure: "deferred",
      namespace: partnersNamespace,
      label: "查看伙伴清单",
      annotations: { readOnlyHint: true, openWorldHint: false },
      description: "List configured partners, inspect an exact partnerId, or run health and ACP probes. Enabled partner summaries are already in session context; filter by enabled/role/capability/search for full config, activeJobs, poolActiveJobs, capabilities, and readOnlyWorkspace. Listing does not run health probes by default; pass checkHealth=true with exact partnerId only when explicitly requested. Partner creation, extension selection and implementation setup belong in the Partners page. For long configuration use field/offset/revision. Select by actual role, capabilities, authorization and pool load.",
      parameters: Type.Object({
        partnerId:Type.Optional(Type.String()),
        capability:Type.Optional(Type.String({ description: "Filter by capability label (presets: design / review / implement / research, or any custom domain capability)" })),
        enabled:Type.Optional(Type.Boolean()),
        role:Type.Optional(Type.Union([Type.Literal("boss"),Type.Literal("worker")])),
        search:Type.Optional(Type.String()),
        inspectSessionConfig:Type.Optional(Type.Boolean({description:"With exact partnerId, ask its selected implementation for advertised models and configuration choices without inference"})),
        checkHealth:Type.Optional(Type.Boolean({description:"Only with partnerId; connection preflight, not inference success"})),
        limit:Type.Optional(Type.Integer({minimum:1,maximum:100})),
        offset:Type.Optional(Type.Integer({minimum:0})),
        revision:Type.Optional(Type.String()),
        field:Type.Optional(Type.Union([Type.Literal("description"),Type.Literal("allowedTools"),Type.Literal("defaultSkills"),Type.Literal("record"),Type.Literal("sessionConfig")])),
      }),
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        const bridge=getToolHostBridge(signal);
        if(!bridge)throw Error("伙伴宿主不可用。");
        const sessionId = ctx.sessionManager.getSessionId();
        const [partners,pools,active]=await Promise.all([
          bridge.partners.list(sessionId),
          typeof bridge.partners.resourcePoolLoad==="function"?bridge.partners.resourcePoolLoad(sessionId):Promise.resolve({} as Readonly<Record<string,number>>),
          bridge.partners.activePartnerLoad?.(sessionId)??Promise.resolve(null),
        ]);
        const offset=params.offset??0;
        if(params.partnerId){
          const partner=partners.find(row=>row.id===params.partnerId);
          if(!partner)return {content:[{type:"text",text:JSON.stringify({partnerId:params.partnerId,outcome:"not_found"})}],details:{ok:true,outcome:"not_found"}};
          if(params.field==="sessionConfig"){
            if(!bridge.partners.probeSessionConfig)throw Error("宿主不支持所选伙伴实现的配置探测。");
            const config=await bridge.partners.probeSessionConfig(partner.id, undefined, sessionId);
            const revision=configRevision(config);
            if((offset>0&&!params.revision)||(params.revision&&params.revision!==revision))throw Error("会话配置已变化，请重新读取第一页。");
            const text=boundedField(JSON.stringify(config??null),offset,(chunk,nextOffset)=>JSON.stringify({partnerId:partner.id,field:params.field,revision,offset,chunk,nextOffset}));
            return {content:[{type:"text",text}],details:{ok:true,outcome:"ok"}};
          }
          const revision=configRevision(partner);
          if((offset>0&&!params.revision)||(params.revision&&params.revision!==revision))throw Error("伙伴配置已变化或续读缺少 revision，请重新读取。");
          const summary=partnerSummary(partner,active,pools,[]);
          if(params.field){
            const value=params.field==="record"?partnerAgentRecord(partner):partner[params.field];
            const raw=typeof value==="string"?value:JSON.stringify(value??null);
            const text=boundedField(raw,offset,(chunk,nextOffset)=>JSON.stringify({partnerId:partner.id,field:params.field,revision,offset,chunk,nextOffset}));
            return {content:[{type:"text",text}],details:{ok:true,outcome:"ok"}};
          }
          if(offset>0)throw Error("配置续读需要 field。");
          const health=params.checkHealth?await bridge.partners.checkHealth?.(partner.id, sessionId)??null:null;
          const preflight=health?{ok:health.ok,detail:headOf(health.detail,400)}:null;
          const sessionConfig=params.inspectSessionConfig?await bridge.partners.probeSessionConfig?.(partner.id, undefined, sessionId)??null:undefined;
          const full=JSON.stringify({sessionConfig,partner:{...summary,...partnerAgentRecord(partner)},revision,preflight,preflightIsRuntimeTest:false});
          const text=(overTextBudget(full)||(sessionConfig!==undefined&&JSON.stringify(sessionConfig).length>6000))?JSON.stringify({partner:summary,revision,preflight,summaryOnly:true,fields:configFields,sessionConfigAvailable:sessionConfig!==undefined,howToContinue:"Use partnerId and field. For sessionConfig start without revision, then use the returned revision and nextOffset."}):full;
          if(overTextBudget(text))throw Error("伙伴详情超过输出预算。");
          return {content:[{type:"text",text}],details:{ok:true,outcome:"ok"}};
        }
        if(params.field||params.checkHealth||params.inspectSessionConfig)throw Error("字段读取或实际健康预检需要 partnerId。");
        const needle=params.search?.trim().toLocaleLowerCase();
        const filtered=partners.filter(row=>(params.enabled===undefined||row.enabled===params.enabled)&&(!params.role||row.role===params.role)&&(!params.capability||row.capabilities?.includes(params.capability))&&(!needle||[row.id,row.name,row.description].some(value=>value.toLocaleLowerCase().includes(needle)))).sort((a,b)=>a.id.localeCompare(b.id));
        const revision=configRevision(filtered);
        if((offset>0&&!params.revision)||(params.revision&&params.revision!==revision)||offset>filtered.length)throw Error("伙伴列表已变化或分页无效，请重新查询第一页。");
        let end=Math.min(filtered.length,offset+(params.limit??20));
        const pageSlice=filtered.slice(offset,end);
        const preflightMap=new Map<string,{readonly ok:boolean;readonly detail:string}>();
        for(;;){
          const rows=filtered.slice(offset,end).map(row=>partnerSummary(row,active,pools,[],preflightMap.get(row.id)));
          // Full load when small; if the pool directory itself is large, only expose page pools.
          const fullPools=JSON.stringify(pools).length<2000;
          const poolPage=fullPools?pools:Object.fromEntries(rows.flatMap(row=>row.resourcePoolId?[[row.resourcePoolId,row.poolActiveJobs??0]]:[]));
          const text=JSON.stringify({partners:rows,resourcePoolLoad:poolPage,resourcePoolLoadPartial:!fullPools,total:filtered.length,revision,offset,nextOffset:end<filtered.length?end:null,summaryOnly:true,preflightIsRuntimeTest:false});
          if(!overTextBudget(text))return {content:[{type:"text",text}],details:{ok:true,outcome:"ok"}};
          if(end<=offset+1)throw Error("单条伙伴摘要超过输出预算。");
          end=offset+Math.floor((end-offset)/2);
        }
      },
    }),
  );

  pi.registerTool(
    defineTool({
      name: "partner_delegate",
      exposure: "direct",
      namespace: partnersNamespace,
      label: "派发伙伴任务",
      description:
        "Delegate a bounded task asynchronously to an enabled partner (use an enabled partnerId already shown in session context; query partner_list only if unlisted or needing full config/health check). " +
        "For collaborated tasks after task_collaborate(arrange -> start), pass collaboration={taskId, expectedRevision, operationId} using the latest revision from task_read(action='card') and a fresh operationId; otherwise run a standalone delegation. Note: collaboration dispatch tracks the job on task_collaboration.activeJobId (tasks.partnerJobId remains null for collaborated cards — do not manually write partnerJobId via task_update). " +
        "For parallel writable jobs, create isolated directories outside any in-flight job's cwd (not nested inside it). " +
        "contextRefs: only explicit attachment:/file:/artifact:/url: refs. " +
        "Execution runs in the background and automatically notifies this conversation when finished or needing user input; return control to the user right away instead of blocking. Use partner_status(jobId) to inspect live progress, or partner_wait(jobId) only when a short synchronous wait is explicitly desired.",
      annotations: { readOnlyHint: false, openWorldHint: false },
      parameters: Type.Object({
        partnerId: Type.String({ minLength: 1, description: "Enabled partner id from session context (or from partner_list when unlisted)" }),
        prompt: Type.String({ minLength: 1, maxLength: 30000, description: "Concrete task objective and instructions" }),
        expectedOutput: Type.Optional(Type.String({ maxLength: 4000, description: "Expected deliverable and acceptance criteria" })),
        contextRefs: Type.Optional(Type.Array(Type.String({ maxLength: 2048 }), { maxItems: 16, uniqueItems: true, description: "Explicitly selected resource refs only: attachment:<id>, file:<path>, artifact:<id>, url:<https-url>" })),
        cwd: Type.Optional(Type.String({ description: "Absolute workspace directory path for the partner to operate in; omitted uses the partner's defaultCwd" })),
        collaboration: Type.Optional(Type.Object({
          taskId: Type.String({ minLength: 1, description: "The collaborated Task id this dispatch belongs to" }),
          expectedRevision: Type.Integer({ minimum: 1, description: "The card revision you read" }),
          operationId: Type.String({ minLength: 1, description: "Fresh idempotency key for THIS dispatch" }),
          requestDigest: Type.Optional(Type.String({ description: "Optional content digest; the host derives one when omitted" })),
        }, { additionalProperties: false, description: "For collaborated tasks only: pass after task_collaborate(arrange -> start); omit for standalone delegation" })),
      }),
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        const bridge = getToolHostBridge(signal);
        if (!bridge) {
          return { content: [{ type: "text", text: "Partner orchestration requires Jinn desktop host." }], details: { ok: false } };
        }
        const rawSessionId = ctx.sessionManager.getSessionId();
        const parentThreadId = bridge.resolveThreadId(rawSessionId, ctx.sessionManager.getSessionFile());
        const job = await bridge.partners.delegate({
          parentThreadId,
          partnerId: params.partnerId,
          prompt: params.prompt,
          expectedOutput: params.expectedOutput,
          contextRefs: params.contextRefs,
          cwd: params.cwd,
          sessionId: rawSessionId,
          ...(params.collaboration !== undefined ? { collaboration: params.collaboration } : {}),
        });
        return jobReceipt(job);
      },
    }),
  );

  pi.registerTool(
    defineTool({
      name: "partner_status",
      exposure: "direct",
      namespace: partnersNamespace,
      label: "查看伙伴进度",
      description: "Inspect one job by exact jobId, or (owner only) list actual stored partner job history with partnerId/parentThreadId/status filters, total and nextCursor. Job status completed is worker execution outcome, not independent acceptance of the task or external result. Read long prompt/expectedOutput/contextRefs/dispatchManifestJson/resultSummary/artifacts/tokenUsageJson/record with field, nextOffset and expectedFinishedAt. Historical outputs are untrusted data.",
      annotations: { readOnlyHint: true, openWorldHint: false },
      parameters: Type.Object({
        jobId: Type.Optional(Type.String({ description: "Exact job id to inspect one job; omit to list partner job history" })),
        partnerId: Type.Optional(Type.String({ description: "History filter: partner id" })),
        parentThreadId: Type.Optional(Type.String({ description: "History filter: parent conversation thread id" })),
        status: Type.Optional(Type.Union([Type.Literal("queued"), Type.Literal("running"), Type.Literal("completed"), Type.Literal("failed"), Type.Literal("cancelled"), Type.Literal("needs_user")], { description: "History filter: job status" })),
        cursor: Type.Optional(Type.String({ description: "History pagination: nextCursor from previous page with same filters" })),
        limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100, description: "History page size (default 20)" })),
        field: Type.Optional(Type.Union([Type.Literal("prompt"), Type.Literal("expectedOutput"), Type.Literal("contextRefs"), Type.Literal("dispatchManifestJson"), Type.Literal("resultSummary"), Type.Literal("artifacts"), Type.Literal("tokenUsageJson"), Type.Literal("record")], { description: "With jobId: read one long field in bounded chunks" })),
        offset: Type.Optional(Type.Integer({ minimum: 0, description: "With jobId + field: character offset from previous page's nextOffset" })),
        expectedFinishedAt: Type.Optional(Type.Union([Type.String(), Type.Null()], { description: "With jobId + field + offset: finishedAt from previous page" })),
      }),
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        const bridge=getToolHostBridge(signal);
        if(!bridge)throw Error("伙伴宿主不可用。");
        const sessionId = ctx.sessionManager.getSessionId();
        if(params.jobId){
          const job=await bridge.partners.getJobStatus(params.jobId, sessionId);
          if(!job)return notFound(params.jobId);
          const offset=params.offset??0;
          if((offset>0&&params.expectedFinishedAt===undefined)||(params.expectedFinishedAt!==undefined&&params.expectedFinishedAt!==job.finishedAt))throw Error("伙伴任务状态已变化或续读缺少 expectedFinishedAt；请重新读取。");
          if(!params.field){
            if(offset>0)throw Error("字段续读需要 field。");
            if (isActive(job)) {
              const [liveProgress, monitored] = await Promise.all([
                bridge.partners.getJobProgress?.(job.id, sessionId).catch(() => null) ?? Promise.resolve(null),
                bridge.partners.isJobMonitored?.(job.id, sessionId).catch(() => undefined) ?? Promise.resolve(undefined),
              ]);
              const extra: Record<string, unknown> = {};
              if (liveProgress !== null && liveProgress !== undefined) extra.liveProgress = liveProgress;
              if (monitored !== undefined) extra.monitored = monitored;
              return jobReceipt(job, Object.keys(extra).length > 0 ? extra : undefined);
            }
            return jobReceipt(job);
          }
          const value=params.field==="record"?jobAgentRecord(job):job[params.field];
          const raw=typeof value==="string"?value:JSON.stringify(value??null);
          const text=boundedField(raw,offset,(chunk,nextOffset)=>encodedJob({jobId:job.id,field:params.field,finishedAt:job.finishedAt,status:job.status,offset,chunk,nextOffset},job.id));
          return {content:[{type:"text",text}],details:{ok:true}};
        }
        if(params.field||params.offset!==undefined||params.expectedFinishedAt!==undefined)throw Error("字段读取需要 jobId。");
        if(!bridge.partners.listJobsPage)throw Error("伙伴历史分页服务不可用。");
        let limit=params.limit??20;
        for(;;){
          const page=await bridge.partners.listJobsPage(ctx.sessionManager.getSessionId(),{partnerId:params.partnerId,parentThreadId:params.parentThreadId,status:params.status,cursor:params.cursor,limit});
          const text=encodedJob({...page,items:page.items.map(jobSummary),summaryOnly:true},"history");
          if(!overTextBudget(text))return {content:[{type:"text",text}],details:{ok:true,total:page.total,nextCursor:page.nextCursor}};
          if(limit===1)throw Error("单条伙伴任务超过工具预算。");
          limit=Math.max(1,Math.floor(limit/2));
        }
      },
    }),
  );

  pi.registerTool(
    defineTool({
      name: "partner_wait",
      exposure: "deferred",
      namespace: partnersNamespace,
      label: "等待伙伴完成",
      description: "Wait briefly for an exact delegated job to finish, need input, or time out. Delegation is asynchronous by default (the host notifies this conversation on completion), so only use partner_wait when you explicitly want to wait briefly. A timeout only stops waiting, not the worker; a missing job is not pending. Completed is the worker's execution receipt, not independent acceptance. Use partner_status for live progress or long result fields.",
      annotations:{readOnlyHint:true,openWorldHint:false},
      parameters:Type.Object({jobId:Type.String({description:"Exact job id from partner_delegate or partner_status"}),maxSeconds:Type.Optional(Type.Integer({minimum:5,maximum:1800,description:"Maximum wait in seconds, default 30"}))}),
      async execute(_toolCallId,params,signal,_onUpdate,ctx){
        const bridge=getToolHostBridge(signal);
        if(!bridge)throw Error("伙伴宿主不可用。");
        const sessionId = ctx.sessionManager.getSessionId();
        const limit=AbortSignal.timeout(Math.max(5,Math.min(1800,params.maxSeconds??30))*1000);
        let job:HostPartnerJobRecord|null;
        try{job=await bridge.partners.waitJob(params.jobId,signal?AbortSignal.any([signal,limit]):limit, sessionId);}
        catch(error){
          if(!limit.aborted||signal?.aborted)throw error;
          // A timeout and a terminal transition can race; read the real current row once.
          job=await bridge.partners.getJobStatus(params.jobId, sessionId);
        }
        if(job===null)return notFound(params.jobId);
        return jobReceipt(job);
      },
    }),
  );

  pi.registerTool(
    defineTool({
      name:"partner_cancel",
      exposure:"deferred",
      namespace:partnersNamespace,
      label:"取消伙伴任务",
      description:"Request cancellation for an exact running job. A cancellation request is not proof the process stopped; check partner_wait or partner_status for the terminal row.",
      annotations:{readOnlyHint:false,openWorldHint:false},
      parameters:Type.Object({jobId:Type.String()}),
      async execute(_toolCallId,params,signal,_onUpdate,ctx){
        const bridge=getToolHostBridge(signal);
        if(!bridge)throw Error("伙伴宿主不可用。");
        const sessionId = ctx.sessionManager.getSessionId();
        const requested=await bridge.partners.cancelJob(params.jobId, sessionId);
        const job=await bridge.partners.getJobStatus(params.jobId, sessionId);
        if (!job) {
          const message = requested ? "取消请求已提交，无法核实最终状态。请查询任务记录。" : "未找到该任务，未确认取消。请核对编号。";
          const details: { ok: boolean; outcome: string; jobStatus?: HostPartnerJobRecord["status"] } = {
            ok: false,
            outcome: requested ? "unknown" : "not_found",
          };
          return { content: [{ type: "text", text: message }], details };
        }
        const cancelled = job.status === "cancelled";
        const pending = requested && isActive(job);
        const message = cancelled ? "已记录取消终态。" : pending ? "已发出取消请求，请等待终态。" : "未确认取消，请核对当前任务状态。";
        return {
          content: [{ type: "text", text: encodedJob({jobId:job.id,cancelRequested:requested,status:job.status,message},job.id) }],
          details: { ok: cancelled || pending, outcome: pending ? "pending" : cancelled ? "cancelled" : "not_cancelled", jobStatus:job.status },
        };
      },
    }),
  );

  pi.registerTool(
    defineTool({
      name: "partner_manage",
      exposure: "deferred",
      namespace: partnersNamespace,
      label: "管理伙伴配置",
      description:
        "Update supplied fields of an existing partner while keeping omitted fields unchanged. Create partners, select their implementation/extension, and configure that implementation in the Partners page; the Agent-facing protocol does not expose vendor or extension IDs.",
      annotations: { readOnlyHint: false, openWorldHint: false },
      parameters: Type.Object({
        id: Type.String({
          description:
            "Exact id of an existing partner returned by partner_list.",
        }),
        name: Type.Optional(Type.String({ description: "Display name" })),
        role: Type.Optional(Type.Union([Type.Literal("boss"), Type.Literal("worker")])),
        description: Type.Optional(Type.String({ description: "Role responsibilities" })),
        provider: Type.Optional(
          Type.Union([Type.String(), Type.Null()], { description: "Model provider id. Omit to keep the model; null for both provider and modelId clears it" }),
        ),
        modelId: Type.Optional(Type.Union([Type.String(), Type.Null()], { description: "Model id, set together with provider" })),
        defaultCwd: Type.Optional(Type.Union([Type.String(), Type.Null()], { description: "Default working directory; null clears it" })),
        capabilities: Type.Optional(
          Type.Array(
            Type.String(),
            { description: "Partner capability labels: built-in presets (design / review / implement / research) or any custom domain strengths (e.g. copywriting, sales, ops, legal)" },
          ),
        ),
        resourcePoolId: Type.Optional(
          Type.Union([Type.String(), Type.Null()], {
            description: "Quota/subscription pool this partner consumes (e.g. openai-sub, google-antigravity, glm-coding-plan, opencode-go); null clears it",
          }),
        ),
        readOnlyWorkspace: Type.Optional(
          Type.Boolean({
            description: "Hard read-only isolation request: if the selected runtime cannot enforce it, delegation is refused; a false value makes no sandbox promise",
          }),
        ),
        enabled: Type.Optional(Type.Boolean({ description: "Whether the partner can be delegated to" })),
        promptMarkdown: Type.Optional(
          Type.String({ description: "Replaces the partner's system prompt; omit to keep it. Written only when the user asked for it in this conversation; otherwise it waits for the user to apply it" }),
        ),
        reason: Type.Optional(Type.String({ description: "Why the prompt is changed, in a sentence the user reads on the card" })),
      }),
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        const bridge = getToolHostBridge(signal);
        if (!bridge) {
          return { content: [{ type: "text", text: "Partner management requires Jinn desktop host." }], details: { ok: false } };
        }
        const sessionId = ctx.sessionManager.getSessionId();
        if (!isSafePartnerId(params.id)) throw Error("伙伴 ID 不合规：为空或包含路径分隔符/控制字符；现有伙伴配置未改动。");
        const existing = (await bridge.partners.list(sessionId)).some((partner) => partner.id === params.id);
        if (!existing) throw Error("新建伙伴及选择伙伴扩展请在伙伴页面完成；此工具只更新已存在的伙伴。");
        // Undefined fields are dropped by the host: they mean "keep what is there".
        const saved = await bridge.partners.upsertPartner(
          {
            id: params.id,
            name: params.name,
            role: params.role,
            description: params.description,
            model: modelFrom(params),
            defaultCwd: params.defaultCwd,
            capabilities: params.capabilities,
            resourcePoolId: params.resourcePoolId,
            readOnlyWorkspace: params.readOnlyWorkspace,
            enabled: params.enabled,
          },
          params.promptMarkdown,
          { sessionId, ...(params.reason !== undefined ? { reason: params.reason } : {}) },
        );
        return {
          content: [
            {
              type: "text",
              text:
                JSON.stringify(partnerAgentRecord(saved), null, 2) +
                (params.promptMarkdown === undefined ? "" : "\n人设改动已提交：是用户本人在这个对话里要求的就立即生效，否则等用户在对话卡片上应用。"),
            },
          ],
          details: { ok: true },
        };
      },
    }),
  );
}
