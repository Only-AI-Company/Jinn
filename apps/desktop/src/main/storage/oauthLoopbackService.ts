import { createHash, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { OAuthCredential } from "@earendil-works/pi-ai";
import type { OAuthAccountSummary, OAuthProviderSpec, OAuthRefreshSpec } from "@shared/hostBridge";
import type { VaultCredentialStore } from "./vaultCredentialStore";

const REFRESH_SKEW_MS = 30_000;
const DEFAULT_LOGIN_TIMEOUT_MS = 3 * 60 * 1000;
const TOKEN_REQUEST_TIMEOUT_MS = 15_000;

/**
 * The token endpoint receives the client secret, the PKCE verifier and the refresh token. Only
 * TLS, or a server on this machine a local provider runs for its tests, may see them.
 */
function assertSafeTokenEndpoint(tokenEndpoint: string): void {
  let url: URL;
  try {
    url = new URL(tokenEndpoint);
  } catch {
    throw new Error("OAuth 令牌地址无效。");
  }
  const loopback = url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]";
  if (url.protocol === "https:" || (url.protocol === "http:" && loopback)) return;
  throw new Error(`OAuth 令牌地址协议不安全：${url.protocol}，仅允许 https。`);
}

interface StoredOAuthCredential extends OAuthCredential {
  readonly tokenEndpoint?: string;
  readonly clientId?: string;
  readonly clientSecret?: string;
  readonly scope?: string;
  readonly label?: string;
}

interface TokenResponseBody {
  readonly access_token?: string;
  readonly refresh_token?: string;
  readonly expires_in?: number;
  readonly scope?: string;
  readonly error?: string;
  readonly error_description?: string;
}

