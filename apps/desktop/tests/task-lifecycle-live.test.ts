import { describe, expect, it } from "vitest";
import { bootLiveHost } from "./helpers/liveHost";
import { sseStart, sseToolCalls, sseFinish, sseText, systemText, toolNamesOf, toolResultTexts } from "./helpers/fakeModel";

describe("Agent task lifecycle through real Pi, domain services and SQLite",()=>{
  it("discovers goal and rhythm details without false scheduling or creating stale ids",async()=>{
    const rig=await bootLiveHost({workLifecycle:true});
    try{
      const thread=await rig.sessionHost.createThread({title:"目标与调度"});
      const goal=await rig.bridge.goals.upsert({threadId:thread.id,title:"长期经营",successCriteria:"取得实际有效合同"});
      const rhythm=await rig.bridge.rhythms.upsert({goalId:goal.id,title:"每日巡检",prompt:"核对经营证据",enabled:true});
      rig.onRespond(({res,index})=>{
        sseStart(res);
        const calls:ReadonlyArray<readonly [string,string,Record<string,unknown>]> =
          index===1?[["goal-list","goal_manage",{action:"list",limit:1}]]:
          index===2?[["goal-get","goal_manage",{action:"get",id:goal.id}]]:
          index===3?[["rhythm-list","rhythm_manage",{action:"list",limit:1}]]:
          index===4?[["rhythm-get","rhythm_manage",{action:"get",id:rhythm.id}]]:
          index===5?[["stale-goal","goal_manage",{action:"upsert",id:"goal-does-not-exist",title:"不应创建"}]]:
          index===6?[["stale-rhythm","rhythm_manage",{action:"upsert",id:"rhy-does-not-exist",title:"不应创建"}]]:
          [];
        if(calls.length){sseToolCalls(res,calls);sseFinish(res,"tool_calls");}
        else{sseText(res,"已核对。");sseFinish(res,"stop");}
      });
      await rig.sessionHost.sendMessage({threadId:thread.id,text:"查看目标、定时任务及实际调度状态。",model:rig.model});
      const results=toolResultTexts(rig.requests.at(-1)!).join("\n");
      expect(results).toContain('"total":1');
      expect(results).toContain("取得实际有效合同");
      expect(results).toContain("核对经营证据");
      expect(results).toContain('"schedulesOn":false');
      expect(results).toContain('"autoScheduled":false');
      expect(await rig.repos.getGoal("goal-does-not-exist")).toBeNull();
      expect(await rig.repos.getRhythm("rhy-does-not-exist")).toBeNull();
    }finally{await rig.close();}
  },30_000);
  it("enumerates actual artifacts for a specific execution and retrieves exact details",async()=>{
    const rig=await bootLiveHost({workLifecycle:true});
    try{
      const thread=await rig.sessionHost.createThread({title:"查阅产物"});
      const first=await rig.artifactService.record({threadId:thread.id,runId:"tel-example",kind:"file",title:"报告",location:"/tmp/actual-report.md",summary:"核验后的报告",producer:"boss"});
      await rig.artifactService.record({threadId:thread.id,runId:"tel-example",kind:"file",title:"另一份资料",location:"/tmp/other.md",producer:"boss"});
      await rig.artifactService.record({threadId:thread.id,runId:"tel-unrelated",kind:"file",title:"不关联的内容",location:"/tmp/unrelated.md",producer:"boss"});
      rig.onRespond(({res,index})=>{
        sseStart(res);
        if(index===1){sseToolCalls(res,[["discover-art","tool_search",{query:"artifact_list"}]]);sseFinish(res,"tool_calls");}
        else if(index===2){sseToolCalls(res,[["art-page","artifact_list",{runId:"tel-example",limit:1}]]);sseFinish(res,"tool_calls");}
        else if(index===3){sseToolCalls(res,[["art-get","artifact_list",{id:first.id}]]);sseFinish(res,"tool_calls");}
        else{sseText(res,"已核对产物。");sseFinish(res,"stop");}
      });
      await rig.sessionHost.sendMessage({threadId:thread.id,text:"查阅这次执行的产物。",model:rig.model});
      const results=toolResultTexts(rig.requests.at(-1)!).join("\n");
      expect(results).toContain('"total":2');
      expect(results).toContain('"nextCursor"');
      expect(results).toContain("/tmp/actual-report.md");
      expect(results).toContain("核验后的报告");
      expect(results).not.toContain("不关联的内容");
    }finally{await rig.close();}
  },30_000);
  it("discovers a task, claims it, checkpoints, and explicitly completes its own execution",async()=>{
    const rig=await bootLiveHost({workLifecycle:true});
    try {
      const thread=await rig.sessionHost.createThread({title:"执行真实任务"});
      const task=await rig.bridge.goals.upsertTask!({threadId:thread.id,title:"核实报告",description:"只读检查报告是否完整",acceptanceCriteria:"报告包含三部分",status:"pending"});
      const other=await rig.bridge.goals.upsertTask!({threadId:thread.id,title:"另一项工作",status:"pending"});
      rig.onRespond(({res,index})=>{
        sseStart(res);
        const calls:ReadonlyArray<readonly [string,string,Record<string,unknown>]> =
          index===1?[["list","task_read",{action:"list",limit:1}]]:
          index===2?[["get","task_read",{action:"get",id:task.id}]]:
          index===3?[["claim","task_update",{action:"upsert",id:task.id,status:"running"}]]:
          index===4?[["checkpoint","task_update",{action:"upsert",id:task.id,progressSummary:"已核对报告的三部分。"}]]:
          index===5?[["complete","task_update",{action:"complete",id:task.id,completionNote:"实际检查报告三部分均存在（隔离测试证据）。"}]]:
          [];
        if(calls.length){sseToolCalls(res,calls);sseFinish(res,"tool_calls");}
        else{sseText(res,"已记录完成。");sseFinish(res,"stop");}
      });
      await rig.sessionHost.sendMessage({threadId:thread.id,text:"核实报告，并完成这项工作。",model:rig.model});
      // Real first-request wire check: task_read + task_update direct, task_manage absent,
      // and task_plan / task_collaborate / task_delete listed in <available_capabilities>.
      const firstTools = toolNamesOf(rig.requests[0]!);
      expect(firstTools).toContain("task_read");
      expect(firstTools).toContain("task_update");
      expect(firstTools).not.toContain("task_manage");
      expect(firstTools).not.toContain("task_plan");
      expect(firstTools).not.toContain("task_collaborate");
      expect(firstTools).not.toContain("task_delete");
      const firstSys = systemText(rig.requests[0]!);
      expect(firstSys).toContain("<available_capabilities>");
      expect(firstSys).toContain("task_plan —");
      expect(firstSys).toContain("task_collaborate —");
      expect(firstSys).toContain("task_delete —");
      const results=toolResultTexts(rig.requests.at(-1)!);
      expect(results.join("\n")).toContain('"total":2');
      expect(results.join("\n")).toContain('"nextCursor"');
      expect(results.join("\n")).toContain("报告包含三部分");
      expect(results.join("\n")).toContain('"status":"running"');
      const rows=await rig.bridge.goals.listTasks!({});
      const finished=rows.find(row=>row.id===task.id);
      expect(finished).toMatchObject({status:"done",completedBy:"agent",completionNote:"实际检查报告三部分均存在（隔离测试证据）。",progressSummary:"已核对报告的三部分。"});
      expect(rows.find(row=>row.id===other.id)?.status).toBe("pending");
      const prior=(await rig.repos.pageRunTelemetry({taskId:task.id,limit:1})).items[0]!;
      expect(prior.status).toBe("completed");
      const base=rig.requests.length;
      rig.onRespond(({res,index})=>{
        sseStart(res);
        if(index===base+1){sseToolCalls(res,[["discover-run","tool_search",{query:"thread_inspect"}]]);sseFinish(res,"tool_calls");}
        else if(index===base+2){sseToolCalls(res,[["read-run","thread_inspect",{taskId:task.id}]]);sseFinish(res,"tool_calls");}
        else{sseText(res,"已复查。");sseFinish(res,"stop");}
      });
      await rig.sessionHost.sendMessage({threadId:thread.id,text:"查找已完成任务的真实执行历史。",model:rig.model});
      const history=toolResultTexts(rig.requests.at(-1)!).join("\n");
      expect(history).toContain(prior.id);
      expect(history).toContain('"status":"completed"');

    }finally{await rig.close();}
  },30_000);
});