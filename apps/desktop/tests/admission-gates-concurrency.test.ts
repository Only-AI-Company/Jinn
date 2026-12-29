import { describe, expect, it } from "vitest";
import { AcpStartGate, PoolAdmissionGate } from "../src/main/domain/admissionGates";

describe("PoolAdmissionGate & AcpStartGate (Batch 2 P0 admission control)", () => {
  it("enforces per-pool concurrency limits, isolates distinct pools, and prevents permit leaks on cancel", async () => {
    const gate = new PoolAdmissionGate(2);
    const p1 = await gate.acquire("pool-a");
    const p2 = await gate.acquire("pool-a");
    expect(gate.inflightCount("pool-a")).toBe(2);

    const pOther = await gate.acquire("pool-b");
    expect(gate.inflightCount("pool-b")).toBe(1);

    const ac = new AbortController();
    const waiterPromise = gate.acquire("pool-a", { signal: ac.signal });
    expect(gate.queuedCount("pool-a")).toBe(1);
    ac.abort();
    await expect(waiterPromise).rejects.toThrow(/已取消/);
    expect(gate.queuedCount("pool-a")).toBe(0);

    p1.release();
    p2.release();
    pOther.release();
    expect(gate.inflightCount("pool-a")).toBe(0);
    expect(gate.inflightCount("pool-b")).toBe(0);
  });

  it("bounds concurrent ACP starts and supports queued cancellation + timeout", async () => {
    const startGate = new AcpStartGate(2);
    let peakInflight = 0;
    let currentInflight = 0;
    let completed = 0;

    const tasks = Array.from({ length: 10 }, async () => {
      const permit = await startGate.acquire();
      currentInflight += 1;
      peakInflight = Math.max(peakInflight, currentInflight);
      await new Promise((r) => setTimeout(r, 15));
      currentInflight -= 1;
      completed += 1;
      permit.release();
    });

    await Promise.all(tasks);
    expect(completed).toBe(10);
    expect(peakInflight).toBeLessThanOrEqual(2);
    expect(startGate.inflightCount()).toBe(0);

    const hold1 = await startGate.acquire();
    const hold2 = await startGate.acquire();
    const ac = new AbortController();
    const queued = startGate.acquire({ signal: ac.signal });
    expect(startGate.queuedCount()).toBe(1);
    ac.abort();
    await expect(queued).rejects.toThrow(/已取消/);
    expect(startGate.queuedCount()).toBe(0);

    await expect(startGate.acquire({ timeoutMs: 20 })).rejects.toThrow(/超时/);

    hold1.release();
    hold2.release();
    expect(startGate.inflightCount()).toBe(0);
  });
});
