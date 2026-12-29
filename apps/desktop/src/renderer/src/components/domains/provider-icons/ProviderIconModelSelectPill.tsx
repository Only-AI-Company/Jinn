import { useCallback, type ComponentProps, type ReactElement, type ReactNode } from "react";
import type { ModelSummary } from "@shared/ipc";
import { ModelSelectPill } from "@/components/domains/ModelSelectPill";
import { ProviderIcon } from "./ProviderIcon";

/**
 * The app's model picker with a provider's logo in front of its models, once the icon is on disk.
 * A provider without one looks exactly as it does in the plain pill.
 */
export function ProviderIconModelSelectPill(props: ComponentProps<typeof ModelSelectPill>): ReactElement {
  const leading = useCallback(
    (model: ModelSummary): ReactNode => <ProviderIcon provider={{ id: model.provider, name: model.providerName }} />,
    [],
  );
  return <ModelSelectPill {...props} leading={leading} />;
}
