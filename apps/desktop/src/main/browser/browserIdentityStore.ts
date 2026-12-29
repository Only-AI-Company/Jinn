import { rmSync } from "node:fs";
import { join } from "node:path";
import { newId } from "@shared/ids";
import type {
  BrowserIdentitySnapshot,
  BrowserProfileMode,
  BrowserProfileUpsertInput,
  BrowserProfileView,
  BrowserSiteBindingView,
  BrowserSiteUpsertInput,
} from "@shared/browser";
import type { BrowserProfileConfig } from "@shared/domain";
import {
  applyProfilePriorityOrder,
  formatBrowserIdentityPrompt,
  matchOrBuildSyncedChromeProfile,
  mergeSyncedBookmarksForProfile,
  normalizeStoredBrowserProfiles,
  resolveBrowserRoute,
  type ResolvedBrowserRoute,
  type SyncedChromeBookmarkInput,
} from "./browserRouteResolver";
import { BrowserIdentityFile, ANONYMOUS_PROFILE_ID, DEFAULT_PROFILE_ID, nowIso, type StoredBrowserIdentityData } from "./browserIdentityFile";
import { partitionIdForProfile } from "./browserPartitions";
import { profileWithSignedInDomain, profileWithoutSignedInDomains, signedInDomainsByProfile } from "./browserSignInFacts";
import { domainMatches, isSharedAuthOrLocalDomain, normalizeSiteUrlAndDomain } from "./browserUrl";

export { domainMatches, isSharedAuthOrLocalDomain, normalizeSiteUrlAndDomain };
export type { ResolvedBrowserRoute, SyncedChromeBookmarkInput };

export { DEFAULT_PROFILE_ID, ANONYMOUS_PROFILE_ID } from "./browserIdentityFile";
export { ANONYMOUS_PARTITION, LEGACY_DEFAULT_PARTITION, partitionIdForProfile } from "./browserPartitions";

export interface AutoBoundSiteReceipt {
  readonly siteId: string;
  readonly domain: string;
  readonly profileId: string;
  readonly profileName: string;
  readonly at: string;
}

/**
 * Persists browser identities and site-routing rules in `userData/jinn/browser-identities.json`.
 * Each persistent identity uses its own isolated Chrome profile directory under `userData/jinn/chrome-profiles/<id>`.
 */
export class BrowserIdentityStore {
  private readonly file: BrowserIdentityFile;
  private readonly userDataDir: string;

  constructor(userDataDir: string) {
    this.userDataDir = userDataDir;
    this.file = new BrowserIdentityFile(join(userDataDir, "jinn", "browser-identities.json"));
  }

  private load(): StoredBrowserIdentityData { return this.file.read(); }

  private save(data: StoredBrowserIdentityData): StoredBrowserIdentityData { return this.file.write(data); }

  getThreadProfile(threadId?: string): string | undefined {
    if (!threadId) return undefined;
    return this.load().threadProfiles?.[threadId];
  }

  setThreadProfile(threadId: string | undefined, profileId: string): void {
    if (!threadId) return;
    const data = this.load();
    if (!data.profiles.some((p) => p.id === profileId)) return;
    if (data.threadProfiles?.[threadId] === profileId) return;
    const nextMap = { ...(data.threadProfiles ?? {}) };
    delete nextMap[threadId];
    nextMap[threadId] = profileId;
    this.save({ ...data, threadProfiles: nextMap });
  }

  getAuthorizedChromeDir(): string | undefined { return this.load().authorizedChromeDir; }

  setAuthorizedChromeDir(chromeDir: string): void {
    const clean = chromeDir.trim();
    if (!clean) return;
    const data = this.load();
    if (data.authorizedChromeDir !== clean) this.save({ ...data, authorizedChromeDir: clean });
  }

  /** Records a domain where the user completed a login handoff inside Jinn for `profileId`. */
  recordSignedInDomain(profileId: string, rawUrl: string): string | null {
    if (!rawUrl.trim()) return null;
    const data = this.load();
    const idx = data.profiles.findIndex((p) => p.id === profileId);
    const profile = idx >= 0 ? data.profiles[idx] : undefined;
    if (!profile || profile.mode === "anonymous" || profile.id === ANONYMOUS_PROFILE_ID) return null;
    let domain: string;
    try { domain = normalizeSiteUrlAndDomain(rawUrl).domain; } catch { return null; }
    if (isSharedAuthOrLocalDomain(domain)) return null;
    const updated = profileWithSignedInDomain(profile, domain, nowIso()) ?? profile;
    if (updated !== profile) {
      const profiles = [...data.profiles];
      profiles[idx] = updated;
      this.save({ ...data, profiles });
    }
    return domain;
  }

