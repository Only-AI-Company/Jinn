import type { app, Notification, powerMonitor } from "electron";
import type { BrowserWindow } from "electron";

/** What a notification needs of the main window: to decide whether the person is already looking, and to bring it forward. */
export interface NotificationHost {
  mainWindow(): BrowserWindow | null;
}

export interface SystemNotification {
  readonly title: string;
  readonly body: string;
  /** Shown as one line the person can act on; clicking the notification opens the app. */
  readonly threadId?: string;
}

/** Main → renderer: bring one conversation (or any reference) into view. Sent when a system notice about it is clicked. */
export const FOCUS_RESOURCE_CHANNEL = "jinn:navigate:focus";

/**
 * macOS keeps the app running with every window closed, and other windows — the browser's
 * among them — can outlive the main one. "No windows at all" is the wrong test for the Dock
 * click: it leaves nothing to reopen when such a window is still there. The main window is
 * recreated when it, specifically, is gone; otherwise it is brought forward.
 */
export function installActivation(
  electron: typeof app,
  deps: { mainWindow(): BrowserWindow | null; createMainWindow(): BrowserWindow; attach(window: BrowserWindow): void },
): void {
  electron.on("activate", () => {
    const current = deps.mainWindow();
    if (current && !current.isDestroyed()) {
      if (current.isMinimized()) current.restore();
      current.show();
      current.focus();
      return;
    }
    const created = deps.createMainWindow();
    deps.attach(created);
  });
}

/**
 * Timers do not run while the machine sleeps, and a schedule that came due in that time waits
 * for its next tick after waking. One check on resume and one on unlock (a machine may wake
 * without the person) runs what is due now rather than up to a full interval later.
 */
export function installPowerWatch(monitor: typeof powerMonitor, onWake: () => void): void {
  monitor.on("resume", onWake);
  // "unlock" is emitted on macOS but missing from the event map's overload list.
  (monitor as unknown as { on(name: string, listener: () => void): void }).on("unlock", onWake);
}

export interface RhythmSettledLike {
  readonly id?: string;
  readonly goalId?: string | null;
  readonly title: string;
  /** Action rhythms are the host's own; their news comes from the source card, not from here. */
  readonly action?: { readonly kind: string; readonly sourceId?: string } | null;
  readonly actionInvalid?: boolean;
}
export type RhythmSettledOutcome =
  | {
      readonly status: "completed" | "cancelled" | "skipped" | "needs_user" | "no_progress";
      readonly threadId?: string;
      /** The opening of what the assistant said last; absent when it said nothing. */
      readonly summary?: string;
    }
  | { readonly status: "timeout" | "failed"; readonly threadId?: string; readonly error?: string };

/**
 * A finished rhythm is news; one the person stopped themselves, or a host action, is not. One that
 * reached its end with a step parked is not either: the step is told about where it was parked.
 * Clicking the notice opens the conversation the run happened in.
 */
export function rhythmSettledNotice(
  rhythm: RhythmSettledLike,
  outcome: RhythmSettledOutcome,
): SystemNotification | null {
  if (outcome.status === "cancelled" || outcome.status === "skipped" || outcome.status === "needs_user" || outcome.status === "no_progress") return null;
  const done = outcome.status === "completed";
  const threadId = outcome.threadId ? { threadId: outcome.threadId } : {};
  if (!done) {
    return {
      title: "定时任务需要你看一下",
      body: `「${rhythm.title}」${outcome.status === "timeout" ? "超时结束" : "运行失败"}。`,
      ...threadId,
    };
  }
  return {
    title: "定时任务已完成",
    // What it says about itself, when it said something: until 2026-12-26 every notice said only where to look.
    body: outcome.summary ? `「${rhythm.title}」跑完了：${outcome.summary}` : `「${rhythm.title}」跑完了，结果在它的对话里。`,
    ...threadId,
  };
}

/** The one thing the scheduler tells the system when a rhythm settles. */
export function rhythmSchedulerEvents(
  notify: (notice: SystemNotification) => void,
  onSettled?: (rhythm: RhythmSettledLike, outcome: RhythmSettledOutcome) => void,
  onCircuitTripped?: (rhythm: RhythmSettledLike, message: string) => void,
): {
  onRunSettled(rhythm: RhythmSettledLike, outcome: RhythmSettledOutcome): void;
  onCircuitTripped(rhythm: RhythmSettledLike, message: string): void;
} {
  return {
    onRunSettled: (rhythm, outcome) => {
      // Action rhythms are told through their source card and the source notifications.
      if (rhythm.action || rhythm.actionInvalid) return;
      onSettled?.(rhythm, outcome);
      const notice = rhythmSettledNotice(rhythm, outcome);
      if (notice) notify(notice);
    },
    // Every rhythm that switched itself off is told: until 2026-12-26 only a source's was, and a
    // conversational one went on failing silently until the person noticed it had stopped.
    onCircuitTripped: (rhythm, message) => onCircuitTripped?.(rhythm, message),
  };
}

/** Rhythms that were still running when the app last quit are not run again by themselves. */
export function interruptedRhythmsNotice(count: number): {
  title: string;
  body: string;
  action: "open-goals";
  actionLabel: string;
} {
  return {
    title: `有 ${count} 条定时任务上次没有跑完`,
    body: "",
    action: "open-goals",
    actionLabel: "查看",
  };
}

/**
 * Starts the app at login, or stops doing so. The setting is the person's to change at any
 * time; what the system holds is kept equal to it.
 */
export function syncLoginItem(electron: typeof app, openAtLogin: boolean): void {
  // The development host is not the installed application and must not register itself.
  if (!electron.isPackaged) return;
  if (electron.getLoginItemSettings().openAtLogin === openAtLogin) return;
  electron.setLoginItemSettings({ openAtLogin });
  if (electron.getLoginItemSettings().openAtLogin !== openAtLogin) {
    console.warn("[Jinn Desktop] 登录时自动启动设置未生效，请检查 macOS 登录项权限。");
  }
}

/**
 * System notifications for what waits for the person or finished behind their back, shown only
 * when the app is not in front — in front, its own cards and status already say it.
 */
export function createNotifier(
  electron: { Notification: typeof Notification; isSupported?: boolean },
  host: NotificationHost,
): (notification: SystemNotification) => void {
  return ({ title, body, threadId }) => {
    const window = host.mainWindow();
    const inFront = Boolean(window && !window.isDestroyed() && window.isVisible() && window.isFocused());
    if (inFront) return;
    if (!electron.Notification.isSupported()) return;
    try {
      const notice = new electron.Notification({ title, body, silent: true });
      notice.on("click", () => {
        const current = host.mainWindow();
        if (!current || current.isDestroyed()) return;
        if (current.isMinimized()) current.restore();
        current.show();
        current.focus();
        // A notice about one conversation takes the person to it, not only back to the app.
        if (threadId) current.webContents.send(FOCUS_RESOURCE_CHANNEL, { ref: `thread:${threadId}`, page: "chat" });
      });
      notice.show();
    } catch (error) {
      // A notification that cannot be shown loses nothing: the same event is in the app.
      console.warn(`[Jinn Notify] not shown: ${String(error)}`);
    }
  };
}
