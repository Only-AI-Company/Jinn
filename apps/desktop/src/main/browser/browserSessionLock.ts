import type { BrowserControlGate } from "./browserControlGate";

/**
 * Per-thread browser identity ownership and abortable tool-serialization lock.
 *
 * Ensures concurrent threads / rhythms each retain their own browser identity and per-run explicit
 * switch pin without overwriting one another, while serializing CDP tool execution across the shared
 * loopback router so one thread never yanks another thread's active Chrome socket mid-call.
 */

export interface ThreadBrowserContext {
  profileId: string;
  explicitProfileId: string | null;
}

export class BrowserSessionContexts {
  private readonly byThread = new Map<string, ThreadBrowserContext>();
  private fallbackExplicitProfileId: string | null = null;

  profileFor(
    threadId: string | undefined,
    activeProfileId: string,
    defaultProfileId: string,
    persistedProfileId?: string,
  ): string {
    if (!threadId) return activeProfileId;
    return this.ensure(threadId, persistedProfileId ?? defaultProfileId).profileId;
  }

  explicitPinFor(threadId: string | undefined, defaultProfileId: string): string | null {
    if (!threadId) return this.fallbackExplicitProfileId;
    return this.ensure(threadId, defaultProfileId).explicitProfileId;
  }

  recordSwitch(threadId: string | undefined, targetProfileId: string, explicit: boolean, defaultProfileId: string): void {
    if (threadId) {
      const ctx = this.ensure(threadId, defaultProfileId);
      ctx.profileId = targetProfileId;
      if (explicit) ctx.explicitProfileId = targetProfileId;
      return;
    }
    if (explicit) this.fallbackExplicitProfileId = targetProfileId;
  }

  setProfile(threadId: string | undefined, profileId: string, defaultProfileId: string): void {
    if (!threadId) return;
    this.ensure(threadId, defaultProfileId).profileId = profileId;
  }

  clearExplicit(threadId?: string): void {
    if (threadId) {
      const ctx = this.byThread.get(threadId);
      if (ctx) ctx.explicitProfileId = null;
      return;
    }
    this.fallbackExplicitProfileId = null;
  }

  reassignDeletedProfile(deletedProfileId: string, nextDefaultProfileId: string): void {
    for (const ctx of this.byThread.values()) {
      if (ctx.profileId === deletedProfileId) {
        ctx.profileId = nextDefaultProfileId;
        ctx.explicitProfileId = null;
      }
    }
    if (this.fallbackExplicitProfileId === deletedProfileId) {
      this.fallbackExplicitProfileId = null;
    }
  }

  private ensure(threadId: string, defaultProfileId: string): ThreadBrowserContext {
    let ctx = this.byThread.get(threadId);
    if (!ctx) {
      ctx = { profileId: defaultProfileId, explicitProfileId: null };
      this.byThread.set(threadId, ctx);
    }
    return ctx;
  }
}

export class AbortableSerialLock {
  private tail: Promise<void> = Promise.resolve();
  private activeCount = 0;

  isBusy(): boolean {
    return this.activeCount > 0;
  }

  async acquire(signal?: AbortSignal): Promise<() => void> {
    const prev = this.tail;
    let releaseRaw!: () => void;
    const next = new Promise<void>((resolve) => {
      releaseRaw = resolve;
    });
    this.tail = prev.then(() => next, () => next);
    let released = false;
    const releaseOnce = (): void => {
      if (released) return;
      released = true;
      this.activeCount = Math.max(0, this.activeCount - 1);
      releaseRaw();
    };
    try {
      await new Promise<void>((resolveWait, rejectWait) => {
        if (signal?.aborted) {
          rejectWait(new Error("已取消浏览器操作"));
          return;
        }
        const onAbort = (): void => rejectWait(new Error("已取消浏览器操作"));
        signal?.addEventListener("abort", onAbort, { once: true });
        void prev.finally(() => {
          signal?.removeEventListener("abort", onAbort);
          resolveWait();
        });
      });
      this.activeCount += 1;
      return releaseOnce;
    } catch (error) {
      if (!released) {
        released = true;
        releaseRaw();
      }
      throw error;
    }
  }
}

/**
 * Browser conversations have separate backends. Serialize each conversation and identity pair and use the admission
 * lock only to coordinate operations that change the shared browser lifecycle. An exclusive
 * operation closes admission before draining active calls; releasing a call never needs admission.
 */
