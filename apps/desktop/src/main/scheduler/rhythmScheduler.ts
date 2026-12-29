import { FAILURES_BEFORE_PAUSE } from "@jinn/host-sdk";
import type { RhythmLastStatus, RhythmRecord } from "@shared/domain";
import type { ConfigStore } from "../storage/configStore";
import type { JinnRepositories } from "../storage/repositories";
import { computeNextCronTime } from "./rhythmCron";

export { computeNextCronTime, hostTimeZone, isValidTimeZone, resolveRhythmTimeZone } from "./rhythmCron";

/** How many runs in a row may fail before a rhythm is switched off. What a run asked for by hand is told of it is read with the same number. */
const MAX_CONSECUTIVE_FAILURES = FAILURES_BEFORE_PAUSE;
// S1 松绑（Owner 2026-12-19）：无默认时长强杀——只有节律显式配置 timeoutMinutes 才有壁钟上限；
// 并发默认放宽到 3（配置仍可覆盖，上限 8 不变）。
export const DEFAULT_MAX_CONCURRENT_RHYTHMS = 3;
/** Host actions do not build a session and do not wait on a model, so they get their own small lane. */
export const DEFAULT_MAX_CONCURRENT_HOST_ACTIONS = 2;

/** Typed execution failure distinguishing timeout, user cancellation, and runtime errors. */
export class RhythmRunError extends Error {
  constructor(
    readonly kind: Exclude<RhythmLastStatus, "completed" | "needs_verification" | "needs_user" | "no_progress">,
    message: string,
  ) {
    super(message);
    this.name = "RhythmRunError";
  }
}

export interface RhythmExecutionContext {
  readonly signal: AbortSignal;
  /** Registers the handle that stops the underlying turn when the user cancels or the app quits. */
  readonly registerCancel: (cancel: () => Promise<void> | void) => void;
  /** Records which thread this execution bound to so the user can inspect it while running or after. */
  readonly onThreadBound: (threadId: string) => Promise<void>;
  /**
   * Work that outlives the caller's wait. The lane slot stays occupied until it settles, so a
   * timeout or cancel ends the wait without letting another run start over the same capacity.
   */
  readonly holdUntilSettled: (work: Promise<unknown>) => void;
}

/**
 * How a run that reached its end went. `needsUser`: a step of it was handed back and waits for the
 * person. `summary`: the opening of what the assistant said last, for the person's record.
 */
export type RhythmRunResult = { readonly warning?: string; readonly needsUser?: true; readonly noProgress?: true; readonly summary?: string };

export type RhythmExecutor = (rhythm: RhythmRecord, ctx?: RhythmExecutionContext) => Promise<void | RhythmRunResult>;

export interface RhythmSchedulerEvents {
  /** Host-only work that shares the scheduler's 30-second cadence and wake path. */
  readonly onTick?: (now: Date) => Promise<void> | void;
  /** Optional shared resource lease coordinator for explicit conflict policy (wait/skip/block). */
  readonly leaseCoordinator?: import("../domain/resourceLeaseCoordinator").ResourceLeaseCoordinator;
  readonly onCircuitTripped?: (rhythm: RhythmRecord, errorMessage: string) => void;
  /** A run is over and its outcome is written — completed, ended with a step waiting for the person, stopped, timed out or failed. */
  readonly onRunSettled?: (rhythm: RhythmRecord, outcome: RhythmRunOutcome) => void;
  /** Optional pre-claim gate for model-consuming `agent` lane rhythms (e.g. daily budget guard). */
  readonly beforeAgentClaim?: (
    rhythm: RhythmRecord,
    now: Date,
  ) => Promise<{ readonly allow: boolean; readonly pause?: boolean; readonly reason?: string }>;
}

export interface RhythmSchedulerOptions {
  /** Delay after `start()` before agent-lane rhythms fire so boot stays responsive for the user. */
  readonly bootAgentDelayMs?: number;
  /** Overdue scheduled agent-lane slots older than this advance to the next slot as `skipped`. */
  readonly misfireGraceMs?: number;
  /** True while an interactive user turn is active; agent-lane rhythms defer until it settles. */
  readonly isUserInteractiveBusy?: () => boolean;
}

