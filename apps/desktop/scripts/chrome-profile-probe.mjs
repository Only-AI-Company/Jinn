#!/usr/bin/env node
/**
 * Slice 0 probe: drives an isolated real Google Chrome profile with the pinned official
 * `@playwright/mcp` backend over its loopback CDP endpoint, proving which endpoint form and
 * which tools work before the runtime depends on them.
 *
 * Run from the repo root:
 *   node apps/desktop/scripts/chrome-profile-probe.mjs            # HTTP endpoint (default)
 *   node apps/desktop/scripts/chrome-profile-probe.mjs --ws       # ws:// browser endpoint
 *   JINN_CHROME_PATH=/path/to/chrome node apps/desktop/scripts/chrome-profile-probe.mjs
 *
 * Only a temporary profile directory is used; the user's own Chrome profile is never touched.
 * Prints a JSON report and exits non-zero if any required capability fails.
 */
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const req = createRequire(import.meta.url);
const { createConnection } = req("@playwright/mcp");
const scriptDir = dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(readFileSync(resolve(scriptDir, "../package.json"), "utf8"));
const mcpPackagePath = req.resolve("@playwright/mcp/package.json");
const mcpVersion = JSON.parse(readFileSync(mcpPackagePath, "utf8")).version;
const mcpRequire = createRequire(mcpPackagePath);
const playwrightCoreVersion = JSON.parse(readFileSync(mcpRequire.resolve("playwright-core/package.json"), "utf8")).version;

const useWs = process.argv.includes("--ws");
const chrome =
  process.env.JINN_CHROME_PATH?.trim() ||
  [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    join(homedir(), "Applications/Google Chrome.app/Contents/MacOS/Google Chrome"),
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
  ].find((candidate) => existsSync(candidate));
if (!chrome) {
  console.error("No Chrome binary found; set JINN_CHROME_PATH.");
  process.exit(1);
}

const root = mkdtempSync(join(tmpdir(), "jinn-chrome-probe-"));
const profileDir = join(root, "profile");
const outDir = join(root, "out");
mkdirSync(outDir, { recursive: true });

const report = {
  chrome,
  chromeVersion: null,
  playwrightMcp: mcpVersion,
  playwrightCore: playwrightCoreVersion,
  endpointMode: useWs ? "ws" : "http",
  cdpHttpUrl: null,
  browserWebSocketUrl: null,
  toolsRawCount: null,
  toolsSample: [],
  results: {},
  files: {},
  ok: false,
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const textOf = (reply) => {
  const result = reply?.result;
  if (result?.isError) {
    throw new Error((result.content ?? []).map((p) => p?.text ?? "").join("\n") || "tool error");
  }
  return (result?.content ?? []).map((p) => p?.text ?? "").join("\n");
};
const page = `<!doctype html><html><head><title>Slice0 Probe</title></head><body style="font-family:sans-serif">
<h1>Slice0 Probe</h1><button id="b" onclick="document.getElementById('out').textContent='CLICKED'">Press me</button><p id="out">idle</p></body></html>`;
const site = createServer((req2, res) => {
  if ((req2.url ?? "").split("?")[0] === "/probe") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(page);
    return;
  }
  res.writeHead(404);
  res.end();
});

async function connectMcp(endpoint) {
  const config = {
    browser: { cdpEndpoint: endpoint, cdpTimeout: 30_000 },
    capabilities: ["core", "vision", "pdf"],
    snapshot: { mode: "none" },
    codegen: "none",
    imageResponses: "allow",
    filePaths: "absolute",
    webmcp: false,
    allowUnrestrictedFileAccess: true,
    outputDir: outDir,
    timeouts: { action: 20_000, navigation: 45_000, settle: 500, idle: 0 },
    redactUrlParams: ["access_token", "token", "code", "id_token", "api_key", "key"],
  };
  const server = await createConnection(config);
  const pending = new Map();
  let nextId = 1;
  const transport = {
    async start() {},
    async close() {
      for (const call of pending.values()) call.reject(new Error("closed"));
      pending.clear();
    },
    async send(msg) {
      if (typeof msg.method === "string" && msg.id !== undefined && msg.id !== null) {
        transport.onmessage?.({
          jsonrpc: "2.0",
          id: msg.id,
          result: msg.method === "roots/list" ? { roots: [{ uri: `file://${outDir}`, name: "probe" }] } : {},
        });
        return;
      }
      if (msg.id !== undefined && msg.id !== null) {
        const call = pending.get(msg.id);
        if (call) {
          pending.delete(msg.id);
          call.resolve(msg);
        }
      }
    },
    onmessage: undefined,
  };
  await server.connect(transport);
  const rpc = (method, params, signal) =>
    new Promise((resolvePromise, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`timeout ${method}`));
      }, 60_000);
      const onAbort = () => {
        clearTimeout(timer);
        pending.delete(id);
        transport.onmessage?.({
          jsonrpc: "2.0",
          method: "notifications/cancelled",
          params: { requestId: String(id) },
        });
        reject(new Error("aborted"));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      pending.set(id, {
        resolve: (msg) => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          resolvePromise(msg);
        },
        reject: (error) => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          reject(error);
        },
      });
      transport.onmessage?.({ jsonrpc: "2.0", id, method, params });
    });
  const initialized = await rpc("initialize", {
    protocolVersion: "2024-11-05",
    capabilities: {},
    clientInfo: { name: "jinn-slice0-probe", version: pkg.version ?? "0" },
  });
  if (initialized.error) throw new Error(`initialize failed: ${JSON.stringify(initialized.error)}`);
  transport.onmessage?.({ jsonrpc: "2.0", method: "notifications/initialized" });
  return { server, rpc };
}

