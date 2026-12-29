import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { McpClient, StreamableHttpTransport } from "@earendil-works/pi-mcp";
import { BrowserToolCalls } from "../src/main/browser/browserToolCalls";
import { profileArtifactDir } from "../src/main/browser/browserArtifacts";
import { BrowserControlGate } from "../src/main/browser/browserControlGate";
import { BrowserIdentityStore } from "../src/main/browser/browserIdentityStore";
import { BrowserRunMetricsRecorder } from "../src/main/browser/browserRunMetrics";
import { BrowserSessionContexts } from "../src/main/browser/browserSessionLock";
import { browserSessionKey, type BrowserToolRuntime } from "../src/main/browser/browserRuntime";
import { PlaywrightMcpHost, type PlaywrightToolExecute } from "../src/main/browser/playwrightMcpServer";
import { bindBuiltinBrowserSession } from "../src/main/pi/mcpConfigLoader";
import { bootLiveHost } from "./helpers/liveHost";
import { sseFinish, sseStart, sseText, sseToolCalls, toolResultTexts } from "./helpers/fakeModel";

function fixture(profileControlled?: (profileId: string) => boolean, exitNotice?: () => string | null) {
  const root = mkdtempSync(join(tmpdir(), "jinn-session-routing-"));
  const identityStore = new BrowserIdentityStore(root);
  const contexts = new BrowserSessionContexts();
  contexts.recordSwitch("thread-a", "default", true, "default");
  contexts.recordSwitch("thread-b", "anonymous", true, "default");
  const gate = new BrowserControlGate(profileControlled);
  const stopped: (string | undefined)[] = [];
  const runtime: BrowserToolRuntime = {
    kind: "chrome-profile",
    ensureProfile: async (profile) => ({ profileId: profile.id, cdpEndpoint: "http://127.0.0.1:1" }),
    listTabsForProfile: () => [],
    stopTabs: (_, threadId) => { stopped.push(threadId); },
    waitForCrashRecovery: async () => undefined,
    crashedTab: () => undefined,
    takeCrashOutcomes: () => [],
    markDrive: () => 0,
    drivenTabs: () => [],
    setActiveTool: () => undefined,
    evictProfile: async () => undefined,
    afterTool: async () => undefined,
    takeProcessExitNotice: exitNotice,
  };
  const metrics = new BrowserRunMetricsRecorder();
  const calls = new BrowserToolCalls({
    identityStore, runtime, controlGate: gate, sessionContexts: contexts,
    outputDir: root, profileOutputDir: (id) => profileArtifactDir(root, id), mcpHost: () => null,
    currentRouting: (threadId) => ({ activeProfileId: "default", activeTabId: null, threadId }),
    onProfileChanged: () => undefined, onActivity: () => undefined,
    metrics,
  });
  const dispatched: string[] = [];
  const execute: PlaywrightToolExecute = async (target) => {
    dispatched.push(target?.profileId ?? "none");
    return { jsonrpc: "2.0", result: { content: [{ type: "text", text: "ok" }] } };
  };
  const announce = (sessionId: string, threadId: string) => calls.begin({
    toolName: "mcp__browser__browser_snapshot", actionLabel: "Read", sessionId, threadId,
  });
  const invoke = (sessionId?: string) => calls.intercept("browser_snapshot", {}, new AbortController().signal, execute, sessionId);
  return { root, stopped, calls, gate, announce, invoke, dispatched, execute, metrics, dispose: () => { gate.dispose(); rmSync(root, { recursive: true, force: true }); } };
}

