import type { WebContents } from "electron";
import { createTrustedIpcHandle } from "../ipc/trustedHandle";
import { ProviderIconCatalogService } from "./catalogService";
import { registerProviderIconIpc } from "./ipc";

/**
 * Optional feature: gateway logos. Mounting it is the one line the app gives this feature, and
 * nothing in the app reads back from it — the renderer reaches it through its own bridge object
 * (`window.jinnProviderIcons`) and shows a logo only once a sync has put the icon on disk.
 */
export function mountProviderIcons(
  userDataDir: string,
  isTrustedSender: (sender: WebContents) => boolean,
): void {
  registerProviderIconIpc(createTrustedIpcHandle(isTrustedSender), new ProviderIconCatalogService(userDataDir));
}
