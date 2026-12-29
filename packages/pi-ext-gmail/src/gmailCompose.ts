import { encodeBase64UrlText, encodeRfc2047Subject, getGmailMessageSummary, gmailRequest } from "./gmailApi";

/** One header value must stay on one line: a newline in an address would add a header of the writer's choosing. */
export function singleLine(value: string): string {
  return value.replace(/[\r\n\u2028\u2029]+/g, " ").trim();
}

export interface GmailOutgoing {
  readonly to: string;
  readonly cc?: string;
  readonly bcc?: string;
  readonly subject: string;
  readonly body: string;
  /** Set for a reply: the message goes into this thread. */
  readonly threadId?: string;
  /** The message answered. `threadId` is read from it when given alone. */
  readonly replyToMessageId?: string;
}

/** What a reply needs of the message it answers. */
export interface ReplyContext {
  readonly threadId: string;
  readonly subject: string;
  readonly references: string;
  readonly messageId: string;
}

function splitAddresses(value: string): readonly string[] {
  const parts: string[] = [];
  let current = "";
  let inQuotes = false;
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i]!;
    if (ch === "\"" && value[i - 1] !== "\\") {
      inQuotes = !inQuotes;
      current += ch;
      continue;
    }
    if (!inQuotes && (ch === "," || ch === ";")) {
      if (current.trim()) parts.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  if (current.trim()) parts.push(current.trim());
  const out: string[] = [];
  for (const part of parts) {
    const angled = part.match(/<([^<>]+)>/u);
    if (angled?.[1]) {
      out.push(angled[1].trim());
    } else {
      // Fall back to whitespace-separated bare addresses (e.g. "a@x.io b@x.io")
      for (const token of part.split(/\s+/u).filter(Boolean)) out.push(token);
    }
  }
  return out;
}

const sameSubject = (a: string, b: string): boolean =>
  singleLine(a).toLowerCase() === singleLine(b).toLowerCase() ||
  singleLine(a).replace(/^re:\s*/iu, "").toLowerCase() === singleLine(b).replace(/^re:\s*/iu, "").toLowerCase();

/** Folds a long header the way RFC 5322 allows, so a long recipient list is not one endless line. */
function foldHeader(name: string, value: string): string {
  const limit = 900;
  if (value.length <= limit) return `${name}: ${value}`;
  const pieces: string[] = [];
  let rest = value;
  while (rest.length > limit) {
    let cut = rest.lastIndexOf(",", limit);
    if (cut <= 0) break;
    pieces.push(rest.slice(0, cut + 1));
    rest = rest.slice(cut + 1).trim();
  }
  if (rest) pieces.push(rest);
  return `${name}: ${pieces.join("\r\n ")}`;
}

export async function replyContextFor(
  accessToken: string,
  target: { readonly threadId?: string; readonly replyToMessageId?: string },
  signal?: AbortSignal,
): Promise<ReplyContext | null> {
  if (!target.replyToMessageId && !target.threadId) return null;
  let sourceId = target.replyToMessageId?.trim() ?? "";
  let threadId = target.threadId?.trim() ?? "";
  if (!sourceId && threadId) {
    // Answering a thread without naming a message: its last message is the one being answered.
    const thread = await gmailRequest<{ messages?: readonly { id?: string }[] }>(
      `/threads/${encodeURIComponent(threadId)}?format=minimal`,
      accessToken,
      {},
      signal,
    );
    const newest = thread.messages?.[thread.messages.length - 1]?.id;
    if (!newest) throw new Error(`找不到会话 ${threadId} 里的邮件，无法作为回复发送。`);
    sourceId = newest;
  }
  const source = await getGmailMessageSummary(accessToken, sourceId, signal);
  if (!threadId) threadId = source.threadId;
  const subject = /^re:/i.test(source.subject) ? source.subject : `Re: ${source.subject}`;
  // Each message is named once, the one being answered last.
  const references = [...new Set(`${source.references} ${source.messageId}`.trim().split(/\s+/).filter(Boolean))].join(" ");
  return { threadId, subject, references, messageId: source.messageId };
}

