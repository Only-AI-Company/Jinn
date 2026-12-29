import { partnerFingerprint } from "../src/main/partners/partnerSubjects";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ResourceLeaseCoordinator } from "../src/main/domain/resourceLeaseCoordinator";
import { PartnerManager } from "../src/main/partners/partnerManager";
import { killProcessGroup } from "../src/main/partners/partnerCliRunner";
import type { PartnerRuntimeAdapter, PartnerRuntimeContext, PartnerRuntimeRunResult } from "../src/main/partners/runtimeRegistry";
import { openJinnDatabase, type JinnDatabase } from "../src/main/storage/database";
import { JinnRepositories } from "../src/main/storage/repositories";
import { TaskRepository } from "../src/main/storage/taskRepository";
import { ConfigStore, type PartnerUpsert } from "../src/main/storage/configStore";
import { resolveJinnPaths, type JinnPaths } from "../src/main/storage/paths";
import type { CollaborationSubject, PartnerJobRecord } from "../src/shared/domain";

/**
 * C03: the two-phase atomic collaboration dispatch, strict session isolation, and the J01
 * process-group kill and unknown-outcome events. The dispatch door shares the ordinary
 * delegation's serial chain, so directory locks cannot be raced through.
 */

const actor: CollaborationSubject = { kind: "agent", id: "main-agent", displayName: "主 Agent" };
const payload = { schemaVersion: 1 as const, fields: { stage: "execute" } };
const digest = (key: string): string => `digest:${key}`;

interface Harness {
  db: JinnDatabase;
  paths: JinnPaths;
  repos: JinnRepositories;
  tasks: TaskRepository;
  manager: PartnerManager;
  launched: string[];
  unblockRun: (jobId: string) => void;
  root: string;
}

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function harness(): Promise<Harness> {
  const root = mkdtempSync(join(tmpdir(), "jinn-c03-dispatch-"));
  dirs.push(root);
  const cwd = join(root, "workspace");
  mkdirSync(cwd, { recursive: true });
  const db = await openJinnDatabase(":memory:");
  const repos = new JinnRepositories(db.client);
  const tasks = new TaskRepository(db.client);
  const paths = resolveJinnPaths({ homeDir: root, userDataDir: join(root, "userData") });
  const configStore = new ConfigStore(paths);
  const upsert: PartnerUpsert = {
    id: "worker-a",
    name: "执行伙伴",
    role: "worker",
    enabled: true,
    runtime: "fake",
    description: "测试执行伙伴",
    capabilities: ["implement"],
  };
  configStore.upsertPartner(upsert);
  const launched: string[] = [];
  const gates = new Map<string, () => void>();
  const fakeAdapter: PartnerRuntimeAdapter = {
    id: "fake",
    name: "Fake runtime",
    description: "test-only",
    async probeGlobal() {
      return { available: true, detail: "ok" };
    },
    async checkPartnerHealth() {
      return { ok: true, detail: "ok" };
    },
    async run(job: PartnerJobRecord, _partner, _persona, _ctx, registerCancel): Promise<PartnerRuntimeRunResult> {
      launched.push(job.id);
      // A cancel request is recorded but NOT answered: the shutdown-timeout path (unknown outcome)
      // needs a run that ignores its stop request, exactly like a stuck external agent.
      registerCancel(() => undefined);
      await new Promise<void>((resolve) => {
        gates.set(job.id, resolve);
      });
      return { status: "cancelled", summary: "unblocked", externalSessionId: null };
    },
  };
  const manager = new PartnerManager(
    paths,
    configStore,
    repos,
    { sessionFactory: {} as never },
    undefined,
    "test",
    (text) => Promise.resolve(text),
    undefined,
    undefined,
    undefined,
    tasks,
  );
  // 目录互斥与真实装配同源：ResourceLeaseCoordinator 是唯一事实源（S0 收敛）。
  manager.setLeaseCoordinator(new ResourceLeaseCoordinator(db.client));
  manager.registerRuntime(fakeAdapter);
  return {
    db, paths, repos, tasks, manager, launched,
    unblockRun: (jobId) => gates.get(jobId)?.(),
    root,
  };
}

async function insertThread(db: JinnDatabase, id = "th-1"): Promise<void> {
  await db.client.execute({
    sql: "INSERT INTO threads (id, title, partner_id, pi_session_path, updated_at) VALUES (?, '主对话', 'boss', '/s.jsonl', 'now')",
    args: [id],
  });
}

