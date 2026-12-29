import { partnerFingerprint } from "../src/main/partners/partnerSubjects";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DomainChanges } from "../src/main/domain/domainChanges";
import { ArtifactService } from "../src/main/domain/artifactService";
import { TaskService } from "../src/main/domain/taskService";
import { PartnerManager } from "../src/main/partners/partnerManager";
import type { PartnerRuntimeAdapter, PartnerRuntimeRunResult } from "../src/main/partners/runtimeRegistry";
import { ArtifactRepository } from "../src/main/storage/artifactRepository";
import { openJinnDatabase, type JinnDatabase } from "../src/main/storage/database";
import { JinnRepositories } from "../src/main/storage/repositories";
import { TaskRepository } from "../src/main/storage/taskRepository";
import { ConfigStore, type PartnerUpsert } from "../src/main/storage/configStore";
import { resolveJinnPaths, type JinnPaths } from "../src/main/storage/paths";
import type { CollaborationSubject, PartnerJobRecord } from "../src/shared/domain";

/**
 * C04: the unified collaboration reconciler — idempotent receipts, artifacts-before-receipt,
 * branch semantics (unknown/failed/late/paused/completed), the startup recovery for all four
 * interruption points, full-history artifact dedupe, and zero pollution across four rounds.
 */

const actor: CollaborationSubject = { kind: "agent", id: "main-agent", displayName: "主 Agent" };
const systemActor: CollaborationSubject = { kind: "system", id: "jinn-host", displayName: "Jinn" };
const payload = { schemaVersion: 1 as const, fields: { stage: "execute" } };
const digest = (key: string): string => `digest:${key}`;

interface Harness {
  db: JinnDatabase;
  paths: JinnPaths;
  repos: JinnRepositories;
  tasks: TaskRepository;
  taskService: TaskService;
  artifacts: ArtifactService;
  manager: PartnerManager;
  launched: string[];
  unblockRun: (jobId: string) => void;
  root: string;
  cwd: string;
}

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function harness(options: { readonly unresponsiveCancel?: boolean } = {}): Promise<Harness> {
  const root = mkdtempSync(join(tmpdir(), "jinn-c04-recovery-"));
  dirs.push(root);
  const cwd = join(root, "workspace");
  mkdirSync(cwd, { recursive: true });
  const db = await openJinnDatabase(":memory:");
  const repos = new JinnRepositories(db.client);
  const tasks = new TaskRepository(db.client);
  const artifactRepo = new ArtifactRepository(db.client);
  const artifacts = new ArtifactService(artifactRepo);
  const taskService = new TaskService(tasks, new DomainChanges(), undefined, undefined, artifacts);
  const paths = resolveJinnPaths({ homeDir: root, userDataDir: join(root, "userData") });
  const configStore = new ConfigStore(paths);
  configStore.upsertPartner({
    id: "worker-a", name: "执行伙伴", role: "worker", enabled: true, runtime: "fake",
    description: "测试执行伙伴", capabilities: ["implement"],
  } satisfies PartnerUpsert);
  const launched: string[] = [];
  const gates = new Map<string, () => void>();
  const fakeAdapter: PartnerRuntimeAdapter = {
    id: "fake", name: "Fake runtime", description: "test-only",
    async probeGlobal() { return { available: true, detail: "ok" }; },
    async checkPartnerHealth() { return { ok: true, detail: "ok" }; },
    async run(job: PartnerJobRecord, _p, _pe, _ctx, registerCancel): Promise<PartnerRuntimeRunResult> {
      launched.push(job.id);
      // Default: the run ANSWERS a cancel request by returning (a well-behaved agent settles its
      // row as cancelled). `unresponsiveCancel` keeps it stuck on the gate — the shape the
      // shutdown-timeout path needs to prove the unknown-outcome branch.
      let answered = false;
      registerCancel(() => {
        if (!options.unresponsiveCancel) {
          answered = true;
          gates.get(job.id)?.();
        }
      });
      await new Promise<void>((resolve) => {
        gates.set(job.id, resolve);
        if (answered) resolve();
      });
      return { status: "cancelled", summary: "unblocked", externalSessionId: null };
    },
  };
  const manager = new PartnerManager(
    paths, configStore, repos, { sessionFactory: {} as never }, undefined, "test",
    (text) => Promise.resolve(text), undefined, undefined, undefined, tasks,
  );
  manager.registerRuntime(fakeAdapter);
  return { db, paths, repos, tasks, taskService, artifacts, manager, launched, unblockRun: (jobId) => gates.get(jobId)?.(), root, cwd };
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
  throw new Error(`adapter never launched ${jobId}`);
}

