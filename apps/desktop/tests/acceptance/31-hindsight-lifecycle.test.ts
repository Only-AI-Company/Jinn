import { createServer } from "node:net";
import { readFileSync, writeFileSync, chmodSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import type { LightAppView } from "../../src/shared/lightApps";
import type { ExtensionConfigActionResult, ExtensionConfigPanelSnapshot } from "../../../../packages/host-sdk/src/extensionConfig";
import { finish, launchApp, makeDirs, type LaunchedApp } from "./harness/launchApp";

const id = "@jinn/pi-ext-hindsight";
const delay = (ms:number) => new Promise(resolve => setTimeout(resolve,ms));
async function freePort():Promise<number> {
  const server = createServer();
  return new Promise((resolve,reject)=>{
    server.on("error",reject);
    server.listen(0,"127.0.0.1",()=>{
      const addr=server.address();
      if(!addr||typeof addr==="string"){server.close();reject(Error("no test port"));return;}
      server.close(()=>resolve(addr.port));
    });
  });
}
test("Hindsight: combined Start persists key, fresh app launches configured daemon without opening settings",async()=>{
  const dirs=makeDirs(), port=await freePort();
  const endpoint="http://127.0.0.1:"+port;
  const binary=join(dirs.root,"hindsight-api");
  const marker=join(dirs.root,"launches");
  const key="synthetic-acceptance-only-key";
  writeFileSync(binary,`#!${process.execPath}
const fs=require("node:fs");
const http=require("node:http");
if(process.env.HINDSIGHT_API_LLM_PROVIDER!=="gemini"||
   process.env.HINDSIGHT_API_LLM_MODEL!=="gemini-3.1-flash-lite"||
   process.env.HINDSIGHT_API_EMBEDDINGS_PROVIDER!=="google"||
   process.env.HINDSIGHT_API_EMBEDDINGS_GEMINI_MODEL!=="gemini-embedding-001"||
   process.env.HINDSIGHT_API_LLM_API_KEY!==${JSON.stringify(key)}||
   process.env.HINDSIGHT_API_EMBEDDINGS_GEMINI_API_KEY!==${JSON.stringify(key)})process.exit(42);
fs.appendFileSync(${JSON.stringify(marker)},"launch"+String.fromCharCode(10));
const server=http.createServer((req,res)=>{
 res.setHeader("Content-Type","application/json");
 const url=new URL(req.url,"http://127.0.0.1");
 const p=url.pathname;
 let answer;
 if(p==="/health")answer={status:"healthy"};
 else if(p.endsWith("/memories/list"))answer={items:[{id:"test-unit",text:"隔离验收：自动学习内容",fact_type:"experience",state:"active",document_id:"test-doc",source_memory_ids:[]}],total:1,offset:0};
 else if(p.endsWith("/documents/test-doc"))answer={id:"test-doc",original_text:"隔离验收：学习来源原文"};
 else if(p.endsWith("/documents"))answer={items:[{id:"test-doc",created_at:"2026-12-16T00:00:00Z",memory_unit_count:1,text_length:13}],total:1,next_cursor:null};
 else answer={total_nodes:1,total_links:0,total_documents:1,total_observations:0};
 res.end(JSON.stringify(answer));
});
server.listen(Number(process.env.HINDSIGHT_API_PORT),"127.0.0.1");
process.on("SIGTERM",()=>server.close(()=>process.exit(0)));
`);
  chmodSync(binary,0o700);
  let first:LaunchedApp|undefined, second:LaunchedApp|undefined;
  const call=(app:LaunchedApp,action:string,values?:Record<string,string|boolean>)=>
    app.bridge<ExtensionConfigActionResult>(`settings.runExtensionAction(${JSON.stringify(id)},${JSON.stringify(action)},${JSON.stringify(values??{})})`);
  const panels=(app:LaunchedApp)=>app.bridge<ExtensionConfigPanelSnapshot[]>("settings.listExtensionConfigs()");
  try{
    first=await launchApp({dirs});
    for (const name of ["selected", "on-demand"]) {
      const dir=join(dirs.jinnHome,"apps",name);
      mkdirSync(dir,{recursive:true});
      writeFileSync(join(dir,"app.json"),JSON.stringify({schemaVersion:1,id:name,name,description:"隔离验收",kind:"static",entry:"index.html",autoStart:true}));
      writeFileSync(join(dir,"index.html"),"<h1>"+name+"</h1>");
    }
    const listed=await first.bridge<LightAppView[]>("apps.list()");
    expect(listed.filter(a=>a.id==="selected"||a.id==="on-demand").every(a=>a.status==="stopped"&&!a.autoStart)).toBe(true);
    const chosen=await first.bridge<LightAppView>('apps.setAutoStart("selected",true)');
    expect(chosen.autoStart).toBe(true);
    expect(chosen.status).toBe("stopped");
    const launched=await first.bridge<LightAppView>('apps.launch("selected")');
    expect(launched.status).toBe("running");
    expect(await (await fetch(launched.url!)).text()).toContain("selected");
    if(!(await panels(first)).some(p=>p.extensionId===id)){
      await first.bridge(`settings.addPackage(${JSON.stringify(id)})`);
    }
    expect((await panels(first)).some(p=>p.extensionId===id)).toBe(true);
    const started=await call(first,"start_service",{
      enabled:true,baseUrl:endpoint,bankId:"jinn-acceptance",binaryPath:binary,
      llmProvider:"gemini",llmModel:"gemini-3.1-flash-lite",embeddingsProvider:"google",
      embeddingsModel:"gemini-embedding-001",apiKey:key,autoInject:false,autoRetain:false
    });
    if (!started.ok) {
      const log = join(dirs.jinnHome,"hindsight","logs","hindsight.log");
      throw Error(started.message + (existsSync(log) ? "\n" + readFileSync(log,"utf8").slice(-2000) : ""));
    }
    expect(started).toMatchObject({ok:true,configurationSaved:true});
    const status=(await panels(first)).find(p=>p.extensionId===id)?.status;
    expect(status?.configuredSecrets).toContain("apiKey");
    expect(status?.values).not.toHaveProperty("apiKey");
    expect(readFileSync(marker,"utf8").trim().split("\n")).toHaveLength(1);
    const encrypted=readFileSync(join(dirs.userData,"jinn","vault","secrets.enc"),"utf8");
    expect(encrypted).not.toContain(key);
    expect(JSON.parse(encrypted).entries).toHaveProperty("ext:pi-ext-hindsight:apiKey");
    expect(await call(first,"test_connection")).toMatchObject({ok:true});
    // Normal APP quit must stop both managed resources without manual Stop.
    expect((await first.close()).exit).toBe("quit");
    await expect(fetch(endpoint+"/health",{signal:AbortSignal.timeout(1000)})).rejects.toBeDefined();
    await expect(fetch(launched.url!,{signal:AbortSignal.timeout(1000)})).rejects.toBeDefined();
    // No calls into the configuration UI on the second launch until daemon start is observed.
    second=await launchApp({dirs,model:first.model});
    let healthy=false;
    for(let i=0;i<60;i++){
      if(existsSync(marker)&&readFileSync(marker,"utf8").trim().split("\n").length===2){
        try{healthy=(await fetch(endpoint+"/health",{signal:AbortSignal.timeout(500)})).ok;}catch{}
        if(healthy)break;
      }
      await delay(250);
    }
    expect(healthy).toBe(true);
    const apps=await second.bridge<LightAppView[]>("apps.list()");
    const auto=apps.find(a=>a.id==="selected");
    expect(auto?.autoStart).toBe(true);
    expect(auto?.status).toBe("running");
    expect(await (await fetch(auto!.url!)).text()).toContain("selected");
    expect(apps.find(a=>a.id==="on-demand")?.status).toBe("stopped");
    await second.bridge('apps.setAutoStart("selected",false)');
    const restored=(await panels(second)).find(p=>p.extensionId===id)?.status;
    expect(restored?.configuredSecrets).toContain("apiKey");
    expect(restored?.values.llmModel).toBe("gemini-3.1-flash-lite");
    expect(await call(second,"test_connection")).toMatchObject({ok:true});
    await second.window.clickWhenVisible({ name: "记忆" });
    await second.window.clickWhenVisible({role:"tab",name:"自动学习与活动"});
    await second.window.waitForText("隔离验收：自动学习内容",15000);
    await second.window.clickWhenVisible({role:"button",name:"查看学习来源"});
    await second.window.waitForText("隔离验收：学习来源原文",15000);
    await second.window.clickWhenVisible({role:"button",name:"撤回此学习来源"});
    await second.window.waitForText("将永久撤回这份语义记忆来源");
    await second.window.clickWhenVisible({role:"button",name:"取消"});
    await second.window.waitForText("隔离验收：学习来源原文");
    await second.window.screenshot("memory-learning-and-source");
    expect(await call(second,"stop_service")).toMatchObject({ok:true});
  }finally{
    const active=second??first;
    if(active){try{await call(active,"stop_service");}catch{}}
    await finish(active);
  }
},120_000);
