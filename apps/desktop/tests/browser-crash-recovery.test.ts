import { describe, expect, test } from "vitest";
import type { NativeBrowserTab } from "../src/main/browser/electronBrowserView";
import { crashStoppedMessage, crashReasonText, withinReopenLimit, TabCrashRecovery } from "../src/main/browser/electronTabCrash";

/** What TabCrashRecovery uses from a real Electron `WebContents`. */
function fakeWebContents() {
  const listeners = new Map<string, Set<() => void>>();
  let reloads = 0;
  return {
    reloads: (): number => reloads,
    emit: (event: string, ...args: unknown[]): void => {
      for (const listener of [...(listeners.get(event) ?? [])]) listener(...(args as []));
    },
    listenerCount: (event: string): number => listeners.get(event)?.size ?? 0,
    webContents: {
      once: (event: string, listener: (...args: unknown[]) => void) => {
        listeners.set(event, (listeners.get(event) ?? new Set()).add(listener));
      },
      on: (event: string, listener: (...args: unknown[]) => void) => {
        listeners.set(event, (listeners.get(event) ?? new Set()).add(listener));
      },
      off: (event: string, listener: () => void) => {
        listeners.get(event)?.delete(listener);
      },
      reload: (): void => { reloads += 1; },
      isDestroyed: (): boolean => false,
      isCrashed: (): boolean => false,
      isLoading: (): boolean => false,
    },
  };
}

function crashedTab(): { readonly tab: NativeBrowserTab; readonly wc: ReturnType<typeof fakeWebContents> } {
  const wc = fakeWebContents();
  const tab = {
    tabId: "tab-1",
    profileId: "p",
    url: "https://example.com/draft",
    title: "Draft",
    loading: false,
    lastLoadError: null,
    crashRecovering: false,
    crashOutcome: null,
    webContents: wc.webContents,
  } as unknown as NativeBrowserTab;
  return { tab, wc };
}

describe("Reopening a page whose process died", () => {
  test("is announced at once, reopened in the same tab, and reported once the page has committed", async () => {
    const { tab, wc } = crashedTab();
    const crashedAt: string[] = [];
    const settled: string[] = [];
    const recovery = new TabCrashRecovery({
      onCrashed: (_tab, detail) => { crashedAt.push(detail.reason); },
      onSettled: (_tab, event) => { settled.push(event.outcome); },
      onChanged: () => undefined,
    });

    recovery.handle(tab, { reason: "oom", exitCode: 1 });
    expect(crashedAt).toEqual(["oom"]);
    expect(settled).toEqual([]);
    expect(recovery.isReopening(tab)).toBe(true);
    expect(tab.crashRecovering).toBe(true);
    expect(wc.reloads()).toBe(1);

    wc.emit("did-navigate");
    expect(settled).toEqual(["reopened"]);
    expect(recovery.isReopening(tab)).toBe(false);
    expect(tab.crashRecovering).toBe(false);
    expect(tab.lastLoadError).toBeNull();
  });

  test("is not attempted when the page keeps crashing, and the person is told how to retry", () => {
    const { tab, wc } = crashedTab();
    const settled: string[] = [];
    const recovery = new TabCrashRecovery({
      onCrashed: () => undefined,
      onSettled: (_tab, event) => { settled.push(event.outcome); },
      onChanged: () => undefined,
    });

    for (let n = 0; n < 3; n += 1) {
      wc.emit("did-navigate");
      recovery.handle(tab, { reason: "crashed", exitCode: 3 });
    }
    expect(wc.reloads()).toBe(2);
    expect(settled).toEqual(["reopened", "reopened", "stopped"]);
    expect(tab.crashRecovering).toBe(false);
    expect(tab.lastLoadError).toBe(crashStoppedMessage("crashed"));
  });

  test("reports a failure when the page does not come back", () => {
    const { tab, wc } = crashedTab();
    const settled: string[] = [];
    const recovery = new TabCrashRecovery({
      onCrashed: () => undefined,
      onSettled: (_tab, event) => { settled.push(event.outcome); },
      onChanged: () => undefined,
    });

    recovery.handle(tab, { reason: "killed", exitCode: 2 });
    wc.emit("did-fail-load", {}, -102, "ERR_CONNECTION_REFUSED", "https://example.com/draft", true);
    expect(settled).toEqual(["failed"]);
    expect(tab.crashRecovering).toBe(false);
    expect(tab.lastLoadError).toContain("被系统结束");
    expect(tab.lastLoadError).toContain("重新加载");
  });

  test("stops waiting for a tab that was closed while it was reopening", async () => {
    const { tab } = crashedTab();
    const recovery = new TabCrashRecovery({ onCrashed: () => undefined, onSettled: () => undefined, onChanged: () => undefined });
    recovery.handle(tab, { reason: "killed", exitCode: 2 });
    const reopened = recovery.waitUntilReopened(tab);
    recovery.forget(tab);
    expect(await reopened).toBe(false);
    expect(recovery.isReopening(tab)).toBe(false);
  });
});

