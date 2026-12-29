import { isIPv4, isIPv6 } from "node:net";

const BLOCKED_METADATA_HOSTS = new Set([
  "metadata.google.internal",
  "metadata.goog",
  "instance-data",
]);

function stripBracketsAndTrailingDot(hostname: string): string {
  const trimmed = hostname.trim().toLowerCase();
  const unbracketed = trimmed.startsWith("[") && trimmed.endsWith("]") ? trimmed.slice(1, -1) : trimmed;
  return unbracketed.endsWith(".") ? unbracketed.slice(0, -1) : unbracketed;
}

function isBlockedPrivateIpv4(ip: string): boolean {
  if (!isIPv4(ip)) return false;
  const parts = ip.split(".").map((segment) => Number.parseInt(segment, 10));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts as [number, number, number, number];
  // Loopback (127.0.0.0/8) is deliberately allowed for local dev servers and Light Apps.
  if (a === 127) return false;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8 (RFC 1918)
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local / cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC 1918)
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC 1918)
  if (a >= 224) return true; // multicast & reserved
  return false;
}

function extractMappedIpv4(ipv6: string): string | null {
  const lower = ipv6.toLowerCase();
  const dotted = lower.match(/^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
  if (dotted?.[1] && isIPv4(dotted[1])) return dotted[1];
  const hexPair = lower.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (hexPair?.[1] && hexPair[2]) {
    const hi = Number.parseInt(hexPair[1], 16);
    const lo = Number.parseInt(hexPair[2], 16);
    return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
  }
  return null;
}

function isBlockedPrivateIpv6(ip: string): boolean {
  const clean = stripBracketsAndTrailingDot(ip).split("%")[0] ?? "";
  if (!isIPv6(clean)) return false;
  // Loopback (::1) is allowed for local dev servers and Light Apps.
  if (clean === "::1" || /^0+(:0+)*:0*1$/u.test(clean)) return false;
  if (clean === "::" || /^0+(:0+)*$/u.test(clean)) return true;
  const mapped = extractMappedIpv4(clean);
  if (mapped) return isBlockedPrivateIpv4(mapped);
  const firstGroup = clean.split(":")[0] ?? "";
  if (firstGroup) {
    const val = Number.parseInt(firstGroup, 16);
    if (Number.isFinite(val)) {
      if ((val & 0xfe00) === 0xfc00) return true; // fc00::/7 (unique-local)
      if ((val & 0xffc0) === 0xfe80) return true; // fe80::/10 (link-local)
      if ((val & 0xff00) === 0xff00) return true; // ff00::/8 (multicast)
    }
  }
  return false;
}

function blockedNavigationHostReason(hostname: string): string | null {
  const host = stripBracketsAndTrailingDot(hostname);
  if (!host) return "网址缺少有效主机名";
  if (host === "localhost" || host.endsWith(".localhost")) return null;
  if (BLOCKED_METADATA_HOSTS.has(host)) {
    return `已阻止访问云元数据地址：${host}`;
  }
  if (isIPv4(host) && isBlockedPrivateIpv4(host)) {
    return `已阻止访问内网或云元数据地址：${host}（本机回环地址 localhost / 127.0.0.1 不受影响）`;
  }
  if (isIPv6(host) && isBlockedPrivateIpv6(host)) {
    return `已阻止访问内网或链路本地地址：${host}（本机回环地址 ::1 不受影响）`;
  }
  return null;
}

/** Only plain web pages can be opened in the embedded browser — no `file:`, no custom schemes. */
export function isAllowedBrowserUrl(rawUrl: string): {
  readonly ok: boolean;
  readonly normalized?: string;
  readonly reason?: string;
} {
  try {
    const parsed = new URL(rawUrl.includes("://") ? rawUrl : `https://${rawUrl}`);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return { ok: false, reason: `仅支持 http/https 地址，已拒绝协议：${parsed.protocol}` };
    }
    return { ok: true, normalized: parsed.toString() };
  } catch {
    return { ok: false, reason: `网址格式无效：${rawUrl}` };
  }
}

