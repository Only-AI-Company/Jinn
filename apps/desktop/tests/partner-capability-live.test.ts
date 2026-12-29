import {describe,expect,it} from "vitest";
import {existsSync,mkdtempSync,rmSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {ResourceLeaseCoordinator} from "../src/main/domain/resourceLeaseCoordinator";
import {bootLiveHost} from "./helpers/liveHost";
import {sseStart,sseToolCalls,sseFinish,sseText,toolResultTexts,userTexts} from "./helpers/fakeModel";

describe("Partner tools with actual Pi, PartnerManager and SQLite",()=>{
  it("finds real partner history, differentiates nonexistent jobs, and reads a long completed result",async()=>{
    const rig=await bootLiveHost({workPartners:true});
    try{
      const thread=await rig.sessionHost.createThread({title:"伙伴历史"});
      const cwd=rig.paths.homeDir;
      const job=await rig.repos.createPartnerJob({parentThreadId:thread.id,partnerId:"fixture",runtime:"pi-session",prompt:"实际任务输入",cwd,externalSessionId:null});
      const body="😀".repeat(3000)+"末尾交付证据";
      await rig.repos.finishPartnerJob(job.id,"completed",body,["report.md"]);
      const finished=(await rig.repos.getPartnerJob(job.id))!;
      for(let i=0;i<101;i++){
        const unrelated=await rig.repos.createPartnerJob({parentThreadId:"thr-other",partnerId:"other",runtime:"pi-session",prompt:"不相关历史",cwd,externalSessionId:null});
        await rig.repos.finishPartnerJob(unrelated.id,"failed","not related",[]);
      }
      rig.onRespond(({res,index})=>{
        sseStart(res);
        const calls:ReadonlyArray<readonly [string,string,Record<string,unknown>]> =
          index===1?[["discover","tool_search",{query:"partner_wait"}]]:
          index===2?[["missing","partner_wait",{jobId:"job-absent",maxSeconds:5}]]:
          index===3?[["history","partner_status",{parentThreadId:thread.id,limit:1}]]:
          index===4?[["first","partner_status",{jobId:job.id,field:"resultSummary",offset:0}]]:
          index===5?[["middle","partner_status",{jobId:job.id,field:"resultSummary",offset:1500,expectedFinishedAt:finished.finishedAt}]]:
          index===6?[["tail","partner_status",{jobId:job.id,field:"resultSummary",offset:3000,expectedFinishedAt:finished.finishedAt}]]:
          [];
        if(calls.length){sseToolCalls(res,calls);sseFinish(res,"tool_calls");}
        else{sseText(res,"已查看。");sseFinish(res,"stop");}
      });
      await rig.sessionHost.sendMessage({threadId:thread.id,text:"查看历史任务与真实回执。",model:rig.model});
      const results=toolResultTexts(rig.requests.at(-1)!).join("\n");
      expect(results).toContain('"outcome":"not_found"');
      expect(results).not.toContain("伙伴还没有做完");
      expect(results).toContain('"total":1');
      expect(results).toContain(job.id);
      expect(results).toContain('"nextOffset":1500');
      expect(results).toContain("末尾交付证据");
      const chunks=toolResultTexts(rig.requests.at(-1)!).flatMap(value=>value.split("\n")).filter(line=>line.startsWith('{"jobId":')&&line.includes('"field":"resultSummary"')).map(line=>JSON.parse(line));
      expect(chunks.map(chunk=>chunk.nextOffset)).toEqual([1500,3000,null]);
      expect(chunks.map(chunk=>chunk.chunk).join("")).toBe(body);
      expect(results).not.toContain("不相关历史");
    }finally{await rig.close();}
  },30_000);

  it("discovers and delegates from the real primary Pi to a real Pi worker and reads its persisted result",async()=>{
    const rig=await bootLiveHost({workPartners:true});
    const cwd=mkdtempSync(join(tmpdir(),"jinn-partner-live-"));
    try{
      const thread=await rig.sessionHost.createThread({title:"真实委派",workspacePath:cwd});
      const selected=await rig.attachmentService.stageAttachment({fileName:"selected-context.txt",mimeType:"text/plain",dataBase64:Buffer.from("ONLY_THIS_SELECTED_CONTEXT").toString("base64")});
      let workerPrompt="";
      rig.configStore.upsertPartner({id:"fixture-worker",name:"Fixture worker",role:"worker",runtime:"pi-session",description:"只读测试伙伴",enabled:true,readOnlyWorkspace:true,model:rig.model},"# Worker fixture");
      let workerRequests=0;
      rig.onRespond(({request,res})=>{
        sseStart(res);
        if(userTexts(request).some(value=>value.includes("WORKER_RUN_FIXTURE"))){
          workerPrompt=userTexts(request).join("\\n");
          workerRequests++;
          sseText(res,"WORKER_ACTUAL_RESULT 已完成只读检查。");
          sseFinish(res,"stop");
          return;
        }
        const results=toolResultTexts(request);
        const receipt=results.flatMap(value=>value.split("\n")).find(line=>line.startsWith('{"id":"job-')&&line.includes('"ref":"job:'));
        if(!results.length){
          sseToolCalls(res,[["discover","tool_search",{query:"partner_list partner_wait"}]]);
        }else if(!results.some(value=>value.includes('"preflight":'))){
          sseToolCalls(res,[["inspect","partner_list",{partnerId:"fixture-worker",checkHealth:true}]]);
        }else if(!receipt){
          sseToolCalls(res,[["delegate","partner_delegate",{partnerId:"fixture-worker",prompt:"只读检查 WORKER_RUN_FIXTURE",expectedOutput:"返回一份简短检查结果",contextRefs:[`attachment:${selected.id}`],cwd}]]);
        }else if(!results.some(value=>value.includes('"status":"completed"')&&value.includes("WORKER_ACTUAL_RESULT"))){
          sseToolCalls(res,[["wait","partner_wait",{jobId:JSON.parse(receipt).id,maxSeconds:10}]]);
        }else{
          sseText(res,"已收到伙伴结果。");
          sseFinish(res,"stop");
          return;
        }
        sseFinish(res,"tool_calls");
      });
      await rig.sessionHost.sendMessage({threadId:thread.id,text:"检查可用伙伴并委派一个只读任务。",model:rig.model});
      expect(workerRequests).toBe(1);
      const jobs=await rig.repos.listPartnerJobs(thread.id);
      expect(jobs).toHaveLength(1);
      expect(jobs[0]).toMatchObject({status:"completed",partnerId:"fixture-worker"});
      expect(jobs[0]?.resultSummary).toContain("WORKER_ACTUAL_RESULT");
      expect(jobs[0]?.expectedOutput).toBe("返回一份简短检查结果");
      expect(jobs[0]?.contextRefs).toEqual([`attachment:${selected.id}`]);
      const manifest=JSON.parse(jobs[0]!.dispatchManifestJson!) as {resources:Array<{ref:string;sha256:string|null}>};
      expect(manifest.resources).toHaveLength(1);
      expect(manifest.resources[0]?.ref).toBe(`attachment:${selected.id}`);
      expect(jobs[0]?.dispatchManifestJson).not.toContain(".jinn-partner-context");
      expect(workerPrompt).toContain(".jinn-partner-context");
      expect(workerPrompt).toContain("返回一份简短检查结果");
      expect(existsSync(join(cwd,".jinn-partner-context",jobs[0]!.id))).toBe(false);
      const results=toolResultTexts(rig.requests.at(-1)!).join("\n");
      expect(results).toContain('"preflight":{"ok":true');
      expect(results).toContain('"status":"completed"');
      expect(results).toContain("WORKER_ACTUAL_RESULT");
    }finally{await rig.close();rmSync(cwd,{recursive:true,force:true});}
  },30_000);

  it("does not hide a live cwd lock behind 101 newer completed jobs",async()=>{
    const rig=await bootLiveHost({workPartners:true});
    const cwd=mkdtempSync(join(tmpdir(),"jinn-partner-lock-"));
    try{
      const thread=await rig.sessionHost.createThread({title:"目录锁",workspacePath:cwd});
      rig.configStore.upsertPartner({id:"fixture",name:"Fixture",role:"worker",runtime:"pi-session",description:"测试",enabled:true});
      rig.partnerManager!.registerRuntime({id:"pi-session",name:"Fixture",description:"测试",probeGlobal:async()=>({available:true,detail:"fixture"}),checkPartnerHealth:async()=>({ok:true,detail:"fixture"}),run:async()=>({status:"completed",summary:"fixture",externalSessionId:null})});
      const live=await rig.repos.createPartnerJob({parentThreadId:thread.id,partnerId:"fixture",runtime:"pi-session",prompt:"活跃写入",cwd,externalSessionId:null});
      // 目录锁的唯一事实源是租约：一个真实运行中的作业会持有 exclusive_write（S0 收敛后夹具同源）。
      const leases=new ResourceLeaseCoordinator(rig.db.client);
      const acquired=await leases.acquire({resourcePath:cwd,resourceKind:"workspace",mode:"exclusive_write",ownerKind:"partner_job",ownerId:live.id});
      expect(acquired.outcome).toBe("acquired");
      for(let i=0;i<101;i++){
        const newer=await rig.repos.createPartnerJob({parentThreadId:thread.id,partnerId:"fixture",runtime:"pi-session",prompt:"较新历史",cwd,externalSessionId:null});
        await rig.repos.finishPartnerJob(newer.id,"completed","done",[]);
      }
      await expect(rig.bridge.partners.delegate({parentThreadId:thread.id,partnerId:"fixture",prompt:"尝试冲突写入",cwd})).rejects.toThrow(/已有运行中的伙伴任务/);
      expect((await rig.repos.getPartnerJob(live.id))?.status).toBe("running");
    }finally{await rig.close();rmSync(cwd,{recursive:true,force:true});}
  },30_000);

  it("omits default preflight on partner_list and runs explicit checkHealth per partnerId",async()=>{
    const rig=await bootLiveHost({workPartners:true});
    try{
      const thread=await rig.sessionHost.createThread({title:"伙伴列表预检"});
      rig.configStore.upsertPartner({id:"ready-pi",name:"Ready Pi",role:"worker",runtime:"pi-session",description:"就绪伙伴",enabled:true,model:rig.model});
      rig.configStore.upsertPartner({id:"missing-acp",name:"Missing ACP",role:"worker",runtime:"acp",acpCommand:"definitely-nonexistent-acp-bin-xyz",description:"缺命令的 ACP 伙伴",enabled:true});
      rig.onRespond(({res,index})=>{
        sseStart(res);
        if(index===1){
          sseToolCalls(res,[["discover","tool_search",{query:"partner_list"}]]);
          sseFinish(res,"tool_calls");
          return;
        }
        if(index===2){
          sseToolCalls(res,[
            ["list","partner_list",{enabled:true}],
            ["ready","partner_list",{partnerId:"ready-pi",checkHealth:true}],
            ["missing","partner_list",{partnerId:"missing-acp",checkHealth:true}],
          ]);
          sseFinish(res,"tool_calls");
          return;
        }
        sseText(res,"已读取列表与显式预检。");
        sseFinish(res,"stop");
      });
      await rig.sessionHost.sendMessage({threadId:thread.id,text:"列出可用伙伴并按需预检。",model:rig.model});
      const results=toolResultTexts(rig.requests.at(-1)!);
      const listJson=results.find(text=>text.includes('"partners":'));
      expect(listJson).toBeDefined();
      const parsedList=JSON.parse(listJson!) as {partners:Array<{id:string;preflight?:{ok:boolean;detail:string}}>};
      expect(parsedList.partners.find(p=>p.id==="ready-pi")?.preflight).toBeUndefined();
      expect(parsedList.partners.find(p=>p.id==="missing-acp")?.preflight).toBeUndefined();

      const readyJson=results.find(text=>text.includes('"id":"ready-pi"')&&text.includes('"preflight":'));
      const missingJson=results.find(text=>text.includes('"id":"missing-acp"')&&text.includes('"preflight":'));
      expect(readyJson).toBeDefined();
      expect(missingJson).toBeDefined();
      const ready=JSON.parse(readyJson!) as {preflight?:{ok:boolean;detail:string}};
      const missing=JSON.parse(missingJson!) as {preflight?:{ok:boolean;detail:string}};
      expect(ready.preflight?.ok).toBe(true);
      expect(missing.preflight?.ok).toBe(false);
      expect(missing.preflight?.detail).toContain("definitely-nonexistent-acp-bin-xyz");
    }finally{await rig.close();}
  },30_000);

  it("limits list preflight to local runtimes and does not probe a remote extension automatically",async()=>{
    const rig=await bootLiveHost({workPartners:true});
    try{
      const thread=await rig.sessionHost.createThread({title:"伙伴列表本地预检边界"});
      rig.configStore.upsertPartner({id:"remote-partner",name:"Remote",role:"worker",runtime:"partner.example",description:"扩展伙伴",enabled:true});
      let remoteHealthChecks=0;
      let remoteGlobalProbes=0;
      rig.partnerManager!.registerRuntime({
        id:"partner.example",name:"Remote runtime",description:"Remote fixture",
        probeGlobal:async()=>{remoteGlobalProbes+=1;return {available:true,detail:"fixture"};},
        checkPartnerHealth:async()=>{remoteHealthChecks+=1;return {ok:true,detail:"remote checked"};},
        run:async()=>({status:"completed",summary:"fixture",externalSessionId:null}),
      });
      rig.onRespond(({res,index})=>{
        sseStart(res);
        if(index===1)sseToolCalls(res,[["discover","tool_search",{query:"partner_list"}]]);
        else if(index===2)sseToolCalls(res,[["list","partner_list",{enabled:true}]]);
        else{sseText(res,"已读取列表。");sseFinish(res,"stop");return;}
        sseFinish(res,"tool_calls");
      });
      await rig.sessionHost.sendMessage({threadId:thread.id,text:"查看伙伴。",model:rig.model});
      const listJson=toolResultTexts(rig.requests.at(-1)!).find(text=>text.includes('"partners":'));
      expect(listJson).toBeDefined();
      const parsed=JSON.parse(listJson!) as {partners:Array<{id:string;preflight?:{ok:boolean;detail:string}}>};
      expect(parsed.partners.find(partner=>partner.id==="remote-partner")?.preflight).toBeUndefined();
      expect(remoteHealthChecks).toBe(0);
      expect(remoteGlobalProbes).toBe(0);
    }finally{await rig.close();}
  },30_000);

  it("updates existing partner IDs without imposing a new-ID syntax and still refuses creation",async()=>{
    const rig=await bootLiveHost({workPartners:true});
    try{
      const thread=await rig.sessionHost.createThread({title:"伙伴 ID update contract"});
      const id="Legacy:partner.id with spaces";
      rig.configStore.upsertPartner({id:"valid-id",name:"Legacy",role:"worker",runtime:"pi-session",description:"before",enabled:true});
      const seededPartners=rig.configStore.listPartners().map(partner=>partner.id==="valid-id"?{...partner,id}:partner);
      writeFileSync(rig.paths.partnersFile,JSON.stringify(seededPartners));
      rig.onRespond(({res,index})=>{
        sseStart(res);
        if(index===1)sseToolCalls(res,[["search","tool_search",{query:"partner_manage"}]]);
        else if(index===2)sseToolCalls(res,[["update","partner_manage",{id,description:"updated existing"}]]);
        else if(index===4)sseToolCalls(res,[["create","partner_manage",{id:"not-present",name:"Must not create"}]]);
        else{sseText(res,"伙伴配置已核对。");sseFinish(res,"stop");return;}
        sseFinish(res,"tool_calls");
      });
      await rig.sessionHost.sendMessage({threadId:thread.id,text:"更新旧伙伴，然后检查新建请求。",model:rig.model});
      await rig.sessionHost.sendMessage({threadId:thread.id,text:"现在尝试创建一个不存在的伙伴。",model:rig.model});
      const partner=rig.configStore.listPartners().find((row)=>row.id===id);
      expect(partner?.description).toBe("updated existing");
      expect(rig.configStore.listPartners().some((row)=>row.id==="not-present")).toBe(false);
      const toolResults=toolResultTexts(rig.requests.at(-1)!);
      expect(toolResults.join("\n")).toContain("新建伙伴及选择伙伴扩展请在伙伴页面完成");
    }finally{await rig.close();}
  },30_000);

  it("reads large ACP configuration through revision-bound pages",async()=>{
    const rig=await bootLiveHost({workPartners:true});
    try{
      const thread=await rig.sessionHost.createThread({title:"ACP configuration pagination"});
      rig.configStore.upsertPartner({id:"large-acp",name:"Large ACP",role:"worker",runtime:"acp",acpCommand:"fixture",description:"fixture",enabled:true});
      const config={agent:null,options:[{id:"model",name:"Model",category:"model",type:"select" as const,current:"m0",choices:Array.from({length:80},(_,i)=>({value:`m${i}`,name:`Model ${i}`,description:"x".repeat(100),current:i===0}))}]};
      rig.partnerManager!.registerRuntime({id:"acp",name:"Fixture",description:"fixture",probeGlobal:async()=>({available:true,detail:"fixture"}),checkPartnerHealth:async()=>({ok:true,detail:"fixture"}),probeSessionConfig:async()=>config,run:async()=>({status:"completed",summary:"fixture",externalSessionId:null})});
      rig.onRespond(({request,res,index})=>{
        sseStart(res);
        const results=toolResultTexts(request);
        const pages=results.filter(t=>t.startsWith('{"partnerId":"large-acp","field":"sessionConfig"')).map(t=>JSON.parse(t));
        if(index===1)sseToolCalls(res,[["discover","tool_search",{query:"partner_list"}]]);
        else if(index===2)sseToolCalls(res,[["inspect","partner_list",{partnerId:"large-acp",inspectSessionConfig:true}]]);
        else if(!pages.length)sseToolCalls(res,[["page0","partner_list",{partnerId:"large-acp",field:"sessionConfig"}]]);
        else if(pages.at(-1).nextOffset!==null){const last=pages.at(-1);sseToolCalls(res,[[`page${pages.length}`,"partner_list",{partnerId:"large-acp",field:"sessionConfig",offset:last.nextOffset,revision:last.revision}]]);}
        else{sseText(res,"done");sseFinish(res,"stop");return;}
        sseFinish(res,"tool_calls");
      });
      await rig.sessionHost.sendMessage({threadId:thread.id,text:"Read all ACP configuration",model:rig.model});
      const results=toolResultTexts(rig.requests.at(-1)!);
      expect(results.join("\n")).toContain('"sessionConfigAvailable":true');
      const pages=results.filter(t=>t.startsWith('{"partnerId":"large-acp","field":"sessionConfig"')).map(t=>JSON.parse(t));
      expect(pages.length).toBeGreaterThan(1);
      expect(pages.at(-1).nextOffset).toBeNull();
      expect(JSON.parse(pages.map(p=>p.chunk).join(""))).toEqual(config);
    }finally{await rig.close();}
  },30_000);

});