async function executionCwdOf(h: Harness, threadId: string): Promise<string> {
  const { resolveThreadExecution } = await import("../src/main/pi/threadPaths");
  const { effectivePermissionPolicy, permissionPolicyFilePath } = await import("../src/main/safety/permissionPolicy");
  const thread = await h.repos.getThread(threadId);
  const execution = await resolveThreadExecution(h.paths, h.repos, thread!, effectivePermissionPolicy(permissionPolicyFilePath(h.paths.homeDir), threadId));
  return execution.cwd;
}

async function seededCard(h: Harness, taskId = "t-1", threadId = "th-1"): Promise<number> {
  await h.tasks.upsert({ id: taskId, title: `任务 ${taskId}`, threadId });
  const created = await h.tasks.createCollaboration({
    taskId, phase: "plan", actor, operationId: `arrange:${taskId}`, requestDigest: digest(`arrange:${taskId}`),
    roles: {
      schemaVersion: 1, proposer: null, registeredBy: actor, planner: null,
      executor: { kind: "partner", id: "worker-a", displayName: "执行伙伴",
        sourceFingerprint: partnerFingerprint({ id: "worker-a", name: "执行伙伴", enabled: true, runtime: "fake" }) },
      reviewer: { kind: "user", id: "owner", displayName: "Owner" },
    },
    criteria: { schemaVersion: 1, items: [{ id: "crit-1", text: "可复算" }] },
    payload: { schemaVersion: 1, fields: {} },
  });
  await h.tasks.appendCollaborationEvent({
    taskId, expectedRevision: created.event.seq, kind: "start", actor,
    operationId: `start:${taskId}`, requestDigest: digest(`start:${taskId}`),
    payload: { schemaVersion: 1, fields: { reworkLimit: 3 } },
    snapshotPatch: { phase: "execute", startedEventId: "self" },
  });
  return (await h.tasks.getCollaboration(taskId))!.revision;
}

async function dispatched(h: Harness, taskId = "t-1", jobId = `job-${taskId}`, parentThreadId = "th-1"): Promise<PartnerJobRecord> {
  const result = await h.manager.delegateCollaborationTask({
    taskId, jobId, partnerId: "worker-a", parentThreadId,
    prompt: "核对汇总", expectedRevision: (await h.tasks.getCollaboration(taskId))!.revision, actor,
    operationId: `dispatch:${jobId}`, requestDigest: digest(`dispatch:${jobId}`), payload,
  });
  return result.job;
}

