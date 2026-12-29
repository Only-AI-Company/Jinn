import { newId } from "@shared/ids";
import type { BrowserProfileView, BrowserSiteBindingView } from "@shared/browser";
import { signedInDomainsOf } from "./browserSignInFacts";
import { domainMatches, normalizeSiteUrlAndDomain, rootDomainFamilyMatches } from "./browserUrl";

export interface SyncedChromeBookmarkInput {
  readonly bookmarkKey: string;
  readonly name: string;
  readonly url: string;
  readonly domain: string;
  readonly folder: string;
}

export function applyProfilePriorityOrder(
  profiles: readonly BrowserProfileView[],
  orderedProfileIds: readonly string[],
  now: string,
): BrowserProfileView[] {
  const orderIndex = new Map<string, number>();
  let rank = 0;
  for (const id of orderedProfileIds) {
    if (!orderIndex.has(id)) {
      orderIndex.set(id, rank);
      rank += 1;
    }
  }
  return profiles.map((p) => {
    if (p.mode === "anonymous") return p;
    const nextPriority = orderIndex.get(p.id);
    return { ...p, priority: nextPriority !== undefined ? nextPriority : rank + 100, updatedAt: now };
  });
}

export function matchOrBuildSyncedChromeProfile(
  profiles: readonly BrowserProfileView[],
  input: {
    readonly chromeProfileDir: string;
    readonly name: string;
    readonly accountHint?: string;
    readonly syncedAt: string;
  },
): { readonly profiles: BrowserProfileView[]; readonly profile: BrowserProfileView; readonly created: boolean } {
  const next = [...profiles];
  const hintLower = input.accountHint?.toLowerCase();
  const nameLower = input.name.toLowerCase();
  const idx = next.findIndex(
    (p) =>
      p.mode !== "anonymous" &&
      (p.chromeProfileDir === input.chromeProfileDir ||
        (hintLower && p.accountHint?.toLowerCase() === hintLower) ||
        (!p.builtIn && p.name.toLowerCase() === nameLower)),
  );
  if (idx >= 0) {
    const current = next[idx]!;
    const updated: BrowserProfileView = {
      ...current,
      chromeProfileDir: input.chromeProfileDir,
      ...(input.accountHint && !current.accountHint ? { accountHint: input.accountHint } : {}),
      lastSyncedAt: input.syncedAt,
      updatedAt: input.syncedAt,
    };
    next[idx] = updated;
    return { profiles: next, profile: updated, created: false };
  }
  const created: BrowserProfileView = {
    id: newId("prof"),
    name: input.name,
    mode: "isolated-partition",
    ...(input.accountHint ? { accountHint: input.accountHint } : {}),
    chromeProfileDir: input.chromeProfileDir,
    lastSyncedAt: input.syncedAt,
    createdAt: input.syncedAt,
    updatedAt: input.syncedAt,
  };
  next.push(created);
  return { profiles: next, profile: created, created: true };
}

export function mergeSyncedBookmarksForProfile(
  sites: readonly BrowserSiteBindingView[],
  profileId: string,
  incoming: readonly SyncedChromeBookmarkInput[],
  now: string,
): { readonly sites: BrowserSiteBindingView[]; readonly added: number; readonly updated: number; readonly removed: number } {
  const existingBookmarks = new Map<string, BrowserSiteBindingView>();
  const keptSites: BrowserSiteBindingView[] = [];
  for (const site of sites) {
    if (site.profileId === profileId && site.bookmarkOnly && site.bookmarkKey) {
      existingBookmarks.set(site.bookmarkKey, site);
    } else {
      keptSites.push(site);
    }
  }
  let added = 0;
  let updated = 0;
  const seenKeys = new Set<string>();
  for (const item of incoming) {
    seenKeys.add(item.bookmarkKey);
    const prev = existingBookmarks.get(item.bookmarkKey);
    if (prev) {
      const changed = prev.name !== item.name || prev.url !== item.url || (prev.folder ?? "") !== item.folder;
      if (changed) updated += 1;
      keptSites.push({
        ...prev,
        name: item.name,
        url: item.url,
        domain: item.domain,
        folder: item.folder,
        updatedAt: changed ? now : prev.updatedAt,
      });
    } else {
      added += 1;
      keptSites.push({
        id: newId("site"),
        name: item.name,
        url: item.url,
        domain: item.domain,
        profileId,
        purpose: "",
        bookmarkKey: item.bookmarkKey,
        folder: item.folder,
        bookmarkOnly: true,
        createdAt: now,
        updatedAt: now,
      });
    }
  }
  let removed = 0;
  for (const key of existingBookmarks.keys()) {
    if (!seenKeys.has(key)) removed += 1;
  }
  return { sites: keptSites, added, updated, removed };
}

