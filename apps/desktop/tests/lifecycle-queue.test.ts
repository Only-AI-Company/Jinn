import { describe, expect, it } from "vitest";
import { LifecycleQueue } from "../src/main/lifecycle/lifecycleQueue";
describe("shared lifecycle coordination",()=>{
  it("cancels both active and queued starts, while unrelated resources proceed",async()=>{
    const queue=new LifecycleQueue<string>();
    const events:string[]=[];
    let entered!:()=>void;
    const ready=new Promise<void>(r=>{entered=r;});
    const first=queue.run("a",async signal=>{
      entered();
      if(!signal.aborted)await new Promise<void>(r=>signal.addEventListener("abort",()=>r(),{once:true}));
      events.push("cancel active");return "cancelled";
    },true);
    await ready;
    const second=queue.run("a",async signal=>{expect(signal.aborted).toBe(true);events.push("cancel queued");return "cancelled";},true);
    expect(await queue.run("b",async()=> "running",true)).toBe("running");
    queue.cancel("a");
    const stop=queue.run("a",async()=>{events.push("stop");return "stopped";});
    await Promise.all([first,second,stop]);
    expect(events).toEqual(["cancel active","cancel queued","stop"]);
    queue.close();
    expect(await queue.run("a",async signal=>String(signal.aborted),true)).toBe("true");
  });
  it("a rejected operation does not poison the next operation",async()=>{
    const queue=new LifecycleQueue<number>();
    await expect(queue.run("a",async()=>{throw Error("failure")})).rejects.toThrow("failure");
    expect(await queue.run("a",async()=>42)).toBe(42);
  });
});