describe("How often a page reopens itself", () => {
  const now = 1_000_000_000;

  test("is unlimited while crashes are far apart", () => {
    expect(withinReopenLimit([], now)).toBe(true);
    expect(withinReopenLimit([now - 60_000], now)).toBe(true);
    expect(withinReopenLimit([now - 6 * 60_000, now - 60_000], now)).toBe(true);
  });

  test("stops after two crashes inside five minutes", () => {
    expect(withinReopenLimit([now - 60_000, now - 120_000], now)).toBe(false);
  });
});

describe("Crash reasons", () => {
  test("are named in words the reader understands, unknown ones included", () => {
    expect(crashReasonText("oom")).toBe("内存不足");
    expect(crashReasonText("killed")).toBe("被系统结束");
    expect(crashReasonText("launch-failed")).toBe("启动失败");
    expect(crashReasonText("something-new")).toBe("原因未知");
  });


  test("ignores a frame inside the page failing to load, and a load that was replaced", async () => {
    const { tab, wc } = crashedTab();
    const settled: string[] = [];
    const recovery = new TabCrashRecovery({
      onCrashed: () => undefined,
      onSettled: (_tab, event) => { settled.push(event.outcome); },
      onChanged: () => undefined,
    });
    recovery.handle(tab, { reason: "oom", exitCode: 1 });
    const failing = recovery.waitUntilReopened(tab);

    // An embed fails; the main load is then replaced by a redirect, and commits.
    wc.emit("did-fail-load", {}, -105, "ERR_NAME_NOT_RESOLVED", "https://ads.example/x", false);
    wc.emit("did-fail-load", {}, -3, "ERR_ABORTED", "https://example.com/draft", true);
    expect(settled).toEqual([]);
    wc.emit("did-navigate");
    await expect(failing).resolves.toBe(true);
    expect(settled).toEqual(["reopened"]);
    expect(wc.listenerCount("did-fail-load")).toBe(0);
  });

  test("a crash while the page is still being reopened ends the first attempt and keeps its waiters", async () => {
    const { tab, wc } = crashedTab();
    const settled: string[] = [];
    const recovery = new TabCrashRecovery({
      onCrashed: () => undefined,
      onSettled: (_tab, event) => { settled.push(event.outcome); },
      onChanged: () => undefined,
    });
    recovery.handle(tab, { reason: "oom", exitCode: 1 });
    const waiting = recovery.waitUntilReopened(tab);
    expect(wc.reloads()).toBe(1);

    // It dies again before committing.
    wc.emit("render-process-gone");
    recovery.handle(tab, { reason: "crashed", exitCode: 1 });
    expect(wc.reloads()).toBe(2);
    // Only the second attempt's listeners remain: the first cannot answer for the second.
    expect(wc.listenerCount("did-navigate")).toBe(1);
    expect(wc.listenerCount("did-fail-load")).toBe(1);

    wc.emit("did-navigate");
    await expect(waiting).resolves.toBe(true);
    expect(settled).toEqual(["reopened"]);
    expect(recovery.isReopening(tab)).toBe(false);
  });
});