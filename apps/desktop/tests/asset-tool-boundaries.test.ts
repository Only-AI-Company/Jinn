import { describe, expect, it } from "vitest";
import { assetDetailText, assetOverviewText, assetSearchPage } from "../../../packages/pi-ext-assets/src/index";
import { type AssetRecord, type AssetDiscovery, type AssetSchema } from "../../../packages/host-sdk/src/assetContract";
import { overTextBudget } from "../../../packages/host-sdk/src/toolResultBudget";

function record(id:string):AssetRecord {
  const now="2026-12-18T00:00:00.000Z";
  return {
    id,ref:`asset:${id}`,type:"repository",revision:"r1",key:"repo-"+id,name:"引号\"".repeat(100),
    locator:"/tmp/"+"a".repeat(3000),content:"详细资料😀\n".repeat(2000),
    source:"source",observedAt:now,updatedAt:now,updatedBy:"agent",projectName:"项目".repeat(100),
    tags:["标签"],attributes:{note:"复杂\"\n😀".repeat(300)},
  };
}
const discovery=(records:AssetRecord[]):AssetDiscovery=>({revision:"r1",counts:{repository:records.length},typeDefinitions:[],totalRecords:records.length,matched:records.length,complete:true,nextOffset:null,records});
const decode=(text:string)=>JSON.parse(text.split("\n").slice(1,-1).join("\n"));

describe("Asset tool result boundaries",()=>{
  it("returns exact dynamically shortened pages with no skipped IDs",()=>{
    const records=Array.from({length:30},(_,i)=>record(String(i)));
    const found:string[]=[];
    let offset=0;
    do {
      const result=assetSearchPage({...discovery(records),records:records.slice(offset)},offset);
      expect(overTextBudget(result.text)).toBe(false);
      found.push(...result.page.records.map(r=>r.id));
      if(result.page.nextOffset===null)break;
      expect(result.page.nextOffset).toBe(offset+result.page.records.length);
      offset=result.page.nextOffset;
    }while(offset<records.length);
    expect(found).toEqual(records.map(r=>r.id));
  });
  it("says what an empty result means: nothing registered, not nothing on the machine",()=>{
    const empty=decode(assetSearchPage({...discovery([]),totalRecords:0},0).text);
    expect(empty.matched).toBe(0);
    expect(empty.note).toContain("不代表本机没有");
    expect(decode(assetSearchPage(discovery([record("a")]),0).text).note).toBeUndefined();
  });

  it("never silently truncates fields and rejects stale or unfenced paging",()=>{
    const item=record("one");
    const meta=decode(assetDetailText(item));
    expect(meta.complete).toBe(false);
    expect(meta.revision).toBe(item.revision);
    for(const field of ["locator","content","attributes"] as const){
      let offset=0, joined="";
      for(let loops=0;loops<100;loops++){
        const text=assetDetailText(item,{field,offset,expectedRevision:item.revision});
        expect(overTextBudget(text)).toBe(false);
        const page=decode(text);
        joined+=page.chunk;
        if(page.nextOffset===null)break;
        expect(page.nextOffset).toBeGreaterThan(offset);
        offset=page.nextOffset;
      }
      const value=item[field];
      expect(joined).toBe(typeof value==="string"?value:JSON.stringify(value));
    }
    expect(()=>assetDetailText(item,{field:"content",offset:1})).toThrow("expectedRevision");
    expect(()=>assetDetailText(item,{field:"content",offset:1,expectedRevision:"stale"})).toThrow("版本已变化");
  });
  it("pages the schema independently of record samples",()=>{
    const result=discovery(Array.from({length:5},(_,i)=>record(String(i))));
    const schema:AssetSchema={type:"repository",revision:"s1",fields:Array.from({length:91},(_,i)=>({key:"field_"+i+"a".repeat(35),kind:"text"}))};
    let offset=0;const collected:string[]=[];
    for(let loops=0;loops<4;loops++){
      const text=assetOverviewText(result,schema,offset,offset>0?schema.revision:undefined);
      expect(overTextBudget(text)).toBe(false);
      const page=decode(text);
      collected.push(...page.schema.fields.map((f:{key:string})=>f.key));
      if(page.schema.nextOffset===null)break;
      offset=page.schema.nextOffset;
    }
    expect(collected).toEqual(schema.fields.map(f=>f.key));
    expect(()=>assetOverviewText(result,schema,40,"old")).toThrow("版本已变化");
  });
});