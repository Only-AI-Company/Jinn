import { describe, expect, it } from "vitest";
import { ResourceLeaseCoordinator } from "../src/main/domain/resourceLeaseCoordinator";
import { openJinnDatabase } from "../src/main/storage/database";
import { LATEST_VERSION } from "../src/main/storage/migrations";

describe("ResourceLeaseCoordinator (Batch 1 P0 persistent leases, fencing & reconciliation)", () => {
  it("stamps schema v24 with resource_leases and enforces parent/child & worktree mutex rules", async () => {
    const db = await openJinnDatabase(":memory:");
    try {
      const ver = Number((await db.client.execute("PRAGMA user_version")).rows[0]?.user_version ?? 0);
      expect(ver).toBe(LATEST_VERSION);
      expect(LATEST_VERSION).toBeGreaterThanOrEqual(24);

      const coord = new ResourceLeaseCoordinator(db.client);
      const repo = "/tmp/repo-alpha";
      const sub = "/tmp/repo-alpha/packages/web";
      const wtA = "/tmp/repo-alpha/.worktrees/t1";
      const wtB = "/tmp/repo-alpha/.worktrees/t2";

      const l1 = await coord.acquire({ resourcePath: repo, mode: "exclusive_write", ownerKind: "partner_job", ownerId: "job-1" });
      expect(l1.outcome).toBe("acquired");

      // Parent/child overlap must be blocked atomically.
      const lSub = await coord.acquire({ resourcePath: sub, mode: "exclusive_write", ownerKind: "partner_job", ownerId: "job-2" });
      expect(lSub.outcome).toBe("blocked");

      // Same job duplicate lease on same resource is blocked.
      const dup = await coord.acquire({ resourcePath: repo, mode: "exclusive_write", ownerKind: "partner_job", ownerId: "job-1" });
      expect(dup.outcome).toBe("blocked");

      // Concurrent 10 independent directories under same partner succeed without serialization.
      const dirResults = await Promise.all(
        Array.from({ length: 10 }, (_, idx) =>
          coord.acquire({
            resourcePath: `/tmp/isolated-dir-${idx}`,
            mode: "exclusive_write",
            ownerKind: "partner_job",
            ownerId: `job-iso-${idx}`,
          }),
        ),
      );
      expect(dirResults.every((r) => r.outcome === "acquired")).toBe(true);

      // Different worktrees can run in parallel once parent lease is released after cleanup.
      const rel1 = await coord.releaseAfterCleanup(
        { leaseToken: l1.lease!.leaseToken, ownerKind: "partner_job", ownerId: "job-1" },
        true,
      );
      expect(rel1).toBe("released");

      const [rA, rB] = await Promise.all([
        coord.acquire({ resourcePath: wtA, mode: "exclusive_write", ownerKind: "partner_job", ownerId: "job-wt-a" }),
        coord.acquire({ resourcePath: wtB, mode: "exclusive_write", ownerKind: "partner_job", ownerId: "job-wt-b" }),
      ]);
      expect(rA.outcome).toBe("acquired");
      expect(rB.outcome).toBe("acquired");
    } finally {
      db.close();
    }
  });

  it("enforces owner fencing, shared_read vs exclusive_write, cleanup failure guard, and explicit reconciliation resolution", async () => {
    const db = await openJinnDatabase(":memory:");
    try {
      const coord = new ResourceLeaseCoordinator(db.client);
      const dir = "/tmp/shared-proj";

      const r1 = await coord.acquire({ resourcePath: dir, mode: "shared_read", ownerKind: "partner_job", ownerId: "job-r1" });
      const r2 = await coord.acquire({ resourcePath: dir, mode: "shared_read", ownerKind: "partner_job", ownerId: "job-r2" });
      expect(r1.outcome).toBe("acquired");
      expect(r2.outcome).toBe("acquired");

      // Writer must wait/block while readers hold shared_read.
      const wBlocked = await coord.acquire({ resourcePath: dir, mode: "exclusive_write", ownerKind: "partner_job", ownerId: "job-w1", policy: "block" });
      expect(wBlocked.outcome).toBe("blocked");

      // Wrong owner cannot release r1's lease.
      const wrongRelease = await coord.releaseAfterCleanup(
        { leaseToken: r1.lease!.leaseToken, ownerKind: "partner_job", ownerId: "job-imposter" },
        true,
      );
      expect(wrongRelease).toBeNull();
      expect((await coord.getLease(r1.lease!.leaseToken))?.state).toBe("held");

      // Cleanup failure must keep lease in reconcile_required (never silently released).
      const failedState = await coord.releaseAfterCleanup(
        { leaseToken: r1.lease!.leaseToken, ownerKind: "partner_job", ownerId: "job-r1" },
        false,
      );
      expect(failedState).toBe("reconcile_required");
      const wAfterFail = await coord.acquire({ resourcePath: dir, mode: "exclusive_write", ownerKind: "partner_job", ownerId: "job-w2", policy: "skip" });
      expect(wAfterFail.outcome).toBe("skipped");

      // Startup recovery without a probe fails closed: remaining held leases transition to reconcile_required.
      const recovered = await coord.recoverOnStartup();
      expect(recovered.reconcileRequired).toBeGreaterThanOrEqual(1);
      expect((await coord.getLease(r2.lease!.leaseToken))?.state).toBe("reconcile_required");

      // AbortSignal cancels wait queue immediately.
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 20);
      const cancelledWait = await coord.acquire({
        resourcePath: dir,
        mode: "exclusive_write",
        ownerKind: "partner_job",
        ownerId: "job-waiter",
        policy: "wait",
        waitTimeoutMs: 500,
        signal: ac.signal,
      });
      expect(cancelledWait.outcome).toBe("skipped");

      // Explicit reconciliation resolution: keep_blocked retains fence, release unblocks the directory cleanly.
      const kept = await coord.resolveReconciliation(r1.lease!.leaseToken, "keep_blocked");
      expect(kept?.state).toBe("reconcile_required");

      const res1 = await coord.resolveReconciliation(r1.lease!.leaseToken, "release");
      const res2 = await coord.resolveReconciliation(r2.lease!.leaseToken, "release");
      expect(res1?.state).toBe("released");
      expect(res1?.reconciliationStatus).toBe("resolved");
      expect(res2?.state).toBe("released");

      const wAfterReconcile = await coord.acquire({
        resourcePath: dir,
        mode: "exclusive_write",
        ownerKind: "partner_job",
        ownerId: "job-w3",
      });
      expect(wAfterReconcile.outcome).toBe("acquired");
    } finally {
      db.close();
    }
  });

  it("transitions expired held leases to reconcile_required without silently stealing them, and supports liveness-aware startup probes", async () => {
    const db = await openJinnDatabase(":memory:");
    try {
      let currentMs = Date.parse("2026-12-25T00:00:00.000Z");
      const coord = new ResourceLeaseCoordinator(db.client, () => new Date(currentMs));

      const held = await coord.acquire({
        resourcePath: "/tmp/ttl-proj",
        mode: "exclusive_write",
        ownerKind: "partner_job",
        ownerId: "job-ttl-1",
        ttlMs: 5_000,
      });
      expect(held.outcome).toBe("acquired");

      // Advance past TTL: next acquire must NOT steal the lease, and must mark it reconcile_required.
      currentMs += 6_000;
      const contender = await coord.acquire({
        resourcePath: "/tmp/ttl-proj",
        mode: "exclusive_write",
        ownerKind: "partner_job",
        ownerId: "job-ttl-2",
      });
      expect(contender.outcome).toBe("blocked");
      expect((await coord.getLease(held.lease!.leaseToken))?.state).toBe("reconcile_required");

      // Resolving the expired lease frees the directory.
      await coord.resolveReconciliation(held.lease!.leaseToken, "release");
      const afterResolve = await coord.acquire({
        resourcePath: "/tmp/ttl-proj",
        mode: "exclusive_write",
        ownerKind: "partner_job",
        ownerId: "job-ttl-2",
      });
      expect(afterResolve.outcome).toBe("acquired");

      // Startup probe distinguishes dead, alive, and unknown owners cleanly.
      const deadLease = await coord.acquire({
        resourcePath: "/tmp/probe-dead",
        mode: "exclusive_write",
        ownerKind: "rhythm",
        ownerId: "rhythm-1",
      });
      const aliveLease = await coord.acquire({
        resourcePath: "/tmp/probe-alive",
        mode: "exclusive_write",
        ownerKind: "partner_job",
        ownerId: "job-alive",
      });
      const unknownLease = await coord.acquire({
        resourcePath: "/tmp/probe-unknown",
        mode: "exclusive_write",
        ownerKind: "collaboration_job",
        ownerId: "job-unknown",
      });

      const report = await coord.recoverOnStartup((lease) => {
        if (lease.ownerId === "rhythm-1") return "dead";
        if (lease.ownerId === "job-alive") return "alive";
        return "unknown";
      });
      expect(report).toEqual({ totalProcessed: 4, released: 1, reconcileRequired: 2, keptHeld: 1 });
      expect((await coord.getLease(deadLease.lease!.leaseToken))?.state).toBe("released");
      expect((await coord.getLease(aliveLease.lease!.leaseToken))?.state).toBe("held");
      expect((await coord.getLease(unknownLease.lease!.leaseToken))?.state).toBe("reconcile_required");
    } finally {
      db.close();
    }
  });

  it("allows same-thread scheduler coordinator delegation into worktrees while preserving cross-thread and double-writer mutex", async () => {
    const db = await openJinnDatabase(":memory:");
    try {
      const coord = new ResourceLeaseCoordinator(db.client);
      const repo = "/tmp/repo-coord";
      const wt1 = "/tmp/repo-coord/.worktrees/slice-1";
      const wt2 = "/tmp/repo-coord/.worktrees/slice-2";

      // Rhythm holds shared_read on the parent repo for thread T1.
      const rhythmLease = await coord.acquire({
        resourcePath: repo,
        mode: "shared_read",
        ownerKind: "rhythm",
        ownerId: "rhy-1",
        parentThreadId: "thr-rhy-rhy-1",
      });
      expect(rhythmLease.outcome).toBe("acquired");

      // Same-thread delegation into a worktree must NOT self-deadlock.
      const childJob1 = await coord.acquire({
        resourcePath: wt1,
        mode: "exclusive_write",
        ownerKind: "collaboration_job",
        ownerId: "job-1",
        parentThreadId: "thr-rhy-rhy-1",
      });
      expect(childJob1.outcome).toBe("acquired");

      // A second writer on the SAME worktree (even from the same thread) is STILL blocked.
      const conflictingChild = await coord.acquire({
        resourcePath: wt1,
        mode: "exclusive_write",
        ownerKind: "partner_job",
        ownerId: "job-dup",
        parentThreadId: "thr-rhy-rhy-1",
      });
      expect(conflictingChild.outcome).toBe("blocked");

      // A writer from a DIFFERENT thread is STILL blocked by the active rhythm lease on the parent repo.
      const foreignWriter = await coord.acquire({
        resourcePath: wt2,
        mode: "exclusive_write",
        ownerKind: "partner_job",
        ownerId: "job-foreign",
        parentThreadId: "thr-other",
      });
      expect(foreignWriter.outcome).toBe("blocked");

      // While childJob1 holds exclusive_write on wt1, a new rhythm on the parent repo is blocked/skipped.
      const overlappingRhythm = await coord.acquire({
        resourcePath: repo,
        mode: "shared_read",
        ownerKind: "rhythm",
        ownerId: "rhy-2",
        parentThreadId: "thr-rhy-rhy-2",
        policy: "skip",
      });
      expect(overlappingRhythm.outcome).toBe("skipped");
    } finally {
      db.close();
    }
  });
});