/**
 * URL policy for Agent-driven browser navigation. Unlike the omnibox helper this requires an
 * explicit http/https scheme (or about:blank): a bare host is not guessed and file/data/javascript/
 * chrome/devtools URLs are refused before Playwright ever sees them.
 */
export function isAllowedBrowserNavigationUrl(rawUrl: string): {
  readonly ok: boolean;
  readonly normalized?: string;
  readonly reason?: string;
} {
  const trimmed = rawUrl.trim();
  if (!trimmed) return { ok: false, reason: "网址不能为空" };
  if (/^about:blank(?:[?#].*)?$/iu.test(trimmed)) return { ok: true, normalized: "about:blank" };
  const scheme = /^([a-z][a-z0-9+.-]*):/iu.exec(trimmed)?.[1]?.toLowerCase();
  if (scheme !== "http" && scheme !== "https") {
    return {
      ok: false,
      reason: scheme ? `仅支持 http/https 地址，已拒绝协议：${scheme}:` : "请输入完整的 http/https 网址",
    };
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return { ok: false, reason: `仅支持 http/https 地址，已拒绝协议：${parsed.protocol}` };
    }
    const hostReason = blockedNavigationHostReason(parsed.hostname);
    if (hostReason) {
      return { ok: false, reason: hostReason };
    }
    return { ok: true, normalized: parsed.toString() };
  } catch {
    return { ok: false, reason: `网址格式无效：${trimmed}` };
  }
}

/**
 * The host-side URL check for Playwright MCP arguments. `browser_navigate` and `browser_tabs`
 * with a `url` are the only tools that can introduce a new address; both must stay on
 * http/https/about:blank. Returns a user-readable reason when rejected, null when allowed.
 */
export function browserMcpUrlViolation(toolName: string, args: Readonly<Record<string, unknown>>): string | null {
  const isNavigation = toolName === "browser_navigate";
  const isTabsWithUrl = toolName === "browser_tabs" && typeof args.url === "string";
  if (!isNavigation && !isTabsWithUrl) return null;
  if (args.url === undefined || args.url === null) {
    return isNavigation ? "缺少要打开的网址（url）" : null;
  }
  if (typeof args.url !== "string") return "网址参数必须是字符串";
  if (!args.url.trim()) return isNavigation ? "缺少要打开的网址（url）" : null;
  const checked = isAllowedBrowserNavigationUrl(args.url);
  return checked.ok ? null : checked.reason ?? "网址不受支持";
}

export function normalizeSiteUrlAndDomain(rawUrl: string): { readonly url: string; readonly domain: string } {
  const trimmed = rawUrl.trim();
  if (!trimmed) throw new Error("网站地址不能为空");
  const hasScheme = /^[a-z][a-z0-9+.-]*:/iu.test(trimmed);
  const candidate = hasScheme ? trimmed : `https://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error(`网站地址格式无效：${trimmed}`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error("网站地址仅支持 http 或 https 协议");
  }
  const domain = parsed.hostname.toLowerCase().replace(/^www\./u, "");
  if (!domain) throw new Error("网站地址缺少有效域名");
  return { url: parsed.toString(), domain };
}

const SHARED_AUTH_HOSTS = new Set([
  "accounts.google.com",
  "login.microsoftonline.com",
  "login.live.com",
  "appleid.apple.com",
  "id.atlassian.com",
  "localhost",
  "127.0.0.1",
]);

const SHARED_AUTH_SUFFIXES: readonly string[] = [
  ".okta.com",
  ".auth0.com",
  ".onelogin.com",
  ".duosecurity.com",
  ".microsoftonline.com",
];

export function isSharedAuthOrLocalDomain(domain: string): boolean {
  if (SHARED_AUTH_HOSTS.has(domain) || /^\d+\.\d+\.\d+\.\d+$/u.test(domain)) return true;
  return SHARED_AUTH_SUFFIXES.some((suffix) => domain === suffix.slice(1) || domain.endsWith(suffix));
}

export function domainMatches(targetDomain: string, bindingDomain: string): boolean {
  const a = targetDomain.toLowerCase().replace(/^www\./u, "");
  const b = bindingDomain.toLowerCase().replace(/^www\./u, "");
  return a === b || a.endsWith(`.${b}`);
}

const MULTI_PART_PUBLIC_SUFFIXES = new Set([
  "co.uk",
  "org.uk",
  "ac.uk",
  "com.cn",
  "net.cn",
  "org.cn",
  "gov.cn",
  "edu.cn",
  "com.hk",
  "com.tw",
  "org.tw",
  "co.jp",
  "ne.jp",
  "or.jp",
  "com.au",
  "net.au",
  "co.kr",
  "com.sg",
  "com.br",
  "co.in",
  "co.nz",
]);

/**
 * Multi-product mega-platform roots whose subdomains represent distinct services/accounts
 * (e.g. `adsense.google.com` vs `mail.google.com`) and must NOT cross-match by root domain.
 */
export const EXACT_SUBDOMAIN_ONLY_ROOTS = new Set([
  "google.com",
  "microsoft.com",
  "live.com",
  "office.com",
  "apple.com",
  "icloud.com",
  "amazon.com",
  "amazonaws.com",
  "aliyun.com",
  "alibabacloud.com",
  "cloudflare.com",
  "tencent.com",
  "qq.com",
  "bytedance.com",
]);

/** Same-product cross-TLD domain families (e.g. `notion.so` <-> `app.notion.com`). */
const PRODUCT_ROOT_ALIAS_GROUPS: ReadonlyArray<readonly string[]> = [
  ["notion.so", "notion.com"],
  ["twitter.com", "x.com"],
  ["feishu.cn", "larksuite.com"],
];

const ALIAS_CANONICAL_MAP = new Map<string, string>();
for (const group of PRODUCT_ROOT_ALIAS_GROUPS) {
  const canonical = group[0]!;
  for (const domain of group) ALIAS_CANONICAL_MAP.set(domain, canonical);
}

/** Extracts the registrable root domain (eTLD+1) from a hostname (e.g. `app.notion.com` -> `notion.com`). */
export function registrableRootDomain(host: string): string {
  const clean = host.toLowerCase().replace(/^www\./u, "").replace(/\.+$/u, "");
  if (!clean || /^\d+\.\d+\.\d+\.\d+$/u.test(clean) || !clean.includes(".")) return clean;
  const parts = clean.split(".");
  if (parts.length <= 2) return clean;
  const lastTwo = `${parts[parts.length - 2]}.${parts[parts.length - 1]}`;
  if (MULTI_PART_PUBLIC_SUFFIXES.has(lastTwo) && parts.length >= 3) {
    return `${parts[parts.length - 3]}.${lastTwo}`;
  }
  return lastTwo;
}

/** Returns true when two hostnames belong to the same registrable root (or same-product TLD alias) and allow root-level matching. */
export function rootDomainFamilyMatches(targetHost: string, siteHost: string): boolean {
  const targetRoot = registrableRootDomain(targetHost);
  const siteRoot = registrableRootDomain(siteHost);
  if (!targetRoot || !siteRoot) return false;
  if (EXACT_SUBDOMAIN_ONLY_ROOTS.has(targetRoot) || EXACT_SUBDOMAIN_ONLY_ROOTS.has(siteRoot)) return false;
  const a = ALIAS_CANONICAL_MAP.get(targetRoot) ?? targetRoot;
  const b = ALIAS_CANONICAL_MAP.get(siteRoot) ?? siteRoot;
  return a === b;
}
