import type { LookupAddress } from "node:dns";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { Readable } from "node:stream";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { headOf, TOOL_TEXT_BUDGET_BYTES, utf8Bytes, wrapUntrustedExternalData } from "../../host-sdk/src/index";
import {
  extractReadableTextFromHtml,
  isDuckDuckGoChallengePage,
  isDuckDuckGoNoResultsPage,
  parseDuckDuckGoHtml,
  type WebSearchResult,
} from "./htmlExtract";
import {
  assertPublicHostResolution,
  validatePublicHttpUrl,
  type DnsLookupFn,
  type ResolvedAddress,
} from "./ssrfGuard";

const USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const DEFAULT_MAX_RESULTS = 5;
const MAX_RESULTS_LIMIT = 10;
const DEFAULT_MAX_CHARS = 16_000;
const MAX_CHARS_LIMIT = 20_000;
const SEARCH_TIMEOUT_MS = 15_000;
const FETCH_TIMEOUT_MS = 20_000;
const MAX_REDIRECTS = 5;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
/** Leave headroom for untrusted-data envelope and truncation footer within the 24KB tool budget. */
const SAFE_BODY_BUDGET_BYTES = TOOL_TEXT_BUDGET_BYTES - 768;

const TEXT_CONTENT_TYPES = [
  "text/html",
  "application/xhtml+xml",
  "text/plain",
  "text/markdown",
  "text/csv",
  "text/xml",
  "application/json",
  "application/xml",
  "application/rss+xml",
  "application/atom+xml",
];

export interface WebFetchDeps {
  readonly fetchImpl?: typeof fetch;
  readonly dnsLookup?: DnsLookupFn;
  /** Override Fake-IP TUN detection in tests; defaults to OS network interface check. */
  readonly allowFakeIpTun?: boolean;
}

/**
 * Returns a Node `net.LookupFunction` pinned exclusively to the already-validated public IP addresses,
 * preventing DNS rebinding between SSRF validation and socket connection.
 */
export function createPinnedLookup(addresses: readonly ResolvedAddress[]): LookupFunction {
  const pinned: LookupAddress[] = addresses.map((entry) => ({
    address: entry.address,
    family: entry.family === 6 ? 6 : 4,
  }));
  return ((
    _hostname: string,
    options: { readonly all?: boolean; readonly family?: number | string },
    callback: (
      err: NodeJS.ErrnoException | null,
      address: string | LookupAddress[],
      family?: number,
    ) => void,
  ): void => {
    const requestedFamily = options?.family === 4 || options?.family === 6 ? options.family : 0;
    const matched = requestedFamily ? pinned.filter((item) => item.family === requestedFamily) : pinned;
    const candidates = matched.length > 0 ? matched : pinned;
    if (candidates.length === 0) {
      const err: NodeJS.ErrnoException = new Error("No validated public IP addresses available");
      err.code = "ENOTFOUND";
      callback(err, "", 4);
      return;
    }
    if (options?.all) {
      callback(null, candidates);
      return;
    }
    const chosen = candidates[0]!;
    callback(null, chosen.address, chosen.family);
  }) as LookupFunction;
}

function incomingHeadersToHeaders(raw: IncomingMessage["headers"]): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) headers.append(key, item);
    } else {
      headers.set(key, value);
    }
  }
  return headers;
}

/**
 * Performs a single HTTP(S) GET request pinned to pre-validated public IP addresses while preserving
 * the original Host header and TLS SNI hostname.
 */
