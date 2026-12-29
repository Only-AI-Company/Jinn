import type { BrowserProfileView, BrowserSiteBindingView } from "@shared/browser";

/**
 * Whether an identity has signed in somewhere, from facts and nothing else.
 *
 * The browser used to answer this by scanning cookie stores for names that look like sessions —
 * in Jinn's own partitions and, worse, in the person's everyday Chrome. Cookie names guess; the
 * person's own acts do not. A domain is here because the person finished a login handoff on it in
 * Jinn for this identity (`signedInDomains`), or because they bound it to this identity by hand.
 * Bookmarks are not facts about login and are not counted.
 */

/** The domains this identity has signed into in Jinn, or bound to itself by hand. */
export function signedInDomainsOf(
  profile: Pick<BrowserProfileView, "id" | "mode" | "signedInDomains">,
  sites: readonly Pick<BrowserSiteBindingView, "profileId" | "domain" | "bookmarkOnly" | "excludedFromRouting">[],
): readonly string[] {
  if (profile.mode === "anonymous") return [];
  const domains = new Set<string>();
  for (const domain of profile.signedInDomains ?? []) {
    const clean = domain.trim().toLowerCase();
    if (clean) domains.add(clean);
  }
  for (const site of sites) {
    if (site.profileId !== profile.id || site.bookmarkOnly || site.excludedFromRouting) continue;
    const clean = site.domain.trim().toLowerCase();
    if (clean) domains.add(clean);
  }
  return Array.from(domains).sort();
}

/** `profile` with `domain` added to its recorded logins, or null when it already has it or cannot have it. */
export function profileWithSignedInDomain(
  profile: BrowserProfileView,
  domain: string,
  updatedAt: string,
): BrowserProfileView | null {
  if (profile.mode === "anonymous") return null;
  const existing = new Set((profile.signedInDomains ?? []).map((d) => d.trim().toLowerCase()).filter(Boolean));
  if (existing.has(domain)) return null;
  existing.add(domain);
  return { ...profile, signedInDomains: Array.from(existing).sort(), updatedAt };
}

/** `profile` without any recorded login facts; null when there were none. */
export function profileWithoutSignedInDomains(profile: BrowserProfileView, updatedAt: string): BrowserProfileView | null {
  if (!profile.signedInDomains?.length) return null;
  const { signedInDomains: _cleared, ...rest } = profile;
  return { ...rest, updatedAt };
}

/** Recorded logins by identity, for routing: an identity with none is not in the map. */
export function signedInDomainsByProfile(
  profiles: readonly BrowserProfileView[],
): Map<string, ReadonlySet<string>> {
  const out = new Map<string, ReadonlySet<string>>();
  for (const profile of profiles) {
    if (profile.mode === "anonymous" || !profile.signedInDomains?.length) continue;
    out.set(profile.id, new Set(profile.signedInDomains));
  }
  return out;
}
