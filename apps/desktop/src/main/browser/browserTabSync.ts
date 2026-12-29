import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import type { BrowserProfileView } from "@shared/browser";
import type { HostBrowserState } from "@shared/hostBridge";
import type { BrowserAgentStatus, BrowserChromeMode, BrowserLiveState, BrowserTabSnapshot } from "@shared/ipc";
import {
  isSharedAuthOrLocalDomain,
  normalizeSiteUrlAndDomain,
  type AutoBoundSiteReceipt,
  type BrowserIdentityStore,
} from "./browserIdentityStore";
import { isAllowedBrowserUrl } from "./browserUrl";
import type { BrowserTabLike } from "./browserTabTypes";

export function requireAllowedUrl(rawUrl: string): string {
  const checked = isAllowedBrowserUrl(rawUrl);
  if (!checked.ok || !checked.normalized) {
    throw new Error(checked.reason ?? `网址格式无效：${rawUrl}`);
  }
  return checked.normalized;
}

/**
 * Single deterministic profile router for `mcp__browser__browser_navigate`:
 *   1. Explicit `browser_identity(switch)` override within the current run (`explicitProfileId === activeProfileId`)
 *      ALWAYS wins (allowing intentional override and breaking ambiguous domain bindings).
 *   2. Unified 4-pass URL router (`resolveRouteForUrl`):
 *      Pass 1 exact host/subdomain → Pass 2 registrable root / product alias →
 *      Pass 3 live Electron partition session / System Chrome route hint → Pass 4 `defaultProfileId` fallback.
 */