export function fetchWithPinnedAddress(
  url: URL,
  addresses: readonly ResolvedAddress[],
  init: { readonly headers: Readonly<Record<string, string>>; readonly signal: AbortSignal },
): Promise<Response> {
  return new Promise<Response>((resolve, reject) => {
    if (init.signal.aborted) {
      reject(init.signal.reason instanceof Error ? init.signal.reason : new Error("请求已中止"));
      return;
    }
    const requester = url.protocol === "https:" ? httpsRequest : httpRequest;
    const rawHost = url.hostname.startsWith("[") && url.hostname.endsWith("]")
      ? url.hostname.slice(1, -1)
      : url.hostname;
    const isIpLiteral = isIP(rawHost) !== 0;
    const req = requester(
      url,
      {
        method: "GET",
        headers: {
          "Accept-Encoding": "gzip, deflate, br",
          ...init.headers,
        },
        lookup: createPinnedLookup(addresses),
        ...(url.protocol === "https:" && !isIpLiteral ? { servername: rawHost } : {}),
      },
      (res) => {
        const status = res.statusCode ?? 502;
        const headers = incomingHeadersToHeaders(res.headers);
        const encoding = (res.headers["content-encoding"] ?? "").toLowerCase().trim();
        let bodyStream: Readable = res;
        if (encoding === "gzip" || encoding === "x-gzip") {
          bodyStream = res.pipe(createGunzip());
          headers.delete("content-encoding");
          headers.delete("content-length");
        } else if (encoding === "deflate") {
          bodyStream = res.pipe(createInflate());
          headers.delete("content-encoding");
          headers.delete("content-length");
        } else if (encoding === "br") {
          bodyStream = res.pipe(createBrotliDecompress());
          headers.delete("content-encoding");
          headers.delete("content-length");
        }
        const onAbort = (): void => {
          const reason = init.signal.reason instanceof Error ? init.signal.reason : new Error("请求已中止");
          res.destroy(reason);
          if (bodyStream !== res) bodyStream.destroy(reason);
        };
        init.signal.addEventListener("abort", onAbort, { once: true });
        res.once("close", () => init.signal.removeEventListener("abort", onAbort));
        const nullBodyStatus = status === 101 || status === 204 || status === 205 || status === 304;
        if (nullBodyStatus) {
          res.resume();
          resolve(new Response(null, { status, statusText: res.statusMessage ?? "", headers }));
          return;
        }
        const webStream = Readable.toWeb(bodyStream) as ReadableStream<Uint8Array>;
        resolve(new Response(webStream, { status, statusText: res.statusMessage ?? "", headers }));
      },
    );
    const onReqAbort = (): void => {
      const err = init.signal.reason instanceof Error ? init.signal.reason : new Error("请求已中止");
      req.destroy(err);
      reject(err);
    };
    init.signal.addEventListener("abort", onReqAbort, { once: true });
    req.once("response", () => init.signal.removeEventListener("abort", onReqAbort));
    req.once("error", (err) => {
      init.signal.removeEventListener("abort", onReqAbort);
      reject(err);
    });
    req.end();
  });
}

async function fetchPublicUrlWithRedirects(
  rawUrl: string,
  headers: Readonly<Record<string, string>>,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  deps: WebFetchDeps,
  onNetworkError: (msg: string) => string,
): Promise<{ readonly ok: true; readonly response: Response; readonly finalUrl: string } | { readonly ok: false; readonly error: string }> {
  const deadlineSignal = combinedSignal(signal, timeoutMs);
  let currentUrl = rawUrl;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const validated = validatePublicHttpUrl(currentUrl);
    if (!validated.ok) {
      return { ok: false, error: validated.reason };
    }

    let pinnedAddresses: readonly ResolvedAddress[] | null = null;
    if (!deps.fetchImpl || deps.dnsLookup) {
      const dnsCheck = await assertPublicHostResolution(
        validated.url,
        deps.dnsLookup,
        deps.allowFakeIpTun !== undefined ? { allowFakeIpTun: deps.allowFakeIpTun } : undefined,
      );
      if (!dnsCheck.ok) {
        return { ok: false, error: dnsCheck.reason };
      }
      pinnedAddresses = dnsCheck.addresses;
    }

    let response: Response;
    try {
      response = deps.fetchImpl
        ? await deps.fetchImpl(validated.url.toString(), {
            method: "GET",
            headers,
            redirect: "manual",
            signal: deadlineSignal,
          })
        : await fetchWithPinnedAddress(validated.url, pinnedAddresses ?? [], {
            headers,
            signal: deadlineSignal,
          });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return { ok: false, error: onNetworkError(msg) };
    }

    const finalUrl = validated.url.toString();

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      await response.body?.cancel().catch(() => undefined);
      if (!location) {
        return { ok: false, error: `目标网页返回了重定向状态（HTTP ${response.status}），但未提供跳转地址。` };
      }
      if (hop === MAX_REDIRECTS) {
        return { ok: false, error: `重定向次数超过上限（${MAX_REDIRECTS} 次），已中止抓取。` };
      }
      try {
        currentUrl = new URL(location, validated.url).toString();
      } catch {
        return { ok: false, error: `重定向目标地址无效（${location.slice(0, 120)}），已中止抓取。` };
      }
      continue;
    }

    return { ok: true, response, finalUrl };
  }

  return { ok: false, error: "未能获取网页响应，请稍后重试。" };
}

