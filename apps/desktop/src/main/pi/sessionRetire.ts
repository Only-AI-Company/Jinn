import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentSession } from "@earendil-works/pi-coding-agent";

/**
 * Ends a session the way Pi's own runtime ends one. Extensions are told the session is over, so each
 * closes what it opened — an MCP server's connections, above all — and only then is the session
 * taken apart. `dispose()` alone aborts and invalidates: nothing tells the extensions, and the
 * server processes a session started stay running until the app quits. Every session carries its
 * own extension runtime, so every one of them has to be ended here.
 *
 * Never rejects. A session being retired is already out of use, and a cleanup that fails must not
 * take down the turn, the reload or the quit that retired it.
 */
/**
 * A session abandoned by a forced stop: left on the conversation's file, the run behind it could
 * still append to that file or compact it. A throwaway file ends both; from here on only that
 * run ever sees it.
 */
export function moveAbandonedSessionAside(session: AgentSession): void {
  try {
    session.sessionManager.setSessionFile(join(tmpdir(), `jinn-abandoned-${session.sessionId}.jsonl`));
  } catch (error) {
    console.warn(`[Jinn Pi Turn] could not move an abandoned session aside: ${String(error)}`);
  }
}

type RetiredListener = (sessionId: string) => void | Promise<void>;
const retiredListeners = new Set<RetiredListener>();

/**
 * Called for every session, at each of its retire paths, before its extensions are told: the host keeps
 * what belongs to a session only until here — its risk classifiers, the approvals its run left pending.
 * Awaited: the turn that retires the session must not be reported ended while its card is still up.
 */
export function onSessionRetired(listener: RetiredListener): () => void {
  retiredListeners.add(listener);
  return () => retiredListeners.delete(listener);
}

export async function retireSession(session: AgentSession): Promise<void> {
  for (const listener of retiredListeners) {
    try {
      const outcome = listener(session.sessionId);
      if (outcome && typeof (outcome as Promise<void>).then === "function") {
        await outcome;
      }
    } catch (error) {
      console.warn(`[Jinn Pi Session] a retire listener failed: ${String(error)}`);
    }
  }
  try {
    if (session.extensionRunner.hasHandlers("session_shutdown")) {
      await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    }
  } catch (error) {
    console.warn(
      `[Jinn Pi Session] an extension did not shut down cleanly: ${error instanceof Error ? error.message : String(error)}`,
    );
  } finally {
    session.dispose();
  }
}