describe("C04 unified collaboration reconciliation", () => {
  it("reconciles a completed job: artifacts first, slot released, task pending, wake once", async () => {
    const h = await harness();
    try {
      await insertThread(h.db);
      await seededCard(h, "t-1");
      const job = await dispatched(h, "t-1", "job-ok");
      await waitForLaunched(h, job.id);
      // The runtime reports completion while the run is still held open: finish the row to
      // completed BEFORE executeJob settles it as cancelled on unblock.
      const finished = await h.repos.finishPartnerJob(job.id, "completed", "汇总 160，明细两条。", ["out/summary.md"], null);
      h.unblockRun(job.id);
      await h.manager.waitJob(job.id);
      const first = await h.taskService.reconcileCollaborationJobFinished(
        (await h.repos.getPartnerJob(job.id))!,
      );
      expect(first).toMatchObject({ taskId: "t-1", receiptOutcome: "appended", shouldWake: true });
      const card = await h.tasks.getCollaboration("t-1");
      expect(card?.activeJobId).toBeNull();
      expect((await h.tasks.get("t-1"))!).toMatchObject({ status: "pending" });
      const recorded = await h.db.client.execute("SELECT COUNT(*) AS n FROM artifacts WHERE partner_job_id = 'job-ok'");
      expect(Number(recorded.rows[0]?.n)).toBe(1);

      // Ten repeated notifications of the SAME terminal state: one receipt, no new artifacts.
      for (let round = 0; round < 10; round += 1) {
        await h.taskService.reconcileCollaborationJobFinished(finished);
      }
      const receipts = await h.db.client.execute(
        "SELECT COUNT(*) AS n FROM task_collaboration_events WHERE task_id = 't-1' AND kind = 'receipt'",
      );
      expect(Number(receipts.rows[0]?.n)).toBe(1);
      const artifacts = await h.db.client.execute("SELECT COUNT(*) AS n FROM artifacts WHERE partner_job_id = 'job-ok'");
      expect(Number(artifacts.rows[0]?.n)).toBe(1);
    } finally {
      await h.manager.shutdownGracefully(1_000);
      h.db.close();
    }
  });

  it("holds an unknown outcome for reconciliation: occupancy kept, task blocked, directory locked", async () => {
    const h = await harness();
    try {
      await insertThread(h.db);
      await seededCard(h, "t-1");
      const job = await dispatched(h, "t-1", "job-unknown");
      await waitForLaunched(h, job.id);
      await h.repos.appendPartnerJobEvent(job.id, "reconciliation_required", "退出超时未确认，需核对。", { reason: "shutdown_timeout" });
      const finished = await h.repos.finishPartnerJob(job.id, "cancelled", "应用关闭，已请求优雅中止（超时未确认远端退出，需核对）。", [], "ext-1");
      const result = await h.taskService.reconcileCollaborationJobFinished(finished);
      expect(result).toMatchObject({ taskId: "t-1", shouldWake: true });
      const card = await h.tasks.getCollaboration("t-1");
      expect(card).toMatchObject({ hold: "reconcile", activeJobId: job.id });
      expect((await h.tasks.get("t-1"))!.status).toBe("blocked");
      // The occupancy IS the directory lock: a fresh card in the same directory cannot dispatch.
      await h.tasks.upsert({ id: "t-2", title: "另一任务", threadId: "th-1" });
      const created = await h.tasks.createCollaboration({
        taskId: "t-2", phase: "plan", actor, operationId: "arrange:t-2", requestDigest: digest("arrange:t-2"),
        roles: {
          schemaVersion: 1, proposer: null, registeredBy: actor, planner: null,
          executor: { kind: "partner", id: "worker-a", displayName: "执行伙伴" },
          reviewer: { kind: "user", id: "owner", displayName: "Owner" },
        },
        criteria: { schemaVersion: 1, items: [{ id: "c", text: "标准" }] },
        payload: { schemaVersion: 1, fields: {} },
      });
      await h.tasks.appendCollaborationEvent({
        taskId: "t-2", expectedRevision: created.event.seq, kind: "start", actor,
        operationId: "start:t-2", requestDigest: digest("start:t-2"),
        payload: { schemaVersion: 1, fields: {} },
        snapshotPatch: { phase: "execute", startedEventId: "self" },
      });
      await expect(h.manager.delegateCollaborationTask({
        taskId: "t-2", jobId: "job-t2", partnerId: "worker-a", parentThreadId: "th-1",
        prompt: "同目录", expectedRevision: (await h.tasks.getCollaboration("t-2"))!.revision, actor,
        operationId: "dispatch:t2", requestDigest: digest("dispatch:t2"), payload,
      })).rejects.toThrow("待核对");
    } finally {
      await h.manager.shutdownGracefully(1_000);
      h.db.close();
    }
  });

  it("parks failures and hand-backs on input: slot released, hold=input, task blocked", async () => {
    const h = await harness();
    try {
      await insertThread(h.db);
      await seededCard(h, "t-1");
      const failedJob = await dispatched(h, "t-1", "job-fail");
      await waitForLaunched(h, failedJob.id);
      const failed = await h.repos.finishPartnerJob(failedJob.id, "failed", "模型服务调用失败", [], null);
      expect(await h.taskService.reconcileCollaborationJobFinished(failed)).toMatchObject({ shouldWake: true });
      expect(await h.tasks.getCollaboration("t-1")).toMatchObject({ hold: "input", activeJobId: null });
      expect((await h.tasks.get("t-1"))!.status).toBe("blocked");

      // The input hold releases for the next round once the person answers (resume clears it).
      await h.taskService.resumeCollaboration({
        taskId: "t-1", actor: systemActor, operationId: "resume:1", requestDigest: digest("resume:1"), payload,
      });
      expect(await h.tasks.getCollaboration("t-1")).toMatchObject({ hold: "none" });

      const revision = (await h.tasks.getCollaboration("t-1"))!.revision;
      const userJob = await dispatched(h, "t-1", "job-user");
      await waitForLaunched(h, userJob.id);
      void revision;
      const needsUser = await h.repos.finishPartnerJob(userJob.id, "needs_user", "需要用户确认授权。", [], null);
      expect(await h.taskService.reconcileCollaborationJobFinished(needsUser)).toMatchObject({ shouldWake: true });
      expect(await h.tasks.getCollaboration("t-1")).toMatchObject({ hold: "input" });
    } finally {
      h.unblockRun("job-fail");
      h.unblockRun("job-user");
      await h.manager.waitJob("job-fail").catch(() => undefined);
      await h.manager.waitJob("job-user").catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 300));
      h.db.close();
    }
  });

  it("archives late arrivals without touching the new pointer, and keeps a paused card paused", async () => {
    const h = await harness();
    try {
      await insertThread(h.db);
      await seededCard(h, "t-1");
      const lateJob = await dispatched(h, "t-1", "job-late");
      await waitForLaunched(h, lateJob.id);
      // The runtime reports completion; the row reaches its terminal state, and the FIRST
      // reconciliation (as the callback would) releases the slot with the processor's own key.
      const finishedLate = await h.repos.finishPartnerJob(lateJob.id, "completed", "迟到的完成", [], null);
      const first = await h.taskService.reconcileCollaborationJobFinished(finishedLate);
      expect(first).toMatchObject({ receiptOutcome: "appended", shouldWake: true });
      // A NEW round now occupies the card when the SAME completion is re-notified (a duplicate
      // callback or a startup replay): archive-replay of the job's own receipt, pointer untouched.
      const revision = (await h.tasks.getCollaboration("t-1"))!.revision;
      const newRound = await h.manager.delegateCollaborationTask({
        taskId: "t-1", jobId: "job-new", partnerId: "worker-a", parentThreadId: "th-1",
        prompt: "新一轮", expectedRevision: revision, actor,
        operationId: "dispatch:new", requestDigest: digest("dispatch:new"), payload,
      });
      const newJobId = newRound.job.id;
      const result = await h.taskService.reconcileCollaborationJobFinished(finishedLate);
      expect(result).toMatchObject({ receiptOutcome: "duplicate", shouldWake: false });
      expect(await h.tasks.getCollaboration("t-1")).toMatchObject({ activeJobId: newJobId });

      // A paused card whose job ends: slot released, hold stays, nothing advances, no wake.
      await h.taskService.pauseCollaboration({
        taskId: "t-1", actor: systemActor, operationId: "pause:1", requestDigest: digest("pause:1"), payload: { schemaVersion: 1, fields: {} }, reason: "等授权",
      });
      const newFinished = await h.repos.finishPartnerJob(newJobId, "completed", "暂停期间的完成", [], null);
      const pausedResult = await h.taskService.reconcileCollaborationJobFinished(newFinished);
      expect(pausedResult).toMatchObject({ receiptOutcome: "appended", shouldWake: false });
      expect(await h.tasks.getCollaboration("t-1")).toMatchObject({ hold: "paused", activeJobId: null });
      expect((await h.tasks.get("t-1"))!.status).toBe("waiting");
    } finally {
      h.unblockRun("job-new");
      await h.manager.shutdownGracefully(1_000);
      await new Promise((resolve) => setTimeout(resolve, 300));
      h.db.close();
    }
  });

  it("deduplicates a 201-file delivery across replays with zero new rows", async () => {
    const h = await harness();
    try {
      await insertThread(h.db);
      await seededCard(h, "t-1");
      const job = await dispatched(h, "t-1", "job-201");
      const many = Array.from({ length: 201 }, (_, index) => `out/file-${index + 1}.md`);
      const finished = await h.repos.finishPartnerJob(job.id, "completed", "批量交付", many, null);
      const first = await h.taskService.reconcileCollaborationJobFinished(finished);
      expect(first).toMatchObject({ receiptOutcome: "appended" });
      const count = async (): Promise<number> =>
        Number((await h.db.client.execute("SELECT COUNT(*) AS n FROM artifacts WHERE partner_job_id = 'job-201'")).rows[0]?.n);
      expect(await count()).toBe(201);
      for (let round = 0; round < 3; round += 1) {
        await h.taskService.reconcileCollaborationJobFinished(finished);
      }
      expect(await count()).toBe(201);
    } finally {
      await h.manager.shutdownGracefully(1_000);
      h.db.close();
    }
  });
});