async function waitForLaunched(h: Harness, jobId: string, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (h.launched.includes(jobId)) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`adapter never launched ${jobId}; launched=${JSON.stringify(h.launched)}`);
}

async function seededCard(repo: TaskRepository, taskId = "t-1", threadId = "th-1"): Promise<number> {
  await repo.upsert({ id: taskId, title: `任务 ${taskId}`, threadId });
  const created = await repo.createCollaboration({
    taskId,
    phase: "plan",
    actor,
    operationId: `arrange:${taskId}`,
    requestDigest: digest(`arrange:${taskId}`),
    roles: {
      schemaVersion: 1,
      proposer: null,
      registeredBy: actor,
      planner: null,
      executor: { kind: "partner", id: "worker-a", displayName: "执行伙伴",
        sourceFingerprint: partnerFingerprint({ id: "worker-a", name: "执行伙伴", enabled: true, runtime: "fake" }) },
      reviewer: { kind: "user", id: "owner", displayName: "Owner" },
    },
    criteria: { schemaVersion: 1, items: [{ id: "crit-1", text: "可复算" }] },
    payload: { schemaVersion: 1, fields: {} },
  });
  await repo.appendCollaborationEvent({
    taskId, expectedRevision: created.event.seq, kind: "start", actor,
    operationId: `start:${taskId}`, requestDigest: digest(`start:${taskId}`),
    payload: { schemaVersion: 1, fields: { reworkLimit: 3 } },
    snapshotPatch: { phase: "execute", startedEventId: "self" },
  });
  void threadId;
  return (await repo.getCollaboration(taskId))!.revision;
}

