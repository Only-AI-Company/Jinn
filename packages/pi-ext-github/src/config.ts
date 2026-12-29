import type { JinnHostBridge } from "@jinn/host-sdk";
import { createGitHubClient, normalizeGitHubError, type FetchLike } from "./octokitClient";

export const EXTENSION_ID = "@jinn/pi-ext-github";
export const OAUTH_SLOT_KEY = "github:default";
export const CLIENT_ID_SECRET_NAME = "github:client_id";
export const CLIENT_SECRET_SECRET_NAME = "github:client_secret";
export const LAST_SYNC_CURSOR_KEY = "last_sync_at";
export const ACCOUNT_LOGIN_CURSOR_KEY = "account_login";

export const GITHUB_AUTH_ENDPOINT = "https://github.com/login/oauth/authorize";
export const GITHUB_TOKEN_ENDPOINT = "https://github.com/login/oauth/access_token";
export const DEFAULT_GITHUB_SCOPES = ["repo", "notifications", "read:user"] as const;

export type GitHubHostBridge = Pick<
  JinnHostBridge,
  "secrets" | "cursors" | "oauth" | "inbox" | "ui" | "safety" | "blobs"
>;

export interface GitHubRepoSlug {
  readonly owner: string;
  readonly repo: string;
  readonly fullName: string;
}

export interface GitHubConnectResult {
  readonly connected: boolean;
  readonly login: string | null;
  readonly scope: string | null;
  readonly message: string;
}

let builtinClient: { readonly clientId: string; readonly clientSecret: string } | null = null;

export function setBuiltinGitHubClient(clientId: string, clientSecret: string): void {
  const id = clientId.trim();
  const secret = clientSecret.trim();
  builtinClient = id && secret ? { clientId: id, clientSecret: secret } : null;
}

export function hasBuiltinGitHubClient(): boolean {
  return builtinClient !== null;
}

const REPO_SEGMENT_RE = /^[A-Za-z0-9_.-]{1,100}$/u;

