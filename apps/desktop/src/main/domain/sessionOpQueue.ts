export interface SessionOpQueueOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

interface QueuedOperation {
  readonly run: () => void;
  readonly cancel: (error: Error) => void;
  settled: boolean;
}

interface SessionLane {
  busy: boolean;
  readonly queue: QueuedOperation[];
}

/**
 * Per-session serialized execution queue (e.g. keyed by `externalSessionId`).
 * Operations sharing the same session key execute strictly one at a time in FIFO order;
 * operations for distinct sessions run fully in parallel. Idle lanes are evicted immediately
 * once drained so memory stays bounded.
 */
export class SessionOpQueue {
  private readonly lanes = new Map<string, SessionLane>();

  isBusy(rawSessionKey: string): boolean {
    const key = rawSessionKey.trim();
    return key.length > 0 && this.lanes.get(key)?.busy === true;
  }

  pendingCount(rawSessionKey: string): number {
    const key = rawSessionKey.trim();
    if (!key) return 0;
    return this.lanes.get(key)?.queue.length ?? 0;
  }

  activeSessionCount(): number {
    return this.lanes.size;
  }

  enqueue<T>(
    rawSessionKey: string,
    operation: () => Promise<T>,
    options: SessionOpQueueOptions = {},
  ): Promise<T> {
    const key = rawSessionKey.trim();
    if (!key) {
      return Promise.reject(new Error("SessionOpQueue 需要非空的 sessionKey。"));
    }
    if (options.signal?.aborted) {
      return Promise.reject(new Error(`会话「${key}」操作在排队前已取消。`));
    }

    let lane = this.lanes.get(key);
    if (!lane) {
      lane = { busy: false, queue: [] };
      this.lanes.set(key, lane);
    }

    if (!lane.busy) {
      return this.executeOnLane(key, lane, operation);
    }

    return new Promise<T>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      const cleanup = (): void => {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        options.signal?.removeEventListener("abort", onAbort);
      };

      const entry: QueuedOperation = {
        settled: false,
        run: () => {
          if (entry.settled) return;
          entry.settled = true;
          cleanup();
          void this.executeOnLane(key, lane, operation).then(resolve, reject);
        },
        cancel: (error: Error) => {
          if (entry.settled) return;
          entry.settled = true;
          cleanup();
          this.removeEntry(key, lane, entry);
          reject(error);
        },
      };

      const onAbort = (): void => {
        entry.cancel(new Error(`会话「${key}」操作在排队等待期间已取消。`));
      };

      if (options.timeoutMs !== undefined && options.timeoutMs > 0) {
        timer = setTimeout(() => {
          entry.cancel(new Error(`等待会话「${key}」前序操作超时（${options.timeoutMs}ms）。`));
        }, options.timeoutMs);
        timer.unref?.();
      }

      options.signal?.addEventListener("abort", onAbort, { once: true });
      lane.queue.push(entry);
    });
  }

  private async executeOnLane<T>(key: string, lane: SessionLane, operation: () => Promise<T>): Promise<T> {
    lane.busy = true;
    try {
      return await operation();
    } finally {
      this.advanceLane(key, lane);
    }
  }

  private advanceLane(key: string, lane: SessionLane): void {
    while (lane.queue.length > 0) {
      const next = lane.queue.shift()!;
      if (next.settled) continue;
      next.run();
      return;
    }
    lane.busy = false;
    if (lane.queue.length === 0) {
      this.lanes.delete(key);
    }
  }

  private removeEntry(key: string, lane: SessionLane, target: QueuedOperation): void {
    const idx = lane.queue.indexOf(target);
    if (idx >= 0) lane.queue.splice(idx, 1);
    if (!lane.busy && lane.queue.length === 0) {
      this.lanes.delete(key);
    }
  }
}