export function resolveBoundNavigateProfileId(
  identityStore: BrowserIdentityStore,
  activeProfileId: string,
  navigateUrl?: string,
  explicitProfileId?: string | null,
): string | null {
  if (explicitProfileId && explicitProfileId === activeProfileId) return null;
  // Anonymous is a privacy boundary, not a temporary per-run routing preference.
  // Clearing a run's explicit pin or restarting Chrome must not promote it to a signed-in identity.
  if (identityStore.findProfile(activeProfileId)?.mode === "anonymous") return null;
  const clean = navigateUrl?.trim();
  if (!clean || !/^https?:\/\//iu.test(clean)) return null;
  const route = identityStore.resolveRouteForUrl(clean);
  if (route.status === "ambiguous") {
    if (route.candidates.some((c) => c.profile.id === activeProfileId)) return null;
    const options = route.candidates.map((c) => `${c.profile.name}(${c.profile.id})`).join("、");
    throw new Error(`域名 ${route.domain} 绑定了多个身份（${options}），请先调用 browser_identity 指定身份后再打开。`);
  }
  return route.profile.id !== activeProfileId ? route.profile.id : null;
}

export function resolveProfileOrDefault(identityStore: BrowserIdentityStore, profileId?: string): BrowserProfileView {
  if (profileId) {
    const found = identityStore.findProfile(profileId);
    if (found) return found;
  }
  const snap = identityStore.snapshot();
  return identityStore.findProfile(snap.defaultProfileId) ?? snap.profiles[0]!;
}

export function resolveRouteProfile(
  identityStore: BrowserIdentityStore,
  activeProfileId: string,
  profileId?: string,
  url?: string,
): BrowserProfileView {
  if (profileId?.trim()) {
    const found = identityStore.findProfile(profileId.trim());
    if (!found) {
      const names = identityStore.snapshot().profiles.map((p) => `${p.name}(${p.id})`).join("、");
      throw new Error(`未找到浏览器身份「${profileId}」。当前可用身份：${names}。`);
    }
    return found;
  }
  const active = identityStore.findProfile(activeProfileId);
  if (active?.mode === "anonymous") return active;
  if (url?.trim()) {
    const route = identityStore.resolveRouteForUrl(url.trim());
    if (route.status === "ambiguous") {
      if (route.candidates.some((c) => c.profile.id === activeProfileId)) {
        return resolveProfileOrDefault(identityStore, activeProfileId);
      }
      const options = route.candidates.map((c) => `${c.profile.name}(${c.profile.id})`).join("、");
      throw new Error(`域名 ${route.domain} 绑定了多个身份（${options}），请明确指定 profileId 后再切换。`);
    }
    return route.profile;
  }
  return resolveProfileOrDefault(identityStore, activeProfileId);
}

export function resolveNativeTab(
  tabs: readonly BrowserTabLike[],
  activeTabId: string | null,
  tabIdOrProfileId?: string,
): BrowserTabLike | undefined {
  const key = tabIdOrProfileId?.trim() ?? "";
  if (key) {
    const exact = tabs.find((t) => t.tabId === key);
    if (exact) return exact;
    const byProfileLive = tabs.find((t) => t.profileId === key && Boolean(t.url && t.url !== "about:blank"));
    if (byProfileLive) return byProfileLive;
    const byProfile = tabs.find((t) => t.profileId === key);
    if (byProfile) return byProfile;
  }
  return (activeTabId ? tabs.find((t) => t.tabId === activeTabId) : undefined) ?? tabs[0];
}

export function pickBestRemainingTab(tabs: readonly BrowserTabLike[], profileId: string): string | null {
  const sameProfileLive = tabs.find((t) => t.profileId === profileId && Boolean(t.url && t.url !== "about:blank"));
  if (sameProfileLive) return sameProfileLive.tabId;
  const anyLive = tabs.find((t) => Boolean(t.url && t.url !== "about:blank"));
  if (anyLive) return anyLive.tabId;
  return tabs[0]?.tabId ?? null;
}

export function tryRememberHandoffSiteBinding(
  identityStore: BrowserIdentityStore,
  requestedUrl: string,
  fallbackUrl: string,
  profileId: string,
): AutoBoundSiteReceipt | null {
  try {
    let targetUrl = requestedUrl.trim();
    if (targetUrl) {
      try {
        const { domain } = normalizeSiteUrlAndDomain(targetUrl);
        if (isSharedAuthOrLocalDomain(domain)) targetUrl = fallbackUrl.trim();
      } catch {
        targetUrl = fallbackUrl.trim();
      }
    } else {
      targetUrl = fallbackUrl.trim();
    }
    if (!targetUrl) return null;
    return identityStore.rememberSiteBindingIfUnbound(targetUrl, profileId);
  } catch (error) {
    console.warn(
      `[Jinn Browser] failed to remember login domain binding: ${error instanceof Error ? error.message : String(error)}`,
    );
    return null;
  }
}

export function buildHostBrowserState(
  tabs: readonly BrowserTabLike[],
  profiles: readonly BrowserProfileView[],
  activeTabId: string | null,
  viewportVisible: boolean,
): HostBrowserState {
  const byId = new Map(profiles.map((p) => [p.id, p]));
  return {
    activeTabId,
    tabs: tabs.map((tab) => ({
      tabId: tab.tabId,
      profileId: tab.profileId,
      profileName: byId.get(tab.profileId)?.name ?? tab.profileId,
      url: tab.url,
      title: tab.title,
      visible: tab.visibleInPane || (viewportVisible && tab.tabId === activeTabId),
      loading: tab.loading,
      opened: tab.hasOpenedPage && Boolean(tab.url && tab.url !== "about:blank"),
    })),
  };
}

export interface BrowserDownloadReceipt {
  readonly fileName: string;
  readonly savePath: string;
  readonly at: string;
}

/** Detects the newest completed file written to Playwright MCP's output/download directory since `sinceMs`. */
export function detectNewOutputArtifact(outputDir: string, sinceMs: number): BrowserDownloadReceipt | null {
  if (!existsSync(outputDir)) return null;
  let newest: { readonly name: string; readonly path: string; readonly mtimeMs: number } | null = null;
  try {
    for (const name of readdirSync(outputDir)) {
      if (name.startsWith(".") || /\.(?:crdownload|part|tmp|log)$/iu.test(name) || /^console-/iu.test(name)) continue;
      const full = join(outputDir, name);
      const stat = statSync(full);
      if (!stat.isFile() || stat.mtimeMs <= sinceMs) continue;
      if (!newest || stat.mtimeMs > newest.mtimeMs) {
        newest = { name, path: full, mtimeMs: stat.mtimeMs };
      }
    }
  } catch {
    return null;
  }
  return newest ? { fileName: newest.name, savePath: newest.path, at: new Date(newest.mtimeMs).toISOString() } : null;
}

export function buildBrowserLiveState(input: {
  readonly tabOwners?: WeakMap<BrowserTabLike, string | null>;
  readonly tabs: readonly BrowserTabLike[];
  readonly activeTabId: string | null;
  readonly activeProfileId: string;
  readonly overlaySnapshotUrl: string | null;
  readonly chromeMode: BrowserChromeMode;
  readonly cdpEndpoint: string | null;
  readonly agentStatus: BrowserAgentStatus;
  readonly lastDownload?: BrowserDownloadReceipt | null;
  readonly lastAutoBoundSite?: AutoBoundSiteReceipt | null;
  readonly lastError?: string | null;
  readonly isPoppedOut?: (tabId: string) => boolean;
}): BrowserLiveState {
  const tabsRecord: Record<string, BrowserTabSnapshot> = {};
  for (const tab of input.tabs) {
    tabsRecord[tab.tabId] = {
      threadId: tab.threadId ?? input.tabOwners?.get(tab) ?? undefined,
      tabId: tab.tabId,
      profileId: tab.profileId,
      url: tab.url,
      title: tab.title,
      loading: tab.loading,
      crashRecovering: tab.crashRecovering,
      canGoBack: tab.canGoBack,
      canGoForward: tab.canGoForward,
      favicon: tab.favicon,
      ...(tab.lastLoadError ? { lastLoadError: tab.lastLoadError } : {}),
      ...(input.isPoppedOut?.(tab.tabId) ? { poppedOut: true } : {}),
    };
  }
  const active = input.activeTabId ? input.tabs.find((t) => t.tabId === input.activeTabId) : undefined;
  return {
    activeTabId: input.activeTabId,
    activeProfileId: input.activeProfileId,
    url: active?.url ?? "",
    title: active?.title ?? "",
    overlaySnapshotUrl: input.overlaySnapshotUrl,
    chromeMode: input.chromeMode,
    cdpEndpoint: input.cdpEndpoint,
    tabs: tabsRecord,
    agentStatus: input.agentStatus,
    lastDownload: input.lastDownload ?? null,
    lastAutoBoundSite: input.lastAutoBoundSite ?? null,
    lastError: active?.lastLoadError ?? input.lastError ?? null,
  };
}
