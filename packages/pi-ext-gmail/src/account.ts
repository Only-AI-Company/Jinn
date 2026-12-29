import type { JinnHostBridge } from "../../host-sdk/src/index";
import { getGmailProfile, GmailApiError } from "./gmailApi";

/**
 * This package as the settings page knows it. What the host keeps for it — cursors, inbox items —
 * is named by the host under its own id, whatever is passed here.
 */
export const EXTENSION_ID = "@jinn/pi-ext-gmail";
const GOOGLE_AUTH_ENDPOINT = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
/**
 * Asked for at sign-in, in that order: Google shows them as separate consents and keeps the ones
 * already granted, so an account connected before drafts were added only has the first two until
 * it signs in again — which a missing-grant error says to do.
 */
export const DEFAULT_GMAIL_SCOPES = [
  "https://www.googleapis.com/auth/gmail.readonly",
  "https://www.googleapis.com/auth/gmail.send",
  "https://www.googleapis.com/auth/gmail.compose",
] as const;

/** Written after every token request so the settings page can say why an account is unusable, not only that it is. */
const AUTH_STATUS_CURSOR = "auth_status";
/** Optional human role/alias per slot (e.g. `业务` / `个人`), stored in cursors so multi-account routing stays explicit. */
const ACCOUNT_LABELS_CURSOR = "account_labels";

export async function getAuthStatus(bridge: GmailHostBridge): Promise<Record<string, string>> {
  const raw = (await bridge.cursors.get(EXTENSION_ID, AUTH_STATUS_CURSOR))?.cursorValue ?? "{}";
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, string>) : {};
  } catch {
    return {};
  }
}

async function setAuthStatus(bridge: GmailHostBridge, slotKey: string, status: string | null): Promise<void> {
  const current = { ...(await getAuthStatus(bridge)) };
  if (status) {
    if (current[slotKey] === status) return;
    current[slotKey] = status;
  } else {
    if (current[slotKey] === undefined) return;
    delete current[slotKey];
  }
  await bridge.cursors.set(EXTENSION_ID, AUTH_STATUS_CURSOR, JSON.stringify(current));
}

export async function getAccountLabels(bridge: GmailHostBridge): Promise<Record<string, string>> {
  const raw = (await bridge.cursors.get(EXTENSION_ID, ACCOUNT_LABELS_CURSOR))?.cursorValue ?? "{}";
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, string>) : {};
  } catch {
    return {};
  }
}

export async function setAccountLabel(bridge: GmailHostBridge, slotKey: string, label: string | null): Promise<void> {
  const current = { ...(await getAccountLabels(bridge)) };
  const trimmed = label?.trim() ?? "";
  if (trimmed) current[slotKey] = trimmed;
  else delete current[slotKey];
  await bridge.cursors.set(EXTENSION_ID, ACCOUNT_LABELS_CURSOR, JSON.stringify(current));
}

export function formatSlotWithLabel(slotKey: string, labels: Readonly<Record<string, string>>): string {
  const email = formatSlotEmail(slotKey);
  const label = labels[slotKey]?.trim();
  return label ? `${label} (${email})` : email;
}

/**
 * Moves what is kept per slot to a slot's new name: where the inbox stopped reading. A cursor the new name already has is kept when it is further along, since
 * both belong to the same mailbox. The old cursor key is left without a way to remove it; nothing
 * reads it once the slot of that name is gone.
 */
export async function carryAccountState(bridge: GmailHostBridge, fromSlot: string, toSlot: string): Promise<void> {
  const fromKey = `history:${fromSlot}`;
  const toKey = `history:${toSlot}`;
  const [from, to] = await Promise.all([bridge.cursors.get(EXTENSION_ID, fromKey), bridge.cursors.get(EXTENSION_ID, toKey)]);
  if (from?.cursorValue) {
    const furtherAlong = to?.cursorValue && Number(to.cursorValue) > Number(from.cursorValue) ? to.cursorValue : from.cursorValue;
    await bridge.cursors.set(EXTENSION_ID, toKey, furtherAlong, from.watchedRefs ?? []);
  }
  // The account was just signed in to again: an earlier "needs re-authorisation" no longer holds.
  const status = await getAuthStatus(bridge);
  if (status[fromSlot] !== undefined || status[toSlot] !== undefined) {
    await setAuthStatus(bridge, fromSlot, null);
    await setAuthStatus(bridge, toSlot, null);
  }
  const labels = await getAccountLabels(bridge);
  if (labels[fromSlot] && !labels[toSlot]) {
    await setAccountLabel(bridge, toSlot, labels[fromSlot]!);
    await setAccountLabel(bridge, fromSlot, null);
  }
}

