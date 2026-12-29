import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { getToolHostBridge, headOf, tailOf, overTextBudget, wrapUntrustedExternalData, type LightAppView } from "../../host-sdk/src/index";

const namespace = {name:"light_apps",aliases:["轻应用","app","local app","application","应用"],description:"查询与管理 Jinn 本地轻应用的实际安装、启动、停止、重启、地址及运行日志；不等于业务数据接口"};
const id = Type.String({ description: "Exact light app id (or app:<id> ref) from light_app_list", pattern: "^(?:app:)?[a-z0-9][a-z0-9-]{0,48}$" });
const normalizeAppId = (raw: string): string => raw.replace(/^app:/u, "");
function summary(app: LightAppView) {
  return {ref:"app:"+app.id,id:app.id,name:headOf(app.name,250),description:headOf(app.description,500),kind:app.kind,
    dirPath:headOf(app.dirPath,1000),manifestValid:app.manifestValid,autoStart:app.autoStart===true,status:app.status,url:app.url,
    errorMessage:app.errorMessage ? headOf(app.errorMessage,500) : null};
}
function response(value:unknown,ok=true) {
  return {content:[{type:"text" as const,text:wrapUntrustedExternalData("light-apps",JSON.stringify(value))}],details:{ok}};
}
export default function lightApps(pi:ExtensionAPI):void {
  pi.registerTool(defineTool({
    name:"light_app_list",label:"查询本地轻应用",namespace,exposure:"deferred",
    description:"List installed light apps with live status, manifest validity, and loopback URL. Independent of Workspace, memory or assets. Page via nextOffset with same query. Use light_app_get for exact current details, light_app_control for local runtime actions, light_app_logs to diagnose. Does not read business records.",
    annotations:{readOnlyHint:true,openWorldHint:false},
    parameters:Type.Object({query:Type.Optional(Type.String()),offset:Type.Optional(Type.Integer({minimum:0})),limit:Type.Optional(Type.Integer({minimum:1,maximum:20}))}),
    async execute(_id,p,signal,_update,ctx){
      const bridge=getToolHostBridge(signal);
      if(!bridge?.apps)throw Error("轻应用服务不可用。");
      const all=await bridge.apps.list({sessionId:ctx.sessionManager.getSessionId()});
      const query=p.query?.trim().toLowerCase()??"";
      const matches=all.filter(app=>!query||[app.id,app.name,app.description].some(value=>value.toLowerCase().includes(query)));
      const offset=p.offset??0;
      const records:ReturnType<typeof summary>[]=[];
      const page=()=>({total:all.length,matched:matches.length,records,nextOffset:offset+records.length<matches.length?offset+records.length:null});
      for (const app of matches.slice(offset,offset+(p.limit??10))) {
        records.push(summary(app));
        if(overTextBudget(response(page()).content[0]!.text)){records.pop();break;}
      }
      // F-38（S4 复审收口）: 超限来自未裁剪的 url/id（description 本来就截在 500B）——裁掉超长
      // 字段后必须仍走 response()（其 wrapUntrustedExternalData 是安全边界，绕过=漏口），返回
      // 合法分页 JSON 而不是裸 JSON。
      if(matches.length>offset&&!records.length){
        const first=summary(matches[offset]!);
        const entry={...first,url:first.url?headOf(first.url,300):null,description:headOf(first.description,500),id:headOf(first.id,120),dirPath:headOf(first.dirPath,300)};
        records.push(entry);
      }
      return response(page());
    },
  }));
  pi.registerTool(defineTool({
    name:"light_app_get",label:"查看轻应用状态",namespace,exposure:"deferred",
    description:"Get one installed light app by id, with current status and actual URL. Creating a light app is a person-only operation — if one is missing, ask the user to put it in the apps directory or use the plugins page, not historical search snippets. Running only means the managed local runtime started; inspect business functions via its own tools.",
    annotations:{readOnlyHint:true,openWorldHint:false},parameters:Type.Object({id}),
    async execute(_id,p,signal,_update,ctx){
      const bridge=getToolHostBridge(signal);if(!bridge?.apps)throw Error("轻应用服务不可用。");
      const appId = normalizeAppId(p.id);
      const app=await bridge.apps.get({sessionId:ctx.sessionManager.getSessionId()},appId);
      return response(app?summary(app):{notFound:true,id:appId},!!app);
    },
  }));
  pi.registerTool(defineTool({
    name:"light_app_control",label:"启动、停止或重启轻应用",namespace,exposure:"deferred",
    description:"Launch, stop, or restart an installed light app by exact id in its sandboxed runtime. Use only when needed for the user's work; verify returned status/URL; a failed startup is not success. No arbitrary commands, no installing apps or changing auto-start.",
    annotations:{readOnlyHint:false,openWorldHint:false},parameters:Type.Object({id,action:Type.Union([Type.Literal("launch"),Type.Literal("stop"),Type.Literal("restart")],{description:"Lifecycle action: launch, stop, or restart"})}),
    async execute(_id,p,signal,_update,ctx){
      const bridge=getToolHostBridge(signal);if(!bridge?.apps)throw Error("轻应用服务不可用。");
      const appId = normalizeAppId(p.id);
      const app=await bridge.apps.control({sessionId:ctx.sessionManager.getSessionId()},appId,p.action);
      const ok=p.action==="stop"?app.status==="stopped":app.status==="running"&&!!app.url;
      return {
        ...response({action:p.action,ok,app:summary(app)},ok),
        ...(ok ? {} : { isError: true }),
      };
    },
  }));
  pi.registerTool(defineTool({
    name:"light_app_logs",label:"读取轻应用运行日志",namespace,exposure:"deferred",
    description:"Read recent sanitized local runtime logs for an app id to diagnose startup or service failures. Bounded tail with explicit truncation. Does not start or modify apps.",
    annotations:{readOnlyHint:true,openWorldHint:false},parameters:Type.Object({id,lines:Type.Optional(Type.Integer({minimum:1,maximum:80,description:"Tail line count to return (default 30, max 80)"}))}),
    async execute(_id,p,signal,_update,ctx){
      const bridge=getToolHostBridge(signal);if(!bridge?.apps)throw Error("轻应用服务不可用。");
      const appId = normalizeAppId(p.id);
      const all=await bridge.apps.logs({sessionId:ctx.sessionManager.getSessionId()},appId);
      const selected=all.slice(-(p.lines??30)).join("\n");
      const log=tailOf(selected,7000);
      return {content:[{type:"text",text:wrapUntrustedExternalData("light-app-logs",JSON.stringify({id:appId,totalLines:all.length,truncated:all.length>(p.lines??30)||log!==selected})+"\n"+log)}],details:{ok:true}};
    },
  }));
}