describe("C04 startup recovery", () => {
  it("recovers all four interruption points without blind re-dispatch or duplicate side effects", async () => {
    const h = await harness();
    try {
      await insertThread(h.db, "th-q");
      await insertThread(h.db, "th-r");
      await insertThread(h.db, "th-c");
      // ① queued: landed, never claimed — provably unstarted; the same job resumes once.
      // (Each card sits on its own thread, hence its own execution directory.)
      await seededCard(h, "t-q", "th-q");
      const queuedJob = await h.tasks.beginCollaborationDelegation({
        taskId: "t-q", jobId: "job-queued", expectedRevision: (await h.tasks.getCollaboration("t-q"))!.revision, actor,
        operationId: "dispatch:queued", requestDigest: digest("dispatch:queued"), payload,
        job: {
          parentThreadId: "th-q", partnerId: "worker-a", runtime: "fake",
          prompt: "落库后崩溃", cwd: await executionCwdOf(h, "th-q"), expectedOutput: null, contextRefs: [], dispatchManifestJson: null,
        },
      });
      expect(queuedJob.job.status).toBe("queued");
      // ② running: dispatched, the app died — unknown outcome.
      await seededCard(h, "t-r", "th-r");
      const runningJob = await dispatched(h, "t-r", "job-running", "th-r");
      expect(runningJob.status).toBe("running");
      // ③ terminal without receipt: shutdown suppressed the callback.
      await seededCard(h, "t-c", "th-c");
      const doneJob = await dispatched(h, "t-c", "job-done", "th-c");
      const finished = await h.repos.finishPartnerJob(doneJob.id, "completed", "已完成但回执未写", ["out/x.md"], null);

      await h.manager.reconcileStaleJobsOnStartup();
      await waitForLaunched(h, "job-queued");
      expect((await h.repos.getPartnerJob("job-queued"))?.status).toBe("running");
      expect((await h.repos.getPartnerJob("job-running"))?.status).toBe("running");
      expect((await h.repos.listPartnerJobEvents("job-running")).some((event) => event.eventType === "reconciliation_required")).toBe(true);
      expect(await h.tasks.getCollaboration("t-r")).toMatchObject({ hold: "reconcile", activeJobId: "job-running" });

      const woken = await h.taskService.recoverCollaborationReceipts();
      expect(woken.map((entry) => entry.job.id)).toContain("job-done");
      expect(await h.tasks.getCollaboration("t-c")).toMatchObject({ activeJobId: null });
      expect((await h.tasks.get("t-c"))!.status).toBe("pending");

      // ④ A second restart adds nothing: no new events, no new receipts, no double launch.
      const eventsBefore = await h.repos.listPartnerJobEvents("job-running");
      const receiptsBefore = await h.db.client.execute(
        "SELECT COUNT(*) AS n FROM task_collaboration_events WHERE kind = 'receipt'",
      );
      const launchedBefore = [...h.launched];
      await h.manager.reconcileStaleJobsOnStartup();
      await h.taskService.recoverCollaborationReceipts();
      const eventsAfter = await h.repos.listPartnerJobEvents("job-running");
      const receiptsAfter = await h.db.client.execute(
        "SELECT COUNT(*) AS n FROM task_collaboration_events WHERE kind = 'receipt'",
      );
      expect(eventsAfter.filter((event) => event.eventType === "reconciliation_required")).toHaveLength(
        eventsBefore.filter((event) => event.eventType === "reconciliation_required").length,
      );
      expect(Number(receiptsAfter.rows[0]?.n)).toBe(Number(receiptsBefore.rows[0]?.n));
      expect(h.launched).toEqual(launchedBefore);
    } finally {
      h.unblockRun("job-queued");
      h.unblockRun("job-running");
      await h.manager.shutdownGracefully(1_000);
      h.db.close();
    }
  });

  it("persists reconciliation_required for a shutdown-timeout job with an external session", async () => {
    const h = await harness({ unresponsiveCancel: true });
    try {
      await insertThread(h.db);
      await seededCard(h, "t-1");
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
      expect((await h.repos.getPartnerJob("job-hang"))?.status).toBe("cancelled");
    } finally {
      h.unblockRun("job-hang");
      await h.manager.waitJob("job-hang").catch(() => undefined);
      h.db.close();
    }
  });

  it("persists reconciliation_required for a null-session collaboration job at shutdown timeout", async () => {
    const h = await harness({ unresponsiveCancel: true });
    try {
      await insertThread(h.db);
      await seededCard(h, "t-1");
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
      // The metadata is stored as JSON and read back verbatim: unconditional, even with no session.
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

  it("keeps the plain stale sweep and the collaboration recovery apart", async () => {
    const h = await harness();
    try {
      await insertThread(h.db);
      await h.repos.createPartnerJob({
        parentThreadId: "th-1", partnerId: "worker-a", runtime: "fake",
        prompt: "普通遗留", cwd: h.cwd, expectedOutput: null,
        contextRefs: [], dispatchManifestJson: null, externalSessionId: null,
      });
      await seededCard(h, "t-1");
      const collaborationJob = await dispatched(h, "t-1", "job-collab");
      await h.manager.reconcileStaleJobsOnStartup();
      // The plain job was swept to failed by the batch; the collaboration job was NOT.
      expect((await h.db.client.execute("SELECT status FROM partner_jobs WHERE id = (SELECT id FROM partner_jobs WHERE prompt = '普通遗留')")).rows[0]?.status).toBe("failed");
      expect((await h.repos.getPartnerJob(collaborationJob.id))?.status).toBe("running");
      expect(await h.tasks.getCollaboration("t-1")).toMatchObject({ hold: "reconcile", activeJobId: collaborationJob.id });
    } finally {
      h.unblockRun("job-collab");
      await h.manager.shutdownGracefully(1_000);
      h.db.close();
    }
  });

  it("releases a confirmed clean cancel and re-dispatches after resume", async () => {
    const h = await harness();
    try {
      await insertThread(h.db);
      await seededCard(h, "t-1");
      const job = await dispatched(h, "t-1", "job-cancel");
      await waitForLaunched(h, job.id);
      // A clean, confirmed cancel: the cancelJob path settles the row with no reconciliation event.
      await h.manager.cancelJob(job.id);
      // The cancel settles asynchronously inside executeJob; wait for the row's terminal state
      // before reconciling (the real callback fires after the same settlement).
      let cancelled = (await h.repos.getPartnerJob(job.id))!;
      for (let waited = 0; waited < 3000 && cancelled.status === "running"; waited += 20) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        cancelled = (await h.repos.getPartnerJob(job.id))!;
      }
      expect(cancelled.status).toBe("cancelled");
      const result = await h.taskService.reconcileCollaborationJobFinished(cancelled);
      expect(result).toMatchObject({ taskId: "t-1", shouldWake: false });
      // The slot is released and the card falls back to paused (waiting on the task row).
      expect(await h.tasks.getCollaboration("t-1")).toMatchObject({ activeJobId: null, hold: "paused" });
      expect((await h.tasks.get("t-1"))!).toMatchObject({ status: "waiting", blockedReason: null });
      // Resume clears the hold; the same card can take a NEW dispatch.
      await h.taskService.resumeCollaboration({
        taskId: "t-1", actor: systemActor, operationId: "resume:cancel", requestDigest: digest("resume:cancel"),
        payload: { schemaVersion: 1, fields: {} },
      });
      const second = await h.manager.delegateCollaborationTask({
        taskId: "t-1", jobId: "job-after-cancel", partnerId: "worker-a", parentThreadId: "th-1",
        prompt: "取消后的新一轮", expectedRevision: (await h.tasks.getCollaboration("t-1"))!.revision, actor,
        operationId: "dispatch:after-cancel", requestDigest: digest("dispatch:after-cancel"), payload,
      });
      expect(second.started, `delegate result: ${JSON.stringify({ started: second.started, status: second.job.status, card: (await h.tasks.getCollaboration("t-1"))?.activeJobId })}`).toBe(true);
      expect(await h.tasks.getCollaboration("t-1")).toMatchObject({ activeJobId: second.job.id });
      await waitForLaunched(h, second.job.id);
      h.unblockRun(second.job.id);
      await h.manager.waitJob(second.job.id).catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 300));
    } finally {
      h.unblockRun("job-after-cancel");
      await h.manager.waitJob("job-after-cancel").catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 300));
      h.db.close();
    }
  }, 15_000);

  it("upgrades a paused card with an unknown outcome to reconciliation, keeping the occupancy", async () => {
    const h = await harness();
    try {
      await insertThread(h.db);
      await seededCard(h, "t-1");
      const job = await dispatched(h, "t-1", "job-paused-unknown");
      await waitForLaunched(h, job.id);
      // The person pauses the card while the job is still out.
      await h.taskService.pauseCollaboration({
        taskId: "t-1", actor: systemActor, operationId: "pause:x", requestDigest: digest("pause:x"),
        payload: { schemaVersion: 1, fields: {} }, reason: "等授权",
      });
      expect(await h.tasks.getCollaboration("t-1")).toMatchObject({ hold: "paused", activeJobId: job.id });
      // The job's fate turns out UNKNOWN (shutdown timeout wrote the structured event).
      await h.repos.appendPartnerJobEvent(job.id, "reconciliation_required", "超时未确认，需核对。", { reason: "shutdown_timeout" });
      const finished = await h.repos.finishPartnerJob(job.id, "cancelled", "超时未确认远端退出，需核对。", [], "ext-pu");
      const result = await h.taskService.reconcileCollaborationJobFinished(finished);
      expect(result).toMatchObject({ taskId: "t-1", shouldWake: true });
      // UNKNOWN wins: the hold is upgraded to reconcile and the occupancy (directory lock) kept.
      expect(await h.tasks.getCollaboration("t-1")).toMatchObject({ hold: "reconcile", activeJobId: job.id });
      expect((await h.tasks.get("t-1"))!.status).toBe("blocked");
    } finally {
      h.db.close();
    }
  });

  it("never wakes on a duplicate receipt", async () => {
    const h = await harness();
    try {
      await insertThread(h.db);
      await seededCard(h, "t-1");
      const job = await dispatched(h, "t-1", "job-dup");
      await waitForLaunched(h, job.id);
      const finished = await h.repos.finishPartnerJob(job.id, "completed", "完成", ["out/a.md"], null);
      const first = await h.taskService.reconcileCollaborationJobFinished(finished);
      expect(first).toMatchObject({ receiptOutcome: "appended", shouldWake: true });
      for (let round = 0; round < 5; round += 1) {
        const repeat = await h.taskService.reconcileCollaborationJobFinished(finished);
        expect(repeat?.shouldWake).toBe(false);
        expect(repeat?.receiptOutcome).toBe("duplicate");
      }
    } finally {
      h.db.close();
    }
  });

  it("keeps a queued job queued when the directory authorization was revoked before restart", async () => {
    const h = await harness();
    try {
      await insertThread(h.db, "th-revoke");
      await seededCard(h, "t-q2", "th-revoke");
      const queuedJob = await h.tasks.beginCollaborationDelegation({
        taskId: "t-q2", jobId: "job-revoked", expectedRevision: (await h.tasks.getCollaboration("t-q2"))!.revision, actor,
        operationId: "dispatch:revoked", requestDigest: digest("dispatch:revoked"), payload,
        job: {
          parentThreadId: "th-revoke", partnerId: "worker-a", runtime: "fake",
          prompt: "撤权后重启", cwd: await executionCwdOf(h, "th-revoke"), expectedOutput: null,
          contextRefs: [], dispatchManifestJson: null,
        },
      });
      expect(queuedJob.job.status).toBe("queued");
      // The partner is disabled before the restart scan.
      h.repos; // (config access goes through the manager's own store; disable via configStore below)
      const disabled = h.manager.upsertPartner({ id: "worker-a", enabled: false } as Parameters<typeof h.manager.upsertPartner>[0]);
      expect(disabled.enabled).toBe(false);
      await h.manager.reconcileStaleJobsOnStartup();
      // Provably unstarted: still queued, nothing launched, the card keeps its occupancy.
      expect((await h.repos.getPartnerJob("job-revoked"))?.status).toBe("queued");
      expect(h.launched).toEqual([]);
      expect(await h.tasks.getCollaboration("t-q2")).toMatchObject({ activeJobId: "job-revoked", hold: "none" });
      void disabled;
    } finally {
      h.db.close();
    }
  });

  it("keeps four rounds of handover pollution-free: no extra task rows, children or preview drift", async () => {
    const h = await harness();
    try {
      await insertThread(h.db);
      await seededCard(h, "t-1");
      const taskCount = async (): Promise<number> =>
        Number((await h.db.client.execute("SELECT COUNT(*) AS n FROM tasks")).rows[0]?.n);
      const before = await taskCount();
      for (let round = 1; round <= 4; round += 1) {
        const jobId = `job-round-${round}`;
        const job = await dispatched(h, "t-1", jobId);
        await waitForLaunched(h, job.id);
        const finished = await h.repos.finishPartnerJob(job.id, "completed", `第 ${round} 轮交付`, [`out/r${round}.md`], null);
        const result = await h.taskService.reconcileCollaborationJobFinished(finished);
        expect(result?.receiptOutcome).toBe("appended");
        expect((await h.tasks.get("t-1"))!.status).toBe("pending");
      }
      expect(await taskCount()).toBe(before);
      const children = await h.tasks.listChildren("t-1");
      expect(children).toHaveLength(0);
      const impact = await h.taskService.getTaskDeleteImpact("t-1");
      expect(impact?.children).toHaveLength(0);
      expect(impact?.collaboration).toMatchObject({ hold: "none", activeJobId: null });
      const revisions = await h.tasks.listCollaborationEventsAscending("t-1");
      // 1 arrange + 1 start + 4×(dispatch + receipt) = 10 events, all on one card.
      expect(revisions.total).toBe(10);
      expect(await h.tasks.findCollaborationOrphans()).toEqual({ eventsWithoutSnapshot: [], snapshotsWithoutTask: [] });
    } finally {
      await h.manager.shutdownGracefully(1_000);
      h.db.close();
    }
  });
});