  /** Clears recorded login facts when the user wipes an identity's browser session data. */
  clearSignedInDomains(profileId: string): void {
    const data = this.load();
    const idx = data.profiles.findIndex((p) => p.id === profileId);
    const profile = idx >= 0 ? data.profiles[idx] : undefined;
    if (!profile) return;
    const updated = profileWithoutSignedInDomains(profile, nowIso());
    if (!updated) return;
    const profiles = [...data.profiles];
    profiles[idx] = updated;
    this.save({ ...data, profiles });
  }

  markChromeSyncCompleted(syncedAt: string): BrowserIdentitySnapshot {
    return this.toSnapshot(this.save({ ...this.load(), lastChromeSyncAt: syncedAt }));
  }

  reorderProfiles(orderedProfileIds: readonly string[]): BrowserIdentitySnapshot {
    const data = this.load();
    return this.toSnapshot(this.save({ ...data, profiles: applyProfilePriorityOrder(data.profiles, orderedProfileIds, nowIso()) }));
  }

  setSiteRoutingEnabled(siteId: string, enabled: boolean): BrowserIdentitySnapshot {
    const data = this.load();
    const now = nowIso();
    const sites = data.sites.map((s) => (s.id === siteId ? { ...s, excludedFromRouting: enabled ? undefined : true, updatedAt: now } : s));
    return this.toSnapshot(this.save({ ...data, sites }));
  }

  ensureSyncedChromeProfile(input: {
    readonly chromeProfileDir: string;
    readonly name: string;
    readonly accountHint?: string;
    readonly syncedAt: string;
  }): { readonly profile: BrowserProfileView; readonly created: boolean } {
    const data = this.load();
    const res = matchOrBuildSyncedChromeProfile(data.profiles, input);
    this.save({ ...data, profiles: res.profiles });
    return { profile: res.profile, created: res.created };
  }

  replaceSyncedBookmarks(
    profileId: string,
    incoming: readonly SyncedChromeBookmarkInput[],
  ): { readonly added: number; readonly updated: number; readonly removed: number } {
    const data = this.load();
    const res = mergeSyncedBookmarksForProfile(data.sites, profileId, incoming, nowIso());
    this.save({ ...data, sites: res.sites });
    return { added: res.added, updated: res.updated, removed: res.removed };
  }

  private toSnapshot(data: StoredBrowserIdentityData): BrowserIdentitySnapshot {
    return {
      defaultProfileId: data.defaultProfileId,
      ...(data.authorizedChromeDir ? { authorizedChromeDir: data.authorizedChromeDir } : {}),
      ...(data.lastChromeSyncAt ? { lastChromeSyncAt: data.lastChromeSyncAt } : {}),
      profiles: [...data.profiles],
      sites: [...data.sites],
    };
  }

  snapshot(): BrowserIdentitySnapshot {
    return this.toSnapshot(this.load());
  }

