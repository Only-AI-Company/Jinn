import type { ProviderListItem } from "@shared/providers";

/**
 * What qualifies a service as "mine": anything this app can actually call — custom-added, with a
 * key, with a subscription login, or keyless-local — plus anything with models switched on. A
 * service the person just logged into shows up here at once, even before any of its models has
 * been switched on.
 */
export function isMyProvider(provider: ProviderListItem): boolean {
  return provider.source === "user" || provider.hasApiKey || provider.enabledModelCount > 0;
}

/** Whether a provider is currently runnable (has credentials / keyless) and switched on. */
export function isProviderEnabledActive(provider: ProviderListItem): boolean {
  return provider.hasApiKey && provider.enabled !== false;
}

/** Whether a provider has credentials / keyless access but has been switched off. */
export function isProviderDisabled(provider: ProviderListItem): boolean {
  return provider.hasApiKey && provider.enabled === false;
}

export interface PartitionedProviders {
  readonly enabled: readonly ProviderListItem[];
  readonly disabled: readonly ProviderListItem[];
  readonly unconfigured: readonly ProviderListItem[];
  readonly totalMatched: number;
}

function compareByActivityAndName(a: ProviderListItem, b: ProviderListItem): number {
  const userDiff = (a.source === "user" ? 0 : 1) - (b.source === "user" ? 0 : 1);
  if (userDiff !== 0) return userDiff;
  const enabledDiff = b.enabledModelCount - a.enabledModelCount;
  if (enabledDiff !== 0) return enabledDiff;
  return a.name.localeCompare(b.name, "zh-CN");
}

function compareUnconfigured(a: ProviderListItem, b: ProviderListItem): number {
  const mineDiff = (isMyProvider(a) ? 0 : 1) - (isMyProvider(b) ? 0 : 1);
  if (mineDiff !== 0) return mineDiff;
  return compareByActivityAndName(a, b);
}

/**
 * Splits providers into three deterministic buckets so enabled services stay pinned at the top,
 * disabled services stay right below them (never lost in the catalog), and unconfigured catalog
 * entries sit at the bottom.
 */
export function partitionProviders(
  providers: readonly ProviderListItem[],
  options: { readonly query: string; readonly onlyEnabled: boolean },
): PartitionedProviders {
  const q = options.query.trim().toLowerCase();
  const matched = !q
    ? providers
    : providers.filter((p) => `${p.name} ${p.id} ${p.baseUrl ?? ""}`.toLowerCase().includes(q));

  const enabled = matched.filter(isProviderEnabledActive).sort(compareByActivityAndName);
  if (options.onlyEnabled) {
    return {
      enabled,
      disabled: [],
      unconfigured: [],
      totalMatched: enabled.length,
    };
  }

  const disabled = matched.filter(isProviderDisabled).sort(compareByActivityAndName);
  const unconfigured = matched.filter((p) => !p.hasApiKey).sort(compareUnconfigured);
  return {
    enabled,
    disabled,
    unconfigured,
    totalMatched: enabled.length + disabled.length + unconfigured.length,
  };
}

/**
 * Picks a sensible initial provider for the right-hand detail pane:
 * 1) explicitly focused provider (from resourceFocus),
 * 2) provider of the current global default model,
 * 3) first active enabled provider,
 * 4) first provider in the list.
 */
export function resolveInitialProviderId(
  providers: readonly ProviderListItem[],
  options: {
    readonly focusedProviderId?: string | null;
    readonly activeModelProviderId?: string | null;
  },
): string | null {
  if (providers.length === 0) return null;
  if (options.focusedProviderId && providers.some((p) => p.id === options.focusedProviderId)) {
    return options.focusedProviderId;
  }
  if (options.activeModelProviderId && providers.some((p) => p.id === options.activeModelProviderId)) {
    return options.activeModelProviderId;
  }
  const firstEnabled = providers.filter(isProviderEnabledActive).sort(compareByActivityAndName)[0];
  if (firstEnabled) return firstEnabled.id;
  const firstMine = providers.filter(isMyProvider).sort(compareByActivityAndName)[0];
  if (firstMine) return firstMine.id;
  return providers[0]?.id ?? null;
}
