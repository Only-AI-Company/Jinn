import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import type { Client } from "@libsql/client";
import { withSqliteWriteRetry } from "../storage/database";

export type ResourceKind = "workspace" | "worktree" | "pool" | "acp_session";
export type ResourceLeaseMode = "shared_read" | "exclusive_write";
export type ResourceOwnerKind = "room_turn" | "partner_job" | "collaboration_job" | "rhythm" | "task_trigger";
export type ResourceLeaseState = "held" | "releasing" | "released" | "reconcile_required";
export type ResourceReconciliationStatus = "none" | "pending" | "resolved";
export type ConflictPolicy = "wait" | "skip" | "block";
export type StartupLeaseLiveness = "alive" | "dead" | "unknown";
export type ReconciliationDecision = "release" | "keep_blocked";

export interface ResourceLeaseRecord {
  readonly leaseToken: string;
  readonly resourceId: string;
  readonly resourceKind: ResourceKind;
  readonly mode: ResourceLeaseMode;
  readonly ownerKind: ResourceOwnerKind;
  readonly ownerId: string;
  readonly parentThreadId: string | null;
  readonly state: ResourceLeaseState;
  readonly reconciliationStatus: ResourceReconciliationStatus;
  readonly acquiredAt: string;
  readonly expiresAt: string;
  readonly updatedAt: string;
}

export interface AcquireLeaseInput {
  readonly resourcePath: string;
  readonly resourceKind?: Extract<ResourceKind, "workspace" | "worktree">;
  readonly mode: ResourceLeaseMode;
  readonly ownerKind: ResourceOwnerKind;
  readonly ownerId: string;
  readonly parentThreadId?: string | null;
  readonly ttlMs?: number;
  readonly policy?: ConflictPolicy;
  readonly waitTimeoutMs?: number;
  readonly pollIntervalMs?: number;
  readonly signal?: AbortSignal;
}

export interface LeaseOwnerIdentity {
  readonly leaseToken: string;
  readonly ownerKind: ResourceOwnerKind;
  readonly ownerId: string;
}

export interface AcquireLeaseResult {
  readonly outcome: "acquired" | "skipped" | "blocked";
  readonly lease: ResourceLeaseRecord | null;
  readonly reason?: string;
}

export interface LeaseHeartbeatOptions {
  readonly intervalMs?: number;
  readonly ttlMs?: number;
  readonly onFailure?: (err: unknown) => void;
  readonly onLost?: () => void;
}

export type StartupLeaseProbe = (
  lease: ResourceLeaseRecord,
) => Promise<StartupLeaseLiveness> | StartupLeaseLiveness;

export interface StartupLeaseRecoveryReport {
  readonly totalProcessed: number;
  readonly released: number;
  readonly reconcileRequired: number;
  readonly keptHeld: number;
}

const DEFAULT_TTL_MS = 5 * 60_000;
const ACTIVE_STATES = "('held', 'releasing', 'reconcile_required')";

export function normalizeResourceId(rawPath: string): string {
  const resolved = resolve(rawPath);
  let canonical = resolved;
  try {
    canonical = realpathSync(resolved);
  } catch {
    // Non-existent target falls back to lexical resolution.
  }
  const normalized = canonical.replace(/\/+$/u, "") || "/";
  return `ws:${normalized}`;
}

function resourcePathFromId(resourceId: string): string {
  return resourceId.startsWith("ws:") ? resourceId.slice(3) : resourceId;
}

export function pathsOverlap(a: string, b: string): boolean {
  const relAB = relative(a, b);
  if (relAB === "" || (!relAB.startsWith("..") && !isAbsolute(relAB))) return true;
  const relBA = relative(b, a);
  if (relBA === "" || (!relBA.startsWith("..") && !isAbsolute(relBA))) return true;
  return false;
}

function isLeaseExpired(lease: ResourceLeaseRecord, nowMs: number): boolean {
  const expiresMs = Date.parse(lease.expiresAt);
  return Number.isFinite(expiresMs) && expiresMs <= nowMs;
}