export type ResolvedBrowserRoute =
  | {
      readonly status: "resolved";
      readonly profile: BrowserProfileView;
      readonly partition: string;
      readonly matchedSite?: BrowserSiteBindingView;
      /** Populated when matched via live synced Chrome auth cookies (even if unbookmarked). */
      readonly matchedSessionDomain?: string;
    }
  | {
      readonly status: "ambiguous";
      readonly domain: string;
      readonly candidates: ReadonlyArray<{
        readonly profile: BrowserProfileView;
        readonly site: BrowserSiteBindingView;
      }>;
    };

/** Returns a stable sort rank for profile routing priority (lower = higher priority; anonymous always last). */
export function profilePriorityRank(profile: BrowserProfileView, indexInList: number): number {
  if (profile.mode === "anonymous") return 1_000_000 + indexInList;
  if (typeof profile.priority === "number" && Number.isFinite(profile.priority)) return profile.priority;
  return 10_000 + indexInList;
}

/** Sorts profiles by explicit routing priority while preserving relative order among unprioritized profiles. */
export function sortProfilesByPriority(profiles: readonly BrowserProfileView[]): readonly BrowserProfileView[] {
  return profiles
    .map((profile, idx) => ({ profile, rank: profilePriorityRank(profile, idx), idx }))
    .sort((a, b) => a.rank - b.rank || a.idx - b.idx)
    .map((entry) => entry.profile);
}

