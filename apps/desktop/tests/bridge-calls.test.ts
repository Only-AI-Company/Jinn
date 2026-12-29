import { testScopeResolver } from "./helpers/testScope";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cancellableBridge,
  deadlineFor,
  getToolHostBridge,
  HostCallAbortedError,
  HostCallDeadlineError,
  setJinnHostBridge,
  withCallDeadlines,
  type CallDeadlinePolicy,
  type JinnHostBridge,
} from "../src/shared/hostBridge";
import { registerJinnHostBridge, type HostBridgeDeps } from "../src/main/pi/hostBridge";

const POLICY: CallDeadlinePolicy = {
  defaultMs: 30_000,
  overrides: { safety: null, "browser.requestHandoff": null, extensions: 120_000 },
};

const never = (): Promise<never> => new Promise(() => undefined);
const soon = (): Promise<string> => Promise.resolve("done");

/** A bridge with only the members these tests reach. */
function partialBridge(): JinnHostBridge {
  return {
    protocolVersion: 1,
    resolveThreadId: (id: string) => id,
    browser: { describeState: never, requestHandoff: soon },
    safety: { evaluateToolCall: never },
    extensions: { reload: never },
    inbox: { list: soon, registerSource: () => "registered" },
  } as unknown as JinnHostBridge;
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  setJinnHostBridge(null);
});

