import type { ReactElement } from "react";
import { useProviderIcon } from "./api";
import { GatewayIcon } from "./GatewayIcon";
import { SilentBoundary } from "./SilentBoundary";

/** What the feature needs to name a provider; a settings row carries exactly this. */
export interface ProviderIconTarget {
  readonly id: string;
  readonly name: string;
  readonly baseUrl?: string | null;
}

/** A provider's logo once a sync has cached it; renders nothing at all until then. */
export function ProviderIcon({ provider }: { readonly provider: ProviderIconTarget }): ReactElement | null {
  return (
    <SilentBoundary>
      <ResolvedProviderIcon provider={provider} />
    </SilentBoundary>
  );
}

function ResolvedProviderIcon({ provider }: { readonly provider: ProviderIconTarget }): ReactElement | null {
  const asset = useProviderIcon({ provider: provider.id, providerName: provider.name, baseUrl: provider.baseUrl });
  return asset ? <GatewayIcon src={asset.dataUrl ?? ""} mono={asset.mono} /> : null;
}
