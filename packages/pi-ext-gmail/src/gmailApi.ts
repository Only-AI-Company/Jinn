const GMAIL_API_BASE = "https://gmail.googleapis.com/gmail/v1/users/me";
const REQUEST_TIMEOUT_MS = 30_000;
const METADATA_HEADERS = ["Subject", "From", "To", "Cc", "Date", "Message-ID", "References", "Reply-To"] as const;

export interface GmailProfile {
  readonly emailAddress: string;
  readonly historyId: string;
}

export interface GmailAttachmentInfo {
  readonly partId: string;
  readonly filename: string;
  readonly mimeType: string;
  readonly size: number;
  /** Empty for an inline part whose bytes are already in the message. */
  readonly attachmentId: string;
}

export interface GmailMessageSummary {
  readonly id: string;
  readonly threadId: string;
  readonly subject: string;
  readonly from: string;
  readonly to: string;
  readonly cc: string;
  readonly date: string;
  readonly messageId: string;
  readonly references: string;
  readonly snippet: string;
  readonly labelIds: readonly string[];
}

export interface GmailMessageFull extends GmailMessageSummary {
  readonly bodyText: string;
  readonly attachments: readonly GmailAttachmentInfo[];
}

export interface GmailHistoryPage {
  /** Added message ids, in the order the history gave them. */
  readonly messageIds: readonly string[];
  /** The id of the last history record read this page, where the next page should start. */
  readonly lastRecordId: string | null;
  /** Set when the page was cut short: more history waits past `lastRecordId`. */
  readonly hasMore: boolean;
  readonly historyExpired: boolean;
}

export class GmailApiError extends Error {
  readonly status: number;
  /** `rejected` (the request was refused before anything was done), `unavailable` (the service failed mid-way) or `network`. */
  readonly kind: "rejected" | "unavailable" | "network" | "aborted";

  constructor(status: number, kind: GmailApiError["kind"], message: string) {
    super(message);
    this.name = "GmailApiError";
    this.status = status;
    this.kind = kind;
  }
}

interface GmailHeader {
  readonly name?: string;
  readonly value?: string;
}

export interface GmailPayloadWire {
  readonly partId?: string;
  readonly filename?: string;
  readonly mimeType?: string;
  readonly headers?: readonly GmailHeader[];
  readonly body?: { readonly data?: string; readonly attachmentId?: string; readonly size?: number };
  readonly parts?: readonly GmailPayloadWire[];
}

export interface GmailMessageWire {
  readonly id?: string;
  readonly threadId?: string;
  readonly labelIds?: readonly string[];
  readonly payload?: GmailPayloadWire;
  readonly snippet?: string;
  /** When Gmail filed the message, in milliseconds since the epoch, as a string. */
  readonly internalDate?: string;
}

function resolveFetch(): typeof fetch {
  const holder = globalThis as Record<PropertyKey, unknown>;
  const override = holder[Symbol.for("jinn.piExtGmail.fetch")];
  if (typeof override === "function") {
    return override as typeof fetch;
  }
  const hostProxyFetch = holder[Symbol.for("jinn.host.proxyFetch")];
  if (typeof hostProxyFetch === "function") {
    return hostProxyFetch as typeof fetch;
  }
  return globalThis.fetch.bind(globalThis);
}