describe("Call deadlines: every asynchronous bridge call ends on its own", () => {
  it("picks the method's own deadline, then its namespace's, then the default", () => {
    expect(deadlineFor(POLICY, { namespace: "browser", name: "inspect" })).toBe(30_000);
    expect(deadlineFor(POLICY, { namespace: "extensions", name: "reload" })).toBe(120_000);
    expect(deadlineFor(POLICY, { namespace: "browser", name: "requestHandoff" })).toBeUndefined();
    expect(deadlineFor(POLICY, { namespace: "safety", name: "evaluateToolCall" })).toBeUndefined();
  });

  it("rejects a call that never returns once its deadline passes, and names the call", async () => {
    const bounded = withCallDeadlines(partialBridge(), POLICY);
    const failure = bounded.browser.describeState().catch((error: unknown) => error);
    let settled = false;
    void failure.then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(29_999);
    expect(settled).toBe(false);
    // After the deadline the error says which call, and that it may have taken effect.
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toBe(true);
    await expect(failure).resolves.toMatchObject({
      name: "HostCallDeadlineError",
      message: expect.stringMatching(/browser\.describeState.*30 秒没有返回.*它可能已经生效/),
    });
  });

  it("leaves calls that wait for a person alone, and gives package installation its longer deadline", async () => {
    const bounded = withCallDeadlines(partialBridge(), POLICY);
    void bounded.browser.requestHandoff("default", "thr-1", "请登录").catch(() => undefined);
    const reload = bounded.extensions.reload();
    const rejected = expect(reload).rejects.toBeInstanceOf(HostCallDeadlineError);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(90_000);
    await rejected;
  });

  it("does not touch synchronous members or calls that return", async () => {
    const bounded = withCallDeadlines(partialBridge(), POLICY);
    expect(bounded.inbox.registerSource({} as never)).toBe("registered");
    expect(bounded.resolveThreadId("thr-1")).toBe("thr-1");
    await expect(bounded.inbox.list()).resolves.toBe("done");
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("Cancellable bridge: Stop reaches the call in flight", () => {
  it("rejects a pending call as soon as the signal aborts", async () => {
    const controller = new AbortController();
    const bound = cancellableBridge(partialBridge(), controller.signal);
    const pending = bound.browser.describeState();
    const rejected = expect(pending).rejects.toBeInstanceOf(HostCallAbortedError);
    controller.abort();
    await rejected;
  });

  it("passes results and the call's own errors through, and refuses once already aborted", async () => {
    const controller = new AbortController();
    const bound = cancellableBridge(partialBridge(), controller.signal);
    await expect(bound.inbox.list()).resolves.toBe("done");
    const boom = new Error("boom");
    const failing = cancellableBridge(
      { inbox: { list: () => Promise.reject(boom) } } as unknown as JinnHostBridge,
      new AbortController().signal,
    );
    await expect(failing.inbox.list()).rejects.toBe(boom);

    controller.abort();
    await expect(bound.inbox.list()).rejects.toBeInstanceOf(HostCallAbortedError);
  });

  it("a call made after the signal aborted is refused before the work behind it starts", async () => {
    const controller = new AbortController();
    const started: string[] = [];
    const bound = cancellableBridge(
      {
        inbox: {
          list: () => {
            started.push("list");
            return new Promise(() => undefined);
          },
        },
      } as unknown as JinnHostBridge,
      controller.signal,
    );
    controller.abort();
    await expect(bound.inbox.list()).rejects.toBeInstanceOf(HostCallAbortedError);
    expect(started).toEqual([]);
  });

  it("a caller without a tool signal gets the plain bridge", () => {
    setJinnHostBridge(partialBridge(), testScopeResolver);
    expect(getToolHostBridge(undefined)).toBe(getToolHostBridge(undefined));
    // By identity: a deep comparison would read every facet, and a refused one refuses being read.
    expect(Object.is(getToolHostBridge(new AbortController().signal), getToolHostBridge(undefined))).toBe(false);
  });
});

describe("The registered bridge is the bounded one", () => {
  it("applies the deadlines to every manager behind it, in one place", async () => {
    const deps = {
      browserManager: { describeState: never },
      // describeState fails closed without a session; an authorized session flows into the manager
      // below so the deadline contract stays exercised end to end.
      sessionHost: {
        sessionCanUseOwnerTool: (sessionId: string, name: string) => name === "browser_identity",
        resolveThreadId: (sessionId: string) => sessionId,
      },
      extensionManager: { onBeforeReload: () => () => undefined, onReload: () => () => undefined, onReloadFailed: () => () => undefined },
      configStore: { getPaths: () => ({ browserMandatesFile: "/tmp/jinn-bridge-mandates.json" }) },
    } as unknown as HostBridgeDeps;
    const bridge = registerJinnHostBridge(deps);
    // What an extension gets is this bridge cut to its scope; the deadlines are the same underneath.
    setJinnHostBridge(bridge, testScopeResolver);
    const pending = expect(bridge.browser.describeState("session-1")).rejects.toBeInstanceOf(HostCallDeadlineError);
    await vi.advanceTimersByTimeAsync(30_000);
    await pending;
    // And the same object is what every extension receives.
    const again = getToolHostBridge(undefined)?.browser.describeState("session-1");
    const rejectedAgain = expect(again).rejects.toBeInstanceOf(HostCallDeadlineError);
    await vi.advanceTimersByTimeAsync(30_000);
    await rejectedAgain;
  });
});

describe("Unread notification access", () => {
  it("requires the notification tool in the caller's session, independently of memory reads", async () => {
    const page = vi.fn(() => ({ items: [], total: 0, unreadCount: 0 }));
    const deps = {
      notificationService: { page },
      browserManager: { describeState: never },
      sessionHost: {
        sessionCanUseOwnerTool: (sessionId: string, name: string) =>
          sessionId === "notifications-only" ? name === "notifications_list" : name === "memory_read",
      },
      extensionManager: { onBeforeReload: () => () => undefined, onReload: () => () => undefined, onReloadFailed: () => () => undefined },
      configStore: { getPaths: () => ({ browserMandatesFile: "/tmp/jinn-bridge-mandates.json" }) },
    } as unknown as HostBridgeDeps;
    const notifications = registerJinnHostBridge(deps).notifications!;
    await expect(notifications.page(1, 0, "memory-only")).rejects.toThrow("通知");
    await expect(notifications.page()).rejects.toThrow("通知");
    expect(page).not.toHaveBeenCalled();
    await expect(notifications.page(1, 2, "notifications-only")).resolves.toEqual({ items: [], total: 0, unreadCount: 0 });
    expect(page).toHaveBeenCalledExactlyOnceWith(1, 2);
  });
});
