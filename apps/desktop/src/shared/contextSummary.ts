/**
 * The read-only context summary contract (rollout 05b): what one prompt assembly was built from,
 * per active thread, held only in the main process's memory. One bounded summary per thread —
 * never the prompt's body, never a secret, never a history of assemblies, nothing on disk.
 */

export interface ContextOutlineSkillView {
  readonly name: string;
  readonly description: string;
}

export interface ContextOutlineFileView {
  readonly path: string;
  /** Size only: the content itself never leaves the main process. */
  readonly chars: number;
}

export interface ContextOutline {
  /**
   * The named prompt sections that exist for this one assembly — names only, never their text.
   * This is the "prompt structure" list the session detail shows: what blocks were assembled,
   * not what they say.
   */
  readonly sectionNames: readonly string[];
  readonly sectionSizes?: readonly { readonly name: string; readonly chars: number }[];
  readonly skills: readonly ContextOutlineSkillView[];
  readonly contextFiles: readonly ContextOutlineFileView[];
  /** Tools whose declarations went out with this assembly. */
  readonly toolNames: readonly string[];
  /**
   * Ids from the contributor's exact memory snapshot, verified against the assembled section.
   * Undefined means unverified; [] means no entries contributed. Never reconstructed from the live ledger.
   */
  readonly memoryEntryIds?: readonly string[];
}

/** How a compaction ended. `failed`/`unknown` come from Pi's event contract, not from guessing. */
export type ContextCompactionOutcome = "ok" | "aborted" | "failed" | "unknown";

/** When Pi folded earlier conversation into a summary — including when it did NOT succeed. */
export interface ContextCompactionEventView {
  readonly reason: "manual" | "threshold" | "overflow";
  readonly at: string;
  /** Whether the compaction was aborted before it finished. */
  readonly aborted: boolean;
  /** Review #6: Pi reports failures with `aborted=false` and an `errorMessage`; never read as success. */
  readonly outcome: ContextCompactionOutcome;
  // No engine error text crosses to the renderer (recheck #3): the outcome is all the interface
  // needs, and raw provider messages may carry untrusted page content or internals.
}

/** The one current summary a thread keeps. `outline === null` before the first assembly completes. */
export interface ThreadContextSummaryView {
  readonly threadId: string;
  readonly outline: ContextOutline | null;
  readonly compaction: ContextCompactionEventView | null;
  readonly updatedAt: string;
  readonly request?: ContextRequestView;
  /**
   * Only while local debugContextInspector mode is on: every model request of the thread's current
   * turn, oldest first — `request` is the last of them. A turn of many steps makes many requests,
   * and only the last would otherwise remain to be read. Bounded, redacted, in memory only.
   */
  readonly history?: readonly ContextRequestView[];
}

export interface ContextRequestDebugToolView {
  readonly name: string;
  readonly description?: string;
  readonly schemaChars: number;
  readonly schemaPreview: string;
}

export interface ContextRequestDebugPromptSourceView {
  readonly name: string;
  readonly chars: number;
  readonly preview: string;
}

export interface ContextRequestDebugView {
  readonly modelParams: Readonly<Record<string, unknown>>;
  readonly promptSources: readonly ContextRequestDebugPromptSourceView[];
  readonly toolSchemas: readonly ContextRequestDebugToolView[];
  readonly capabilityDiscovery?: {
    readonly activeTools: readonly string[];
    readonly deferredTools: readonly string[];
    readonly totalRegistered: number;
    readonly filteredOutCount: number;
  };
  readonly contextChanges: readonly string[];
  readonly payloadPreview: string;
  readonly payloadTruncated: boolean;
  readonly executionResult?: {
    readonly stopReason?: string;
    readonly errorMessage?: string;
    readonly responsePreview?: string;
    readonly toolCalls?: readonly { readonly name: string; readonly argsPreview: string }[];
  };
}

export interface ContextRequestView {
  readonly at: string;
  readonly model?: string;
  readonly requestModel?: string;
  readonly changedRequestFields?: readonly string[];
  readonly responseModel?: string;
  readonly contextWindow?: number;
  readonly categories: readonly { readonly name: string; readonly chars: number; readonly estimatedTokens: number; readonly details?: readonly { readonly label: string; readonly chars: number; readonly estimatedTokens: number; readonly via: string }[] }[];
  readonly usage?: { readonly input: number; readonly output: number; readonly cacheRead: number; readonly cacheWrite: number };
  /** True when restored from persisted session JSONL after a restart (live payload categories unavailable). */
  readonly restoredSnapshot?: true;
  /** Present only when local debugContextInspector mode is enabled; all fields are redacted and bounded in RAM. */
  readonly debug?: ContextRequestDebugView;
}
