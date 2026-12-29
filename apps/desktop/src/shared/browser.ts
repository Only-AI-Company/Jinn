/**
 * Shared browser identity & site-binding contracts stored in `userData/jinn/browser-identities.json`.
 * Each persistent identity runs an isolated Chrome profile directory under `userData/jinn/chrome-profiles/<id>`.
 */

export type BrowserProfileMode = "isolated-partition" | "anonymous" | "chrome-cdp";

/** Both full-screen (`light-app:<id>`) and in-thread (`tab-lightapp-*`) light-app tabs stay Electron-owned. */
export function isLightAppTabId(tabId: string): boolean {
  return tabId.startsWith("light-app:") || tabId.startsWith("tab-lightapp-");
}

export interface BrowserProfileView {
  readonly id: string;
  readonly name: string;
  readonly mode: BrowserProfileMode;
  readonly accountHint?: string;
  readonly chromeProfileDir?: string;
  readonly cdpEndpoint?: string;
  /** Explicit routing priority (0 = highest). Profiles without priority follow prioritized ones. */
  readonly priority?: number;
  /** Factual domains where the user completed a login handoff inside Jinn for this identity. */
  readonly signedInDomains?: readonly string[];
  readonly lastSyncedAt?: string;
  readonly builtIn?: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface BrowserSiteBindingView {
  readonly id: string;
  readonly name: string;
  readonly url: string;
  readonly domain: string;
  readonly profileId: string;
  readonly purpose: string;
  readonly bookmarkKey?: string;
  readonly folder?: string;
  readonly bookmarkOnly?: boolean;
  /** When true, this entry stays listed for reference but does not trigger automatic domain routing. */
  readonly excludedFromRouting?: boolean;
  readonly isDefaultForDomain?: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface BrowserIdentitySnapshot {
  readonly defaultProfileId: string;
  readonly authorizedChromeDir?: string;
  readonly lastChromeSyncAt?: string;
  readonly profiles: readonly BrowserProfileView[];
  readonly sites: readonly BrowserSiteBindingView[];
}

export interface BrowserProfileUpsertInput {
  readonly id?: string;
  readonly name: string;
  readonly mode: BrowserProfileMode;
  readonly accountHint?: string;
  readonly chromeProfileDir?: string;
  readonly cdpEndpoint?: string;
}

export interface BrowserSiteUpsertInput {
  readonly id?: string;
  readonly name: string;
  readonly url: string;
  readonly profileId: string;
  readonly purpose: string;
  readonly isDefaultForDomain?: boolean;
}

export interface ChromeSyncOptions {
  readonly chromeDir?: string;
  readonly profileId?: string;
  readonly syncBookmarks?: boolean;
}

export interface ChromeProfileSyncSummary {
  readonly profileId: string;
  readonly profileName: string;
  readonly chromeProfileDir: string;
  readonly created: boolean;
  readonly bookmarksAdded: number;
  readonly bookmarksUpdated: number;
  readonly bookmarksRemoved: number;
  readonly warnings: readonly string[];
}

export interface ChromeSyncResult {
  readonly chromeDir: string;
  readonly syncedAt: string;
  readonly profiles: readonly ChromeProfileSyncSummary[];
  readonly snapshot: BrowserIdentitySnapshot;
}
