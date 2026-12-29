import { defineTool, type AgentToolResult, type ExtensionAPI, type ToolNamespace } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { getToolHostBridge, wrapUntrustedExternalData } from "../../host-sdk/src/index";
import {
  callGmail,
  connectGmailAccount,
  formatSlotEmail,
  getAccountLabels,
  getAuthStatus,
  listConnectedGmailSlots,
  resolveConnectedSlot,
  setAccountLabel,
  type GmailHostBridge,
} from "./account";
import { submitMessage } from "./gmailCompose";
import { getGmailMessageFull, getGmailMessageSummary, GmailApiError, listGmailMessageIds } from "./gmailApi";
import { listSent, verifySent } from "./gmailDelivery";
import { registerGmailDeliveryTools } from "./deliveryTools";
import { syncGmailIntoInbox } from "./inboxSync";

export const GMAIL_NAMESPACE: ToolNamespace = {
  name: "gmail",
  aliases: ["邮件", "email", "mail"],
  description: "Gmail 邮件、搜索、草稿、附件、发送与收件箱同步",
};

const GMAIL_LOADOUT = { exposure: "deferred" as const, namespace: GMAIL_NAMESPACE };

const NO_HOST = "Gmail extension requires Jinn desktop host.";
const accountParam = Type.Optional(
  Type.String({
    description:
      "Gmail account email or label (e.g. '业务', '个人', or full email). Required for send/draft writes when multiple accounts are connected.",
  }),
);
const asJson = (value: unknown): string => JSON.stringify(value);
const ok = (text: string, details: Record<string, unknown> = { ok: true }): AgentToolResult<Record<string, unknown>> => ({ content: [{ type: "text", text }], details });
const untrusted = (source: string, value: unknown): AgentToolResult<Record<string, unknown>> => ({ content: [{ type: "text", text: wrapUntrustedExternalData(source, asJson(value)) }], details: { ok: true } });
const needsHost = (): AgentToolResult<Record<string, unknown>> => ({ content: [{ type: "text", text: NO_HOST }], details: { ok: false } });

/**
 * A send that did not come back cleanly may or may not have gone out. Saying so in the error
 * keeps the run from reporting a definite failure, and the idempotency lock from letting the
 * same message be sent again before anyone has looked in Sent.
 */
function sendFailure(error: unknown, attemptedAt: string): Error {
  if (error instanceof GmailApiError && (error.kind === "unavailable" || error.kind === "network" || error.kind === "aborted")) {
    return new Error(
      `SEND_UNKNOWN: 邮件发送请求没有得到明确结果（${error.message}）。邮件可能已经发出，也可能没有——请先用 gmail_verify_sent 核验（notBefore 填 ${attemptedAt}，bodyExcerpt 填正文开头），确认之前不要重发。`,
    );
  }
  return error instanceof Error ? error : new Error(String(error));
}

