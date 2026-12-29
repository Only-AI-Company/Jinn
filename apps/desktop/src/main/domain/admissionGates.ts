export interface GateAcquireOptions {
  readonly maxConcurrency?: number;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface GatePermit {
  readonly key: string;
  readonly waitMs: number;
  release(): void;
}

interface Waiter {
  readonly resolve: (permit: GatePermit) => void;
  readonly reject: (error: Error) => void;
  readonly enqueuedAt: number;
  readonly cleanup: () => void;
  settled: boolean;
}

/**
 * Bounded per-key admission semaphore (used for `resourcePoolId` quota/rate protection).
 * Supports immediate queue removal on `AbortSignal` cancellation without leaking permits.
 */
export class PoolAdmissionGate {
  private readonly inflightByKey = new Map<string, number>();
  private readonly queuesByKey = new Map<string, Waiter[]>();

  constructor(private readonly defaultMaxConcurrency = 4) {}

  inflightCount(key: string): number {
    return this.inflightByKey.get(key) ?? 0;
  }

  queuedCount(key: string): number {
    return this.queuesByKey.get(key)?.length ?? 0;
  }

  async acquire(rawKey: string, options: GateAcquireOptions = {}): Promise<GatePermit> {
    const key = rawKey.trim() || "default";
    const capacity = Math.max(1, Math.floor(options.maxConcurrency ?? this.defaultMaxConcurrency));
    if (options.signal?.aborted) {
      throw new Error(`资源池「${key}」排队期间已取消。`);
    }

    const current = this.inflightByKey.get(key) ?? 0;
    if (current < capacity) {
      this.inflightByKey.set(key, current + 1);
      return this.createPermit(key, 0);
    }

    const enqueuedAt = Date.now();
    return new Promise<GatePermit>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      const waiter: Waiter = {
        resolve,
        reject,
        enqueuedAt,
        settled: false,
        cleanup: () => {
          if (timer !== null) {
            clearTimeout(timer);
            timer = null;
          }
          options.signal?.removeEventListener("abort", onAbort);
        },
      };

      const onAbort = (): void => {
        if (waiter.settled) return;
        waiter.settled = true;
        waiter.cleanup();
        this.removeWaiter(key, waiter);
        reject(new Error(`资源池「${key}」排队期间已取消。`));
      };

      if (options.timeoutMs !== undefined && options.timeoutMs > 0) {
        timer = setTimeout(() => {
          if (waiter.settled) return;
          waiter.settled = true;
          waiter.cleanup();
          this.removeWaiter(key, waiter);
          reject(new Error(`等待资源池「${key}」准入超时（${options.timeoutMs}ms）。`));
        }, options.timeoutMs);
        timer.unref?.();
      }

      options.signal?.addEventListener("abort", onAbort, { once: true });

      const queue = this.queuesByKey.get(key) ?? [];
      queue.push(waiter);
      this.queuesByKey.set(key, queue);
    });
  }

  private removeWaiter(key: string, target: Waiter): void {
    const queue = this.queuesByKey.get(key);
    if (!queue) return;
    const idx = queue.indexOf(target);
    if (idx >= 0) queue.splice(idx, 1);
    if (queue.length === 0) this.queuesByKey.delete(key);
  }

  private createPermit(key: string, waitMs: number): GatePermit {
    let released = false;
    return {
      key,
      waitMs,
      release: () => {
        if (released) return;
        released = true;
        const queue = this.queuesByKey.get(key);
        while (queue && queue.length > 0) {
          const next = queue.shift()!;
          if (queue.length === 0) this.queuesByKey.delete(key);
          if (next.settled) continue;
          next.settled = true;
          next.cleanup();
          next.resolve(this.createPermit(key, Math.max(0, Date.now() - next.enqueuedAt)));
          return;
        }
        const remaining = (this.inflightByKey.get(key) ?? 1) - 1;
        if (remaining <= 0) this.inflightByKey.delete(key);
        else this.inflightByKey.set(key, remaining);
      },
    };
  }
}

/**
 * Independent concurrency gate for ACP process startup / session handshake.
 * Prevents cold-start storms while honoring cancellation while queued.
 */
export class AcpStartGate {
  private readonly inner: PoolAdmissionGate;

  constructor(private readonly maxConcurrency = 2) {
    this.inner = new PoolAdmissionGate(Math.max(1, Math.floor(maxConcurrency)));
  }

  inflightCount(): number {
    return this.inner.inflightCount("acp_start");
  }

  queuedCount(): number {
    return this.inner.queuedCount("acp_start");
  }

  acquire(options: Omit<GateAcquireOptions, "maxConcurrency"> = {}): Promise<GatePermit> {
    return this.inner.acquire("acp_start", {
      maxConcurrency: this.maxConcurrency,
      ...options,
    });
  }
}