function pickFromMatches(
  domain: string,
  matches: readonly BrowserSiteBindingView[],
  profiles: readonly BrowserProfileView[],
  partitionOf: (profile: BrowserProfileView) => string,
): ResolvedBrowserRoute | null {
  if (matches.length === 0) return null;
  const profileMap = new Map(profiles.map((p, idx) => [p.id, { profile: p, rank: profilePriorityRank(p, idx) }]));

  // 1. Explicit `isDefaultForDomain` always wins (tie-broken by profile priority).
  const explicitDefaults = matches
    .filter((site) => site.isDefaultForDomain && profileMap.has(site.profileId))
    .sort((a, b) => (profileMap.get(a.profileId)!.rank - profileMap.get(b.profileId)!.rank));
  if (explicitDefaults.length > 0) {
    const winner = explicitDefaults[0]!;
    const profile = profileMap.get(winner.profileId)!.profile;
    return { status: "resolved", profile, partition: partitionOf(profile), matchedSite: winner };
  }

  // Group best site per profile.
  const byProfile = new Map<string, BrowserSiteBindingView>();
  for (const site of matches) {
    if (!profileMap.has(site.profileId)) continue;
    const prev = byProfile.get(site.profileId);
    // Prefer manual binding over bookmark within the same profile.
    if (!prev || (prev.bookmarkOnly && !site.bookmarkOnly)) {
      byProfile.set(site.profileId, site);
    }
  }
  const entries = Array.from(byProfile.entries())
    .map(([profileId, site]) => ({
      site,
      profile: profileMap.get(profileId)!.profile,
      rank: profileMap.get(profileId)!.rank,
    }))
    .sort((a, b) => a.rank - b.rank);

  if (entries.length === 0) return null;
  if (entries.length === 1) {
    const only = entries[0]!;
    return { status: "resolved", profile: only.profile, partition: partitionOf(only.profile), matchedSite: only.site };
  }

  // Multiple profiles matched:
  // - If user configured explicit profile priorities (`typeof priority === "number"`), highest priority wins deterministically.
  const anyExplicitPriority = entries.some((e) => typeof e.profile.priority === "number");
  if (anyExplicitPriority) {
    const winner = entries[0]!;
    return { status: "resolved", profile: winner.profile, partition: partitionOf(winner.profile), matchedSite: winner.site };
  }

  // - If only one profile has a manual binding (others are bookmarks), manual binding wins.
  const manualEntries = entries.filter((e) => !e.site.bookmarkOnly);
  if (manualEntries.length === 1) {
    const winner = manualEntries[0]!;
    return { status: "resolved", profile: winner.profile, partition: partitionOf(winner.profile), matchedSite: winner.site };
  }

  // - If all matches are synced bookmarks, pick the highest-ranked profile deterministically.
  if (manualEntries.length === 0) {
    const winner = entries[0]!;
    return { status: "resolved", profile: winner.profile, partition: partitionOf(winner.profile), matchedSite: winner.site };
  }

  // - Multiple unprioritized manual bindings with no default: surface candidates cleanly.
  return {
    status: "ambiguous",
    domain,
    candidates: manualEntries.map((e) => ({ profile: e.profile, site: e.site })),
  };
}

function matchDomainMapByPriority(
  domain: string,
  orderedProfiles: readonly BrowserProfileView[],
  domainsByProfile: ReadonlyMap<string, ReadonlySet<string>> | undefined,
  partitionOf: (profile: BrowserProfileView) => string,
): ResolvedBrowserRoute | null {
  if (!domainsByProfile || domainsByProfile.size === 0) return null;
  for (const profile of orderedProfiles) {
    const domains = domainsByProfile.get(profile.id);
    if (!domains || domains.size === 0) continue;
    for (const candidate of domains) {
      if (domainMatches(domain, candidate)) {
        return { status: "resolved", profile, partition: partitionOf(profile), matchedSessionDomain: candidate };
      }
    }
  }
  for (const profile of orderedProfiles) {
    const domains = domainsByProfile.get(profile.id);
    if (!domains || domains.size === 0) continue;
    for (const candidate of domains) {
      if (rootDomainFamilyMatches(domain, candidate)) {
        return { status: "resolved", profile, partition: partitionOf(profile), matchedSessionDomain: candidate };
      }
    }
  }
  return null;
}

/**
 * Single deterministic 4-pass browser route resolution:
 *   Pass 1: Exact host / subdomain match (`domainMatches`) across manual bindings + active Chrome bookmarks,
 *           ordered by specificity and Profile Priority.
 *   Pass 2: Registrable root domain + same-product TLD alias match (`rootDomainFamilyMatches`, e.g.
 *           `notion.so` <-> `app.notion.com`, excluding mega-platform roots like `google.com`),
 *           ordered by Profile Priority.
 *   Pass 3: Live Jinn isolated `v11` auth sessions first, then System Chrome route-domain hints,
 *           strictly ordered by Profile Priority.
 *   Pass 4: Default fallback profile (`defaultProfileId`).
 */
