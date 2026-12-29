import type { BrowserAgentStatus } from "@shared/ipc";

interface ControlWaiter {
  readonly resolve: () => void;
  readonly reject: (error: Error) => void;
  readonly signal?: AbortSignal;
  readonly profileId?: string;
  readonly threadId?: string;
  readonly onAbort?: () => void;
}

const IDLE_STATUS: BrowserAgentStatus = {
  mode: "idle",
  tabId: null,
  actionLabel: null,
  reason: null,
};

/**
 * Single state machine for who controls the embedded browser right now (`idle` / `acting` /
 * `user_control` / `handoff`), inspired by ChatGPT Atlas / Operator live take-over.
 *
 * Four state-machine guards:
 * 1. Explicit modes + `disposed` terminal state so shutdown settles every waiter cleanly.
 * 2. Action tokens prevent an older out-of-order `endAction` from clearing a newer active action.
 * 3. Waiters attach one-shot abort listeners and detach them on resume so Stop cancels cleanly with zero leaks.
 * 4. `takeOver` / `handBack` are idempotent and never lose a pending handoff reason.
 */
export class BrowserControlGate {
  private status: BrowserAgentStatus = IDLE_STATUS;
  private activeToken = 0;
  private disposed = false;
  private readonly waiters = new Set<ControlWaiter>();
  private readonly listeners = new Set<(status: BrowserAgentStatus) => void>();

  constructor(private readonly profileControlled?: (profileId: string, threadId?: string) => boolean) {}

  current(): BrowserAgentStatus {
    return this.status;
  }

  isUserInControl(): boolean {
    return this.status.mode === "user_control" || this.status.mode === "handoff";
  }

  onChanged(listener: (status: BrowserAgentStatus) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Pauses all agent browser mutations until the user hands control back (or stops the turn). */
  takeOver(tabId: string | null, reason?: string, threadId?: string): void {
    if (this.disposed) return;
    if (this.status.mode === "user_control" && this.status.tabId === tabId && (!reason || this.status.reason === reason)) {
      return;
    }
    this.setStatus({
      mode: "user_control",
      threadId,
      tabId: tabId ?? this.status.tabId,
      actionLabel: null,
      reason: reason?.trim() || "你已接管浏览器，自动操作已暂停。完成后点击下方按钮交还继续。",
    });
  }

  /** Marks that the agent requested a handoff (login / 2FA / CAPTCHA). */
  enterHandoff(tabId: string | null, reason: string, threadId?: string): void {
    if (this.disposed) return;
    this.setStatus({
      mode: "handoff",
      threadId,
      tabId,
      actionLabel: null,
      reason: reason.trim() || "需要你完成登录或验证。",
    });
  }

  /** Synchronous recheck after acquiring the execution lock; never waits with the lock held. */
  canRunNow(signal?: AbortSignal, profileId?: string, threadId?: string): boolean {
    if (this.disposed) throw new Error("内置浏览器已关闭，这次操作没有执行。");
    if (signal?.aborted) throw new Error("这一轮已经停止：这次操作没有发出去。");
    return !(profileId && this.profileControlled ? this.profileControlled(profileId, threadId) : this.isUserInControl());
  }

  /** Returns browser control to the agent and wakes every paused browser action. */
  handBack(): boolean {
    if (this.disposed || !this.isUserInControl()) return false;
    this.setStatus(IDLE_STATUS);
    this.refreshWaiters();
    return true;
  }

  /**
   * Waits while the user holds control (`user_control` or `handoff`). Returns immediately when idle
   * or acting. Rejects immediately if `signal` is aborted or the gate is disposed.
   */
  waitIfUserInControl(signal?: AbortSignal, profileId?: string, threadId?: string): Promise<void> {
    try {
      if (this.canRunNow(signal, profileId, threadId)) return Promise.resolve();
    } catch (error) {
      return Promise.reject(error);
    }
    return new Promise<void>((resolve, reject) => {
      const waiter: ControlWaiter = {
        resolve: () => {
          this.cleanupWaiter(waiter);
          resolve();
        },
        reject: (error) => {
          this.cleanupWaiter(waiter);
          reject(error);
        },
        signal,
        profileId,
        threadId,
        onAbort: signal
          ? () => {
              this.cleanupWaiter(waiter);
              reject(new Error("这一轮已经停止：等待交还浏览器已取消，这次操作没有执行。"));
            }
          : undefined,
      };
      if (signal && waiter.onAbort) {
        signal.addEventListener("abort", waiter.onAbort, { once: true });
      }
      this.waiters.add(waiter);
    });
  }

  /**
   * Marks the start of an agent browser action and returns a token for `endAction`.
   * Does not overwrite `user_control` / `handoff` (guard against races).
   */
  beginAction(tabId: string, actionLabel: string, threadId?: string): number {
    if (this.disposed) throw new Error("内置浏览器已关闭，这次操作没有执行。");
    const token = ++this.activeToken;
    if (this.isUserInControl()) return token;
    this.setStatus({
      mode: "acting",
      threadId,
      tabId,
      actionLabel,
      reason: null,
    });
    return token;
  }

  /** Clears `acting` only if `token` still owns the current action (guards against out-of-order completions). */
  endAction(token: number): void {
    if (this.disposed || token === 0 || token !== this.activeToken) return;
    if (this.status.mode !== "acting") return;
    this.setStatus(IDLE_STATUS);
  }

  /** Terminal state on app shutdown: rejects any waiting calls and stops further transitions. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.status = IDLE_STATUS;
    const error = new Error("内置浏览器已关闭，这次操作没有执行。");
    for (const waiter of Array.from(this.waiters)) {
      waiter.reject(error);
    }
    this.waiters.clear();
  }

  /** The manager's per-profile control state changed, even if the aggregate UI state did not. */
  refreshWaiters(): void {
    for (const waiter of Array.from(this.waiters)) {
      try {
        if (this.canRunNow(waiter.signal, waiter.profileId, waiter.threadId)) waiter.resolve();
      } catch (error) {
        waiter.reject(error instanceof Error ? error : new Error(String(error)));
      }
    }
  }

  private cleanupWaiter(waiter: ControlWaiter): void {
    this.waiters.delete(waiter);
    if (waiter.signal && waiter.onAbort) {
      waiter.signal.removeEventListener("abort", waiter.onAbort);
    }
  }

  private setStatus(next: BrowserAgentStatus): void {
    this.status = next;
    for (const listener of this.listeners) {
      listener(next);
    }
  }
}
