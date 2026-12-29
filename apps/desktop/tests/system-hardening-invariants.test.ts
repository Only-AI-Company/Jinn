import { partnerFingerprint } from "../src/main/partners/partnerSubjects";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { expectLog } from "./helpers/strictLogs";
import { DomainChanges } from "../src/main/domain/domainChanges";
import { ArtifactService } from "../src/main/domain/artifactService";
import { GoalService } from "../src/main/domain/goalService";
import { ResourceLeaseCoordinator } from "../src/main/domain/resourceLeaseCoordinator";
import { TaskService } from "../src/main/domain/taskService";
import { registerTaskIpcHandlers } from "../src/main/ipc/taskIpc";
import { IncidentRecorder } from "../src/main/lifecycle/incidentBundle";
import { PartnerManager } from "../src/main/partners/partnerManager";
import type { PartnerRuntimeAdapter, PartnerRuntimeRunResult } from "../src/main/partners/runtimeRegistry";
import { goalsBridge } from "../src/main/pi/goalsBridge";
import { ArtifactRepository } from "../src/main/storage/artifactRepository";
import { ConfigStore, type PartnerUpsert } from "../src/main/storage/configStore";
import { openJinnDatabase, type JinnDatabase } from "../src/main/storage/database";
import { resolveJinnPaths, type JinnPaths } from "../src/main/storage/paths";
import { JinnRepositories } from "../src/main/storage/repositories";
import { TaskRepository } from "../src/main/storage/taskRepository";
import type { CollaborationSubject, PartnerJobRecord } from "../src/shared/domain";

const agentActor: CollaborationSubject = { kind: "agent", id: "main-agent", displayName: "主 Agent" };
const execPartner: CollaborationSubject = { kind: "partner", id: "worker-a", displayName: "执行伙伴", sourceFingerprint: partnerFingerprint({ id: "worker-a", name: "worker-a", enabled: true, runtime: "fake" }) };
const reviewPartner: CollaborationSubject = { kind: "partner", id: "worker-b", displayName: "验收伙伴", sourceFingerprint: partnerFingerprint({ id: "worker-b", name: "worker-b", enabled: true, runtime: "pi-session" }) };
const execPartner2: CollaborationSubject = { kind: "partner", id: "worker-c", displayName: "备选执行伙伴", sourceFingerprint: "fp-exec-2" };

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface TestEnv {
  readonly root: string;
  readonly cwd: string;
  readonly db: JinnDatabase;
  readonly paths: JinnPaths;
  readonly repos: JinnRepositories;
  readonly tasks: TaskRepository;
  readonly leases: ResourceLeaseCoordinator;
  readonly taskService: TaskService;
  readonly goalService: GoalService;
  readonly manager: PartnerManager;
  readonly capturedPrompts: string[];
  readonly setNextRunResult: (fn: (job: PartnerJobRecord) => Promise<PartnerRuntimeRunResult>) => void;
}

