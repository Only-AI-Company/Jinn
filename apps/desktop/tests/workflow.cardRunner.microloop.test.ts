import { partnerFingerprint, partnerSubjectOf } from "../src/main/partners/partnerSubjects";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { ResourceLeaseCoordinator } from "../src/main/domain/resourceLeaseCoordinator";
import { TaskService } from "../src/main/domain/taskService";
import { PartnerManager } from "../src/main/partners/partnerManager";
import type { IncomingMessage } from "../src/main/pi/turnInput";
import type { PartnerRuntimeAdapter } from "../src/main/partners/runtimeRegistry";
import { BlobStore } from "../src/main/storage/blobStore";
import { ConfigStore } from "../src/main/storage/configStore";
import { openJinnDatabase } from "../src/main/storage/database";
import { resolveJinnPaths } from "../src/main/storage/paths";
import { JinnRepositories } from "../src/main/storage/repositories";
import { TaskRepository } from "../src/main/storage/taskRepository";
import { WorkflowCoordinator } from "../src/main/workflow/flowCoordinator";
import { StageUnlockDrain } from "../src/main/scheduler/stageUnlockDrain";
import { StageUnlockDelivery } from "../src/main/scheduler/stageUnlockDelivery";
import { TaskTriggerDrain } from "../src/main/scheduler/taskTriggerDrain";
import { NotificationService } from "../src/main/notifications/notificationService";
import type { SessionDirective } from "../src/main/workflow/types";

const cleanup: Array<() => void> = [];
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); });

