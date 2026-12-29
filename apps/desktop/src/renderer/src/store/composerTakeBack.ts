import type { ChatResource } from "@shared/chatResource";
import type { ChatHistoryMessage } from "@shared/chatStream";

/** The composer state a take-back reads and writes; the app state satisfies it. */
export interface TakeBackSlice {
  readonly draftsByThread: Readonly<Record<string, string>>;
  readonly draftResourcesByThread: Readonly<Record<string, readonly ChatResource[]>>;
}

export interface TakeBack {
  /** The store patch that puts the messages back; empty when nothing was taken. */
  readonly patch: Partial<TakeBackSlice>;
  /** Whether the messages' text, and whether their attachments, went into the composer. */
  readonly text: boolean;
  readonly attachments: boolean;
  /** Everything the messages carry is in the composer now. */
  readonly complete: boolean;
}

/**
 * Puts messages back into a thread's composer. On its own this never touches a composer that already
 * holds something; on the user's request (`explicit`) the text goes below what is being typed and the
 * attachments beside the ones waiting.
 */
export function takeBack(
  state: TakeBackSlice,
  threadId: string,
  messages: readonly ChatHistoryMessage[],
  explicit: boolean,
): TakeBack {
  const draft = state.draftsByThread[threadId] ?? "";
  const waiting = state.draftResourcesByThread[threadId] ?? [];
  const busy = Boolean(draft.trim());
  const texts = messages.map((message) => message.text.trim()).filter((text) => text.length > 0);
  const resources = messages.flatMap((message) => message.resources ?? []);
  const text = texts.length > 0 && (explicit || !busy);
  const attachments = resources.length > 0 && (explicit || (!busy && waiting.length === 0));
  const patch: Partial<TakeBackSlice> = {
    ...(text
      ? {
          draftsByThread: {
            ...state.draftsByThread,
            [threadId]: [draft, ...texts].filter((part) => part.trim().length > 0).join("\n\n"),
          },
        }
      : {}),
    ...(attachments
      ? {
          draftResourcesByThread: {
            ...state.draftResourcesByThread,
            [threadId]: [...waiting, ...resources.filter((resource) => !waiting.some((item) => item.id === resource.id))],
          },
        }
      : {}),
  };
  return {
    patch,
    text,
    attachments,
    complete: (texts.length === 0 || text) && (resources.length === 0 || attachments),
  };
}
