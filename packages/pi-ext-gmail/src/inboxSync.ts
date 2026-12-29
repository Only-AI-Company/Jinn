import { getGmailMessageSummary, getGmailProfile, listGmailHistoryAdded, listGmailMessageIds } from "./gmailApi";
import {
  EXTENSION_ID,
  formatSlotEmail,
  getAccountLabels,
  listConnectedGmailSlots,
  resolveAccessToken,
  type GmailHostBridge,
} from "./account";

export interface GmailSyncResult {
  readonly ingestedCount: number;
  readonly deduplicatedCount: number;
  /** Accounts that could not be read this time, with why. The others were still synced. */
  readonly failures: readonly { readonly account: string; readonly error: string }[];
  readonly summary: string;
}

const webLink = (email: string, messageId: string): string =>
  `https://mail.google.com/mail/u/?authuser=${encodeURIComponent(email)}#inbox/${encodeURIComponent(messageId)}`;

/**
 * Pulls new Inbox mail of each connected account into the unified Inbox.
 *
 * The cursor is the id of the last history record whose messages were ingested. A page cut
 * short by `maxResults` keeps the cursor at that record and the next sync continues from it, so
 * a busy mailbox that yields more than one page is drained over a few syncs instead of the same
 * first page coming back forever. A message already in the Inbox still counts as processed.
 */
export async function syncGmailIntoInbox(
  bridge: GmailHostBridge,
  options?: { readonly account?: string; readonly query?: string; readonly maxResults?: number; readonly signal?: AbortSignal },
): Promise<GmailSyncResult> {
  const allSlots = await listConnectedGmailSlots(bridge);
  if (allSlots.length === 0) {
    throw new Error("尚未连接 Gmail 账号，无法同步邮件。请先完成 Gmail OAuth 授权。");
  }
  const targetSlots = options?.account
    ? [(await resolveAccessToken(bridge, options.account)).slotKey]
    : allSlots;

  const maxResults = Math.max(1, Math.min(50, Math.round(options?.maxResults ?? 20)));
  const failures: { account: string; error: string }[] = [];
  let ingestedCount = 0;
  let deduplicatedCount = 0;

  for (const slotKey of targetSlots) {
    try {
      const counts = await syncOneAccount(bridge, slotKey, maxResults, options);
      ingestedCount += counts.ingested;
      deduplicatedCount += counts.deduplicated;
    } catch (error) {
      // One account's expired login or network failure is reported; the other accounts still sync.
      failures.push({ account: formatSlotEmail(slotKey), error: error instanceof Error ? error.message : String(error) });
    }
  }

  const synced = targetSlots.length - failures.length;
  if (synced === 0 && failures.length > 0) {
    throw new Error(
      `Gmail 同步失败（0/${targetSlots.length} 个账号成功）：${failures.map((f) => `${f.account}（${f.error}）`).join("；")}`,
    );
  }
  const summary =
    `已从 ${synced}/${targetSlots.length} 个 Gmail 账号同步：新增 ${ingestedCount} 条，去重跳过 ${deduplicatedCount} 条。` +
    (failures.length > 0 ? ` 未能同步：${failures.map((f) => `${f.account}（${f.error}）`).join("；")}` : "");
  return { ingestedCount, deduplicatedCount, failures, summary };
}

async function syncOneAccount(
  bridge: GmailHostBridge,
  slotKey: string,
  maxResults: number,
  options: { readonly query?: string; readonly signal?: AbortSignal } | undefined,
): Promise<{ ingested: number; deduplicated: number }> {
  const [{ token }, labels] = await Promise.all([resolveAccessToken(bridge, slotKey), getAccountLabels(bridge)]);
  const emailLabel = formatSlotEmail(slotKey);
  const roleLabel = labels[slotKey]?.trim();
  const titleTag = roleLabel ? `Gmail · ${roleLabel} · ${emailLabel}` : `Gmail · ${emailLabel}`;
  const cursorKey = `history:${slotKey}`;
  const existingCursor = await bridge.cursors.get(EXTENSION_ID, cursorKey);
  const isFilteredQuery = Boolean(options?.query?.trim());
  const signal = options?.signal;

  let messageIds: readonly string[] = [];
  // Where the next sync starts: null leaves the cursor where it is.
  let nextHistoryId: string | null = null;

  if (existingCursor?.cursorValue && !isFilteredQuery) {
    const historyRes = await listGmailHistoryAdded(token, existingCursor.cursorValue, maxResults, signal);
    if (historyRes.historyExpired) {
      // Gmail no longer keeps this far back: start again from the newest mail and from now on.
      const profile = await getGmailProfile(token, signal);
      nextHistoryId = profile.historyId || null;
      messageIds = await listGmailMessageIds(token, "in:inbox", maxResults, signal);
    } else {
      messageIds = historyRes.messageIds;
      if (!historyRes.hasMore || historyRes.lastRecordId) nextHistoryId = historyRes.lastRecordId;
    }
  } else {
    const profile = await getGmailProfile(token, signal);
    // Do not overwrite the main inbox cursor when running a filtered one-off query.
    nextHistoryId = isFilteredQuery ? null : profile.historyId || null;
    messageIds = await listGmailMessageIds(token, options?.query?.trim() || "in:inbox", maxResults, signal);
  }

  let ingested = 0;
  let deduplicated = 0;
  for (const msgId of messageIds) {
    let summary;
    try {
      summary = await getGmailMessageSummary(token, msgId, signal);
    } catch (error) {
      // Skip messages deleted between history list and fetch instead of bricking incremental sync.
      if ((error as { status?: number }).status === 404) continue;
      throw error;
    }
    const bodyPreview = [
      `发件人：${summary.from}`,
      summary.date ? `时间：${summary.date}` : null,
      summary.snippet ? `摘要：${summary.snippet}` : null,
    ]
      .filter((line): line is string => Boolean(line))
      .join("\n");

    const result = await bridge.inbox.ingest({
      sourceExtensionId: EXTENSION_ID,
      externalId: `${slotKey}:${summary.id}`,
      title: `[${titleTag}] ${summary.subject}`,
      parts: [
        { kind: "text", text: bodyPreview },
        { kind: "url", url: webLink(emailLabel, summary.id), title: "在 Gmail 中查看原邮件" },
      ],
      snapshotText: bodyPreview,
    });
    if (result.deduplicated) deduplicated += 1;
    else ingested += 1;
  }

  if (nextHistoryId && nextHistoryId !== existingCursor?.cursorValue) {
    await bridge.cursors.set(EXTENSION_ID, cursorKey, nextHistoryId);
  }
  if (!isFilteredQuery) {
    await bridge.cursors.set(EXTENSION_ID, "last_sync_at", new Date().toISOString());
  }
  return { ingested, deduplicated };
}
