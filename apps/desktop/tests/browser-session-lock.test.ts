import { describe, expect, test } from "vitest";
import { BrowserControlGate } from "../src/main/browser/browserControlGate";
import { AbortableSerialLock, BrowserExecutionLocks, PersonFirstSerialRunner } from "../src/main/browser/browserSessionLock";

const nextTurn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

describe("browser control transition while a tool is queued", () => {
  test("hand back can acquire the lock before the queued tool resumes", async () => {
    const gate = new BrowserControlGate();
    const lock = new AbortableSerialLock();
    const runner = new PersonFirstSerialRunner(gate, lock);
    const controller = new AbortController();
    const releaseFirst = await lock.acquire();
    let executed = false;
    const queued = runner.run(controller.signal, async () => {
      executed = true;
    });
    const settled = queued.catch(() => undefined);
    try {
      await nextTurn(); // the tool has passed the initial gate and queued on the lock
      gate.takeOver("tab-1");
      releaseFirst();
      await nextTurn();
      expect(executed).toBe(false);
      expect(lock.isBusy()).toBe(false);
      const releaseTransition = await lock.acquire();
      gate.handBack();
      releaseTransition();
      await queued;
      expect(executed).toBe(true);
    } finally {
      controller.abort();
      releaseFirst();
      gate.handBack();
      await settled;
    }
  });
});


describe("profile execution locks", () => {
  test("same identity stays serial, cancelled waiters do not block other identities", async () => {
    const locks = new BrowserExecutionLocks();
    const releaseA = await locks.acquireProfile("A");
    const abort = new AbortController();
    let nextA = false;
    const queued = locks.acquireProfile("A", abort.signal);
    const cancelled = expect(queued).rejects.toThrow();
    const third = locks.acquireProfile("A").then((release) => { nextA = true; release(); });
    const releaseB = await locks.acquireProfile("B");
    try {
      abort.abort();
      await cancelled;
      await nextTurn();
      expect(nextA).toBe(false);
    } finally {
      releaseB();
      releaseA();
      await third;
    }
    expect(nextA).toBe(true);
    expect(locks.isBusy()).toBe(false);
  });
});

describe("low-priority preview admission", () => {
  test("skips busy and queued identities, and skips every identity during pending lifecycle changes", async () => {
    const locks = new BrowserExecutionLocks();
    const held = await locks.acquireProfile("A");
    const pending = locks.acquireProfile("A");
    expect(await locks.tryAcquireProfile("A")).toBeNull();
    const previewB = await locks.tryAcquireProfile("B");
    expect(previewB).not.toBeNull();
    previewB?.();
    const exclusive = locks.exclusive(async () => "closed");
    expect(await locks.tryAcquireProfile("B")).toBeNull();
    held();
    expect(await exclusive).toBe("closed");
    const queuedA = await pending;
    expect(await locks.tryAcquireProfile("A")).toBeNull();
    queuedA();
    const nextPreview = await locks.tryAcquireProfile("A");
    expect(nextPreview).not.toBeNull();
    nextPreview?.();
    expect(locks.isBusy()).toBe(false);
  });
});