function rowToLease(row: Record<string, unknown>): ResourceLeaseRecord {
  return {
    leaseToken: String(row.lease_token),
    resourceId: String(row.resource_id),
    resourceKind: String(row.resource_kind) as ResourceKind,
    mode: String(row.mode) as ResourceLeaseMode,
    ownerKind: String(row.owner_kind) as ResourceOwnerKind,
    ownerId: String(row.owner_id),
    parentThreadId: row.parent_thread_id === null || row.parent_thread_id === undefined ? null : String(row.parent_thread_id),
    state: String(row.state) as ResourceLeaseState,
    reconciliationStatus: String(row.reconciliation_status) as ResourceReconciliationStatus,
    acquiredAt: String(row.acquired_at),
    expiresAt: String(row.expires_at),
    updatedAt: String(row.updated_at),
  };
}

export class ResourceLeaseCoordinator {
  private readonly releaseListeners = new Set<(lease: ResourceLeaseRecord) => void>();

  onLeaseReleased(listener: (lease: ResourceLeaseRecord) => void): () => void {
    this.releaseListeners.add(listener);
    return () => { this.releaseListeners.delete(listener); };
  }

  private notifyReleased(lease: ResourceLeaseRecord): void {
    for (const listener of this.releaseListeners) {
      try { listener(lease); } catch (error) {
        console.error("[Jinn] Lease release listener failed", error);
      }
    }
  }
  // Serialize only this coordinator's SQLite writes on its shared Client connection.
  // Agent/Partner execution remains fully concurrent; this queue never spans runtime work.
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(
    private readonly client: Client,
    private readonly now: () => Date = () => new Date(),
  ) {}

