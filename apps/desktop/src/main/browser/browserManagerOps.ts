import type { BrowserProfileView, ChromeSyncOptions, ChromeSyncResult } from "@shared/browser";
import { isLightAppTabId } from "@shared/browser";
import type { BrowserActivePageSummary, BrowserSiteBindResult } from "@shared/hostBridge";
import type { BrowserControlGate } from "./browserControlGate";
import type { BrowserHandoffs } from "./browserHandoff";
import { normalizeSiteUrlAndDomain, type AutoBoundSiteReceipt, type BrowserIdentityStore } from "./browserIdentityStore";
import * as tabSync from "./browserTabSync";
import { syncFromSystemChrome } from "./chromeSyncService";
import type { BrowserTabLike } from "./browserTabTypes";
import type { JsonRpcMessage, ProfileCdpRouteTarget } from "./playwrightMcpServer";

export interface PendingToolIntent {
  readonly token: number;
  readonly mcpToolName: string;
  readonly actionLabel: string;
  readonly navigateUrl?: string;
  readonly threadId?: string;
  readonly sessionId?: string;
  readonly toolCallId?: string;
  readonly profileId: string;
}

export function clearThreadIntentsAndHandoff(
  pendingIntents: PendingToolIntent[],
  controlGate: BrowserControlGate,
  handoffs: BrowserHandoffs,
  threadId: string,
  options?: { readonly deferControlRelease?: boolean },
): boolean {
  for (let i = pendingIntents.length - 1; i >= 0; i -= 1) {
    if (pendingIntents[i]?.threadId === threadId) {
      controlGate.endAction(pendingIntents[i]!.token);
      pendingIntents.splice(i, 1);
    }
  }
  if (handoffs.releaseForThread(threadId)) {
    // Real-Chrome handoffs keep the gate closed until the login window is actually gone, so a
    // queued call cannot race the cleanup and hit a still-locked profile.
    if (!options?.deferControlRelease) controlGate.handBack();
    return true;
  }
  return false;
}

export function settleHandBackHandoff(opts: {
  readonly identityStore: BrowserIdentityStore;
  readonly handoffs: BrowserHandoffs;
  readonly controlGate: BrowserControlGate;
  readonly profileId: string;
  readonly currentUrl: string;
  /** Real Chrome releases the gate only after its login window is closed and headless is back. */
  readonly releaseControlGate?: boolean;
}): { readonly resumed: boolean; readonly autoBound: AutoBoundSiteReceipt | null } {
  const releaseGate = opts.releaseControlGate !== false;
  // Strict identity match only (05): never fall back to `completeAny`, so handing back on profile B
  // cannot prematurely resume profile A's pending login or pollute profile A's signed-in domains.
  const handoffOutcome = opts.handoffs.complete(opts.profileId, opts.currentUrl);
  if (handoffOutcome === null) {
    // Only release the manual control gate when no other profile is waiting for a login handoff.
    const gateResumed = releaseGate && !opts.handoffs.hasPending() ? opts.controlGate.handBack() : false;
    return { resumed: gateResumed, autoBound: null };
  }
  const gateResumed = releaseGate ? opts.controlGate.handBack() : false;
  // Record the factual site(s) where the user completed a login handoff in Jinn.
  if (opts.currentUrl) opts.identityStore.recordSignedInDomain(opts.profileId, opts.currentUrl);
  if (handoffOutcome.requestedUrl) opts.identityStore.recordSignedInDomain(opts.profileId, handoffOutcome.requestedUrl);
  const autoBound = tabSync.tryRememberHandoffSiteBinding(
    opts.identityStore,
    handoffOutcome.requestedUrl ?? "",
    opts.currentUrl,
    opts.profileId,
  );
  return { resumed: true, autoBound };
}

export function pickActivePageForProfile(
  tabs: readonly BrowserTabLike[],
  activeTabId: string | null,
  profileId: string,
): BrowserActivePageSummary {
  const browserTabs = tabs.filter((tab) => !isLightAppTabId(tab.tabId));
  const activeId = activeTabId && !isLightAppTabId(activeTabId) ? activeTabId : null;
  const active = activeId ? browserTabs.find((t) => t.tabId === activeId) : undefined;
  const tab =
    active && active.profileId === profileId
      ? active
      : browserTabs.find((t) => t.profileId === profileId && Boolean(t.url && t.url !== "about:blank")) ??
        browserTabs.find((t) => t.profileId === profileId);
  return { profileId, url: tab?.url ?? "", title: tab?.title ?? "" };
}

