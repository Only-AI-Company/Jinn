import type {
  CatalogModelEntry,
  ProviderIconAsset,
  ProviderIconCacheStatus,
  ProviderIconLookupInput,
  ProviderIconSyncResult,
} from "@shared/providerIconCatalog";
import { PROVIDER_ICON_CHANNELS } from "@shared/providerIconCatalog";
import type { ProviderIconCatalogService } from "./catalogService";
import type { TrustedIpcHandle } from "../ipc/trustedHandle";

export function registerProviderIconIpc(handle: TrustedIpcHandle, service: ProviderIconCatalogService): void {
  handle(PROVIDER_ICON_CHANNELS.status, (): ProviderIconCacheStatus => service.getStatus());
  handle(PROVIDER_ICON_CHANNELS.sync, (): Promise<ProviderIconSyncResult> => service.syncCatalogAndIcons());
  handle(PROVIDER_ICON_CHANNELS.lookupIcon, (_event, input: ProviderIconLookupInput): ProviderIconAsset =>
    service.lookupIcon(input),
  );
  handle(
    PROVIDER_ICON_CHANNELS.models,
    (_event, input?: { query?: string; authorHint?: string }): readonly CatalogModelEntry[] =>
      service.listCatalogModels(input?.query, input?.authorHint),
  );
}