describe("C03 two-phase collaboration dispatch", () => {
  it("registers atomically, claims once, and starts the adapter exactly once with a fresh session", async () => {
    const h = await harness();
    try {
      const revision = await seededCard(h.tasks);
      await insertThread(h.db);
      const result = await h.manager.delegateCollaborationTask({
        taskId: "t-1", jobId: "job-c1", partnerId: "worker-a", parentThreadId: "th-1",
        prompt: "核对汇总", expectedRevision: revision, actor,
        operationId: "dispatch:t-1", requestDigest: digest("dispatch:t-1"), payload,
      });
      expect(result.started).toBe(true);
      await waitForLaunched(h, "job-c1");
      const job = await h.repos.getPartnerJob("job-c1");
      expect(job).toMatchObject({ status: "running", externalSessionId: null });
      const card = await h.tasks.getCollaboration("t-1");
      expect(card?.activeJobId).toBe("job-c1");
      expect((await h.tasks.get("t-1"))!.status).toBe("waiting");
      const events = await h.tasks.listCollaborationEventsAscending("t-1");
      expect(events.items.at(-1)?.kind).toBe("dispatch");
    } finally {
      h.unblockRun("job-c1");
      await h.manager.waitJob("job-c1").catch(() => undefined);
      h.db.close();
    }
  });

  it("replays the same job for the same key+digest and refuses a different digest", async () => {
    const h = await harness();
    try {
      const revision = await seededCard(h.tasks);
      await insertThread(h.db);
      const input = {
        taskId: "t-1", jobId: "job-r", partnerId: "worker-a", parentThreadId: "th-1",
        prompt: "核对汇总", expectedRevision: revision, actor,
        operationId: "dispatch:r", requestDigest: digest("dispatch:r"), payload,
      };
      const first = await h.manager.delegateCollaborationTask(input);
      await waitForLaunched(h, first.job.id);
      const second = await h.manager.delegateCollaborationTask(input);
      expect(second.job.id).toBe(first.job.id);
      expect(second.started).toBe(true);
      // The replay does not claim or launch again: the first run owns the slot.
      const job = await h.repos.getPartnerJob("job-r");
      expect(job?.status).toBe("running");
      await expect(h.manager.delegateCollaborationTask({ ...input, requestDigest: digest("other") })).rejects
        .toThrow("不同内容");
    } finally {
      h.unblockRun("job-r");
      await h.manager.waitJob("job-r").catch(() => undefined);
      h.db.close();
    }
  });

  it("rolls the whole registration back on failure and never calls the adapter", async () => {
    const h = await harness();
    try {
      const revision = await seededCard(h.tasks);
      await insertThread(h.db);
      // Injected fault: the pre-generated job id already exists.
      await h.repos.createPartnerJob({
        id: "job-x",
        parentThreadId: "th-1", partnerId: "worker-a", runtime: "fake",
        prompt: "已占用编号", cwd: h.root, expectedOutput: null,
        contextRefs: [], dispatchManifestJson: null, externalSessionId: null,
      });
      await expect(h.manager.delegateCollaborationTask({
        taskId: "t-1", jobId: "job-x", partnerId: "worker-a", parentThreadId: "th-1",
        prompt: "核对汇总", expectedRevision: revision, actor,
        operationId: "dispatch:x", requestDigest: digest("dispatch:x"), payload,
      })).rejects.toThrow("已存在");
      // Nothing landed: no event, no occupancy, task still pending.
      expect(await h.tasks.getCollaboration("t-1")).toMatchObject({ activeJobId: null });
      expect((await h.tasks.get("t-1"))!.status).toBe("pending");
      expect((await h.tasks.listCollaborationEventsAscending("t-1")).items.filter((e) => e.kind === "dispatch")).toHaveLength(0);
      expect(h.launched).toEqual([]);
    } finally {
      h.db.close();
    }
  });

  it("lets a concurrent claim win: a pre-claimed job is never started a second time", async () => {
    const h = await harness();
    try {
      const revision = await seededCard(h.tasks);
      await insertThread(h.db);
      await h.manager.delegateCollaborationTask({
        taskId: "t-1", jobId: "job-p", partnerId: "worker-a", parentThreadId: "th-1",
        prompt: "核对汇总", expectedRevision: revision, actor,
        operationId: "dispatch:p", requestDigest: digest("dispatch:p"), payload,
      });
      await waitForLaunched(h, "job-p");
      // A second collaboration delegation for the same card refuses on occupancy (one in flight).
      await expect(h.manager.delegateCollaborationTask({
        taskId: "t-1", jobId: "job-q", partnerId: "worker-a", parentThreadId: "th-1",
        prompt: "另一轮", expectedRevision: (await h.tasks.getCollaboration("t-1"))!.revision, actor,
        operationId: "dispatch:q", requestDigest: digest("dispatch:q"), payload,
      })).rejects.toThrow("在途委派");
      await waitForLaunched(h, "job-p");
    } finally {
      h.unblockRun("job-p");
      await h.manager.waitJob("job-p").catch(() => undefined);
      h.db.close();
    }
  });

  it("keeps collaboration rounds isolated: a second card in the same directory starts a fresh session", async () => {
    const h = await harness();
    try {
      await insertThread(h.db);
      await seededCard(h.tasks, "t-1");
      await seededCard(h.tasks, "t-2");
      const r1 = await h.manager.delegateCollaborationTask({
        taskId: "t-1", jobId: "job-1", partnerId: "worker-a", parentThreadId: "th-1",
        prompt: "第一轮", expectedRevision: (await h.tasks.getCollaboration("t-1"))!.revision, actor,
        operationId: "dispatch:1", requestDigest: digest("dispatch:1"), payload,
      });
      await waitForLaunched(h, r1.job.id);
      h.unblockRun(r1.job.id);
      await h.manager.waitJob(r1.job.id);
      await h.tasks.recordCollaborationReceipt({
        taskId: "t-1", jobId: r1.job.id, expectedRevision: (await h.tasks.getCollaboration("t-1"))!.revision,
        relatedEventId: (await h.tasks.findDispatchEventByJob(r1.job.id))!.id,
        actor: { kind: "user", id: "owner", displayName: "Owner" },
        operationId: `receipt:${r1.job.id}`, requestDigest: digest(`receipt:${r1.job.id}`), payload,
      });
      const r2 = await h.manager.delegateCollaborationTask({
        taskId: "t-2", jobId: "job-2", partnerId: "worker-a", parentThreadId: "th-1",
        prompt: "另一卡同目录", expectedRevision: (await h.tasks.getCollaboration("t-2"))!.revision, actor,
        operationId: "dispatch:2", requestDigest: digest("dispatch:2"), payload,
      });
      expect(r2.started).toBe(true);
      await waitForLaunched(h, r2.job.id);
      const job1 = await h.repos.getPartnerJob(r1.job.id);
      const job2 = await h.repos.getPartnerJob(r2.job.id);
      expect(job1?.externalSessionId).toBeNull();
      expect(job2?.externalSessionId).toBeNull();
    } finally {
      h.unblockRun("job-2");
      await h.manager.waitJob("job-2").catch(() => undefined);
      h.db.close();
    }
  });

  it("refuses dispatch before the card has started", async () => {
    const h = await harness();
    try {
      await insertThread(h.db);
      await h.tasks.upsert({ id: "t-1", title: "未开始" });
      const created = await h.tasks.createCollaboration({
        taskId: "t-1", phase: "plan", actor, operationId: "arrange", requestDigest: digest("arrange"),
        roles: {
          schemaVersion: 1, proposer: null, registeredBy: actor, planner: null,
          executor: { kind: "partner", id: "worker-a", displayName: "执行伙伴" },
          reviewer: { kind: "user", id: "owner", displayName: "Owner" },
        },
        criteria: { schemaVersion: 1, items: [{ id: "c", text: "标准" }] },
        payload: { schemaVersion: 1, fields: {} },
      });
      await expect(h.manager.delegateCollaborationTask({
        taskId: "t-1", jobId: "job-s", partnerId: "worker-a", parentThreadId: "th-1",
        prompt: "x", expectedRevision: created.event.seq, actor,
        operationId: "dispatch:s", requestDigest: digest("dispatch:s"), payload,
      })).rejects.toThrow("尚未开始");
    } finally {
      h.db.close();
    }
  });

  it("serializes collaboration dispatch: two cards racing one writable directory yield one win, one conflict", async () => {
    const h = await harness();
    try {
      await insertThread(h.db);
      await seededCard(h.tasks, "t-1");
      await seededCard(h.tasks, "t-2");
      // Both cards are started and point at the same thread, hence the same execution directory.
      const race = await Promise.allSettled([
        h.manager.delegateCollaborationTask({
          taskId: "t-1", jobId: "job-race-1", partnerId: "worker-a", parentThreadId: "th-1",
          prompt: "第一卡", expectedRevision: (await h.tasks.getCollaboration("t-1"))!.revision, actor,
          operationId: "dispatch:race-1", requestDigest: digest("dispatch:race-1"), payload,
        }),
        h.manager.delegateCollaborationTask({
          taskId: "t-2", jobId: "job-race-2", partnerId: "worker-a", parentThreadId: "th-1",
          prompt: "第二卡", expectedRevision: (await h.tasks.getCollaboration("t-2"))!.revision, actor,
          operationId: "dispatch:race-2", requestDigest: digest("dispatch:race-2"), payload,
        }),
      ]);
      const fulfilled = race.filter((entry) => entry.status === "fulfilled" && (entry.value as { started: boolean }).started);
      const rejected = race.filter((entry) => entry.status === "rejected");
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      const reason = rejected[0]!.status === "rejected" ? String((rejected[0] as PromiseRejectedResult).reason) : "";
      // S0 后冲突理由来自租约协调器（结构化 PartnerDispatchBusyError，code=LEASE_BUSY）。
      expect(reason).toContain("与现有租约");
      // Exactly one job went live; the loser left nothing behind.
      const live = await h.repos.listActivePartnerJobs();
      expect(live.filter((job) => job.id.startsWith("job-race"))).toHaveLength(1);
    } finally {
      await waitForLaunched(h, "job-race-1");
      h.unblockRun("job-race-1");
      await h.manager.waitJob("job-race-1").catch(() => undefined);
      h.db.close();
    }
  });
});

