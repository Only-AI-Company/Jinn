import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { App, BrowserWindow } from "electron";

/**
 * Optional dev-only visual capture hook (lives outside the production bundle in `scripts/`).
 * A packaged app never loads code from a path the environment names.
 */
export async function runDevCaptureHookIfEnabled(args: {
  readonly app: App;
  readonly mainDir: string;
  readonly ensureWindow: () => BrowserWindow;
  readonly ensureInitialThread: () => Promise<void>;
}): Promise<void> {
  const captureDir = args.app.isPackaged ? undefined : process.env.JINN_UI_CAPTURE_DIR;
  if (!captureDir) return;
  const hookScript = resolve(args.mainDir, "../../../../scripts/ui-capture-hook.mjs");
  if (!existsSync(hookScript)) return;
  const mod = (await import(pathToFileURL(hookScript).href)) as {
    runUiCaptureHook?: (opts: {
      app: App;
      mainWindow: BrowserWindow;
      captureDir: string;
      ensureInitialThread: () => Promise<void>;
    }) => Promise<void>;
  };
  await mod.runUiCaptureHook?.({
    app: args.app,
    mainWindow: args.ensureWindow(),
    captureDir,
    ensureInitialThread: args.ensureInitialThread,
  });
}