async function createEnv(options: { readonly blobSpillError?: Error } = {}): Promise<TestEnv> {
  const root = mkdtempSync(join(tmpdir(), "jinn-hardening-"));
  dirs.push(root);
  const cwd = join(root, "workspace");
  mkdirSync(cwd, { recursive: true });
  const db = await openJinnDatabase(":memory:");
  const repos = new JinnRepositories(db.client);
  const tasks = new TaskRepository(db.client);
  const artifactRepo = new ArtifactRepository(db.client);
  const artifacts = new ArtifactService(artifactRepo);
  const leases = new ResourceLeaseCoordinator(db.client);
  const changes = new DomainChanges();
  const taskService = new TaskService(tasks, changes, undefined, undefined, artifacts, undefined, undefined, undefined, leases);
  const goalService = new GoalService(repos, changes);
  const paths = resolveJinnPaths({ homeDir: root, userDataDir: join(root, "userData") });
  const configStore = new ConfigStore(paths);
  for (const p of [
    { id: "worker-a", name: "执行伙伴", role: "worker", enabled: true, runtime: "fake", description: "执行", capabilities: ["implement"] },
    { id: "worker-b", name: "验收伙伴", role: "worker", enabled: true, runtime: "pi-session", description: "验收", capabilities: ["review"] },
    { id: "worker-c", name: "备选执行伙伴", role: "worker", enabled: true, runtime: "fake", description: "备选", capabilities: ["implement"] },
  ] satisfies PartnerUpsert[]) {
    configStore.upsertPartner(p);
  }
  const capturedPrompts: string[] = [];
  let runImpl: (job: PartnerJobRecord) => Promise<PartnerRuntimeRunResult> = async () => ({
    status: "completed",
    summary: "done",
    externalSessionId: "ext-1",
    fullText: "full answer body",
    outputComplete: true,
  });
  const fakeAdapter: PartnerRuntimeAdapter = {
    id: "fake",
    name: "Fake runtime",
    description: "test-only",
    async probeGlobal() { return { available: true, detail: "ok" }; },
    async checkPartnerHealth() { return { ok: true, detail: "ok", connectionState: "connected" }; },
    async run(job) {
      capturedPrompts.push(job.prompt);
      return runImpl(job);
    },
  };
  const blobDir = join(root, "blobs");
  mkdirSync(blobDir, { recursive: true });
  const blobStore = {
    spillLargeOutput(label: string, content: string): { blobPath: string; totalBytes: number } {
      if (options.blobSpillError) throw options.blobSpillError;
      const blobPath = join(blobDir, `${label}.txt`);
      writeFileSync(blobPath, content, "utf8");
      return { blobPath, totalBytes: Buffer.byteLength(content, "utf8") };
    },
  };
  const manager = new PartnerManager(
    paths,
    configStore,
    repos,
    { sessionFactory: {} as never },
    undefined,
    "2.0.0-test",
    async (text) => text,
    undefined,
    undefined,
    artifactRepo,
    tasks,
    blobStore,
  );
  manager.registerRuntime(fakeAdapter);
  manager.registerRuntime({ ...fakeAdapter, id: "pi-session" });
  manager.setLeaseCoordinator(leases);
  await repos.upsertThread({
    id: "thr-1",
    title: "测试对话",
    partnerId: "boss",
    state: "idle",
    pinned: false,
    workspacePath: cwd,
    workspacePaths: [cwd],
    goalId: null,
    piSessionPath: join(paths.sessionsDir, "thr-1.jsonl"),
    updatedAt: new Date().toISOString(),
  });
  return {
    root,
    cwd,
    db,
    paths,
    repos,
    tasks,
    leases,
    taskService,
    goalService,
    manager,
    capturedPrompts,
    setNextRunResult: (fn) => { runImpl = fn; },
  };
}

