import type { EnvelopeSource } from "./envelope";
import { decodePromptEnvelope, messageDigest } from "./envelope";
import { extractTextBlocks, readSessionBranch } from "./sessionHistory";

/**
 * What the conversation actually holds. The model and the person both read messages through the
 * history view, which is for reading: whitespace collapsed, long text cut to an excerpt. Raw input
 * needs the stored text itself — every character, exactly as typed — so that a copy made from it is
 * the original and not a retelling. This reads the session file directly, for that purpose only.
 */

/** What a conversation record must carry for its messages to be found. */
export interface MessageThread {
  readonly id: string;
  readonly piSessionPath: string;
}

export interface StoredMessage {
  readonly entryId: string;
  /** `message:<thread>/<digest>`: the address other sessions can be given. */
  readonly ref: string;
  readonly text: string;
  readonly source: EnvelopeSource;
  readonly authorLabel: string;
  readonly timestamp: string;
}

const DIGEST_PATTERN = /^[0-9a-f]{16}$/u;

/**
 * Every user-side message of the conversation's current branch, oldest first, with its exact text.
 * A message is identified by its text, so the same text sent twice yields the same address twice.
 */
export function storedUserMessages(thread: MessageThread): readonly StoredMessage[] {
  const messages: StoredMessage[] = [];
  for (const entry of readSessionBranch(thread.piSessionPath)) {
    if (entry.type !== "message") continue;
    const message = entry.message as unknown as Record<string, unknown>;
    if (message.role !== "user") continue;
    const decoded = decodePromptEnvelope(extractTextBlocks(message.content));
    if (!decoded.text) continue;
    messages.push({
      entryId: entry.id,
      ref: `message:${thread.id}/${messageDigest(decoded.text)}`,
      text: decoded.text,
      source: decoded.source,
      authorLabel: decoded.authorLabel,
      timestamp: entry.timestamp,
    });
  }
  return messages;
}

/**
 * The one message an address names. The address is the digest of the text, so a match is proof the
 * text is the one that was addressed; when the same text is stored more than once they are the same
 * bytes and the latest is returned.
 */
export function findStoredMessage(thread: MessageThread, digest: string): StoredMessage {
  if (!DIGEST_PATTERN.test(digest)) {
    throw new Error(`消息地址格式不对（应为 16 位十六进制，收到：${digest}）。没有读取或写入任何内容。`);
  }
  const matches = storedUserMessages(thread).filter((message) => message.ref === `message:${thread.id}/${digest}`);
  const latest = matches.at(-1);
  if (!latest) {
    throw new Error(
      `没有找到这条消息（message:${thread.id}/${digest}）：对话「${thread.id}」的记录里没有与该地址匹配的原文，它可能已被删除，或属于另一段对话。没有读取或写入任何内容。`,
    );
  }
  return latest;
}