function combinedSignal(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

async function readResponseTextBounded(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) {
    return (await response.text()).slice(0, maxBytes);
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      if (total + value.byteLength > maxBytes) {
        const remaining = maxBytes - total;
        if (remaining > 0) chunks.push(value.subarray(0, remaining));
        await reader.cancel().catch(() => undefined);
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(chunks.reduce((sum, c) => sum + c.byteLength, 0));
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const charsetMatch = (response.headers.get("content-type") ?? "").match(/charset\s*=\s*["']?([^"';\s]+)/i);
  const requestedCharset = charsetMatch?.[1]?.trim().toLowerCase() ?? "utf-8";
  let decoder: TextDecoder;
  try {
    decoder = new TextDecoder(requestedCharset, { fatal: false });
  } catch {
    decoder = new TextDecoder("utf-8", { fatal: false });
  }
  return decoder.decode(merged);
}

function isSupportedTextContentType(contentType: string): boolean {
  const mime = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (!mime) return true;
  return TEXT_CONTENT_TYPES.some((allowed) => mime === allowed || mime.startsWith("text/") || mime.endsWith("+json") || mime.endsWith("+xml"));
}

function clipForBudget(text: string, maxChars: number): { readonly clipped: string; readonly truncated: boolean } {
  let out = text;
  let truncated = false;
  if (out.length > maxChars) {
    out = out.slice(0, maxChars);
    truncated = true;
  }
  if (utf8Bytes(out) > SAFE_BODY_BUDGET_BYTES) {
    out = headOf(out, SAFE_BODY_BUDGET_BYTES);
    truncated = true;
  }
  return { clipped: out.trimEnd(), truncated };
}

export async function runWebSearch(
  query: string,
  maxResultsRaw?: number,
  signal?: AbortSignal,
  deps: WebFetchDeps = {},
): Promise<
  | { readonly ok: true; readonly results: readonly WebSearchResult[]; readonly text: string }
  | { readonly ok: false; readonly error: string }
> {
  const cleanedQuery = query.trim();
  if (!cleanedQuery) {
    return { ok: false, error: "搜索关键词不能为空。请提供要查询的关键词。" };
  }
  const maxResults = Math.max(
    1,
    Math.min(MAX_RESULTS_LIMIT, Math.floor(maxResultsRaw ?? DEFAULT_MAX_RESULTS)),
  );
  const endpoint = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(cleanedQuery)}`;
  const fetched = await fetchPublicUrlWithRedirects(
    endpoint,
    {
      "User-Agent": USER_AGENT,
      Accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8",
      "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
    },
    SEARCH_TIMEOUT_MS,
    signal,
    deps,
    (msg) =>
      `网络搜索请求失败或超时（${msg}）。请稍后重试，或改用内置浏览器（mcp__browser__browser_navigate）直接打开搜索引擎。未改动任何本地文件。`,
  );
  if (!fetched.ok) return fetched;
  const { response } = fetched;

  if (response.status === 202 || response.status === 403 || response.status === 429) {
    await response.body?.cancel().catch(() => undefined);
    return {
      ok: false,
      // Measured on 2026-12-18: the endpoint answers 202 to this network every time, so "try again
      // later" sent the model on to guess documentation addresses (two failed fetches, one run).
      // Say what is known, and what is not: a blocked channel is not a missing page.
      error: `内置搜索在当前网络被拦截（HTTP ${response.status}），这次没有拿到任何结果。Jinn 不会尝试绕过验证。可先通过 tool_search 尝试已配置的搜索 MCP 工具；已知地址的页面可以用 web_fetch 或内置浏览器打开；不知道地址且无可用搜索渠道时请说明查不到，不要猜网址。`,
    };
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    return {
      ok: false,
      error: `搜索服务返回异常状态（HTTP ${response.status}）。请稍后重试或改用内置浏览器。`,
    };
  }

  const html = await readResponseTextBounded(response, MAX_RESPONSE_BYTES);
  if (isDuckDuckGoChallengePage(html)) {
    return {
      ok: false,
      error: "搜索端点返回了人机验证/反爬页面。Jinn 不会绕过验证码；请改用内置浏览器（由用户亲自完成验证或直接搜索）。",
    };
  }

  const results = parseDuckDuckGoHtml(html, maxResults);
  if (results.length === 0) {
    if (!isDuckDuckGoNoResultsPage(html)) {
      return {
        ok: false,
        error:
          "搜索端点返回了未包含有效结果的页面（可能被限流、软拦截或页面结构变化）。建议通过 tool_search 尝试已配置的搜索 MCP 工具，或改用内置浏览器直接搜索。",
      };
    }
    return {
      ok: true,
      results: [],
      text: wrapUntrustedExternalData(
        "web_search",
        `搜索「${cleanedQuery}」未找到可解析的公开网页结果。可以换更简洁的关键词重试，或改用内置浏览器检索。`,
      ),
    };
  }

  const lines = results.map((item, idx) =>
    [
      `${idx + 1}. ${item.title}`,
      `   URL: ${item.url}`,
      ...(item.snippet ? [`   摘要: ${item.snippet}`] : []),
    ].join("\n"),
  );
  const body = `查询：${cleanedQuery}\n共返回 ${results.length} 条结果：\n\n${lines.join("\n\n")}`;
  return {
    ok: true,
    results,
    text: wrapUntrustedExternalData("web_search", body),
  };
}

export async function runWebFetch(
  rawUrl: string,
  maxCharsRaw?: number,
  signal?: AbortSignal,
  deps: WebFetchDeps = {},
): Promise<
  | { readonly ok: true; readonly finalUrl: string; readonly title: string; readonly truncated: boolean; readonly text: string }
  | { readonly ok: false; readonly error: string }
> {
  const maxChars = Math.max(500, Math.min(MAX_CHARS_LIMIT, Math.floor(maxCharsRaw ?? DEFAULT_MAX_CHARS)));
  const fetched = await fetchPublicUrlWithRedirects(
    rawUrl,
    {
      "User-Agent": USER_AGENT,
      Accept: "text/html,application/xhtml+xml,text/plain,text/markdown,application/json;q=0.9,*/*;q=0.5",
      "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
    },
    FETCH_TIMEOUT_MS,
    signal,
    deps,
    (msg) => `抓取网页失败或超时（${msg}）。如目标站点需要登录或浏览器渲染，请改用内置浏览器访问。`,
  );
  if (!fetched.ok) return fetched;
  const { response, finalUrl } = fetched;

  if (response.status === 401 || response.status === 403 || response.status === 429) {
    await response.body?.cancel().catch(() => undefined);
    return {
      ok: false,
      error: `目标网页拒绝直接抓取（HTTP ${response.status}，可能需要登录、浏览器渲染或触发了反爬限制）。请改用内置浏览器查看，Jinn 不会绕过验证码。`,
    };
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    return {
      ok: false,
      error: `抓取网页失败（HTTP ${response.status} ${response.statusText || ""}）。请确认链接是否有效。`.trim(),
    };
  }

  const contentType = response.headers.get("content-type") ?? "";
  if (!isSupportedTextContentType(contentType)) {
    await response.body?.cancel().catch(() => undefined);
    return {
      ok: false,
      error: `该链接返回的是非文本内容（Content-Type: ${contentType || "unknown"}），web_fetch 仅支持 HTML/纯文本/Markdown/JSON。如需查看 PDF 或办公文档，请下载后使用 office_read_document，或在内置浏览器中打开。`,
    };
  }

  const rawBody = await readResponseTextBounded(response, MAX_RESPONSE_BYTES);
  const mime = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  const isHtml = mime === "text/html" || mime === "application/xhtml+xml" || (!mime && /<html[\s>]|<body[\s>]/i.test(rawBody));

  const extracted = isHtml ? extractReadableTextFromHtml(rawBody) : { title: "", text: rawBody.trim() };
  if (!extracted.text) {
    return {
      ok: false,
      error: `网页（${finalUrl}）未提取到可读正文，可能是纯前端 JS 渲染页面或空白响应。请改用内置浏览器打开查看。`,
    };
  }

  const headerLines = [
    ...(extracted.title ? [`标题：${extracted.title}`] : []),
    `来源：${finalUrl}`,
    "",
  ];
  const headerPrefix = headerLines.join("\n");
  const { clipped, truncated } = clipForBudget(extracted.text, Math.max(200, maxChars - headerPrefix.length));
  const footer = truncated
    ? `\n\n[正文已按上限截断（原始提取约 ${extracted.text.length} 字符，展示前 ${clipped.length} 字符）。如需交互浏览或查看完整动态内容，请改用内置浏览器。]`
    : "";

  return {
    ok: true,
    finalUrl,
    title: extracted.title,
    truncated,
    text: wrapUntrustedExternalData(`web_fetch:${finalUrl}`, `${headerPrefix}${clipped}${footer}`),
  };
}

export default function jinnWebExtension(pi: ExtensionAPI): void {
  const webNamespace = {
    name: "web",
    aliases: ["网络", "搜索", "网页", "search", "fetch"],
    description: "只读网络搜索与网页正文抓取（免密钥公开检索、SSRF 防护正文提取）",
  };

  pi.registerTool(
    defineTool({
      name: "web_search",
      exposure: "direct",
      namespace: webNamespace,
      label: "搜索网页",
      description:
        "Search the public web without an API key and return titles, URLs, and snippets. " +
        "Read-only; if rate-limited or if a site requires login/JS interaction, switch to another enabled search tool or the built-in browser.",
      annotations: { readOnlyHint: true, openWorldHint: true },
      parameters: Type.Object({
        query: Type.String({ description: "Search query keywords (Chinese or English)" }),
        maxResults: Type.Optional(
          Type.Number({ minimum: 1, maximum: MAX_RESULTS_LIMIT, description: "Max results to return (default 5, max 10)" }),
        ),
      }),
      async execute(_toolCallId, params, signal) {
        const result = await runWebSearch(params.query, params.maxResults, signal);
        if (!result.ok) {
          return {
            content: [{ type: "text", text: result.error }],
            isError: true,
            details: { ok: false, count: 0 },
          };
        }
        return {
          content: [{ type: "text", text: result.text }],
          details: { ok: true, count: result.results.length },
        };
      },
    }),
  );

  pi.registerTool(
    defineTool({
      name: "web_fetch",
      exposure: "direct",
      namespace: webNamespace,
      label: "抓取网页正文",
      description:
        "Fetch a public http/https webpage or text document and extract clean readable text. " +
        "Read-only and SSRF-protected (blocks file://, localhost, loopback, and private IPs). For JS-rendered SPAs or login-gated pages, use the built-in browser.",
      annotations: { readOnlyHint: true, openWorldHint: true },
      parameters: Type.Object({
        url: Type.String({ description: "Public http:// or https:// URL to fetch" }),
        maxChars: Type.Optional(
          Type.Number({
            minimum: 500,
            maximum: MAX_CHARS_LIMIT,
            description: `Max characters to return (default ${DEFAULT_MAX_CHARS}, max ${MAX_CHARS_LIMIT})`,
          }),
        ),
      }),
      async execute(_toolCallId, params, signal) {
        const result = await runWebFetch(params.url, params.maxChars, signal);
        if (!result.ok) {
          return {
            content: [{ type: "text", text: result.error }],
            isError: true,
            details: { ok: false, url: params.url, title: "", truncated: false },
          };
        }
        return {
          content: [{ type: "text", text: result.text }],
          details: { ok: true, url: result.finalUrl, title: result.title, truncated: result.truncated },
        };
      },
    }),
  );
}
