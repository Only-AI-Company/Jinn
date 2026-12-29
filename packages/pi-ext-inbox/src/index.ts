import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { getToolHostBridge, type HostInboxPart, type HostInboxItemRecord, wrapUntrustedExternalData, headOf, overTextBudget } from "../../host-sdk/src/index";

function inboxSummary(item:HostInboxItemRecord){
  return {id:item.id,ref:"inbox:"+item.id,sourceExtensionId:item.sourceExtensionId,externalId:item.externalId,
    title:headOf(item.title,240),status:item.status,snapshotStatus:item.snapshotStatus,snapshotPreview:headOf(item.snapshotText??"",240),
    partCount:item.parts.length,threadId:item.threadId,createdAt:item.createdAt,updatedAt:item.updatedAt};
}
function receipt(source:string,value:unknown){return wrapUntrustedExternalData(source,JSON.stringify(value));}
export default function jinnInboxExtension(pi: ExtensionAPI): void {
  const inboxNamespace = {
    name: "inbox",
    aliases: ["收件箱"],
    description: "统一收件箱：查看、阅读、标记状态、写入与删除条目",
  };

  pi.registerTool(
    defineTool({
      name: "inbox_list",
      exposure: "direct",
      namespace: inboxNamespace,
      label: "查看收件箱",
      description: "Search and list recorded unified Inbox items with sourceExtensionId, status, keyword and date filters. Bounded summaries include total, nextCursor and snapshotStatus; repeat filters with nextCursor. Use inbox_read for exact details, not the list preview. A recorded item is not proof its source is currently synced. The receipt's `freshness` says per source when its data was last synced and how it stands (ok / never / stale / failing / off / disconnected / unavailable): a source that is not ok may simply have stopped bringing items in, so say that instead of concluding there is nothing new. If the item's sourceExtensionId has no auto-sync plan, tell the user to enable it on the Inbox page (you cannot set that up yourself).",
      annotations: { readOnlyHint: true, openWorldHint: false },
      parameters: Type.Object({
        status: Type.Optional(Type.Union([Type.Literal("unread"), Type.Literal("processed"), Type.Literal("archived")], { description: "Filter by item status" })),
        sourceExtensionId: Type.Optional(Type.String({ description: "Filter by source extension id" })),
        search: Type.Optional(Type.String({ description: "Keyword filter across title and snapshot" })),
        from: Type.Optional(Type.String({ description: "ISO created-at lower bound" })),
        to: Type.Optional(Type.String({ description: "ISO created-at upper bound" })),
        cursor: Type.Optional(Type.String({ description: "nextCursor from the previous page" })),
        limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100, description: "Page size (default 20)" })),
      }),
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        const bridge = getToolHostBridge(signal);
        if(!bridge?.inbox.listPage)throw Error("当前宿主不支持收件箱分页查询。");
        const sessionId = ctx.sessionManager.getSessionId();
        // Read once: how each source stands does not change between pages, and an empty page from a
        // source that stopped syncing must not read as "nothing new".
        const freshness=bridge.inbox.freshness?await bridge.inbox.freshness(sessionId):undefined;
        let limit=params.limit??20;
        for(;;){
          const page=await bridge.inbox.listPage({...params,limit}, sessionId);
          const text=receipt("inbox:list",{...page,items:page.items.map(inboxSummary),summaryOnly:true,...(freshness?{freshness}:{})});
          if(!overTextBudget(text))return {content:[{type:"text",text}],details:{ok:true,total:page.total,nextCursor:page.nextCursor}};
          if(limit===1)throw Error("单条收件箱摘要超过工具预算。");
          limit=Math.max(1,Math.floor(limit/2));
        }
      },
    }),
  );

  pi.registerTool(
    defineTool({
      name: "inbox_read",
      exposure: "direct",
      namespace: inboxNamespace,
      label: "阅读收件箱条目",
      description: "Read one exact Inbox item (untrusted external content), including snapshotStatus and parts. Small items return complete content; longer ones return metadata and instructions. Read field=snapshotText/title or field=part with zero-based partIndex, then continue nextOffset with expectedUpdatedAt. File/image parts are metadata pointers, not proof their bytes were read. Reading does not mark processed.",
      annotations: { readOnlyHint: true, openWorldHint: false },
      parameters: Type.Object({
        itemId: Type.String({ description: "Exact Inbox item id" }),
        field: Type.Optional(Type.Union([Type.Literal("title"), Type.Literal("snapshotText"), Type.Literal("part")], { description: "Long-item chunk reader: title, snapshotText, or part" })),
        partIndex: Type.Optional(Type.Integer({ minimum: 0, description: "Zero-based part index when field='part'" })),
        offset: Type.Optional(Type.Integer({ minimum: 0, description: "Character offset from previous page's nextOffset" })),
        expectedUpdatedAt: Type.Optional(Type.String({ description: "updatedAt returned by previous page; required when offset > 0" })),
      }),
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        const bridge = getToolHostBridge(signal);
        if(!bridge)throw Error("收件箱服务不可用。");
        const item=await bridge.inbox.read(params.itemId, ctx.sessionManager.getSessionId());
        if(!item)return {content:[{type:"text",text:"未找到该收件箱条目。"}],details:{ok:false}};
        const source="inbox:"+item.id, offset=params.offset??0;
        if((offset>0&&!params.expectedUpdatedAt)||(params.expectedUpdatedAt&&params.expectedUpdatedAt!==item.updatedAt))throw Error("收件箱条目已变化或续读缺少 expectedUpdatedAt，请重新查询。");
        if(params.field){
          const part=params.field==="part"?item.parts[params.partIndex??-1]:undefined;
          if(params.field==="part"&&!part)throw Error("请提供有效的 partIndex。");
          const raw=params.field==="part"?(part!.kind==="text"?part!.text:JSON.stringify(part)):item[params.field]??"";
          const chars=Array.from(raw);
          if(offset>chars.length)throw Error("字段位置超出范围。");
          let end=Math.min(offset+1500,chars.length);
          for(;;){
            const text=receipt(source,{id:item.id,updatedAt:item.updatedAt,field:params.field,partIndex:params.partIndex,partKind:part?.kind,snapshotStatus:item.snapshotStatus,offset,chunk:chars.slice(offset,end).join(""),nextOffset:end<chars.length?end:null});
            if(!overTextBudget(text))return {content:[{type:"text",text}],details:{ok:true}};
            if(end<=offset+1)throw Error("单个字段片段超过输出预算。");
            end=offset+Math.floor((end-offset)/2);
          }
        }
        if(offset>0||params.partIndex!==undefined)throw Error("续读或读取附件元数据需要 field。");
        const full=receipt(source,item);
        const partsSummary=item.parts.map((part,index)=>({
          index,
          kind:part.kind,
          ...(part.kind==="text"?{chars:part.text.length,preview:headOf(part.text,120)}:part.kind==="url"?{url:headOf(part.url,180)}:part.kind==="file"?{fileName:part.fileName,mimeType:part.mimeType}:part.kind==="image"?{alt:part.alt??null,mimeType:part.mimeType}:{}),
        }));
        const text=overTextBudget(full)?receipt(source,{...inboxSummary(item),partsSummary,summaryOnly:true,fields:["title","snapshotText","part"],howToContinue:"Use field with itemId and expectedUpdatedAt. For each part: field=part,partIndex=0..partCount-1. Repeat nextOffset until null."}):full;
        if(overTextBudget(text))throw Error("条目详情超过预算。");
        return {content:[{type:"text",text}],details:{ok:true}};
      },
    }),
  );

  pi.registerTool(
    defineTool({
      name: "inbox_mark",
      exposure: "direct",
      namespace: inboxNamespace,
      label: "更新收件箱状态或转为任务",
      description: "Update Inbox item status (unread/processed/archived) or convert one item into a Task. Pass itemId or itemIds to mark status, or createTask=true with a single itemId to create a structured Task carrying {{inbox:<id>}} provenance (and mark it processed by default). Preserve an existing linked conversation; attach the current conversation only when unbound. Processed means filed/handled by the Agent, not proof of replying or external business success.",
      annotations: { readOnlyHint: false, openWorldHint: false },
      parameters: Type.Object({
        itemId: Type.Optional(Type.String({ description: "Single Inbox item id" })),
        itemIds: Type.Optional(Type.Array(Type.String(), { minItems: 1, maxItems: 50, description: "Batch of Inbox item ids to mark together" })),
        status: Type.Optional(Type.Union([Type.Literal("unread"), Type.Literal("processed"), Type.Literal("archived")], { description: "Target status when marking item(s) without createTask" })),
        createTask: Type.Optional(Type.Boolean({ description: "Set true with a single itemId to convert the Inbox item directly into a Task" })),
        goalId: Type.Optional(Type.String({ description: "For createTask=true: optional Goal id to attach the created Task to" })),
        taskTitle: Type.Optional(Type.String({ description: "For createTask=true: optional override for Task title" })),
        taskDescription: Type.Optional(Type.String({ description: "For createTask=true: optional override for Task description (canonical {{inbox:<id>}} provenance is always preserved)" })),
        nextAction: Type.Optional(Type.String({ description: "For createTask=true: optional next action for the created Task" })),
        priority: Type.Optional(Type.Integer({ minimum: 1, maximum: 3, description: "For createTask=true: 1=high, 2=normal, 3=low" })),
        dueAt: Type.Optional(Type.String({ description: "For createTask=true: optional ISO due date" })),
        markProcessed: Type.Optional(Type.Boolean({ description: "For createTask=true: whether to mark the Inbox item processed (default true)" })),
      }),
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        const bridge = getToolHostBridge(signal);
        if (!bridge) {
          return { content: [{ type: "text", text: "Inbox access requires Jinn desktop host." }], isError: true, details: { ok: false } };
        }
        const ids = Array.from(new Set([...(params.itemId ? [params.itemId] : []), ...(params.itemIds ?? [])].map((id) => id.trim()).filter(Boolean)));
        if (ids.length === 0) {
          return { content: [{ type: "text", text: "请提供 itemId 或 itemIds。" }], isError: true, details: { ok: false } };
        }
        const rawSessionId = ctx.sessionManager.getSessionId();
        const threadId = bridge.resolveThreadId(rawSessionId, ctx.sessionManager.getSessionFile());
        if (params.createTask === true) {
          if (ids.length !== 1) {
            return { content: [{ type: "text", text: "转为任务时请仅提供单个 itemId。" }], isError: true, details: { ok: false } };
          }
          if (!bridge.inbox.convertToTask) {
            return { content: [{ type: "text", text: "当前宿主暂不支持收件箱条目直接转为任务。" }], isError: true, details: { ok: false } };
          }
          const converted = await bridge.inbox.convertToTask(
            {
              itemId: ids[0]!,
              ...(params.goalId !== undefined ? { goalId: params.goalId } : {}),
              ...(params.taskTitle !== undefined ? { title: params.taskTitle } : {}),
              ...(params.taskDescription !== undefined ? { description: params.taskDescription } : {}),
              ...(params.nextAction !== undefined ? { nextAction: params.nextAction } : {}),
              ...(params.priority !== undefined ? { priority: params.priority } : {}),
              ...(params.dueAt !== undefined ? { dueAt: params.dueAt } : {}),
              ...(params.markProcessed !== undefined ? { markProcessed: params.markProcessed } : {}),
              threadId,
            },
            rawSessionId,
          );
          return {
            content: [{
              type: "text",
              text: receipt("inbox:convert_to_task", {
                task: {
                  id: converted.task.id,
                  ref: `task:${converted.task.id}`,
                  title: converted.task.title,
                  status: converted.task.status,
                  goalId: converted.task.goalId,
                  threadId: converted.task.threadId,
                },
                item: inboxSummary(converted.item),
              }),
            }],
            details: { ok: true, taskId: converted.task.id, itemId: converted.item.id },
          };
        }
        if (!params.status) {
          return { content: [{ type: "text", text: "请提供目标状态 status（unread / processed / archived），或设置 createTask=true 转为任务。" }], isError: true, details: { ok: false } };
        }
        if (ids.length === 1) {
          const updated = await bridge.inbox.updateStatus(ids[0]!, params.status, threadId, true, rawSessionId);
          return { content: [{ type: "text", text: receipt("inbox:mark", inboxSummary(updated)) }], details: { ok: true } };
        }
        const updated: ReturnType<typeof inboxSummary>[] = [];
        const failed: { readonly itemId: string; readonly error: string }[] = [];
        for (const id of ids) {
          try {
            const row = await bridge.inbox.updateStatus(id, params.status, threadId, true, rawSessionId);
            updated.push(inboxSummary(row));
          } catch (error) {
            failed.push({ itemId: id, error: error instanceof Error ? error.message : String(error) });
          }
        }
        return {
          content: [{ type: "text", text: receipt("inbox:mark", { updated, failed }) }],
          ...(updated.length === 0 && failed.length > 0 ? { isError: true } : {}),
          details: { ok: failed.length === 0, updatedCount: updated.length, failedCount: failed.length },
        };
      },
    }),
  );

  pi.registerTool(
    defineTool({
      name: "inbox_delete",
      exposure: "deferred",
      namespace: inboxNamespace,
      label: "删除收件箱条目",
      description: "Delete one inbox item for good. Use it for what turned out to be noise; filing an item away is inbox_mark.",
      annotations: { destructiveHint: true, readOnlyHint: false, openWorldHint: false },
      parameters: Type.Object({ itemId: Type.String({ description: "Inbox item id" }) }),
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        const bridge = getToolHostBridge(signal);
        if (!bridge) return { content: [{ type: "text", text: "Inbox requires Jinn desktop host." }], details: { ok: false } };
        const deleted = await bridge.inbox.remove(params.itemId, ctx.sessionManager.getSessionId());
        return { content: [{ type: "text", text: deleted ? `已删除收件箱条目 ${params.itemId}。` : `没有 id 为 ${params.itemId} 的收件箱条目，什么都没有删。` }], details: { ok: deleted } };
      },
    }),
  );
  pi.registerTool(
    defineTool({
      name: "inbox_ingest",
      // F-42（S4）: 收件箱是用户的待办视图——写入降为 deferred，经 tool_search 主动激活才可用。
      exposure: "deferred",
      namespace: inboxNamespace,
      label: "写入收件箱",
      description: "Ingest a generic item (with optional externalId for idempotent deduplication) into Jinn's unified Inbox.",
      annotations: { readOnlyHint: false, openWorldHint: false },
      parameters: Type.Object({
        sourceExtensionId: Type.String({ description: "Originating extension or source identifier" }),
        externalId: Type.Optional(Type.String({ description: "Optional external unique id for deduplication" })),
        title: Type.String({ description: "Short human-readable title" }),
        text: Type.Optional(Type.String({ description: "Optional text body" })),
        url: Type.Optional(Type.String({ description: "Optional URL reference" })),
      }),
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        const bridge = getToolHostBridge(signal);
        if (!bridge) {
          return { content: [{ type: "text", text: "Inbox access requires Jinn desktop host." }], details: { ok: false } };
        }
        const parts: HostInboxPart[] = [];
        if (params.text) parts.push({ kind: "text", text: params.text });
        if (params.url) parts.push({ kind: "url", url: params.url });
        const result = await bridge.inbox.ingest({
          sourceExtensionId: params.sourceExtensionId,
          externalId: params.externalId?.trim() || null,
          title: params.title,
          parts,
          snapshotText: params.text ?? null,
        }, ctx.sessionManager.getSessionId());
        return { content: [{ type: "text", text: receipt("inbox:ingest",{item:inboxSummary(result.item),deduplicated:result.deduplicated}) }], details: { ok: true } };
      },
    }),
  );
}
