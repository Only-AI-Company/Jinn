import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NativeBrowserTab } from "../src/main/browser/electronBrowserView";
import { DownloadLedger } from "../src/main/browser/browserDownloadLedger";
import { shapeToolReply, type ReplyContext } from "../src/main/browser/browserToolReceipts";
import { executeMcpWithReconnect } from "../src/main/browser/browserManagerOps";
import { PlaywrightMcpHost, type JsonRpcMessage } from "../src/main/browser/playwrightMcpServer";
import { BROWSER_MCP_CLIENT_TIMEOUT_SECONDS, PLAYWRIGHT_RPC_TIMEOUT_MS, sendBackendRpcAndAwait, type ActiveMcpBackend } from "../src/main/browser/playwrightMcpBackend";

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

const receipt = (n: number) => ({ fileName: `file-${n}.bin`, savePath: `/out/file-${n}.bin`, at: "2026-12-09T00:00:00.000Z" });

describe("Download ledger: nothing finished goes unreported", () => {
  it("reports the fifty-first download as surely as the first", async () => {
    const ledger = new DownloadLedger();
    const mark = ledger.mark();
    for (let n = 1; n <= 60; n += 1) {
      ledger.started(`/out/file-${n}.bin`, `file-${n}.bin`);
      ledger.finished(receipt(n), `/out/file-${n}.bin`);
    }
    const report = await ledger.since(mark);
    expect(report.finished).toHaveLength(60);
    expect(report.finished.at(-1)?.fileName).toBe("file-60.bin");
    // Reported once, they are not reported again.
    expect((await ledger.since(ledger.mark())).finished).toEqual([]);
  });

  it("lets go of what was reported, download after download", async () => {
    // What is kept for show (200) and at most one call yet to be told.
    const KEPT_PLUS_ONE_ROUND = 220;
    const ledger = new DownloadLedger(1);
    for (let round = 1; round <= 40; round += 1) {
      const mark = ledger.mark();
      for (let n = 1; n <= 10; n += 1) {
        ledger.started(`/out/r${round}-${n}.bin`, `r${round}-${n}.bin`);
        ledger.finished(receipt(n), `/out/r${round}-${n}.bin`);
      }
      expect((await ledger.since(mark)).finished).toHaveLength(10);
    }
    // Four hundred downloads later, what was already told is gone — not four hundred kept for good.
    expect((ledger as unknown as { finishedDownloads: unknown[] }).finishedDownloads.length).toBeLessThan(KEPT_PLUS_ONE_ROUND);
  });

  it("tells the next call of a download that finished between two calls", async () => {
    const ledger = new DownloadLedger(30);
    const firstMark = ledger.mark();
    ledger.started("/out/slow.bin", "slow.bin");
    // The first call gives up waiting: the download is still running.
    const first = await ledger.since(firstMark);
    expect(first.running).toEqual(["slow.bin"]);
    expect(first.finished).toEqual([]);

    // It ends while no call is running.
    ledger.finished(receipt(1), "/out/slow.bin");
    const second = await ledger.since(ledger.mark());
    expect(second.finished.map((d) => d.fileName)).toEqual(["file-1.bin"]);
    expect(second.running).toEqual([]);
  });

  it("waits a moment for a download that began under the call, and drops only what was reported", async () => {
    const ledger = new DownloadLedger();
    const mark = ledger.mark();
    ledger.started("/out/a.bin", "a.bin");
    const waiting = ledger.since(mark);
    setTimeout(() => ledger.finished(receipt(1), "/out/a.bin"), 20);
    expect((await waiting).finished).toHaveLength(1);

    for (let n = 100; n < 500; n += 1) ledger.finished(receipt(n), `/out/old-${n}.bin`);
    const all = await ledger.since(ledger.mark());
    expect(all.finished).toHaveLength(400);
  });
});

describe("Reconnect retry: only what reads is made twice", () => {
  const gone: JsonRpcMessage = {
    jsonrpc: "2.0",
    id: 1,
    result: { isError: true, content: [{ type: "text", text: "Browser has been closed" }] },
  };
  const run = async (mcpToolName: string, args: Record<string, unknown>): Promise<number> => {
    let calls = 0;
    await executeMcpWithReconnect({
      profile: { id: "p", name: "工作" } as never,
      cdpEndpoint: "http://127.0.0.1:1",
      mcpToolName,
      args,
      signal: new AbortController().signal,
      evictBackend: async () => undefined,
      execute: async () => { calls += 1; return gone; },
    });
    return calls;
  };

  it("repeats a snapshot, a listing of tabs and a navigation", async () => {
    expect(await run("browser_snapshot", {})).toBe(2);
    expect(await run("browser_tabs", { action: "list" })).toBe(2);
    expect(await run("browser_navigate", { url: "https://a.example" })).toBe(2);
  });

  it("does not repeat a script, or creating or closing a tab: the first attempt may have landed", async () => {
    expect(await run("browser_evaluate", { function: "() => fetch('/pay', {method:'POST'})" })).toBe(1);
    expect(await run("browser_tabs", { action: "new" })).toBe(1);
    expect(await run("browser_tabs", { action: "close" })).toBe(1);
    expect(await run("browser_click", { ref: "e3" })).toBe(1);
    expect(await run("browser_navigate", { url: "https://a.example/confirm", intent: "send" })).toBe(1);
    expect(await run("browser_navigate", { url: "https://a.example", intent: "read" })).toBe(2);
  });
});