describe("System hardening invariants (collaboration locks, reconcile deadlocks, archiving, contracts)", () => {
  it("enforces caller expectedRevision and replay-first idempotency across all 6 collaboration writes", async () => {
    const env = await createEnv();
    const task = await env.taskService.upsertTask({ title: "协作幂等校验", boundaries: "仅改 tests/", threadId: "thr-1" }, "agent");
    await env.taskService.arrangeCollaboration({
      taskId: task.id,
      proposer: agentActor,
      registeredBy: agentActor,
      planner: null,
      executor: execPartner,
      reviewer: reviewPartner,
      criteria: { schemaVersion: 1, items: [{ id: "c1", text: "交付可运行单测" }] },
      operationId: "op-arrange",
      requestDigest: "dg-arrange",
      payload: { schemaVersion: 1, fields: {} },
    });

    // 1. startCollaboration: stale revision fails; same operationId replays without throwing "已经开始过".
    await expect(
      env.taskService.startCollaboration({
        taskId: task.id,
        expectedRevision: 99,
        actor: agentActor,
        operationId: "op-start",
        requestDigest: "dg-start",
        payload: { schemaVersion: 1, fields: { reworkLimit: 2 } },
      }),
    ).rejects.toThrow("请重新读取后再提交");
    const started1 = await env.taskService.startCollaboration({
      taskId: task.id,
      expectedRevision: 1,
      actor: agentActor,
      operationId: "op-start",
      requestDigest: "dg-start",
      payload: { schemaVersion: 1, fields: { reworkLimit: 2 } },
    });
    const started2 = await env.taskService.startCollaboration({
      taskId: task.id,
      expectedRevision: 1,
      actor: agentActor,
      operationId: "op-start",
      requestDigest: "dg-start",
      payload: { schemaVersion: 1, fields: { reworkLimit: 2 } },
    });
    expect(started2.id).toBe(started1.id);

    // 2. changeCollaborationDefinition: stale revision rejected; identical retry replays.
    await expect(
      env.taskService.changeCollaborationDefinition({
        taskId: task.id,
        expectedRevision: 1,
        actor: agentActor,
        operationId: "op-change",
        requestDigest: "dg-change",
        payload: { schemaVersion: 1, fields: {} },
        boundaries: "严格仅改 tests/",
      }),
    ).rejects.toThrow("请重新读取后再提交");
    const ch1 = await env.taskService.changeCollaborationDefinition({
      taskId: task.id,
      expectedRevision: 2,
      actor: agentActor,
      operationId: "op-change",
      requestDigest: "dg-change",
      payload: { schemaVersion: 1, fields: {} },
      boundaries: "严格仅改 tests/",
    });
    const ch2 = await env.taskService.changeCollaborationDefinition({
      taskId: task.id,
      expectedRevision: 2,
      actor: agentActor,
      operationId: "op-change",
      requestDigest: "dg-change",
      payload: { schemaVersion: 1, fields: {} },
      boundaries: "严格仅改 tests/",
    });
    expect(ch2.id).toBe(ch1.id);

    // 3. reassignCollaboration: stale revision rejected; identical retry replays.
    await expect(
      env.taskService.reassignCollaboration({
        taskId: task.id,
        expectedRevision: 2,
        actor: agentActor,
        operationId: "op-reassign",
        requestDigest: "dg-reassign",
        payload: { schemaVersion: 1, fields: {} },
        executor: execPartner2,
      }),
    ).rejects.toThrow("请重新读取后再提交");
    const ra1 = await env.taskService.reassignCollaboration({
      taskId: task.id,
      expectedRevision: 3,
      actor: agentActor,
      operationId: "op-reassign",
      requestDigest: "dg-reassign",
      payload: { schemaVersion: 1, fields: {} },
      executor: execPartner2,
    });
    const ra2 = await env.taskService.reassignCollaboration({
      taskId: task.id,
      expectedRevision: 3,
      actor: agentActor,
      operationId: "op-reassign",
      requestDigest: "dg-reassign",
      payload: { schemaVersion: 1, fields: {} },
      executor: execPartner2,
    });
    expect(ra2.id).toBe(ra1.id);

    // 4. recordCollaborationDelivery: identical operationId replays original { deliveryEventId, manifestSha256 }.
    const del1 = await env.taskService.recordCollaborationDelivery({
      taskId: task.id,
      expectedRevision: 4,
      actor: agentActor,
      operationId: "op-delivery",
      requestDigest: "dg-delivery",
      items: [{ purpose: "结果报告", ref: "report.md", text: "all green" }],
    });
    const del2 = await env.taskService.recordCollaborationDelivery({
      taskId: task.id,
      expectedRevision: 4,
      actor: agentActor,
      operationId: "op-delivery",
      requestDigest: "dg-delivery",
      items: [{ purpose: "结果报告", ref: "report.md", text: "all green" }],
    });
    expect(del2).toEqual(del1);

    // 5. requestCollaborationReview: stale revision rejected; identical retry replays without failing on phase='review'.
    await expect(
      env.taskService.requestCollaborationReview({
        taskId: task.id,
        expectedRevision: 4,
        actor: agentActor,
        operationId: "op-review",
        requestDigest: "dg-review",
        payload: { schemaVersion: 1, fields: {} },
      }),
    ).rejects.toThrow("请重新读取后再提交");
    const rev1 = await env.taskService.requestCollaborationReview({
      taskId: task.id,
      expectedRevision: 5,
      actor: agentActor,
      operationId: "op-review",
      requestDigest: "dg-review",
      payload: { schemaVersion: 1, fields: {} },
    });
    const rev2 = await env.taskService.requestCollaborationReview({
      taskId: task.id,
      expectedRevision: 5,
      actor: agentActor,
      operationId: "op-review",
      requestDigest: "dg-review",
      payload: { schemaVersion: 1, fields: {} },
    });
    expect(rev2.id).toBe(rev1.id);

    // 6. reopenCollaboration through goalsBridge: forwards expectedRevision & replays cleanly.
    await env.taskService.upsertTask({ id: task.id, status: "cancelled" }, "user");
    const cardAfterCancel = (await env.taskService.repoCard(task.id))!;
    const bridge = goalsBridge({
      goalService: env.goalService,
      taskService: env.taskService,
      repos: env.repos,
      partnerManager: env.manager,
      resolveThreadId: () => "thr-1",
      authorizedWorkspacesOf: async () => [env.cwd],
      canUseOwnerTool: () => true,
    });
    await expect(
      bridge.collaboration!.reopen!(
        {
          taskId: task.id,
          expectedRevision: cardAfterCancel.revision - 1,
          operationId: "op-reopen",
          requestDigest: "dg-reopen",
        },
        "sess-1",
      ),
    ).rejects.toThrow("请重新读取后再提交");
    const reo1 = await bridge.collaboration!.reopen!(
      {
        taskId: task.id,
        expectedRevision: cardAfterCancel.revision,
        operationId: "op-reopen",
        requestDigest: "dg-reopen",
      },
      "sess-1",
    );
    const reo2 = await bridge.collaboration!.reopen!(
      {
        taskId: task.id,
        expectedRevision: cardAfterCancel.revision,
        operationId: "op-reopen",
        requestDigest: "dg-reopen",
      },
      "sess-1",
    );
    expect(reo2.id).toBe(reo1.id);
  });

  it("closes reconcile-hold & reconcile_required lease deadlocks atomically (service + IPC)", async () => {
    const env = await createEnv();
    const task = await env.taskService.upsertTask({ title: "核对解锁测试", threadId: "thr-1" }, "agent");
    await env.taskService.arrangeCollaboration({
      taskId: task.id,
      proposer: agentActor,
      registeredBy: agentActor,
      planner: null,
      executor: execPartner,
      reviewer: reviewPartner,
      criteria: { schemaVersion: 1, items: [{ id: "c1", text: "标准 1" }] },
      operationId: "op-a",
      requestDigest: "dg-a",
      payload: { schemaVersion: 1, fields: {} },
    });
    await env.taskService.startCollaboration({
      taskId: task.id,
      expectedRevision: 1,
      actor: agentActor,
      operationId: "op-s",
      requestDigest: "dg-s",
      payload: { schemaVersion: 1, fields: {} },
    });

    // Simulate a crashed running collaboration job + reconcile_required lease + hold='reconcile' card.
    const stuckJobId = "job-stuck-1";
    await env.tasks.beginCollaborationDelegation({
      taskId: task.id,
      jobId: stuckJobId,
      job: {
        parentThreadId: "thr-1",
        partnerId: "worker-a",
        runtime: "fake",
        prompt: "do work",
        cwd: env.cwd,
      },
      expectedRevision: 2,
      actor: agentActor,
      operationId: "op-d",
      requestDigest: "dg-d",
      payload: { schemaVersion: 1, fields: {} },
    });
    await env.repos.claimQueuedPartnerJob(stuckJobId);
    const acq = await env.leases.acquire({
      resourcePath: env.cwd,
      mode: "exclusive_write",
      ownerKind: "collaboration_job",
      ownerId: stuckJobId,
      parentThreadId: "thr-1",
      policy: "block",
    });
    expect(acq.outcome).toBe("acquired");
    await env.leases.markReconcileRequired({
      leaseToken: acq.lease!.leaseToken,
      ownerKind: "collaboration_job",
      ownerId: stuckJobId,
    });
    await env.tasks.appendCollaborationEvent({
      taskId: task.id,
      expectedRevision: 3,
      kind: "reconcile",
      actor: { kind: "system", id: "jinn-host", displayName: "Jinn" },
      operationId: `reconcile:${stuckJobId}`,
      requestDigest: "dg-rec-hold",
      payload: { schemaVersion: 1, fields: { reason: "startup_scan", jobId: stuckJobId } },
      snapshotPatch: { hold: "reconcile", holdReason: "应用退出，结果未知" },
      taskPatch: { status: "blocked", blockedReason: "待核对" },
    });

    // Plain resume MUST refuse hold='reconcile'.
    await expect(
      env.taskService.resumeCollaborationByUser({
        taskId: task.id,
        expectedRevision: 4,
        operationId: "op-bad-resume",
      }),
    ).rejects.toThrow("待核对（reconcile）");

    // Register IPC handlers and invoke reconcile resolution + lease listing through IPC.
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    registerTaskIpcHandlers(
      {
        tasks: env.taskService,
        resourceLeases: env.leases,
      },
      (channel, handler) => {
        handlers.set(channel, handler as (...args: unknown[]) => unknown);
      },
    );

    const beforeLeases = (await handlers.get("jinn:tasks:listResourceLeases")!({})) as readonly { state: string }[];
    expect(beforeLeases.some((l) => l.state === "reconcile_required")).toBe(true);

    const resolved = (await handlers.get("jinn:tasks:resolveCollaborationReconcile")!(
      {},
      task.id,
      { expectedRevision: 4, operationId: "op-resolve-rec", reason: "已确认远端进程已退出" },
    )) as { ok: boolean; releasedJobId: string | null };
    expect(resolved).toEqual({ ok: true, releasedJobId: stuckJobId });

    // Verify all 4 layers are unlocked atomically:
    const cardAfter = (await env.taskService.repoCard(task.id))!;
    expect(cardAfter.hold).toBe("none");
    expect(cardAfter.activeJobId).toBeNull();
    const taskAfter = (await env.taskService.getTask(task.id))!;
    expect(taskAfter.status).toBe("pending");
    const jobAfter = (await env.repos.getPartnerJob(stuckJobId))!;
    expect(jobAfter.status).toBe("cancelled");
    const afterLeases = (await handlers.get("jinn:tasks:listResourceLeases")!({})) as readonly unknown[];
    expect(afterLeases).toHaveLength(0);

    // Same operationId replays cleanly without throwing.
    const replay = (await handlers.get("jinn:tasks:resolveCollaborationReconcile")!(
      {},
      task.id,
      { expectedRevision: 4, operationId: "op-resolve-rec", reason: "已确认远端进程已退出" },
    )) as { ok: boolean; releasedJobId: string | null };
    expect(replay).toEqual({ ok: true, releasedJobId: stuckJobId });
  });

  it("fails closed with zero DB side effects when lease acquisition conflicts during collaboration dispatch", async () => {
    const env = await createEnv();
    const task = await env.taskService.upsertTask({ title: "租约冲突零污染", threadId: "thr-1" }, "agent");
    await env.taskService.arrangeCollaboration({
      taskId: task.id,
      proposer: agentActor,
      registeredBy: agentActor,
      planner: null,
      executor: execPartner,
      reviewer: reviewPartner,
      criteria: { schemaVersion: 1, items: [{ id: "c1", text: "标准 1" }] },
      operationId: "op-a",
      requestDigest: "dg-a",
      payload: { schemaVersion: 1, fields: {} },
    });
    await env.taskService.startCollaboration({
      taskId: task.id,
      expectedRevision: 1,
      actor: agentActor,
      operationId: "op-s",
      requestDigest: "dg-s",
      payload: { schemaVersion: 1, fields: {} },
    });

    // Hold a conflicting exclusive_write lease from another owner on the same directory.
    const blocker = await env.leases.acquire({
      resourcePath: env.cwd,
      mode: "exclusive_write",
      ownerKind: "partner_job",
      ownerId: "job-other-owner",
      parentThreadId: "thr-other",
      policy: "block",
    });
    expect(blocker.outcome).toBe("acquired");

    await expect(
      env.manager.delegateCollaborationTask({
        taskId: task.id,
        jobId: "job-should-not-exist",
        partnerId: "worker-a",
        parentThreadId: "thr-1",
        prompt: "implement feature",
        cwd: env.cwd,
        expectedRevision: 2,
        actor: agentActor,
        operationId: "op-disp-blocked",
        requestDigest: "dg-disp-blocked",
        payload: { schemaVersion: 1, fields: {} },
      }),
    ).rejects.toThrow("冲突");

    // Zero phantom job row and zero leaked active_job_id!
    expect(await env.repos.getPartnerJob("job-should-not-exist")).toBeNull();
    const card = (await env.taskService.repoCard(task.id))!;
    expect(card.activeJobId).toBeNull();
    expect(card.revision).toBe(2);
    const taskRow = (await env.taskService.getTask(task.id))!;
    expect(taskRow.status).toBe("pending");
  });

  it("archives full answer BEFORE terminal transition and injects execution & rework contracts", async () => {
    const env = await createEnv();
    const task = await env.taskService.upsertTask(
      { title: "契约注入与存档顺序", boundaries: "严禁修改 main 分支", threadId: "thr-1" },
      "agent",
    );
    await env.taskService.arrangeCollaboration({
      taskId: task.id,
      proposer: agentActor,
      registeredBy: agentActor,
      planner: null,
      executor: execPartner,
      reviewer: reviewPartner,
      criteria: { schemaVersion: 1, items: [{ id: "c1", text: "必须通过单测" }] },
      operationId: "op-a",
      requestDigest: "dg-a",
      payload: { schemaVersion: 1, fields: {} },
    });
    await env.taskService.startCollaboration({
      taskId: task.id,
      expectedRevision: 1,
      actor: agentActor,
      operationId: "op-s",
      requestDigest: "dg-s",
      payload: { schemaVersion: 1, fields: { reworkLimit: 2 } },
    });

    // Observe inside synchronous onJobFinished that output_stored already exists!
    let archivePresentAtFinishedCallback = false;
    const finishedPromise = new Promise<PartnerJobRecord>((resolve) => {
      env.manager.onJobFinished((job) => {
        void env.manager.readStoredFullAnswer(job.id).then((stored) => {
          archivePresentAtFinishedCallback = stored !== null && stored.outputComplete === true;
          resolve(job);
        });
      });
    });

    const round1 = await env.manager.delegateCollaborationTask({
      taskId: task.id,
      jobId: "job-exec-r1",
      partnerId: "worker-a",
      parentThreadId: "thr-1",
      prompt: "完成实现",
      cwd: env.cwd,
      expectedRevision: 2,
      actor: agentActor,
      operationId: "op-exec-1",
      requestDigest: "dg-exec-1",
      payload: { schemaVersion: 1, fields: {} },
    });
    expect(round1.started).toBe(true);
    const finishedJob = await finishedPromise;
    expect(finishedJob.status).toBe("completed");
    expect(archivePresentAtFinishedCallback).toBe(true);
    expect(env.capturedPrompts[0]).toContain("严禁修改 main 分支");
    expect(env.capturedPrompts[0]).toContain("[c1] 必须通过单测");

    // Reconcile receipt, deliver, request review, apply REJECT verdict, then dispatch rework round 2.
    await env.taskService.reconcileCollaborationJobFinished(finishedJob);
    const cardAfterReceipt = (await env.taskService.repoCard(task.id))!;
    const delivery = await env.taskService.recordCollaborationDelivery({
      taskId: task.id,
      expectedRevision: cardAfterReceipt.revision,
      actor: agentActor,
      operationId: "op-del-1",
      requestDigest: "dg-del-1",
      items: [{ purpose: "输出", ref: "out.txt", text: "v1" }],
    });
    await env.taskService.requestCollaborationReview({
      taskId: task.id,
      expectedRevision: cardAfterReceipt.revision + 1,
      actor: agentActor,
      operationId: "op-req-rev-1",
      requestDigest: "dg-req-rev-1",
      payload: { schemaVersion: 1, fields: {} },
    });

    // Review job returns a valid jinn-verdict-v1 reject payload.
    const reviewJobId = "job-rev-r1";
    const cardForReview = (await env.taskService.repoCard(task.id))!;
    env.setNextRunResult(async () => ({
      status: "completed",
      summary: "rejected",
      externalSessionId: null,
      fullText: [
        "```jinn-verdict-v1",
        JSON.stringify({
          version: 1,
          taskId: task.id,
          jobId: reviewJobId,
          definitionVersion: cardForReview.definitionVersion,
          deliveryEventId: delivery.deliveryEventId,
          manifestSha256: delivery.manifestSha256,
          items: [{ criterionId: "c1", decision: "reject", reason: "缺少边界条件测试", evidenceRefs: ["out.txt"] }],
        }),
        "```",
      ].join("\n"),
      outputComplete: true,
    }));
    const revDone = new Promise<PartnerJobRecord>((resolve) => {
      const off = env.manager.onJobFinished((j) => {
        if (j.id === reviewJobId) { off(); resolve(j); }
      });
    });
    await env.manager.delegateCollaborationTask({
      taskId: task.id,
      jobId: reviewJobId,
      partnerId: "worker-b",
      parentThreadId: "thr-1",
      prompt: "审查交付",
      cwd: env.cwd,
      expectedRevision: cardForReview.revision,
      actor: agentActor,
      operationId: "op-rev-disp-1",
      requestDigest: "dg-rev-disp-1",
      payload: { schemaVersion: 1, fields: {} },
    });
    const revJob = await revDone;
    await env.taskService.reconcileCollaborationJobFinished(revJob);
    const storedRev = (await env.manager.readStoredFullAnswer(reviewJobId))!;
    const verdict = await env.taskService.applyCollaborationVerdict({
      taskId: task.id,
      jobId: reviewJobId,
      answerText: storedRev.text,
      outputComplete: storedRev.outputComplete,
    });
    expect(verdict.outcome.status).toBe("reject");

    // Rework dispatch round 2 MUST deterministically include the reject reason & evidence!
    env.setNextRunResult(async () => ({
      status: "completed",
      summary: "fixed",
      externalSessionId: null,
      fullText: "v2",
      outputComplete: true,
    }));
    const cardForRework = (await env.taskService.repoCard(task.id))!;
    const r2Done = new Promise<PartnerJobRecord>((resolve) => {
      const off = env.manager.onJobFinished((j) => {
        if (j.id === "job-exec-r2") { off(); resolve(j); }
      });
    });
    await env.manager.delegateCollaborationTask({
      taskId: task.id,
      jobId: "job-exec-r2",
      partnerId: "worker-a",
      parentThreadId: "thr-1",
      prompt: "按意见修复",
      cwd: env.cwd,
      expectedRevision: cardForRework.revision,
      actor: agentActor,
      operationId: "op-exec-2",
      requestDigest: "dg-exec-2",
      payload: { schemaVersion: 1, fields: {} },
    });
    await r2Done;
    const reworkPrompt = env.capturedPrompts.at(-1)!;
    expect(reworkPrompt).toContain("上轮验收退回与待修复项");
    expect(reworkPrompt).toContain("缺少边界条件测试");
    expect(reworkPrompt).toContain("out.txt");
  });

  it("marks outputComplete=false and emits incident when full answer blob spill fails", async () => {
    expectLog("Could not spill full answer blob");
    const env = await createEnv({ blobSpillError: new Error("ENOSPC disk full") });
    const incidents: unknown[] = [];
    env.manager.setIncidentSink((inc) => { incidents.push(inc); });
    const done = new Promise<PartnerJobRecord>((resolve) => {
      env.manager.onJobFinished((j) => resolve(j));
    });
    await env.manager.delegate({
      parentThreadId: "thr-1",
      partnerId: "worker-a",
      prompt: "write something",
      cwd: env.cwd,
    });
    const finished = await done;
    expect(incidents.length).toBeGreaterThan(0);
    const events = await env.repos.listPartnerJobEvents(finished.id);
    const storedEvent = events.find((e) => e.eventType === "output_stored");
    expect(storedEvent).toBeDefined();
    const meta = JSON.parse(storedEvent!.metadataJson ?? "{}") as { outputComplete?: boolean; spillFailed?: boolean };
    expect(meta.outputComplete).toBe(false);
    expect(meta.spillFailed).toBe(true);
  });

  it("blocks symlink escape in goalsBridge delivery, projects child aggregate status, and records full incident correlation IDs", async () => {
    const env = await createEnv();
    const outsideFile = join(env.root, "secret.txt");
    writeFileSync(outsideFile, "top secret", "utf8");
    const linkOutside = join(env.cwd, "escape-link.txt");
    symlinkSync(outsideFile, linkOutside);
    const insideFile = join(env.cwd, "real.txt");
    writeFileSync(insideFile, "ok", "utf8");
    const linkInside = join(env.cwd, "inside-link.txt");
    symlinkSync(insideFile, linkInside);

    const parent = await env.taskService.upsertTask({ title: "父任务", threadId: "thr-1" }, "agent");
    const c1 = await env.taskService.upsertTask({ title: "子1", parentTaskId: parent.id, status: "done", threadId: "thr-1" }, "user");
    const c2 = await env.taskService.upsertTask({ title: "子2", parentTaskId: parent.id, status: "blocked", threadId: "thr-1" }, "user");
    const c3 = await env.taskService.upsertTask({ title: "子3", parentTaskId: parent.id, status: "pending", threadId: "thr-1" }, "user");
    void c1; void c2; void c3;

    const page = await env.taskService.listTasksPage({ rootOnly: true });
    const parentItem = page.items.find((t) => t.id === parent.id)!;
    expect(parentItem.childProgress).toEqual({
      total: 3,
      done: 1,
      blocked: 1,
      running: 0,
      waiting: 0,
      pending: 1,
      cancelled: 0,
      aggregateStatus: "blocked",
    });

    // Both escaping symlink and in-workspace symlink are rejected fail-closed.
    const bridge = goalsBridge({
      goalService: env.goalService,
      taskService: env.taskService,
      repos: env.repos,
      partnerManager: env.manager,
      resolveThreadId: () => "thr-1",
      authorizedWorkspacesOf: async () => [env.cwd],
      canUseOwnerTool: () => true,
    });
    await expect(
      bridge.collaboration!.delivery!(
        {
          taskId: parent.id,
          expectedRevision: 1,
          operationId: "op-sym-out",
          requestDigest: "dg-sym-out",
          items: [{ purpose: "escape", ref: "escape-link.txt", absPath: linkOutside }],
        },
        "sess-1",
      ),
    ).rejects.toThrow("越出本会话授权目录");
    await expect(
      bridge.collaboration!.delivery!(
        {
          taskId: parent.id,
          expectedRevision: 1,
          operationId: "op-sym-in",
          requestDigest: "dg-sym-in",
          items: [{ purpose: "inside-sym", ref: "inside-link.txt", absPath: linkInside }],
        },
        "sess-1",
      ),
    ).rejects.toThrow("符号链接");

    // IncidentRecorder persists goalId, taskId, operationId inside identifiers.
    const incDir = join(env.root, "incidents");
    const recorder = new IncidentRecorder({ incidentsDir: incDir });
    const captured = recorder.capture({
      kind: "state_anomaly",
      severity: "error",
      source: "test",
      summary: "correlation check",
      goalId: "goal-123",
      taskId: parent.id,
      operationId: "op-trace-1",
      threadId: "thr-1",
      jobId: "job-1",
      partnerId: "worker-a",
    });
    expect(captured).not.toBeNull();
    const raw = JSON.parse(readFileSync(captured!.filePath, "utf8")) as {
      identifiers: Record<string, string | null>;
    };
    expect(raw.identifiers).toMatchObject({
      goalId: "goal-123",
      taskId: parent.id,
      operationId: "op-trace-1",
      threadId: "thr-1",
      jobId: "job-1",
      partnerId: "worker-a",
    });
  });
});
