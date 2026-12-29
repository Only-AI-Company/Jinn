/** The least of a Pi ctx an extension needs to say which session it is working for. */
export interface SessionReader {
  readonly sessionManager: {
    getSessionId(): string;
    getSessionFile?(): string | undefined;
  };
}

/** A session as the host names it: its id, and the file it is kept in when it has one. */
export interface SessionRef {
  readonly sessionId: string;
  readonly sessionFile?: string | undefined;
}

/**
 * Which session a handler's ctx belongs to, or `null` once the ctx can no longer be read.
 *
 * The engine makes a ctx stale when its session is replaced, reloaded or disposed, and a session
 * disposed while its run was still going has the run's end reported afterwards: `agent_settled`
 * reaches the handlers with a ctx that throws on use. `null` there is an answer, not a failure: the
 * session is gone, and whatever its run still had open was closed by whoever took the session apart.
 * A handler must not work around it by repeating the run's end under a session id remembered from
 * before — that id may by then belong to the same conversation's next run.
 */
export function sessionOfCtx(ctx: SessionReader): SessionRef | null {
  try {
    return { sessionId: ctx.sessionManager.getSessionId(), sessionFile: ctx.sessionManager.getSessionFile?.() };
  } catch {
    return null;
  }
}
