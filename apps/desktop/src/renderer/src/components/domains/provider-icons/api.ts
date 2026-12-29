import { useEffect, useState, useSyncExternalStore } from "react";
import type { ProviderIconApi, ProviderIconAsset, ProviderIconLookupInput } from "@shared/providerIconCatalog";
import { PROVIDER_ICONS_BRIDGE_KEY } from "@shared/providerIconCatalog";

declare global {
  interface Window {
    /** Published by this feature's preload; absent when the feature is not mounted. */
    readonly [PROVIDER_ICONS_BRIDGE_KEY]?: ProviderIconApi;
  }
}

export function getProviderIconApi(): ProviderIconApi | undefined {
  return window[PROVIDER_ICONS_BRIDGE_KEY];
}

let revision = 0;
const listeners = new Set<() => void>();
const inFlight = new Map<string, Promise<ProviderIconAsset | null>>();

/** A sync changed the icons on disk: whatever is mounted looks its icon up again. */
export function providerIconsChanged(): void {
  revision += 1;
  inFlight.clear();
  for (const listener of listeners) listener();
}

const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
const readRevision = (): number => revision;

const keyOf = (provider: string | null | undefined, providerName: string | null | undefined, baseUrl: string | null | undefined): string =>
  JSON.stringify([provider, providerName, baseUrl]);

function lookup(input: ProviderIconLookupInput): Promise<ProviderIconAsset | null> {
  const api = getProviderIconApi();
  if (!api?.lookupIcon) return Promise.resolve(null);
  const key = keyOf(input.provider, input.providerName, input.baseUrl);
  const running = inFlight.get(key);
  if (running) return running;
  // Optional decoration: a lookup that fails leaves the page without this icon and nothing else.
  const request = api.lookupIcon(input).catch((): null => null);
  inFlight.set(key, request);
  return request;
}

/**
 * The icon on disk for one provider, or null. Nothing is fetched from the network here, and nothing
 * is shown until a sync has cached the icon: no bridge, no match, no cache and a failed read all read
 * as null.
 */
export function useProviderIcon(input: ProviderIconLookupInput): ProviderIconAsset | null {
  const { provider, providerName, baseUrl } = input;
  const current = useSyncExternalStore(subscribe, readRevision);
  const [asset, setAsset] = useState<ProviderIconAsset | null>(null);

  useEffect(() => {
    let alive = true;
    setAsset(null);
    void lookup({ provider, providerName, baseUrl }).then((found) => {
      if (alive) setAsset(found);
    });
    return () => {
      alive = false;
    };
  }, [current, provider, providerName, baseUrl]);

  return asset?.dataUrl ? asset : null;
}