function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) return new Promise((resolve) => setTimeout(resolve, ms).unref());
  if (signal.aborted) return Promise.reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref();
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** Every request is bounded, and ends when the tool's own cancel does. */
function requestSignal(signal: AbortSignal | undefined): AbortSignal {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

export async function gmailRequest<T>(
  path: string,
  accessToken: string,
  init: RequestInit = {},
  signal?: AbortSignal,
): Promise<T> {
  const fetcher = resolveFetch();
  const method = (init.method ?? "GET").toUpperCase();
  const isIdempotentGet = method === "GET";
  const maxAttempts = isIdempotentGet ? 3 : 1;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    let resp: Response;
    try {
      resp = await fetcher(`${GMAIL_API_BASE}${path}`, {
        ...init,
        signal: requestSignal(signal),
        headers: {
          Authorization: `Bearer ${accessToken}`,
          ...(init.body ? { "Content-Type": "application/json" } : {}),
          ...(init.headers ?? {}),
        },
      });
    } catch (error) {
      const aborted = signal?.aborted === true || error instanceof DOMException;
      throw new GmailApiError(
        0,
        aborted ? "aborted" : "network",
        `Gmail 请求未完成（${aborted ? "已取消或超时" : "网络不可达"}）：${error instanceof Error ? error.message : String(error)}`,
      );
    }

    if ((resp.status === 429 || resp.status === 503) && attempt < maxAttempts) {
      await resp.body?.cancel().catch(() => undefined);
      const retryAfterSec = Number(resp.headers.get("retry-after"));
      const delayMs = Number.isFinite(retryAfterSec) && retryAfterSec > 0
        ? Math.min(5_000, retryAfterSec * 1000)
        : 400 * attempt;
      try {
        await sleepWithSignal(delayMs, signal);
      } catch (error) {
        throw new GmailApiError(0, "aborted", `Gmail 请求已取消：${error instanceof Error ? error.message : String(error)}`);
      }
      continue;
    }

    if (!resp.ok) {
      const errText = (await resp.text().catch(() => "")).replace(/\s+/g, " ");
      const kind = resp.status >= 500 ? "unavailable" : "rejected";
      // Google's error body can echo request fields; only the reason travels onwards.
      throw new GmailApiError(resp.status, kind, `Gmail API ${resp.status}: ${errText.slice(0, 200) || resp.statusText}`);
    }
    try {
      return (await resp.json()) as T;
    } catch (error) {
      // Gmail took the request; only its answer could not be read. For a send that leaves the
      // outcome open, so it is reported the same way as a server that failed mid-way.
      throw new GmailApiError(
        resp.status,
        "unavailable",
        `Gmail 已接受请求（${resp.status}），但返回的内容读不出来：${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  throw new GmailApiError(503, "unavailable", "Gmail API 暂时不可用，请稍后重试。");
}

function getHeader(headers: readonly GmailHeader[] | undefined, name: string): string {
  if (!headers) return "";
  const lower = name.toLowerCase();
  const hit = headers.find((h) => h.name?.toLowerCase() === lower);
  return hit?.value?.trim() ?? "";
}

function decodeBase64UrlBytes(input: string): Buffer {
  const normalized = input.replace(/-/g, "+").replace(/_/g, "/");
  const padLen = (4 - (normalized.length % 4)) % 4;
  return Buffer.from(normalized + "=".repeat(padLen), "base64");
}

function decodeBase64Url(input: string): string {
  return decodeBase64UrlBytes(input).toString("utf8");
}

function encodeBase64Url(input: string): string {
  return Buffer.from(input, "utf8").toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function stripHtmlTags(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function findParts(payload: GmailPayloadWire | undefined, mimeType: string): GmailPayloadWire[] {
  if (!payload) return [];
  const lower = mimeType.toLowerCase();
  const own = payload.mimeType?.toLowerCase() === lower && payload.body?.data ? [payload] : [];
  return [...own, ...(payload.parts ?? []).flatMap((part) => findParts(part, lower))];
}

function extractBodyText(payload: GmailPayloadWire | undefined): string {
  const plain = findParts(payload, "text/plain").find((part) => part.body?.data);
  if (plain?.body?.data) return decodeBase64Url(plain.body.data).trim();
  const html = findParts(payload, "text/html").find((part) => part.body?.data);
  if (html?.body?.data) return stripHtmlTags(decodeBase64Url(html.body.data));
  if (payload?.body?.data) return decodeBase64Url(payload.body.data).trim();
  return "";
}

function listAttachments(payload: GmailPayloadWire | undefined): GmailAttachmentInfo[] {
  const out: GmailAttachmentInfo[] = [];
  const walk = (node: GmailPayloadWire | undefined): void => {
    if (!node) return;
    if (node.filename && node.body) {
      out.push({
        partId: node.partId ?? "",
        filename: node.filename,
        mimeType: node.mimeType ?? "application/octet-stream",
        size: node.body.size ?? 0,
        attachmentId: node.body.attachmentId ?? "",
      });
    }
    for (const child of node.parts ?? []) walk(child);
  };
  walk(payload);
  return out;
}

function summaryOf(msg: GmailMessageWire, headers: readonly GmailHeader[] | undefined): GmailMessageSummary {
  return {
    id: msg.id ?? "",
    threadId: msg.threadId ?? "",
    subject: getHeader(headers, "Subject") || "(无主题邮件)",
    from: getHeader(headers, "From") || "(未知发件人)",
    to: getHeader(headers, "To"),
    cc: getHeader(headers, "Cc"),
    date: getHeader(headers, "Date"),
    messageId: getHeader(headers, "Message-ID"),
    references: getHeader(headers, "References"),
    snippet: msg.snippet?.trim() ?? "",
    labelIds: msg.labelIds ?? [],
  };
}

export async function getGmailProfile(accessToken: string, signal?: AbortSignal): Promise<GmailProfile> {
  const data = await gmailRequest<{ emailAddress?: string; historyId?: string | number }>(
    "/profile",
    accessToken,
    {},
    signal,
  );
  return {
    emailAddress: data.emailAddress?.trim() ?? "",
    historyId: String(data.historyId ?? ""),
  };
}

export async function listGmailMessageIds(
  accessToken: string,
  query: string,
  maxResults = 20,
  signal?: AbortSignal,
): Promise<readonly string[]> {
  const params = new URLSearchParams({
    q: query,
    maxResults: String(Math.max(1, Math.min(100, Math.round(maxResults)))),
  });
  const data = await gmailRequest<{ messages?: readonly { id?: string }[] }>(
    `/messages?${params.toString()}`,
    accessToken,
    {},
    signal,
  );
  return (data.messages ?? [])
    .map((m) => m.id?.trim() ?? "")
    .filter((id): id is string => id.length > 0);
}

/**
 * One page of Inbox additions since `startHistoryId`. The cursor to store afterwards is
 * `lastRecordId`, never the page's closing historyId: that one has moved past whatever the page
 * cut off, and storing it would skip those for good.
 */
export async function listGmailHistoryAdded(
  accessToken: string,
  startHistoryId: string,
  maxResults = 50,
  signal?: AbortSignal,
): Promise<GmailHistoryPage> {
  const params = new URLSearchParams({
    startHistoryId,
    historyTypes: "messageAdded",
    labelId: "INBOX",
    maxResults: String(Math.max(1, Math.min(100, Math.round(maxResults)))),
  });
  try {
    const data = await gmailRequest<{
      historyId?: string | number;
      nextPageToken?: string;
      history?: readonly {
        id?: string | number;
        messagesAdded?: readonly { message?: { id?: string } }[];
      }[];
    }>(`/history?${params.toString()}`, accessToken, {}, signal);

    const ids: string[] = [];
    let lastRecordId: string | null = null;
    for (const record of data.history ?? []) {
      const recordId = record.id === undefined ? null : String(record.id);
      // A record without an id cannot be a cursor; leaving it out keeps the cursor honest rather than guessing.
      if (recordId === null) continue;
      for (const item of record.messagesAdded ?? []) {
        if (item.message?.id) ids.push(item.message.id);
      }
      lastRecordId = recordId;
    }
    return {
      messageIds: [...new Set(ids)],
      lastRecordId,
      hasMore: Boolean(data.nextPageToken),
      historyExpired: false,
    };
  } catch (error) {
    if (error instanceof GmailApiError && error.status === 404) {
      return { messageIds: [], lastRecordId: null, hasMore: false, historyExpired: true };
    }
    throw error;
  }
}

export async function getGmailMessageSummary(
  accessToken: string,
  messageId: string,
  signal?: AbortSignal,
): Promise<GmailMessageSummary> {
  const params = new URLSearchParams({ format: "metadata" });
  for (const h of METADATA_HEADERS) params.append("metadataHeaders", h);
  const msg = await gmailRequest<GmailMessageWire>(
    `/messages/${encodeURIComponent(messageId)}?${params.toString()}`,
    accessToken,
    {},
    signal,
  );
  return { ...summaryOf(msg, msg.payload?.headers), id: msg.id ?? messageId };
}

export async function getGmailMessageFull(
  accessToken: string,
  messageId: string,
  signal?: AbortSignal,
): Promise<GmailMessageFull> {
  const msg = await gmailRequest<GmailMessageWire>(
    `/messages/${encodeURIComponent(messageId)}?format=full`,
    accessToken,
    {},
    signal,
  );
  const base = summaryOf(msg, msg.payload?.headers);
  return {
    ...base,
    id: msg.id ?? messageId,
    bodyText: extractBodyText(msg.payload) || msg.snippet?.trim() || "",
    attachments: listAttachments(msg.payload),
  };
}

/** The newest messages of a thread, oldest first, each with its headers and a snippet. */
export async function getGmailThread(
  accessToken: string,
  threadId: string,
  maxMessages = 10,
  signal?: AbortSignal,
): Promise<readonly GmailMessageSummary[]> {
  const params = new URLSearchParams({ maxResults: String(Math.max(1, Math.min(100, maxMessages))), format: "metadata" });
  for (const h of METADATA_HEADERS) params.append("metadataHeaders", h);
  const thread = await gmailRequest<{ messages?: readonly GmailMessageWire[] }>(
    `/threads/${encodeURIComponent(threadId)}?${params.toString()}`,
    accessToken,
    {},
    signal,
  );
  const out: GmailMessageSummary[] = [];
  for (const msg of thread.messages ?? []) {
    if (msg.payload?.headers) out.push(summaryOf(msg, msg.payload.headers));
    else out.push(await getGmailMessageSummary(accessToken, msg.id ?? "", signal));
  }
  return out;
}

export function encodeRfc2047Subject(subject: string): string {
  if (/^[\x20-\x7e]*$/.test(subject)) return subject;
  return `=?UTF-8?B?${Buffer.from(subject, "utf8").toString("base64")}?=`;
}

export function encodeBase64UrlText(input: string): string {
  return encodeBase64Url(input);
}

export { decodeBase64UrlBytes };
