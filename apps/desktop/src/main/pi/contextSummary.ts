import { ContextInspector, type ContextInspectorExtensionMeta, type ContextInspectorOptions } from "./contextInspector";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { readPromptSectionSourceIds } from "@shared/hostBridge";
import type {
  ContextCompactionEventView,
  ContextCompactionOutcome,
  ContextOutline,
  ThreadContextSummaryView,
} from "@shared/contextSummary";
import { contextOutlineFromPromptOptions, type ContextOutlineInput } from "./contextOutline";
import type { TurnObserver } from "./turnRunner";

export interface ThreadContextSummary {
  readonly threadId: string;
  /** The latest assembly's outline; null until a `before_agent_start` has completed for this thread. */
  outline: ContextOutline | null;
  compaction: ContextCompactionEventView | null;
  updatedAt: string;
}

/** At most this many threads keep a summary; the least recently updated one is dropped first. */
const MAX_SUMMARIES = 64;

/**
 * Rollout 05b: the bounded, memory-only store of the current context summary per active thread.
 * One summary per thread — a new assembly replaces the old one in place, compaction is one line,
 * and a deleted or retired thread's entry goes with it. Nothing here is persisted or logged.
 */
export class ContextSummaryStore {
  private readonly entries = new Map<string, ThreadContextSummary>();

  /** Records one completed prompt assembly: the previous outline is replaced, not appended.
   * `memoryEntryIds` snapshots which memory entries were in force at this exact assembly. */
  recordOutline(threadId: string, input: ContextOutlineInput, memoryEntryIds?: readonly string[]): void {
    const existing = this.entries.get(threadId);
    this.entries.delete(threadId);
    this.entries.set(threadId, {
      threadId,
      outline: {
        ...contextOutlineFromPromptOptions(input),
        ...(memoryEntryIds ? { memoryEntryIds } : {}),
      },
      compaction: existing?.compaction ?? null,
      updatedAt: new Date().toISOString(),
    });
    while (this.entries.size > MAX_SUMMARIES) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  /** Records Pi's native compaction outcome for the thread (one line, latest wins). */
  recordCompaction(
    threadId: string,
    event: { reason: "manual" | "threshold" | "overflow"; aborted: boolean; outcome: ContextCompactionOutcome },
  ): void {
    const existing = this.entries.get(threadId);
    this.entries.delete(threadId);
    this.entries.set(threadId, {
      threadId,
      outline: existing?.outline ?? null,
      compaction: {
        reason: event.reason,
        at: new Date().toISOString(),
        aborted: event.aborted,
        outcome: event.outcome,
      },
      updatedAt: new Date().toISOString(),
    });
    while (this.entries.size > MAX_SUMMARIES) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  /** The thread's current summary, or null when none has been recorded (the panel degrades). */
  get(threadId: string): ThreadContextSummaryView | null {
    const entry = this.entries.get(threadId);
    if (!entry) return null;
    return { threadId: entry.threadId, outline: entry.outline, compaction: entry.compaction, updatedAt: entry.updatedAt };
  }

  /** The thread is gone or its session retired: its summary must not outlive it. */
  drop(threadId: string): void {
    this.entries.delete(threadId);
  }

  /** Test-only reset. */
  clear(): void {
    this.entries.clear();
  }
}

/**
 * Rollout 05b's one stop: the per-thread store plus the two ways it is fed (the assembly extension
 * and the compaction turn observer) and the one way it is read. The host holds a single instance;
 * the panel reads through IPC, never touching the store itself.
 */
export class ContextSummaryService {
  private readonly store = new ContextSummaryStore();
  private readonly inspector: ContextInspector;

  constructor(options?: ContextInspectorOptions) {
    this.inspector = new ContextInspector(options);
  }

  requestExtension(threadId: string, meta?: ContextInspectorExtensionMeta): ExtensionFactory {
    return this.inspector.extension(threadId, meta);
  }

  /** The thread's current summary, or null before its first assembly completed. */
  get(threadId: string): ThreadContextSummaryView | null {
    const summary = this.store.get(threadId);
    const request = this.inspector.get(threadId);
    const view = request ? { ...(summary ?? { threadId, outline: null, compaction: null, updatedAt: request.at }), updatedAt: summary && summary.updatedAt > request.at ? summary.updatedAt : request.at, request } : summary;
    const history = this.inspector.history(threadId);
    if (history.length === 0) return view;
    return { ...(view ?? { threadId, outline: null, compaction: null, updatedAt: history.at(-1)?.at ?? new Date().toISOString() }), history };
  }

  /** The thread is gone: its summary must not outlive it. */
  drop(threadId: string): void {
    this.store.drop(threadId);
    this.inspector.drop(threadId);
  }

  /** Records what each boss assembly was built from, using evidence from its contributors. */
  assemblyExtension(threadId: string): ExtensionFactory {
    return createContextSummaryExtension(threadId, this.store);
  }

  /** Feeds Pi's native compaction outcome into the thread's one-line compaction record. */
  turnObserver(threadId: string): TurnObserver {
    return {
      onEvent: (event) => {
        if (event.type === "compaction_end") {
          // Review #6 + recheck #3: Pi allows `aborted=false, result=undefined, errorMessage` on
          // failure. Keep the four endings distinct and pass ONLY the classification — the raw
          // provider error stays in the main process and never reaches the interface.
          const outcome: ContextCompactionOutcome = event.aborted
            ? "aborted"
            : event.errorMessage
              ? "failed"
              : event.result
                ? "ok"
                : "unknown";
          this.store.recordCompaction(threadId, { reason: event.reason, aborted: event.aborted, outcome });
        }
      },
    };
  }
}

/**
 * Records what each boss assembly was built from. Read-only observation: the handler never mutates
 * `systemPromptOptions` (the host prompt and the memory/skills sections come from their own
 * extensions), and a recording failure must never break the turn starting.
 */
export function createContextSummaryExtension(
  threadId: string,
  store: ContextSummaryStore,
): ExtensionFactory {
  return (pi) => {
    pi.on("before_agent_start", (event) => {
      try {
        // Evidence belongs to the exact text contributed to this assembly, not the live ledger.
        store.recordOutline(threadId, event.systemPromptOptions, readPromptSectionSourceIds(event, "memory"));
      } catch (error) {
        console.warn(`[Jinn Context Summary] outline of ${threadId} not recorded: ${error instanceof Error ? error.message : String(error)}`);
      }
      return undefined;
    });
  };
}
