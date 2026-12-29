import { describe, expect, test, vi } from "vitest";
import { BrowserControlGate } from "../src/main/browser/browserControlGate";
import { BrowserHandoffs, HANDOFF_TIMEOUT_MS } from "../src/main/browser/browserHandoff";
import { pickActivePageForProfile, resolveTargetTabAndProfile, settleHandBackHandoff } from "../src/main/browser/browserManagerOps";
import type { BrowserTabLike } from "../src/main/browser/browserTabTypes";
import { BrowserIdentityStore } from "../src/main/browser/browserIdentityStore";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach } from "vitest";
import { AbortableSerialLock, PersonFirstSerialRunner } from "../src/main/browser/browserSessionLock";

const pause = (ms = 20): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function deferred(): { readonly promise: Promise<void>; readonly resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

const neverAborted = (): AbortSignal => new AbortController().signal;

describe("Browser calls wait for the person before the lock, never inside it", () => {
  test("a call paused for the person holds no lock, and handing back lets it go on at once", async () => {
    const gate = new BrowserControlGate();
    const lock = new AbortableSerialLock();
    const runner = new PersonFirstSerialRunner(gate, lock);
    gate.takeOver("tab-1", "我来操作");
    let ran = false;
    const call = runner.run(neverAborted(), async () => { ran = true; return "done"; });
    await pause();
    expect(ran).toBe(false);
    // The lock stays free while the call waits: this is what lets "hand back" and "take over" through.
    expect(lock.isBusy()).toBe(false);
    expect(gate.handBack()).toBe(true);
    expect(await call).toBe("done");
    expect(lock.isBusy()).toBe(false);
  });

  test("a call that queued for the lock while the person took over runs only after hand back", async () => {
    const gate = new BrowserControlGate();
    const lock = new AbortableSerialLock();
    const runner = new PersonFirstSerialRunner(gate, lock);
    const first = deferred();
    const running = runner.run(neverAborted(), () => first.promise.then(() => "first"));
    await pause();
    expect(lock.isBusy()).toBe(true);

    let modeWhenItRan = "not-run";
    const queued = runner.run(neverAborted(), async () => { modeWhenItRan = gate.current().mode; return "second"; });
    gate.takeOver("tab-1");
    first.resolve();
    expect(await running).toBe("first");
    await pause();
    expect(modeWhenItRan).toBe("not-run");

    expect(gate.handBack()).toBe(true);
    expect(await queued).toBe("second");
    expect(modeWhenItRan).toBe("idle");
  });

  test("Stop ends a call that waits for the person, and the next call is not held up", async () => {
    const gate = new BrowserControlGate();
    const lock = new AbortableSerialLock();
    const runner = new PersonFirstSerialRunner(gate, lock);
    gate.takeOver("tab-1");
    const aborter = new AbortController();
    const call = runner.run(aborter.signal, async () => "never runs");
    await pause();
    aborter.abort();
    await expect(call).rejects.toThrow("没有执行");
    expect(lock.isBusy()).toBe(false);
    gate.handBack();
    expect(await runner.run(neverAborted(), async () => "next")).toBe("next");
  });
});

describe("Light-app tabs never capture browser targets or approval pages", () => {
  const tempDirs: string[] = [];
  afterEach(() => {
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  const tab = (tabId: string, profileId: string, url: string): BrowserTabLike => ({
    tabId,
    profileId,
    url,
    title: url,
    loading: false,
    canGoBack: false,
    canGoForward: false,
    favicon: null,
    hasOpenedPage: url !== "about:blank",
    lastLoadError: null,
    visibleInPane: true,
    crashRecovering: false,
    webContents: {
      isDestroyed: () => false,
      getURL: () => url,
      getTitle: () => url,
      stop: () => undefined,
      isCrashed: () => false,
      navigationHistory: { canGoBack: () => false, goBack: () => undefined, canGoForward: () => false, goForward: () => undefined },
      reload: () => undefined,
      openDevTools: () => undefined,
    },
  });

  test("profile-id resolution and active-page lookup ignore light-app tabs even when they come first", () => {
    const dir = mkdtempSync(join(tmpdir(), "jinn-light-target-"));
    tempDirs.push(dir);
    const store = new BrowserIdentityStore(dir);
    const tabs = [
      tab("tab-lightapp-thr-1-biz", "default", "http://127.0.0.1:5555/"),
      tab("light-app:biz", "default", "http://127.0.0.1:5555/"),
      tab("chrome-real", "default", "https://bank.example.com/account"),
    ];
    const resolved = resolveTargetTabAndProfile(store, tabs, "light-app:biz", "default", "default");
    expect(resolved.tab?.tabId).toBe("chrome-real");
    expect(pickActivePageForProfile(tabs, "light-app:biz", "default")).toMatchObject({
      url: "https://bank.example.com/account",
    });
    expect(pickActivePageForProfile(tabs, "tab-lightapp-thr-1-biz", "default").url).toBe("https://bank.example.com/account");
  });
});

describe("A hand-off the person will not do", () => {
  test("ends at once, tells the agent it was declined, and leaves nothing waiting", async () => {
    const handoffs = new BrowserHandoffs();
    const outcome = handoffs.start({ profileId: "p", threadId: "t", reason: "请登录", url: "https://example.com/" });
    expect(handoffs.activeRequestedUrl("p")).toBe("https://example.com/");
    expect(handoffs.decline("t")).toBe(true);
    expect(await outcome).toEqual({ resumed: false, declinedByUser: true, url: "https://example.com/" });
    expect(handoffs.activeRequestedUrl("p")).toBeUndefined();
    expect(handoffs.decline("t")).toBe(false);
  });

  test("a handoff nobody answers expires after the timeout and announces it once", async () => {
    vi.useFakeTimers();
    try {
      const handoffs = new BrowserHandoffs();
      let expired = 0;
      handoffs.onExpired(() => { expired += 1; });
      const outcome = handoffs.start({ profileId: "p-timeout", threadId: "t-timeout", reason: "请登录", url: "https://example.com/" });
      expect(handoffs.activeRequestedUrl("p-timeout")).toBe("https://example.com/");
      await vi.advanceTimersByTimeAsync(HANDOFF_TIMEOUT_MS - 1);
      expect(handoffs.activeRequestedUrl("p-timeout")).toBe("https://example.com/");
      await vi.advanceTimersByTimeAsync(1);
      expect(await outcome).toEqual({ resumed: false, url: "https://example.com/" });
      expect(expired).toBe(1);
      expect(handoffs.activeRequestedUrl("p-timeout")).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  test("handing back on identity B never completes identity A's pending login or pollutes A's domains (05)", async () => {
    const handoffs = new BrowserHandoffs();
    const gate = new BrowserControlGate();
    const recordedDomains: Array<{ profileId: string; url: string }> = [];
    const identityStore = {
      recordSignedInDomain: (profileId: string, url: string) => void recordedDomains.push({ profileId, url }),
      findSiteOwner: () => null,
      rememberSite: () => undefined,
      rememberSiteBindingIfUnbound: () => null,
    } as never;

    gate.takeOver("tab-a", "请登录 A");
    const pendingA = handoffs.start({
      profileId: "profile-a",
      threadId: "thr-a",
      reason: "登录 A",
      url: "https://a.example.com/login",
    });

    // Wrong identity B clicks Hand Back -> A must remain waiting, and B's URL must NOT pollute A.
    const wrongResult = settleHandBackHandoff({
      identityStore,
      handoffs,
      controlGate: gate,
      profileId: "profile-b",
      currentUrl: "https://b.example.com/dashboard",
    });
    expect(wrongResult.resumed).toBe(false);
    expect(handoffs.activeRequestedUrl("profile-a")).toBe("https://a.example.com/login");
    expect(handoffs.activeRequestedUrl("profile-b")).toBeUndefined();
    expect(recordedDomains).toEqual([]);

    // Switching back to A and handing back resumes A and records only A's domains.
    const rightResult = settleHandBackHandoff({
      identityStore,
      handoffs,
      controlGate: gate,
      profileId: "profile-a",
      currentUrl: "https://a.example.com/home",
    });
    expect(rightResult.resumed).toBe(true);
    expect(await pendingA).toEqual({
      resumed: true,
      url: "https://a.example.com/home",
      requestedUrl: "https://a.example.com/login",
    });
    expect(recordedDomains.every((entry) => entry.profileId === "profile-a")).toBe(true);
  });
});
