import { app, nativeImage } from "electron";
import { join } from "node:path";

/**
 * Development runs inside a signed Electron.app shell, so the Dock would show Electron's icon while
 * the packaged build shows Jinn's. Set the real icon at runtime instead of editing the signed bundle's
 * resources. The packaged app already gets its icon from Info.plist, so this is dev-only.
 */
export function applyDevelopmentDockIcon(): void {
  if (process.platform !== "darwin" || app.isPackaged || process.env.JINN_E2E_SILENT === "1") return;
  const icon = nativeImage.createFromPath(join(app.getAppPath(), "resources", "icon.png"));
  if (!icon.isEmpty()) app.dock?.setIcon(icon);
}