export function resolveTargetTabAndProfile(
  identityStore: BrowserIdentityStore,
  tabs: readonly BrowserTabLike[],
  activeTabId: string | null,
  activeProfileId: string,
  tabIdOrProfileId?: string,
): { readonly tab: BrowserTabLike | undefined; readonly profile: BrowserProfileView; readonly explicitProfile: boolean } {
  const key = tabIdOrProfileId?.trim();
  const browserTabs = tabs.filter((tab) => !isLightAppTabId(tab.tabId));
  const activeId = activeTabId && !isLightAppTabId(activeTabId) ? activeTabId : null;
  if (key) {
    const exactTab = browserTabs.find((t) => t.tabId === key);
    if (exactTab) {
      return { tab: exactTab, profile: tabSync.resolveProfileOrDefault(identityStore, exactTab.profileId), explicitProfile: false };
    }
    const matchedProfile = identityStore.findProfile(key);
    if (matchedProfile) {
      const profileTab =
        browserTabs.find((t) => t.profileId === matchedProfile.id && Boolean(t.url && t.url !== "about:blank")) ??
        browserTabs.find((t) => t.profileId === matchedProfile.id);
      return { tab: profileTab, profile: matchedProfile, explicitProfile: true };
    }
    // An explicit key that names neither a live tab nor an identity must not silently resolve to
    // whichever other tab happens to be active.
    return {
      tab: undefined,
      profile: tabSync.resolveProfileOrDefault(identityStore, activeProfileId),
      explicitProfile: false,
    };
  }
  const tab = tabSync.resolveNativeTab(browserTabs, activeId, activeId ?? "");
  const profileId = tab?.profileId ?? activeProfileId;
  return { tab, profile: tabSync.resolveProfileOrDefault(identityStore, profileId), explicitProfile: false };
}

/**
 * The calls that may be made a second time when the connection turned out to be gone: ones that
 * only read. Anything that changes the page or the account behind it is not repeated — the first
 * attempt may have landed after the reply was lost — and its failure is the model's to see.
 */
const SAFE_DISCONNECT_RETRY_TOOLS = new Set([
  "browser_navigate",
  "browser_snapshot",
  "browser_take_screenshot",
  "browser_console_messages",
  "browser_network_requests",
  "browser_wait_for",
]);

function safeToRetryAfterDisconnect(toolName: string, args: Readonly<Record<string, unknown>>): boolean {
  // Navigation may itself confirm a tokenized action. Honor the declared consequence.
  if (toolName === "browser_navigate" && args.intent !== undefined && args.intent !== "read") return false;
  if (SAFE_DISCONNECT_RETRY_TOOLS.has(toolName)) return true;
  // Listing tabs reads; creating or closing them does not.
  return toolName === "browser_tabs" && (args.action ?? "list") === "list";
}
const DISCONNECTED_CDP_RE =
  /Target page, context or browser has been closed|Browser has been closed|Session closed|Connection closed|Page crashed|Target crashed|ECONNREFUSED|WebSocket.*closed|connectOverCDP|Protocol error.*Target closed/iu;

export function isDisconnectedCdpMcpReply(reply: JsonRpcMessage): boolean {
  const result = reply.result as
    | { readonly isError?: boolean; readonly content?: ReadonlyArray<{ readonly text?: string }> }
    | undefined;
  if (!result?.isError || !Array.isArray(result.content)) return false;
  return result.content.some((part) => typeof part?.text === "string" && DISCONNECTED_CDP_RE.test(part.text));
}

