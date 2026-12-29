import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { openJinnDatabase } from "../src/main/storage/database";
import { JinnRepositories } from "../src/main/storage/repositories";
import { TaskRepository } from "../src/main/storage/taskRepository";
import { TaskService } from "../src/main/domain/taskService";
import { ResourceLeaseCoordinator } from "../src/main/domain/resourceLeaseCoordinator";
import { WorkflowCoordinator, isNodeDispatchReady } from "../src/main/workflow/flowCoordinator";
import type { PartnerManager } from "../src/main/partners/partnerManager";
import type { PiSessionHost } from "../src/main/pi/sessionHost";

it("coalesces overlapping global scans and repeats once for changes during a scan", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jinn-scan-flight-"));
  const db = await openJinnDatabase(join(dir, "db.sqlite"));
  try {
    const repo = new TaskRepository(db.client);
    let unblock!: () => void;
    const gate = new Promise<void>(resolve => { unblock = resolve; });
    const promote = vi.spyOn(repo, "promoteSatisfiedWaitingTasks").mockImplementationOnce(async () => {
      await gate;
      return 0;
    });
    const coordinator = new WorkflowCoordinator({ repo, service: new TaskService(repo),
      partners: {} as PartnerManager, leases: new ResourceLeaseCoordinator(db.client),
      threads: new JinnRepositories(db.client), sessionHost: {} as PiSessionHost,
      paths: { homeDir: dir, sessionsDir: dir }, bossPartnerId: "boss" });
    try {
      const first = coordinator.reconcile();
      const second = coordinator.reconcile();
      const third = coordinator.reconcile();
      expect(promote).toHaveBeenCalledTimes(1);
      unblock();
      await Promise.all([first, second, third]);
      expect(promote).toHaveBeenCalledTimes(2);
    } finally { unblock(); coordinator.dispose(); }
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

it("scans unstarted collaboration cards and treats them as ready", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jinn-seams-"));
  const db = await openJinnDatabase(join(dir, "db.sqlite"));
  try {
    const tasks = new TaskRepository(db.client);
    await tasks.upsert({ id: "parent", title: "Parent" });
    await tasks.upsert({ id: "child", title: "Child", parentTaskId: "parent", startMode: "on_dependencies" });
    const actor = { kind: "partner", id: "worker", displayName: "Worker" };
    await db.client.execute({
      sql: `INSERT INTO task_collaboration (task_id, revision, definition_version, phase, hold, roles_json, criteria_json, created_at, updated_at)
        VALUES ('child', 1, 1, 'plan', 'none', ?, ?, 'now', 'now')`,
      args: [JSON.stringify({ schemaVersion: 1, registeredBy: actor, executor: actor, reviewer: null, planner: null, proposer: null }),
        JSON.stringify({ schemaVersion: 1, items: [] })],
    });
    expect((await tasks.listWorkflowReconcileCandidates()).map(t => t.id)).toContain("child");
    const snap = await tasks.getNodeExecutionSnapshot("child");
    expect(snap && isNodeDispatchReady(snap)).toBe(true);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

it("notifies only after a lease is released", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jinn-lease-listener-"));
  const db = await openJinnDatabase(join(dir, "db.sqlite"));
  try {
    const leases = new ResourceLeaseCoordinator(db.client);
    const seen: string[] = [];
    const unsubscribe = leases.onLeaseReleased(lease => seen.push(lease.leaseToken));
    expect(typeof unsubscribe).toBe("function");
    const acquired = await leases.acquire({ resourcePath: dir, mode: "exclusive_write", ownerKind: "collaboration_job", ownerId: "job" });
    expect(acquired.lease).not.toBeNull();
    expect(seen).toEqual([]);
    const lease = acquired.lease!;
    const owner = { leaseToken: lease.leaseToken, ownerKind: lease.ownerKind, ownerId: lease.ownerId };
    expect(await leases.releaseAfterCleanup(owner, true)).toBe("released");
    expect(seen).toEqual([lease.leaseToken]);
    await leases.releaseAfterCleanup(owner, true);
    expect(seen).toEqual([lease.leaseToken]);
    unsubscribe();
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

it("never falls back to Jinn homeDir as partner cwd when task has no bound workspace", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jinn-nocwd-"));
  const homeDir = join(dir, ".jinn");
  const db = await openJinnDatabase(join(dir, "db.sqlite"));
  try {
    const repos = new JinnRepositories(db.client);
    const tasks = new TaskRepository(db.client);
    const service = new TaskService(tasks);
    const leases = new ResourceLeaseCoordinator(db.client);
    await repos.upsertThread({ id: "thr-1", title: "Main", partnerId: "boss", goalId: null, workspacePath: null,
      workspacePaths: [], piSessionPath: "thr-1.jsonl", state: "idle", pinned: false, updatedAt: "now" });
    await tasks.upsert({ id: "t-1", title: "调研报告", threadId: "thr-1", startMode: "immediate" });
    await service.arrangeCollaboration({
      taskId: "t-1", proposer: null, registeredBy: { kind: "agent", id: "boss", displayName: "Boss" },
      planner: null, executor: { kind: "partner", id: "p-exec", displayName: "Exec" }, reviewer: null,
      criteria: { schemaVersion: 1, items: [{ id: "c1", text: "完成" }] },
      operationId: "arr-1", requestDigest: "d-1", payload: { schemaVersion: 1, fields: {} },
    });
    const observedCwds: Array<string | undefined> = [];
    const partners = {
      delegateCollaborationTask: async (input: { readonly cwd?: string; readonly jobId: string; readonly taskId: string }) => {
        observedCwds.push(input.cwd);
        await db.client.execute({
          sql: "UPDATE task_collaboration SET active_job_id = ? WHERE task_id = ?",
          args: [input.jobId, input.taskId],
        });
        return { job: { id: input.jobId }, started: true };
      },
    } as unknown as PartnerManager;
    const sessionHost = { sendMessage: async () => undefined } as unknown as PiSessionHost;
    const coordinator = new WorkflowCoordinator({
      repo: tasks, service, partners, leases, threads: repos, sessionHost,
      paths: { homeDir, sessionsDir: join(homeDir, "sessions") }, bossPartnerId: "boss",
    });
    try {
      await coordinator.reconcile({ taskId: "t-1" });
    } finally {
      coordinator.dispose();
    }
    expect(observedCwds).toEqual([undefined]);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});
