import { afterEach, describe, expect, it, vi } from "vitest";
import { JOB_PROGRESS_LIMITS, PartnerJobProgressBuffer } from "../src/main/partners/jobProgressBuffer";
import type { PartnerJobProgressSnapshot } from "../src/shared/partnerProgress";

afterEach(() => {
  vi.useRealTimers();
});

describe("PartnerJobProgressBuffer", () => {
  it("merges step updates in place, replaces plan entries, and ignores updates after finish", () => {
    let clock = Date.parse("2026-12-24T00:00:00.000Z");
    const emitted: PartnerJobProgressSnapshot[] = [];
    const buffer = new PartnerJobProgressBuffer({
      throttleMs: 0,
      now: () => clock,
    });
    buffer.subscribe((snap) => emitted.push(snap));

    const started = buffer.start("job-1", "claude-dev", "acp");
    expect(started.phase).toBe("starting");

    clock += 1_000;
    buffer.apply("job-1", {
      kind: "step",
      id: "call-1",
      title: "读取 runtimeRegistry.ts",
      toolKind: "read",
      status: "in_progress",
      detail: "/repo/runtimeRegistry.ts:10",
    });
    buffer.apply("job-1", {
      kind: "step",
      id: "call-1",
      status: "completed",
    });
    buffer.apply("job-1", {
      kind: "plan",
      entries: [
        { content: "核查协议类型", status: "completed", priority: "high" },
        { content: "接入实时缓冲", status: "in_progress", priority: "high" },
      ],
    });

    const running = buffer.get("job-1")!;
    expect(running.phase).toBe("running");
    expect(running.steps).toHaveLength(1);
    expect(running.steps[0]).toMatchObject({
      id: "call-1",
      title: "读取 runtimeRegistry.ts",
      kind: "read",
      status: "completed",
      detail: "/repo/runtimeRegistry.ts:10",
    });
    expect(running.plan).toHaveLength(2);
    expect(running.currentActivity).toBe("接入实时缓冲");

    const finished = buffer.finish("job-1", "completed", "执行已完成");
    expect(finished?.phase).toBe("completed");
    expect(finished?.finishedAt).not.toBeNull();

    buffer.apply("job-1", { kind: "output", text: "晚到的输出不应写入" });
    expect(buffer.get("job-1")?.outputTail).toBe("");
    expect(emitted.at(-1)?.phase).toBe("completed");
    buffer.dispose();
  });

  it("bounds steps/output, redacts secrets split across chunks, and evicts oldest finished snapshots", () => {
    const buffer = new PartnerJobProgressBuffer({
      throttleMs: 0,
      maxRetainedFinished: 2,
    });
    buffer.start("job-bound", "worker", "cli");
    for (let i = 0; i < JOB_PROGRESS_LIMITS.maxSteps + 10; i += 1) {
      buffer.apply("job-bound", { kind: "step", id: `s-${i}`, title: `step ${i}` });
    }
    const secretA = "sk-proj-1234567890";
    const secretB = "abcdefghij1234567890";
    buffer.apply("job-bound", { kind: "output", text: "x".repeat(JOB_PROGRESS_LIMITS.maxOutputChars - 10) });
    buffer.apply("job-bound", { kind: "output", text: ` key=${secretA}` });
    buffer.apply("job-bound", { kind: "output", text: `${secretB} done` });

    const snap = buffer.get("job-bound")!;
    expect(snap.steps).toHaveLength(JOB_PROGRESS_LIMITS.maxSteps);
    expect(snap.steps[0]?.id).toBe("s-10");
    expect(snap.outputTruncated).toBe(true);
    expect(snap.outputTail.length).toBeLessThanOrEqual(JOB_PROGRESS_LIMITS.maxOutputChars);
    expect(snap.outputTail).not.toContain(secretA + secretB);

    buffer.finish("job-bound", "completed");
    buffer.start("job-2", "worker", "acp");
    buffer.finish("job-2", "completed");
    buffer.start("job-3", "worker", "acp");
    buffer.finish("job-3", "completed");

    expect(buffer.get("job-bound")).toBeNull();
    expect(buffer.get("job-2")).not.toBeNull();
    expect(buffer.get("job-3")).not.toBeNull();
    buffer.dispose();
  });

  it("throttles rapid output bursts and flushes immediately on finish", () => {
    vi.useFakeTimers();
    let clock = 10_000;
    const emitted: PartnerJobProgressSnapshot[] = [];
    const buffer = new PartnerJobProgressBuffer({
      throttleMs: 250,
      now: () => clock,
    });
    buffer.subscribe((snap) => emitted.push(snap));

    buffer.start("job-t", "claude-dev", "acp");
    expect(emitted).toHaveLength(1);

    clock += 10;
    buffer.apply("job-t", { kind: "output", text: "a" });
    clock += 10;
    buffer.apply("job-t", { kind: "output", text: "b" });
    clock += 10;
    buffer.apply("job-t", { kind: "output", text: "c" });
    // First apply emits immediately because start emitted at lastEmittedAt=10000 and wait<250? No, 10010-10000<250 -> queued!
    expect(emitted).toHaveLength(1);

    clock += 250;
    vi.advanceTimersByTime(250);
    expect(emitted).toHaveLength(2);
    expect(emitted[1]?.outputTail).toBe("abc");

    clock += 10;
    buffer.apply("job-t", { kind: "output", text: "d" });
    expect(emitted).toHaveLength(2);
    buffer.finish("job-t", "completed", "完成");
    expect(emitted).toHaveLength(3);
    expect(emitted[2]?.outputTail).toBe("abcd");
    expect(emitted[2]?.phase).toBe("completed");
    buffer.dispose();
  });
});
