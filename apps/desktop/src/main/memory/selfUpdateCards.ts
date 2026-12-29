import type { MemoryChangeReceipt, SelfUpdateView } from "@shared/hostBridge";
import type { ChatStreamEvent } from "@shared/chatStream";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { existsSync } from "node:fs";

/**
 * The card a change to the memory or the boss persona puts in the conversation, and how it is
 * kept there. It is written into the conversation's file as an entry of its own — not a message,
 * so the model never sees it — and read back with the history, so the card and its undo outlive
 * restarts and reloads.
 */

export const SELF_UPDATE_ENTRY = "jinn.self-update";
/** How many lines each way a card spells out; the rest are counted. */
const CARD_LINES = 6;

/** Lines of `after` not in `before`, and lines of `before` not in `after`; a handful each. */
export function diffLines(before: string, after: string, limit = CARD_LINES): { added: readonly string[]; removed: readonly string[] } {
  const old = new Set(before.split("\n").map((line) => line.trim()).filter(Boolean));
  const fresh = new Set(after.split("\n").map((line) => line.trim()).filter(Boolean));
  const added = [...fresh].filter((line) => !old.has(line));
  const removed = [...old].filter((line) => !fresh.has(line));
  const cut = (lines: readonly string[]) => (lines.length > limit ? [...lines.slice(0, limit), `…另有 ${lines.length - limit} 行`] : lines);
  return { added: cut(added), removed: cut(removed) };
}

/** What the person sees of a change to the memory. */
export function memoryReceiptToView(receipt: MemoryChangeReceipt): SelfUpdateView {
  return {
    changeId: receipt.changeId,
    target: "memory",
    reason: receipt.reason,
    added: receipt.added.map((entry) => entry.content),
    removed: receipt.retracted.map((entry) => entry.content).concat(receipt.superseded.map((change) => change.oldEntry.content)),
    status: "applied",
    previousVersionId: receipt.previousVersionId,
    at: new Date().toISOString(),
  };
}

/** What is kept in the conversation's file: the card, and each later decision on it. */
export type SelfUpdateEntry =
  | { readonly kind: "change"; readonly update: SelfUpdateView; readonly threadId: string }
  /** `update` is the card as it stands after the decision — with the way back, when there is one. */
  | { readonly kind: "settled"; readonly changeId: string; readonly status: SelfUpdateView["status"]; readonly update?: SelfUpdateView };

/** The cards of a conversation as its history holds them, latest status first wins. */
export function foldSelfUpdateEntries(entries: readonly (SelfUpdateEntry | null)[]): readonly SelfUpdateView[] {
  const byChange = new Map<string, SelfUpdateView>();
  for (const entry of entries) {
    if (entry === null) continue;
    if (entry.kind === "change") byChange.set(entry.update.changeId, entry.update);
    else {
      const update = byChange.get(entry.changeId);
      if (update) byChange.set(entry.changeId, { ...update, ...entry.update, status: entry.status });
    }
  }
  return [...byChange.values()];
}

export interface SelfUpdateSink {
  /** Shows the card in the conversation as it runs, and keeps it with the conversation's file. */
  post(threadId: string, entry: SelfUpdateEntry): void;
}

/** What a sink needs to keep a card with a conversation's file. */
export interface SelfUpdateSessions {
  /** The conversation's built session, when it has one; looked at again just before a cold write. */
  sessionOf(threadId: string): { readonly sessionManager: { appendCustomEntry: (customType: string, data?: unknown) => string } } | undefined;
  coldSessionOf(threadId: string): Promise<{ readonly sessionManager: { appendCustomEntry: (customType: string, data?: unknown) => string } } | undefined>;
}

/**
 * A conversation with no built session — evicted from the pool, or never built in this run — read
 * from its file. Undefined when the conversation has no file: `SessionManager.open` on a path that
 * does not exist writes nothing, so the path is checked first.
 */
export function coldSessionFile(
  sessionFileOf: (threadId: string) => Promise<string | undefined>,
  sessionsDir: string,
): SelfUpdateSessions["coldSessionOf"] {
  return async (threadId) => {
    const path = await sessionFileOf(threadId);
    return path && existsSync(path) ? { sessionManager: SessionManager.open(path, sessionsDir) } : undefined;
  };
}

/**
 * Keeps the cards with a conversation: shown live, and written into the conversation's file as an
 * entry the model never sees — also for a conversation with no session built, so a card is never
 * lost while the change it tells of has happened.
 */
export function selfUpdateSinkFor(sessions: SelfUpdateSessions, emitEvent: (event: ChatStreamEvent) => void): SelfUpdateSink {
  return {
    post: (threadId, entry) => {
      emitEvent(
        entry.kind === "change"
          ? { type: "self_update", threadId, update: entry.update }
          : { type: "self_update_settled", threadId, changeId: entry.changeId, status: entry.status, update: entry.update },
      );
      void persist(sessions, threadId, entry);
    },
  };
}

async function persist(sessions: SelfUpdateSessions, threadId: string, entry: SelfUpdateEntry): Promise<void> {
  const built = sessions.sessionOf(threadId);
  if (built) return write(built, threadId, entry);
  const cold = await sessions.coldSessionOf(threadId).catch(() => undefined);
  if (!cold) {
    console.warn(`[Jinn Pi Turn] conversation ${threadId} has no file to keep a self-update card with.`);
    return;
  }
  // A session built while the file was being opened owns the file from now on: an entry appended
  // beside it would fall outside the conversation's branch.
  write(sessions.sessionOf(threadId) ?? cold, threadId, entry);
}

function write(session: { readonly sessionManager: { appendCustomEntry: (customType: string, data?: unknown) => string } }, threadId: string, entry: SelfUpdateEntry): void {
  try {
    session.sessionManager.appendCustomEntry(SELF_UPDATE_ENTRY, entry);
  } catch (error) {
    console.warn(`[Jinn Pi Turn] could not keep a self-update card with conversation ${threadId}: ${String(error)}`);
  }
}
