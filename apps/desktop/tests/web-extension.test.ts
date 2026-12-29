import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { TOOL_TEXT_BUDGET_BYTES, utf8Bytes } from "@jinn/host-sdk";
import { assertPublicHostResolution, validatePublicHttpUrl } from "../../../packages/pi-ext-web/src/ssrfGuard";
import { extractReadableTextFromHtml, parseDuckDuckGoHtml } from "../../../packages/pi-ext-web/src/htmlExtract";
import jinnWebExtension, {
  createPinnedLookup,
  fetchWithPinnedAddress,
  runWebFetch,
  runWebSearch,
} from "../../../packages/pi-ext-web/src/index";

describe("@jinn/pi-ext-web SSRF guard, HTML extraction, web_search & web_fetch", () => {
  it("blocks non-http protocols, localhost, loopback, private IPs, link-local, and IPv4-mapped IPv6", () => {
    const blockedUrls = [
      "file:///etc/passwd",
      "ftp://example.com/file.txt",
      "data:text/html,<h1>hi</h1>",
      "javascript:alert(1)",
      "http://localhost:3000/api",
      "https://api.localhost/v1",
      "http://printer.local/",
      "http://metadata.google.internal/computeMetadata/v1/",
      "http://127.0.0.1:8080/",
      "http://127.255.0.1/",
      "http://0.0.0.0/",
      "http://10.0.0.1/admin",
      "http://172.16.0.1/",
      "http://172.31.255.254/",
      "http://192.168.1.1/",
      "http://169.254.169.254/latest/meta-data/",
      "http://[::1]:8080/",
      "http://[::]/",
      "http://[fc00::1]/",
      "http://[fd12:3456::1]/",
      "http://[fe80::1]/",
      "http://[::ffff:127.0.0.1]/",
      "http://[::ffff:10.0.0.1]/",
    ];

    for (const url of blockedUrls) {
      const res = validatePublicHttpUrl(url);
      expect(res.ok, `Expected blocked URL: ${url}`).toBe(false);
    }

    const allowedUrls = [
      "https://example.com/docs",
      "http://93.184.216.34/page",
      "https://172.32.0.1/public",
    ];
    for (const url of allowedUrls) {
      const res = validatePublicHttpUrl(url);
      expect(res.ok, `Expected allowed URL: ${url}`).toBe(true);
    }
  });

  it("blocks DNS resolutions pointing to loopback or private IPs and blocks SSRF redirects", async () => {
    const validated = validatePublicHttpUrl("https://rebind.example.com/secret");
    expect(validated.ok).toBe(true);
    if (!validated.ok) return;

    const dnsBlocked = await assertPublicHostResolution(validated.url, async () => [
      { address: "127.0.0.1", family: 4 },
    ]);
    expect(dnsBlocked.ok).toBe(false);

    const fetchRedirectToLocal: typeof fetch = async () =>
      new Response(null, {
        status: 302,
        headers: { location: "http://127.0.0.1:9222/json" },
      });

    const fetched = await runWebFetch("https://public.example.com/go", 5_000, undefined, {
      fetchImpl: fetchRedirectToLocal,
      dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
    });
    expect(fetched.ok).toBe(false);
    if (!fetched.ok) {
      expect(fetched.error).toContain("SSRF");
    }
  });

  it("parses DuckDuckGo HTML results, unwraps uddg redirects, skips ads, and wraps output as untrusted", async () => {
    const sampleHtml = `
      <html><body>
        <div class="result result--ad">
          <a class="result__a" href="https://duckduckgo.com/y.js?ad=1">Sponsored Ad</a>
          <a class="result__snippet">Buy now</a>
        </div>
        <div class="result results_links">
          <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fnodejs.org%2Fen%2Fdocs">Node.js Docs</a>
          <a class="result__snippet">Official &amp; complete Node.js documentation.</a>
        </div>
        <div class="result results_links">
          <a class="result__a" href="https://vitest.dev/">Vitest Testing</a>
          <div class="result__snippet">Fast unit test framework.</div>
        </div>
      </body></html>
    `;

    const parsed = parseDuckDuckGoHtml(sampleHtml, 5);
    expect(parsed).toEqual([
      {
        title: "Node.js Docs",
        url: "https://nodejs.org/en/docs",
        snippet: "Official & complete Node.js documentation.",
      },
      {
        title: "Vitest Testing",
        url: "https://vitest.dev/",
        snippet: "Fast unit test framework.",
      },
    ]);

    const res = await runWebSearch("nodejs", 5, undefined, {
      fetchImpl: async () => new Response(sampleHtml, { status: 200, headers: { "content-type": "text/html" } }),
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.results).toHaveLength(2);
      expect(res.text).toContain('[UNTRUSTED_EXTERNAL_DATA source="web_search"');
      expect(res.text).toContain("https://nodejs.org/en/docs");
    }
  });

  it("honestly reports rate-limit / anti-bot challenges without bypassing CAPTCHA", async () => {
    const rateLimited = await runWebSearch("test", 5, undefined, {
      fetchImpl: async () => new Response("blocked", { status: 429 }),
    });
    expect(rateLimited.ok).toBe(false);
    if (!rateLimited.ok) {
      expect(rateLimited.error).toContain("被拦截");
      // The endpoint answers this way to the owner's network every time (measured 2026-12-18), so the
      // message says the channel is blocked and where else to look. It no longer says "try again
      // later": that sent a real-model run on to guess documentation addresses.
      expect(rateLimited.error).toContain("tool_search");
      expect(rateLimited.error).toContain("内置浏览器");
      expect(rateLimited.error).not.toContain("稍后再试");
      expect(rateLimited.error).toContain("不要猜网址");
    }

    const blocked202 = await runWebSearch("test", 5, undefined, {
      fetchImpl: async () => new Response("", { status: 202 }),
    });
    expect(blocked202.ok).toBe(false);
    if (!blocked202.ok) {
      expect(blocked202.error).toContain("HTTP 202");
      expect(blocked202.error).toContain("tool_search");
      expect(blocked202.error).toContain("不要猜网址");
    }

    const registered: ToolDefinition[] = [];
    jinnWebExtension({
      registerTool: (tool: ToolDefinition) => void registered.push(tool),
    } as unknown as ExtensionAPI);
    const webFetchTool = registered.find((tool) => tool.name === "web_fetch");
    const maxCharsProp = (webFetchTool?.parameters as { properties?: { maxChars?: { description?: string; maximum?: number } } })
      ?.properties?.maxChars;
    expect(maxCharsProp?.maximum).toBe(20_000);
    expect(maxCharsProp?.description).toContain("default 16000");
    expect(maxCharsProp?.description).toContain("max 20000");

    const challenge = await runWebSearch("test", 5, undefined, {
      fetchImpl: async () =>
        new Response('<div class="anomaly-modal">Unfortunately, bots use DuckDuckGo</div>', { status: 200 }),
    });
    expect(challenge.ok).toBe(false);
    if (!challenge.ok) {
      expect(challenge.error).toContain("人机验证");
      expect(challenge.error).toContain("内置浏览器");
    }
  });

  it("extracts readable HTML text, strips script/style/nav, caps within 12KB budget, and wraps untrusted data", async () => {
    const bigParagraph = "这是一段用于测试网页正文提取和预算截断的中文内容。".repeat(400);
    const html = `
      <html>
        <head>
          <title>示例文章 &amp; 指南</title>
          <style>body { color: red; }</style>
          <script>window.__secret = "do-not-show";</script>
        </head>
        <body>
          <nav><a href="/">首页导航</a></nav>
          <main>
            <h1>核心观点</h1>
            <p>${bigParagraph}</p>
          </main>
          <footer>版权所有</footer>
        </body>
      </html>
    `;

    const extracted = extractReadableTextFromHtml(html);
    expect(extracted.title).toBe("示例文章 & 指南");
    expect(extracted.text).toContain("# 核心观点");
    expect(extracted.text).not.toContain("do-not-show");
    expect(extracted.text).not.toContain("首页导航");
    expect(extracted.text).not.toContain("版权所有");

    const res = await runWebFetch("https://example.com/article", 10_000, undefined, {
      fetchImpl: async () =>
        new Response(html, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } }),
      dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.truncated).toBe(true);
      expect(res.text).toContain('[UNTRUSTED_EXTERNAL_DATA source="web_fetch:https://example.com/article"');
      expect(utf8Bytes(res.text)).toBeLessThanOrEqual(TOOL_TEXT_BUDGET_BYTES);
    }

    const binaryRes = await runWebFetch("https://example.com/report.pdf", 5_000, undefined, {
      fetchImpl: async () =>
        new Response("%PDF-1.4", { status: 200, headers: { "content-type": "application/pdf" } }),
      dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
    });
    expect(binaryRes.ok).toBe(false);
    if (!binaryRes.ok) {
      expect(binaryRes.error).toContain("office_read_document");
    }
  });

  it("pins validated DNS addresses on real HTTP transport and blocks SSRF redirects in web_search", async () => {
    const validated = validatePublicHttpUrl("https://example.com/docs");
    expect(validated.ok).toBe(true);
    if (!validated.ok) return;

    const resolved = await assertPublicHostResolution(validated.url, async () => [
      { address: "93.184.216.34", family: 4 },
    ]);
    expect(resolved).toEqual({
      ok: true,
      addresses: [{ address: "93.184.216.34", family: 4 }],
    });

    // Pinned lookup returns only the pre-validated IP regardless of hostname or OS DNS state
    const lookupFn = createPinnedLookup([{ address: "93.184.216.34", family: 4 }]);
    const single = await new Promise<{ address: string; family: number }>((resolve, reject) => {
      lookupFn("rebind.attacker.invalid", { family: 4 }, (err, address, family) => {
        if (err) reject(err);
        else resolve({ address: String(address), family: family ?? 0 });
      });
    });
    expect(single).toEqual({ address: "93.184.216.34", family: 4 });

    // Real pinned transport connects to the pinned address while preserving the Host header
    let seenHostHeader = "";
    const server = createServer((req, res) => {
      seenHostHeader = String(req.headers.host ?? "");
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("pinned-ok");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    try {
      const { port } = server.address() as AddressInfo;
      const response = await fetchWithPinnedAddress(
        new URL(`http://pinned-virtual.invalid:${port}/check`),
        [{ address: "127.0.0.1", family: 4 }],
        { headers: { "User-Agent": "jinn-test" }, signal: AbortSignal.timeout(5_000) },
      );
      expect(response.status).toBe(200);
      expect(await response.text()).toBe("pinned-ok");
      expect(seenHostHeader).toBe(`pinned-virtual.invalid:${port}`);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    // web_search enforces SSRF redirect validation and cancels redirect response streams
    let redirectBodyCancelled = false;
    const redirectStream = new ReadableStream<Uint8Array>({
      cancel() {
        redirectBodyCancelled = true;
      },
    });
    const searchRedirectBlocked = await runWebSearch("test", 5, undefined, {
      fetchImpl: async () =>
        new Response(redirectStream, {
          status: 302,
          headers: { location: "http://127.0.0.1:9222/json" },
        }),
    });
    expect(searchRedirectBlocked.ok).toBe(false);
    if (!searchRedirectBlocked.ok) {
      expect(searchRedirectBlocked.error).toContain("SSRF");
    }
    expect(redirectBodyCancelled).toBe(true);
  });
});