export type RhythmRunOutcome =
  | { readonly status: "completed" | "needs_user" | "no_progress"; readonly threadId?: string; readonly summary?: string }
  | { readonly status: "cancelled"; readonly threadId?: string; readonly error: string }
  | { readonly status: "skipped"; readonly error: string }
  | { readonly status: "timeout" | "failed"; readonly threadId?: string; readonly error: string };

/** Two lanes: a conversational rhythm builds a session and waits on a model; an action rhythm does not. */
type RhythmLane = "agent" | "host";

function laneOf(rhythm: RhythmRecord): RhythmLane {
  return rhythm.action || rhythm.actionInvalid ? "host" : "agent";
}

/** Computes the next scheduled fire time for a rhythm; one-shot ticks return null after firing. */
function nextScheduledIso(rhythm: RhythmRecord, after: Date): string | null {
  if (rhythm.runOnce) return null;
  return computeNextCronTime(rhythm.cronExpr, after, rhythm.timezone)?.toISOString() ?? null;
}

interface ActiveRunControl {
  readonly abortController: AbortController;
  cancelFn?: () => Promise<void> | void;
  cancelled: boolean;
  boundThreadId?: string;
  timeoutTimer?: NodeJS.Timeout;
  /** Work the executor started that outlives the wait; the slot waits for these too. */
  readonly holds: Promise<unknown>[];
}

/**
 * Generic Cron Rhythm Scheduler (zero vendor polling logic).
 *
 * Guarantees:
 *   - Fail-closed claim persistence: a slot is persisted with `running_since` BEFORE invoking the
 *     executor; if the SQLite write fails, the agent never starts.
 *   - True Turn settlement: the scheduler records completion only after the real Pi Turn finishes.
 *   - IANA timezone & DST-aware scheduling via `cron-parser`.
 *   - Global concurrency ceiling (`AppConfig.maxConcurrentRhythms`, default 3) + per-rhythm overlap lock.
 *   - Sleep coalescing: missed slots while asleep collapse into at most 1 catch-up run.
 *   - Stale-snapshot safety & 3-strike circuit breaker (auto-pause after 3 consecutive failures).
 *   - Crash/restart reconciliation: rows left with `running_since IS NOT NULL` become `needs_verification`
 *     instead of blindly replaying outward actions.
 */
export class RhythmScheduler {
  private timer: NodeJS.Timeout | null = null;
  private bootTimer: NodeJS.Timeout | null = null;
  private bootAgentTimer: NodeJS.Timeout | null = null;
  private startedAtMs: number | null = null;
  private stopping = false;
  private generation = 0;
  private readonly inflight = new Set<string>();
  private readonly laneById = new Map<string, RhythmLane>();
  private readonly running = new Map<string, Promise<void>>();
  private readonly controls = new Map<string, ActiveRunControl>();
  private claiming: Promise<readonly string[]> | null = null;
  private hasDeferredDue = false;

  constructor(
    private readonly configStore: ConfigStore,
    /** Told after a run changed a rhythm's state, so a page showing it reads it anew. */
    private readonly changes: { notify(domain: "rhythms"): void },
    private readonly repos: JinnRepositories,
    private readonly executor: RhythmExecutor,
    private readonly tickIntervalMs = 30_000,
    /** The time a run ended is read from here; tests pass a clock they control. */
    private readonly clock: () => Date = () => new Date(),
    private readonly events?: RhythmSchedulerEvents,
    private readonly options?: RhythmSchedulerOptions,
  ) {}