describe("browser request ownership", () => {
  it("marks a process exit during a call as unconfirmed, counts it, and does not replay the call", async () => {
    let notice: string | null = null;
    const f = fixture(undefined, () => { const current = notice; notice = null; return current; });
    try {
      await f.announce("session-a", "thread-a");
      const reply = await f.calls.intercept("browser_snapshot", {}, new AbortController().signal, async (target) => {
        const result = await f.execute(target);
        notice = "Chrome 进程意外退出";
        return result;
      }, "session-a");
      expect(reply.result).toMatchObject({ isError: true });
      expect(JSON.stringify(reply)).toContain("结果未经确认");
      expect(f.dispatched).toEqual(["default"]);
      expect(JSON.parse(f.metrics.takeJson("thread-a"))).toMatchObject({ crashes: 1, tools: { browser_snapshot: { calls: 1, errors: 1 } } });
      await f.announce("session-a", "thread-a");
      expect((await f.invoke("session-a")).result).not.toMatchObject({ isError: true });
    } finally { f.dispose(); }
  });

  it("re-reads an initially empty public-page snapshot once without repeating navigation", async () => {
    const f = fixture();
    let calls = 0;
    try {
      await f.announce("session-a", "thread-a");
      const reply = await f.calls.intercept("browser_snapshot", {}, new AbortController().signal, async () => {
        calls += 1;
        const tree = calls === 1 ? "" : "- heading Ready [ref=e3]";
        return { jsonrpc: "2.0", result: { content: [{ type: "text", text:
          "### Page\n- Page URL: https://example.com/\n### Snapshot\n```yaml\n" + tree + "\n```" }] } };
      }, "session-a");
      expect(calls).toBe(2);
      expect(JSON.stringify(reply)).toContain("heading Ready");
      expect(JSON.stringify(reply)).toContain("重新读取");
      expect(JSON.parse(f.metrics.takeJson("thread-a"))).toMatchObject({ repairs: 1, tools: { browser_snapshot: { calls: 1 } } });
    } finally { f.dispose(); }
  });

  it("routes reversed arrivals of identically named tools to their originating sessions", async () => {
    const f = fixture();
    try {
      await f.announce("session-a", "thread-a");
      await f.announce("session-b", "thread-b");
      await f.invoke("session-b");
      await f.invoke("session-a");
      expect(f.dispatched).toEqual(["anonymous", "default"]);
    } finally { f.dispose(); }
  });

  it("does not dispatch a missing, unknown or ambiguous session's request", async () => {
    const f = fixture();
    try {
      await f.announce("session-a", "thread-a");
      await f.announce("session-a", "thread-a");
      for (const session of [undefined, "session-b", "session-a"]) {
        const reply = await f.invoke(session);
        expect(reply.result).toMatchObject({ isError: true });
      }
      expect(f.dispatched).toEqual([]);
    } finally { f.dispose(); }
  });

  it("preserves session attribution and error receipts over actual MCP HTTP transport", async () => {
    const f = fixture();
    const host = new PlaywrightMcpHost("http://127.0.0.1:1", f.root, (name, args, signal, _forward, sessionId) =>
      f.calls.intercept(name, args, signal, f.execute, sessionId),
    );
    const clients: McpClient[] = [];
    try {
      await host.start();
      const original = { servers: [host.toPiMcpEntry()], errors: [] };
      async function connect(sessionId?: string): Promise<McpClient> {
        const config = sessionId ? bindBuiltinBrowserSession(original, sessionId) : original;
        const entry = config.servers[0]!;
        if (!("url" in entry.config)) throw new Error("Expected HTTP MCP");
        const client = new McpClient({ name: "routing-test", version: "1.0.0", connectTimeoutMs: 5000, requestTimeoutMs: 5000 });
        clients.push(client);
        await client.connect(new StreamableHttpTransport({ url: entry.config.url, headers: entry.config.headers, openGetStream: false }));
        return client;
      }
      const a = await connect("session-a");
      const b = await connect("session-b");
      const missing = await connect();
      await f.announce("session-a", "thread-a");
      await f.announce("session-b", "thread-b");
      expect((await missing.callTool("browser_snapshot", {})).isError).toBe(true);
      expect((await b.callTool("browser_snapshot", {})).isError).not.toBe(true);
      expect((await a.callTool("browser_snapshot", {})).isError).not.toBe(true);
      expect(f.dispatched).toEqual(["anonymous", "default"]);
    } finally {
      for (const client of clients) await client.close();
      await host.close();
      f.dispose();
    }
  });

  it("carries the originating Pi session from the native engine to the built-in MCP server", async () => {
    const f = fixture();
    const rig = await bootLiveHost();
    const seen: string[] = [];
    const host = new PlaywrightMcpHost("http://127.0.0.1:1", f.root, (_name, _args, _signal, _forward, sessionId) => {
      seen.push(sessionId ?? "missing");
      return Promise.resolve({ jsonrpc: "2.0", result: { content: [{ type: "text", text: "native-browser-receipt" }] } });
    });
    try {
      await host.start();
      rig.extensionManager.setBuiltinMcpProvider(({ enabledPackages }) =>
        enabledPackages.has("pi-ext-browser") ? [host.toPiMcpEntry()] : [],
      );
      await rig.extensionManager.reload({ probeMcp: true });
      rig.onRespond(({ res, index }) => {
        sseStart(res);
        if (index === 1) sseToolCalls(res, [["load-browser", "tool_search", { query: "mcp__browser__browser_snapshot" }]]);
        else if (index === 2) sseToolCalls(res, [["browser-native", "mcp__browser__browser_snapshot", {}]]);
        else sseText(res, "Done");
        sseFinish(res, index <= 2 ? "tool_calls" : "stop");
      });
      const thread = await rig.sessionHost.createThread({ title: "Browser session routing", workspacePath: f.root });
      await rig.sessionHost.sendMessage({ threadId: thread.id, text: "Inspect the page", model: rig.model });
      const sessionId = rig.sessionHost.builtSession(thread.id)?.sessionId;
      expect(sessionId).toBeTruthy();
      expect(seen).toEqual([sessionId]);
      expect(toolResultTexts(rig.requests.at(-1)!)).toContain("native-browser-receipt");
    } finally {
      await rig.close();
      await host.close();
      f.dispose();
    }
  });

  it("lets another identity work during handoff without releasing the waiting identity", async () => {
    const blocked = new Set(["default"]);
    const f = fixture((id) => blocked.has(id));
    const abort = new AbortController();
    let waiting: Promise<unknown> | undefined;
    try {
      f.gate.takeOver("tab-a");
      await f.announce("session-a", "thread-a");
      await f.announce("session-b", "thread-b");
      waiting = f.calls.intercept("browser_snapshot", {}, abort.signal, f.execute, "session-a");
      const other = f.calls.intercept("browser_snapshot", {}, abort.signal, f.execute, "session-b");
      void other.catch(() => undefined);
      // Give the allowed tool a bounded chance to dispatch; abort in finally even on failure.
      const deadline = Date.now() + 1000;
      while (f.dispatched.length === 0 && Date.now() < deadline) {
        await new Promise<void>((resolve) => setTimeout(resolve, 5));
      }
      expect(f.dispatched).toEqual(["anonymous"]);
      await other;
      blocked.delete("default");
      f.gate.handBack();
      await waiting;
      expect(f.dispatched).toEqual(["anonymous", "default"]);
    } finally {
      abort.abort();
      if (waiting) await waiting.catch(() => undefined);
      f.dispose();
    }
  });

  it("wakes only the released identity when another handoff remains", async () => {
    const blocked = new Set(["default", "anonymous"]);
    const f = fixture((id) => blocked.has(id));
    const abort = new AbortController();
    const pending: Promise<unknown>[] = [];
    try {
      f.gate.takeOver("tab-a");
      await f.announce("session-a", "thread-a");
      await f.announce("session-b", "thread-b");
      pending.push(f.calls.intercept("browser_snapshot", {}, abort.signal, f.execute, "session-a"));
      pending.push(f.calls.intercept("browser_snapshot", {}, abort.signal, f.execute, "session-b"));
      for (const call of pending) void call.catch(() => undefined);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(f.dispatched).toEqual([]);
      blocked.delete("anonymous");
      f.gate.refreshWaiters();
      await pending[1];
      expect(f.dispatched).toEqual(["anonymous"]);
      expect(f.gate.isUserInControl()).toBe(true);
      blocked.delete("default");
      f.gate.handBack();
      await pending[0];
      expect(f.dispatched).toEqual(["anonymous", "default"]);
    } finally {
      abort.abort();
      await Promise.allSettled(pending);
      f.dispose();
    }
  });

  it("keeps download receipts and same-named artifacts within their identity", async () => {
    const f = fixture();
    try {
      const scopeA = browserSessionKey("default", "thread-a");
      const scopeB = browserSessionKey("anonymous", "thread-b");
      const a = join(profileArtifactDir(f.root, scopeA), "report.csv");
      const b = join(profileArtifactDir(f.root, scopeB), "report.csv");
      writeFileSync(a, "A");
      writeFileSync(b, "B");
      for (const [id, path] of [[scopeA, a], [scopeB, b]] as const) {
        f.calls.downloadStarted(path, "report.csv", id);
        f.calls.downloadFinished({ fileName: "report.csv", savePath: path, at: new Date().toISOString() }, path, id);
      }
      await f.announce("session-a", "thread-a");
      await f.announce("session-b", "thread-b");
      const resultB = JSON.stringify(await f.invoke("session-b"));
      const resultA = JSON.stringify(await f.invoke("session-a"));
      expect(resultA).toContain(a);
      expect(resultA).not.toContain(b);
      expect(resultB).toContain(b);
      expect(resultB).not.toContain(a);
    } finally { f.dispose(); }
  });

  it("executes two identities concurrently but waits for global lifecycle operations", async () => {
    const f = fixture();
    const running: string[] = [];
    let releaseA!: () => void;
    const held = new Promise<void>((resolve) => { releaseA = resolve; });
    const abort = new AbortController();
    const pending: Promise<unknown>[] = [];
    try {
      const execute: PlaywrightToolExecute = async (target) => {
        running.push(target!.profileId);
        if (target!.profileId === "default") await held;
        return { jsonrpc: "2.0", result: { content: [{ type: "text", text: "ok" }] } };
      };
      await f.announce("session-a", "thread-a");
      await f.announce("session-b", "thread-b");
      pending.push(f.calls.intercept("browser_snapshot", {}, abort.signal, execute, "session-a"));
      pending.push(f.calls.intercept("browser_snapshot", {}, abort.signal, execute, "session-b"));
      for (const call of pending) void call.catch(() => undefined);
      const deadline = Date.now() + 1000;
      while (running.length < 2 && Date.now() < deadline) await new Promise<void>((resolve) => setTimeout(resolve, 5));
      expect(running.sort()).toEqual(["anonymous", "default"]);
      await pending[1];
      let lifecycleRan = false;
      const lifecycle = f.calls.exclusive(async () => { lifecycleRan = true; });
      pending.push(lifecycle);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(lifecycleRan).toBe(false);
      releaseA();
      await Promise.all(pending);
      expect(lifecycleRan).toBe(true);
    } finally {
      releaseA();
      abort.abort();
      await Promise.allSettled(pending);
      f.dispose();
    }
  });

  it("cancels only the calling conversation while another uses the same identity", async () => {
    const f = fixture();
    const abort = new AbortController();
    let enter!: () => void;
    let release!: () => void;
    const started = new Promise<void>(resolve => { enter = resolve; });
    const finished = new Promise<void>(resolve => { release = resolve; });
    try {
      await f.announce("session-a", "thread-a");
      await f.announce("session-c", "thread-c");
      const a = f.calls.intercept("browser_snapshot", {}, abort.signal, async (target, signal) => {
        enter();
        await finished;
        return f.execute(target, signal);
      }, "session-a");
      await started;
      const c = f.calls.intercept("browser_snapshot", {}, new AbortController().signal, async (target, signal) => {
        abort.abort();
        release();
        expect(signal?.aborted).toBe(false);
        return f.execute(target, signal);
      }, "session-c");
      await Promise.allSettled([a]);
      expect((await c).result).not.toMatchObject({ isError: true });
      expect(f.stopped).toEqual(["thread-a"]);
    } finally {
      release();
      f.dispose();
    }
  });

  it("closing all profiles aborts both active calls and prevents stale queued dispatch", async () => {
    const f = fixture();
    const entered: string[] = [];
    const aborted: string[] = [];
    const controller = new AbortController();
    const pending: Promise<unknown>[] = [];
    try {
      const execute: PlaywrightToolExecute = async (target, signal) => {
        const id = target!.profileId;
        entered.push(id);
        await new Promise<void>((resolve) => {
          const done = () => { aborted.push(id); resolve(); };
          if (signal?.aborted) done();
          else signal?.addEventListener("abort", done, { once: true });
        });
        throw new Error("Stopped");
      };
      await f.announce("session-a", "thread-a");
      await f.announce("session-b", "thread-b");
      pending.push(f.calls.intercept("browser_snapshot", {}, controller.signal, execute, "session-a"));
      pending.push(f.calls.intercept("browser_snapshot", {}, controller.signal, execute, "session-b"));
      for (const call of pending) void call.catch(() => undefined);
      const deadline = Date.now() + 1000;
      while (entered.length < 2 && Date.now() < deadline) await new Promise<void>((resolve) => setTimeout(resolve, 5));
      expect(entered).toHaveLength(2);
      await f.announce("queued-a", "thread-a");
      const queued = f.calls.intercept("browser_snapshot", {}, controller.signal, f.execute, "queued-a");
      pending.push(queued);
      let stopped = false;
      await f.calls.stopAll(async () => { stopped = true; });
      expect(stopped).toBe(true);
      expect(aborted.sort()).toEqual(["anonymous", "default"]);
      expect((await queued).result).toMatchObject({ isError: true });
      expect(f.dispatched).toEqual([]);
    } finally {
      controller.abort();
      await Promise.allSettled(pending);
      f.dispose();
    }
  });

  it("discards only the manually changed identity's queued calls on handback", async () => {
    const blocked = new Set(["default"]);
    const f = fixture((id) => blocked.has(id));
    const controller = new AbortController();
    try {
      f.gate.takeOver("tab-a");
      await f.announce("session-a", "thread-a");
      const queued = f.calls.intercept("browser_snapshot", {}, controller.signal, f.execute, "session-a");
      await f.announce("session-b", "thread-b");
      f.calls.invalidatePendingProfile("default");
      blocked.clear();
      f.gate.handBack();
      expect((await queued).result).toMatchObject({ isError: true });
      expect(JSON.stringify(await f.invoke("session-b"))).toContain("ok");
      expect(f.dispatched).toEqual(["anonymous"]);
    } finally { controller.abort(); f.dispose(); }
  });

  it("checks the exact authorization after a queued tool becomes runnable", async () => {
    const blocked = new Set(["default"]);
    const f = fixture((id) => blocked.has(id));
    let valid = true;
    const controller = new AbortController();
    try {
      f.calls.setDispatchGuard(async (intent) => intent.toolCallId === "approved-a" && valid);
      f.gate.takeOver("tab-a");
      await f.calls.begin({ toolName: "mcp__browser__browser_snapshot", actionLabel: "Read",
        threadId: "thread-a", sessionId: "session-a", toolCallId: "approved-a" });
      const queued = f.calls.intercept("browser_snapshot", {}, controller.signal, f.execute, "session-a");
      await new Promise<void>((resolve) => setImmediate(resolve));
      valid = false;
      blocked.clear();
      f.gate.handBack();
      expect((await queued).result).toMatchObject({ isError: true });
      expect(f.dispatched).toEqual([]);
    } finally { controller.abort(); f.dispose(); }
  });

  it("assigns distinct cleanup tokens during human control", async () => {
    const f = fixture();
    try {
      f.gate.takeOver("tab-a");
      const a = await f.announce("session-a", "thread-a");
      const b = await f.announce("session-b", "thread-b");
      expect(a).not.toBe(b);
      f.calls.end(b);
      f.gate.handBack();
      await f.invoke("session-a");
      expect(f.dispatched).toEqual(["default"]);
    } finally { f.dispose(); }
  });
});