/**
 * The client Google Chrome ships with is Google's own; the one this app ships with is ours, set
 * once when the app is built so the person never meets Google Cloud Console. A desktop app's
 * client secret is not a confidential value (Google says so themselves) — it identifies the
 * application, not the person. Empty until the registration behind it is done.
 */
let builtinGoogleClientId = "";
let builtinGoogleClientSecret = "";
export const GOOGLE_CLIENT_ID_PLACEHOLDER = "请替换为登记后的默认客户端";

/** Tests swap the built-in client in; nothing else should. */
export function setBuiltinGoogleClient(clientId: string, clientSecret: string): void {
  builtinGoogleClientId = clientId;
  builtinGoogleClientSecret = clientSecret;
}

/** Whether the app carries a Google client of its own, so the person is never shown the console. */
export function hasBuiltinGoogleClient(): boolean {
  return builtinGoogleClientId.trim().length > 0;
}

export const CLIENT_ID_SECRET_NAME = "gmail:oauth_client_id";
export const CLIENT_SECRET_SECRET_NAME = "gmail:oauth_client_secret";
const GMAIL_SLOT_PREFIX = "gmail:";
const LEGACY_GMAIL_SLOT = "connector:jinn-gmail:oauth";

export type GmailHostBridge = JinnHostBridge;

export async function listConnectedGmailSlots(bridge: GmailHostBridge): Promise<readonly string[]> {
  const [primary, legacy] = await Promise.all([
    bridge.oauth.listAccounts(GMAIL_SLOT_PREFIX),
    bridge.oauth.listAccounts(LEGACY_GMAIL_SLOT),
  ]);
  const slots = new Set<string>();
  for (const item of primary) slots.add(item.slotKey);
  for (const item of legacy) {
    if (item.slotKey === LEGACY_GMAIL_SLOT) slots.add(item.slotKey);
  }
  return Array.from(slots).sort();
}

export function formatSlotEmail(slotKey: string): string {
  if (slotKey.startsWith(GMAIL_SLOT_PREFIX)) return slotKey.slice(GMAIL_SLOT_PREFIX.length);
  return slotKey;
}

export interface ResolveAccountOptions {
  /**
   * Fail-closed guard for outgoing/write actions (`gmail_send`, drafts): when multiple Gmail
   * accounts are connected, refuse to guess `slots[0]` so personal and business mail never mix.
   */
  readonly requireExplicitWhenMultiple?: boolean;
}

export async function resolveConnectedSlot(
  bridge: GmailHostBridge,
  requestedAccount?: string,
  options?: ResolveAccountOptions,
): Promise<{ readonly slotKey: string; readonly email: string; readonly label: string | null }> {
  const [slots, labels] = await Promise.all([listConnectedGmailSlots(bridge), getAccountLabels(bridge)]);
  if (slots.length === 0) {
    throw new Error("尚未连接 Gmail 账号。请先在「收件箱」或「设置 → 插件」点击连接 Gmail，或调用 gmail_connect。");
  }
  const normalizedReq = requestedAccount?.trim().toLowerCase();
  if (!normalizedReq) {
    if (slots.length > 1 && options?.requireExplicitWhenMultiple) {
      const choices = slots.map((s) => formatSlotWithLabel(s, labels)).join("、");
      throw new Error(
        `当前已连接 ${slots.length} 个 Gmail 账号，发送或修改草稿必须显式指定 account（邮箱或标签），避免误用错误账号。可选账号：${choices}。`,
      );
    }
    const first = slots[0]!;
    return { slotKey: first, email: formatSlotEmail(first), label: labels[first] ?? null };
  }

  const exactEmailMatch = slots.find(
    (slot) =>
      slot.toLowerCase() === normalizedReq ||
      slot.toLowerCase() === `${GMAIL_SLOT_PREFIX}${normalizedReq}`,
  );
  if (exactEmailMatch) {
    return { slotKey: exactEmailMatch, email: formatSlotEmail(exactEmailMatch), label: labels[exactEmailMatch] ?? null };
  }

  const labelMatches = slots.filter((slot) => labels[slot]?.trim().toLowerCase() === normalizedReq);
  if (labelMatches.length === 1) {
    const matched = labelMatches[0]!;
    return { slotKey: matched, email: formatSlotEmail(matched), label: labels[matched] ?? null };
  }
  if (labelMatches.length > 1) {
    throw new Error(
      `标签 '${requestedAccount}' 匹配到多个 Gmail 账号（${labelMatches.map(formatSlotEmail).join("、")}），请改用完整邮箱地址。`,
    );
  }

  const choices = slots.map((s) => formatSlotWithLabel(s, labels)).join("、");
  throw new Error(`未找到已连接的 Gmail 账号 '${requestedAccount}'（当前已连接：${choices}）。`);
}

