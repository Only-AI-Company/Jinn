import { app, BrowserWindow, type Session, type WebContents } from "electron";
import { SILENT_E2E } from "../lifecycle/mainWindow";
import { isAllowedBrowserUrl } from "./browserUrl";
import { shouldOpenAsNativePopupWindow } from "./electronBrowserSessions";
import type { NativeBrowserTab } from "./electronBrowserView";

export interface PopupWiringCallbacks {
  readonly getMainWindow: () => BrowserWindow | null;
  readonly onPopupClosed: (profileId: string) => void;
  readonly onNewTabFromLink: (profileId: string, url: string, foreground: boolean) => void;
}

/**
 * Installs Electron's native `setWindowOpenHandler` on a tab (and recursively on any popup it spawns).
 * OAuth / SSO popups open in a native child `BrowserWindow` sharing the exact same partition session,
 * preserving `window.opener` 100% natively with zero process kill/restart.
 */
export function installNativeWindowOpenHandler(
  wc: WebContents,
  ownerTab: NativeBrowserTab,
  ses: Session,
  cb: PopupWiringCallbacks,
): void {
  wc.setWindowOpenHandler((details) => {
    const rawUrl = details.url?.trim() ?? "";
    if (rawUrl && rawUrl !== "about:blank") {
      const checked = isAllowedBrowserUrl(rawUrl);
      if (!checked.ok) return { action: "deny" };
    }
    if (
      shouldOpenAsNativePopupWindow({
        url: rawUrl,
        frameName: details.frameName ?? "",
        disposition: details.disposition ?? "",
        features: details.features ?? "",
      })
    ) {
      const parent = cb.getMainWindow();
      return {
        action: "allow",
        overrideBrowserWindowOptions: {
          width: 540,
          height: 700,
          parent: parent && !parent.isDestroyed() ? parent : undefined,
          autoHideMenuBar: true,
          backgroundColor: "#ffffff",
          ...(SILENT_E2E ? { show: false, focusable: false, skipTaskbar: true, paintWhenInitiallyHidden: true } : {}),
          webPreferences: {
            session: ses,
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
            backgroundThrottling: false,
          },
        },
      };
    }
    if (rawUrl && /^https?:\/\//iu.test(rawUrl)) {
      cb.onNewTabFromLink(ownerTab.profileId, rawUrl, details.disposition !== "background-tab");
    }
    return { action: "deny" };
  });

  wc.on("did-create-window", (childWindow) => {
    ownerTab.popupWindows.add(childWindow);
    installNativeWindowOpenHandler(childWindow.webContents, ownerTab, ses, cb);
    childWindow.on("closed", () => {
      ownerTab.popupWindows.delete(childWindow);
      void ses.flushStorageData();
      cb.onPopupClosed(ownerTab.profileId);
    });
  });
}

/** Creates a standalone `BrowserWindow` and reparents the EXACT SAME live `WebContentsView` into it. */
export function openZeroRestartPopoutWindow(opts: {
  readonly tab: NativeBrowserTab;
  readonly title?: string;
  readonly detachFromHost: (tab: NativeBrowserTab) => void;
  readonly onWindowClosed: (tab: NativeBrowserTab) => void;
  readonly onTabChanged: (tab: NativeBrowserTab) => void;
}): boolean {
  const { tab } = opts;
  if (tab.webContents.isDestroyed()) return false;
  if (tab.popoutWindow && !tab.popoutWindow.isDestroyed()) {
    if (!SILENT_E2E) {
      tab.popoutWindow.show();
      tab.popoutWindow.focus();
    }
    return true;
  }
  const win = new BrowserWindow({
    width: 1160,
    height: 820,
    minWidth: 520,
    minHeight: 420,
    title: opts.title || tab.title || "Jinn 浏览器",
    autoHideMenuBar: true,
    backgroundColor: "#ffffff",
    // Silent acceptance runs (JINN_E2E_SILENT): the popout is a real offscreen rendering surface
    // for the tests to drive, stays unmapped, cannot steal focus and never lands in the Dock.
    ...(SILENT_E2E ? { show: false, focusable: false, skipTaskbar: true, paintWhenInitiallyHidden: true } : {}),
  });
  tab.popoutWindow = win;
  opts.detachFromHost(tab);
  win.contentView.addChildView(tab.view);
  const fitPopout = (): void => {
    if (win.isDestroyed()) return;
    const [width = 1160, height = 820] = win.getContentSize();
    tab.view.setBounds({ x: 0, y: 0, width: Math.max(200, width), height: Math.max(200, height) });
  };
  fitPopout();
  tab.view.setVisible(true);
  tab.visibleInPane = false;
  win.on("resize", fitPopout);
  win.on("closed", () => {
    if (tab.popoutWindow !== win) return;
    tab.popoutWindow = null;
    opts.onWindowClosed(tab);
  });
  if (!SILENT_E2E) tab.webContents.focus();
  opts.onTabChanged(tab);
  return true;
}

/** Moves a popped-out `WebContentsView` back into its host window without reloading. */
export function closeZeroRestartPopoutWindow(
  tab: NativeBrowserTab,
  remount: (tab: NativeBrowserTab) => void,
): boolean {
  if (!tab.popoutWindow || tab.popoutWindow.isDestroyed()) return false;
  const win = tab.popoutWindow;
  tab.popoutWindow = null;
  try {
    win.contentView.removeChildView(tab.view);
  } catch {
    // Ignore if already detached
  }
  remount(tab);
  win.destroy();
  return true;
}
