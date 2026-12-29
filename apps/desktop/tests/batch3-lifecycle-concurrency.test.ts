import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { expectLog } from "./helpers/strictLogs";
import { AcpStartGate, PoolAdmissionGate } from "../src/main/domain/admissionGates";
import { ResourceLeaseCoordinator } from "../src/main/domain/resourceLeaseCoordinator";
import { SessionOpQueue } from "../src/main/domain/sessionOpQueue";
import { isProcessGroupAlive, killProcessGroupAndWait } from "../src/main/partners/partnerCliRunner";
import { PartnerManager } from "../src/main/partners/partnerManager";
import type { PartnerRuntimeAdapter } from "../src/main/partners/runtimeRegistry";
import { permissionPolicyFilePath, setConversationPermissionPreset, updatePermissionPolicy } from "../src/main/safety/permissionPolicy";
import { ConfigStore } from "../src/main/storage/configStore";
import { openJinnDatabase } from "../src/main/storage/database";
import { resolveJinnPaths } from "../src/main/storage/paths";
import { JinnRepositories } from "../src/main/storage/repositories";

const cleanupDirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("Batch 3 lifecycle & concurrency: process exit, SessionOpQueue, heartbeat loss, and PartnerManager cleanup", () => {
  it("confirms process group exit on SIGTERM and escalates to SIGKILL for stubborn processes + grandchildren", async () => {
    const polite = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      detached: true,
      stdio: "ignore",
    });
    const politeRes = await killProcessGroupAndWait(polite, { graceMs: 500, killWaitMs: 500 });
    expect(politeRes.confirmedExited).toBe(true);
    expect(politeRes.escalatedToSigkill).toBe(false);

    // Process ignores SIGTERM and spawns a grandchild in the same process group.
    const stubborn = spawn(
      process.execPath,
      [
        "-e",
        "process.on('SIGTERM', () => {}); const { spawn } = require('node:child_process'); spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }); setInterval(() => {}, 1000);",
      ],
      { detached: true, stdio: "ignore" },
    );
    await new Promise((r) => setTimeout(r, 120));
    const pid = stubborn.pid!;
    expect(isProcessGroupAlive(pid)).toBe(true);

    // Concurrent calls on the same child deduplicate cleanly and share the confirmed exit.
    const [resA, resB] = await Promise.all([
      killProcessGroupAndWait(stubborn, { graceMs: 150, killWaitMs: 1_000 }),
      killProcessGroupAndWait(stubborn, { graceMs: 150, killWaitMs: 1_000 }),
    ]);
    expect(resA.confirmedExited).toBe(true);
    expect(resA.escalatedToSigkill).toBe(true);
    expect(resB).toEqual(resA);
    expect(isProcessGroupAlive(pid)).toBe(false);
  });

  it("SessionOpQueue serializes same externalSessionId, runs distinct sessions in parallel, honors abort/timeout, and evicts idle lanes", async () => {
    const queue = new SessionOpQueue();
    const events: string[] = [];

    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => {
      releaseFirst = r;
    });

    const p1 = queue.enqueue("ext-sess-A", async () => {
      events.push("A1:start");
      await firstGate;
      events.push("A1:end");
      return "A1";
    });
    const p2 = queue.enqueue("ext-sess-A", async () => {
      events.push("A2:start");
      return "A2";
    });

    // Distinct session must not wait for ext-sess-A.
    const pOther = queue.enqueue("ext-sess-B", async () => {
      events.push("B1:run");
      return "B1";
    });
    expect(await pOther).toBe("B1");
    expect(events).toEqual(["A1:start", "B1:run"]);
    expect(queue.pendingCount("ext-sess-A")).toBe(1);

    // Aborted queued operation rejects immediately without blocking subsequent operations.
    const ac = new AbortController();
    const pAborted = queue.enqueue("ext-sess-A", async () => {
      events.push("A-aborted:should-not-run");
      return "never";
    }, { signal: ac.signal });
    ac.abort();
    await expect(pAborted).rejects.toThrow(/已取消/);

    // Timed-out queued operation rejects cleanly.
    const pTimeout = queue.enqueue("ext-sess-A", async () => "never", { timeoutMs: 25 });
    await expect(pTimeout).rejects.toThrow(/超时/);

    releaseFirst();
    expect(await p1).toBe("A1");
    expect(await p2).toBe("A2");
    expect(events).toEqual(["A1:start", "B1:run", "A1:end", "A2:start"]);
    expect(queue.activeSessionCount()).toBe(0);
  });

  it("extends lease expiresAt via heartbeat and invokes onLost when lease ownership transitions away", async () => {
    const db = await openJinnDatabase(":memory:");
    try {
      let currentMs = Date.parse("2026-12-25T00:00:00.000Z");
      const coord = new ResourceLeaseCoordinator(db.client, () => new Date(currentMs));
      const acquired = await coord.acquire({
        resourcePath: "/tmp/hb-workspace",
        mode: "exclusive_write",
        ownerKind: "partner_job",
        ownerId: "job-hb-1",
        ttlMs: 10_000,
      });
      expect(acquired.outcome).toBe("acquired");
      const lease = acquired.lease!;
      const initialExpiry = Date.parse(lease.expiresAt);

      currentMs += 5_000;
      const renewed = await coord.heartbeat(
        { leaseToken: lease.leaseToken, ownerKind: lease.ownerKind, ownerId: lease.ownerId },
        20_000,
      );
      expect(renewed).toBe(true);
      const updated = await coord.getLease(lease.leaseToken);
      expect(Date.parse(updated!.expiresAt)).toBeGreaterThan(initialExpiry);

      // Force lease out of 'held' and verify startHeartbeat fires onLost and stops cleanly.
      await coord.markReconcileRequired(
        { leaseToken: lease.leaseToken, ownerKind: lease.ownerKind, ownerId: lease.ownerId },
        "simulated-loss",
      );
      let lostCount = 0;
      const lostPromise = new Promise<void>((resolve) => {
        const stop = coord.startHeartbeat(
          { leaseToken: lease.leaseToken, ownerKind: lease.ownerKind, ownerId: lease.ownerId },
          {
            intervalMs: 500,
            ttlMs: 2_000,
            onLost: () => {
              lostCount += 1;
              stop();
              resolve();
            },
          },
        );
      });
      await lostPromise;
      expect(lostCount).toBe(1);
    } finally {
      db.close();
    }
  });

  it("PartnerManager releases PoolAdmissionGate permits and workspace leases across success, failure, and unconfirmed cleanup", async () => {
    const root = tempDir("jinn-b3-pm-");
    const paths = resolveJinnPaths({ homeDir: join(root, "home"), userDataDir: join(root, "ud") });
    const workspaces = Array.from({ length: 6 }, (_, i) => {
      const dir = join(root, `ws-${i}`);
      mkdirSync(dir, { recursive: true });
      return dir;
    });
    const configStore = new ConfigStore(paths);
    configStore.ensureInitialized([]);
    const db = await openJinnDatabase(":memory:");
    const policyPath = permissionPolicyFilePath(paths.homeDir);
    updatePermissionPolicy(policyPath, { fileWriteAccess: { mode: "directories", roots: [] } });

    try {
      const repos = new JinnRepositories(db.client);
      await repos.upsertThread({
        id: "thr-b3",
        title: "并发回归对话",
        partnerId: "boss",
        goalId: null,
        workspacePath: null,
        workspacePaths: [],
        piSessionPath: join(paths.sessionsDir, "thr-b3.jsonl"),
        state: "idle",
        pinned: false,
        updatedAt: "2026-12-25T00:00:00.000Z",
      });
      setConversationPermissionPreset(policyPath, "thr-b3", "full");

      configStore.upsertPartner({
        id: "pool-worker",
        name: "池化伙伴",
        role: "worker",
        runtime: "cli",
        description: "pooled test worker",
        resourcePoolId: "sub-pool-1",
        enabled: true,
      });

      const manager = new PartnerManager(
        paths,
        configStore,
        repos,
        { sessionFactory: {} as never },
        undefined,
        "2.0.0",
      );
      const leases = new ResourceLeaseCoordinator(db.client);
      const poolGate = new PoolAdmissionGate(2);
      const acpStartGate = new AcpStartGate(2);
      const sessionQueue = new SessionOpQueue();
      manager.setLeaseCoordinator(leases);
      manager.setAdmissionGates(poolGate, acpStartGate);
      manager.setSessionOpQueue(sessionQueue);

      let mode: "ok" | "throw" | "unconfirmed" = "ok";
      const fakeCli: PartnerRuntimeAdapter = {
        id: "cli",
        name: "Fake CLI",
        description: "fake",
        async probeGlobal() {
          return { available: true, detail: "ok" };
        },
        async checkPartnerHealth() {
          return { ok: true, detail: "ok" };
        },
        async run(_job) {
          await new Promise((r) => setTimeout(r, 15));
          if (mode === "throw") throw new Error("boom in adapter");
          if (mode === "unconfirmed") {
            return {
              status: "cancelled",
              summary: "unconfirmed exit",
              externalSessionId: null,
              cleanupConfirmed: false,
            };
          }
          return { status: "completed", summary: "done", externalSessionId: null, outputComplete: true };
        },
      };
      manager.registerRuntime(fakeCli);

      // 1. Run 6 concurrent jobs on a pool of capacity 2 — proves poolPermit is always released (previously deadlocked after 2/4).
      const jobs = await Promise.all(
        workspaces.map((cwd, idx) =>
          manager.delegate({
            partnerId: "pool-worker",
            parentThreadId: "thr-b3",
            prompt: `task-${idx}`,
            cwd,
          }),
        ),
      );
      const settled = await Promise.all(jobs.map((j) => manager.waitJob(j.id)));
      expect(settled.every((j) => j?.status === "completed")).toBe(true);
      expect(poolGate.inflightCount("sub-pool-1")).toBe(0);
      expect(await leases.listActiveLeases()).toHaveLength(0);

      // 2. When adapter throws, BOTH poolPermit and workspace lease must be released so the same directory can run again.
      expectLog("failed before completion: boom in adapter");
      mode = "throw";
      const failingJob = await manager.delegate({
        partnerId: "pool-worker",
        parentThreadId: "thr-b3",
        prompt: "fail once",
        cwd: workspaces[0]!,
      });
      const failed = await manager.waitJob(failingJob.id);
      expect(failed?.status).toBe("failed");
      expect(poolGate.inflightCount("sub-pool-1")).toBe(0);
      expect(await leases.listActiveLeases()).toHaveLength(0);

      // Same directory succeeds immediately after failure.
      mode = "ok";
      const retryJob = await manager.delegate({
        partnerId: "pool-worker",
        parentThreadId: "thr-b3",
        prompt: "retry same dir",
        cwd: workspaces[0]!,
      });
      expect((await manager.waitJob(retryJob.id))?.status).toBe("completed");
      expect(await leases.listActiveLeases()).toHaveLength(0);

      // 3. When cleanupConfirmed is false, lease must enter reconcile_required (fail closed) and can be explicitly resolved.
      mode = "unconfirmed";
      const unconfirmedJob = await manager.delegate({
        partnerId: "pool-worker",
        parentThreadId: "thr-b3",
        prompt: "unconfirmed cleanup",
        cwd: workspaces[1]!,
      });
      await manager.waitJob(unconfirmedJob.id);
      expect(poolGate.inflightCount("sub-pool-1")).toBe(0);
      const activeAfterUnconfirmed = await leases.listActiveLeases();
      expect(activeAfterUnconfirmed).toHaveLength(1);
      expect(activeAfterUnconfirmed[0]?.state).toBe("reconcile_required");

      await leases.resolveReconciliation(activeAfterUnconfirmed[0]!.leaseToken, "release");
      expect(await leases.listActiveLeases()).toHaveLength(0);

      // 4. Startup recovery distinguishes dead in-process/reconciled leases from unknown running external sessions.
      const deadRhythmLease = await leases.acquire({
        resourcePath: workspaces[2]!,
        mode: "shared_read",
        ownerKind: "rhythm",
        ownerId: "rhythm-stale",
      });
      const localStaleJob = await repos.createPartnerJob({
        parentThreadId: "thr-b3",
        partnerId: "pool-worker",
        runtime: "pi-session",
        prompt: "local stale",
        cwd: workspaces[3]!,
        externalSessionId: null,
      });
      const deadLocalLease = await leases.acquire({
        resourcePath: workspaces[3]!,
        mode: "exclusive_write",
        ownerKind: "partner_job",
        ownerId: localStaleJob.id,
      });
      const remoteStaleJob = await repos.createPartnerJob({
        parentThreadId: "thr-b3",
        partnerId: "pool-worker",
        runtime: "acp",
        prompt: "remote stale",
        cwd: workspaces[4]!,
        externalSessionId: "ext-remote-1",
      });
      const remoteLease = await leases.acquire({
        resourcePath: workspaces[4]!,
        mode: "exclusive_write",
        ownerKind: "partner_job",
        ownerId: remoteStaleJob.id,
      });

      await manager.reconcileStaleJobsOnStartup();
      expect((await leases.getLease(deadRhythmLease.lease!.leaseToken))?.state).toBe("released");
      expect((await leases.getLease(deadLocalLease.lease!.leaseToken))?.state).toBe("released");
      expect((await leases.getLease(remoteLease.lease!.leaseToken))?.state).toBe("reconcile_required");
    } finally {
      db.close();
    }
  });
});
