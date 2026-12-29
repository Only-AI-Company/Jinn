/**
 * Optional feature: gateway logos. Nothing in the app depends on it — the main process mounts it in
 * one line, the preload publishes it under its own `window` key, and a page shows a logo only after
 * a sync has put the icon on disk. No icon, no mark: there is no placeholder and nothing is fetched
 * until the person asks for a sync.
 *
 * Kept apart from `ProviderManager` / `catalogSync` so icon sync never couples to runtime auth.
 */

export interface CatalogProviderEntry {
  readonly slug: string;
  readonly name: string;
  readonly displayName: string;
  readonly baseUrl: string | null;
  readonly iconUrl: string | null;
  readonly iconKind: string | null;
  readonly iconTreatment: string | null;
}

export interface CatalogModelEntry {
  readonly slug: string;
  readonly name: string;
  readonly shortName: string;
  readonly author: string | null;
  readonly contextLength: number | null;
  readonly supportsReasoning: boolean;
  readonly reasoningEfforts: readonly string[];
  readonly providerSlug: string | null;
  readonly providerDisplayName: string | null;
  readonly providerBaseUrl: string | null;
  readonly providerIconUrl: string | null;
}

export interface ProviderIconCacheStatus {
  readonly syncedAt: string | null;
  readonly providerCount: number;
  readonly modelCount: number;
  readonly cachedIconCount: number;
  readonly lastError: string | null;
}

export interface ProviderIconSyncResult {
  readonly status: ProviderIconCacheStatus;
  readonly downloadedIcons: number;
  readonly skippedIcons: number;
  readonly failedIcons: number;
}

export interface ProviderIconLookupInput {
  readonly provider?: string | null;
  readonly providerName?: string | null;
  readonly baseUrl?: string | null;
  readonly modelId?: string | null;
}

export interface ProviderIconAsset {
  /** Slug of the entry that matched; empty when nothing did. */
  readonly slug: string;
  readonly providerName: string | null;
  /** `data:` URL of the cached icon; null when the entry matched but its icon is not on disk yet. */
  readonly dataUrl: string | null;
  /**
   * The icon is a single-shape glyph with no colour of its own. Inside an `<img>` it would always be
   * black, so the page draws it as a mask in the colour of the surrounding text.
   */
  readonly mono: boolean;
}

export interface ProviderIconApi {
  status(): Promise<ProviderIconCacheStatus>;
  sync(): Promise<ProviderIconSyncResult>;
  lookupIcon(input: ProviderIconLookupInput): Promise<ProviderIconAsset>;
  /** Read-only search over the synced snapshot's models; empty when no sync has run yet. */
  models(input?: { readonly query?: string; readonly authorHint?: string }): Promise<readonly CatalogModelEntry[]>;
}

/** Where the preload publishes this feature on `window`, apart from the app's own `window.jinn`. */
export const PROVIDER_ICONS_BRIDGE_KEY = "jinnProviderIcons";

/** The feature's IPC channels, named once for the main process and the preload to share. */
export const PROVIDER_ICON_CHANNELS = {
  status: "jinn:providerIcons:status",
  sync: "jinn:providerIcons:sync",
  lookupIcon: "jinn:providerIcons:lookupIcon",
  models: "jinn:providerIcons:models",
} as const;