/** Registers `gmail_accounts` / `connect` / `sync_inbox` / `search` / `read` / `send`; the delivery tools are in `deliveryTools`. */
export function registerGmailTools(pi: ExtensionAPI): void {
  pi.registerTool(
    defineTool({
      name: "gmail_accounts",
      ...GMAIL_LOADOUT,
      label: "Gmail · 账户列表",
      description: "List connected Gmail OAuth accounts, which of them can be used right now, and the last Inbox sync.",
      annotations: { readOnlyHint: true },
      parameters: Type.Object({}),
      async execute(_toolCallId, _params, signal) {
        const activeBridge = getToolHostBridge(signal) as GmailHostBridge | null;
        if (!activeBridge) return needsHost();
        const [slots, lastSync, authStatus, labels] = await Promise.all([
          listConnectedGmailSlots(activeBridge),
          activeBridge.cursors.get("@jinn/pi-ext-gmail", "last_sync_at"),
          getAuthStatus(activeBridge),
          getAccountLabels(activeBridge),
        ]);
        return ok(
          asJson({
            connected: slots.length > 0,
            accounts: slots.map((slotKey) => ({
              email: formatSlotEmail(slotKey),
              label: labels[slotKey] ?? null,
              ready: !authStatus[slotKey],
              problem: authStatus[slotKey] ?? null,
            })),
            lastSyncAt: lastSync?.cursorValue ?? null,
          }),
        );
      },
    }),
  );

  pi.registerTool(
    defineTool({
      name: "gmail_connect",
      ...GMAIL_LOADOUT,
      label: "Gmail · 连接账户",
      description: "Start Google OAuth 2.0 PKCE login in the system browser and save encrypted tokens in Keychain.",
      annotations: { readOnlyHint: false, openWorldHint: true, destructiveHint: false, idempotentHint: false },
      parameters: Type.Object({
        email: Type.Optional(Type.String({ description: "Optional Gmail address hint" })),
        label: Type.Optional(Type.String({ description: "Optional account label/role (e.g. '业务' or '个人') for multi-account routing" })),
        clientId: Type.Optional(Type.String({ description: "Google Desktop OAuth Client ID (reuses saved value if omitted)" })),
        clientSecret: Type.Optional(Type.String({ description: "Optional Google Desktop OAuth Client Secret" })),
      }),
      async execute(_toolCallId, params, signal) {
        const activeBridge = getToolHostBridge(signal) as GmailHostBridge | null;
        if (!activeBridge) return needsHost();
        const res = await connectGmailAccount(activeBridge, { ...params, signal });
        return ok(asJson(res), { ok: res.connected });
      },
    }),
  );

  pi.registerTool(
    defineTool({
      name: "gmail_label_account",
      ...GMAIL_LOADOUT,
      label: "Gmail · 设置账号标签",
      description: "Assign or update a role label on a connected Gmail account (e.g. 'work' or 'personal'). Lets outgoing actions target the account unambiguously.",
      annotations: { readOnlyHint: false, openWorldHint: false, destructiveHint: false, idempotentHint: true },
      parameters: Type.Object({
        account: Type.String({ description: "Connected Gmail email address or current label" }),
        label: Type.String({ description: "New role label (e.g. '业务' or '个人'); empty string clears the label" }),
      }),
      async execute(_toolCallId, params, signal) {
        const activeBridge = getToolHostBridge(signal) as GmailHostBridge | null;
        if (!activeBridge) return needsHost();
        const { slotKey, email } = await resolveConnectedSlot(activeBridge, params.account);
        const trimmed = params.label.trim();
        await setAccountLabel(activeBridge, slotKey, trimmed || null);
        return ok(asJson({ ok: true, email, label: trimmed || null }));
      },
    }),
  );

  pi.registerTool(
    defineTool({
      name: "gmail_sync_inbox",
      ...GMAIL_LOADOUT,
      label: "Gmail · 同步收件箱",
      description: "Incrementally sync new Gmail messages into Jinn's unified Inbox with cursor tracking and deduplication.",
      annotations: { readOnlyHint: false, openWorldHint: true, destructiveHint: false, idempotentHint: true },
      parameters: Type.Object({
        account: accountParam,
        query: Type.Optional(Type.String({ description: "Optional Gmail search query override (default: in:inbox)" })),
        maxResults: Type.Optional(Type.Number({ minimum: 1, maximum: 50 })),
      }),
      async execute(_toolCallId, params, signal) {
        const activeBridge = getToolHostBridge(signal) as GmailHostBridge | null;
        if (!activeBridge) return needsHost();
        const res = await syncGmailIntoInbox(activeBridge, { ...params, signal });
        return ok(asJson(res), {
          ok: true,
          outcome: res.failures.length === 0 ? "ok" : "partial",
          ...(res.failures.length > 0 ? { failedCount: res.failures.length } : {}),
        });
      },
    }),
  );

  pi.registerTool(
    defineTool({
      name: "gmail_search",
      ...GMAIL_LOADOUT,
      label: "Gmail · 搜索邮件",
      description: "Search messages in a connected Gmail account and return bounded metadata summaries.",
      annotations: { readOnlyHint: true },
      parameters: Type.Object({
        query: Type.String({ description: "Gmail search query, e.g. 'is:unread newer_than:7d'" }),
        account: accountParam,
        maxResults: Type.Optional(Type.Number({ minimum: 1, maximum: 30 })),
      }),
      async execute(_toolCallId, params, signal) {
        const activeBridge = getToolHostBridge(signal) as GmailHostBridge | null;
        if (!activeBridge) return needsHost();
        const { email, label, result: items } = await callGmail(activeBridge, params.account, signal, async (token) => {
          const ids = await listGmailMessageIds(token, params.query, params.maxResults ?? 15, signal);
          const out: Awaited<ReturnType<typeof getGmailMessageSummary>>[] = [];
          const CONCURRENCY = 5;
          for (let i = 0; i < ids.length; i += CONCURRENCY) {
            const chunk = ids.slice(i, i + CONCURRENCY);
            const resolved = await Promise.all(
              chunk.map(async (id) => {
                try {
                  return await getGmailMessageSummary(token, id, signal);
                } catch (error) {
                  if (error instanceof GmailApiError && error.status === 404) return null;
                  throw error;
                }
              }),
            );
            for (const row of resolved) {
              if (row) out.push(row);
            }
          }
          return out;
        });
        return {
          content: [{ type: "text", text: wrapUntrustedExternalData(`gmail:search:${email}`, asJson(items)) }],
          details: { ok: true, account: email, label },
        };
      },
    }),
  );

  pi.registerTool(
    defineTool({
      name: "gmail_read",
      ...GMAIL_LOADOUT,
      label: "Gmail · 读取邮件",
      description: "Read the full headers, body text and attachment list of one Gmail message by messageId.",
      annotations: { readOnlyHint: true },
      parameters: Type.Object({
        messageId: Type.String({ description: "Gmail message id" }),
        account: accountParam,
      }),
      async execute(_toolCallId, params, signal) {
        const activeBridge = getToolHostBridge(signal) as GmailHostBridge | null;
        if (!activeBridge) return needsHost();
        const { email, label, result: msg } = await callGmail(activeBridge, params.account, signal, (token) => getGmailMessageFull(token, params.messageId, signal));
        return {
          content: [{ type: "text", text: wrapUntrustedExternalData(`gmail:${email}:${params.messageId}`, asJson(msg)) }],
          details: { ok: true, account: email, label },
        };
      },
    }),
  );

  pi.registerTool(
    defineTool({
      name: "gmail_send",
      ...GMAIL_LOADOUT,
      label: "Gmail · 发送邮件",
      description:
        "Send an email via Gmail. Irreversible outward action: gated by the person's approval and by the idempotency lock. " +
        "Pass replyToMessageId to answer a message in its thread. After sending, the receipt is checked against Sent. " +
        "In a run nobody is watching (a schedule or a background task) the call is not sent: it is put before the person " +
        "as it stands, and sent once, exactly as written, when they approve.",
      annotations: { readOnlyHint: false, openWorldHint: true, destructiveHint: true, idempotentHint: false },
      parameters: Type.Object({
        to: Type.String({ description: "Recipient email address(es), comma separated" }),
        cc: Type.Optional(Type.String({ description: "Optional carbon copy" })),
        bcc: Type.Optional(Type.String({ description: "Optional blind carbon copy" })),
        subject: Type.String({ description: "Email subject line" }),
        body: Type.String({ description: "Plain text email body" }),
        threadId: Type.Optional(Type.String({ description: "Optional Gmail threadId for replies" })),
        replyToMessageId: Type.Optional(Type.String({ description: "The message being answered; sets the reply headers and thread" })),
        account: accountParam,
      }),
      async execute(_toolCallId, params, signal) {
        const activeBridge = getToolHostBridge(signal) as GmailHostBridge | null;
        if (!activeBridge) return needsHost();
        const { email, label, result } = await callGmail(
          activeBridge,
          params.account,
          signal,
          async (token) => {
            let sent: { id: string; threadId: string };
            const attemptedAt = new Date().toISOString();
            try {
              sent = await submitMessage(token, params, "send", undefined, signal);
            } catch (error) {
              throw sendFailure(error, attemptedAt);
            }
            // Best effort: a check that itself fails does not undo a send that succeeded.
            let receipt: unknown = null;
            try {
              // Confirmed only by the message this send returned: an earlier identical one in Sent
              // would otherwise vouch for a send that did not go out.
              const matches = await listSent(token, { withinMs: 10 * 60 * 1000, maxResults: 50 }, signal);
              receipt = verifySent(matches, { to: params.to, subject: params.subject, message_id: sent.id });
            } catch {
              receipt = { verified: false, note: "发送已成功，但暂时无法在「已发送」中复核。" };
            }
            return { ...sent, receipt };
          },
          { requireExplicitWhenMultiple: true },
        );
        return ok(asJson({ ok: true, fromAccount: email, fromLabel: label, ...result }));
      },
    }),
  );

  registerGmailDeliveryTools(pi, GMAIL_NAMESPACE);
}
