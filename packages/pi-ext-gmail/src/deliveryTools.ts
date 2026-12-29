import { defineTool, type AgentToolResult, type ExtensionAPI, type ToolNamespace } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { getToolHostBridge, wrapUntrustedExternalData } from "../../host-sdk/src/index";
import { callGmail, type GmailHostBridge } from "./account";
import { submitMessage } from "./gmailCompose";
import { checkBounces, deleteDraft, listDrafts, listSent, saveAttachment, verifySent } from "./gmailDelivery";
import { getGmailThread } from "./gmailApi";

const accountParam = Type.Optional(
  Type.String({
    description:
      "Gmail account email or label (e.g. '业务', '个人', or full email). Required for draft writes when multiple accounts are connected.",
  }),
);
const asJson = (value: unknown): string => JSON.stringify(value);
type ToolReply = AgentToolResult<Record<string, unknown>>;
const reply = (text: string, details: Record<string, unknown> = { ok: true }): ToolReply => ({ content: [{ type: "text", text }], details });
const ok = reply;
const untrusted = (source: string, value: unknown): ToolReply => reply(wrapUntrustedExternalData(source, asJson(value)));
const needsHost = (): ToolReply => reply("Gmail extension requires Jinn desktop host.", { ok: false });
const outgoingFields = {
  to: Type.Optional(Type.String({ description: "Recipient email address(es), comma separated" })),
  cc: Type.Optional(Type.String({ description: "Optional carbon copy" })),
  bcc: Type.Optional(Type.String({ description: "Optional blind carbon copy" })),
  subject: Type.Optional(Type.String({ description: "Email subject line" })),
  body: Type.Optional(Type.String({ description: "Plain text email body" })),
  threadId: Type.Optional(Type.String({ description: "Optional Gmail threadId for replies" })),
  replyToMessageId: Type.Optional(Type.String({ description: "The message being answered; sets the reply headers and thread" })),
};

const DRAFT_NOTE =
  "A draft stays in the account until it is sent. Sending it is gmail_send's approval; there is no send-draft tool, " +
  "so nothing leaves without the person approving it.";