/** A plain-text message as Gmail takes it: `raw`, url-safe base64, with the thread when it is a reply. */
export function buildRawMessage(outgoing: GmailOutgoing, reply: ReplyContext | null): { raw: string; threadId?: string } {
  const to = singleLine(outgoing.to);
  const subject = singleLine(outgoing.subject);
  if (!to) throw new Error("收件人邮箱不能为空。");
  for (const [label, value] of [["收件人", to], ["抄送", outgoing.cc], ["密送", outgoing.bcc]] as const) {
    for (const address of splitAddresses(value ?? "")) {
      if (address && !/^[^\s@<>()",;:]+@[^\s@<>()",;:]+\.[^\s@<>()",;:]+$/.test(address)) {
        throw new Error(`${label}地址格式不正确：${address}`);
      }
    }
  }
  // A reply keeps its thread's subject unless the writer chose one of their own.
  const chosen = reply && (singleLine(outgoing.subject).length === 0 || sameSubject(outgoing.subject, reply.subject))
    ? reply.subject
    : subject;
  const mimeLines = [
    foldHeader("To", to),
    ...(outgoing.cc?.trim() ? [foldHeader("Cc", singleLine(outgoing.cc))] : []),
    ...(outgoing.bcc?.trim() ? [foldHeader("Bcc", singleLine(outgoing.bcc))] : []),
    `Subject: ${encodeRfc2047Subject(chosen)}`,
    ...(reply?.messageId ? [`In-Reply-To: ${reply.messageId}`, `References: ${singleLine(reply.references)}`] : []),
    "MIME-Version: 1.0",
    'Content-Type: text/plain; charset="UTF-8"',
    "Content-Transfer-Encoding: 8bit",
    "",
    outgoing.body,
  ];
  const raw = encodeBase64UrlText(mimeLines.join("\r\n"));
  return reply?.threadId ? { raw, threadId: reply.threadId } : { raw };
}

/** Writes one message. `createDraft` keeps it in the account; sending it is a separate, approved step. */
export async function submitMessage(
  accessToken: string,
  outgoing: GmailOutgoing,
  mode: "send" | "draft" | "draft-update",
  draftId: string | undefined,
  signal?: AbortSignal,
): Promise<{ id: string; threadId: string }> {
  const reply = await replyContextFor(accessToken, outgoing, signal);
  const { raw, threadId } = buildRawMessage(outgoing, reply);
  const message: Record<string, string> = { raw };
  if (threadId) message.threadId = threadId;
  if (mode === "send") {
    const res = await gmailRequest<{ id?: string; threadId?: string }>(
      "/messages/send",
      accessToken,
      { method: "POST", body: JSON.stringify(message) },
      signal,
    );
    return { id: res.id ?? "", threadId: res.threadId ?? threadId ?? "" };
  }
  if (mode === "draft-update") {
    const draftPath = `/drafts/${encodeURIComponent(draftId ?? "")}`;
    // Gmail drops a draft out of its conversation unless the update names the thread again.
    if (!message.threadId) {
      const current = await gmailRequest<{ message?: { threadId?: string } }>(draftPath, accessToken, {}, signal);
      if (current.message?.threadId) message.threadId = current.message.threadId;
    }
    const res = await gmailRequest<{ id?: string; message?: { threadId?: string } }>(
      draftPath,
      accessToken,
      { method: "PUT", body: JSON.stringify({ message }) },
      signal,
    );
    return { id: res.id ?? draftId ?? "", threadId: res.message?.threadId ?? message.threadId ?? "" };
  }
  const res = await gmailRequest<{ id?: string; message?: { id?: string; threadId?: string } }>(
    "/drafts",
    accessToken,
    { method: "POST", body: JSON.stringify({ message }) },
    signal,
  );
  return { id: res.id ?? res.message?.id ?? "", threadId: res.message?.threadId ?? threadId ?? "" };
}
