let counter = 0;

/**
 * An id for a message the renderer adds itself (an optimistic send, a streaming turn, a notice). It is
 * unique for the life of the window — a timestamp alone repeats when two are made in one millisecond —
 * and never shaped like an id loaded from history.
 */
export function newMessageId(kind: "u" | "a" | "e" | "err" | "stop" | "hexp" | "aexp" | "job" | "su" | "info" | "q"): string {
  counter += 1;
  return `msg-${kind}-${Date.now().toString(36)}-${counter}`;
}
