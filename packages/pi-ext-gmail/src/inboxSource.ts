import {
  callGmail,
  hasBuiltinGoogleClient,
  CLIENT_ID_SECRET_NAME,
  CLIENT_SECRET_SECRET_NAME,
  connectGmailAccount,
  EXTENSION_ID,
  formatSlotEmail,
  formatSlotWithLabel,
  getAccountLabels,
  listConnectedGmailSlots,
  resolveConnectedSlot,
  setAccountLabel,
  type GmailHostBridge,
} from "./account";
import { submitMessage } from "./gmailCompose";
import { syncGmailIntoInbox } from "./inboxSync";
import type {
  ExtensionConfigField,
  ExtensionConfigRegistration,
  InboxConnectField,
} from "../../host-sdk/src/index";

/** The panel while its field list is still being settled: a build may already name the client. */
type MutableConfigPanel = Omit<ExtensionConfigRegistration, "fields"> & {
  fields: ExtensionConfigField[];
};

/**
 * Registers the Gmail inbox source (incremental pull into Jinn's unified Inbox) and the
 * declarative plugin UI config panel rendered generically by Settings -> 插件.
 */
export function registerGmailInboxSource(bridge: GmailHostBridge): void {
  const builtinClient = hasBuiltinGoogleClient();
  // With a client already available, connecting asks for the mailbox and nothing else. Without
  // one, the two client fields stay until the person saves (or a build carries) a client.
  const connectFields: InboxConnectField[] = builtinClient
    ? [
        { key: "email", label: "账号邮箱", placeholder: "可选，用于预填登录账号" },
        { key: "label", label: "账号标签", placeholder: "可选，如：业务 / 个人" },
      ]
    : [
        { key: "email", label: "账号邮箱", placeholder: "留空则连接默认账号" },
        { key: "label", label: "账号标签", placeholder: "可选，如：业务 / 个人" },
        { key: "clientId", label: "Client ID", placeholder: "留空则用插件自带的 OAuth 应用" },
        { key: "clientSecret", label: "Client Secret", secret: true },
      ];
  const registered = bridge.inbox.registerSource({
    id: "gmail",
    name: "Gmail",
    description: "通过独立 Gmail 插件增量拉取邮件并汇入 Jinn 统一收件箱（支持多账号与去重）",
    extensionId: EXTENSION_ID,
    async getStatus() {
      const [slots, lastSync, labels] = await Promise.all([
        listConnectedGmailSlots(bridge),
        bridge.cursors.get(EXTENSION_ID, "last_sync_at"),
        getAccountLabels(bridge),
      ]);
      return {
        connected: slots.length > 0,
        accountSummary: slots.length > 0 ? slots.map((s) => formatSlotWithLabel(s, labels)).join(", ") : null,
        lastSyncAt: lastSync?.cursorValue ?? null,
        errorMessage: null,
      };
    },
    syncNow: (options) => syncGmailIntoInbox(bridge, options),
    connectFields,
    connect: (options) =>
      connectGmailAccount(bridge, {
        email: options?.email,
        label: options?.label,
        clientId: options?.clientId,
        clientSecret: options?.clientSecret,
      }),
    async disconnect(accountKey) {
      const [slots, labels] = await Promise.all([listConnectedGmailSlots(bridge), getAccountLabels(bridge)]);
      const normalized = accountKey?.trim().toLowerCase();
      const targets = normalized
        ? slots.filter(
            (s) =>
              s.toLowerCase() === normalized ||
              formatSlotEmail(s).toLowerCase() === normalized ||
              labels[s]?.trim().toLowerCase() === normalized,
          )
        : slots;
      for (const slot of targets) {
        await bridge.oauth.logout(slot);
        // The next connection starts reading from the beginning again, not from wherever this one stopped.
        await bridge.cursors.set(EXTENSION_ID, `history:${slot}`, "");
        await setAccountLabel(bridge, slot, null);
      }
      return {
        disconnected: targets.length > 0,
        message: targets.length > 0 ? `已断开 ${targets.length} 个 Gmail 账号授权。` : "当前没有已连接的 Gmail 账号。",
      };
    },
  });

  // With a client of the app's own (saved or built in), connecting is one click and Google Cloud
  // Console never appears: the two registration fields are taken out of the same object the page
  // reads, as soon as the check comes back.
  void (async () => {
    const hasClient = hasBuiltinGoogleClient()
      || Boolean(await bridge.secrets.get(CLIENT_ID_SECRET_NAME).catch(() => null));
    if (hasClient) {
      registered.connectFields = [
        { key: "email", label: "账号邮箱", placeholder: "可选，用于预填登录账号" },
        { key: "label", label: "账号标签", placeholder: "可选，如：业务 / 个人" },
      ];
    }
  })();

  const configPanel: MutableConfigPanel = {
    extensionId: EXTENSION_ID,
    title: "Gmail OAuth 与收件箱同步配置",
    description: "凭据加密存储在 macOS 钥匙串中，不会以明文落盘。支持同时连接多个 Gmail（如个人号 + 业务号）并用标签区分。",
    fields: [
      {
        key: "clientId",
        label: "Google Desktop OAuth Client ID",
        type: "secret",
        secretName: CLIENT_ID_SECRET_NAME,
        placeholder: "xxxx.apps.googleusercontent.com",
        required: true,
      },
      {
        key: "clientSecret",
        label: "Google OAuth Client Secret（可选）",
        type: "secret",
        secretName: CLIENT_SECRET_SECRET_NAME,
        placeholder: "GOCSPX-...",
      },
      {
        key: "email",
        label: "账号邮箱（可选；断开单个账号或改标签时填此项）",
        type: "text",
        placeholder: "you@gmail.com",
      },
      {
        key: "label",
        label: "账号标签（可选，如：业务 / 个人）",
        type: "text",
        placeholder: "业务",
      },
    ],
    actions: [
      { id: "connect", label: "连接 / 新增 Gmail 账号", variant: "default" },
      { id: "set_label", label: "保存账号标签", variant: "secondary" },
      { id: "sync", label: "立即同步收件箱", variant: "secondary" },
      { id: "disconnect", label: "断开账号授权", variant: "destructive" },
    ],
    async getStatus() {
      const [slots, lastSync, labels, hasClientId, hasClientSecret] = await Promise.all([
        listConnectedGmailSlots(bridge),
        bridge.cursors.get(EXTENSION_ID, "last_sync_at"),
        getAccountLabels(bridge),
        bridge.secrets.get(CLIENT_ID_SECRET_NAME),
        bridge.secrets.get(CLIENT_SECRET_SECRET_NAME),
      ]);
      const configuredSecrets: string[] = [];
      if (hasClientId?.trim()) configuredSecrets.push("clientId");
      if (hasClientSecret?.trim()) configuredSecrets.push("clientSecret");
      const savedClient = configuredSecrets.length > 0;
      const accountList = slots.map((s) => ({
        email: formatSlotEmail(s),
        label: labels[s]?.trim() || "",
      }));
      return {
        connected: slots.length > 0,
        summary:
          slots.length > 0
            ? `已连接 ${slots.map((s) => formatSlotWithLabel(s, labels)).join("、")}${lastSync?.cursorValue ? ` · 上次同步 ${lastSync.cursorValue}` : ""}`
            : hasBuiltinGoogleClient()
              ? "使用内置 Google 客户端 · 尚未连接 Gmail 账号"
              : savedClient
                ? "使用已保存的 Google 客户端 · 尚未连接 Gmail 账号"
                : "尚未连接 Gmail 账号",
        values: {
          connectedAccounts: JSON.stringify(accountList),
        },
        configuredSecrets,
      };
    },
    async saveValues(values) {
      const clientId = typeof values.clientId === "string" ? values.clientId.trim() : "";
      const clientSecret = typeof values.clientSecret === "string" ? values.clientSecret.trim() : "";
      if (!clientId && !clientSecret) {
        return { ok: true, message: "没有需要保存的客户端配置；连接时使用当前可用的 Google 客户端。" };
      }
      if (clientId) await bridge.secrets.set(CLIENT_ID_SECRET_NAME, clientId);
      if (clientSecret) await bridge.secrets.set(CLIENT_SECRET_SECRET_NAME, clientSecret);
      return { ok: true, message: "Gmail OAuth 凭据已加密保存至钥匙串。" };
    },
    async runAction(actionId, values) {
      if (actionId === "connect") {
        const res = await connectGmailAccount(bridge, {
          email: typeof values?.email === "string" ? values.email : undefined,
          label: typeof values?.label === "string" ? values.label : undefined,
          clientId: typeof values?.clientId === "string" ? values.clientId : undefined,
          clientSecret: typeof values?.clientSecret === "string" ? values.clientSecret : undefined,
        });
        return { ok: res.connected, message: res.message };
      }
      if (actionId === "set_label") {
        const emailInput = typeof values?.email === "string" ? values.email.trim() : "";
        const labelInput = typeof values?.label === "string" ? values.label.trim() : "";
        const { slotKey, email } = await resolveConnectedSlot(bridge, emailInput || undefined, {
          requireExplicitWhenMultiple: true,
        });
        await setAccountLabel(bridge, slotKey, labelInput || null);
        return {
          ok: true,
          message: labelInput ? `已将 ${email} 的标签设为「${labelInput}」。` : `已清除 ${email} 的标签。`,
        };
      }
      if (actionId === "sync") {
        try {
          const res = await syncGmailIntoInbox(bridge, { maxResults: 20 });
          return { ok: true, message: res.summary };
        } catch (err) {
          return { ok: false, message: err instanceof Error ? err.message : "Gmail 同步失败，请稍后重试。" };
        }
      }
      if (actionId === "disconnect") {
        const target = typeof values?.email === "string" ? values.email.trim() : "";
        const res = await registered.disconnect!(target || undefined);
        return { ok: true, message: res.message };
      }
      if (actionId === "send_email") {
        return {
          ok: false,
          message:
            "对话卡片直发功能已暂停以升级防重发与外发审计机制；请先点「存为草稿」在 Gmail 核对后发送，或让助手通过审批流程发送。",
        };
      }
      if (actionId === "create_draft") {
        const to = typeof values?.to === "string" ? values.to.trim() : "";
        const cc = typeof values?.cc === "string" ? values.cc.trim() : "";
        const bcc = typeof values?.bcc === "string" ? values.bcc.trim() : "";
        const subject = typeof values?.subject === "string" ? values.subject.trim() : "";
        const body = typeof values?.body === "string" ? values.body : "";
        const account = typeof values?.account === "string" ? values.account.trim() || undefined : undefined;
        const threadId = typeof values?.threadId === "string" ? values.threadId.trim() || undefined : undefined;
        const replyToMessageId =
          typeof values?.replyToMessageId === "string" ? values.replyToMessageId.trim() || undefined : undefined;
        if (!to) return { ok: false, message: "收件人邮箱不能为空。" };
        if (!subject && !replyToMessageId && !threadId) return { ok: false, message: "邮件主题不能为空。" };
        try {
          const { email } = await callGmail(
            bridge,
            account,
            undefined,
            async (token) =>
              submitMessage(
                token,
                { to, cc: cc || undefined, bcc: bcc || undefined, subject, body, threadId, replyToMessageId },
                "draft",
                undefined,
              ),
            { requireExplicitWhenMultiple: true },
          );
          return { ok: true, message: `已保存草稿至 ${email}。` };
        } catch (err) {
          return { ok: false, message: err instanceof Error ? err.message : "Gmail 草稿保存失败，请稍后重试。" };
        }
      }
      return { ok: false, message: `未知操作：${actionId}` };
    },
  };
  bridge.ui.registerExtensionConfig(configPanel);
  if (builtinClient) {
    // The build already names the client: leave only the mailbox hint & role label, so nobody is asked for one.
    configPanel.fields.splice(
      0,
      configPanel.fields.length,
      ...configPanel.fields.filter((field) => field.key === "email" || field.key === "label"),
    );
  }
}