describe("Stop reaches a browser call in flight", () => {
  it("ends the call the cancellation names, and no other", async () => {
    const outDir = mkdtempSync(join(tmpdir(), "jinn-pw-cancel-"));
    tempDirs.push(outDir);
    const host = new PlaywrightMcpHost("http://127.0.0.1:1", outDir, (_tool, _args, signal) =>
      new Promise<JsonRpcMessage>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new Error("browser call aborted")), { once: true });
      }),
    );
    try {
      const url = await host.start();
      const headers = { "content-type": "application/json", authorization: `Bearer ${(host as unknown as { authToken: string }).authToken}` };
      const post = (body: string, extra: Record<string, string> = {}) =>
        fetch(url, { method: "POST", headers: { ...headers, ...extra }, body }).then(async (res) => ({ status: res.status, body: await res.text(), session: res.headers.get("mcp-session-id") }));

      // A session is opened the way Pi opens one; its tools/call would start a backend that cannot be reached.
      const init = await post(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } }));
      expect(init.session).toBeTruthy();

      const call = post(JSON.stringify({ jsonrpc: "2.0", id: 41, method: "tools/call", params: { name: "browser_click", arguments: { ref: "e1" } } }), { "mcp-session-id": init.session ?? "" });
      const unrelated = post(JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 999 } }), { "mcp-session-id": init.session ?? "" });
      expect((await unrelated).status).toBe(202);

      const cancelled = post(JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 41 } }), { "mcp-session-id": init.session ?? "" });
      expect((await cancelled).status).toBe(202);

      const settled = await Promise.race([call, new Promise((resolve) => setTimeout(() => resolve("still pending"), 2_000))]);
      expect(settled).not.toBe("still pending");
      expect((settled as { body: string }).body).toContain("aborted");
    } finally {
      await host.close();
    }
  });
});

describe("A download still running is the result of the call that started it", () => {
  const PAGE = { tabId: "tab-1", profileId: "p", url: "https://example.com/report.csv", title: "Report", webContents: { isDestroyed: () => false, getURL: () => "https://example.com/report.csv", getTitle: () => "Report" } } as unknown as NativeBrowserTab;
  const ctx = (overrides: Partial<ReplyContext>): ReplyContext => ({ profile: { id: "p", name: "工作" }, tabs: [PAGE], activeTabId: "tab-1", tabSetChanged: false, crashes: [], downloads: [], downloadsInProgress: [], ...overrides });

  it("is not an error when the download takes longer than the call", () => {
    const own = "### Error\nError: Download is starting\nCall log:\n  - navigating to \"https://example.com/report.csv\"";
    const shaped = shapeToolReply("browser_navigate", { jsonrpc: "2.0", id: 7, result: { content: [{ type: "text", text: own }], isError: true } }, ctx({ downloadsInProgress: ["report.csv"] }));
    expect((shaped.result as { isError?: unknown }).isError).not.toBe(true);
    expect(JSON.stringify(shaped)).toContain("仍在下载");
  });
});

describe("Browser RPC deadline and cancellation", () => {
  it("notifies the backend using the original numeric id when the deadline expires", async () => {
    vi.useFakeTimers();
    try {
      const messages: JsonRpcMessage[] = [];
      const backend = {
        pending: new Map(), lastActiveAt: 0,
        transport: { onmessage: (message: JsonRpcMessage) => messages.push(message) },
      } as unknown as ActiveMcpBackend;
      const controller = new AbortController();
      const waiting = sendBackendRpcAndAwait(backend, { jsonrpc: "2.0", id: 42, method: "tools/call" }, controller.signal);
      const rejection = expect(waiting).rejects.toThrow("timed out");
      await vi.advanceTimersByTimeAsync(PLAYWRIGHT_RPC_TIMEOUT_MS);
      await rejection;
      expect(messages).toEqual([
        { jsonrpc: "2.0", id: 42, method: "tools/call" },
        { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 42 } },
      ]);
      expect(backend.pending.size).toBe(0);
      controller.abort();
      expect(messages).toHaveLength(2);
      expect(BROWSER_MCP_CLIENT_TIMEOUT_SECONDS * 1000).toBeGreaterThan(PLAYWRIGHT_RPC_TIMEOUT_MS);
    } finally { vi.useRealTimers(); }
  });

  it("propagates user cancellation with a matching string id and removes the timer", async () => {
    vi.useFakeTimers();
    try {
      const messages: JsonRpcMessage[] = [];
      const backend = {
        pending: new Map(), lastActiveAt: 0,
        transport: { onmessage: (message: JsonRpcMessage) => messages.push(message) },
      } as unknown as ActiveMcpBackend;
      const controller = new AbortController();
      const waiting = sendBackendRpcAndAwait(backend, { jsonrpc: "2.0", id: "abc", method: "tools/call" }, controller.signal);
      const rejection = expect(waiting).rejects.toThrow("已取消");
      controller.abort();
      await rejection;
      await vi.advanceTimersByTimeAsync(PLAYWRIGHT_RPC_TIMEOUT_MS);
      expect(messages.at(-1)).toEqual({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: "abc" } });
      expect(messages).toHaveLength(2);
      expect(backend.pending.size).toBe(0);
    } finally { vi.useRealTimers(); }
  });
});
