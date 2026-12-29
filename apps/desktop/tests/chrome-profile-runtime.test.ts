import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { chromium } from "playwright";
import { ChromeProfileManager } from "../src/main/browser/chromeProfileManager";
import { ChromeProfileRuntime } from "../src/main/browser/chromeBrowserRuntime";
import { chromeExecutableCandidates } from "../src/main/browser/chromePath";
import { PlaywrightMcpHost } from "../src/main/browser/playwrightMcpServer";
import { McpClient, StreamableHttpTransport } from "@earendil-works/pi-mcp";
import { profileArtifactDir } from "../src/main/browser/browserArtifacts";
import { bindBuiltinBrowserSession } from "../src/main/pi/mcpConfigLoader";
import type { BrowserProfileView } from "../src/shared/browser";
import {
  closePlaywrightMcpBackend,
  createPlaywrightMcpBackend,
  loadPlaywrightCreateConnection,
  sendBackendRpcAndAwait,
  type ActiveMcpBackend,
  type McpServerTransport,
} from "../src/main/browser/playwrightMcpBackend";

const realChrome = chromeExecutableCandidates().find((candidate) => existsSync(candidate));

const roots: string[] = [];
const cleanups: Array<() => Promise<void>> = [];

async function startSite(): Promise<{ readonly server: Server; readonly baseUrl: string }> {
  const server = createServer((req, res) => {
    const pathname = (req.url ?? "").split("?")[0];
    if (pathname === "/page") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><title>Runtime Probe</title><h1>Runtime Probe</h1><button id="b" onclick="document.getElementById('out').textContent='CLICKED'">Press me</button><p id="out">idle</p>`);
      return;
    }
    if (pathname === "/page2") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><title>Second Page</title><h1>Second Page</h1>`);
      return;
    }
    if (pathname === "/manual") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><title>Manual input</title><input aria-label="Draft" style="position:fixed;top:10px;left:10px;width:300px;height:40px"><button style="position:fixed;top:70px;left:10px;width:140px;height:35px" onclick="document.title='Manual clicked'">Apply</button>`);
      return;
    }
    if (pathname === "/download") {
      res.writeHead(200, {
        "content-type": "text/plain; charset=utf-8",
        "content-disposition": 'attachment; filename="report-probe.txt"',
      });
      res.end("hello from chrome download\n");
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return { server, baseUrl: `http://127.0.0.1:${port}` };
}

