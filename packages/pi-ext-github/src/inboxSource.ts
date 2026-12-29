import type { ExtensionConfigAction, ExtensionConfigField } from "@jinn/host-sdk";
import {
  CLIENT_ID_SECRET_NAME,
  CLIENT_SECRET_SECRET_NAME,
  connectGitHubAccount,
  disconnectGitHubAccount,
  EXTENSION_ID,
  getConnectedGitHubAccount,
  hasBuiltinGitHubClient,
  LAST_SYNC_CURSOR_KEY,
  probeGitHubConnection,
  type GitHubHostBridge,
} from "./config";
import { syncGitHubIntoInbox } from "./inboxSync";

const OAUTH_CLIENT_FIELDS: readonly ExtensionConfigField[] = [
  {
    key: "clientId",
    label: "GitHub OAuth Client ID",
    type: "secret",
    secretName: CLIENT_ID_SECRET_NAME,
    required: true,
    placeholder: "Ov23li...",
    description: "在 GitHub OAuth Apps 中创建，回调地址填 http://127.0.0.1/oauth/callback。",
  },
  {
    key: "clientSecret",
    label: "GitHub OAuth Client Secret",
    type: "secret",
    secretName: CLIENT_SECRET_SECRET_NAME,
    required: true,
    placeholder: "OAuth Client Secret",
    description: "加密保存在系统钥匙串。",
  },
];

const CONFIG_ACTIONS: readonly ExtensionConfigAction[] = [
  { id: "connect", label: "连接 GitHub", variant: "default" },
  { id: "test_connection", label: "检测连接", variant: "secondary" },
  { id: "disconnect", label: "断开连接", variant: "destructive" },
];

/**
 * Registers two decoupled surfaces:
 * 1. Settings → 插件 → GitHub: standard GitHub OAuth 2.0 connection ONLY (zero inbox settings).
 *    When a packaged build ships `builtin-client.json`, no fields are shown — connecting is one click.
 * 2. 收件箱 → GitHub 来源卡片: standard `/notifications` sync & schedule managed solely on Inbox.
 */
export function registerGitHubInboxSource(bridge: GitHubHostBridge): void {
  bridge.inbox.registerSource({
    id: "github",
    name: "GitHub",
    description: "同步 GitHub 通知到收件箱",
    extensionId: EXTENSION_ID,
    async getStatus() {
      const [account, lastSync] = await Promise.all([
        getConnectedGitHubAccount(bridge),
        bridge.cursors.get(EXTENSION_ID, LAST_SYNC_CURSOR_KEY),
      ]);
      return {
        connected: account.connected,
        accountSummary: account.connected ? (account.login ? `@${account.login}` : "已连接") : null,
        lastSyncAt: lastSync?.cursorValue?.trim() || null,
        errorMessage: null,
      };
    },
    syncNow: (options) => syncGitHubIntoInbox(bridge, { maxResults: options?.maxResults }),
    disconnect: () => disconnectGitHubAccount(bridge),
  });

  bridge.ui.registerExtensionConfig({
    extensionId: EXTENSION_ID,
    title: "GitHub",
    description: "通过 GitHub OAuth 授权连接账号，授予 repo、notifications 与 read:user 标准权限。",
    fields: hasBuiltinGitHubClient() ? [] : [...OAUTH_CLIENT_FIELDS],
    actions: CONFIG_ACTIONS,
    async getStatus() {
      const [account, savedId, savedSecret] = await Promise.all([
        getConnectedGitHubAccount(bridge),
        bridge.secrets.get(CLIENT_ID_SECRET_NAME),
        bridge.secrets.get(CLIENT_SECRET_SECRET_NAME),
      ]);
      const configuredSecrets: string[] = [];
      if (savedId?.trim()) configuredSecrets.push("clientId");
      if (savedSecret?.trim()) configuredSecrets.push("clientSecret");
      return {
        connected: account.connected,
        summary: account.connected
          ? account.login
            ? `已连接 @${account.login}`
            : "已连接"
          : hasBuiltinGitHubClient()
            ? "未连接 · 点击「连接 GitHub」授权"
            : configuredSecrets.length === 2
              ? "已保存 OAuth 应用 · 点击「连接 GitHub」授权"
              : "未连接",
        values: {},
        configuredSecrets,
      };
    },
    async saveValues(values) {
      const clientId = typeof values.clientId === "string" ? values.clientId.trim() : "";
      const clientSecret = typeof values.clientSecret === "string" ? values.clientSecret.trim() : "";
      if (!clientId && !clientSecret) {
        return { ok: true, message: "未修改配置。" };
      }
      if (clientId) await bridge.secrets.set(CLIENT_ID_SECRET_NAME, clientId);
      if (clientSecret) await bridge.secrets.set(CLIENT_SECRET_SECRET_NAME, clientSecret);
      return { ok: true, message: "OAuth 应用配置已保存至钥匙串，点击「连接 GitHub」完成授权。" };
    },
    async runAction(actionId, values) {
      if (actionId === "connect") {
        try {
          const res = await connectGitHubAccount(bridge, {
            clientId: typeof values?.clientId === "string" ? values.clientId : undefined,
            clientSecret: typeof values?.clientSecret === "string" ? values.clientSecret : undefined,
          });
          return { ok: res.connected, message: res.message };
        } catch (error) {
          return { ok: false, message: error instanceof Error ? error.message : String(error) };
        }
      }
      if (actionId === "disconnect") {
        const res = await disconnectGitHubAccount(bridge);
        return { ok: true, message: res.message };
      }
      if (actionId === "test_connection") {
        const probe = await probeGitHubConnection(bridge);
        return { ok: probe.ok, message: probe.message };
      }
      return { ok: false, message: `未知操作：${actionId}` };
    },
  });
}