export class BrowserExecutionLocks {
  private readonly admission = new AbortableSerialLock();
  private readonly profiles = new Map<string, AbortableSerialLock>();
  private readonly active = new Set<Promise<void>>();
  private readonly claims = new Map<string, number>();
  private exclusiveClaims = 0;

  isBusy(): boolean {
    return this.admission.isBusy() || this.active.size > 0;
  }

  async acquireProfile(profileId: string, signal?: AbortSignal): Promise<() => void> {
    this.claims.set(profileId, (this.claims.get(profileId) ?? 0) + 1);
    const unclaim = (): void => {
      const count = (this.claims.get(profileId) ?? 1) - 1;
      if (count === 0) { this.claims.delete(profileId); this.profiles.delete(profileId); }
      else this.claims.set(profileId, count);
    };
    try {
      const release = await this.acquireReservedProfile(profileId, signal);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        release();
        unclaim();
      };
    } catch (error) {
      unclaim();
      throw error;
    }
  }

  /** Preview is optional: never queue behind an action or a pending lifecycle operation. */
  async tryAcquireProfile(profileId: string): Promise<(() => void) | null> {
    if (this.exclusiveClaims > 0 || this.claims.has(profileId)) return null;
    return this.acquireProfile(profileId);
  }

  private async acquireReservedProfile(profileId: string, signal?: AbortSignal): Promise<() => void> {
    let lock = this.profiles.get(profileId);
    if (!lock) {
      lock = new AbortableSerialLock();
      this.profiles.set(profileId, lock);
    }
    const releaseProfile = await lock.acquire(signal);
    try {
      const releaseAdmission = await this.admission.acquire(signal);
      try {
        if (signal?.aborted) throw new Error("已取消浏览器操作");
        let complete!: () => void;
        const done = new Promise<void>((resolve) => { complete = resolve; });
        this.active.add(done);
        let released = false;
        return () => {
          if (released) return;
          released = true;
          this.active.delete(done);
          complete();
          releaseProfile();
        };
      } finally {
        releaseAdmission();
      }
    } catch (error) {
      releaseProfile();
      throw error;
    }
  }

  async exclusive<T>(work: () => Promise<T>): Promise<T> {
    this.exclusiveClaims += 1;
    try {
      const release = await this.admission.acquire();
      try {
        await Promise.all(this.active);
        return await work();
      } finally {
        release();
      }
    } finally {
      this.exclusiveClaims -= 1;
    }
  }
}

/**
 * Runs browser calls one at a time per execution lock, each waiting for the person's turn BEFORE it holds the lock, never
 * inside it. A call that waited for the person while holding the lock would keep `takeOver` and
 * `handBack` out — they need the lock for the page's own moves — and "hand back" would hang (it did,
 * until 2026-12-08). If control changed while queued, release the lock before waiting again.
 */
export class PersonFirstSerialRunner {
  constructor(
    private readonly gate: Pick<BrowserControlGate, "waitIfUserInControl" | "canRunNow">,
    private readonly lock: Pick<AbortableSerialLock, "acquire">,
  ) {}

  async run<T>(signal: AbortSignal, work: () => Promise<T>, profileId?: string, threadId?: string): Promise<T> {
    for (;;) {
      await this.gate.waitIfUserInControl(signal, profileId, threadId);
      const release = await this.lock.acquire(signal);
      try {
        // Recheck without yielding; a user transition must never wait behind our paused call.
        if (this.gate.canRunNow(signal, profileId, threadId)) return await work();
      } finally {
        release();
      }
    }
  }
}

/** Clears live Chrome target bindings and preview frames for `profileId` when its browser exits or resets. */
export function clearProfileTabTargets(
  tabs: Map<string, { readonly tabId: string; readonly profileId: string; targetId: string | null; wsUrl: string | null }>,
  previewFrames: Map<string, string>,
  profileId: string,
  removeTabs = false,
): void {
  for (const [id, tab] of tabs) {
    if (tab.profileId !== profileId) continue;
    previewFrames.delete(id);
    if (removeTabs) {
      tabs.delete(id);
    } else {
      tab.targetId = null;
      tab.wsUrl = null;
    }
  }
}
