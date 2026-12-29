import { contextBridge, ipcRenderer } from "electron";
import { PROVIDER_ICON_CHANNELS, PROVIDER_ICONS_BRIDGE_KEY, type ProviderIconApi } from "@shared/providerIconCatalog";

/**
 * Optional feature: gateway logos. Published under its own `window` key, so the app's bridge
 * (`window.jinn` and `JinnDesktopApi`) does not mention it; the renderer shows a logo only once a
 * sync has put the icon on disk.
 */
export function exposeProviderIcons(): void {
  const icons: ProviderIconApi = {
    status: () => ipcRenderer.invoke(PROVIDER_ICON_CHANNELS.status),
    sync: () => ipcRenderer.invoke(PROVIDER_ICON_CHANNELS.sync),
    lookupIcon: (input) => ipcRenderer.invoke(PROVIDER_ICON_CHANNELS.lookupIcon, input),
    models: (input) => ipcRenderer.invoke(PROVIDER_ICON_CHANNELS.models, input),
  };
  contextBridge.exposeInMainWorld(PROVIDER_ICONS_BRIDGE_KEY, icons);
}
