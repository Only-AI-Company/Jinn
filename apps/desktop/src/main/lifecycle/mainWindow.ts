import { app, BrowserWindow, shell } from "electron";
import { resolve } from "node:path";
import { applyDevelopmentDockIcon } from "./developmentDockIcon";

export interface MainWindowFactory {
  /** The main window, when there is one. */
  current(): BrowserWindow | null;
  /** Makes it if it is gone — on first launch or from the Dock with the window closed. */
  ensure(): BrowserWindow;
  /** Told of every window as it is made, whichever path made it. */
  onCreated(listener: (window: BrowserWindow) => void): void;
  /** Told each time the window is gone, so what sent to it stops until a new one is up. */
  onGone(listener: () => void): void;
}

/**
 * Acceptance runs set this: the window is real (a rendering surface, screenshots included) but stays
 * unmapped offscreen (`show: false`, `paintWhenInitiallyHidden: true`), cannot take focus, and the
 * app hides from the Dock at module load — before macOS activates the process.
 */
export const SILENT_E2E = process.env.JINN_E2E_SILENT === "1";

if (SILENT_E2E) {
  app.commandLine.appendSwitch("disable-background-timer-throttling");
  app.commandLine.appendSwitch("disable-backgrounding-occluded-windows");
  app.commandLine.appendSwitch("disable-renderer-backgrounding");
  if (process.platform === "darwin") {
    app.dock?.hide();
    app.once("will-finish-launching", () => app.dock?.hide());
  }
}

export function createMainWindowFactory(options: {
  /** Directory of the built main-process code; the preload and the page sit beside it. */
  mainDir: string;
  rendererUrl: string | undefined;
}): MainWindowFactory {
  let mainWindow: BrowserWindow | null = null;
  const created: ((window: BrowserWindow) => void)[] = [];
  const gone: (() => void)[] = [];

  const build = (): BrowserWindow => {
    applyDevelopmentDockIcon();
    if (SILENT_E2E && process.platform === "darwin") app.dock?.hide();
    const window = new BrowserWindow({
      width: 1360,
      height: 860,
      minWidth: 960,
      minHeight: 640,
      titleBarStyle: "hiddenInset",
      trafficLightPosition: { x: 16, y: 13 },
      backgroundColor: "#111114",
      show: !SILENT_E2E,
      focusable: !SILENT_E2E,
      ...(SILENT_E2E ? { skipTaskbar: true, paintWhenInitiallyHidden: true } : {}),
      webPreferences: {
        preload: resolve(options.mainDir, "../preload/index.cjs"),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });

    // The window shows the app and nothing else. A link that asks for a new window goes to the browser;
    // a page that tries to navigate this window elsewhere stays where it is.
    window.webContents.setWindowOpenHandler(({ url }) => {
      if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
      return { action: "deny" };
    });
    window.webContents.on("will-navigate", (event, url) => {
      if (url !== window.webContents.getURL()) event.preventDefault();
    });
    window.on("closed", () => {
      if (mainWindow === window) mainWindow = null;
      for (const listener of gone) listener();
    });

    if (options.rendererUrl) {
      void window.loadURL(options.rendererUrl);
    } else {
      void window.loadFile(resolve(options.mainDir, "../renderer/index.html"));
    }
    mainWindow = window;
    for (const listener of created) listener(window);
    return window;
  };

  return {
    current: () => (mainWindow && !mainWindow.isDestroyed() ? mainWindow : null),
    ensure: () => {
      const existing = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
      if (existing) return existing;
      return build();
    },
    onCreated: (listener) => {
      created.push(listener);
    },
    onGone: (listener) => {
      gone.push(listener);
    },
  };
}