function profile(): BrowserProfileView {
  const ts = new Date().toISOString();
  return { id: "personal", name: "Personal", mode: "isolated-partition", createdAt: ts, updatedAt: ts };
}

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => undefined);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe.skipIf(!realChrome)("ChromeProfileRuntime with installed Google Chrome", () => {
  it("seeds both contexts from the signed-in identity without sharing later writes or page lifetime", async () => {
    const root = mkdtempSync(join(tmpdir(), "jinn-login-seed-"));
    roots.push(root);
    const manager = new ChromeProfileManager({ userDataDir: root, chromePath: realChrome });
    const runtime = new ChromeProfileRuntime({ profileManager: manager, outputDir: () => join(root, "out") });
    cleanups.push(() => runtime.disposeAll());
    const { cdpHttpUrl } = await runtime.ensureHeadless(profile());
    const connection = await chromium.connectOverCDP(cdpHttpUrl, { noDefaults: true });
    const source = connection.contexts()[0]!;
    const url = "https://example.test/";
    await source.addCookies([{ name: "test-login", value: "seed", httpOnly: true, url }]);
    const [a, b] = await Promise.all(["a", "b"].map(id => runtime.conversations.ensure("personal", cdpHttpUrl, id)));
    expect((await a!.cookies(url))[0]?.value).toBe("seed");
    await a!.clearCookies();
    expect((await b!.cookies(url))[0]?.value).toBe("seed");
    expect((await source.cookies(url))[0]?.value).toBe("seed");
    const other = await b!.newPage();
    await runtime.conversations.release("a");
    expect(other.isClosed()).toBe(false);
    await connection.close();
  });

  it("keeps an agent-owned blank target when a manual tab opens", async () => {
    const userData = mkdtempSync(join(tmpdir(), "jinn-owned-blank-"));
    roots.push(userData);
    const manager = new ChromeProfileManager({ userDataDir: userData, chromePath: realChrome });
    const runtime = new ChromeProfileRuntime({
      profileManager: manager, outputDir: () => join(userData, "out"), canReuseBlank: () => false,
    });
    cleanups.push(() => runtime.disposeAll());
    await runtime.ensureHeadless(profile());
    const blankId = runtime.listTabsForProfile("personal")[0]!.tabId;
    await runtime.openTab("personal", "tab-browser-manual");
    expect(runtime.listTabsForProfile("personal").map(tab => tab.tabId)).toContain(blankId);
  });

  it("runs headless Chrome, drives Playwright MCP over its CDP endpoint, and opens/closes tabs", async () => {
    const userData = mkdtempSync(join(tmpdir(), "jinn-chrome-runtime-"));
    roots.push(userData);
    const outDir = join(userData, "out");
    mkdirSync(outDir, { recursive: true });
    const site = await startSite();
    cleanups.push(async () => { await new Promise<void>((resolve) => site.server.close(() => resolve())); });
    const manager = new ChromeProfileManager({ userDataDir: userData, chromePath: realChrome });
    const runtime = new ChromeProfileRuntime({ profileManager: manager, outputDir: () => outDir });
    cleanups.push(async () => { await runtime.disposeAll(); });

    const ensured = await runtime.ensureHeadless(profile());
    expect(ensured.cdpHttpUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/u);
    expect(existsSync(join(userData, "jinn", "chrome-profiles", "personal"))).toBe(true);
    const version = await fetch(`${ensured.cdpHttpUrl}/json/version`);
    expect(version.ok).toBe(true);
    expect(runtime.currentMode("personal")).toBe("headless");

    // Playwright MCP driving real Chrome through the same backend used by the app.
    let backend: ActiveMcpBackend | null = null;
    try {
      backend = await createPlaywrightMcpBackend(loadPlaywrightCreateConnection(), "personal", ensured.cdpHttpUrl, outDir);
      const signal = new AbortController().signal;
      const initialize = await sendBackendRpcAndAwait(
        backend,
        {
          jsonrpc: "2.0",
          id: backend.nextInternalId++,
          method: "initialize",
          params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1.0" } },
        },
        signal,
      );
      expect(initialize.error).toBeUndefined();
      const transport: McpServerTransport = backend.transport;
      transport.onmessage?.({ jsonrpc: "2.0", method: "notifications/initialized" });
      const reply = await sendBackendRpcAndAwait(
        backend,
        {
          jsonrpc: "2.0",
          id: backend.nextInternalId++,
          method: "tools/call",
          params: { name: "browser_navigate", arguments: { url: `${site.baseUrl}/page` } },
        },
        signal,
      );
      const text = ((reply.result as { readonly content?: ReadonlyArray<{ readonly text?: string }> })?.content ?? [])
        .map((part) => part.text ?? "")
        .join("\n");
      expect(text).toContain("Runtime Probe");
      await runtime.refreshTabs("personal", true);
      const tabs = runtime.listTabsForProfile("personal");
      expect(tabs.some((tab) => tab.url.includes("/page"))).toBe(true);
    } finally {
      if (backend) await closePlaywrightMcpBackend(backend);
    }

    await runtime.openTab("personal", "work-tab", `${site.baseUrl}/page?tab=2`);
    const opened = runtime.listTabsForProfile("personal").find((tab) => tab.tabId === "work-tab");
    expect(opened).toBeDefined();
    expect(opened?.url).toContain("/page?tab=2");
    await runtime.closeTab("personal", "work-tab");
    expect(runtime.hasTab("personal", "work-tab")).toBe(false);

    await runtime.stopProfile("personal");
    expect(manager.isRunning("personal")).toBe(false);
    expect(existsSync(join(userData, "jinn", "chrome-profiles", "personal", "DevToolsActivePort"))).toBe(false);
  }, 60_000);

  it("boots PlaywrightMcpHost with no default endpoint and routes each tool call to the identity's Chrome", async () => {
    const userData = mkdtempSync(join(tmpdir(), "jinn-chrome-host-"));
    roots.push(userData);
    const outDir = join(userData, "out");
    mkdirSync(outDir, { recursive: true });
    const site = await startSite();
    cleanups.push(async () => { await new Promise<void>((resolve) => site.server.close(() => resolve())); });
    const manager = new ChromeProfileManager({ userDataDir: userData, chromePath: realChrome });
    const runtime = new ChromeProfileRuntime({ profileManager: manager, outputDir: () => outDir });
    cleanups.push(async () => { await runtime.disposeAll(); });
    const ensured = await runtime.ensureHeadless(profile());

    const host = new PlaywrightMcpHost("", outDir, (toolName, _args, signal, execute) => {
      // Same contract as BrowserToolCalls: the host's default session has no browser; every actual
      // tool call is routed to the identity's own Chrome CDP endpoint.
      if (toolName.startsWith("browser_")) {
        return execute({ profileId: "personal", cdpEndpoint: ensured.cdpHttpUrl }, signal);
      }
      return execute();
    });
    await host.start();
    cleanups.push(async () => { await host.close(); });
    const entry = host.toPiMcpEntry();
    const config = entry.config as { readonly url?: string; readonly headers?: Readonly<Record<string, string>> };
    expect(config.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/u);
    let sessionId = "";
    const rpc = async (body: Record<string, unknown>, expectOk = true): Promise<Record<string, unknown>> => {
      const headers: Record<string, string> = {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(config.headers ?? {}),
        ...(sessionId ? { "mcp-session-id": sessionId } : {}),
      };
      const res = await fetch(config.url ?? "", { method: "POST", headers, body: JSON.stringify(body) });
      if (res.headers.get("mcp-session-id")) sessionId = res.headers.get("mcp-session-id") ?? sessionId;
      if (expectOk) expect(res.status).toBe(200);
      else expect(res.status).toBe(202);
      const text = await res.text();
      return text ? (JSON.parse(text) as Record<string, unknown>) : {};
    };

    const initialized = await rpc({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1.0" } },
    });
    expect(initialized.error).toBeUndefined();
    await rpc({ jsonrpc: "2.0", method: "notifications/initialized" }, false);

    const listed = await rpc({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    const tools = (listed.result as { readonly tools?: ReadonlyArray<{ readonly name?: string }> } | undefined)?.tools ?? [];
    const names = tools.map((tool) => tool.name ?? "");
    expect(names).toContain("browser_navigate");
    expect(names).toContain("browser_snapshot");
    expect(names).not.toContain("browser_run_code_unsafe");
    expect(names).not.toContain("browser_close");

    const navigated = await rpc({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "browser_navigate", arguments: { url: `${site.baseUrl}/page?viaHost=1` } },
    });
    const navResult = navigated.result as { readonly isError?: boolean; readonly content?: ReadonlyArray<{ readonly text?: string }> } | undefined;
    expect(navResult?.isError).not.toBe(true);
    expect((navResult?.content ?? []).map((part) => part.text ?? "").join("\n")).toContain("Runtime Probe");

    const snapshot = await rpc({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "browser_snapshot", arguments: {} },
    });
    const snapResult = snapshot.result as { readonly isError?: boolean; readonly content?: ReadonlyArray<{ readonly text?: string }> } | undefined;
    expect(snapResult?.isError).not.toBe(true);
    expect((snapResult?.content ?? []).map((part) => part.text ?? "").join("\n")).toContain("Press me");

    // Closing the MCP connection must not close the Chrome process that the host owns.
    await host.evictProfileBackend("personal");
    expect(runtime.getCdpHttpUrl("personal")).toBe(ensured.cdpHttpUrl);
    const afterEviction = await rpc({
      jsonrpc: "2.0", id: 5, method: "tools/call",
      params: { name: "browser_snapshot", arguments: {} },
    });
    const afterResult = afterEviction.result as { readonly isError?: boolean; readonly content?: ReadonlyArray<{ readonly text?: string }> } | undefined;
    expect(afterResult?.isError).not.toBe(true);
    expect((afterResult?.content ?? []).map((part) => part.text ?? "").join("\n")).toContain("Press me");
    expect(runtime.getCdpHttpUrl("personal")).toBe(ensured.cdpHttpUrl);
  }, 60_000);

  it("tracks canGoBack/canGoForward across same-host navigations and emits download ledger callbacks", async () => {
    const userData = mkdtempSync(join(tmpdir(), "jinn-chrome-nav-dl-"));
    roots.push(userData);
    const outDir = join(userData, "out");
    mkdirSync(outDir, { recursive: true });
    const site = await startSite();
    cleanups.push(async () => { await new Promise<void>((resolve) => site.server.close(() => resolve())); });
    const started: string[] = [];
    const finished: Array<{ readonly fileName: string; readonly savePath: string }> = [];
    const manager = new ChromeProfileManager({ userDataDir: userData, chromePath: realChrome });
    const runtime = new ChromeProfileRuntime({
      profileManager: manager,
      outputDir: () => outDir,
      onDownloadStarted: (fileName) => { started.push(fileName); },
      onDownloadFinished: (receipt) => { if (receipt) finished.push(receipt); },
    });
    cleanups.push(async () => { await runtime.disposeAll(); });

    await runtime.ensureHeadless(profile());
    await runtime.openTab("personal", "nav-tab", `${site.baseUrl}/page`);
    await runtime.navigateTab("personal", "nav-tab", `${site.baseUrl}/page2`);
    const afterSecond = runtime.targetForTab("personal", "nav-tab");
    expect(afterSecond?.url).toContain("/page2");
    expect(afterSecond?.canGoBack).toBe(true);
    expect(afterSecond?.canGoForward).toBe(false);

    await runtime.goBack("personal", "nav-tab");
    const afterBack = runtime.targetForTab("personal", "nav-tab");
    expect(afterBack?.url).toContain("/page");
    expect(afterBack?.canGoForward).toBe(true);

    await runtime.goForward("personal", "nav-tab");
    expect(runtime.targetForTab("personal", "nav-tab")?.url).toContain("/page2");

    // Trigger a real download and verify CDP Browser.downloadWillBegin / downloadProgress callbacks.
    await runtime.navigateTab("personal", "nav-tab", `${site.baseUrl}/download`).catch(() => undefined);
    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline && finished.length === 0) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(started).toContain("report-probe.txt");
    expect(finished.length).toBeGreaterThan(0);
    expect(finished[0]?.fileName).toBe("report-probe.txt");
    expect(existsSync(finished[0]?.savePath ?? "")).toBe(true);
  }, 60_000);

  it("isolates real Chrome profiles and same-named MCP output during simultaneous operations", async () => {
    const root = mkdtempSync(join(tmpdir(), "jinn-chrome-parallel-"));
    roots.push(root);
    const out = join(root, "out");
    const outputFor = (id: string) => profileArtifactDir(out, id);
    const site = await startSite();
    cleanups.push(async () => { await new Promise<void>((resolve) => site.server.close(() => resolve())); });
    const manager = new ChromeProfileManager({ userDataDir: root, chromePath: realChrome });
    const runtime = new ChromeProfileRuntime({ profileManager: manager, outputDir: outputFor });
    cleanups.push(async () => { await runtime.disposeAll(); });
    const a = profile();
    const b = { ...a, id: "business", name: "Business" };
    const endpoints = new Map<string, string>();
    for (const p of [a, b]) endpoints.set(p.id, (await runtime.ensureHeadless(p)).cdpHttpUrl);
    const host = new PlaywrightMcpHost("", out, (_name, _args, signal, execute, session) => {
      const endpoint = session && endpoints.get(session);
      if (!endpoint || !session) throw new Error("Missing profile");
      return execute({ profileId: session, cdpEndpoint: endpoint }, signal);
    }, outputFor);
    await host.start();
    cleanups.push(async () => { await host.close(); });
    async function connect(id: string): Promise<McpClient> {
      const cfg = bindBuiltinBrowserSession({ servers: [host.toPiMcpEntry()], errors: [] }, id).servers[0]!.config;
      if (!("url" in cfg)) throw new Error("Expected HTTP");
      const client = new McpClient({ name: "parallel", version: "1", connectTimeoutMs: 5000, requestTimeoutMs: 20000 });
      cleanups.push(async () => { await client.close(); });
      await client.connect(new StreamableHttpTransport({ url: cfg.url, headers: cfg.headers, openGetStream: false }));
      return client;
    }
    const ca = await connect(a.id);
    const cb = await connect(b.id);
    const nav = await Promise.all([
      ca.callTool("browser_navigate", { url: site.baseUrl + "/page" }),
      cb.callTool("browser_navigate", { url: site.baseUrl + "/page2" }),
    ]);
    expect(JSON.stringify(nav[0])).toContain("Runtime Probe");
    expect(JSON.stringify(nav[1])).toContain("Second Page");
    const saves = await Promise.all([
      ca.callTool("browser_snapshot", { filename: "snapshot.md" }),
      cb.callTool("browser_snapshot", { filename: "snapshot.md" }),
    ]);
    expect(saves.every((reply) => !reply.isError)).toBe(true);
    expect(readFileSync(join(outputFor(a.id), "snapshot.md"), "utf8")).toContain("Runtime Probe");
    expect(readFileSync(join(outputFor(b.id), "snapshot.md"), "utf8")).toContain("Second Page");
  }, 60_000);

  it("captures the actual viewport and enters text/clicks inside the same real Chrome target", async () => {
    const root = mkdtempSync(join(tmpdir(), "jinn-chrome-manual-"));
    roots.push(root);
    const site = await startSite();
    cleanups.push(async () => { await new Promise<void>((resolve) => site.server.close(() => resolve())); });
    const manager = new ChromeProfileManager({ userDataDir: root, chromePath: realChrome });
    const runtime = new ChromeProfileRuntime({ profileManager: manager, outputDir: () => join(root, "out") });
    cleanups.push(async () => { await runtime.disposeAll(); });
    const p = profile();
    const { cdpHttpUrl } = await runtime.ensureHeadless(p);
    await runtime.openTab(p.id, "manual-tab", site.baseUrl + "/manual");
    const initial = runtime.targetForTab(p.id, "manual-tab")!;
    const frame = await runtime.capturePreview(p.id, "manual-tab");
    expect(frame.dataUrl).toMatch(/^data:image\/jpeg;base64,\/9j\//u);
    expect(frame.width).toBeGreaterThan(300);
    expect(frame.height).toBeGreaterThan(100);
    await expect(runtime.capturePreview("another", "manual-tab")).rejects.toThrow();
    await runtime.manualInput(p.id, "manual-tab", { type: "click", x: 40 / frame.width, y: 30 / frame.height });
    await runtime.manualInput(p.id, "manual-tab", { type: "text", text: "preserved draft!" });
    await runtime.manualInput(p.id, "manual-tab", { type: "key", key: "Backspace", code: "Backspace", keyCode: 8, modifiers: 0 });
    await runtime.manualInput(p.id, "manual-tab", { type: "click", x: 60 / frame.width, y: 85 / frame.height });
    await runtime.refreshTabs(p.id, true);
    expect(runtime.targetForTab(p.id, "manual-tab")?.title).toBe("Manual clicked");
    expect(runtime.targetForTab(p.id, "manual-tab")?.targetId).toBe(initial.targetId);
    expect(runtime.getCdpHttpUrl(p.id)).toBe(cdpHttpUrl);
    const host = new PlaywrightMcpHost("", join(root, "out"), (_name, _args, signal, execute) =>
      execute({ profileId: p.id, cdpEndpoint: cdpHttpUrl }, signal));
    await host.start();
    cleanups.push(async () => { await host.close(); });
    const cfg = host.toPiMcpEntry().config;
    if (!("url" in cfg)) throw new Error("Expected HTTP");
    const client = new McpClient({ name: "manual", version: "1", connectTimeoutMs: 5000, requestTimeoutMs: 20000 });
    cleanups.push(async () => { await client.close(); });
    await client.connect(new StreamableHttpTransport({ url: cfg.url, headers: cfg.headers, openGetStream: false }));
    const snapshot = await client.callTool("browser_snapshot", {});
    expect(JSON.stringify(snapshot)).toContain("preserved draft");
    expect(JSON.stringify(snapshot)).not.toContain("preserved draft!");
  }, 60_000);

  it("reports a failed navigation instead of treating a refused connection as success", async () => {
    const userData = mkdtempSync(join(tmpdir(), "jinn-chrome-navfail-"));
    roots.push(userData);
    const outDir = join(userData, "out");
    mkdirSync(outDir, { recursive: true });
    const closed = createServer();
    await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
    const port = (closed.address() as AddressInfo).port;
    await new Promise<void>((resolve) => closed.close(() => resolve()));
    const manager = new ChromeProfileManager({ userDataDir: userData, chromePath: realChrome });
    const runtime = new ChromeProfileRuntime({ profileManager: manager, outputDir: () => outDir });
    cleanups.push(async () => { await runtime.disposeAll(); });

    await runtime.ensureHeadless(profile());
    await expect(runtime.openTab("personal", "bad-tab", `http://127.0.0.1:${port}/nope`)).rejects.toThrow(
      /网页没有打开|ERR_CONNECTION_REFUSED/u,
    );
    expect(runtime.targetForTab("personal", "bad-tab")?.lastLoadError).toBeTruthy();
  }, 60_000);
});