  start(): void {
    if (this.timer) return;
    this.stopping = false;
    this.generation += 1;
    const gen = this.generation;
    this.startedAtMs = this.clock().getTime();
    this.bootTimer = setTimeout(() => {
      this.bootTimer = null;
      if (this.stopping || gen !== this.generation) return;
      void this.tick().catch((error: unknown) => {
        console.warn(`[Jinn Rhythm] initial tick failed: ${error instanceof Error ? error.message : String(error)}`);
      });
    }, 1_500);
    this.bootTimer.unref();
    if (this.options?.bootAgentDelayMs && this.options.bootAgentDelayMs > 0) {
      this.bootAgentTimer = setTimeout(() => {
        this.bootAgentTimer = null;
        if (this.stopping || gen !== this.generation) return;
        this.drainDeferred();
      }, this.options.bootAgentDelayMs);
      this.bootAgentTimer.unref();
    }
    this.timer = setInterval(() => {
      if (this.stopping || gen !== this.generation) return;
      void this.tick().catch((error: unknown) => {
        console.warn(`[Jinn Rhythm] tick failed: ${error instanceof Error ? error.message : String(error)}`);
      });
    }, this.tickIntervalMs);
  }

  stop(): void {
    this.stopping = true;
    this.generation += 1;
    this.hasDeferredDue = false;
    if (this.bootTimer) {
      clearTimeout(this.bootTimer);
      this.bootTimer = null;
    }
    if (this.bootAgentTimer) {
      clearTimeout(this.bootAgentTimer);
      this.bootAgentTimer = null;
    }
    this.startedAtMs = null;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** Re-runs due checks when interactive work settles or boot grace ends and deferred rhythms wait. */
  drainDeferred(): void {
    if (this.stopping || !this.hasDeferredDue || !this.timer) return;
    this.hasDeferredDue = false;
    void this.tick().catch(() => undefined);
  }

  /**
   * Reconciles any rhythms left in `running_since IS NOT NULL` when the previous app process exited.
   * Marks them `needs_verification` without replaying them automatically.
   */
  async reconcileOnStartup(): Promise<readonly RhythmRecord[]> {
    const affected = await this.repos.reconcileInterruptedRhythms(
      "上次执行在应用退出时未完成，结果待核验（已跳过自动重放以避免重复外发）。",
      "上次同步在应用退出时中断，已重新排队；来源同步是幂等的。",
    );
    if (affected.length > 0) this.changes.notify("rhythms");
    // Only conversational rhythms wait for the person; an action rhythm was re-queued and is not news.
    return affected.filter((rhythm) => !rhythm.action && !rhythm.actionInvalid);
  }

  /** Claims due rhythms up to the global concurrency cap. Resolves with claimed ids, not run end. */
  tick(now = this.clock()): Promise<readonly string[]> {
    if (this.stopping) return Promise.resolve([]);
    const onTick = this.events?.onTick?.(now);
    if (onTick instanceof Promise) {
      void onTick.catch((error: unknown) => {
        console.warn(`[Jinn Rhythm] host tick failed: ${error instanceof Error ? error.message : String(error)}`);
      });
    }
    const gen = this.generation;
    // One claiming pass at a time: a second tick shares the first's result instead of racing it.
    if (this.claiming) return this.claiming;
    this.claiming = this.claimDue(now, gen).finally(() => {
      this.claiming = null;
    });
    return this.claiming;
  }

  /** Resolves once no run is in flight and no claiming pass is underway. */
  async whenIdle(): Promise<void> {
    while (this.claiming || this.running.size > 0) {
      await Promise.allSettled([this.claiming ?? Promise.resolve(), ...this.running.values()]);
    }
  }

  /** Rhythms whose run has not ended yet. */
  inflightIds(): readonly string[] {
    return Array.from(this.inflight);
  }

  /** Stops an actively running rhythm cooperatively (and force-ends after the turn runner's grace). */
  async cancelRhythm(rhythmId: string): Promise<boolean> {
    const control = this.controls.get(rhythmId);
    const pending = this.running.get(rhythmId);
    if (!control || !pending) return false;
    control.cancelled = true;
    control.abortController.abort(new RhythmRunError("cancelled", "定时任务执行已被手动停止。"));
    await Promise.resolve(control.cancelFn?.()).catch(() => undefined);
    await pending.catch(() => undefined);
    return true;
  }

  /** Cancels every currently running rhythm (used on app shutdown before awaiting `whenIdle`). */
  async cancelAll(): Promise<void> {
    const ids = Array.from(this.controls.keys());
    await Promise.allSettled(ids.map((id) => this.cancelRhythm(id)));
  }

  private maxConcurrency(): number {
    const configured = this.configStore.getConfig().maxConcurrentRhythms;
    if (typeof configured === "number" && Number.isFinite(configured) && configured >= 1) {
      return Math.min(8, Math.floor(configured));
    }
    return DEFAULT_MAX_CONCURRENT_RHYTHMS;
  }

  private laneCapacity(lane: RhythmLane): number {
    return lane === "host" ? DEFAULT_MAX_CONCURRENT_HOST_ACTIONS : this.maxConcurrency();
  }

  private laneInflight(lane: RhythmLane): number {
    let count = 0;
    for (const active of this.laneById.values()) if (active === lane) count += 1;
    return count;
  }

  private laneHasCapacity(lane: RhythmLane): boolean {
    return this.laneInflight(lane) < this.laneCapacity(lane);
  }

  private async claimDue(now: Date, gen: number): Promise<readonly string[]> {
    if (this.stopping || gen !== this.generation) return [];
    if (!this.configStore.getConfig().rhythmsEnabled) return [];
    const rhythms = await this.repos.listRhythms();
    if (this.stopping || gen !== this.generation) return [];
    const firedIds: string[] = [];
    let deferred = false;

    for (const rhythm of rhythms) {
      if (this.stopping || gen !== this.generation) break;
      if (!this.configStore.getConfig().rhythmsEnabled) break;
      if (!rhythm.enabled || this.inflight.has(rhythm.id)) continue;
      const scheduledAt = rhythm.nextRunAt
        ? new Date(rhythm.nextRunAt)
        : rhythm.runOnce && rhythm.runAt
          ? new Date(rhythm.runAt)
          : null;
      if (!scheduledAt || Number.isNaN(scheduledAt.getTime())) {
        const next = nextScheduledIso(rhythm, now);
        if (next) await this.writeRunState(rhythm.id, { nextRunAt: next });
        continue;
      }
      if (scheduledAt.getTime() > now.getTime()) continue;

      const lane = laneOf(rhythm);
      if (lane === "agent") {
        const misfireGraceMs = this.options?.misfireGraceMs;
        if (misfireGraceMs && misfireGraceMs > 0 && now.getTime() - scheduledAt.getTime() > misfireGraceMs) {
          const next = nextScheduledIso(rhythm, now);
          await this.writeRunState(rhythm.id, {
            nextRunAt: next,
            ...(rhythm.runOnce ? { enabled: false } : {}),
            lastStatus: "skipped",
            lastError: "错过计划触发窗口（已跳过补跑，等待下次计划时间）。",
          });
          continue;
        }
        const bootAgentDelayMs = this.options?.bootAgentDelayMs;
        if (bootAgentDelayMs && bootAgentDelayMs > 0 && this.startedAtMs !== null && now.getTime() - this.startedAtMs < bootAgentDelayMs) {
          deferred = true;
          continue;
        }
        if (this.options?.isUserInteractiveBusy?.()) {
          deferred = true;
          continue;
        }
      }
      if (!this.laneHasCapacity(lane)) { deferred = true; continue; }
      const gate = lane === "agent" && this.events?.beforeAgentClaim
        ? await this.events.beforeAgentClaim(rhythm, now)
        : undefined;
      // A manual trigger can finish during the gate; a schedule can also be edited or disabled.
      // Re-read the exact due slot before acting on either an allow or a denial, including host
      // actions (an earlier rhythm's async gate may have made this list snapshot stale).
      const fresh = await this.repos.getRhythm(rhythm.id);
      if (this.stopping || gen !== this.generation) break;
      if (!this.configStore.getConfig().rhythmsEnabled) break;
      if (!fresh || !fresh.enabled || this.inflight.has(rhythm.id) ||
        fresh.nextRunAt !== rhythm.nextRunAt || fresh.lastRunAt !== rhythm.lastRunAt ||
        laneOf(fresh) !== lane) continue;
      // A stale runningSince is not a live claim; the in-memory lock is authoritative here.
      if (gate && !gate.allow) {
        const next = gate.pause ? null : nextScheduledIso(fresh, now);
        await this.writeRunState(fresh.id, { nextRunAt: next, lastStatus: "skipped", lastError: gate.reason ?? "已跳过", ...(gate.pause || fresh.runOnce ? { enabled: false } : {}) });
        continue;
      }
      if (!this.laneHasCapacity(lane)) { deferred = true; continue; }
      let targetResourcePath: string | null = null;
      let leaseParentThreadId: string | null = null;
      if (fresh.targetRef?.startsWith("goal:") || fresh.targetRef?.startsWith("task:") || fresh.goalId) {
        const goalId = fresh.targetRef?.startsWith("goal:")
          ? fresh.targetRef.slice("goal:".length).trim()
          : (fresh.goalId ?? null);
        const boundGoal = goalId ? await this.repos.getGoal(goalId).catch(() => null) : null;
        targetResourcePath = boundGoal?.workspacePath?.trim() || this.configStore.getConfig().defaultWorkspacePath || null;
        // Attribution goes to the rhythm's own lane when it already exists; the very first run has
        // no lane yet and leases unattributed — the wake creates it right after.
        leaseParentThreadId =
          fresh.sessionMode === "goal" && boundGoal?.threadId
            ? boundGoal.threadId
            : (await this.repos.getThreadByRhythmId(fresh.id).catch(() => null))?.id ?? null;
      }
      let acquiredLease: import("../domain/resourceLeaseCoordinator").ResourceLeaseRecord | null = null;
      if (targetResourcePath && this.events?.leaseCoordinator) {
        const leaseResult = await this.events.leaseCoordinator.acquire({
          resourcePath: targetResourcePath,
          resourceKind: "workspace",
          mode: "shared_read",
          ownerKind: "rhythm",
          ownerId: fresh.id,
          parentThreadId: leaseParentThreadId,
          policy: "skip",
        });
        if (leaseResult.outcome !== "acquired" || !leaseResult.lease) {
          deferred = true;
          await this.writeRunState(fresh.id, {
            lastStatus: "skipped",
            lastError: leaseResult.reason ?? "目标工作目录正被其他任务占用，本轮跳过。",
          });
          continue;
        }
        acquiredLease = leaseResult.lease;
      }
      const releaseAcquiredLease = (): void => {
        if (!acquiredLease || !this.events?.leaseCoordinator) return;
        void this.events.leaseCoordinator
          .releaseAfterCleanup(
            { leaseToken: acquiredLease.leaseToken, ownerKind: acquiredLease.ownerKind, ownerId: acquiredLease.ownerId },
            true,
          )
          .catch(() => undefined);
      };
      // Goal lookup and lease acquisition above are asynchronous. A manual trigger may have claimed
      // this rhythm while either was pending, so revalidate after the final await before claim().
      const latest = await this.repos.getRhythm(fresh.id);
      if (this.stopping || gen !== this.generation) {
        releaseAcquiredLease();
        break;
      }
      if (!latest || !latest.enabled || this.inflight.has(latest.id) ||
        latest.nextRunAt !== fresh.nextRunAt || latest.lastRunAt !== fresh.lastRunAt ||
        laneOf(latest) !== lane || !this.laneHasCapacity(lane)) {
        releaseAcquiredLease();
        continue;
      }
      try {
        this.claim(latest, now, false);
      } catch (error) {
        releaseAcquiredLease();
        throw error;
      }
      if (acquiredLease && this.events?.leaseCoordinator) {
        const coordinator = this.events.leaseCoordinator;
        const owner = { leaseToken: acquiredLease.leaseToken, ownerKind: acquiredLease.ownerKind, ownerId: acquiredLease.ownerId };
        const finishedPromise = this.running.get(latest.id);
        if (finishedPromise) {
          const stopHeartbeat = coordinator.startHeartbeat(owner, {
            intervalMs: 30_000,
            ttlMs: 5 * 60_000,
            onFailure: (err) => {
              console.warn(
                `[Jinn Rhythm] Lease heartbeat failed for ${latest.id}: ${err instanceof Error ? err.message : String(err)}`,
              );
            },
            onLost: () => {
              console.warn(`[Jinn Rhythm] Lease ownership lost for ${latest.id}; cancelling active run to prevent split-brain.`);
              void this.cancelRhythm(latest.id).catch(() => undefined);
            },
          });
          void finishedPromise.finally(() => {
            stopHeartbeat();
            void coordinator.releaseAfterCleanup(owner, true).catch(() => undefined);
          });
        } else {
          void coordinator.releaseAfterCleanup(owner, true).catch(() => undefined);
        }
      }
      firedIds.push(latest.id);
    }
    this.hasDeferredDue = deferred;
    return firedIds;
  }

  /** Marks the rhythm in flight, persists the claim slot fail-closed, then executes in background. */
  private claim(rhythm: RhythmRecord, now: Date, propagateError: boolean): { readonly claimed: Promise<void>; readonly settled: Promise<void> } {
    let resolveClaimed!: () => void;
    let rejectClaimed!: (error: unknown) => void;
    const claimed = new Promise<void>((resolve, reject) => {
      resolveClaimed = resolve;
      rejectClaimed = reject;
    });
    this.inflight.add(rhythm.id);
    this.laneById.set(rhythm.id, laneOf(rhythm));
    const control: ActiveRunControl = { abortController: new AbortController(), cancelled: false, holds: [] };
    this.controls.set(rhythm.id, control);
    const tentativeNext = rhythm.enabled ? nextScheduledIso(rhythm, now) : null;

    const run = (async () => {
      try {
        // Fail-closed: if persisting the claimed slot fails, NEVER invoke the executor.
        try {
          await this.writeRunState(rhythm.id, {
            lastRunAt: now.toISOString(),
            nextRunAt: tentativeNext,
            runningSince: now.toISOString(),
            // A new run: the conversation the record names is its own, from the moment it binds one.
            // Until 2026-12-14 the run before's stayed there until then, and a run that failed before
            // it had a conversation was reported with that one, as if it had written there.
            lastThreadId: null,
          });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          console.warn(`[Jinn Rhythm] claim persistence failed for ${rhythm.id}; refusing to execute: ${message}`);
          if (propagateError) rejectClaimed(err);
          else resolveClaimed();
          return;
        }
        resolveClaimed();
        await this.execute(rhythm, now, control, propagateError);
      } finally {
        // A timeout or cancel ends the wait, not the work: keep the lane slot until it really settles.
        await Promise.allSettled(control.holds);
      }
    })().finally(() => {
      this.inflight.delete(rhythm.id);
      this.laneById.delete(rhythm.id);
      this.running.delete(rhythm.id);
      this.controls.delete(rhythm.id);
      this.changes.notify("rhythms");
      // Drain deferred due rhythms immediately once a global concurrency slot opens up.
      if (this.hasDeferredDue && this.timer) {
        this.hasDeferredDue = false;
        void this.tick().catch(() => undefined);
      }
    });
    this.running.set(rhythm.id, run);
    return { claimed, settled: run };
  }

  /** What is written when a run ends other than well, by what ended it. */
  private async recordOutcome(rhythm: RhythmRecord, startedAt: Date, control: ActiveRunControl, err: unknown): Promise<void> {
    const latest = await this.repos.getRhythm(rhythm.id);
    if (!latest) return;
    const message = err instanceof Error ? err.message : String(err);
    const isCancelled = control.cancelled || (err instanceof RhythmRunError && err.kind === "cancelled");
    const isTimeout = err instanceof RhythmRunError && err.kind === "timeout";
    const lastThreadId = control.boundThreadId ? { lastThreadId: control.boundThreadId } : {};
    const nextRun = (mayRunAgain: boolean): string | null =>
      mayRunAgain && latest.enabled ? nextScheduledIso(latest, this.clock()) : null;
    if (isCancelled) {
      await this.writeRunState(rhythm.id, {
        lastRunAt: startedAt.toISOString(),
        nextRunAt: nextRun(true),
        lastError: message,
        runningSince: null,
        lastStatus: "cancelled",
        ...lastThreadId,
      });
      this.events?.onRunSettled?.(latest, { status: "cancelled", threadId: control.boundThreadId, error: message });
      return;
    }
    // A skipped run is a fact about this occurrence, not a failure of the rhythm: no strike, no pause.
    if (err instanceof RhythmRunError && err.kind === "skipped") {
      await this.writeRunState(rhythm.id, {
        lastRunAt: startedAt.toISOString(),
        nextRunAt: nextRun(true),
        lastError: message,
        runningSince: null,
        lastStatus: "skipped",
        ...lastThreadId,
      });
      this.events?.onRunSettled?.(latest, { status: "skipped", error: message });
      return;
    }
    const nextFailures = latest.consecutiveFailures + 1;
    const tripped = nextFailures >= MAX_CONSECUTIVE_FAILURES;
    await this.writeRunState(rhythm.id, {
      lastRunAt: startedAt.toISOString(),
      nextRunAt: nextRun(!tripped),
      consecutiveFailures: nextFailures,
      lastError: message,
      runningSince: null,
      lastStatus: isTimeout ? "timeout" : "failed",
      ...(tripped ? { enabled: false } : {}),
      ...lastThreadId,
    });
    this.events?.onRunSettled?.(latest, { status: isTimeout ? "timeout" : "failed", threadId: control.boundThreadId, error: message });
    if (tripped) this.events?.onCircuitTripped?.(latest, message);
  }

  /** The one place the scheduler writes a rhythm's run state; each write is told to the pages. */
  private async writeRunState(
    rhythmId: string,
    state: Parameters<JinnRepositories["updateRhythmRunState"]>[1],
  ): Promise<void> {
    await this.repos.updateRhythmRunState(rhythmId, state);
    this.changes.notify("rhythms");
  }

  /** Starts a rhythm now and returns after its claim is durably recorded, not after the Agent turn ends. */
  async startNow(rhythmId: string): Promise<void> {
    const { claimed, settled } = await this.claimManually(rhythmId);
    // The background run records its own failure; attach a handler so the UI's fire-and-observe
    // contract never leaves a rejected Promise unhandled.
    void settled.catch(() => undefined);
    await claimed;
  }

  /** Runs a rhythm now and waits for the real run to settle; retained for Agent-facing callers. */
  async triggerNow(rhythmId: string): Promise<void> {
    const { claimed, settled } = await this.claimManually(rhythmId);
    await claimed;
    await settled;
  }

  private async claimManually(rhythmId: string): Promise<{ readonly claimed: Promise<void>; readonly settled: Promise<void> }> {
    const rhythm = await this.repos.getRhythm(rhythmId);
    if (!rhythm) throw new Error(`未找到定时任务 ${rhythmId}`);
    // Checked and claimed together, with no await in between: a tick cannot slip in the same rhythm.
    if (this.inflight.has(rhythm.id)) {
      throw new Error(`定时任务「${rhythm.title}」正在运行中，请稍候。`);
    }
    const lane = laneOf(rhythm);
    if (!this.laneHasCapacity(lane)) {
      throw new Error(
        lane === "host"
          ? `系统任务已满：已有 ${DEFAULT_MAX_CONCURRENT_HOST_ACTIONS} 条在运行。请等它们完成后再试。`
          : `当前已有 ${this.laneInflight(lane)} 条定时任务正在运行，已达到全局并发上限（${this.laneCapacity(lane)}）。请等待其完成或停止后再触发。`,
      );
    }
    return this.claim(rhythm, this.clock(), true);
  }

  private async execute(
    rhythm: RhythmRecord,
    startedAt: Date,
    control: ActiveRunControl,
    propagateError: boolean,
  ): Promise<void> {
    const ctx: RhythmExecutionContext = {
      signal: control.abortController.signal,
      registerCancel: (fn) => {
        control.cancelFn = fn;
        if (control.cancelled) void Promise.resolve(fn()).catch(() => undefined);
      },
      onThreadBound: async (threadId) => {
        // Only advertise the binding to outcome recording after it is durable. Otherwise a failed
        // bind would be retried as part of recordOutcome and could hide the actual run failure too.
        await this.writeRunState(rhythm.id, { lastThreadId: threadId });
        control.boundThreadId = threadId;
      },
      holdUntilSettled: (work) => {
        control.holds.push(work);
      },
    };
    try {
      let run = this.executor(rhythm, ctx);
      // Host actions run on the host's own clock: the scheduler bounds them even if a source never settles.
      if (laneOf(rhythm) === "host") {
        const minutes =
          typeof rhythm.timeoutMinutes === "number" && rhythm.timeoutMinutes > 0
            ? Math.min(240, rhythm.timeoutMinutes)
            : 10;
        const timeoutError = new RhythmRunError("timeout", `系统任务执行超过 ${minutes} 分钟上限，已自动中止。`);
        const timeout = new Promise<never>((_, reject) => {
          control.timeoutTimer = setTimeout(() => {
            // Only the wait is ended; `cancelled` stays false, so this records as a timeout, not a stop.
            control.abortController.abort(timeoutError);
            reject(timeoutError);
          }, minutes * 60_000);
        });
        run = Promise.race([run, timeout]);
      }
      const result = await run;
      if (control.cancelled) {
        throw new RhythmRunError("cancelled", "定时任务执行已被手动停止。");
      }
      const latest = await this.repos.getRhythm(rhythm.id);
      if (!latest) return;
      // A run that reached its end with a step parked for the person is neither a failure nor a
      // clean completion. The rhythm says that is how it went, and stays on its schedule.
      const needsUser = Boolean(result && typeof result === "object" && result.needsUser === true);
      const noProgress = Boolean(result && typeof result === "object" && result.noProgress === true);
      const warning = result && typeof result === "object" && typeof result.warning === "string" ? result.warning : null;
      const summary = result && typeof result === "object" && typeof result.summary === "string" ? result.summary : undefined;
      try {
        await this.writeRunState(rhythm.id, {
          lastRunAt: startedAt.toISOString(),
          // It ran through to its end, waiting for the person included: from here "it has not
          // really run since …" can be told from "it fired".
          lastCompletedAt: startedAt.toISOString(),
          nextRunAt: latest.enabled ? nextScheduledIso(latest, this.clock()) : null,
          ...(latest.runOnce ? { enabled: false } : {}),
          consecutiveFailures: 0,
          lastError: warning,
          runningSince: null,
          lastStatus: needsUser ? "needs_user" : noProgress ? "no_progress" : "completed",
          ...(control.boundThreadId ? { lastThreadId: control.boundThreadId } : {}),
        });
      } catch (writeError) {
        // The run finished and only its record failed. That is not a run that failed: nothing is
        // written as one (until 2026-12-14 the database's own error became the run's reason, and
        // three such hiccups switched the rhythm off). The row keeps saying the rhythm is running,
        // which a request by hand reads as "no outcome read", and the next tick sets right.
        console.error(`[Jinn Rhythm] could not record how ${rhythm.id} ended: ${String(writeError)}`);
        return;
      }
      this.events?.onRunSettled?.(latest, {
        status: needsUser ? "needs_user" : noProgress ? "no_progress" : "completed",
        threadId: control.boundThreadId,
        ...(summary ? { summary } : {}),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      try {
        await this.recordOutcome(rhythm, startedAt, control, err);
      } catch (recordError) {
        // The outcome could not be written down. The run still ends here, and the row keeps saying
        // the rhythm is running: the next start finds it and marks it as needing a check, which is
        // the truth. Nothing is claimed about a state that could not be saved.
        console.error(`[Jinn Rhythm] could not record how ${rhythm.id} ended (${message}): ${String(recordError)}`);
      }
      if (propagateError) throw err;
    } finally {
      if (control.timeoutTimer) {
        clearTimeout(control.timeoutTimer);
        control.timeoutTimer = undefined;
      }
    }
  }
}
