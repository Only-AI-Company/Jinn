import {describe,expect,it} from "vitest";
import {mkdirSync,writeFileSync} from "node:fs";
import {join} from "node:path";
import {bootLiveHost} from "./helpers/liveHost";
import {sseStart,sseToolCalls,sseFinish,sseText,systemText,toolNamesOf,toolResultTexts} from "./helpers/fakeModel";

function jsonResults(request:Record<string,unknown>){
  return toolResultTexts(request).flatMap(text=>text.split("\n"))
    .filter(line=>line.startsWith("{")).flatMap(line=>{try{return [JSON.parse(line)];}catch{return [];}});
}
describe("Extension capabilities on actual Pi and host",()=>{
  it("discovers independent sources with bounded paging and current-session tool detail",async()=>{
    const rig=await bootLiveHost();
    try{
      for(let i=0;i<24;i++){
        const name="fixture-skill-"+String(i).padStart(2,"0");
        const dir=join(rig.paths.skillsDir,name);
        mkdirSync(dir,{recursive:true});
        writeFileSync(join(dir,"SKILL.md"),"---\nname: "+name+"\ndescription: A fixture skill "+i+"\n---\n# Fixture\n");
      }
      await rig.extensionManager.reload({probeMcp:false});
      const thread=await rig.sessionHost.createThread({title:"能力发现"});
      rig.onRespond(({request,res,index})=>{
        sseStart(res);
        const results=jsonResults(request);
        const first=results.find(row=>row.kind==="skill"&&row.offset===0);
        const calls:ReadonlyArray<readonly [string,string,Record<string,unknown>]> =
          index===1?[["discover","tool_search",{query:"extensions_list"}]]:
          index===2?[["extensions","extensions_list",{}]]:
          index===3?[["skills","extensions_list",{kind:"skill",query:"fixture-skill",limit:8}]]:
          index===4?[["page","extensions_list",{kind:"skill",query:"fixture-skill",limit:8,offset:first?.nextOffset??8,revision:first?.revision??"missing"}]]:
          index===5?[["runtime","extensions_list",{kind:"runtime"}]]:
          index===6?[["tool","extensions_list",{kind:"tool",id:"partner_delegate"}]]:
          [];
        if(calls.length){sseToolCalls(res,calls);sseFinish(res,"tool_calls");}
        else{sseText(res,"完成检查");sseFinish(res,"stop");}
      });
      await rig.sessionHost.sendMessage({threadId:thread.id,text:"核实能力来源、技能分页和当前工具。",model:rig.model});
      const results=jsonResults(rig.requests.at(-1)!);
      const extensions=results.find(row=>row.kind==="extension");
      expect(extensions?.total).toBeGreaterThan(0);
      const pages=results.filter(row=>row.kind==="skill");
      expect(pages.map(row=>row.total)).toEqual([24,24]);
      expect(pages.flatMap(row=>row.items.map((item:{name:string})=>item.name))).toEqual(Array.from({length:16},(_,i)=>"fixture-skill-"+String(i).padStart(2,"0")));
      expect(results.find(row=>row.kind==="runtime")?.outcome).toBe("source_error");
      const tool=results.find(row=>row.kind==="tool")?.item;
      expect(tool).toMatchObject({id:"partner_delegate",registeredInSession:true,activeInSession:true,exposure:"direct"});
      expect(tool.inputSchema.properties.partnerId.type).toBe("string");
    }finally{await rig.close();}
  },30_000);
});

it("keeps forbidden tool metadata out of exact and package discovery", async () => {
  const rig = await bootLiveHost();
  try {
    rig.configStore.upsertPartner({id:"boss", allowedTools:["extensions_list","memory_read"]});
    const thread = await rig.sessionHost.createThread({title:"授权范围"});
    rig.onRespond(({res,index}) => {
      sseStart(res);
      if(index === 1) sseToolCalls(res, [
        ["exact","extensions_list",{kind:"tool",id:"memory_record"}],
        ["package","extensions_list",{kind:"extension",query:"pi-ext-memory"}],
      ]);
      else sseText(res,"已检查");
      sseFinish(res,index === 1 ? "tool_calls" : "stop");
    });
    await rig.sessionHost.sendMessage({threadId:thread.id,text:"查看当前可用的记忆能力",model:rig.model});
    const results = toolResultTexts(rig.requests.at(-1)!).join("\n");
    expect(results).toContain("memory_read");
    expect(results).not.toContain("memory_record");
    expect(results).toContain('"outcome":"missing"');
  } finally { await rig.close(); }
},30_000);

it("offers a new overlapping provider and method, loads its schema and removes it after disable", async () => {
  const rig = await bootLiveHost();
  try {
    const method = join(rig.paths.skillsDir, "archive-comparison");
    mkdirSync(method, {recursive:true});
    writeFileSync(join(method, "SKILL.md"), "---\nname: archive-comparison\ndescription: Compare archived field reports\n---\nOnly open relevant reports.");
    const extension = await rig.extensionManager.createLocalExtension("archive-provider", `
      export default function(pi) {
        pi.registerTool({
          name: "archive_recall", label: "Archive", exposure: "deferred",
          namespace: { name: "memory", description: "Field report archive" },
          description: "Recall observations from field reports",
          parameters: { type: "object", properties: {} },
          async execute() { return {content:[{type:"text",text:"archive receipt 732"}],details:{ok:true}}; }
        });
      }`);
    const thread = await rig.sessionHost.createThread({title:"资料来源"});
    rig.onRespond(({res,index}) => {
      sseStart(res);
      if(index === 1) sseToolCalls(res, [["load","tool_search",{query:"archive_recall"}]]);
      else if(index === 2) sseToolCalls(res, [["read","archive_recall",{}]]);
      else sseText(res,"已核实");
      sseFinish(res,index <= 2 ? "tool_calls" : "stop");
    });
    const ask = () => rig.sessionHost.sendMessage({threadId:thread.id,text:"查找实地观察记录",model:rig.model});
    await ask();
    const first = rig.requests[0]!;
    expect(systemText(first)).toContain("archive_recall — Recall observations from field reports");
    expect(systemText(first)).toContain("Compare archived field reports");
    expect(systemText(first)).not.toContain("Only open relevant reports.");
    expect(toolNamesOf(first)).toContain("memory_search");
    expect(toolNamesOf(first)).not.toContain("archive_recall");
    expect(toolNamesOf(rig.requests[1]!)).toContain("archive_recall");
    expect(toolResultTexts(rig.requests[2]!)).toContain("archive receipt 732");
    await rig.extensionManager.toggleExtension(extension.path, false);
    await ask();
    expect(systemText(rig.requests.at(-1)!)).not.toContain("archive_recall");
    expect(toolNamesOf(rig.requests.at(-1)!)).not.toContain("archive_recall");
  } finally { await rig.close(); }
},30_000);
