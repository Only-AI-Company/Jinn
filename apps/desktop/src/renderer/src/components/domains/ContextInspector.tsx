import type { ContextRequestView } from "@shared/contextSummary";

const colors = ["bg-violet-500", "bg-cyan-500", "bg-blue-500", "bg-amber-500", "bg-emerald-500"];
const fmt = (n: number) => n.toLocaleString();

export function ContextInspector({ request, sections }: { readonly request?: ContextRequestView; readonly sections?: readonly {name:string; chars?:number}[] }) {
  if (!request) return <p className="text-[11px] text-muted-foreground">等待首次模型请求，完成后显示上下文用量。</p>;
  const total = request.categories.reduce((sum, item) => sum + item.estimatedTokens, 0);
  const usage = request.usage;
  const input = usage ? usage.input + usage.cacheRead + usage.cacheWrite : undefined;
  const occupied = input === undefined ? undefined : input + (usage?.output ?? 0);
  const capacity = request.contextWindow;
  const hit = usage && input ? usage.cacheRead / input * 100 : undefined;
  const longContext =
    (capacity !== undefined && occupied !== undefined && occupied / capacity >= 0.75) ||
    (input !== undefined && input >= 100_000);
  return (
    <div className="space-y-3" aria-label="模型上下文分析">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium">{request.restoredSnapshot ? "上次会话快照" : "最近模型请求"}{(request.requestModel || request.model || request.responseModel) ? " · " + (request.requestModel || request.model || request.responseModel) : ""}</span>
        <time className="text-[10px] text-muted-foreground" dateTime={request.at}>{new Date(request.at).toLocaleTimeString()}</time>
      </div>
      {longContext ? <p className="rounded border border-amber-500/30 bg-amber-500/5 px-2 py-1.5 text-[11px] text-muted-foreground">当前会话上下文较长，若响应变慢或频繁断流，建议开启新对话继续。</p> : null}
      {request.responseModel && (request.requestModel || request.model) && request.responseModel !== (request.requestModel || request.model) ? <p className="text-[11px] text-muted-foreground">响应模型标识：{request.responseModel}</p> : null}
      <div className="grid grid-cols-2 gap-3">
        <div><div className="text-[11px] text-muted-foreground">{input === undefined ? "已识别内容 · 估算" : "输入 Tokens"}</div><div className="text-xl font-semibold tabular-nums">{input === undefined ? "约 " + fmt(total) : fmt(input)}</div></div>
        <div><div className="text-[11px] text-muted-foreground">缓存读取占比</div><div className="text-xl font-semibold tabular-nums">{hit === undefined ? "—" : hit.toFixed(1) + "%"}</div></div>
      </div>
      {capacity && occupied !== undefined ? <div className="space-y-1">
        <div className="flex justify-between text-[11px] text-muted-foreground"><span>输入 + 输出 / 模型窗口</span><span>{fmt(occupied)} / {fmt(capacity)}</span></div>
        <div className="h-2 overflow-hidden rounded bg-muted"><div className="h-full bg-primary" style={{ width: Math.min(100, occupied / capacity * 100) + "%" }} /></div>
      </div> : capacity ? <p className="text-[11px] text-muted-foreground">模型窗口 {fmt(capacity)} tokens · 等待实际用量</p> : null}
      {total > 0 ? <>
        <div className="flex h-3 overflow-hidden rounded-sm bg-muted" aria-label="分类估算比例">
          {request.categories.map((item, i) => <div key={item.name} className={colors[i % colors.length]} style={{ width: (item.estimatedTokens / total * 100) + "%" }} title={item.name} />)}
        </div>
        <div className="space-y-1.5">
          {request.categories.map((item, i) => <details key={item.name} className="text-xs">
            <summary className="flex cursor-pointer items-center gap-2">
              <span className={"size-2 shrink-0 rounded-sm " + colors[i % colors.length]} />
              <span className="flex-1">{item.name}</span><span className="tabular-nums">约 {fmt(item.estimatedTokens)}</span>
              <span className="w-10 text-right text-[10px] text-muted-foreground">{(item.estimatedTokens / total * 100).toFixed(0)}%</span>
            </summary>
            <div className="space-y-1 pl-4 pt-1">
              {item.name === "系统提示词" && sections?.length ? <div className="space-y-1 pb-1"><div className="text-muted-foreground">组装来源</div>{sections.map((section, index) => <div key={index} className="flex justify-between gap-2"><span>{section.name}</span>{section.chars !== undefined && <span className="text-muted-foreground">{fmt(section.chars)} 字符</span>}</div>)}</div> : null}
              {item.details?.map((d, index) => <div key={index} className="flex justify-between gap-2 text-[11px]"><span className="min-w-0 break-all">{d.label} <span className="text-muted-foreground">· {d.via}</span></span><span className="shrink-0 tabular-nums">约 {fmt(d.estimatedTokens)}</span></div>)}
              {item.details?.length === 100 && <p className="text-muted-foreground">明细最多展示 100 项，分类总量仍包含全部内容。</p>}
            </div>
          </details>)}
        </div>
      </> : request.restoredSnapshot ? <p className="text-xs text-muted-foreground">重启后从会话历史恢复的最近一次真实用量；发送下一条消息后展示实时分类明细。</p> : <p className="text-xs text-muted-foreground">当前 Provider 请求结构尚未识别。</p>}
      {usage ? <div className="grid grid-cols-2 gap-2 border-t border-border pt-2 text-[11px] text-muted-foreground">
        <span>未缓存输入 {fmt(usage.input)}</span><span>输出 {fmt(usage.output)}</span>
        <span>缓存读取 {fmt(usage.cacheRead)}</span><span>缓存写入 {fmt(usage.cacheWrite)}</span>
      </div> : <p className="text-[11px] text-muted-foreground">等待模型返回用量，或 Provider 未提供。</p>}
      {request.debug ? <details className="border-t border-border pt-2 text-xs">
        <summary className="cursor-pointer font-medium">本地调试检查器（已脱敏）</summary>
        <div className="mt-2 space-y-2 text-[11px]">
          <details>
            <summary className="cursor-pointer text-muted-foreground">模型参数 ({Object.keys(request.debug.modelParams).length})</summary>
            <pre className="mt-1 max-h-40 overflow-auto rounded bg-muted p-2 text-[10px]">{JSON.stringify(request.debug.modelParams, null, 2)}</pre>
          </details>
          {request.debug.capabilityDiscovery ? <details>
            <summary className="cursor-pointer text-muted-foreground">能力发现与过滤（活跃 {request.debug.capabilityDiscovery.activeTools.length} / 延迟 {request.debug.capabilityDiscovery.deferredTools.length} / 已过滤 {request.debug.capabilityDiscovery.filteredOutCount}）</summary>
            <div className="mt-1 space-y-1 rounded bg-muted p-2 text-[10px]">
              <div>活跃工具：{request.debug.capabilityDiscovery.activeTools.join(", ") || "无"}</div>
              <div>延迟工具：{request.debug.capabilityDiscovery.deferredTools.join(", ") || "无"}</div>
            </div>
          </details> : null}
          <details>
            <summary className="cursor-pointer text-muted-foreground">提示词来源 ({request.debug.promptSources.length})</summary>
            <div className="mt-1 space-y-1">
              {request.debug.promptSources.map((src) => <details key={src.name} className="rounded bg-muted p-1.5">
                <summary className="cursor-pointer">{src.name} ({fmt(src.chars)} 字符)</summary>
                <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap text-[10px]">{src.preview}</pre>
              </details>)}
            </div>
          </details>
          <details>
            <summary className="cursor-pointer text-muted-foreground">工具 Schema ({request.debug.toolSchemas.length})</summary>
            <div className="mt-1 space-y-1">
              {request.debug.toolSchemas.map((tool) => <details key={tool.name} className="rounded bg-muted p-1.5">
                <summary className="cursor-pointer">{tool.name} ({fmt(tool.schemaChars)} 字符)</summary>
                {tool.description ? <p className="mt-1 text-[10px] text-muted-foreground">{tool.description}</p> : null}
                <pre className="mt-1 max-h-36 overflow-auto whitespace-pre-wrap text-[10px]">{tool.schemaPreview}</pre>
              </details>)}
            </div>
          </details>
          {request.debug.contextChanges.length > 0 ? <details>
            <summary className="cursor-pointer text-muted-foreground">上下文变化 ({request.debug.contextChanges.length})</summary>
            <pre className="mt-1 max-h-32 overflow-auto rounded bg-muted p-2 text-[10px]">{request.debug.contextChanges.join("\n")}</pre>
          </details> : null}
          {request.debug.executionResult ? <details>
            <summary className="cursor-pointer text-muted-foreground">执行结果{request.debug.executionResult.stopReason ? ` · ${request.debug.executionResult.stopReason}` : ""}</summary>
            <pre className="mt-1 max-h-44 overflow-auto whitespace-pre-wrap rounded bg-muted p-2 text-[10px]">{JSON.stringify(request.debug.executionResult, null, 2)}</pre>
          </details> : null}
          <details>
            <summary className="cursor-pointer text-muted-foreground">脱敏请求载荷{request.debug.payloadTruncated ? "（已截断）" : ""}</summary>
            <pre className="mt-1 max-h-56 overflow-auto whitespace-pre-wrap rounded bg-muted p-2 text-[10px]">{request.debug.payloadPreview}</pre>
          </details>
        </div>
      </details> : null}
      <p className="text-[10px] text-muted-foreground">分类 Token 为估算值。</p>
    </div>
  );
}