export async function resolveAccessToken(
  bridge: GmailHostBridge,
  requestedAccount?: string,
  options?: ResolveAccountOptions,
): Promise<{ readonly slotKey: string; readonly email: string; readonly label: string | null; readonly token: string }> {
  const { slotKey: targetSlot, email, label } = await resolveConnectedSlot(bridge, requestedAccount, options);

  try {
    const token = await bridge.oauth.getValidAccessToken(targetSlot, await refreshSpecFor(bridge));
    if (!token) {
      await setAuthStatus(bridge, targetSlot, "令牌不可用，需要重新授权");
      throw new Error(`Gmail 账号 ${email} 的 OAuth 令牌不可用，请重新授权。`);
    }
    await setAuthStatus(bridge, targetSlot, null);
    return { slotKey: targetSlot, email, label, token };
  } catch (error) {
    await setAuthStatus(bridge, targetSlot, error instanceof Error ? error.message : String(error));
    throw error;
  }
}

async function refreshSpecFor(bridge: GmailHostBridge): Promise<
  { tokenEndpoint: string; clientId: string; clientSecret?: string } | undefined
> {
  // The same order as connecting: the build's client, else what was saved. A refresh token is
  // bound to the client that issued it, so a stale saved client must not take over here.
  const builtinClientId = builtinGoogleClientId.trim();
  if (builtinClientId) {
    return {
      tokenEndpoint: GOOGLE_TOKEN_ENDPOINT,
      clientId: builtinClientId,
      clientSecret: builtinGoogleClientSecret.trim() || undefined,
    };
  }
  const clientId = (await bridge.secrets.get(CLIENT_ID_SECRET_NAME))?.trim();
  if (!clientId) return undefined;
  return {
    tokenEndpoint: GOOGLE_TOKEN_ENDPOINT,
    clientId,
    clientSecret: (await bridge.secrets.get(CLIENT_SECRET_SECRET_NAME))?.trim() || undefined,
  };
}

/** Makes a refusal that names the missing grant say what to do about it. */
function describeRejection(error: GmailApiError): Error {
  const text = error.message;
  if (error.status === 403 && /insufficient|scope|permission/iu.test(text)) {
    return new Error(
      `Gmail 拒绝了这次操作：当前授权不包含所需权限（多为草稿读写）。请重新连接该账号并同意新增权限；已有邮件与发送权限不受影响。`,
    );
  }
  if (error.status === 401) {
    return new Error(`Gmail 不再接受该账号的登录凭据，自动刷新后仍然无效。请重新连接该账号。`);
  }
  return error;
}

/**
 * One Gmail call under the account's token. A token the service has just refused is refreshed
 * once and the call made again; a second refusal is reported as it is.
 */
export async function callGmail<T>(
  bridge: GmailHostBridge,
  account: string | undefined,
  signal: AbortSignal | undefined,
  work: (accessToken: string) => Promise<T>,
  options?: ResolveAccountOptions,
): Promise<{ readonly slotKey: string; readonly email: string; readonly label: string | null; readonly result: T }> {
  const { slotKey, email, label, token } = await resolveAccessToken(bridge, account, options);
  const run = async (accessToken: string): Promise<T> => {
    try {
      return await work(accessToken);
    } catch (error) {
      // A 401 is passed through as is: it is the one error that earns a second attempt.
      throw error instanceof GmailApiError && error.status !== 401 ? describeRejection(error) : error;
    }
  };
  try {
    return { slotKey, email, label, result: await run(token) };
  } catch (error) {
    if (!(error instanceof GmailApiError) || error.status !== 401) throw error;
  }
  let second: string | null;
  try {
    second = await bridge.oauth.getValidAccessToken(
      slotKey,
      await refreshSpecFor(bridge),
      { forceRefresh: true },
    );
  } catch (error) {
    await setAuthStatus(bridge, slotKey, error instanceof Error ? error.message : String(error)).catch(() => undefined);
    throw error;
  }
  if (!second) {
    await setAuthStatus(bridge, slotKey, "登录凭据无法刷新，请重新授权").catch(() => undefined);
    throw new Error(`Gmail 账号 ${email} 的登录凭据无法刷新，请重新授权。`);
  }
  try {
    return { slotKey, email, label, result: await work(second) };
  } catch (error) {
    if (error instanceof GmailApiError && error.status === 401) {
      await setAuthStatus(bridge, slotKey, "Gmail 拒绝了刷新后的凭据，需要重新连接").catch(() => undefined);
    }
    throw error instanceof GmailApiError ? describeRejection(error) : error;
  }
}

