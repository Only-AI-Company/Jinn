import {describe,expect,it} from "vitest";
import {bootLiveHost} from "./helpers/liveHost";
import {sseStart,sseToolCalls,sseFinish,sseText,toolResultTexts} from "./helpers/fakeModel";

describe("Inbox through actual Pi and SQLite",()=>{
  it("filters before paging, reads large snapshots in bounded chunks, and files without changing an existing association",async()=>{
    const rig=await bootLiveHost();
    try{
      const previous=await rig.sessionHost.createThread({title:"已有收件箱关联"});
      const thread=await rig.sessionHost.createThread({title:"处理收件箱"});
      const body="😀".repeat(3000)+"末尾真实证据";
      const first=(await rig.bridge.inbox.ingest({sourceExtensionId:"fixture-mail",externalId:"mail-1",title:"长邮件",parts:[{kind:"text",text:body}],snapshotText:body})).item;
      const linked=await rig.bridge.inbox.updateStatus(first.id,"unread",previous.id);
      await rig.bridge.inbox.ingest({sourceExtensionId:"fixture-mail",externalId:"mail-2",title:"另一封",parts:[{kind:"text",text:"一条内容"}]});
      await rig.bridge.inbox.ingest({sourceExtensionId:"other",externalId:"unrelated",title:"不能出现的邮件",parts:[]});
      rig.onRespond(({res,index})=>{
        sseStart(res);
        const calls:ReadonlyArray<readonly [string,string,Record<string,unknown>]> =
          index===1?[["page","inbox_list",{sourceExtensionId:"fixture-mail",limit:1}]]:
          index===2?[["first","inbox_read",{itemId:first.id,field:"snapshotText",offset:0}]]:
          index===3?[["middle","inbox_read",{itemId:first.id,field:"snapshotText",offset:1500,expectedUpdatedAt:linked.updatedAt}]]:
          index===4?[["last","inbox_read",{itemId:first.id,field:"snapshotText",offset:3000,expectedUpdatedAt:linked.updatedAt}]]:
          index===5?[["search","inbox_list",{search:"末尾真实证据",sourceExtensionId:"fixture-mail"}]]:
          index===6?[["mark","inbox_mark",{itemId:first.id,status:"processed"}]]:
          [];
        if(calls.length){sseToolCalls(res,calls);sseFinish(res,"tool_calls");}
        else{sseText(res,"已处理。");sseFinish(res,"stop");}
      });
      await rig.sessionHost.sendMessage({threadId:thread.id,text:"查看邮件全文并更新状态。",model:rig.model});
      const messages=toolResultTexts(rig.requests.at(-1)!);
      const results=messages.join("\n");
      const chunks=messages.filter(text=>text.includes('"field":"snapshotText"')).map(text=>JSON.parse(text.split("\n").find(line=>line.startsWith('{"id":'))!) as {chunk:string;nextOffset:number|null});
      expect(chunks.map(chunk=>chunk.nextOffset)).toEqual([1500,3000,null]);
      expect(chunks.map(chunk=>chunk.chunk).join("")).toBe(body);
      expect(results).toContain('"total":1');
      expect(results).toContain('"total":2');
      expect(results).toContain('"nextCursor"');
      expect(results).not.toContain("不能出现的邮件");
      expect(results).toContain('"nextOffset":1500');
      expect(results).toContain("末尾真实证据");
      expect(await rig.bridge.inbox.read(first.id)).toMatchObject({status:"processed",threadId:previous.id});
    }finally{await rig.close();}
  },30_000);
});
