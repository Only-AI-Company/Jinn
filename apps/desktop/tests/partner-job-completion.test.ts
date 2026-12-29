import { describe, expect, it, vi } from "vitest";
import type { PartnerJobRecord } from "@shared/domain";
import type { IncidentCaptureInput } from "../src/main/lifecycle/incidentBundle";
import {
  createPartnerJobFinishedHandler,
  subscribeAndRecoverPartnerJobs,
  handlePartnerJobFinished,
  type PartnerJobCompletionDeps,
} from "../src/main/partners/partnerJobCompletion";
import { resetNotifiedJobReceiptsForTests, wakeBossForFinishedJob, type JobReceiptHost } from "../src/main/partners/jobReceipt";

function makeJob(overrides: Partial<PartnerJobRecord> = {}): PartnerJobRecord {
  return {
    id: "job-test-1",
    parentThreadId: "thr-parent-1",
    partnerId: "claude-dev",
    runtime: "acp",
    prompt: "implement fix",
    cwd: "/tmp/repo",
    externalSessionId: "ext-sess-1",
    status: "completed",
    resultSummary: "done",
    artifacts: [],
    tokenUsageJson: null,
    createdAt: "2026-12-24T00:00:00.000Z",
    finishedAt: "2026-12-24T00:05:00.000Z",
    ...overrides,
  };
}

function makeDeps(overrides: Partial<PartnerJobCompletionDeps> = {}): {
  readonly deps: PartnerJobCompletionDeps;
  readonly emitted: PartnerJobRecord[];
  readonly woken: PartnerJobRecord[];
  readonly incidents: IncidentCaptureInput[];
  readonly warnings: string[];
  readonly goalsNotified: number[];
} {
  const emitted: PartnerJobRecord[] = [];
  const woken: PartnerJobRecord[] = [];
  const incidents: IncidentCaptureInput[] = [];
  const warnings: string[] = [];
  const goalsNotified: number[] = [];

  const deps: PartnerJobCompletionDeps = {
    sessionHost: {
      sendMessage: vi.fn(async () => undefined),
      reconcileThreadState: vi.fn(async () => undefined),
    },
    emitJobFinishedEvent: (job) => emitted.push(job),
    reconcileCollaborationJobFinished: vi.fn(async () => null),
    reconcileWorkflow: vi.fn(async () => undefined),
    reconcilePartnerJobFinished: vi.fn(async () => []),
    getThread: vi.fn(async () => ({ goalId: "goal-1" })),
    findTasksByPartnerJobId: vi.fn(async () => [{ id: "tsk-1" }]),
    recordPartnerDeliverables: vi.fn(async () => [{ id: "art-1" }]),
    notifyGoalsChanged: () => goalsNotified.push(1),
    incidentSink: (input) => {
      incidents.push(input);
    },
    wakeBoss: (_host, job) => woken.push(job),
    warn: (message) => warnings.push(message),
    ...overrides,
  };

  return { deps, emitted, woken, incidents, warnings, goalsNotified };
}

