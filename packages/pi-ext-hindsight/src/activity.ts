import type { JinnHostBridge } from "../../host-sdk/src/index";
import { EXTENSION_ID } from "./config";
import { recordWrite, type LastWrite, type WriteOutcome } from "./serviceState";

const CURSOR = "retain:activity";
const LIMIT = 50;
const LOCK = Symbol.for("jinn.pi-ext-hindsight.activityLock");
const outcomes = new Set<WriteOutcome>(["queued","submitted","completed","unknown","skipped","failed"]);
type Activity = Pick<LastWrite,"at"|"outcome">;
type Bridge = Pick<JinnHostBridge,"cursors">;

export async function readWriteActivity(bridge: Bridge): Promise<readonly Activity[]> {
  const record=await bridge.cursors.get(EXTENSION_ID,CURSOR);
  if(!record)return [];
  const data:unknown=JSON.parse(record.cursorValue);
  if(!Array.isArray(data))throw new Error("学习活动回执格式无效");
  return data.flatMap((x:unknown)=>{
    if(!x||typeof x!=="object")return [];
    const v=x as Record<string,unknown>;
    return typeof v.at==="number"&&Number.isFinite(v.at)&&outcomes.has(v.outcome as WriteOutcome)
      ? [{at:v.at,outcome:v.outcome as WriteOutcome}]:[];
  }).slice(-LIMIT);
}

/** Keep actual write state independent of the optional audit receipt. Never persist content or raw errors here. */
export async function recordPersistentWrite(bridge: Bridge, record: LastWrite): Promise<void> {
  recordWrite(record);
  const store=globalThis as unknown as Record<PropertyKey,{tail:Promise<unknown>}|undefined>;
  const holder=store[LOCK]??{tail:Promise.resolve()};store[LOCK]=holder;
  const run=holder.tail.then(async()=>{
    const history=await readWriteActivity(bridge);
    await bridge.cursors.set(EXTENSION_ID,CURSOR,JSON.stringify([...history,{at:record.at,outcome:record.outcome}].slice(-LIMIT)));
  });
  holder.tail=run.catch(()=>undefined);
  // The existing durable sync cursor still owns pending content and completed receipts.
  // A secondary activity-log failure must never cause an already submitted batch to be retried.
  await run.catch(()=>undefined);
}