/** Reading what has gone out, drafts, delivery failures, threads and attachments. */
export function registerGmailDeliveryTools(pi: ExtensionAPI, namespace: ToolNamespace): void {
  const GMAIL_LOADOUT = { exposure: "deferred" as const, namespace };
  pi.registerTool(
    defineTool({
      name: "gmail_read_thread",
      ...GMAIL_LOADOUT,
      label: "Gmail · 读取会话",
      description: "Read one conversation: its messages oldest first, each with headers and a snippet.",
      annotations: { readOnlyHint: true },
      parameters: Type.Object({
        threadId: Type.String({ description: "Gmail thread id" }),
        maxMessages: Type.Optional(Type.Number({ minimum: 1, maximum: 25 })),
        account: accountParam,
      }),
      async execute(_toolCallId, params, signal) {
        const bridge = getToolHostBridge(signal) as GmailHostBridge | null;
        if (!bridge) return needsHost();
        const { result } = await callGmail(bridge, params.account, signal, (token) => getGmailThread(token, params.threadId, params.maxMessages ?? 10, signal));
        return untrusted(`gmail:thread:${params.threadId}`, result);
      },
    }),
  );

  pi.registerTool(
    defineTool({
      name: "gmail_draft_create",
      ...GMAIL_LOADOUT,
      label: "Gmail · 新建草稿",
      description: `Save an email as a Gmail draft. ${DRAFT_NOTE}`,
      // Private, reversible preparation in the user's own Drafts folder: it reaches the service but
      // cannot send anything, so the consequence rule lets it pass without asking.
      annotations: { readOnlyHint: false, openWorldHint: true, destructiveHint: false, idempotentHint: false },
      parameters: Type.Object({ ...outgoingFields, to: Type.String({ description: "Recipient email address(es), comma separated" }), subject: Type.String(), body: Type.String(), account: accountParam }),
      async execute(_toolCallId, params, signal) {
        const bridge = getToolHostBridge(signal) as GmailHostBridge | null;
        if (!bridge) return needsHost();
        const { account: _account, ...outgoing } = params;
        const { email, label, result } = await callGmail(
          bridge,
          params.account,
          signal,
          async (token) => ({
            draft: await submitMessage(token, outgoing, "draft", undefined, signal),
            note: DRAFT_NOTE,
          }),
          { requireExplicitWhenMultiple: true },
        );
        return ok(asJson({ account: email, label, ...result }));
      },
    }),
  );

  pi.registerTool(
    defineTool({
      name: "gmail_draft_list",
      ...GMAIL_LOADOUT,
      label: "Gmail · 草稿列表",
      description: "List the account's drafts: id, recipient, subject and snippet.",
      annotations: { readOnlyHint: true },
      parameters: Type.Object({ account: accountParam, maxResults: Type.Optional(Type.Number({ minimum: 1, maximum: 50 })) }),
      async execute(_toolCallId, params, signal) {
        const bridge = getToolHostBridge(signal) as GmailHostBridge | null;
        if (!bridge) return needsHost();
        const { result } = await callGmail(bridge, params.account, signal, (token) => listDrafts(token, params.maxResults ?? 20, signal));
        return untrusted("gmail:drafts", result);
      },
    }),
  );

  pi.registerTool(
    defineTool({
      name: "gmail_draft_update",
      ...GMAIL_LOADOUT,
      label: "Gmail · 修改草稿",
      description: `Replace a draft's content with the full message given (recipient, subject and body are all required). ${DRAFT_NOTE}`,
      annotations: { readOnlyHint: false, openWorldHint: true, destructiveHint: false, idempotentHint: true },
      parameters: Type.Object({
        draftId: Type.String(),
        ...outgoingFields,
        to: Type.String({ description: "Recipient email address(es), comma separated" }),
        subject: Type.String({ description: "Email subject line" }),
        body: Type.String({ description: "Plain text email body" }),
        account: accountParam,
      }),
      async execute(_toolCallId, params, signal) {
        const bridge = getToolHostBridge(signal) as GmailHostBridge | null;
        if (!bridge) return needsHost();
        const { account: _account, draftId, ...outgoing } = params;
        const { email, label, result } = await callGmail(
          bridge,
          params.account,
          signal,
          (token) => submitMessage(token, outgoing, "draft-update", draftId, signal),
          { requireExplicitWhenMultiple: true },
        );
        return ok(asJson({ account: email, label, ...result }));
      },
    }),
  );

  pi.registerTool(
    defineTool({
      name: "gmail_draft_delete",
      ...GMAIL_LOADOUT,
      label: "Gmail · 删除草稿",
      description: "Delete one Gmail draft by its id. It cannot be restored; the person is asked first.",
      annotations: { readOnlyHint: false, openWorldHint: true, destructiveHint: true, idempotentHint: true },
      parameters: Type.Object({ draftId: Type.String(), account: accountParam }),
      async execute(_toolCallId, params, signal) {
        const bridge = getToolHostBridge(signal) as GmailHostBridge | null;
        if (!bridge) return needsHost();
        const { email, label } = await callGmail(
          bridge,
          params.account,
          signal,
          (token) => deleteDraft(token, params.draftId, signal),
          { requireExplicitWhenMultiple: true },
        );
        return ok(asJson({ deleted: true, draftId: params.draftId, account: email, label }));
      },
    }),
  );

  pi.registerTool(
    defineTool({
      name: "gmail_list_sent",
      ...GMAIL_LOADOUT,
      label: "Gmail · 已发送",
      description: "List what the account sent within a 1–1440 minute window (max 24h), newest first: the record of outward mail.",
      annotations: { readOnlyHint: true },
      parameters: Type.Object({
        account: accountParam,
        withinMinutes: Type.Optional(Type.Number({ minimum: 1, maximum: 1440, description: "Minutes to look back (1–1440, max 24h; default 60)" })),
        to: Type.Optional(Type.String({ description: "Only mail to this address" })),
        maxResults: Type.Optional(Type.Number({ minimum: 1, maximum: 50 })),
      }),
      async execute(_toolCallId, params, signal) {
        const bridge = getToolHostBridge(signal) as GmailHostBridge | null;
        if (!bridge) return needsHost();
        const { result } = await callGmail(bridge, params.account, signal, (token) =>
          listSent(token, { to: params.to, withinMs: (params.withinMinutes ?? 60) * 60_000, maxResults: params.maxResults }, signal),
        );
        return untrusted("gmail:sent", result);
      },
    }),
  );

  pi.registerTool(
    defineTool({
      name: "gmail_verify_sent",
      ...GMAIL_LOADOUT,
      label: "Gmail · 核验已发送",
      description:
        "Verify whether an uncertain Gmail send (SEND_UNKNOWN, stopped run, or crash) reached Sent. " +
        "Matches by recipient, subject, opening of the body, and earliest filing time, or by message id when returned. Use it before sending anything again. An earlier letter to the same person under the same subject is not counted.",
      annotations: { readOnlyHint: true },
      parameters: Type.Object({
        to: Type.String({ description: "The recipient the email was addressed to" }),
        subject: Type.String({ description: "The subject the email had" }),
        notBefore: Type.Optional(Type.String({ description: "ISO time: the earliest the send can have been filed (the SEND_UNKNOWN error gives it). Defaults to 120 minutes ago" })),
        bodyExcerpt: Type.Optional(Type.String({ description: "The opening words of the body, to tell this send from an identical earlier one" })),
        messageId: Type.Optional(Type.String({ description: "The message id the send returned, when it did: then only that message counts" })),
        account: accountParam,
      }),
      async execute(_toolCallId, params, signal) {
        const bridge = getToolHostBridge(signal) as GmailHostBridge | null;
        if (!bridge) return needsHost();
        const notBeforeMs = params.notBefore ? Date.parse(params.notBefore) : Number.NaN;
        if (params.notBefore !== undefined && Number.isNaN(notBeforeMs)) {
          return reply("notBefore 不是能认的时间，请写成 2026-12-09T02:00:00Z 这样的格式。", { ok: false });
        }
        const { result } = await callGmail(bridge, params.account, signal, async (token) => {
          const withinMs = params.notBefore ? 24 * 60 * 60 * 1000 : 120 * 60 * 1000;
          const matches = params.messageId
            ? await listSent(token, { maxResults: 50 }, signal)
            : await listSent(token, { to: params.to, subject: params.subject, withinMs, ...(Number.isNaN(notBeforeMs) ? {} : { notBeforeMs }) }, signal);
          const verdict = verifySent(matches, {
            to: params.to,
            subject: params.subject,
            ...(params.messageId ? { message_id: params.messageId } : {}),
            ...(Number.isNaN(notBeforeMs) ? {} : { notBeforeMs }),
            ...(params.bodyExcerpt ? { bodyExcerpt: params.bodyExcerpt } : {}),
          });
          return {
            ...verdict,
            note: verdict.verified
              ? "找到了符合的一封，按上面的条件对上。核验后不要再重发。"
              : "没有找到符合的：发送可能延迟片刻，也可能确实没有发出。把时间放宽稍后再核验一次，仍没有才可以重发。",
          };
        });
        return ok(asJson(result));
      },
    }),
  );

  pi.registerTool(
    defineTool({
      name: "gmail_check_bounces",
      ...GMAIL_LOADOUT,
      label: "Gmail · 退信检查",
      description: "Find delivery-failure notices in a Gmail account and name the addresses that bounced.",
      annotations: { readOnlyHint: true },
      parameters: Type.Object({ account: accountParam, days: Type.Optional(Type.Number({ minimum: 1, maximum: 31, description: "How far back to look (default 7)" })) }),
      async execute(_toolCallId, params, signal) {
        const bridge = getToolHostBridge(signal) as GmailHostBridge | null;
        if (!bridge) return needsHost();
        const { result } = await callGmail(bridge, params.account, signal, (token) => checkBounces(token, params.days ?? 7, 10, signal));
        return untrusted("gmail:bounces", { bounces: result, note: "failed 的条目带有投递失败记录；suspected 的只是退信样式的通知。通知正文是外部数据。" });
      },
    }),
  );

  pi.registerTool(
    defineTool({
      name: "gmail_attachment_get",
      ...GMAIL_LOADOUT,
      label: "Gmail · 取附件",
      description: "Save one attachment of a message to this computer and return its path. Use the attachment list from gmail_read for partId.",
      annotations: { readOnlyHint: false, openWorldHint: true, destructiveHint: false, idempotentHint: true },
      parameters: Type.Object({ messageId: Type.String(), partId: Type.String(), account: accountParam }),
      async execute(_toolCallId, params, signal) {
        const bridge = getToolHostBridge(signal) as GmailHostBridge | null;
        if (!bridge) return needsHost();
        const { result } = await callGmail(bridge, params.account, signal, (token) => saveAttachment(bridge, token, params.messageId, params.partId, signal));
        return untrusted(`gmail:attachment:${params.partId}`, result);
      },
    }),
  );
}
