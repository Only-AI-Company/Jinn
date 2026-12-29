import { useEffect, useState, type ReactElement } from "react";
import { ErrorBanner } from "@/components/domains/ErrorBanner";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { getJinnApi } from "@/lib/bridge";
import { ipcErrorMessage } from "@/lib/ipcError";
import { useAppStore } from "@/store/useAppStore";

const EXTENSION_ID = "@jinn/pi-ext-hindsight";
type DocumentRow = {id:string;createdAt:string|null;updatedAt:string|null;units:number|null;chars:number|null};
type Activity = {at:number;outcome:string};
const activityLabels:Record<string,string>={queued:"已进入待同步",submitted:"已提交待确认",completed:"服务确认完成",unknown:"结果待核实",skipped:"未接纳",failed:"失败待处理"};
type Overview = {activity:Activity[]|null;autoRetain:boolean;autoInject:boolean;scope:string;nodes:number|null;documents:number|null;observations:number|null;lastCompletedAt:number|null;lastActivity:string;sync:string;pendingCount?:number;inflightStatus?:string|null;inflightError?:string|null;docs:DocumentRow[];total:number|null;totalEstimated:boolean;nextOffset:number|null};
type Source = {id:string;text:string;nextOffset:number|null;totalChars:number;bankId:string;endpoint:string};
type Unit = {id:string;text:string;type:string;state:string;documentId:string|null;sourceCount:number|null};
type Units = {items:Unit[];total:number|null;nextOffset:number|null;bankId:string;endpoint:string};
const unitTypes:Record<string,string>={world:"事实",experience:"经验",observation:"归纳观察",opinion:"判断",unknown:"未知"};
function time(value:string|number|null):string{return value===null?"未知":new Date(value).toLocaleString();}
export type SemanticSyncBannerKind = "none" | "backlog" | "failed";

export function deriveSemanticSyncBanner(
  data: Pick<Overview, "pendingCount" | "inflightStatus"> | null,
): SemanticSyncBannerKind {
  if (!data) return "none";
  if (data.inflightStatus === "failed") return "failed";
  if (
    (data.pendingCount ?? 0) > 0 ||
    data.inflightStatus === "submitted" ||
    data.inflightStatus === "submitting" ||
    data.inflightStatus === "unknown"
  ) {
    return "backlog";
  }
  return "none";
}

function isNotEnabledMessage(message: string): boolean {
  return (
    message.includes("语义记忆尚未启用") ||
    message.includes("未找到扩展 '@jinn/pi-ext-hindsight' 的配置面板")
  );
}