export async function connectGmailAccount(
  bridge: GmailHostBridge,
  options?: {
    readonly email?: string;
    readonly label?: string;
    readonly clientId?: string;
    readonly clientSecret?: string;
    /** Cancelling it closes the login wait; nothing is stored. */
    readonly signal?: AbortSignal;
  },
): Promise<{ readonly connected: boolean; readonly accountSummary: string | null; readonly label: string | null; readonly message: string }> {
  // The call wins, then the client the build carries, then what was saved. The built-in pair is
  // used as a pair: a secret saved for another client is never sent with the built-in id, so a
  // build that ships a client does not silently keep using an older saved one.
  const explicitClientId = options?.clientId?.trim() ?? "";
  const explicitClientSecret = options?.clientSecret?.trim() ?? "";
  const savedClientId = ((await bridge.secrets.get(CLIENT_ID_SECRET_NAME)) ?? "").trim();
  const savedClientSecret = ((await bridge.secrets.get(CLIENT_SECRET_SECRET_NAME)) ?? "").trim();
  const builtinClientId = builtinGoogleClientId.trim();
  const clientId = explicitClientId || builtinClientId || savedClientId;
  const clientSecret = explicitClientId
    ? explicitClientSecret || savedClientSecret || undefined
    : builtinClientId
      ? builtinGoogleClientSecret.trim() || undefined
      : explicitClientSecret || savedClientSecret || undefined;

  if (!clientId) {
    throw new Error(
      "还没有可用的 Google 客户端。应用应自带默认客户端；如果这一版没有，请在 Google Cloud Console 创建 Desktop App 凭据并填入一次，它会加密保存。",
    );
  }

  await bridge.secrets.set(CLIENT_ID_SECRET_NAME, clientId);
  if (clientSecret) {
    await bridge.secrets.set(CLIENT_SECRET_SECRET_NAME, clientSecret);
  }

  const emailHint = options?.email?.trim().toLowerCase() ?? "";
  const slotKey = emailHint ? `${GMAIL_SLOT_PREFIX}${emailHint}` : `${GMAIL_SLOT_PREFIX}default`;

  await bridge.oauth.startLogin({
    slotKey,
    authorizationEndpoint: GOOGLE_AUTH_ENDPOINT,
    tokenEndpoint: GOOGLE_TOKEN_ENDPOINT,
    clientId,
    clientSecret,
    scopes: [...DEFAULT_GMAIL_SCOPES],
    signal: options?.signal,
    // First-time Google consent includes the account chooser and, for an unverified personal
    // client, an extra warning screen; three minutes is not enough time to read either.
    timeoutMs: 10 * 60 * 1000,
    extraAuthParams: {
      access_type: "offline",
      prompt: "consent",
      ...(emailHint ? { login_hint: emailHint } : {}),
    },
    label: emailHint || "Gmail",
  });

  const token = await bridge.oauth.getValidAccessToken(slotKey, {
    tokenEndpoint: GOOGLE_TOKEN_ENDPOINT,
    clientId,
    clientSecret,
  });
  let resolvedEmail = emailHint || "default";
  let finalSlot = slotKey;
  if (token) {
    try {
      const profile = await getGmailProfile(token);
      if (profile.emailAddress) {
        resolvedEmail = profile.emailAddress;
        const actualSlot = `${GMAIL_SLOT_PREFIX}${profile.emailAddress.toLowerCase()}`;
        if (actualSlot !== slotKey) {
          // The account is stored under its own address, so later requests by address find it.
          // An older grant under that name is replaced by the one just consented to — reconnecting
          // is what people do when the old one stopped working. What was known about the account
          // follows it, so mail already brought in is not brought in a second time.
          const moved = await bridge.oauth.moveAccount(slotKey, actualSlot);
          if (moved) {
            await carryAccountState(bridge, slotKey, actualSlot);
            finalSlot = actualSlot;
          }
        }
      }
    } catch {
      // Token stored cleanly even if profile fetch is momentarily throttled
    }
  }

  const trimmedLabel = options?.label?.trim() || null;
  if (trimmedLabel) {
    await setAccountLabel(bridge, finalSlot, trimmedLabel);
  }
  const display = trimmedLabel ? `${trimmedLabel} · ${resolvedEmail}` : resolvedEmail;

  return {
    connected: true,
    accountSummary: resolvedEmail,
    label: trimmedLabel,
    message: `已成功连接 Gmail（${display}），凭据已加密存入 macOS 钥匙串。`,
  };
}