function toBase64Url(buf: Buffer): string {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function createPkcePair(): { readonly verifier: string; readonly challenge: string } {
  const verifier = toBase64Url(randomBytes(32));
  const challenge = toBase64Url(createHash("sha256").update(verifier).digest());
  return { verifier, challenge };
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function renderCallbackHtml(title: string, detail: string, ok: boolean): string {
  const accent = ok ? "#16a34a" : "#dc2626";
  const safeTitle = escapeHtml(title);
  const safeDetail = escapeHtml(detail);
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>${safeTitle}</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, sans-serif; background: #111114; color: #f4f4f5; display: grid; place-items: center; min-height: 100vh; margin: 0; }
    .card { max-width: 440px; padding: 28px 32px; border-radius: 16px; background: #18181c; border: 1px solid #2c2c34; text-align: center; }
    .badge { display: inline-block; width: 12px; height: 12px; border-radius: 999px; background: ${accent}; margin-bottom: 12px; }
    h1 { font-size: 18px; margin: 0 0 8px; }
    p { font-size: 13px; color: #a1a1aa; margin: 0; line-height: 1.6; }
  </style>
</head>
<body>
  <div class="card">
    <div class="badge"></div>
    <h1>${safeTitle}</h1>
    <p>${safeDetail}</p>
  </div>
</body>
</html>`;
}

export interface OAuthLoopbackOptions {
  readonly openExternalUrl: (url: string) => Promise<void>;
  readonly fetchImpl?: typeof fetch;
  /** How long a token request may take; tests shorten it. */
  readonly tokenRequestTimeoutMs?: number;
}

/**
 * Thrown when a stored OAuth credential has expired and cannot be refreshed — the only honest
 * answer is to ask the person to sign in again; an expired access token is never handed out.
 */
export class OAuthReAuthRequiredError extends Error {
  readonly slotKey: string;

  constructor(slotKey: string, reason: string) {
    super(
      `「${slotKey}」的登录凭据已过期且无法自动刷新（${reason}）。请在设置中重新登录该账号后重试；本次调用未返回任何过期令牌，也没有改动其它凭据。`,
    );
    this.name = "OAuthReAuthRequiredError";
    this.slotKey = slotKey;
  }
}

/**
 * Generic, vendor-agnostic OAuth 2.0 Authorization Code + PKCE (S256) loopback service
 * backed by Jinn's canonical Keychain `VaultCredentialStore`.
 *
 * Host Core exposes this primitive so any independent Pi Package can authenticate users
 * safely without storing plaintext tokens on disk or adding vendor logic into Host Core.
 */
export class OAuthLoopbackService {
  private readonly fetchFn: typeof fetch;

  constructor(
    private readonly credentialStore: VaultCredentialStore,
    private readonly options: OAuthLoopbackOptions,
  ) {
    this.fetchFn = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  }

  async startLogin(spec: OAuthProviderSpec): Promise<{
    readonly slotKey: string;
    readonly expires: number;
    readonly scope?: string;
  }> {
    const slotKey = spec.slotKey.trim();
    if (!slotKey) throw new Error("OAuth slotKey 不能为空。");
    if (!spec.clientId.trim()) throw new Error("缺少 OAuth Client ID。");
    assertSafeTokenEndpoint(spec.tokenEndpoint);
    spec.signal?.throwIfAborted();

    const { verifier, challenge } = createPkcePair();
    const state = toBase64Url(randomBytes(24));
    const callbackPath = spec.callbackPath?.startsWith("/") ? spec.callbackPath : "/oauth/callback";
    const timeoutMs = spec.timeoutMs ?? DEFAULT_LOGIN_TIMEOUT_MS;

    const { code, redirectUri } = await this.runLoopbackFlow(
      spec,
      callbackPath,
      state,
      challenge,
      timeoutMs,
    );

    const tokenBody = new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri,
      client_id: spec.clientId.trim(),
      code_verifier: verifier,
    });
    if (spec.clientSecret?.trim()) {
      tokenBody.set("client_secret", spec.clientSecret.trim());
    }

    let parsed: TokenResponseBody;
    try {
      parsed = await this.postTokenRequest(spec.tokenEndpoint, tokenBody.toString());
    } catch (error) {
      // A failure here leaves the browser's consent unused and nothing stored: signing in again is the whole fix.
      throw new Error(
        `OAuth 令牌换取失败：${error instanceof Error ? error.message : String(error)}。授权窗口已关闭，请重新登录。`,
        { cause: error },
      );
    }

    const hasExpiresIn = typeof parsed.expires_in === "number" && Number.isFinite(parsed.expires_in) && parsed.expires_in > 0;
    // RFC 6749 §5.1: providers that issue non-expiring OAuth tokens (e.g. GitHub OAuth Apps)
    // omit both `expires_in` and `refresh_token`. Never synthesize a 1-hour expiry for those.
    const expires = hasExpiresIn
      ? Date.now() + Math.max(60, parsed.expires_in!) * 1000
      : parsed.refresh_token
        ? Date.now() + 3600 * 1000
        : Number.MAX_SAFE_INTEGER;
    const scope = parsed.scope ?? spec.scopes.join(" ");

    await this.credentialStore.modify(slotKey, async (current) => {
      const prevRefresh = current?.type === "oauth" ? current.refresh : "";
      const next: StoredOAuthCredential = {
        type: "oauth",
        access: parsed.access_token!,
        refresh: parsed.refresh_token ?? prevRefresh,
        expires,
        tokenEndpoint: spec.tokenEndpoint,
        clientId: spec.clientId.trim(),
        ...(spec.clientSecret?.trim() ? { clientSecret: spec.clientSecret.trim() } : {}),
        scope,
        ...(spec.label ? { label: spec.label } : {}),
      };
      return next;
    });

    return { slotKey, expires, scope };
  }

  /** One token request, bounded: a token server that says nothing is a failure, not a wait without end. */
  private async postTokenRequest(tokenEndpoint: string, body: string): Promise<TokenResponseBody> {
    const resp = await this.fetchFn(tokenEndpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body,
      signal: AbortSignal.timeout(this.options.tokenRequestTimeoutMs ?? TOKEN_REQUEST_TIMEOUT_MS),
    });
    const parsed = (await resp.json().catch(() => ({}))) as TokenResponseBody;
    if (!resp.ok || !parsed.access_token) {
      throw new Error(parsed.error_description || parsed.error || `HTTP ${resp.status}`);
    }
    return parsed;
  }

  private runLoopbackFlow(
    spec: OAuthProviderSpec,
    callbackPath: string,
    expectedState: string,
    codeChallenge: string,
    timeoutMs: number,
  ): Promise<{ readonly code: string; readonly redirectUri: string }> {
    return new Promise((resolvePromise, rejectPromise) => {
      let settled = false;
      let timer: NodeJS.Timeout | null = null;
      const signal = spec.signal;

      const finish = (fn: () => void): void => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        server.close();
        fn();
      };

      const onAbort = (): void =>
        finish(() => {
          const reason = signal?.reason;
          rejectPromise(reason instanceof Error ? reason : new Error("OAuth 登录已取消，未保存任何凭据。"));
        });

      // Callbacks with a bad/missing `state` (browser prefetch, scanner bots, a denied consent)
      // only get an HTTP 400 — the server keeps listening so the genuine callback can still land.
      let lastCallbackFailure: string | null = null;

      const server = createServer((req: IncomingMessage, res: ServerResponse) => {
        const host = req.headers.host ?? "127.0.0.1";
        let url: URL;
        try {
          url = new URL(req.url ?? "/", `http://${host}`);
        } catch {
          res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("Bad Request");
          return;
        }
        if (url.pathname !== callbackPath) {
          res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("Not Found");
          return;
        }

        const error = url.searchParams.get("error");
        const errorDesc = url.searchParams.get("error_description");
        const returnedState = url.searchParams.get("state");
        const code = url.searchParams.get("code");

        if (error && returnedState === expectedState) {
          const reason = `OAuth 授权被拒绝或失败：${errorDesc || error}`;
          res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
          res.end(renderCallbackHtml("授权已取消", `${errorDesc || error}。你可以关闭此页面返回 Jinn。`, false));
          finish(() => rejectPromise(new Error(reason)));
          return;
        }

        if (error || !code || returnedState !== expectedState) {
          lastCallbackFailure = error
            ? `OAuth 授权被拒绝或失败：${errorDesc || error}`
            : "OAuth 回调 state 校验失败或缺少授权码";
          res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
          res.end(
            renderCallbackHtml(
              "授权未完成",
              `${errorDesc || error || "状态参数不匹配或缺少授权码"}。请回到 Jinn 重试登录；此页面已保留监听。`,
              false,
            ),
          );
          return;
        }

        const addr = server.address() as AddressInfo;
        const redirectUri = `http://127.0.0.1:${addr.port}${callbackPath}`;
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        // The exchange happens in Jinn after this: the page says what is true of it so far.
        res.end(renderCallbackHtml("已收到授权", "正在完成登录，结果在 Jinn 里查看；这个标签页可以关了。", true));
        finish(() => resolvePromise({ code, redirectUri }));
      });

      server.on("error", (err) => {
        finish(() => rejectPromise(err));
      });
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) onAbort();

      server.listen(0, "127.0.0.1", () => {
        const addr = server.address() as AddressInfo;
        const redirectUri = `http://127.0.0.1:${addr.port}${callbackPath}`;
        const authUrl = new URL(spec.authorizationEndpoint);
        const isSafeAuthUrl =
          authUrl.protocol === "https:" ||
          (authUrl.protocol === "http:" && (authUrl.hostname === "127.0.0.1" || authUrl.hostname === "localhost"));
        if (!isSafeAuthUrl) {
          finish(() => rejectPromise(new Error(`OAuth 授权地址协议不安全：${authUrl.protocol}，仅允许 https。`)));
          return;
        }
        authUrl.searchParams.set("response_type", "code");
        authUrl.searchParams.set("client_id", spec.clientId.trim());
        authUrl.searchParams.set("redirect_uri", redirectUri);
        authUrl.searchParams.set("scope", spec.scopes.join(" "));
        authUrl.searchParams.set("state", expectedState);
        authUrl.searchParams.set("code_challenge", codeChallenge);
        authUrl.searchParams.set("code_challenge_method", "S256");
        if (spec.extraAuthParams) {
          for (const [k, v] of Object.entries(spec.extraAuthParams)) {
            authUrl.searchParams.set(k, v);
          }
        }

        timer = setTimeout(() => {
          finish(() =>
            rejectPromise(
              new Error(lastCallbackFailure ?? "OAuth 登录等待超时，请重试。"),
            ),
          );
        }, timeoutMs);

        void this.options.openExternalUrl(authUrl.toString()).catch((err: unknown) => {
          finish(() => rejectPromise(err instanceof Error ? err : new Error(String(err))));
        });
      });
    });
  }

  async getValidAccessToken(
    slotKey: string,
    refreshSpec?: OAuthRefreshSpec,
    options?: { readonly forceRefresh?: boolean },
  ): Promise<string | null> {
    const forceRefresh = options?.forceRefresh === true;
    // The whole check → refresh → write-back cycle runs inside the credential store's modify lock,
    // so two concurrent callers can never fire two refresh requests against the same refresh token
    // (refresh-token rotation would invalidate the loser's token).
    let resolvedToken: string | null | undefined;

    await this.credentialStore.modify(slotKey, async (raw) => {
      if (!raw || raw.type !== "oauth") {
        resolvedToken = null;
        return undefined;
      }
      const cred = raw as StoredOAuthCredential;

      if (!forceRefresh && cred.access && cred.expires - Date.now() > REFRESH_SKEW_MS) {
        resolvedToken = cred.access;
        return undefined;
      }

      const tokenEndpoint = cred.tokenEndpoint ?? refreshSpec?.tokenEndpoint;
      const clientId = cred.clientId ?? refreshSpec?.clientId;
      const clientSecret = cred.clientId ? (cred.clientSecret ?? refreshSpec?.clientSecret) : (refreshSpec?.clientSecret ?? cred.clientSecret);

      if (!cred.refresh || !tokenEndpoint || !clientId) {
        // Asked to refresh because the service refused this very token: handing it back again would only be refused again.
        if (forceRefresh) throw new OAuthReAuthRequiredError(slotKey, "缺少刷新令牌或刷新端点");
        // Within the refresh skew the token is still usable; anything past it must never be returned.
        if (cred.access && cred.expires - Date.now() > 0) {
          resolvedToken = cred.access;
          return undefined;
        }
        throw new OAuthReAuthRequiredError(slotKey, "缺少刷新令牌或刷新端点");
      }

      assertSafeTokenEndpoint(tokenEndpoint);
      const body = new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: cred.refresh,
        client_id: clientId,
      });
      if (clientSecret) {
        body.set("client_secret", clientSecret);
      }

      let resp: Response;
      try {
        resp = await this.fetchFn(tokenEndpoint, {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            Accept: "application/json",
          },
          body: body.toString(),
          signal: AbortSignal.timeout(15_000),
        });
      } catch (cause) {
        throw new Error(
          `OAuth 令牌刷新请求失败 (${slotKey})：${cause instanceof Error ? cause.message : String(cause)}。请检查网络后重试；若持续失败请重新登录该账号。`,
          { cause },
        );
      }
      const parsed = (await resp.json().catch(() => ({}))) as TokenResponseBody;
      if (!resp.ok || !parsed.access_token) {
        const reason = parsed.error_description || parsed.error || `HTTP ${resp.status}`;
        if (resp.status >= 500) {
          // Server-side hiccup: retrying may succeed, so this is not a re-login situation.
          throw new Error(
            `OAuth 令牌刷新失败 (${slotKey})：${reason}。可稍后重试；若持续失败请重新登录该账号。`,
          );
        }
        throw new OAuthReAuthRequiredError(slotKey, reason);
      }

      const expiresInSec = typeof parsed.expires_in === "number" && Number.isFinite(parsed.expires_in) ? parsed.expires_in : 3600;
      const nextExpires = Date.now() + Math.max(60, expiresInSec) * 1000;
      resolvedToken = parsed.access_token!;

      return {
        ...cred,
        type: "oauth",
        access: parsed.access_token!,
        refresh: parsed.refresh_token ?? cred.refresh,
        expires: nextExpires,
        tokenEndpoint,
        clientId,
        ...(clientSecret ? { clientSecret } : {}),
        scope: parsed.scope ?? cred.scope,
      };
    });

    return resolvedToken ?? null;
  }

  /**
   * Stores the account under a new slot and forgets the old one. The new slot already holding this
   * account means it was connected before: that grant is replaced, because the one moved there was
   * consented to just now and is the fresher one. `false` only when there is nothing to move — no
   * sign-in was stored under the old name.
   *
   * Written before the old name is removed, so a crash in between leaves two copies of the new
   * grant, never none.
   */
  async moveAccount(fromSlotKey: string, toSlotKey: string): Promise<boolean> {
    if (fromSlotKey === toSlotKey) return true;
    const current = await this.credentialStore.read(fromSlotKey);
    if (!current) return false;
    await this.credentialStore.modify(toSlotKey, async () => current);
    await this.credentialStore.delete(fromSlotKey);
    return true;
  }

  async listAccounts(prefix?: string): Promise<readonly OAuthAccountSummary[]> {
    const entries = await this.credentialStore.list();
    const results: OAuthAccountSummary[] = [];
    for (const item of entries) {
      if (item.type !== "oauth") continue;
      if (prefix && !item.providerId.startsWith(prefix)) continue;
      const raw = await this.credentialStore.read(item.providerId);
      if (!raw || raw.type !== "oauth") continue;
      const cred = raw as StoredOAuthCredential;
      results.push({
        slotKey: item.providerId,
        expires: cred.expires,
        scope: cred.scope,
        label: cred.label,
      });
    }
    return results.sort((a, b) => a.slotKey.localeCompare(b.slotKey));
  }

  async logout(slotKey: string): Promise<boolean> {
    const existing = await this.credentialStore.read(slotKey);
    if (!existing) return false;
    await this.credentialStore.delete(slotKey);
    return true;
  }
}