export function resolveBrowserRoute(input: {
  readonly profiles: readonly BrowserProfileView[];
  readonly sites: readonly BrowserSiteBindingView[];
  readonly defaultProfileId: string;
  readonly rawUrl: string;
  readonly explicitProfileId?: string;
  readonly partitionOf: (profile: BrowserProfileView) => string;
  readonly signedInDomainsByProfile?: ReadonlyMap<string, ReadonlySet<string>>;
}): ResolvedBrowserRoute {
  const {
    profiles,
    sites,
    defaultProfileId,
    rawUrl,
    explicitProfileId,
    partitionOf,
    signedInDomainsByProfile,
  } = input;
  const { domain } = normalizeSiteUrlAndDomain(rawUrl);

  if (explicitProfileId?.trim() && explicitProfileId.trim() !== "auto") {
    const clean = explicitProfileId.trim();
    const lower = clean.toLowerCase();
    const matched =
      profiles.find((p) => p.id === clean) ??
      profiles.find((p) => p.name.toLowerCase() === lower) ??
      profiles.find((p) => (p.accountHint ?? "").toLowerCase().includes(lower));
    if (!matched) throw new Error(`指定的浏览器身份不存在：${explicitProfileId}`);
    const matchedSite = sites.find(
      (site) => !site.excludedFromRouting && site.profileId === matched.id && domainMatches(domain, site.domain),
    );
    return { status: "resolved", profile: matched, partition: partitionOf(matched), ...(matchedSite ? { matchedSite } : {}) };
  }

  const eligibleProfileIds = new Set(profiles.filter((p) => p.mode !== "anonymous").map((p) => p.id));
  const activeSites = sites.filter((site) => !site.excludedFromRouting && eligibleProfileIds.has(site.profileId));

  // Pass 1: Exact host / subdomain match (most specific domain length first, then Profile Priority).
  const exactMatches = activeSites.filter((site) => domainMatches(domain, site.domain));
  if (exactMatches.length > 0) {
    const specificity = (site: BrowserSiteBindingView): number => site.domain.replace(/^www\./iu, "").length;
    const bestLen = exactMatches.reduce((max, site) => Math.max(max, specificity(site)), 0);
    const narrowed = exactMatches.filter((site) => specificity(site) === bestLen);
    const picked = pickFromMatches(domain, narrowed, profiles, partitionOf);
    if (picked) return picked;
  }

  // Pass 2: Registrable root domain + cross-TLD product alias match (ordered by Profile Priority).
  const rootMatches = activeSites.filter((site) => rootDomainFamilyMatches(domain, site.domain));
  if (rootMatches.length > 0) {
    const picked = pickFromMatches(domain, rootMatches, profiles, partitionOf);
    if (picked) return picked;
  }

  // Pass 3: Sites the user has actually signed into in Jinn (by Profile Priority).
  const orderedProfiles = sortProfilesByPriority(profiles).filter((p) => p.mode !== "anonymous");
  const signedInMatch = matchDomainMapByPriority(domain, orderedProfiles, signedInDomainsByProfile, partitionOf);
  if (signedInMatch) return signedInMatch;

  // Pass 4: Fallback to default profile.
  const fallback = profiles.find((p) => p.id === defaultProfileId) ?? orderedProfiles[0] ?? profiles[0]!;
  return { status: "resolved", profile: fallback, partition: partitionOf(fallback) };
}