let chromeChild = null;
let mcp = null;
try {
  await new Promise((r) => site.listen(0, "127.0.0.1", r));
  const sitePort = site.address().port;
  const args = [
    `--user-data-dir=${profileDir}`,
    "--remote-debugging-port=0",
    "--headless=new",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-timer-throttling",
    "--disable-renderer-backgrounding",
    "--disable-backgrounding-occluded-windows",
    ...(process.env.JINN_CHROME_MOCK_KEYCHAIN === "1" ? ["--use-mock-keychain"] : []),
    "about:blank",
  ];
  chromeChild = spawn(chrome, args, { stdio: "ignore" });
  const portFile = join(profileDir, "DevToolsActivePort");
  const started = Date.now();
  while (!existsSync(portFile) && Date.now() - started < 15_000) await sleep(100);
  if (!existsSync(portFile)) throw new Error("DevToolsActivePort was not written");
  const port = Number(readFileSync(portFile, "utf8").trim().split(/\r?\n/u)[0]);
  if (!Number.isInteger(port) || port <= 0) throw new Error("DevToolsActivePort had no port");
  const cdpHttpUrl = `http://127.0.0.1:${port}`;
  report.cdpHttpUrl = cdpHttpUrl;
  const version = await (await fetch(`${cdpHttpUrl}/json/version`)).json();
  report.chromeVersion = version.Browser ?? null;
  report.browserWebSocketUrl = version.webSocketDebuggerUrl ?? null;
  const endpoint = useWs ? version.webSocketDebuggerUrl : cdpHttpUrl;
  if (!endpoint) throw new Error("Chrome printed no browser WebSocket URL");

  mcp = await connectMcp(endpoint);
  const toolsReply = await mcp.rpc("tools/list", {});
  const tools = toolsReply?.result?.tools ?? [];
  report.toolsRawCount = tools.length;
  report.toolsSample = tools.map((tool) => tool.name).slice(0, 10);

  await mcp.rpc("tools/call", { name: "browser_navigate", arguments: { url: `http://127.0.0.1:${sitePort}/probe` } });
  report.results.navigate = true;

  const snapshotText = textOf(await mcp.rpc("tools/call", { name: "browser_snapshot", arguments: {} }));
  report.results.snapshot = snapshotText.includes("Press me");
  const snapLine = snapshotText.split("\n").find((line) => line.includes("Press me") && /\[ref=[a-z0-9]+\]/iu.test(line));
  const ref = snapLine ? /\[ref=([a-z0-9]+)\]/iu.exec(snapLine)?.[1] : undefined;
  report.results.snapshotRef = Boolean(ref);

  const findText = textOf(await mcp.rpc("tools/call", { name: "browser_find", arguments: { text: "Press me" } }));
  report.results.find = findText.includes("Press me");

  if (ref) {
    await mcp.rpc("tools/call", { name: "browser_click", arguments: { element: "Press me", target: ref } });
    const afterClick = textOf(await mcp.rpc("tools/call", { name: "browser_snapshot", arguments: {} }));
    report.results.click = afterClick.includes("CLICKED");
  } else {
    report.results.click = false;
  }

  await mcp.rpc("tools/call", { name: "browser_evaluate", arguments: { function: "() => document.body.innerText" } });
  report.results.evaluate = true;

  const screenshotPath = join(outDir, "probe.png");
  await mcp.rpc("tools/call", { name: "browser_take_screenshot", arguments: { filename: screenshotPath, type: "png", scale: "css" } });
  report.results.screenshot = existsSync(screenshotPath) && statSync(screenshotPath).size > 0;
  report.files.screenshotBytes = existsSync(screenshotPath) ? statSync(screenshotPath).size : 0;

  const pdfPath = join(outDir, "probe.pdf");
  await mcp.rpc("tools/call", { name: "browser_pdf_save", arguments: { filename: pdfPath } });
  report.results.pdf = existsSync(pdfPath) && statSync(pdfPath).size > 0;
  report.files.pdfBytes = existsSync(pdfPath) ? statSync(pdfPath).size : 0;

  const tabsText = textOf(await mcp.rpc("tools/call", { name: "browser_tabs", arguments: { action: "list" } }));
  report.results.tabs = tabsText.includes("Slice0 Probe") || tabsText.includes("/probe");
  report.ok = Object.entries(report.results)
    .filter(([key]) => key !== "snapshotRef")
    .every(([, value]) => value === true);
} catch (error) {
  report.error = error instanceof Error ? error.message : String(error);
} finally {
  try { await mcp?.server?.close?.(); } catch { /* probe cleanup */ }
  try { chromeChild?.kill("SIGTERM"); } catch { /* probe cleanup */ }
  const stopped = Date.now();
  while (chromeChild && chromeChild.exitCode === null && chromeChild.signalCode === null && Date.now() - stopped < 2_000) await sleep(50);
  try { chromeChild?.kill("SIGKILL"); } catch { /* probe cleanup */ }
  site.close();
  try { rmSync(root, { recursive: true, force: true }); } catch { /* probe cleanup */ }
}

process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
process.exit(report.ok ? 0 : 1);