export function SemanticMemoryStatus(): ReactElement {
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  const [disabledHint,setDisabledHint]=useState("");
  const [data,setData]=useState<Overview|null>(null);
  const [query,setQuery]=useState("");
  const [applied,setApplied]=useState("");
  const [offset,setOffset]=useState(0);
  const [source,setSource]=useState<Source|null>(null);
  const [mode,setMode]=useState<"units"|"sources">("units");
  const [units,setUnits]=useState<Units|null>(null);
  const [unitOffset,setUnitOffset]=useState(0);
  const [unitQuery,setUnitQuery]=useState("");
  const [confirmation,setConfirmation]=useState(false);
  const [notice,setNotice]=useState("");
  async function loadUnits(q=unitQuery,at=unitOffset):Promise<void>{
    setBusy(true);setError("");setSource(null);setConfirmation(false);
    try{
      const r=await action("memory_units",{query:q,offset:String(at)});
      const next=r.data as Units|undefined;
      if(!next||!Array.isArray(next.items))throw new Error("未返回学习内容");
      setDisabledHint("");
      setUnits(next);setUnitQuery(q);setUnitOffset(at);
    }catch(e){
      const msg=ipcErrorMessage(e);
      setUnits(null);
      if(isNotEnabledMessage(msg)){setDisabledHint("语义记忆尚未启用。可点击右上角「学习设置」在插件管理中启用并配置语义记忆扩展。");}
      else{setError(msg);}
    }finally{setBusy(false);}
  }
  async function forgetSource():Promise<void>{
    if(!source||!confirmation)return;
    setBusy(true);setError("");setNotice("");setConfirmation(false);
    try{
      const r=await action("memory_forget_document",{documentId:source.id,confirmedId:source.id,bankId:source.bankId,endpoint:source.endpoint});
      setNotice(r.message);setSource(null);
      await load(applied,0);
      if(mode==="units")await loadUnits(unitQuery,0);
    }catch(e){setError(ipcErrorMessage(e));}finally{setBusy(false);}
  }
  async function action(id:string,values?:Record<string,string|boolean>){
    const api=getJinnApi();if(!api)throw new Error("记忆服务入口不可用");
    const result=await api.settings.runExtensionAction(EXTENSION_ID,id,values);
    if(!result.ok)throw new Error(result.message);
    return result;
  }
  async function load(q=applied,at=offset):Promise<void>{
    setBusy(true);setError("");setSource(null);setConfirmation(false);
    try{
      const r=await action("memory_overview",{query:q,offset:String(at)});
      const next=r.data as Overview|undefined;
      if(!next||!Array.isArray(next.docs))throw new Error("未返回记忆库数据");
      setDisabledHint("");
      setData(next);setApplied(q);setOffset(at);
    }catch(e){
      const msg=ipcErrorMessage(e);
      setData(null);
      if(isNotEnabledMessage(msg)){setDisabledHint("语义记忆尚未启用。可点击右上角「学习设置」在插件管理中启用并配置语义记忆扩展。");}
      else{setError(msg);}
    }finally{setBusy(false);}
  }
  async function open(id:string,at=0):Promise<void>{
    setBusy(true);setError("");setConfirmation(false);
    if(at===0)setSource(null);
    try{
      const r=await action("memory_document",{documentId:id,offset:String(at)});
      const next=r.data as Source|undefined;
      if(!next||typeof next.text!=="string")throw new Error("未返回来源原文");
      setSource(old=>at>0&&old?.id===id?{...next,text:old.text+next.text}:next);
    }catch(e){setError(ipcErrorMessage(e));}finally{setBusy(false);}
  }
  useEffect(()=>{void (async()=>{await load("",0);await loadUnits("",0);})();},[]);
  async function refresh():Promise<void>{await load();if(mode==="units")await loadUnits();}
  async function syncNow():Promise<void>{
    setBusy(true);setError("");setNotice("");
    try{
      const r=await action("sync_now");
      setNotice(r.message);
      await load(applied,offset);
      if(mode==="units")await loadUnits(unitQuery,unitOffset);
    }catch(e){setError(ipcErrorMessage(e));}finally{setBusy(false);}
  }
  const syncBanner = deriveSemanticSyncBanner(data);
  const hasSyncFailure = syncBanner === "failed";
  const hasSyncBacklog = syncBanner === "backlog";
  return <section className="space-y-3 rounded-2xl bg-surface-recessed/70 p-5" aria-label="语义记忆">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div className="flex items-center gap-2"><h2 className="text-[14px] font-semibold tracking-tight">自动学习与记忆</h2>{data&&<Badge variant="success">记忆库可读</Badge>}</div>
      <div className="flex gap-1.5"><Button size="xs" variant="ghost" className="h-7 rounded-full bg-background/85 px-3 text-xs hover:bg-background" disabled={busy} onClick={()=>void refresh()}>刷新</Button><Button size="xs" variant="ghost" className="h-7 rounded-full px-3 text-xs" onClick={()=>useAppStore.getState().openSettingsTab("plugins")}>学习设置</Button></div>
    </div>
    <p className="text-xs text-muted-foreground">这里展示实际学习来源和同步结果。来源文本不代表已确认的事实；你明确的长期规则与主题笔记可在本页其他标签中管理。</p>
    {notice&&<p role="status" className="rounded-xl bg-background/85 px-3 py-2 text-xs break-words">{notice}</p>}
    {disabledHint&&!error&&(
      <div className="rounded-xl bg-background/85 px-3.5 py-3 text-xs text-muted-foreground">
        {disabledHint}
      </div>
    )}
    {error&&(
      <ErrorBanner
        whatHappened={`读取自动学习记忆失败：${error}`}
        whatToDo="点击「重试」重新读取，或前往「学习设置」检查语义记忆扩展状态。"
        whatIsSafe="你的长期规则、主题笔记与已有学习记录均未丢失。"
        onRetry={()=>void refresh()}
      />
    )}
    {busy&&!data&&<p className="text-xs text-muted-foreground">读取实际记忆库…</p>}
    {data&&<>
      <div className="grid grid-cols-3 gap-2 text-xs">
        {[["来源文档",data.documents],["记忆节点",data.nodes],["归纳观察",data.observations]].map(([label,value])=><div key={String(label)} className="rounded-md bg-muted/50 p-2"><p className="text-muted-foreground">{label}</p><p className="text-lg font-semibold">{value??"未知"}</p></div>)}
      </div>
      <div className="space-y-1 text-xs">
        <p>自动学习：{data.autoRetain?"开启":"关闭"} · 自动召回：{data.autoInject?"开启":"关闭"} · {data.scope==="work_summary"?"含授权工作摘要":"仅本人对话"}</p>
        <p>最近确认写入：{data.lastCompletedAt===null?"暂无持久回执":time(data.lastCompletedAt)}</p>
        <p className="text-muted-foreground">{data.sync} · {data.lastActivity}</p>
      </div>
      {hasSyncFailure&&(
        <ErrorBanner
          whatHappened={`自动学习同步遇到失败：${data.inflightError??data.sync}`}
          whatToDo="可先点「立即同步」重试，或前往「学习设置」检查服务连接与配置。"
          whatIsSafe="已积压的待同步内容与原始对话记录均安全保留，不会丢失。"
          onRetry={()=>void syncNow()}
        />
      )}
      {!hasSyncFailure&&hasSyncBacklog&&(
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-background/85 px-3 py-2 text-xs">
          <span className="text-muted-foreground">当前有待处理同步：{data.sync}</span>
          <Button size="xs" variant="outline" disabled={busy} onClick={()=>void syncNow()}>立即同步</Button>
        </div>
      )}
      <details className="rounded-md border p-2 text-xs">
        <summary className="cursor-pointer font-medium">最近学习活动（持久回执）</summary>
        {data.activity===null?<p className="mt-2 text-warning">活动回执读取失败</p>:!data.activity?.length?<p className="mt-2 text-muted-foreground">暂无新版活动回执；上面的历史确认写入和来源记录仍有效。</p>:<div className="mt-2 divide-y divide-border">{[...data.activity].reverse().slice(0,20).map((item,i)=><p key={i} className="flex justify-between gap-2 py-1"><span>{activityLabels[item.outcome]??"未知"}</span><span className="text-muted-foreground">{time(item.at)}</span></p>)}</div>}
      </details>
      <div className="flex gap-2">
        <Button size="xs" variant={mode==="units"?"default":"outline"} disabled={busy} onClick={()=>{setMode("units");setSource(null);if(!units)void loadUnits();}}>学到了什么</Button>
        <Button size="xs" variant={mode==="sources"?"default":"outline"} disabled={busy} onClick={()=>{setMode("sources");setSource(null);}}>学习来源</Button>
      </div>
      {mode==="units"?<>
        <form className="flex gap-2" onSubmit={e=>{e.preventDefault();void loadUnits(query,0);}}>
          <Input size="sm" className="h-8 min-w-0 flex-1 rounded-full border-0 bg-background/90 px-3 text-xs shadow-none" placeholder="搜索实际学习内容" aria-label="搜索学习内容" value={query} onChange={e=>setQuery(e.target.value)}/>
          <Button size="xs" variant="ghost" className="h-8 rounded-full bg-background/85 px-3 text-xs hover:bg-background" disabled={busy} type="submit">搜索</Button>
        </form>
        <p className="text-xs text-muted-foreground">引擎提取和归纳的内容，可能有误，不自动升级为你的长期规则。{units? `共 ${units.total??"未知"} 条`:""}</p>
        <div className="divide-y divide-border">{units?.items.map(unit=><div key={unit.id} className="space-y-1 py-2 text-xs"><div className="flex flex-wrap gap-2 text-muted-foreground"><span>{unitTypes[unit.type]??unit.type}</span><span>状态：{unit.state==="active"?"有效":unit.state}</span>{unit.sourceCount!==null&&<span>关联记忆 {unit.sourceCount}</span>}</div><p className="whitespace-pre-wrap break-words leading-relaxed">{unit.text}</p>{unit.documentId&&<Button size="xs" variant="ghost" disabled={busy} onClick={()=>void open(unit.documentId!)}>查看学习来源</Button>}</div>)}</div>
        {units&&!units.items.length&&<p className="text-xs text-muted-foreground">当前筛选没有学习内容。</p>}
        {units&&<div className="flex justify-between"><Button size="xs" variant="outline" disabled={busy||unitOffset===0} onClick={()=>void loadUnits(unitQuery,Math.max(0,unitOffset-10))}>上一页</Button><Button size="xs" variant="outline" disabled={busy||units.nextOffset===null} onClick={()=>void loadUnits(unitQuery,units.nextOffset!)}>下一页</Button></div>}
      </>:<>
      <form className="flex gap-2" onSubmit={e=>{e.preventDefault();void load(query,0);}}>
        <Input size="sm" className="h-8 min-w-0 flex-1 rounded-full border-0 bg-background/90 px-3 text-xs shadow-none" placeholder="搜索学习来源内容" aria-label="搜索学习来源" value={query} onChange={e=>setQuery(e.target.value)}/>
        <Button size="xs" variant="ghost" className="h-8 rounded-full bg-background/85 px-3 text-xs hover:bg-background" disabled={busy} type="submit">搜索</Button>
      </form>
      <p className="text-xs text-muted-foreground">来源记录 {data.totalEstimated?"至少 ":""}{data.total??"未知"} 条 · 按创建时间排列</p>
      <div className="divide-y divide-border">
        {data.docs.map(doc=><button type="button" key={doc.id} disabled={busy} onClick={()=>void open(doc.id)} className="w-full py-2 text-left text-xs hover:bg-muted/50"><span className="font-medium">{time(doc.createdAt)}</span><span className="ml-2 text-muted-foreground">{doc.units??"未知"} 个记忆单元 · {doc.chars??"未知"} 字符</span><span className="block text-muted-foreground">{doc.id}</span></button>)}
        {!data.docs.length&&<p className="py-2 text-xs text-muted-foreground">当前筛选没有来源记录</p>}
      </div>
      <div className="flex items-center justify-between"><Button size="xs" variant="outline" disabled={busy||offset===0} onClick={()=>void load(applied,Math.max(0,offset-10))}>上一页</Button><span className="text-xs text-muted-foreground">{offset+1} 起</span><Button size="xs" variant="outline" disabled={busy||data.nextOffset===null} onClick={()=>void load(applied,data.nextOffset!)}>下一页</Button></div>
      </>}
    </>}
    {source&&<div className="space-y-2 rounded-md border p-3"><div className="flex justify-between items-center"><h3 className="text-xs font-semibold">学习来源原文</h3><Button size="xs" variant="ghost" onClick={()=>setSource(null)}>关闭</Button></div><p className="text-xs text-muted-foreground">{source.id} · 已读取 {source.text.length}/{source.totalChars} 字符</p><pre className="max-h-96 overflow-auto whitespace-pre-wrap break-words text-xs">{source.text}</pre>{source.nextOffset!==null&&<Button size="xs" variant="outline" disabled={busy} onClick={()=>void open(source.id,source.nextOffset!)}>继续读取</Button>}
      <div className="border-t pt-2">
        {!confirmation?<Button size="xs" variant="ghost" disabled={busy} onClick={()=>setConfirmation(true)}>撤回此学习来源</Button>:<div className="space-y-2"><p className="text-xs text-warning">将永久撤回这份语义记忆来源并请求刷新相关摘要。原始对话和独立长期规则不会删除，摘要更新可能延迟。</p><div className="flex gap-2"><Button size="xs" variant="destructive" disabled={busy} onClick={()=>void forgetSource()}>确认撤回此来源</Button><Button size="xs" variant="outline" onClick={()=>setConfirmation(false)}>取消</Button></div></div>}
      </div>
    </div>}
  </section>;
}
