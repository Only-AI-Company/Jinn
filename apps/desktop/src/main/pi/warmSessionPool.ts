import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { retireSession } from "./sessionRetire";
import type { RunningTurn } from "./turnRunner";

/**
 * A thread's live Pi session as the host keeps it between turns.
 */
export interface ActiveThreadSession {
  readonly session: AgentSession;
  readonly cwd: string;
  readonly accessKey?: string;
  /** The directories this session was built with; a different set needs a session built again. */
  readonly workspaces?: readonly string[];
  running: boolean;
  disposeAfterTurn: boolean;
  /** When the thread last used this session; the least recent idle one gives up its warm slot first. */
  lastUsedAt: number;
  turn?: RunningTurn;
}

/**
 * How many thread sessions stay built while idle. Each holds its own extension runtime and, with
 * MCP servers enabled, its own server processes; a thread beyond this many is rebuilt from its
 * session file the next time it is used.
 */
export const MAX_WARM_SESSIONS = 3;

/**
 * The thread sessions that are built right now — running, or kept warm for the next message.
 * Every session here is independent of the others (each was built by `SessionFactory` with its own
 * extension runtime), so taking one out never affects the rest.
 */
export class WarmSessionPool {
  private readonly sessions = new Map<string, ActiveThreadSession>();

  /** `hasPendingApprovals` says whether the person still owes the thread an answer. */
  constructor(private readonly hasPendingApprovals: (threadId: string) => Promise<boolean>) {}

  get(threadId: string): ActiveThreadSession | undefined {
    return this.sessions.get(threadId);
  }

  get size(): number {
    return this.sessions.size;
  }

  threadIds(): ReturnType<Map<string, ActiveThreadSession>["keys"]> {
    return this.sessions.keys();
  }

  entries(): ActiveThreadSession[] {
    return Array.from(this.sessions.values());
  }

  park(threadId: string, entry: ActiveThreadSession): void {
    this.sessions.set(threadId, entry);
  }

  /**
   * Drops the thread's session now, or as soon as its running turn ends: a running turn finishes on
   * the extensions it started with, and its result is still written to the same session file.
   */
  dropWhenPossible(threadId: string): void {
    const entry = this.sessions.get(threadId);
    if (!entry) return;
    if (entry.running) {
      entry.disposeAfterTurn = true;
    } else {
      this.retire(threadId, entry);
    }
  }

  /**
   * Drops the thread's cached session for good, exactly once: it leaves the pool at once, so nothing
   * takes it again, and is ended behind that. A session already taken out of use by the turn that ran
   * on it is left alone: that turn retires it when its Pi run can no longer do harm.
   */
  retire(threadId: string, entry: ActiveThreadSession): Promise<void> {
    if (this.sessions.get(threadId) !== entry) return Promise.resolve();
    this.sessions.delete(threadId);
    return retireSession(entry.session);
  }

  forget(threadId: string, entry: ActiveThreadSession): void {
    if (this.sessions.get(threadId) === entry) this.sessions.delete(threadId);
  }

  /** Empties the pool without disposing anything; the caller has just dealt with every session. */
  clear(): void {
    this.sessions.clear();
  }

  /**
   * Gives up the least recently used idle sessions beyond `MAX_WARM_SESSIONS`. A session with a
   * running turn, or with an approval the person has not answered, is kept: both are about to be
   * used again. A thread that comes back is rebuilt from its session file.
   */
  async trim(): Promise<void> {
    const candidates = Array.from(this.sessions.entries())
      .filter(([, entry]) => !entry.running)
      .sort(([, a], [, b]) => a.lastUsedAt - b.lastUsedAt);
    for (const [threadId, entry] of candidates) {
      if (this.sessions.size <= MAX_WARM_SESSIONS) return;
      // An approval lookup that fails counts as "still owed": the cost of keeping a session is small.
      const owed = await this.hasPendingApprovals(threadId).catch(() => true);
      if (owed) continue;
      // The pool may have changed while the lookup ran: only the session still parked there goes.
      if (this.sessions.get(threadId) !== entry || entry.running) continue;
      await this.retire(threadId, entry);
    }
  }
}