describe("C03 / J01 process groups and unknown outcomes", () => {
  it("kills the whole detached process group, grandchildren included", async () => {
    const child = spawn("sh", ["-c", "sleep 30 & wait"], { detached: true, stdio: "ignore" }) as ChildProcessWithoutNullStreams;
    await new Promise((resolve) => setTimeout(resolve, 300));
    const pid = child.pid!;
    const groupAlive = (): boolean => {
      try {
        process.kill(-pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    expect(groupAlive()).toBe(true);
    killProcessGroup(child, "SIGTERM");
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(groupAlive()).toBe(false);
    killProcessGroup(child, "SIGKILL");
  }, 15_000);

  it("persists reconciliation_required for a shutdown-timeout job with an external session", async () => {
    const h = await harness();
    try {
      await insertThread(h.db);
      await seededCard(h.tasks);
      const result = await h.manager.delegateCollaborationTask({
        taskId: "t-1", jobId: "job-hang", partnerId: "worker-a", parentThreadId: "th-1",
        prompt: "会挂起的运行", expectedRevision: (await h.tasks.getCollaboration("t-1"))!.revision, actor,
        operationId: "dispatch:hang", requestDigest: digest("dispatch:hang"), payload,
      });
      expect(result.started).toBe(true);
      // The run must be INSIDE the adapter (its gate held open, its cancel unanswered) before the
      // shutdown: a cancel that lands before the run started is a clean cancel, not an unknown.
      await waitForLaunched(h, "job-hang");
      await h.repos.setPartnerJobExternalSession("job-hang", "ext-123");
      await h.manager.shutdownGracefully(120);
      let events: Awaited<ReturnType<typeof h.repos.listPartnerJobEvents>> = [];
      for (let waited = 0; waited < 2000; waited += 50) {
        events = await h.repos.listPartnerJobEvents("job-hang");
        if (events.some((event) => event.eventType === "reconciliation_required")) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(events.some((event) => event.eventType === "reconciliation_required")).toBe(true);
      const job = await h.repos.getPartnerJob("job-hang");
      expect(job?.status).toBe("cancelled");
    } finally {
      h.unblockRun("job-hang");
      await h.manager.waitJob("job-hang").catch(() => undefined);
      h.db.close();
    }
  });

  it("persists reconciliation_required for a null-session collaboration job at shutdown timeout", async () => {
    const h = await harness();
    try {
      await insertThread(h.db);
      await seededCard(h.tasks);
      const result = await h.manager.delegateCollaborationTask({
        taskId: "t-1", jobId: "job-null", partnerId: "worker-a", parentThreadId: "th-1",
        prompt: "全新会话作业", expectedRevision: (await h.tasks.getCollaboration("t-1"))!.revision, actor,
        operationId: "dispatch:null", requestDigest: digest("dispatch:null"), payload,
      });
      expect(result.started).toBe(true);
      await waitForLaunched(h, "job-null");
      // No external session id at all — the fresh-session collaboration shape.
      expect((await h.repos.getPartnerJob("job-null"))?.externalSessionId).toBeNull();
      await h.manager.shutdownGracefully(120);
      let event: { metadataJson?: string | null } | null = null;
      for (let waited = 0; waited < 2000; waited += 50) {
        const events = await h.repos.listPartnerJobEvents("job-null");
        event = (events.find((entry) => entry.eventType === "reconciliation_required") as { metadataJson?: string | null } | undefined) ?? null;
        if (event) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(event).not.toBeNull();
      // The metadata is stored as JSON and read back verbatim.
      const metadata = JSON.parse(event?.metadataJson ?? "{}") as Record<string, unknown>;
      expect(metadata.reason).toBe("shutdown_timeout");
      expect(metadata.externalSessionId).toBeNull();
      expect(metadata.cwd).not.toBeNull();
      expect(metadata.partnerId).toBe("worker-a");
    } finally {
      h.unblockRun("job-null");
      await h.manager.waitJob("job-null").catch(() => undefined);
      h.db.close();
    }
  });

  it("persists reconciliation_required when cancelling a handle-less external job", async () => {
    const h = await harness();
    try {
      await insertThread(h.db);
      await h.repos.createPartnerJob({
        id: "job-external",
        parentThreadId: "th-1", partnerId: "worker-a", runtime: "fake",
        prompt: "外部已派发但无句柄", cwd: h.root, expectedOutput: null,
        contextRefs: [], dispatchManifestJson: null, externalSessionId: "ext-9",
      });
      expect(await h.manager.cancelJob("job-external")).toBe(true);
      const events = await h.repos.listPartnerJobEvents("job-external");
      expect(events.some((event) => event.eventType === "reconciliation_required")).toBe(true);
    } finally {
      h.db.close();
    }
  });

  it("blocks dispatch into a directory whose card is held for reconciliation", async () => {
    const h = await harness();
    try {
      await insertThread(h.db);
      await seededCard(h.tasks);
      const revision = (await h.tasks.getCollaboration("t-1"))!.revision;
      await h.manager.delegateCollaborationTask({
        taskId: "t-1", jobId: "job-lock", partnerId: "worker-a", parentThreadId: "th-1",
        prompt: "占用", expectedRevision: revision, actor,
        operationId: "dispatch:lock", requestDigest: digest("dispatch:lock"), payload,
      });
      // Card held for reconciliation while the occupancy stays with job-lock.
      await h.db.client.execute("UPDATE task_collaboration SET hold = 'reconcile' WHERE task_id = 't-1'");
      await h.tasks.upsert({ id: "t-other", title: "另一任务" });
      const created = await h.tasks.createCollaboration({
        taskId: "t-other", phase: "plan", actor, operationId: "arrange:other", requestDigest: digest("arrange:other"),
        roles: {
          schemaVersion: 1, proposer: null, registeredBy: actor, planner: null,
          executor: { kind: "partner", id: "worker-a", displayName: "执行伙伴" },
          reviewer: { kind: "user", id: "owner", displayName: "Owner" },
        },
        criteria: { schemaVersion: 1, items: [{ id: "c", text: "标准" }] },
        payload: { schemaVersion: 1, fields: {} },
      });
      await h.tasks.appendCollaborationEvent({
        taskId: "t-other", expectedRevision: created.event.seq, kind: "start", actor,
        operationId: "start:other", requestDigest: digest("start:other"),
        payload: { schemaVersion: 1, fields: {} },
        snapshotPatch: { phase: "execute", startedEventId: "self" },
      });
      await expect(h.manager.delegateCollaborationTask({
        taskId: "t-other", jobId: "job-other", partnerId: "worker-a", parentThreadId: "th-1",
        prompt: "同目录新派发", expectedRevision: (await h.tasks.getCollaboration("t-other"))!.revision, actor,
        operationId: "dispatch:other", requestDigest: digest("dispatch:other"), payload,
      })).rejects.toThrow("待核对");
    } finally {
      await waitForLaunched(h, "job-lock");
      h.unblockRun("job-lock");
      await h.manager.waitJob("job-lock").catch(() => undefined);
      h.db.close();
    }
  });

  it("checks the phase and role matrix inside the registration transaction", async () => {
    const h = await harness();
    try {
      await insertThread(h.db);
      await seededCard(h.tasks, "t-exec");
      const revisionOf = async (taskId: string): Promise<number> => (await h.tasks.getCollaboration(taskId))!.revision;
      const dispatch = (taskId: string, jobId: string, partnerId: string, revision: number, operationId: string) =>
        h.tasks.beginCollaborationDelegation({
          taskId, jobId, expectedRevision: revision, actor,
          operationId, requestDigest: digest(operationId), payload,
          job: {
            parentThreadId: "th-1", partnerId, runtime: "fake",
            prompt: "派发", cwd: h.root, expectedOutput: null,
            contextRefs: [], dispatchManifestJson: null,
          },
        });
      // execute phase demands the executor; a foreign partner is refused with zero writes.
      await expect(dispatch("t-exec", "job-x1", "worker-z", await revisionOf("t-exec"), "dispatch:x1")).rejects
        .toThrow("应派给");
      expect(await h.tasks.getCollaboration("t-exec")).toMatchObject({ activeJobId: null });
      expect((await h.tasks.get("t-exec"))!.status).toBe("pending");
      await expect(dispatch("t-exec", "job-x2", "worker-a", await revisionOf("t-exec"), "dispatch:x2")).resolves
        .toMatchObject({ outcome: "appended" });

      // A settling card dispatches nothing.
      await h.db.client.execute("UPDATE task_collaboration SET phase = 'settle' WHERE task_id = 't-exec'");
      await expect(dispatch("t-exec", "job-x3", "worker-a", await revisionOf("t-exec"), "dispatch:x3")).rejects
        .toThrow("结算阶段");

      // A review phase accepts only the reviewing partner (the user reviewer dispatches nobody).
      await seededCard(h.tasks, "t-rev");
      await h.db.client.execute("UPDATE task_collaboration SET phase = 'review' WHERE task_id = 't-rev'");
      await expect(dispatch("t-rev", "job-x4", "worker-a", await revisionOf("t-rev"), "dispatch:x4")).rejects
        .toThrow("没有可派发的伙伴角色");
      await h.db.client.execute({
        sql: "UPDATE task_collaboration SET roles_json = ? WHERE task_id = 't-rev'",
        args: [JSON.stringify({
          schemaVersion: 1, proposer: null, registeredBy: actor, planner: null,
          executor: { kind: "partner", id: "worker-a", displayName: "执行伙伴" },
          reviewer: { kind: "partner", id: "worker-b", displayName: "验收伙伴" },
        })],
      });
      await expect(dispatch("t-rev", "job-x5", "worker-a", await revisionOf("t-rev"), "dispatch:x5")).rejects
        .toThrow("应派给 worker-b");
      await expect(dispatch("t-rev", "job-x6", "worker-b", await revisionOf("t-rev"), "dispatch:x6")).resolves
        .toMatchObject({ outcome: "appended" });
    } finally {
      h.db.close();
    }
  });
});

// Keep the runtime-context type import honest even though the fake adapter never reads it.
export type __RuntimeContextProbe = PartnerRuntimeContext;
