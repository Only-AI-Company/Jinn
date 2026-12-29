import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getJinnHostBridge } from "../../host-sdk/src/index";
import { createT3RuntimeExtension } from "./adapter";

const EXTENSION_ID = "@jinn/pi-ext-t3";
const SERVER_ID = "pi-ext-t3";
const MCP_URL_SECRET = "mcp-url";
const AUTH_BASE_SECRET = "oauth-base";
const CLIENT_ID_SECRET = "t3.client-id";
const OAUTH_SLOT = "t3:default";

function t3McpEndpoint(value: unknown): { mcpUrl: string; oauthBase: string } {
  if (typeof value !== "string" || !value.trim()) throw new Error("请填写 T3 MCP 地址。");
  let parsed: URL;
  try {
    parsed = new URL(value.trim());
  } catch {
    throw new Error("T3 MCP 地址必须是有效的 HTTPS 地址，或本机 localhost 地址。");
  }
  const localHttp = parsed.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname);
  if (parsed.protocol !== "https:" && !localHttp) {
    throw new Error("T3 MCP 地址必须使用 HTTPS；本机连接可以使用 localhost。");
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error("T3 MCP 地址不能包含账号、密码、查询参数或片段。");
  }
  const path = parsed.pathname.endsWith("/") ? parsed.pathname.slice(0, -1) : parsed.pathname;
  if (path !== "/mcp") {
    throw new Error("T3 MCP 地址应以 /mcp 结尾。");
  }
  return {
    mcpUrl: `${parsed.origin}/mcp`,
    oauthBase: `${parsed.origin}/oauth/mcp`,
  };
}
async function registerPublicClient(authBase: string): Promise<string> {
  const response = await fetch(`${authBase}/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "Jinn T3 Partner",
      redirect_uris: ["http://127.0.0.1/oauth/callback"],
      grant_types: ["authorization_code"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
  });
  if (!response.ok) throw new Error(`T3 OAuth 客户端注册失败（HTTP ${response.status}）。`);
  const payload = (await response.json()) as { client_id?: unknown };
  if (typeof payload.client_id !== "string" || payload.client_id.trim().length < 8) {
    throw new Error("T3 OAuth 注册没有返回有效的 Client ID。");
  }
  return payload.client_id.trim();
}
/** T3 is exposed to Jinn through the Partner runtime contract, not vendor-specific Agent tools. */
export default function jinnT3Extension(_pi: ExtensionAPI): void {
  const bridge = getJinnHostBridge();
  if (!bridge) return;

  bridge.ui.registerExtensionConfig({
    extensionId: EXTENSION_ID,
    title: "T3 Code 连接",
    description: "填写 T3 提供的 MCP 地址。连接时 Jinn 会打开 T3 授权页面，由你确认允许的操作。",
    fields: [
      { key: "mcpUrl", label: "T3 MCP 地址", type: "text", required: true, placeholder: "https://…/mcp" },
    ],
    actions: [
      {
        id: "connect",
        label: "连接 T3 Code",
        description: "打开 T3 授权页面，确认权限后连接并检测 MCP 能力。",
      },
      {
        id: "disconnect",
        label: "断开 T3 Code",
        description: "移除 Jinn 保存的 T3 OAuth 授权。",
        variant: "destructive",
      },
    ],
    async getStatus() {
      const mcpUrl = (await bridge.secrets.get(MCP_URL_SECRET)) ?? "";
      const clientId = await bridge.secrets.get(CLIENT_ID_SECRET);
      const values = { mcpUrl };
      if (!mcpUrl) {
        return { summary: "请先填写 T3 MCP 地址，再执行连接。", connected: false, values, configuredSecrets: clientId ? ["clientId"] : [] };
      }
      const account = (await bridge.oauth.listAccounts(OAUTH_SLOT)).find((item) => item.slotKey === OAUTH_SLOT);
      if (!account) {
        return { summary: "尚未连接", connected: false, values, configuredSecrets: clientId ? ["clientId"] : [] };
      }
      const runtime = (await bridge.partners.listRuntimes()).find((item) => item.id === "t3");
      const runtimeStatus = runtime?.connectionStatus;
      const connected = runtimeStatus?.state === "connected" && runtime?.available === true;
      const scope = account.scope ? `；授权范围：${account.scope}` : "";
      return {
        summary: connected
          ? `T3 MCP 已连接并通过能力检测${scope}`
          : (runtimeStatus?.detail ?? "OAuth 已授权，但 MCP 连接尚未通过检测。"),
        connected,
        values,
        configuredSecrets: clientId ? ["clientId"] : [],
      };
    },
    async saveValues(values) {
      try {
        const { mcpUrl, oauthBase } = t3McpEndpoint(values.mcpUrl);
        const previousAuthBase = (await bridge.secrets.get(AUTH_BASE_SECRET)) ?? "";
        await bridge.secrets.set(MCP_URL_SECRET, mcpUrl);
        await bridge.secrets.set(AUTH_BASE_SECRET, oauthBase);
        if (previousAuthBase !== oauthBase) await bridge.secrets.delete(CLIENT_ID_SECRET);
        return { ok: true, message: "T3 MCP 地址已安全保存；点击连接即可打开 T3 授权页面。" };
      } catch (error) {
        return { ok: false, message: error instanceof Error ? error.message : String(error) };
      }
    },
    async runAction(actionId, values) {
      if (actionId === "disconnect") {
        await bridge.oauth.logout(OAUTH_SLOT);
        return { ok: true, message: "已断开 T3 OAuth 授权；再次使用前需要重新连接。" };
      }
      if (actionId !== "connect") return { ok: false, message: "未知的 T3 连接操作。" };

      let mcpUrl: string;
      let authBase: string;
      try {
        ({ mcpUrl, oauthBase: authBase } = t3McpEndpoint(values?.mcpUrl || await bridge.secrets.get(MCP_URL_SECRET)));
      } catch (error) {
        return { ok: false, message: error instanceof Error ? error.message : String(error) };
      }
      const previousAuthBase = (await bridge.secrets.get(AUTH_BASE_SECRET)) ?? "";
      await bridge.secrets.set(MCP_URL_SECRET, mcpUrl);
      await bridge.secrets.set(AUTH_BASE_SECRET, authBase);
      if (previousAuthBase !== authBase) await bridge.secrets.delete(CLIENT_ID_SECRET);
      let clientId = (await bridge.secrets.get(CLIENT_ID_SECRET))?.trim() ?? "";
      if (!clientId) {
        clientId = await registerPublicClient(authBase);
        await bridge.secrets.set(CLIENT_ID_SECRET, clientId);
      }
      const result = await bridge.oauth.startLogin({
        slotKey: OAUTH_SLOT,
        authorizationEndpoint: `${authBase}/authorize`,
        tokenEndpoint: `${authBase}/token`,
        clientId,
        scopes: ["orchestration:read", "orchestration:operate"],
        extraAuthParams: { resource: mcpUrl },
        callbackPath: "/oauth/callback",
        label: "T3 Code",
      });
      if (!bridge.mcp.configureServer) throw new Error("当前 Host 未提供受限的 MCP Server 配置接口。");
      await bridge.mcp.configureServer(SERVER_ID, {
        url: mcpUrl,
        headers: { Authorization: `Bearer oauth:${OAUTH_SLOT}` },
        enabled: true,
        exposure: "hidden",
      });
      const granted = result.scope ? ` 实际授权范围：${result.scope}。` : "";
      return {
        ok: true,
        configurationSaved: true,
        message: `T3 OAuth 已完成，MCP Server 已配置并执行连接检测。${granted}`,
      };
    },
  });
}

export { createT3RuntimeExtension };