async function setup(decisions: Array<"invalid" | "reject" | "pass" | "missing" | "failed" | "cancelled" | "needs_user">, manual = false) {
  const root = mkdtempSync(join(tmpdir(), "jinn-workflow-loop-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, "workspace");
  mkdirSync(cwd);
  const paths = resolveJinnPaths({ homeDir: join(root, "home"), userDataDir: join(root, "data") });
  const db = await openJinnDatabase(join(root, "db.sqlite"));
  cleanup.push(() => db.close());
  const repo = new TaskRepository(db.client);
  const repos = new JinnRepositories(db.client);
  const config = new ConfigStore(paths);
  config.ensureInitialized([]);
  for (const id of ["executor", "reviewer"]) config.upsertPartner({
    id, name: id, role: "worker", runtime: "pi-session", enabled: true, description: id, readOnlyWorkspace: id === "reviewer",
  }, id);
  await repos.upsertThread({ id: "thread", title: "Main", partnerId: "boss", goalId: null,
    workspacePath: cwd, workspacePaths: [cwd], piSessionPath: join(root, "thread.jsonl"),
    state: "idle", pinned: false, updatedAt: "now" });
  await repo.upsert({ id: "parent", title: "Parent", threadId: "thread" });
  await repo.upsert({ id: "child", title: "Research", parentTaskId: "parent", threadId: "thread", startMode: manual ? "manual" : "on_dependencies" });
  const actor = { kind: "system" as const, id: "host", displayName: "Host" };
  await repo.createCollaboration({ taskId: "child", phase: "plan", actor,
    operationId: "arrange", requestDigest: "arrange", payload: { schemaVersion: 1, fields: {} },
    roles: { schemaVersion: 1, registeredBy: actor, proposer: null, planner: null,
      executor: partnerSubjectOf("executor", "执行者", id => config.getPartner(id)),
      reviewer: partnerSubjectOf("reviewer", "验收者", id => config.getPartner(id)) },
    criteria: { schemaVersion: 1, items: [{ id: "criterion", text: "Check the result" }] } });
  const leases = new ResourceLeaseCoordinator(db.client);
  const blobs = new BlobStore(paths.blobsDir);
  const manager = new PartnerManager(paths, config, repos, { sessionFactory: {} as never },
    undefined, "test", undefined, undefined, undefined, undefined, repo, blobs);
  manager.setLeaseCoordinator(leases);
  const directives: Array<SessionDirective | undefined> = [];
  const adapter: PartnerRuntimeAdapter = {
    id: "pi-session", name: "test", description: "test",
    async probeGlobal() { return { available: true, detail: "ok" }; },
    async checkPartnerHealth() { return { ok: true, detail: "ok" }; },
    async run(job, _partner, _persona, _ctx, _cancel, _cancelled, _progress, directive) {
      directives.push(directive);
      const failure = decisions[0];
      if (job.partnerId === "executor" && (failure === "failed" || failure === "cancelled" || failure === "needs_user")) {
        decisions.shift();
        return { status: failure, summary: "execution interrupted", externalSessionId: null };
      }
      if (directive?.mode !== "isolated" && job.partnerId !== "reviewer") return { status: "completed", summary: "done",
        fullText: "A complete research report.", outputComplete: true, externalSessionId: "execution-session" };
      const card = (await repo.getCollaboration("child"))!;
      const verified = await new TaskService(repo).verifyCollaborationDelivery("child");
      if (!verified.ok) throw new Error("invalid delivery");
      const decision = decisions.shift() ?? "pass";
      const verdict = JSON.stringify({
        version: 1, taskId: "child", jobId: job.id, definitionVersion: card.definitionVersion,
        deliveryEventId: card.deliveryEventId, manifestSha256: verified.manifestSha256,
        items: [{ criterionId: "criterion", decision, reason: "Evidence checked", evidenceRefs: ["交付报告.md"] }],
      });
      return { status: "completed", summary: "reviewed", externalSessionId: null,
        fullText: decision === "invalid" ? "truncated" : verdict, outputComplete: decision !== "invalid" };
    },
  };
  manager.registerRuntime(adapter);
  const service = new TaskService(repo, undefined, undefined, undefined, undefined, blobs);
  const sendMessage = vi.fn(async (_input: IncomingMessage) => undefined);
  const makeCoordinator = () => new WorkflowCoordinator({ repo, service, partners: manager, leases,
    threads: repos, sessionHost: { sendMessage }, paths, bossPartnerId: "boss" });
  let coordinator = makeCoordinator();
  cleanup.push(() => coordinator.dispose());
  async function tick() {
    await coordinator.reconcile({ parentTaskId: "parent" });
    const card = await repo.getCollaboration("child");
    if (card?.activeJobId) {
      const job = await manager.waitJob(card.activeJobId);
      if (!job) throw new Error("missing job");
      await service.reconcileCollaborationJobFinished(job);
    }
  }
  function restart() { coordinator.dispose(); coordinator = makeCoordinator(); }
  return { repo, repos, service, manager, config, leases, directives, tick, restart, sendMessage, db, root,
    get coordinator() { return coordinator; } };
}

it("unlocks a staged partner card through the trigger without waking the main thread", async () => {
  const h = await setup(["pass"]);
  h.coordinator.dispose();
  await h.repo.upsert({ id: "parent", status: "running" });
  const parent = (await h.repo.get("parent"))!;
  const stages = await h.service.updateTaskFlowStages({ taskId: parent.id, expectedFlowVersion: parent.flowVersion,
    operation: { kind: "add_stage", label: "Build" } });
  await h.service.moveTaskToStage({ taskId: "child", expectedFlowVersion: stages.flowVersion,
    toStepId: stages.stages.items[0]!.id });
  const wake = vi.fn(async () => undefined);
  let coordinator: WorkflowCoordinator;
  const notifications = new NotificationService(join(h.root, "notifications.json"));
  const delivery = new StageUnlockDelivery({ tasks: h.repo, notifications, wake,
    reconcileWorkflow: () => coordinator.reconcile() });
  const drain = new StageUnlockDrain({ reconcileWorkflow: () => coordinator.reconcile() });
  coordinator = new WorkflowCoordinator({ repo: h.repo, service: h.service, partners: h.manager, leases: h.leases,
    threads: h.repos, sessionHost: { sendMessage: h.sendMessage }, paths: {
      homeDir: tmpdir(), sessionsDir: tmpdir(),
    }, bossPartnerId: "boss", deliverPendingStages: id => delivery.deliverPending(id).then(() => undefined) });
  try {
    await Promise.all([drain.drainNow(), coordinator.reconcile(), coordinator.reconcile({ taskId: "child" })]);
    expect((await h.repo.getNodeExecutionSnapshot("child"))?.stageUnlocked).toBe(true);
    const jobId = (await h.repo.getCollaboration("child"))?.activeJobId;
    expect(jobId).toBeTruthy();
    if (jobId) await h.manager.waitJob(jobId);
    expect(h.directives.map(d => d?.mode)).toEqual(["fresh"]);
    expect(wake).not.toHaveBeenCalled();
    expect(h.sendMessage).not.toHaveBeenCalled();
  } finally { coordinator.dispose(); }
});

it("keeps ordinary tasks on the existing conversation path through the coordinator", async () => {
  const h = await setup([]);
  h.coordinator.dispose();
  await h.repo.upsert({ id: "plain", title: "Ordinary task", threadId: "thread", startMode: "immediate" });
  const acceptMessage = vi.fn(async () => ({ kind: "started" as const, outcome: Promise.resolve({ status: "completed" }) }));
  let coordinator: WorkflowCoordinator;
  const drain = new TaskTriggerDrain({ tasks: h.repo, repos: h.repos,
    sessionHost: { acceptMessage } as never, defaultWorkspacePath: tmpdir(),
    notifications: { publish: () => null, hasGroupKey: () => false },
    reconcileWorkflow: () => coordinator.reconcile({ taskId: "plain" }) });
  coordinator = new WorkflowCoordinator({ repo: h.repo, service: h.service, partners: h.manager, leases: h.leases,
    threads: h.repos, sessionHost: { sendMessage: h.sendMessage }, paths: {
      homeDir: tmpdir(), sessionsDir: tmpdir(),
    }, bossPartnerId: "boss", dispatchPlainTask: id => drain.dispatchPlainTask(id) });
  try {
    await Promise.all([drain.drainNow(), coordinator.reconcile({ taskId: "plain" })]);
    await drain.whenIdle();
    expect(acceptMessage).toHaveBeenCalledTimes(1);
    expect((await h.repo.get("plain"))?.triggerState).toBe("triggered");
  } finally { drain.stop(); coordinator.dispose(); }
});

it("resumes across receipt and delivery checkpoints, limits invalid reviews and settles once", async () => {
  const h = await setup(["invalid", "pass"]);
  await h.tick();
  expect((await h.repo.getCollaboration("child"))?.phase).toBe("execute");
  h.restart();
  await h.tick();
  await h.tick();
  expect((await h.repo.getCollaboration("child"))?.phase).toBe("review");
  h.restart();
  await h.tick();
  await h.tick();
  expect((await h.repo.get("child"))?.status).toBe("done");
  expect(h.directives.map(d => d?.mode)).toEqual(["fresh", "isolated", "isolated"]);
  await h.coordinator.reconcile();
  const events = (await h.repo.listCollaborationEventsAscending("child")).items;
  expect(events.filter(e => e.kind === "delivery")).toHaveLength(1);
  expect(events.filter(e => e.kind === "verdict")).toHaveLength(1);
  expect(events.filter(e => e.kind === "close")).toHaveLength(1);
});

it("returns rejected work to the executor with a resume directive", async () => {
  const h = await setup(["reject", "pass"]);
  for (let i = 0; i < 5; i++) await h.tick();
  expect((await h.repo.get("child"))?.status).toBe("done");
  expect(h.directives.map(d => d?.mode)).toEqual(["fresh", "isolated", "resume", "isolated"]);
});

it("stops after two invalid reviews without consuming an execution rework", async () => {
  const h = await setup(["invalid", "invalid", "pass"]);
  for (let i = 0; i < 6; i++) await h.tick();
  expect((await h.repo.getCollaboration("child"))?.hold).toBe("input");
  expect(h.directives.map(d => d?.mode)).toEqual(["fresh", "isolated", "isolated"]);
  expect((await h.repo.getNodeExecutionSnapshot("child"))?.reviewAttemptsForCurrentDelivery).toBe(2);
  expect(h.sendMessage).toHaveBeenCalledTimes(1);
  const threadId = h.sendMessage.mock.calls[0]?.[0]?.threadId;
  expect((await h.repos.getThread(threadId!))?.systemKind).toBe("workflow_arbitration");
});

it("re-reads the parent after a settle CAS conflict", async () => {
  const h = await setup(["pass"]);
  const settle = h.service.settleCollaboration.bind(h.service);
  const spy = vi.spyOn(h.service, "settleCollaboration")
    .mockRejectedValueOnce(new Error("父任务流程版本已变化"))
    .mockImplementation(settle);
  await h.tick();
  await h.tick();
  await h.tick();
  expect(spy).toHaveBeenCalledTimes(2);
  expect((await h.repo.get("child"))?.status).toBe("done");
});

it("holds a root task instead of automatically closing the entire workflow", async () => {
  const h = await setup(["pass"]);
  await h.tick();
  await h.tick();
  await h.repo.upsert({ id: "grandchild", title: "Child work" });
  await h.db.client.execute("UPDATE tasks SET parent_task_id = 'child' WHERE id = 'grandchild'");
  await h.coordinator.reconcile({ taskId: "child" });
  expect((await h.repo.getCollaboration("child"))?.hold).toBe("input");
  expect((await h.repo.get("child"))?.status).not.toBe("done");
});

it("stops a cross-stage reopen when a downstream job cannot confirm exit", async () => {
  const h = await setup([]);
  await h.repo.upsert({ id: "down", title: "Downstream", parentTaskId: "parent", startMode: "on_dependencies" });
  await h.repo.setDependencies("down", ["child"]);
  const actor = { kind: "system" as const, id: "host", displayName: "Host" };
  await h.repo.createCollaboration({ taskId: "down", phase: "plan", actor,
    operationId: "arrange-down", requestDigest: "arrange-down", payload: { schemaVersion: 1, fields: {} },
    roles: { schemaVersion: 1, registeredBy: actor, proposer: null, planner: null,
      executor: { kind: "partner", id: "executor", displayName: "Executor" }, reviewer: null },
    criteria: { schemaVersion: 1, items: [] } });
  // Model an in-flight downstream job without starting an external process.
  await h.service.startCollaboration({ taskId: "down", actor, operationId: "start-down",
    requestDigest: "start-down", payload: { schemaVersion: 1, fields: {} } });
  const card = (await h.repo.getCollaboration("down"))!;
  const dispatch = await h.repo.beginCollaborationDelegation({ taskId: "down", jobId: "stuck",
    job: { parentThreadId: "thread", partnerId: "executor", runtime: "pi-session", prompt: "work", cwd: "/" },
    expectedRevision: card.revision, actor, operationId: "dispatch-down", requestDigest: "dispatch-down",
    payload: { schemaVersion: 1, fields: {} } });
  expect(dispatch.outcome).toBe("appended");
  vi.spyOn(h.manager, "cancelAndWait").mockResolvedValue({ status: "reconcile_required", reason: "timeout" });
  const result = await h.coordinator.reopenUpstream({ parentTaskId: "parent", targetTaskIds: ["child"],
    operationId: "reopen-test", feedback: "Fix upstream", evidenceRefs: ["task:down"] });
  expect(result.status).toBe("reconcile");
  expect((await h.repo.getCollaboration("down"))?.hold).toBe("reconcile");
  expect((await h.repo.getCollaboration("child"))?.definitionVersion).toBe(1);
});

it("confirms cancellation only after the job exits and its lease is released", async () => {
  const h = await setup([]);
  let entered!: () => void;
  const ready = new Promise<void>(resolve => { entered = resolve; });
  const adapter: PartnerRuntimeAdapter = {
    id: "pi-session", name: "controlled", description: "controlled",
    async probeGlobal() { return { available: true, detail: "ok" }; },
    async checkPartnerHealth() { return { ok: true, detail: "ok" }; },
    async run(_job, _partner, _persona, _ctx, registerCancel) {
      await new Promise<void>(resolve => { registerCancel(resolve); entered(); });
      return { status: "cancelled", summary: "cancelled", externalSessionId: null, cleanupConfirmed: true };
    },
  };
  h.manager.registerRuntime(adapter);
  await h.coordinator.reconcile({ parentTaskId: "parent" });
  await ready;
  const jobId = (await h.repo.getCollaboration("child"))!.activeJobId!;
  expect(await h.manager.cancelAndWait(jobId)).toEqual({ status: "confirmed_exited", leaseReleased: true });
  expect((await h.leases.listActiveLeases()).filter(lease => lease.ownerId === jobId)).toEqual([]);
});

it("requires reconciliation when cancellation times out or the remote handle is missing", async () => {
  const h = await setup([]);
  let entered!: () => void;
  let unblock!: () => void;
  const ready = new Promise<void>(resolve => { entered = resolve; });
  const adapter: PartnerRuntimeAdapter = {
    id: "pi-session", name: "stuck", description: "stuck",
    async probeGlobal() { return { available: true, detail: "ok" }; },
    async checkPartnerHealth() { return { ok: true, detail: "ok" }; },
    async run(_job, _partner, _persona, _ctx, registerCancel) {
      await new Promise<void>(resolve => { unblock = resolve; registerCancel(() => undefined); entered(); });
      return { status: "cancelled", summary: "unknown", externalSessionId: "remote", cleanupConfirmed: false };
    },
  };
  h.manager.registerRuntime(adapter);
  await h.coordinator.reconcile({ parentTaskId: "parent" });
  await ready;
  const jobId = (await h.repo.getCollaboration("child"))!.activeJobId!;
  expect((await h.manager.cancelAndWait(jobId, { timeoutMs: 5 })).status).toBe("reconcile_required");
  unblock();
  await h.manager.waitJob(jobId);
  expect((await h.manager.cancelAndWait(jobId)).status).toBe("reconcile_required");
  expect((await h.leases.listActiveLeases()).some(lease => lease.ownerId === jobId && lease.state === "reconcile_required")).toBe(true);
});

it("reopens upstream and resets all dependent cards, preserving feedback and limiting repeats", async () => {
  const h = await setup([]);
  const actor = { kind: "system" as const, id: "host", displayName: "Host" };
  await h.service.startCollaboration({ taskId: "child", actor, operationId: "start-child",
    requestDigest: "start-child", payload: { schemaVersion: 1, fields: {} } });
  await h.repo.upsert({ id: "down", title: "Down", parentTaskId: "parent", startMode: "on_dependencies" });
  await h.repo.upsert({ id: "tail", title: "Tail", startMode: "on_dependencies" });
  await h.repo.setDependencies("down", ["child"]);
  await h.repo.setDependencies("tail", ["down"]);
  for (const id of ["down", "tail"]) {
    await h.repo.createCollaboration({ taskId: id, phase: "plan", actor,
      operationId: "arrange-" + id, requestDigest: "arrange-" + id, payload: { schemaVersion: 1, fields: {} },
      roles: { schemaVersion: 1, registeredBy: actor, proposer: null, planner: null,
        executor: { kind: "partner", id: "executor", displayName: "Executor" }, reviewer: null },
      criteria: { schemaVersion: 1, items: [] } });
  }
  await h.db.client.execute("UPDATE tasks SET status = 'done', completion_note = 'old' WHERE id IN ('child', 'down', 'tail')");
  vi.spyOn(h.coordinator, "reconcile").mockResolvedValue();
  for (const operationId of ["first", "second"]) {
    const result = await h.coordinator.reopenUpstream({ parentTaskId: "parent", targetTaskIds: ["child"],
      operationId, feedback: "Fix upstream", evidenceRefs: ["task:down"] });
    expect(result.status).toBe("reopened");
  }
  expect((await h.coordinator.reopenUpstream({ parentTaskId: "parent", targetTaskIds: ["child"],
    operationId: "first", feedback: "Fix upstream", evidenceRefs: ["task:down"] })).status).toBe("reopened");
  await expect(h.coordinator.reopenUpstream({ parentTaskId: "parent", targetTaskIds: ["child"],
    operationId: "first", feedback: "Different", evidenceRefs: [] })).rejects.toThrow("内容已变化");
  expect((await h.repo.getNodeExecutionSnapshot("child"))?.reopenFeedback).toEqual({
    feedback: "Fix upstream", evidenceRefs: ["task:down"],
  });
  for (const id of ["down", "tail"]) {
    expect(await h.repo.get(id)).toMatchObject({ status: "pending", triggerState: "waiting_deps", completionNote: null });
    expect(await h.repo.getCollaboration(id)).toMatchObject({ hold: "none", definitionVersion: 3 });
  }
  const limited = await h.coordinator.reopenUpstream({ parentTaskId: "parent", targetTaskIds: ["child"],
    operationId: "third", feedback: "Fix again", evidenceRefs: [] });
  expect(limited.status).toBe("input");
  expect((await h.repo.getCollaboration("child"))?.hold).toBe("input");
});

it("marks an execution receipt consumed after reject and resumes the next attempt", async () => {
  const h = await setup(["reject", "pass"]);
  await h.tick();
  expect((await h.repo.getNodeExecutionSnapshot("child"))?.hasUnprocessedExecuteReceipt).toBe(true);
  await h.tick();
  const apply = h.service.applyCollaborationVerdict.bind(h.service);
  const consumed: boolean[] = [];
  vi.spyOn(h.service, "applyCollaborationVerdict").mockImplementation(async (...args) => {
    const result = await apply(...args);
    consumed.push((await h.repo.getNodeExecutionSnapshot("child"))!.hasUnprocessedExecuteReceipt);
    return result;
  });
  await h.tick();
  expect(consumed).toEqual([false]);
  expect(h.directives.map(d => d?.mode)).toEqual(["fresh", "isolated", "resume"]);
});

it("records and replays the canonical reopen operation key", async () => {
  const h = await setup([]);
  vi.spyOn(h.coordinator, "reconcile").mockResolvedValue();
  const request = { parentTaskId: "parent", targetTaskIds: ["child"], operationId: "one",
    feedback: "Fix", evidenceRefs: [] };
  const first = await h.coordinator.reopenUpstream(request);
  const event = await h.repo.findCollaborationEventByOperation("child", "wf:reopen:parent:one:reopen:child");
  expect(event).not.toBeNull();
  expect(await h.coordinator.reopenUpstream(request)).toEqual(first);
  expect((await h.repo.getCollaboration("child"))?.definitionVersion).toBe(2);
});

it("treats a clean terminal job with a session reference as not running", async () => {
  const h = await setup([]);
  await h.tick();
  const jobId = (await h.repo.getNodeExecutionSnapshot("child"))!.latestExecuteJob!.jobId;
  expect((await h.repos.getPartnerJob(jobId))?.externalSessionId).toBe("execution-session");
  expect(await h.manager.cancelAndWait(jobId)).toEqual({ status: "not_running" });
});

it("leaves a user-reviewed card available for manual acceptance without holding it", async () => {
  const h = await setup(["pass"]);
  await h.tick();
  await h.tick();
  const snap = (await h.repo.getNodeExecutionSnapshot("child"))!;
  const { CardRunner } = await import("../src/main/workflow/cardRunner");
  const runner = new CardRunner({ repo: h.repo, service: h.service, partners: h.manager,
    resolveContext: async () => { throw new Error("unexpected dispatch"); } });
  const card = snap.card!;
  const userCard = { ...card, verdictEventId: "pass", roles: { ...card.roles,
    reviewer: { kind: "user" as const, id: "owner", displayName: "Owner" } } };
  expect(await runner.advance({ ...snap, card: userCard })).toBe(false);
  expect((await h.repo.getCollaboration("child"))?.hold).toBe("none");
});

async function userRequest(h: Awaited<ReturnType<typeof setup>>) {
  return { taskId: "child", expectedRevision: (await h.repo.getCollaboration("child"))!.revision, operationId: "user-action" };
}

it("starts manual collaboration durably and dispatches exactly once after restart", async () => {
  const h = await setup([], true);
  await h.service.startCollaborationByUser(await userRequest(h));
  h.restart();
  await h.tick();
  expect(h.directives).toEqual([{ mode: "fresh" }]);
});

it.each(["failed", "cancelled", "needs_user"] as const)("resumes %s execution only on explicit user action", async status => {
  const h = await setup([status]);
  await h.tick();
  await h.tick();
  expect(h.directives).toHaveLength(1);
  await h.service.resumeCollaborationByUser(await userRequest(h));
  await h.tick();
  expect(h.directives).toHaveLength(2);
  expect(await h.repo.get("child")).toMatchObject({ status: "pending", blockedReason: null });
});

it("does not consume a missing-evidence receipt again on resume", async () => {
  const h = await setup(["missing"]);
  await h.tick();
  await h.tick();
  await h.tick();
  expect((await h.repo.getCollaboration("child"))?.hold).toBe("input");
  await h.service.resumeCollaborationByUser(await userRequest(h));
  vi.spyOn(h.service, "applyCollaborationVerdict").mockRejectedValue(new Error("replayed consumed verdict"));
  await h.tick();
  expect(h.directives).toHaveLength(3);
  expect(h.directives.at(-1)?.mode).toBe("resume");
});

it("returns changed review criteria to execution without accepting an older review", async () => {
  const h = await setup([]);
  await h.tick();
  await h.tick();
  await h.service.changeCollaborationByUser({ ...await userRequest(h), criteria: [{ id: "new", text: "Recheck" }] });
  await h.tick();
  expect(h.directives.map(d => d?.mode)).toEqual(["fresh", "isolated", "fresh"]);
});

it("rejects an interleaved user change at the final write", async () => {
  const h = await setup([]);
  const request = await userRequest(h);
  const original = h.service.changeCollaborationDefinition.bind(h.service);
  vi.spyOn(h.service, "changeCollaborationDefinition").mockImplementationOnce(async input => {
    await h.service.changeCollaborationByUser({ ...request, operationId: "other", title: "Other" });
    return original(input);
  });
  await expect(h.service.changeCollaborationByUser({ ...request, title: "Stale" })).rejects.toThrow();
  expect((await h.repo.get("child"))?.title).toBe("Other");
});

it.each([false, true])("enforces isolated review from the card even without caller directive, restart=%s", async restart => {
  const h = await setup([]);
  await h.tick();
  const delegate = h.manager.delegateCollaborationTask.bind(h.manager);
  vi.spyOn(h.manager, "delegateCollaborationTask").mockImplementationOnce(input => delegate({ ...input, sessionDirective: undefined }));
  if (restart) vi.spyOn(h.repos, "claimQueuedPartnerJob").mockResolvedValueOnce(false);
  await h.coordinator.reconcile({ taskId: "child" });
  const id = (await h.repo.getCollaboration("child"))!.activeJobId!;
  if (restart) await h.manager.reconcileStaleJobsOnStartup();
  await h.manager.waitJob(id);
  expect(h.directives.at(-1)).toEqual({ mode: "isolated" });
});

it("rejects a changed source before registering a job", async () => {
  const h = await setup([]);
  const executor = h.config.getPartner("executor")!;
  await h.service.reassignCollaborationByUser({ ...await userRequest(h),
    executor: { kind: "partner", id: executor.id, displayName: executor.name, sourceFingerprint: "old-source" } });
  await h.tick();
  expect(await h.repo.getCollaboration("child")).toMatchObject({ hold: "input", holdReason: expect.stringContaining("来源") });
  expect(h.directives).toHaveLength(0);
});

it("retains a manual wake when the coordinator binds a conversation and retries", async () => {
  const h = await setup(["failed"], true);
  await h.service.startCollaborationByUser(await userRequest(h));
  await h.repo.upsert({ id: "child", threadId: "thread" });
  await h.tick();
  expect(h.directives).toHaveLength(1);
  await h.service.resumeCollaborationByUser({ ...await userRequest(h), operationId: "retry" });
  await h.tick();
  expect(h.directives).toHaveLength(2);
});

it("does not override a separate blocker that mentions the failed job", async () => {
  const h = await setup(["failed"]);
  await h.tick();
  const jobId = (await h.repo.getNodeExecutionSnapshot("child"))!.latestExecuteJob!.jobId;
  const blockedReason = "Manual intervention required for " + jobId;
  await h.repo.upsert({ id: "child", blockedReason, status: "blocked" });
  await h.service.resumeCollaborationByUser(await userRequest(h));
  await h.tick();
  expect(await h.repo.get("child")).toMatchObject({ status: "blocked", blockedReason });
  expect(h.directives).toHaveLength(1);
});

it("stops a parent scan when a replay reports progress without a new revision", async () => {
  const h = await setup([]);
  const { CardRunner } = await import("../src/main/workflow/cardRunner");
  const advance = vi.spyOn(CardRunner.prototype, "advance").mockImplementation(async () => {
    if (advance.mock.calls.length > 2) throw new Error("unbounded replay");
    return true;
  });
  try {
    await h.tick();
    expect(advance).toHaveBeenCalledTimes(1);
  } finally {
    advance.mockRestore();
  }
});

it("does not run a queued job under a different configuration after registration", async () => {
  const h = await setup([]);
  vi.spyOn(h.repos, "claimQueuedPartnerJob").mockResolvedValueOnce(false);
  await h.coordinator.reconcile({ taskId: "child" });
  const id = (await h.repo.getCollaboration("child"))!.activeJobId!;
  h.config.upsertPartner({ ...h.config.getPartner("executor")!, readOnlyWorkspace: true });
  await h.manager.reconcileStaleJobsOnStartup();
  await h.manager.waitJob(id);
  expect(h.directives).toHaveLength(0);
  expect((await h.repos.getPartnerJob(id))?.status).toBe("failed");
});

it.each(["executor", "reviewer"] as const)("dispatches the replacement %s after review began", async role => {
  const h = await setup([]);
  await h.tick();
  await h.tick();
  h.config.upsertPartner({ ...h.config.getPartner(role)!, id: "replacement" });
  await h.service.reassignCollaborationByUser({ ...await userRequest(h),
    [role]: partnerSubjectOf("replacement", role === "executor" ? "执行者" : "验收者", id => h.config.getPartner(id)) });
  await h.coordinator.reconcile({ taskId: "child" });
  const job = (await h.repo.getCollaboration("child"))!.activeJobId;
  expect(job).toBeTruthy();
  expect((await h.manager.waitJob(job!))?.partnerId).toBe("replacement");
});

it("cannot reuse a completed receipt or session under another grant for the same partner", async () => {
  const h = await setup([]);
  await h.tick();
  const partner = h.config.upsertPartner({ ...h.config.getPartner("executor")!, allowMcp: false });
  await h.service.reassignCollaborationByUser({ ...await userRequest(h),
    executor: partnerSubjectOf("executor", "执行者", () => partner) });
  expect(await h.repo.getNodeExecutionSnapshot("child")).toMatchObject({
    hasUnprocessedExecuteReceipt: false, resumableSessionRef: null,
  });
});

it("binds actual permissions and refuses unsupported reviewers at arrangement", () => {
  const base = { id: "worker", name: "Worker", runtime: "pi-session", enabled: true };
  for (const change of [{ allowMcp: false }, { allowedTools: ["read"] }, { workerReadGrants: [] },
    { acpMode: "auto" }, { acpSignInPaths: ["auth"] }]) {
    expect(partnerFingerprint({ ...base, ...change })).not.toEqual(partnerFingerprint(base));
  }
  expect(() => partnerSubjectOf("worker", "验收者", () => ({ ...base, runtime: "cli" }))).toThrow(/隔离/);
});

it("keeps the two-attempt ceiling on the same delivery across reviewer changes", async () => {
  const h = await setup(["invalid", "invalid"]);
  await h.tick();
  await h.tick();
  h.config.upsertPartner({ ...h.config.getPartner("reviewer")!, id: "other" });
  await h.service.reassignCollaborationByUser({ ...await userRequest(h),
    reviewer: partnerSubjectOf("other", "验收者", id => h.config.getPartner(id)) });
  await h.tick();
  await h.tick();
  expect((await h.repo.getCollaboration("child"))?.hold).toBe("input");
  expect(h.directives).toHaveLength(3);
});

it.each(["absent", "unscoped"])("requires confirmation of an %s legacy permission binding before launch", async kind => {
  const h = await setup([]);
  const partner = h.config.getPartner("executor")!;
  const source = partnerFingerprint(partner).split(":")[0]!;
  await h.service.reassignCollaborationByUser({ ...await userRequest(h), executor: {
    kind: "partner", id: partner.id, displayName: partner.name,
    ...(kind === "unscoped" ? { sourceFingerprint: source } : {}),
  } });
  await h.tick();
  expect(h.directives).toHaveLength(0);
  expect((await h.repo.getCollaboration("child"))?.hold).toBe("input");
});