describe("partnerJobCompletion", () => {
  it("fails closed and captures an incident when collaboration reconciliation throws", async () => {
    const { deps, emitted, woken, incidents, warnings } = makeDeps({
      reconcileCollaborationJobFinished: vi.fn(async () => {
        throw new Error("sqlite busy");
      }),
    });

    const job = makeJob({ id: "job-collab-err" });
    await handlePartnerJobFinished(job, deps);

    expect(emitted).toEqual([job]);
    expect(deps.reconcilePartnerJobFinished).not.toHaveBeenCalled();
    expect(deps.recordPartnerDeliverables).not.toHaveBeenCalled();
    expect(woken).toEqual([]);
    expect(incidents).toHaveLength(1);
    expect(incidents[0]?.kind).toBe("state_anomaly");
    expect(incidents[0]?.dedupeKey).toBe("collab_reconcile_fail:job-collab-err");
    expect(warnings.some((w) => w.includes("job-collab-err"))).toBe(true);
  });

  it("wakes boss only when collaboration reconciliation requests it and skips ordinary reconciler", async () => {
    const job = makeJob({ id: "job-collab-ok", artifacts: ["a.ts"] });

    const quiet = makeDeps({
      reconcileCollaborationJobFinished: vi.fn(async () => ({ taskId: "t" })),
    });
    await handlePartnerJobFinished(job, quiet.deps);
    expect(quiet.woken).toEqual([]);
    expect(quiet.deps.reconcilePartnerJobFinished).not.toHaveBeenCalled();

    const loud = makeDeps({
      reconcileCollaborationJobFinished: vi.fn(async () => ({ taskId: "t" })),
    });
    await handlePartnerJobFinished(job, loud.deps);
    expect(loud.woken).toEqual([]);
    expect(loud.deps.reconcileWorkflow).toHaveBeenCalledWith({ taskId: "t" });
    expect(loud.deps.reconcilePartnerJobFinished).not.toHaveBeenCalled();
  });

  it("reconciles ordinary cancelled jobs without recording deliverables or waking boss", async () => {
    const { deps, emitted, woken, goalsNotified } = makeDeps();
    const job = makeJob({ id: "job-cancelled", status: "cancelled", artifacts: ["dirty.ts"] });

    await handlePartnerJobFinished(job, deps);

    expect(emitted).toEqual([job]);
    expect(deps.reconcilePartnerJobFinished).toHaveBeenCalledWith(job);
    expect(deps.recordPartnerDeliverables).not.toHaveBeenCalled();
    expect(goalsNotified).toHaveLength(0);
    expect(woken).toEqual([]);
  });

  it("records deliverables, notifies goals, and wakes boss for ordinary completed jobs", async () => {
    const { deps, emitted, woken, goalsNotified } = makeDeps();
    const job = makeJob({ id: "job-done", artifacts: ["src/a.ts"] });

    await handlePartnerJobFinished(job, deps);

    expect(emitted).toEqual([job]);
    expect(deps.recordPartnerDeliverables).toHaveBeenCalledWith(job, "goal-1", "tsk-1");
    expect(goalsNotified).toHaveLength(1);
    expect(woken).toEqual([job]);
  });

  it("logs warnings instead of silently swallowing non-fatal errors and still wakes boss", async () => {
    const { deps, woken, warnings, goalsNotified } = makeDeps({
      sessionHost: {
        sendMessage: vi.fn(async () => undefined),
        reconcileThreadState: vi.fn(async () => {
          throw new Error("thread reconcile failed");
        }),
      },
      reconcilePartnerJobFinished: vi.fn(async () => {
        throw new Error("task sync failed");
      }),
      getThread: vi.fn(async () => {
        throw new Error("thread read failed");
      }),
      findTasksByPartnerJobId: vi.fn(async () => {
        throw new Error("task lookup failed");
      }),
      recordPartnerDeliverables: vi.fn(async () => {
        throw new Error("artifact write failed");
      }),
    });

    const job = makeJob({ id: "job-degraded", artifacts: ["src/b.ts"] });
    await handlePartnerJobFinished(job, deps);

    expect(woken).toEqual([job]);
    expect(goalsNotified).toHaveLength(0);
    expect(warnings.length).toBe(5);
    expect(warnings.some((w) => w.includes("reconcileThreadState"))).toBe(true);
    expect(warnings.some((w) => w.includes("reconcilePartnerJobFinished"))).toBe(true);
    expect(warnings.some((w) => w.includes("recordPartnerDeliverables"))).toBe(true);
  });

  it("captures unexpected top-level errors in the synchronous listener wrapper", async () => {
    const { deps, incidents, warnings } = makeDeps({
      emitJobFinishedEvent: () => {
        throw new Error("renderer channel closed");
      },
    });
    const handler = createPartnerJobFinishedHandler(deps);
    handler(makeJob({ id: "job-boom" }));

    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(incidents).toHaveLength(1);
    expect(incidents[0]?.kind).toBe("silent_or_uncaught_error");
    expect(incidents[0]?.dedupeKey).toBe("partner_job_finished_uncaught:job-boom");
    expect(warnings.some((w) => w.includes("job-boom"))).toBe(true);
  });
});

it("reconciles durable collaboration receipts without waking the visible boss", async () => {
  const reconcileWorkflow = vi.fn(async () => undefined);
  const h = makeDeps({
    reconcileCollaborationJobFinished: vi.fn(async () => ({ taskId: "task-1" })),
    reconcileWorkflow,
  });
  await handlePartnerJobFinished(makeJob(), h.deps);
  expect(reconcileWorkflow).toHaveBeenCalledWith({ taskId: "task-1" });
  expect(h.woken).toEqual([]);
});

it("observes completions during the startup receipt scan", async () => {
  const { deps } = makeDeps({ reconcileCollaborationJobFinished: async () => ({ taskId: "child" }) });
  let finish: ((job: PartnerJobRecord) => void) | undefined;
  await subscribeAndRecoverPartnerJobs(listener => { finish = listener; }, deps, async () => {
    finish?.(makeJob());
    return [];
  });
  await vi.waitFor(() => expect(deps.reconcileWorkflow).toHaveBeenCalledWith({ taskId: "child" }));
});

describe("partner job receipt identity", () => {
  it("uses the configured display name in the visible receipt while keeping the stable ID in its source ref", async () => {
    resetNotifiedJobReceiptsForTests();
    const sentMessages: Parameters<JobReceiptHost["sendMessage"]>[0][] = [];
    const sendMessage = vi.fn(async (message: Parameters<JobReceiptHost["sendMessage"]>[0]) => { sentMessages.push(message); });
    wakeBossForFinishedJob({ sendMessage }, makeJob({ id: "job-business", partnerId: "business" }), "Leo");
    await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledOnce());
    const message = sentMessages[0];
    expect(message?.untrustedBlocks?.[0]?.source).toBe("partner:business:job-business");
    expect(message?.untrustedBlocks?.[0]?.content).toContain("伙伴：Leo（acp）");
    expect(message?.untrustedBlocks?.[0]?.content).not.toContain("伙伴：business");
    expect(message?.text).toContain("伙伴 business 已结束任务");
  });
});