export async function executeMcpWithReconnect(opts: {
  readonly profile: BrowserProfileView;
  readonly cdpEndpoint: string;
  readonly mcpToolName: string;
  /** The call's arguments, to tell a listing from a change for tools that do both. */
  readonly args?: Readonly<Record<string, unknown>>;
  readonly signal: AbortSignal;
  readonly evictBackend: (profileId: string) => Promise<void>;
  readonly execute: (target: ProfileCdpRouteTarget) => Promise<JsonRpcMessage>;
  /** For engines whose process can be relaunched, gets a fresh endpoint after a dropped connection. */
  readonly redialEndpoint?: () => Promise<string>;
  /** Told when a reconnect changed the endpoint, so later repair calls use the live backend. */
  readonly onEndpointChanged?: (cdpEndpoint: string) => void;
  /** Told when the reply said the connection was gone and the call was made a second time. */
  readonly onReconnect?: () => void;
}): Promise<JsonRpcMessage> {
  let cdpEndpoint = opts.cdpEndpoint;
  const first = await opts.execute({ profileId: opts.profile.id, cdpEndpoint });
  if (!isDisconnectedCdpMcpReply(first) || opts.signal.aborted) return first;
  if (!safeToRetryAfterDisconnect(opts.mcpToolName, opts.args ?? {})) return first;
  if (opts.redialEndpoint && opts.mcpToolName !== "browser_navigate" && opts.mcpToolName !== "browser_tabs") {
    // Real Chrome restarts as a brand-new browser; a read retried on it would silently answer about
    // about:blank after the page the person was working on is gone.
    return {
      jsonrpc: "2.0",
      id: first.id ?? null,
      result: {
        isError: true,
        content: [
          {
            type: "text",
            text: "### Error\n独立 Chrome 的页面连接已断开（可能进程崩溃或被关闭）。这一步没有执行，原来的页面内容已不可用；请用 browser_navigate 重新打开目标网址后再继续。",
          },
        ],
      },
    };
  }
  opts.onReconnect?.();
  await opts.evictBackend(opts.profile.id);
  if (opts.redialEndpoint) {
    cdpEndpoint = await opts.redialEndpoint();
    opts.onEndpointChanged?.(cdpEndpoint);
  }
  return opts.execute({ profileId: opts.profile.id, cdpEndpoint });
}

export function bindBrowserSiteRule(
  identityStore: BrowserIdentityStore,
  input: { readonly profileId: string; readonly url: string; readonly name?: string; readonly purpose?: string },
): BrowserSiteBindResult {
  const profile = identityStore.findProfile(input.profileId);
  if (!profile) {
    const names = identityStore.snapshot().profiles.map((p) => `${p.name}(${p.id})`).join("、");
    throw new Error(`未找到浏览器身份「${input.profileId}」。当前可用身份：${names}。`);
  }
  const { url, domain } = normalizeSiteUrlAndDomain(input.url);
  const existing = identityStore
    .snapshot()
    .sites.find((s) => !s.bookmarkOnly && s.domain === domain && s.profileId === profile.id);
  const updated = identityStore.upsertSite({
    id: existing?.id,
    name: input.name?.trim() || existing?.name || domain,
    url: `https://${domain}/`,
    profileId: profile.id,
    purpose: input.purpose?.trim() || existing?.purpose || `在 ${domain} 上使用「${profile.name}」身份保持登录态`,
    isDefaultForDomain: true,
  });
  const saved = updated.sites.find((s) => !s.bookmarkOnly && s.domain === domain && s.profileId === profile.id);
  return {
    siteId: saved?.id ?? existing?.id ?? url,
    domain,
    profileId: profile.id,
    profileName: profile.name,
  };
}

export async function runSystemChromeSync(opts: {
  readonly identityStore: BrowserIdentityStore;
  readonly options?: ChromeSyncOptions;
}): Promise<ChromeSyncResult> {
  return syncFromSystemChrome(opts.identityStore, opts.options);
}

/**
 * Silent startup reconciliation:
 * - NEVER deletes or modifies any Electron partition Cookies (logins stay permanent).
 * - NEVER auto-retires the built-in default identity or reassigns `defaultProfileId` behind the user's back.
 * - If the user previously authorized a system Chrome directory, refreshes profile names and bookmarks only.
 */
export async function reconcileBrowserIdentitiesOnStartup(identityStore: BrowserIdentityStore): Promise<void> {
  if (!identityStore.getAuthorizedChromeDir()) return;
  try {
    await syncFromSystemChrome(identityStore, { syncBookmarks: true });
  } catch {
    // Directory access may be temporarily unavailable; leave existing identities untouched.
  }
}
