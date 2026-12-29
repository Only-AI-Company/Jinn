import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { bootLiveHost } from "./helpers/liveHost";
import { sseStart, sseToolCalls, sseFinish, sseText, toolResultTexts, toolNamesOf, systemText } from "./helpers/fakeModel";

describe("Owner memory and resource decisions through real Pi and HostBridge", () => {
  it("reads an exact note reference and refreshes private pointers on the next turn", async () => {
    const rig = await bootLiveHost();
    try {
      rig.configStore.writeTopicNote("experience", "private-background-881");
      rig.configStore.updateConfig({ knowledgeRoots: [rig.paths.memoryDir, "relative-directory"] });
      const thread = await rig.sessionHost.createThread({ title: "个人资料" });
      rig.onRespond(({ res, index }) => {
        sseStart(res);
        if (index === 1) sseToolCalls(res, [["find-note", "tool_search", { query: "memory_note_read" }], ["knowledge-first", "knowledge_list", {}]]);
        else if (index === 2) sseToolCalls(res, [["open-note", "memory_note_read", { topic: "note:experience" }]]);
        else if (index === 4) sseToolCalls(res, [["knowledge-next", "knowledge_list", {}]]);
        else sseText(res, "已检查。");
        sseFinish(res, index < 3 || index === 4 ? "tool_calls" : "stop");
      });
      const send = () => rig.sessionHost.sendMessage({ threadId: thread.id, text: "核实我的背景", model: rig.model });
      await send();
      const first = systemText(rig.requests[0]!);
      expect(toolResultTexts(rig.requests.at(-1)!).join(" ")).toContain("private-background-881");
      expect(first).toContain("note:experience");
      expect(toolNamesOf(rig.requests[0]!)).toContain("knowledge_list");
      expect(toolResultTexts(rig.requests.at(-1)!).join(" ")).toContain('"configuredRoots":1');
      expect(first).not.toContain("private-background-881");
      rig.configStore.deleteTopicNote("experience");
      rig.configStore.updateConfig({ knowledgeRoots: [] });
      await send();
      const next = systemText(rig.requests.at(-1)!);
      expect(next).not.toContain("note:experience");
      expect(toolNamesOf(rig.requests[3]!)).toContain("knowledge_list");
      expect(toolResultTexts(rig.requests.at(-1)!).at(-1)).toContain('"configuredRoots":0');
    } finally { await rig.close(); }
  }, 30_000);

  it("does not redirect referenced writes or deletions to a slug collision", async () => {
    const rig = await bootLiveHost();
    try {
      rig.configStore.writeTopicNote("experience", "original");
      rig.configStore.writeTopicNote("note-experience", "unrelated");
      await expect(rig.bridge.memory.writeTopicNote("note:experience", "wrong")).rejects.toThrow("主题名");
      await expect(rig.bridge.memory.deleteTopicNote("note:experience")).rejects.toThrow("主题名");
      expect(rig.configStore.readTopicNote("note-experience")).toBe("unrelated");
      expect(rig.configStore.readTopicNote("experience")).toBe("original");
      expect(await rig.bridge.memory.readTopicNote("note:Experience")).toBeNull();
    } finally { await rig.close(); }
  });

  it("reads a long note to the end with a revision and rejects a stale page", async () => {
    const rig = await bootLiveHost();
    try {
      const body = "经历😀".repeat(2200) + "tail-marker";
      rig.configStore.writeTopicNote("long", body);
      const thread = await rig.sessionHost.createThread({ title: "读取长文" });
      const parts: string[] = [];
      let cursor: { offset: number; revision: string } | undefined;
      rig.onRespond(({ request, res, index }) => {
        sseStart(res);
        if (index === 1) sseToolCalls(res, [["load", "tool_search", { query: "memory_note_read" }]]);
        else if (index === 2) sseToolCalls(res, [["page0", "memory_note_read", { topic: "note:long" }]]);
        else {
          const raw = toolResultTexts(request).at(-1) ?? "";
          const line = raw.split("\n").find(text => text.startsWith('{"revision":'));
          if (!line || index > 12) { sseText(res, "结束"); sseFinish(res, "stop"); return; }
          const page: { revision: string; nextOffset: number | null; content: string } = JSON.parse(line);
          parts.push(page.content);
          if (page.nextOffset !== null) cursor = { offset: page.nextOffset, revision: page.revision };
          else rig.configStore.writeTopicNote("long", "replacement");
          sseToolCalls(res, [["page" + index, "memory_note_read", { topic: "note:long", ...cursor }]]);
        }
        sseFinish(res, "tool_calls");
      });
      await rig.sessionHost.sendMessage({ threadId: thread.id, text: "读取长文并验证版本", model: rig.model });
      expect(parts.join("") === body).toBe(true);
      expect(toolResultTexts(rig.requests.at(-1)!).at(-1)).toContain("版本");
    } finally { await rig.close(); }
  }, 30_000);

  it("discovers actual light apps and controls the same managed runtime from an Agent conversation", async () => {
    const rig = await bootLiveHost();
    try {
      const dir = join(rig.paths.appsDir,"agent-static");
      mkdirSync(dir,{recursive:true});
      writeFileSync(join(dir,"app.json"),JSON.stringify({schemaVersion:1,id:"agent-static",name:"Agent static app",description:"Real local test",kind:"static"}));
      writeFileSync(join(dir,"index.html"),"<h1>actual app</h1>");
      const thread = await rig.sessionHost.createThread({title:"轻应用测试"});
      rig.onRespond(({res,index}) => {
        sseStart(res);
        if (index === 1) sseToolCalls(res,[["discover","tool_search",{query:"light_app_list light_app_control light_app_get"}]]);
        else if (index === 2) sseToolCalls(res,[["apps-list","light_app_list",{}]]);
        else if (index === 3) sseToolCalls(res,[["app-launch","light_app_control",{id:"agent-static",action:"launch"}]]);
        else if (index === 4) sseToolCalls(res,[["app-get","light_app_get",{id:"agent-static"}]]);
        else if (index === 5) sseToolCalls(res,[["app-stop","light_app_control",{id:"agent-static",action:"stop"}]]);
        else sseText(res,"已启动、检查并停止。");
        sseFinish(res,index < 6 ? "tool_calls" : "stop");
      });
      await rig.sessionHost.sendMessage({threadId:thread.id,text:"查看轻应用，启动 agent-static，核实状态后停止。",model:rig.model});
      const results = toolResultTexts(rig.requests.at(-1)!).join("\n");
      expect(results).toContain('"ref":"app:agent-static"');
      expect(results).toContain('"status":"running"');
      expect(results).toMatch(/http:\/\/127\.0\.0\.1:\d+/);
      expect(results).toContain('"status":"stopped"');
      expect(results).not.toContain("not found");
    } finally { await rig.close(); }
  }, 30_000);

  it("discovers registered knowledge and reads the original through real Agent tools without a workspace", async () => {
    const rig = await bootLiveHost();
    try {
      const root = join(rig.paths.homeDir, "personal-library");
      mkdirSync(root);
      const path = join(root, "career.md");
      writeFileSync(path, "# Career\nquartzcareer: original specialist evidence");
      rig.configStore.updateConfig({ knowledgeRoots: [root] });
      const thread = await rig.sessionHost.createThread({title:"查询知识库"});
      rig.onRespond(({res,index}) => {
        sseStart(res);
        if (index === 1) {
          sseToolCalls(res, [["search-knowledge","memory_search",{query:"quartzcareer",scope:"knowledge"}],["list-knowledge","knowledge_list",{}]]);
          sseFinish(res,"tool_calls");
        } else if (index === 2) {
          sseToolCalls(res, [["read-knowledge","knowledge_read",{ref:"file:"+path}]]);
          sseFinish(res,"tool_calls");
        } else {
          sseText(res,"已读取原始资料。"); sseFinish(res,"stop");
        }
      });
      await rig.sessionHost.sendMessage({threadId:thread.id,text:"请核实我自己的职业资料。",model:rig.model});
      const results = toolResultTexts(rig.requests.at(-1)!).join("\n");
      expect(results).toContain("[knowledge] career.md");
      expect(results).toContain("file:"+path);
      expect(results).toContain("original specialist evidence");
      expect(results).toContain('"total":1');
      expect(results).not.toContain("超过单次返回的上限");
      rig.configStore.updateConfig({ knowledgeRoots: [] });
      expect(await rig.memorySearch.search("quartzcareer",8,"knowledge")).toEqual([]);
    } finally { await rig.close(); }
  }, 30_000);

  it("returns bounded asset search summaries instead of spilling large records", async () => {
    const rig = await bootLiveHost();
    try {
      const ids: string[] = [];
      for (let i = 0; i < 6; i++) {
        const item = await rig.assetService.add({
          type: "repository", key: "budget-repo-" + i, name: "Budget repository " + i,
          locator: "/tmp/budget-repo-" + i, content: "资料".repeat(900),
          source: "evidence-".repeat(400), checkResult: "ok",
        });
        ids.push(item.record.id);
      }
      const thread = await rig.sessionHost.createThread({title:"资产分页"});
      rig.onRespond(({res,index}) => {
        sseStart(res);
        if (index === 1) {
          sseToolCalls(res, [["asset-page","asset_search",{type:"repository",limit:30}]]);
          sseFinish(res,"tool_calls");
        } else {
          sseText(res,"已查询资产。");
          sseFinish(res,"stop");
        }
      });
      await rig.sessionHost.sendMessage({threadId:thread.id,text:"列出仓库资产。",model:rig.model});
      const results = toolResultTexts(rig.requests.at(-1)!).join("\n");
      expect(results).toContain('"summaryOnly":true');
      expect(results).toContain('"matched":6');
      for (const id of ids) expect(results).toContain(id);
      expect(results).not.toContain("evidence-".repeat(20));
      expect(results).not.toContain("超过单次返回的上限");
    } finally { await rig.close(); }
  }, 30_000);

  it("reads oversized asset detail by field through Pi without spilling or dropping the original", async () => {
    const rig = await bootLiveHost();
    try {
      const content = "详细资料😀".repeat(1700) + "END-OF-ASSET";
      const item = await rig.assetService.add({
        type: "repository", key: "large-detail", name: "Large detail",
        locator: "/tmp/large-detail", content, source: "actual evidence", checkResult: "ok",
      });
      const thread = await rig.sessionHost.createThread({title:"资产详情分页"});
      let offset = 0;
      let reconstructed = "";
      let revision = "";
      let responseError: unknown;
      function lastResult(request: Parameters<typeof toolResultTexts>[0]) {
        const results = toolResultTexts(request);
        return JSON.parse(results.at(-1)!.split("\n").slice(1,-1).join("\n"));
      }
      rig.onRespond(({res,index}) => {
        sseStart(res);
        try {
        if (index === 1) {
          sseToolCalls(res,[["discover-asset-get","tool_search",{query:"asset_get"}]]);
          sseFinish(res,"tool_calls");
        } else if (index === 2) {
          sseToolCalls(res,[["asset-meta","asset_get",{type:"repository",id:item.record.id}]]);
          sseFinish(res,"tool_calls");
        } else if(index === 3) {
          const result = lastResult(rig.requests.at(-1)!);
          expect(result.complete).toBe(false);
          expect(result.fields.some((f:{field:string})=>f.field==="content")).toBe(true);
          revision = result.revision;
          sseToolCalls(res,[["asset-field","asset_get",{type:"repository",id:item.record.id,field:"content",expectedRevision:revision}]]);
          sseFinish(res,"tool_calls");
        } else {
          const result = lastResult(rig.requests.at(-1)!);
          expect(result.field).toBe("content");
          expect(result.offset).toBe(offset);
          reconstructed += result.chunk;
          if(result.nextOffset!==null && index<16) {
            offset = result.nextOffset;
            sseToolCalls(res,[["asset-field-"+index,"asset_get",{type:"repository",id:item.record.id,field:"content",offset,expectedRevision:revision}]]);
            sseFinish(res,"tool_calls");
          } else {
            sseText(res,"已读取完整资料。");sseFinish(res,"stop");
          }
        }
        } catch(error) {
          responseError = error;
          sseText(res,"读取测试失败。");sseFinish(res,"stop");
        }
      });
      await rig.sessionHost.sendMessage({threadId:thread.id,text:"完整读取这个资产的原始详细资料。",model:rig.model});
      expect(responseError).toBeUndefined();
      expect(reconstructed).toBe(content);
      expect(toolResultTexts(rig.requests.at(-1)!).join("\n")).not.toContain("超过单次返回的上限");
    } finally { await rig.close(); }
  }, 30_000);

  it("offers independent memory/asset tools, returns full verified context and keeps the domains separate", async () => {
    const rig = await bootLiveHost();
    try {
      rig.configStore.writeTopicNote("owner-test-experience", "# 用户经验\n熟悉 Elixir OTP 调度，适合工作流系统的架构交付。");
      await rig.memorySearch.syncNow();
      const asset = await rig.assetService.add({
        type: "repository", key: "workflow-repo", name: "Workflow repository",
        locator: "/tmp/workflow-source", content: "工作流源代码", source: "隔离测试资料", checkResult: "ok",
      });
      const thread = await rig.sessionHost.createThread({ title: "核验背景与资源" });
      rig.onRespond(({ res, index }) => {
        sseStart(res);
        if (index === 1) {
          sseToolCalls(res, [
            ["memory-call", "memory_search", {query: "Elixir OTP", scope:"knowledge"}],
            ["asset-call", "asset_search", {type: "repository", query: "Workflow repository 网站 产品"}],
            ["discover-assets", "tool_search", {query: "asset_overview asset_get"}],
          ]);
          sseFinish(res, "tool_calls");
        } else if (index === 2) {
          sseToolCalls(res, [
            ["overview-call", "asset_overview", {}],
            ["asset-detail", "asset_get", {type:"repository",id:asset.record.id}],
          ]);
          sseFinish(res, "tool_calls");
        } else {
          sseText(res, "依据历史经验和实际资源判断，先核验工作流仓库。");
          sseFinish(res, "stop");
        }
      });
      await rig.sessionHost.sendMessage({threadId:thread.id,text:"结合我的经验和实际资源判断能做什么，不创建任务。",model:rig.model});
      expect(toolNamesOf(rig.requests[0]!)).toContain("asset_search");
      expect(toolNamesOf(rig.requests[0]!)).not.toContain("asset_overview");
      expect(toolNamesOf(rig.requests[1]!)).toContain("asset_overview");
      expect(toolResultTexts(rig.requests.at(-1)!).join(" ")).toContain('"repository":1');
      expect(systemText(rig.requests[0]!)).not.toContain("/tmp/workflow-source");
      expect(toolNamesOf(rig.requests[0]!)).toContain("memory_search");
      const results = toolResultTexts(rig.requests.at(-1)!).join("\n");
      expect(results).toContain("owner-test-experience");
      expect(results).toContain("Elixir OTP");
      expect(results).toContain("Workflow repository");
      expect(results).toContain('"totalRecords":1');
      expect(results).toContain("/tmp/workflow-source");
      expect(results).toContain(asset.record.id);
      expect(results).not.toContain("当前会话未获个人资产访问授权");
    } finally { await rig.close(); }
  }, 30_000);
});
