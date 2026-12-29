import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  browserMcpUrlViolation,
  isAllowedBrowserNavigationUrl,
} from "../src/main/browser/browserUrl";
import { PlaywrightMcpHost, type JsonRpcMessage } from "../src/main/browser/playwrightMcpServer";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("Browser MCP navigation URL policy", () => {
  it("allows only http/https and about:blank, rejecting file/data/javascript/chrome schemes", () => {
    expect(isAllowedBrowserNavigationUrl("https://example.com/a").ok).toBe(true);
    expect(isAllowedBrowserNavigationUrl("http://127.0.0.1:8080/x").ok).toBe(true);
    expect(isAllowedBrowserNavigationUrl("about:blank").ok).toBe(true);
    for (const blocked of [
      "file:///etc/passwd",
      "file:/etc/passwd",
      "data:text/html,<h1>x</h1>",
      "javascript:alert(1)",
      "chrome://settings",
      "devtools://devtools/bundled/inspector.html",
      "example.com",
    ]) {
      expect(isAllowedBrowserNavigationUrl(blocked).ok, blocked).toBe(false);
    }
  });

  it("checks navigate and tabs URLs and leaves non-URL arguments alone", () => {
    expect(browserMcpUrlViolation("browser_navigate", { url: "file:///etc/passwd" })).toContain("file:");
    expect(browserMcpUrlViolation("browser_tabs", { action: "new", url: "file:///tmp/secret.txt" })).toContain("file:");
    expect(browserMcpUrlViolation("browser_navigate", { url: "https://example.com" })).toBeNull();
    expect(browserMcpUrlViolation("browser_tabs", { action: "new" })).toBeNull();
    expect(browserMcpUrlViolation("browser_snapshot", {})).toBeNull();
  });

  it("blocks a file:// navigation before the tool interceptor or Playwright can see it", async () => {
    const outDir = mkdtempSync(join(tmpdir(), "jinn-url-policy-"));
    dirs.push(outDir);
    let called = 0;
    const host = new PlaywrightMcpHost("", outDir, (_tool, _args, _signal, execute): Promise<JsonRpcMessage> => {
      called += 1;
      return execute();
    });
    const url = await host.start();
    try {
      const config = host.toPiMcpEntry().config as { readonly url?: string; readonly headers?: Record<string, string> };
      expect(config.url).toBe(url);
      const headers = {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(config.headers ?? {}),
      };
      const init = await fetch(config.url ?? "", {
        method: "POST",
        headers,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1.0" } },
        }),
      });
      const sessionId = init.headers.get("mcp-session-id");
      expect(sessionId).toBeTruthy();

      const call = async (name: string, args: Record<string, unknown>) => {
        const res = await fetch(config.url ?? "", {
          method: "POST",
          headers: { ...headers, "mcp-session-id": sessionId ?? "" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: args } }),
        });
        return (await res.json()) as { readonly result?: { readonly isError?: boolean; readonly content?: Array<{ readonly text?: string }> } };
      };

      const nav = await call("browser_navigate", { url: "file:///etc/passwd" });
      expect(nav.result?.isError).toBe(true);
      expect(nav.result?.content?.[0]?.text).toContain("file:");

      const tabs = await call("browser_tabs", { action: "new", url: "data:text/html,hi" });
      expect(tabs.result?.isError).toBe(true);
      expect(tabs.result?.content?.[0]?.text).toContain("data:");
      expect(called).toBe(0);
    } finally {
      await host.close();
    }
  });
});