  /** Projects rich browser identities into `BrowserProfileConfig[]` for Workbench & Pi tools. */
  toProfileConfigs(): readonly BrowserProfileConfig[] {
    const data = this.load();
    return data.profiles.map((profile) => {
      const firstSite = data.sites.find((s) => !s.bookmarkOnly && s.profileId === profile.id && /^https?:\/\//i.test(s.url));
      return {
        id: profile.id,
        name: profile.name,
        purpose: profile.accountHint ?? (profile.mode === "anonymous" ? "匿名无痕浏览" : "独立隔离环境"),
        partition: partitionIdForProfile(profile),
        // An identity's home is the first site bound to it; with none there is no home to open, and none is invented.
        defaultUrl: firstSite?.url ?? "",
      };
    });
  }

  findProfile(idOrName?: string): BrowserProfileView | undefined {
    const data = this.load();
    const clean = idOrName?.trim();
    if (!clean) {
      return (
        data.profiles.find((p) => p.id === data.defaultProfileId) ??
        data.profiles.find((p) => p.id === DEFAULT_PROFILE_ID) ??
        data.profiles[0]
      );
    }
    const lower = clean.toLowerCase();
    return (
      data.profiles.find((p) => p.id === clean) ??
      data.profiles.find((p) => p.name.toLowerCase() === lower) ??
      data.profiles.find((p) => (p.accountHint ?? "").toLowerCase().includes(lower))
    );
  }

  upsertProfile(input: BrowserProfileUpsertInput): BrowserIdentitySnapshot {
    const data = this.load();
    const name = input.name.trim();
    if (!name || name.length > 64) throw new Error("身份名称不能为空且不超过 64 字");
    const mode: BrowserProfileMode =
      input.mode === "anonymous" || input.mode === "chrome-cdp" ? input.mode : "isolated-partition";
    const now = nowIso();
    const profiles = [...data.profiles];
    const existingIdx = input.id ? profiles.findIndex((p) => p.id === input.id) : -1;
    if (existingIdx >= 0) {
      const current = profiles[existingIdx]!;
      profiles[existingIdx] = {
        ...current,
        name,
        mode: current.builtIn ? current.mode : mode,
        accountHint: input.accountHint?.trim() ? input.accountHint.trim().slice(0, 120) : undefined,
        ...(input.chromeProfileDir?.trim() ? { chromeProfileDir: input.chromeProfileDir.trim().slice(0, 80) } : {}),
        ...(mode === "chrome-cdp" && input.cdpEndpoint?.trim() ? { cdpEndpoint: input.cdpEndpoint.trim() } : {}),
        updatedAt: now,
      };
    } else {
      profiles.push({
        id: newId("prof"),
        name,
        mode,
        ...(input.accountHint?.trim() ? { accountHint: input.accountHint.trim().slice(0, 120) } : {}),
        ...(input.chromeProfileDir?.trim() ? { chromeProfileDir: input.chromeProfileDir.trim().slice(0, 80) } : {}),
        ...(mode === "chrome-cdp" && input.cdpEndpoint?.trim() ? { cdpEndpoint: input.cdpEndpoint.trim() } : {}),
        createdAt: now,
        updatedAt: now,
      });
    }
    return this.toSnapshot(this.save({ ...data, profiles }));
  }

  setDefaultProfile(profileId: string): BrowserIdentitySnapshot {
    const data = this.load();
    if (!data.profiles.some((p) => p.id === profileId)) {
      throw new Error(`指定的浏览器身份不存在：${profileId}`);
    }
    return this.toSnapshot(this.save({ ...data, defaultProfileId: profileId }));
  }

  deleteProfile(profileId: string): BrowserIdentitySnapshot {
    const data = this.load();
    const target = data.profiles.find((p) => p.id === profileId);
    if (!target) throw new Error(`指定的浏览器身份不存在：${profileId}`);
    if (target.id === ANONYMOUS_PROFILE_ID) throw new Error("内置身份不可删除");
    const otherPersistent = data.profiles.filter((p) => p.mode !== "anonymous" && p.id !== profileId);
    if (target.builtIn && otherPersistent.length === 0) throw new Error("内置身份不可删除");
    this.removePartitionDir(target);
    const profiles = data.profiles.filter((p) => p.id !== profileId);
    const sites = data.sites.filter((s) => s.profileId !== profileId);
    const defaultProfileId =
      data.defaultProfileId === profileId ? (otherPersistent[0]?.id ?? DEFAULT_PROFILE_ID) : data.defaultProfileId;
    const retiredDefaultProfile = data.retiredDefaultProfile || (profileId === DEFAULT_PROFILE_ID && otherPersistent.length > 0);
    return this.toSnapshot(this.save({ ...data, profiles, sites, defaultProfileId, ...(retiredDefaultProfile ? { retiredDefaultProfile: true } : {}) }));
  }

  /**
   * Chromium keeps a `persist:` partition's cookies and cache on disk under
   * `userData/Partitions/<name>` — the directory this store's partition names were designed around.
   * Deleting an identity deletes exactly that directory (best effort: a locked directory must not
   * fail the deletion), never another identity's.
   */
  private removePartitionDir(profile: BrowserProfileView): void {
    const safeId = profile.id.replace(/[^a-zA-Z0-9._-]/gu, "_");
    const dirs = [join(this.userDataDir, "jinn", "chrome-profiles", safeId)];
    const partition = partitionIdForProfile(profile);
    if (partition.startsWith("persist:")) {
      dirs.push(join(this.userDataDir, "Partitions", partition.slice("persist:".length)));
    }
    for (const dir of dirs) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // The identity is gone from the registry either way.
      }
    }
  }

  upsertSite(input: BrowserSiteUpsertInput): BrowserIdentitySnapshot {
    const data = this.load();
    const name = input.name.trim();
    if (!name || name.length > 80) throw new Error("网站名称不能为空且不超过 80 字");
    const purpose = input.purpose.trim();
    if (!purpose || purpose.length > 400) throw new Error("请填写一句话用途与使用时机（不超过 400 字）");
    if (!data.profiles.some((p) => p.id === input.profileId)) {
      throw new Error(`指定的身份不存在：${input.profileId}`);
    }
    const { url, domain } = normalizeSiteUrlAndDomain(input.url);
    const now = nowIso();
    const sites = [...data.sites];
    const id = input.id?.trim() || newId("site");
    const existingIdx = sites.findIndex((s) => s.id === id);
    if (input.isDefaultForDomain) {
      for (let i = 0; i < sites.length; i += 1) {
        const entry = sites[i]!;
        if (entry.domain === domain && entry.id !== id && entry.isDefaultForDomain) {
          sites[i] = { ...entry, isDefaultForDomain: false };
        }
      }
    }
    const existing = existingIdx >= 0 ? sites[existingIdx] : undefined;
    const next: BrowserSiteBindingView = {
      id,
      name,
      url,
      domain,
      profileId: input.profileId,
      purpose,
      ...(existing?.bookmarkKey ? { bookmarkKey: existing.bookmarkKey } : {}),
      ...(existing?.folder ? { folder: existing.folder } : {}),
      ...(existing?.bookmarkOnly ? { bookmarkOnly: true } : {}),
      ...(existing?.excludedFromRouting ? { excludedFromRouting: true } : {}),
      ...(input.isDefaultForDomain ? { isDefaultForDomain: true } : {}),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    if (existingIdx >= 0) sites[existingIdx] = next;
    else sites.push(next);
    return this.toSnapshot(this.save({ ...data, sites }));
  }

  deleteSite(siteId: string): BrowserIdentitySnapshot {
    const data = this.load();
    return this.toSnapshot(this.save({ ...data, sites: data.sites.filter((s) => s.id !== siteId) }));
  }

  resolveRouteForUrl(rawUrl: string, explicitProfileId?: string): ResolvedBrowserRoute {
    const data = this.load();
    return resolveBrowserRoute({
      profiles: data.profiles,
      sites: data.sites,
      defaultProfileId: data.defaultProfileId,
      rawUrl,
      explicitProfileId,
      partitionOf: partitionIdForProfile,
      signedInDomainsByProfile: signedInDomainsByProfile(data.profiles),
    });
  }

  /**
   * Remembers which persistent identity was used to complete a login handoff on `rawUrl` when
   * that domain does not yet have any active route binding. Never overwrites existing bindings and
   * skips anonymous profiles and shared SSO/local domains.
   */
  rememberSiteBindingIfUnbound(rawUrl: string, profileId: string): AutoBoundSiteReceipt | null {
    if (!rawUrl.trim()) return null;
    const data = this.load();
    const profile = data.profiles.find((p) => p.id === profileId);
    if (!profile || profile.mode === "anonymous" || profile.id === ANONYMOUS_PROFILE_ID) return null;
    let normalized: { readonly url: string; readonly domain: string };
    try {
      normalized = normalizeSiteUrlAndDomain(rawUrl);
    } catch {
      return null;
    }
    if (isSharedAuthOrLocalDomain(normalized.domain)) return null;
    const alreadyBound = data.sites.some((s) => !s.excludedFromRouting && domainMatches(normalized.domain, s.domain));
    if (alreadyBound) return null;
    const next = this.upsertSite({
      name: normalized.domain,
      url: `https://${normalized.domain}/`,
      profileId: profile.id,
      purpose: "已在此身份完成登录的站点，自动路由以保留登录态",
      isDefaultForDomain: true,
    });
    const created = next.sites.find((s) => !s.bookmarkOnly && s.domain === normalized.domain && s.profileId === profile.id);
    if (!created) return null;
    return { siteId: created.id, domain: created.domain, profileId: profile.id, profileName: profile.name, at: created.updatedAt };
  }

  /** Concise browser identity overview injected into Pi's system prompt (bookmarks stay host-side). */
  formatForModelPrompt(activeProfileId?: string, recentArtifacts?: readonly { readonly path: string; readonly at: string }[]): string {
    const data = this.load();
    return formatBrowserIdentityPrompt({
      profiles: data.profiles,
      sites: data.sites,
      defaultProfileId: data.defaultProfileId,
      activeProfileId,
      ...(recentArtifacts && recentArtifacts.length > 0 ? { recentArtifacts } : {}),
    });
  }
}
