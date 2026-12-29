export interface HandoffRequested {
  readonly profileId: string;
  readonly threadId: string;
  readonly reason: string;
  readonly url: string;
}

export interface HandoffExpired {
  readonly profileId: string;
  readonly threadId: string;
  readonly url: string;
}

export interface HandoffOutcome {
  readonly resumed: boolean;
  readonly interruptedBySteer?: boolean;
  /** The person chose not to do what was asked; the agent is told so instead of being left to guess. */
  readonly declinedByUser?: boolean;
  readonly url: string;
  /** The page URL that originally requested login/verification handoff. */
  readonly requestedUrl?: string;
}

interface PendingHandoff extends HandoffRequested {
  readonly resolve: (outcome: HandoffOutcome) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

/** How long the user has to finish a login, 2FA or CAPTCHA before control comes back on its own. */
export const HANDOFF_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * The "please take over" gate of the embedded browser: at most one pending handoff per identity.
 * A tool call awaits `start()`; the user's "done" resolves it through `complete()`.
 */
export class BrowserHandoffs {
  private readonly pending = new Map<string, PendingHandoff>();
  private readonly requestedListeners = new Set<(payload: HandoffRequested) => void>();
  private readonly expiredListeners = new Set<(payload: HandoffExpired) => void>();

  onRequested(listener: (payload: HandoffRequested) => void): () => void {
    this.requestedListeners.add(listener);
    return () => {
      this.requestedListeners.delete(listener);
    };
  }

  onExpired(listener: (payload: HandoffExpired) => void): () => void {
    this.expiredListeners.add(listener);
    return () => {
      this.expiredListeners.delete(listener);
    };
  }

  /**
   * Starts a handoff. One already waiting on the same identity ends first, as not resumed — and
   * that expiry is announced *before* the new handoff is broadcast: on one identity an expiry
   * arriving after the new "requested" would look like it applies to the fresh card and erase it.
   */
  start(request: HandoffRequested, signal?: AbortSignal): Promise<HandoffOutcome> {
    const previous = this.pending.get(request.profileId);
    if (previous) {
      clearTimeout(previous.timer);
      this.pending.delete(request.profileId);
      this.announceExpired(previous);
      previous.resolve({ resumed: false, url: previous.url });
    }
    if (signal?.aborted) {
      return Promise.resolve({ resumed: false, url: request.url });
    }

    for (const listener of this.requestedListeners) listener(request);
    return new Promise<HandoffOutcome>((resolve) => {
      const cleanupAndResolve = (outcome: HandoffOutcome, notifyExpired: boolean): void => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        if (this.pending.get(request.profileId)?.resolve === finish) {
          this.pending.delete(request.profileId);
        }
        if (notifyExpired) this.announceExpired(request);
        resolve(outcome);
      };
      const finish = (outcome: HandoffOutcome): void => cleanupAndResolve(outcome, false);
      const onAbort = (): void => cleanupAndResolve({ resumed: false, url: request.url }, true);
      const timer = setTimeout(() => {
        cleanupAndResolve({ resumed: false, url: request.url }, true);
      }, HANDOFF_TIMEOUT_MS);
      signal?.addEventListener("abort", onAbort, { once: true });
      this.pending.set(request.profileId, { ...request, resolve: finish, timer });
    });
  }

  /** Whether any handoff is pending, optionally for one identity (independent of whether its URL is non-empty). */
  hasPending(profileId?: string): boolean {
    if (profileId) return this.pending.has(profileId);
    return this.pending.size > 0;
  }

  pendingProfileIds(): readonly string[] {
    return Array.from(this.pending.keys());
  }

  /** The pending handoff for `profileId`, or the first pending one when omitted. */
  pendingInfo(profileId?: string): { readonly profileId: string; readonly threadId: string; readonly reason: string; readonly url: string } | null {
    if (profileId) {
      const found = this.pending.get(profileId);
      return found ? { profileId: found.profileId, threadId: found.threadId, reason: found.reason, url: found.url } : null;
    }
    const first = this.pending.entries().next();
    if (first.done) return null;
    const [id, found] = first.value;
    return { profileId: id, threadId: found.threadId, reason: found.reason, url: found.url };
  }

