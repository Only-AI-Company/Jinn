import type { TaskRecord } from "@shared/domain";
import type { NotificationService } from "../notifications/notificationService";
import type { PiSessionHost } from "../pi/sessionHost";
import type { PendingStageUnlockEntry, TaskRepository } from "../storage/taskRepository";

/**
 * The stage-unlock consumer (V2.1 §3.3.3, F5). `pending_wake` is itself the durable retry marker:
 * after a stage completion commits, this drain re-checks every precondition, delivers the wake
 * (a notification for person-work, a conversation wake for agent/partner work), writes the
 * persistent mark under `groupKey = unlockKey`, and only then CASes the stage to `unlocked` —
 * without ever touching the parent's flow version. A failed or uncertain wake keeps `pending_wake`
 * untouched; startup recovery and the rhythm tick call the same drain, so there is no second
 * scheduler and no shadow state table.
 */

export interface StageUnlockWakeRequest {
  readonly threadId: string;
  readonly unlockKey: string;
  readonly parentTitle: string;
  readonly stageLabel: string;
}

export interface StageUnlockDrainDeps {
  readonly roomBlocked?: (id: string) => boolean;
  readonly reconcileWorkflow?: () => Promise<void>;
  readonly tasks: Pick<
    TaskRepository,
    | "listPendingStageUnlocks"
    | "evaluateStartedFlows"
    | "get"
    | "listChildren"
    | "getCollaboration"
    | "markStageUnlocked"
    | "rollbackStaleStageUnlock"
  >;
  readonly notifications: Pick<NotificationService, "publish" | "resolve"> & {
    /** Cross-status (unread/dismissed/settled) mark check — §3.4 冲突 8. */
    readonly hasGroupKey: (groupKey: string) => boolean;
  };
  /** The main-Agent wake: resolves ONLY when the woken turn actually completed (a steered message
   * counts as delivered); rejects on a failed/cancelled/truncated turn so F5 keeps `pending_wake`
   * for the next pass. Its message shape follows `wakeBossForFinishedJob` without touching that
   * function, whose send-failure behavior must NOT be copied here. */
  readonly wake: (request: StageUnlockWakeRequest) => Promise<void>;
  /** Told when a stage's unlock state changed, so open goal pages re-read immediately. */
  readonly changes?: { readonly notify: (domain: "goals") => void };
  /** Tests pin the clock; production callers omit it. */
  readonly now?: () => Date;
}

export interface StageUnlockDrainReport {
  readonly scanned: number;
  readonly rolledBack: number;
  readonly woken: number;
  readonly notified: number;
  readonly markedUnlocked: number;
  readonly keptPending: number;
  readonly stale: number;
}

/** What one pass accumulates before it is frozen into the reported result. */
interface DrainTally {
  scanned: number;
  rolledBack: number;
  woken: number;
  notified: number;
  markedUnlocked: number;
  keptPending: number;
  stale: number;
}

/** How a stage's next work is addressed: a person (notification) and/or the main Agent (wake). */
interface StageTargets {
  /** A member's collaboration card names the person as executor — they must act. */
  readonly notifyUser: boolean;
  /** Plain members and partner/agent-executor cards are driven by the main Agent. */
  readonly wakeAgent: boolean;
}

export class StageUnlockDelivery {
  private readonly draining = new Map<string, Promise<StageUnlockDrainReport>>();
  /** Wakes whose turn has not settled yet; later passes skip them instead of double-messaging. */
  private readonly waking = new Set<string>();
  private readonly wakeWorks = new Set<Promise<unknown>>();

  constructor(private readonly deps: StageUnlockDrainDeps) {}

  /** The coordinator delivers pending stage notifications before scanning a parent. */
  deliverPending(parentId?: string): Promise<StageUnlockDrainReport> {
    const key = parentId ?? "*";
    const existing = this.draining.get(key);
    if (existing) return existing;
    const work = this.run(parentId).finally(() => { this.draining.delete(key); });
    this.draining.set(key, work);
    return work;
  }

  /** Resolves once every wake launched so far has settled (its mark / accept-CAS included). */
  async whenWakesSettled(): Promise<void> {
    while (this.wakeWorks.size > 0) {
      await Promise.allSettled([...this.wakeWorks]);
    }
  }