/** Parses `owner/repo` (or a GitHub HTTPS/SSH repo URL) into a canonical slug. */
export function parseRepoSlug(raw: string): GitHubRepoSlug {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("请提供仓库名（owner/repo 格式）。");
  }
  let candidate = trimmed;
  const httpsMatch = /^https?:\/\/github\.com\/([^/\s]+)\/([^/\s#?]+?)(?:\.git)?\/?$/iu.exec(trimmed);
  if (httpsMatch) {
    candidate = `${httpsMatch[1]}/${httpsMatch[2]}`;
  } else {
    const sshMatch = /^git@github\.com:([^/\s]+)\/([^/\s]+?)(?:\.git)?$/iu.exec(trimmed);
    if (sshMatch) {
      candidate = `${sshMatch[1]}/${sshMatch[2]}`;
    }
  }
  const parts = candidate.split("/");
  if (parts.length !== 2) {
    throw new Error(`无效的仓库格式「${trimmed}」，请使用 owner/repo。`);
  }
  const owner = parts[0]!.trim();
  const repo = parts[1]!.trim().replace(/\.git$/iu, "");
  if (!REPO_SEGMENT_RE.test(owner) || !REPO_SEGMENT_RE.test(repo) || owner === "." || owner === ".." || repo === "." || repo === "..") {
    throw new Error(`无效的仓库格式「${trimmed}」，仅允许字母、数字、点、下划线与连字符。`);
  }
  return { owner, repo, fullName: `${owner}/${repo}` };
}

async function resolveOAuthClient(
  bridge: Pick<JinnHostBridge, "secrets">,
  override?: { readonly clientId?: string; readonly clientSecret?: string },
): Promise<{ readonly clientId: string; readonly clientSecret: string }> {
  const savedId = (await bridge.secrets.get(CLIENT_ID_SECRET_NAME))?.trim() ?? "";
  const savedSecret = (await bridge.secrets.get(CLIENT_SECRET_SECRET_NAME))?.trim() ?? "";
  const clientId = override?.clientId?.trim() || savedId || builtinClient?.clientId || "";
  const clientSecret = override?.clientSecret?.trim() || savedSecret || builtinClient?.clientSecret || "";
  if (!clientId || !clientSecret) {
    throw new Error(
      "尚未配置 GitHub OAuth App 的 Client ID 与 Client Secret。请在 GitHub Settings → Developer settings → OAuth Apps 创建应用（回调地址填 http://127.0.0.1/oauth/callback），并填入插件设置后重试。",
    );
  }
  return { clientId, clientSecret };
}

/** Runs standard GitHub OAuth 2.0 browser authorization (`repo notifications read:user`). */
export async function connectGitHubAccount(
  bridge: Pick<JinnHostBridge, "secrets" | "oauth" | "cursors">,
  options: {
    readonly clientId?: string;
    readonly clientSecret?: string;
    readonly signal?: AbortSignal;
    readonly fetchImpl?: FetchLike;
  } = {},
): Promise<GitHubConnectResult> {
  if (options.clientId?.trim()) {
    await bridge.secrets.set(CLIENT_ID_SECRET_NAME, options.clientId.trim());
  }
  if (options.clientSecret?.trim()) {
    await bridge.secrets.set(CLIENT_SECRET_SECRET_NAME, options.clientSecret.trim());
  }

  const { clientId, clientSecret } = await resolveOAuthClient(bridge, options);
  const res = await bridge.oauth.startLogin({
    slotKey: OAUTH_SLOT_KEY,
    authorizationEndpoint: GITHUB_AUTH_ENDPOINT,
    tokenEndpoint: GITHUB_TOKEN_ENDPOINT,
    clientId,
    clientSecret,
    scopes: [...DEFAULT_GITHUB_SCOPES],
    callbackPath: "/oauth/callback",
    label: "GitHub",
    signal: options.signal,
  });

  const token = await readGitHubToken(bridge);
  let login: string | null = null;
  if (token) {
    try {
      const octokit = await createGitHubClient(token, { fetchImpl: options.fetchImpl, signal: options.signal });
      const me = await octokit.rest.users.getAuthenticated();
      login = me.data.login || null;
      if (login) await bridge.cursors.set(EXTENSION_ID, ACCOUNT_LOGIN_CURSOR_KEY, login);
    } catch {
      // Login succeeded; profile lookup failure does not invalidate the stored OAuth grant.
    }
  }

  return {
    connected: true,
    login,
    scope: res.scope ?? DEFAULT_GITHUB_SCOPES.join(" "),
    message: login ? `已通过 GitHub OAuth 连接 @${login}。` : "已通过 GitHub OAuth 完成连接。",
  };
}

export async function disconnectGitHubAccount(
  bridge: Pick<JinnHostBridge, "oauth" | "cursors">,
): Promise<{ readonly disconnected: boolean; readonly message: string }> {
  const removed = await bridge.oauth.logout(OAUTH_SLOT_KEY);
  await bridge.cursors.set(EXTENSION_ID, ACCOUNT_LOGIN_CURSOR_KEY, "");
  await bridge.cursors.set(EXTENSION_ID, LAST_SYNC_CURSOR_KEY, "");
  return {
    disconnected: removed,
    message: removed ? "已断开 GitHub 账号授权。" : "当前未连接 GitHub 账号。",
  };
}

export async function getConnectedGitHubAccount(
  bridge: Pick<JinnHostBridge, "oauth" | "cursors">,
): Promise<{ readonly connected: boolean; readonly login: string | null; readonly scope: string | null }> {
  const [accounts, loginCursor] = await Promise.all([
    bridge.oauth.listAccounts("github:"),
    bridge.cursors.get(EXTENSION_ID, ACCOUNT_LOGIN_CURSOR_KEY),
  ]);
  const account = accounts.find((item) => item.slotKey === OAUTH_SLOT_KEY);
  if (!account) {
    return { connected: false, login: null, scope: null };
  }
  return {
    connected: true,
    login: loginCursor?.cursorValue?.trim() || null,
    scope: account.scope ?? null,
  };
}

export async function readGitHubToken(
  bridge: Pick<JinnHostBridge, "oauth" | "secrets">,
): Promise<string | null> {
  const [savedId, savedSecret] = await Promise.all([
    bridge.secrets.get(CLIENT_ID_SECRET_NAME),
    bridge.secrets.get(CLIENT_SECRET_SECRET_NAME),
  ]);
  const clientId = savedId?.trim() || builtinClient?.clientId || "";
  const clientSecret = savedSecret?.trim() || builtinClient?.clientSecret || "";
  const refreshSpec = clientId
    ? { tokenEndpoint: GITHUB_TOKEN_ENDPOINT, clientId, ...(clientSecret ? { clientSecret } : {}) }
    : undefined;
  const token = await bridge.oauth.getValidAccessToken(OAUTH_SLOT_KEY, refreshSpec);
  const trimmed = token?.trim() ?? "";
  return trimmed.length > 0 ? trimmed : null;
}

export async function requireGitHubToken(
  bridge: Pick<JinnHostBridge, "oauth" | "secrets">,
): Promise<string> {
  const token = await readGitHubToken(bridge);
  if (!token) {
    throw new Error(
      "尚未连接 GitHub 账号。请前往「设置 → 插件 → GitHub」点击「连接 GitHub」完成 OAuth 授权；未执行任何操作。",
    );
  }
  return token;
}

export async function probeGitHubConnection(
  bridge: Pick<JinnHostBridge, "oauth" | "secrets" | "cursors">,
  options: { readonly fetchImpl?: FetchLike } = {},
): Promise<{ readonly ok: boolean; readonly login: string | null; readonly message: string }> {
  const token = await readGitHubToken(bridge);
  if (!token) {
    return { ok: false, login: null, message: "尚未连接 GitHub 账号，请先点击「连接 GitHub」。" };
  }
  try {
    const octokit = await createGitHubClient(token, { fetchImpl: options.fetchImpl });
    const me = await octokit.rest.users.getAuthenticated();
    const login = me.data.login || null;
    if (login) await bridge.cursors.set(EXTENSION_ID, ACCOUNT_LOGIN_CURSOR_KEY, login);
    return { ok: true, login, message: login ? `GitHub 连接正常（@${login}）。` : "GitHub 连接正常。" };
  } catch (error) {
    return { ok: false, login: null, message: normalizeGitHubError(error, "检测 GitHub 连接").message };
  }
}