export function normalizeStoredBrowserProfiles(
  rawProfiles: readonly BrowserProfileView[],
  defaultProfileId: string,
  builtIns: readonly BrowserProfileView[],
  retiredDefaultProfile?: boolean,
): { readonly profiles: BrowserProfileView[]; readonly defaultProfileId: string } {
  // Drop removed legacy fields (chromeRouteDomains / syncedAuthDomains / activeSessionDomainsCount) on load.
  const profiles: BrowserProfileView[] = rawProfiles.map((raw) => {
    const legacy = raw as BrowserProfileView & {
      readonly chromeRouteDomains?: unknown;
      readonly syncedAuthDomains?: unknown;
      readonly activeSessionDomainsCount?: unknown;
    };
    if ("chromeRouteDomains" in legacy || "syncedAuthDomains" in legacy || "activeSessionDomainsCount" in legacy) {
      const { chromeRouteDomains: _c, syncedAuthDomains: _s, activeSessionDomainsCount: _a, ...clean } = legacy;
      return clean;
    }
    return raw;
  });
  const hasPersistent = profiles.some((item) => item.mode !== "anonymous");
  const defaultPreset = builtIns.find((p) => p.id === "default");
  const anonPreset = builtIns.find((p) => p.id === "anonymous");
  if (defaultPreset && (!hasPersistent || (!retiredDefaultProfile && !profiles.some((p) => p.id === "default")))) {
    profiles.push(defaultPreset);
  }
  if (anonPreset && !profiles.some((p) => p.id === "anonymous")) {
    profiles.push(anonPreset);
  }
  const sorted = [...sortProfilesByPriority(profiles)];
  const firstPersistent = sorted.find((item) => item.mode !== "anonymous");
  const resolvedDefault = sorted.some((item) => item.id === defaultProfileId && item.mode !== "anonymous")
    ? defaultProfileId
    : firstPersistent?.id ?? "default";
  return { profiles: sorted, defaultProfileId: resolvedDefault };
}

/** Concise browser identity overview injected into Pi's system prompt (bookmarks stay host-side). */
export function formatBrowserIdentityPrompt(input: {
  readonly profiles: readonly BrowserProfileView[];
  readonly sites: readonly BrowserSiteBindingView[];
  readonly defaultProfileId: string;
  readonly activeProfileId?: string;
  /** The files the browser saved lately, newest first: screenshots, PDFs, downloads. */
  readonly recentArtifacts?: readonly { readonly path: string; readonly at: string }[];
}): string {
  const { profiles, sites, defaultProfileId, activeProfileId, recentArtifacts = [] } = input;
  const hasAnyFact =
    sites.length > 0 ||
    profiles.some((item) => !item.builtIn || (item.signedInDomains?.length ?? 0) > 0) ||
    recentArtifacts.length > 0;
  if (!hasAnyFact) return "";
  const profileMap = new Map(profiles.map((item) => [item.id, item]));
  const summaries = profiles.map((item) => {
    const tags: string[] = [];
    if (item.id === defaultProfileId) tags.push("默认兜底");
    if (activeProfileId && item.id === activeProfileId) tags.push("当前活跃");
    if (item.mode === "isolated-partition") {
      const signedIn = signedInDomainsOf(item, sites);
      if (signedIn.length > 0) {
        const preview = signedIn.slice(0, 6).join("、");
        tags.push(signedIn.length > 6 ? `在 Jinn 里登录过：${preview} 等 ${signedIn.length} 站` : `在 Jinn 里登录过：${preview}`);
      } else {
        tags.push("尚未在 Jinn 登录过站点");
      }
    }
    const suffix = tags.length > 0 ? ` [${tags.join(" / ")}]` : "";
    return `${item.name} [id=${item.id}]${item.accountHint ? `（${item.accountHint}）` : ""}${suffix}`;
  });
  const lines = [
    "## 浏览器身份与自动路由（宿主按优先级、手动绑定与书签静默匹配，未命中自动走默认兜底，严禁串号）",
    `- 身份优先级顺序：${summaries.join(" → ")}`,
  ];
  if (recentArtifacts.length > 0) {
    lines.push(
      "- 最近保存的文件（截图、PDF、下载都在这里；按日期分目录，保留 7 天）。要引用刚生成的文件，就用下面这些路径，不要猜：",
      ...recentArtifacts.slice(0, 8).map((file) => `  - ${file.path}`),
    );
  }
  const manualSites = sites.filter((s) => !s.bookmarkOnly && !s.excludedFromRouting).slice(0, 30);
  if (manualSites.length > 0) {
    lines.push("- 核心业务入口：");
    for (const site of manualSites) {
      lines.push(`  - ${site.name} (${site.domain}) → ${profileMap.get(site.profileId)?.name ?? site.profileId} | ${site.purpose}`);
    }
  }
  return lines.join("\n");
}