  /** Original URL awaiting handoff for `profileId`, even when it is empty. */
  urlFor(profileId: string): string | undefined {
    return this.pending.get(profileId)?.url;
  }

  /** Returns the original URL awaiting handoff for `profileId` (or any active handoff when omitted). */
  activeRequestedUrl(profileId?: string): string | undefined {
    if (profileId) {
      return this.pending.get(profileId)?.url || undefined;
    }
    const first = this.pending.values().next();
    return !first.done && first.value.url ? first.value.url : undefined;
  }

  /** Ends the wait for one identity (window closed unexpectedly, session cleared, identity deleted). */
  declineProfile(profileId: string): boolean {
    const waiting = this.pending.get(profileId);
    if (!waiting) return false;
    clearTimeout(waiting.timer);
    this.pending.delete(profileId);
    waiting.resolve({ resumed: false, declinedByUser: true, url: waiting.url });
    return true;
  }

  /** The user says they are done. `null` when nothing was waiting on this identity. */
  complete(profileId: string, currentUrl: string): HandoffOutcome | null {
    const waiting = this.pending.get(profileId);
    if (!waiting) return null;
    clearTimeout(waiting.timer);
    this.pending.delete(profileId);
    const outcome: HandoffOutcome = { resumed: true, url: currentUrl, requestedUrl: waiting.url };
    waiting.resolve(outcome);
    return outcome;
  }

  /** Completes the active pending handoff regardless of which profile tab the user clicked Hand Back on. */
  completeAny(currentUrl: string): { readonly profileId: string; readonly outcome: HandoffOutcome } | null {
    const first = this.pending.entries().next();
    if (first.done) return null;
    const [profileId] = first.value;
    const outcome = this.complete(profileId, currentUrl);
    return outcome ? { profileId, outcome } : null;
  }

  /** The person will not do it: the wait ends now as not resumed, without the "timed out" announcement. */
  decline(threadId?: string): boolean {
    let declined = false;
    for (const [id, waiting] of this.pending) {
      if (threadId && waiting.threadId !== threadId) continue;
      clearTimeout(waiting.timer);
      this.pending.delete(id);
      waiting.resolve({ resumed: false, declinedByUser: true, url: waiting.url });
      declined = true;
    }
    return declined;
  }

  /** Interrupts a pending handoff for `threadId` when the user sends a steering message (插话). */
  interruptForSteer(threadId: string): boolean {
    let interrupted = false;
    for (const [id, waiting] of this.pending) {
      if (waiting.threadId !== threadId) continue;
      clearTimeout(waiting.timer);
      this.pending.delete(id);
      this.announceExpired(waiting);
      waiting.resolve({ resumed: false, interruptedBySteer: true, url: waiting.url });
      interrupted = true;
    }
    return interrupted;
  }

  /** Releases any pending handoff owned by `threadId` (e.g. when the turn is stopped or retired). */
  releaseForThread(threadId: string): boolean {
    let released = false;
    for (const [id, waiting] of this.pending) {
      if (waiting.threadId !== threadId) continue;
      clearTimeout(waiting.timer);
      this.pending.delete(id);
      this.announceExpired(waiting);
      waiting.resolve({ resumed: false, url: waiting.url });
      released = true;
    }
    return released;
  }

  /** Ends every pending handoff as not resumed (app shutdown, identity deleted). */
  release(profileId?: string): void {
    for (const [id, waiting] of this.pending) {
      if (profileId && id !== profileId) continue;
      clearTimeout(waiting.timer);
      this.pending.delete(id);
      waiting.resolve({ resumed: false, url: waiting.url });
    }
  }

  private announceExpired(handoff: HandoffRequested): void {
    for (const listener of this.expiredListeners) {
      listener({ profileId: handoff.profileId, threadId: handoff.threadId, url: handoff.url });
    }
  }
}