  private async run(parentId?: string): Promise<StageUnlockDrainReport> {
    // Compensation first: a parent that started but never got its unlock evaluation (crash between
    // the two commits, an autonomous run's own claim path) is repaired here — idempotent, no bump.
    if (!parentId) await this.deps.tasks.evaluateStartedFlows();
    const entries = (await this.deps.tasks.listPendingStageUnlocks()).filter(entry => !parentId || entry.parentId === parentId);
    const report: DrainTally = { scanned: entries.length, rolledBack: 0, woken: 0, notified: 0, markedUnlocked: 0, keptPending: 0, stale: 0 };
    for (const entry of entries) {
      try {
        await this.consume(entry, report);
      } catch (error) {
        // Fail-safe (F5): the entry stays pending_wake and the next tick retries it. Nothing is
        // marked unlocked and no mark row is written on an uncertain delivery.
        report.keptPending += 1;
        console.warn(
          `[Jinn StageUnlock] ${entry.parentId}/${entry.stageId} kept pending_wake: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    return report;
  }

  private async consume(entry: PendingStageUnlockEntry, report: DrainTally): Promise<void> {
    const parent = await this.deps.tasks.get(entry.parentId);
    if (!parent) {
      // The flow's owner is gone; there is nothing left to unlock and nothing to repair.
      report.stale += 1;
      return;
    }
    if (parent.status === "cancelled") {
      if (await this.deps.tasks.rollbackStaleStageUnlock(entry)) {
        report.rolledBack += 1;
        this.deps.changes?.notify("goals");
      }
      return;
    }
    const stage = parent.stages?.items.find((item) => item.id === entry.stageId);
    if (!stage || stage.unlockStatus !== "pending_wake" || stage.unlockKey !== entry.unlockKey) {
      // Re-keyed or re-locked since the scan: a newer state owns this stage now.
      report.stale += 1;
      return;
    }
    if (this.waking.has(entry.unlockKey)) {
      // A previous pass already launched this wake and its turn is still running.
      return;
    }
    const children = await this.deps.tasks.listChildren(entry.parentId);
    const members = children.filter((child) => child.stepId === stage.id);
    if (!this.predecessorsAllDone(parent, stage.id, children)) {
      if (await this.deps.tasks.rollbackStaleStageUnlock(entry)) {
        report.rolledBack += 1;
        this.deps.changes?.notify("goals");
      }
      return;
    }
    // Already delivered earlier (the persistent mark survives restarts and dismissals): never wake
    // again — go straight to the accept-CAS (§3.3.3 唤醒已接受、置 unlocked 前崩溃 的核对路径).
    if (this.deps.notifications.hasGroupKey(entry.unlockKey)) {
      await this.applyAccept(entry, report);
      return;
    }
    const targets = await this.resolveTargets(members);
    let casApplied: boolean | null = null; // null = nobody ran the accept-CAS yet
    if (targets.notifyUser) {
      const published = this.deps.notifications.publish({
        groupKey: entry.unlockKey,
        kind: "stage_unlocked",
        source: `task:${parent.id}`,
        title: `「${stage.label}」已就绪，等你处理`,
        detail: `任务「${parent.title}」的下一阶段已解锁；可直接开始或安排执行。`,
        target: { page: "goals", ref: `task:${parent.id}` },
      });
      if (published === null) throw new Error("唤醒通知写入失败（引用无效）；保留待重试。");
      report.notified += 1;
      casApplied = await this.applyAccept(entry, report);
    }
    if (!targets.wakeAgent) {
      if (casApplied === null) await this.applyAccept(entry, report);
      return;
    }
    if (!parent.threadId || this.deps.roomBlocked?.(parent.threadId)) {
      // No conversation to wake: the person is the fallback channel (structure, not policy).
      if (!targets.notifyUser) {
        const published = this.deps.notifications.publish({
          groupKey: entry.unlockKey,
          kind: "stage_unlocked",
          source: `task:${parent.id}`,
          title: `「${stage.label}」已就绪`,
          detail: `任务「${parent.title}」的下一阶段已解锁；当前没有可唤醒的执行对话，请到工作台安排执行。`,
          target: { page: "goals", ref: `task:${parent.id}` },
        });
        if (published === null) throw new Error("唤醒通知写入失败（引用无效）；保留待重试。");
        report.notified += 1;
        casApplied = await this.applyAccept(entry, report);
      }
      return;
    }
    // The wake runs in the background: a wake settles only after the woken turn ends, and waiting
    // for it here would serialize sibling stages' wakes behind whole turns. The mark row and the
    // accept-CAS land once the turn COMPLETED — a failed/cancelled/truncated turn throws instead,
    // so the stage stays pending_wake and the next pass retries (F5). Worst case after a crash
    // between accept and the mark write: one duplicate reminder — never a duplicate dispatch
    // (collaboration dispatch uniqueness bounds the real work, §3.4 冲突 5).
    const request = {
      threadId: parent.threadId,
      unlockKey: entry.unlockKey,
      parentTitle: parent.title,
      stageLabel: stage.label,
    };
    this.waking.add(entry.unlockKey);
    const work = this.deps.wake(request)
      .then(async () => {
        report.woken += 1;
        if (casApplied !== null) return; // the user branch already retracted or opened the stage
        const mark = this.deps.notifications.publish({
          groupKey: entry.unlockKey,
          kind: "stage_unlocked",
          source: `task:${parent.id}`,
          title: `「${stage.label}」已就绪`,
          detail: `任务「${parent.title}」的下一阶段已解锁，主 Agent 已收到继续推进的通知。`,
          target: { page: "goals", ref: `task:${parent.id}` },
        });
        if (mark === null) throw new Error("唤醒标记写入失败（引用无效）；保留待重试。");
        casApplied = await this.applyAccept(entry, report);
        if (casApplied && this.deps.reconcileWorkflow) {
          void this.deps.reconcileWorkflow().catch(error => console.warn("[Jinn StageUnlock] reconcile failed", error));
        }
      })
      .catch((error: unknown) => {
        report.keptPending += 1;
        console.warn(
          `[Jinn StageUnlock] ${entry.parentId}/${entry.stageId} kept pending_wake: ${error instanceof Error ? error.message : String(error)}`,
        );
      })
      .finally(() => {
        this.waking.delete(entry.unlockKey);
      });
    this.wakeWorks.add(work);
    void work.finally(() => {
      this.wakeWorks.delete(work);
    });
  }

  /**
   * The accept-CAS: `pending_wake → unlocked` with the same key, zero flow-version change (F1).
   * When the CAS loses — the stage was re-locked or re-keyed while the wake was out — any row
   * just written for the old key is retracted so the person never sees a "已就绪" notification
   * pointing at a locked stage.
   */
  private async applyAccept(entry: PendingStageUnlockEntry, report: DrainTally): Promise<boolean> {
    const applied = await this.deps.tasks.markStageUnlocked({
      parentId: entry.parentId,
      stageId: entry.stageId,
      unlockKey: entry.unlockKey,
      unlockedAt: (this.deps.now ?? (() => new Date()))().toISOString(),
    });
    if (applied) {
      report.markedUnlocked += 1;
      this.deps.changes?.notify("goals");
    } else {
      this.deps.notifications.resolve(entry.unlockKey);
      report.stale += 1;
    }
    return applied;
  }

  /** Every earlier stage must still be fully done (`cancelled` is NOT done) before delivery. */
  private predecessorsAllDone(parent: TaskRecord, stageId: string, children: readonly TaskRecord[]): boolean {
    const stages = parent.stages?.items ?? [];
    const index = stages.findIndex((stage) => stage.id === stageId);
    if (index <= 0) return true;
    const doneByStage = new Map<string, boolean>(stages.map((stage) => [stage.id, true]));
    for (const child of children) {
      if (child.stepId === null || child.status === "done") continue;
      doneByStage.set(child.stepId, false);
    }
    return stages.slice(0, index).every((stage) => doneByStage.get(stage.id) === true);
  }

  /**
   * Who a stage's work is addressed to: every user-executor card sends the person a notification,
   * everything else (plain members, partner/agent-executor cards) is driven by the main Agent —
   * a mixed stage informs both. (The plan's third branch, "无协作卡且标定待人处理", waits on the
   * assignee field that W02 introduces; today a card-less member is main-Agent work.)
   */
  private async resolveTargets(members: readonly TaskRecord[]): Promise<StageTargets> {
    let notifyUser = false;
    // An empty stage wakes the main Agent too: "ready with nothing in it" is exactly when someone
    // must fill or plan it.
    let wakeAgent = members.length === 0;
    for (const child of members) {
      const card = await this.deps.tasks.getCollaboration(child.id);
      if (card?.roles.executor.kind === "user") notifyUser = true;
      else if (!card) wakeAgent = true;
    }
    return { notifyUser, wakeAgent };
  }
}

/**
 * Builds the wake callback over the real session host. Unlike `sendMessage` (which resolves even
 * when the turn it started ends failed), the acceptance here reads the REAL turn outcome: steered
 * counts as delivered, any other non-completed end throws so the drain keeps `pending_wake` and
 * retries (F5).
 */
export function createStageUnlockWake(
  sessionHost: Pick<PiSessionHost, "acceptMessage">,
): (request: StageUnlockWakeRequest) => Promise<void> {
  return async (request) => {
    // Same discipline as `wakeBossForFinishedJob`: stage labels and titles are user-authored text,
    // carried as untrusted blocks; the ask itself never approves an irreversible outbound action.
    const accepted = await sessionHost.acceptMessage({
      threadId: request.threadId,
      text: `任务「${request.parentTitle}」的阶段「${request.stageLabel}」已解锁。请作为主 Agent 核对该阶段的前置成果与子任务清单，并推进该阶段的工作：需要委派时走协作派发，需要用户决策时如实转达；不要凭空宣称已开始或已完成。`,
      authorLabel: "阶段已解锁",
      untrustedBlocks: [{ source: `stage_unlock:${request.unlockKey}`, content: `父任务：${request.parentTitle}\n阶段：${request.stageLabel}` }],
      triggerSource: "worker_callback",
    });
    if (accepted.kind === "steered") return; // handed into the running turn: the Agent WILL read it
    const outcome = await accepted.outcome;
    if (outcome.status !== "completed") {
      throw new Error(
        `唤醒回合没有完成（${outcome.status}${outcome.error ? `：${outcome.error}` : ""}）；主 Agent 可能没有读到推进请求，保留待重试。`,
      );
    }
  };
}