  private async runWriteTx<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.writeQueue;
    let release!: () => void;
    this.writeQueue = new Promise<void>((resolveQueue) => { release = resolveQueue; });
    await previous.catch(() => undefined);
    try {
      return await withSqliteWriteRetry(fn);
    } finally {
      release();
    }
  }

  async acquire(input: AcquireLeaseInput): Promise<AcquireLeaseResult> {
    const policy: ConflictPolicy = input.policy ?? "block";
    const waitTimeoutMs = input.waitTimeoutMs ?? 0;
    const pollIntervalMs = input.pollIntervalMs ?? 50;
    const deadlineMs = this.now().getTime() + waitTimeoutMs;

    for (;;) {
      if (input.signal?.aborted) {
        return { outcome: "skipped", lease: null, reason: "等待资源锁期间任务已取消。" };
      }
      const attempt = await this.tryAcquireOnce(input);
      if (attempt.outcome === "acquired") return attempt;
      const remainingMs = deadlineMs - this.now().getTime();
      if (policy !== "wait" || remainingMs <= 0) {
        return {
          outcome: policy === "skip" ? "skipped" : "blocked",
          lease: null,
          reason: attempt.reason ?? "目标工作目录存在冲突租约。",
        };
      }
      await new Promise<void>((resolveWait) => {
        let settled = false;
        const finish = (): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          input.signal?.removeEventListener("abort", finish);
          resolveWait();
        };
        const timer = setTimeout(finish, Math.min(pollIntervalMs, Math.max(1, remainingMs)));
        input.signal?.addEventListener("abort", finish, { once: true });
      });
    }
  }

  private async tryAcquireOnce(input: AcquireLeaseInput): Promise<AcquireLeaseResult> {
    const resourceId = normalizeResourceId(input.resourcePath);
    const targetPath = resourcePathFromId(resourceId);
    const resourceKind = input.resourceKind ?? "workspace";
    const nowDate = this.now();
    const nowMs = nowDate.getTime();
    const nowIso = nowDate.toISOString();
    const expiresIso = new Date(nowMs + (input.ttlMs ?? DEFAULT_TTL_MS)).toISOString();
    const leaseToken = `lease-${randomUUID().replace(/-/g, "").slice(0, 16)}`;

    return this.runWriteTx(async () => {
      const tx = await this.client.transaction("write");
      try {
        const existingRows = await tx.execute({
          sql: `SELECT * FROM resource_leases WHERE state IN ${ACTIVE_STATES}`,
          args: [],
        });
        const activeLeases: ResourceLeaseRecord[] = [];
        for (const rawRow of existingRows.rows) {
          const lease = rowToLease(rawRow as unknown as Record<string, unknown>);
          // Expired held leases are never silently stolen (an external worker might still be
          // running after a heartbeat failure), but must transition truthfully to
          // `reconcile_required` so callers see the stale state and can reconcile explicitly.
          if (lease.state === "held" && isLeaseExpired(lease, nowMs)) {
            await tx.execute({
              sql: `UPDATE resource_leases
                    SET state = 'reconcile_required', reconciliation_status = 'pending', updated_at = ?
                    WHERE lease_token = ? AND state = 'held'`,
              args: [nowIso, lease.leaseToken],
            });
            activeLeases.push({
              ...lease,
              state: "reconcile_required",
              reconciliationStatus: "pending",
              updatedAt: nowIso,
            });
          } else {
            activeLeases.push(lease);
          }
        }

        const sameOwnerConflict = activeLeases.find(
          (l) => l.ownerKind === input.ownerKind && l.ownerId === input.ownerId && l.resourceId === resourceId,
        );
        if (sameOwnerConflict) {
          await tx.commit();
          return {
            outcome: "blocked",
            lease: null,
            reason: `同一任务 ${input.ownerId} 已持有资源 ${resourceId} 的有效租约（${sameOwnerConflict.state}）。`,
          };
        }

        const conflicting = activeLeases.find((lease) => {
          if (lease.ownerKind === input.ownerKind && lease.ownerId === input.ownerId) return false;
          const leasePath = resourcePathFromId(lease.resourceId);
          if (!pathsOverlap(targetPath, leasePath)) return false;
          if (lease.state === "reconcile_required" || lease.state === "releasing") return true;
          if (input.mode === "shared_read" && lease.mode === "shared_read") return false;
          // A scheduler wake (`rhythm` / `task_trigger`) holding a `shared_read` coordination lease
          // on thread T must not self-deadlock when that very turn delegates a writable worker job
          // (`partner_job` / `collaboration_job`) on the same `parentThreadId`. Concurrent writers
          // remain strictly serialized by each other's `exclusive_write` leases.
          if (
            lease.state === "held" &&
            lease.mode === "shared_read" &&
            (lease.ownerKind === "rhythm" || lease.ownerKind === "task_trigger") &&
            (input.ownerKind === "partner_job" || input.ownerKind === "collaboration_job") &&
            Boolean(input.parentThreadId) &&
            lease.parentThreadId === input.parentThreadId
          ) {
            return false;
          }
          return true;
        });

        if (conflicting) {
          await tx.commit();
          const expiredNote = conflicting.state === "reconcile_required" ? "（待核对，需确认后解除）" : "";
          return {
            outcome: "blocked",
            lease: null,
            reason: `资源 ${resourceId} 与现有租约 ${conflicting.leaseToken}（${conflicting.ownerKind}:${conflicting.ownerId}, ${conflicting.mode}, ${conflicting.state}${expiredNote}）冲突。`,
          };
        }

        await tx.execute({
          sql: `INSERT INTO resource_leases (
                  lease_token, resource_id, resource_kind, mode, owner_kind, owner_id,
                  parent_thread_id, state, reconciliation_status, acquired_at, expires_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, 'held', 'none', ?, ?, ?)`,
          args: [
            leaseToken,
            resourceId,
            resourceKind,
            input.mode,
            input.ownerKind,
            input.ownerId,
            input.parentThreadId ?? null,
            nowIso,
            expiresIso,
            nowIso,
          ],
        });
        await tx.commit();
        return {
          outcome: "acquired",
          lease: {
            leaseToken,
            resourceId,
            resourceKind,
            mode: input.mode,
            ownerKind: input.ownerKind,
            ownerId: input.ownerId,
            parentThreadId: input.parentThreadId ?? null,
            state: "held",
            reconciliationStatus: "none",
            acquiredAt: nowIso,
            expiresAt: expiresIso,
            updatedAt: nowIso,
          },
        };
      } catch (error) {
        await tx.rollback().catch(() => undefined);
        throw error;
      }
    });
  }

  async heartbeat(owner: LeaseOwnerIdentity, ttlMs = DEFAULT_TTL_MS): Promise<boolean> {
    const nowDate = this.now();
    const expiresIso = new Date(nowDate.getTime() + ttlMs).toISOString();
    const res = await this.runWriteTx(() => this.client.execute({
      sql: `UPDATE resource_leases
            SET expires_at = ?, updated_at = ?
            WHERE lease_token = ? AND owner_kind = ? AND owner_id = ? AND state = 'held'`,
      args: [expiresIso, nowDate.toISOString(), owner.leaseToken, owner.ownerKind, owner.ownerId],
    }));
    return (res.rowsAffected ?? 0) === 1;
  }

  async markReconcileRequired(owner: LeaseOwnerIdentity, reason?: string): Promise<boolean> {
    void reason;
    const nowIso = this.now().toISOString();
    const res = await this.runWriteTx(() => this.client.execute({
      sql: `UPDATE resource_leases
            SET state = 'reconcile_required', reconciliation_status = 'pending', updated_at = ?
            WHERE lease_token = ? AND owner_kind = ? AND owner_id = ? AND state IN ('held', 'releasing')`,
      args: [nowIso, owner.leaseToken, owner.ownerKind, owner.ownerId],
    }));
    return (res.rowsAffected ?? 0) === 1;
  }

  /**
   * Explicitly resolves a `reconcile_required` lease after the caller has verified the underlying
   * process/workspace state. Never silently touches `held` or `releasing` leases.
   */
  async resolveReconciliation(
    leaseToken: string,
    decision: ReconciliationDecision,
  ): Promise<ResourceLeaseRecord | null> {
    const result = await this.resolveReconciliationInStore(leaseToken, decision);
    if (result?.state === "released") this.notifyReleased(result);
    return result;
  }

  private async resolveReconciliationInStore(
    leaseToken: string, decision: ReconciliationDecision,
  ): Promise<ResourceLeaseRecord | null> {
    const nowIso = this.now().toISOString();
    return this.runWriteTx(async () => {
      const tx = await this.client.transaction("write");
      try {
        const rows = await tx.execute({
          sql: `SELECT * FROM resource_leases WHERE lease_token = ?`,
          args: [leaseToken],
        });
        const current = rows.rows[0] ? rowToLease(rows.rows[0] as unknown as Record<string, unknown>) : null;
        if (!current || current.state !== "reconcile_required") {
          await tx.commit();
          return null;
        }
        if (decision === "release") {
          await tx.execute({
            sql: `UPDATE resource_leases
                  SET state = 'released', reconciliation_status = 'resolved', updated_at = ?
                  WHERE lease_token = ? AND state = 'reconcile_required'`,
            args: [nowIso, leaseToken],
          });
          await tx.commit();
          return {
            ...current,
            state: "released",
            reconciliationStatus: "resolved",
            updatedAt: nowIso,
          };
        }
        await tx.execute({
          sql: `UPDATE resource_leases
                SET updated_at = ?
                WHERE lease_token = ? AND state = 'reconcile_required'`,
          args: [nowIso, leaseToken],
        });
        await tx.commit();
        return { ...current, updatedAt: nowIso };
      } catch (error) {
        await tx.rollback().catch(() => undefined);
        throw error;
      }
    });
  }

  /** Transitions any `held` lease whose TTL has elapsed into `reconcile_required`. */
  async sweepExpiredLeases(): Promise<number> {
    const nowDate = this.now();
    const nowMs = nowDate.getTime();
    const nowIso = nowDate.toISOString();
    return this.runWriteTx(async () => {
      const tx = await this.client.transaction("write");
      try {
        const rows = await tx.execute({
          sql: `SELECT * FROM resource_leases WHERE state = 'held'`,
          args: [],
        });
        let transitioned = 0;
        for (const rawRow of rows.rows) {
          const lease = rowToLease(rawRow as unknown as Record<string, unknown>);
          if (!isLeaseExpired(lease, nowMs)) continue;
          const res = await tx.execute({
            sql: `UPDATE resource_leases
                  SET state = 'reconcile_required', reconciliation_status = 'pending', updated_at = ?
                  WHERE lease_token = ? AND state = 'held'`,
            args: [nowIso, lease.leaseToken],
          });
          transitioned += res.rowsAffected ?? 0;
        }
        await tx.commit();
        return transitioned;
      } catch (error) {
        await tx.rollback().catch(() => undefined);
        throw error;
      }
    });
  }

  async releaseAfterCleanup(owner: LeaseOwnerIdentity, cleanupSucceeded: boolean): Promise<ResourceLeaseState | null> {
    let released: ResourceLeaseRecord | null = null;
    const state = await this.releaseAfterCleanupInStore(owner, cleanupSucceeded, lease => { released = lease; });
    if (released) this.notifyReleased(released);
    return state;
  }

  private async releaseAfterCleanupInStore(
    owner: LeaseOwnerIdentity, cleanupSucceeded: boolean, onReleased: (lease: ResourceLeaseRecord) => void,
  ): Promise<ResourceLeaseState | null> {
    const nowIso = this.now().toISOString();
    return this.runWriteTx(async () => {
      const tx = await this.client.transaction("write");
      try {
        const currentRows = await tx.execute({
          sql: `SELECT * FROM resource_leases WHERE lease_token = ? AND owner_kind = ? AND owner_id = ?`,
          args: [owner.leaseToken, owner.ownerKind, owner.ownerId],
        });
        const current = currentRows.rows[0] ? rowToLease(currentRows.rows[0] as unknown as Record<string, unknown>) : null;
        if (!current) {
          await tx.commit();
          return null;
        }
        if (current.state === "released") {
          await tx.commit();
          return "released";
        }
        if (current.state === "reconcile_required") {
          await tx.commit();
          return "reconcile_required";
        }
        if (!cleanupSucceeded) {
          await tx.execute({
            sql: `UPDATE resource_leases
                  SET state = 'reconcile_required', reconciliation_status = 'pending', updated_at = ?
                  WHERE lease_token = ? AND owner_kind = ? AND owner_id = ? AND state IN ('held', 'releasing')`,
            args: [nowIso, owner.leaseToken, owner.ownerKind, owner.ownerId],
          });
          await tx.commit();
          return "reconcile_required";
        }
        await tx.execute({
          sql: `UPDATE resource_leases
                SET state = 'releasing', updated_at = ?
                WHERE lease_token = ? AND owner_kind = ? AND owner_id = ? AND state = 'held'`,
          args: [nowIso, owner.leaseToken, owner.ownerKind, owner.ownerId],
        });
        await tx.execute({
          sql: `UPDATE resource_leases
                SET state = 'released', reconciliation_status = CASE WHEN reconciliation_status = 'pending' THEN 'resolved' ELSE reconciliation_status END, updated_at = ?
                WHERE lease_token = ? AND owner_kind = ? AND owner_id = ? AND state IN ('held', 'releasing')`,
          args: [nowIso, owner.leaseToken, owner.ownerKind, owner.ownerId],
        });
        await tx.commit();
        onReleased({ ...current, state: "released", updatedAt: nowIso,
          reconciliationStatus: current.reconciliationStatus === "pending" ? "resolved" : current.reconciliationStatus });
        return "released";
      } catch (error) {
        await tx.rollback().catch(() => undefined);
        throw error;
      }
    });
  }

  startHeartbeat(owner: LeaseOwnerIdentity, options: LeaseHeartbeatOptions = {}): () => void {
    const intervalMs = Math.max(500, options.intervalMs ?? 30_000);
    const ttlMs = Math.max(intervalMs * 2, options.ttlMs ?? DEFAULT_TTL_MS);
    let stopped = false;
    let inFlight = false;
    const stop = (): void => {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
    };
    const timer = setInterval(() => {
      if (stopped || inFlight) return;
      inFlight = true;
      void this.heartbeat(owner, ttlMs)
        .then((renewed) => {
          if (!renewed && !stopped) {
            stop();
            options.onLost?.();
          }
        })
        .catch((err: unknown) => {
          if (!stopped) options.onFailure?.(err);
        })
        .finally(() => {
          inFlight = false;
        });
    }, intervalMs);
    timer.unref?.();
    return stop;
  }

  /**
   * Reconciles `held` / `releasing` leases found on process startup.
   * When an optional domain-provided `probe` is supplied, leases whose owners are provably `"dead"`
   * are released cleanly, `"alive"` leases remain `"held"`, and `"unknown"` (or unprobed) leases
   * fail closed into `"reconcile_required"` so workspaces are never silently double-written.
   */
  async recoverOnStartup(probe?: StartupLeaseProbe): Promise<StartupLeaseRecoveryReport> {
    const candidateRows = await this.runWriteTx(() =>
      this.client.execute({
        sql: `SELECT * FROM resource_leases WHERE state IN ('held', 'releasing') ORDER BY acquired_at ASC`,
        args: [],
      }),
    );
    const candidates = candidateRows.rows.map((r) => rowToLease(r as unknown as Record<string, unknown>));
    if (candidates.length === 0) {
      return { totalProcessed: 0, released: 0, reconcileRequired: 0, keptHeld: 0 };
    }

    const decisions: Array<{ readonly lease: ResourceLeaseRecord; readonly liveness: StartupLeaseLiveness }> = [];
    for (const lease of candidates) {
      let liveness: StartupLeaseLiveness = "unknown";
      if (probe) {
        try {
          liveness = await probe(lease);
        } catch {
          liveness = "unknown";
        }
      }
      decisions.push({ lease, liveness });
    }

    const nowIso = this.now().toISOString();
    const releasedLeases: ResourceLeaseRecord[] = [];
    const report = await this.runWriteTx(async () => {
      const tx = await this.client.transaction("write");
      let released = 0;
      let reconcileRequired = 0;
      let keptHeld = 0;
      try {
        for (const { lease, liveness } of decisions) {
          if (liveness === "dead") {
            const res = await tx.execute({
              sql: `UPDATE resource_leases
                    SET state = 'released', reconciliation_status = 'resolved', updated_at = ?
                    WHERE lease_token = ? AND state IN ('held', 'releasing')`,
              args: [nowIso, lease.leaseToken],
            });
            released += res.rowsAffected ?? 0;
            if (res.rowsAffected) releasedLeases.push({ ...lease, state: "released", reconciliationStatus: "resolved", updatedAt: nowIso });
          } else if (liveness === "alive") {
            const res = await tx.execute({
              sql: `UPDATE resource_leases
                    SET updated_at = ?
                    WHERE lease_token = ? AND state IN ('held', 'releasing')`,
              args: [nowIso, lease.leaseToken],
            });
            keptHeld += res.rowsAffected ?? 0;
          } else {
            const res = await tx.execute({
              sql: `UPDATE resource_leases
                    SET state = 'reconcile_required', reconciliation_status = 'pending', updated_at = ?
                    WHERE lease_token = ? AND state IN ('held', 'releasing')`,
              args: [nowIso, lease.leaseToken],
            });
            reconcileRequired += res.rowsAffected ?? 0;
          }
        }
        await tx.commit();
        return {
          totalProcessed: released + reconcileRequired + keptHeld,
          released,
          reconcileRequired,
          keptHeld,
        };
      } catch (error) {
        await tx.rollback().catch(() => undefined);
        throw error;
      }
    });
    for (const lease of releasedLeases) this.notifyReleased(lease);
    return report;
  }

  async listActiveLeases(): Promise<readonly ResourceLeaseRecord[]> {
    const res = await this.runWriteTx(() =>
      this.client.execute({
        sql: `SELECT * FROM resource_leases WHERE state IN ${ACTIVE_STATES} ORDER BY acquired_at ASC`,
        args: [],
      }),
    );
    return res.rows.map((r) => rowToLease(r as unknown as Record<string, unknown>));
  }

  async getLease(leaseToken: string): Promise<ResourceLeaseRecord | null> {
    const res = await this.runWriteTx(() =>
      this.client.execute({
        sql: `SELECT * FROM resource_leases WHERE lease_token = ?`,
        args: [leaseToken],
      }),
    );
    return res.rows[0] ? rowToLease(res.rows[0] as unknown as Record<string, unknown>) : null;
  }
}
