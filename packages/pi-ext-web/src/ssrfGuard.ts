import { lookup } from "node:dns/promises";
import { isIPv4, isIPv6 } from "node:net";
import { networkInterfaces } from "node:os";

export type UrlValidationResult =
  | { readonly ok: true; readonly url: URL }
  | { readonly ok: false; readonly reason: string };

export interface ResolvedAddress {
  readonly address: string;
  readonly family: number;
}

export type DnsLookupFn = (hostname: string) => Promise<readonly ResolvedAddress[]>;

const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "localhost.localdomain",
  "ip6-localhost",
  "ip6-loopback",
  "metadata.google.internal",
  "metadata.goog",
  "instance-data",
]);

const BLOCKED_SUFFIXES = [
  ".localhost",
  ".local",
  ".localdomain",
  ".internal",
  ".home.arpa",
  ".lan",
  ".corp",
  ".intranet",
];

/** RFC 2544 benchmarking range (`198.18.0.0/15`), widely used by macOS TUN/Fake-IP proxies (Stash/Clash/Surge). */
export function isFakeIpBenchmarkIpv4(ip: string): boolean {
  if (!isIPv4(ip)) return false;
  const parts = ip.split(".").map((segment) => Number.parseInt(segment, 10));
  return parts.length === 4 && parts[0] === 198 && (parts[1] === 18 || parts[1] === 19);
}

/**
 * Verifies from local OS network interfaces that a real Fake-IP TUN interface (e.g. macOS `utun*`
 * bound to `198.18.0.0/15`) is actively present on this host. Never blindly trusts `198.18.0.0/15`.
 */
export function hasActiveFakeIpTunInterface(): boolean {
  try {
    const interfaces = networkInterfaces();
    for (const [name, addrs] of Object.entries(interfaces)) {
      if (!addrs || !/^(?:u?tun|tun|feth|wg)\d*/i.test(name)) continue;
      for (const addr of addrs) {
        if (!addr.internal && addr.family === "IPv4" && isFakeIpBenchmarkIpv4(addr.address)) {
          return true;
        }
      }
    }
  } catch {
    // Fail-closed when network interface enumeration fails.
  }
  return false;
}

/** True only for multi-label public domain names (never IP literals, single-label intranet names, or blocked suffixes). */
export function isPublicDomainHostname(hostname: string): boolean {
  const host = stripBracketsAndTrailingDot(hostname);
  if (!host || isIPv4(host) || isIPv6(host)) return false;
  if (BLOCKED_HOSTNAMES.has(host) || BLOCKED_SUFFIXES.some((suffix) => host.endsWith(suffix))) return false;
  const labels = host.split(".");
  if (labels.length < 2) return false;
  const tld = labels[labels.length - 1] ?? "";
  return /^[a-z]{2,63}$|^xn--[a-z0-9-]{2,59}$/i.test(tld);
}

function stripBracketsAndTrailingDot(hostname: string): string {
  const trimmed = hostname.trim().toLowerCase();
  const withoutBrackets = trimmed.startsWith("[") && trimmed.endsWith("]") ? trimmed.slice(1, -1) : trimmed;
  return withoutBrackets.endsWith(".") ? withoutBrackets.slice(0, -1) : withoutBrackets;
}

/** Returns true when an IPv4 address is loopback, private, link-local, unspecified, or reserved. */
export function isBlockedIpv4(ip: string): boolean {
  if (!isIPv4(ip)) return false;
  const parts = ip.split(".").map((segment) => Number.parseInt(segment, 10));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts as [number, number, number, number];
  if (a === 0) return true; // 0.0.0.0/8 (this network)
  if (a === 10) return true; // 10.0.0.0/8 (RFC 1918)
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local / cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC 1918)
  if (a === 192 && b === 0 && (parts[2] === 0 || parts[2] === 2)) return true; // 192.0.0.0/24, 192.0.2.0/24
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC 1918)
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 (benchmarking)
  if (a >= 224) return true; // multicast (224/4), reserved & broadcast (240/4)
  return false;
}

/** Extracts an embedded IPv4 address from IPv4-mapped IPv6 forms (e.g. `::ffff:127.0.0.1` or `::ffff:7f00:1`). */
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

/** Returns true when an IPv6 address is loopback, unspecified, link-local, unique-local, multicast, or mapped private IPv4. */
export function isBlockedIpv6(ip: string): boolean {
  const clean = stripBracketsAndTrailingDot(ip).split("%")[0] ?? "";
  if (!isIPv6(clean)) return false;
  if (clean === "::" || clean === "::1" || /^0+(:0+)*:0*1$/.test(clean) || /^0+(:0+)*$/.test(clean)) {
    return true;
  }
  const mapped = extractMappedIpv4(clean);
  if (mapped) return isBlockedIpv4(mapped);

  const firstGroup = clean.split(":")[0] ?? "";
  if (firstGroup) {
    const val = Number.parseInt(firstGroup, 16);
    if (Number.isFinite(val)) {
      if ((val & 0xfe00) === 0xfc00) return true; // fc00::/7 (unique local)
      if ((val & 0xffc0) === 0xfe80) return true; // fe80::/10 (link-local)
      if ((val & 0xff00) === 0xff00) return true; // ff00::/8 (multicast)
    }
  }
  return false;
}

export function isBlockedIpAddress(ip: string): boolean {
  const clean = stripBracketsAndTrailingDot(ip).split("%")[0] ?? "";
  if (isIPv4(clean)) return isBlockedIpv4(clean);
  if (isIPv6(clean)) return isBlockedIpv6(clean);
  return false;
}

/**
 * Validates that a URL uses http(s) and does not point to local files, loopback, or private networks.
 */
export function validatePublicHttpUrl(rawUrl: string): UrlValidationResult {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { ok: false, reason: "网址不能为空，请提供完整的 http:// 或 https:// 公开网页地址。" };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return {
      ok: false,
      reason: `无效的网址（${trimmed.slice(0, 120)}）。请提供完整的 http:// 或 https:// 地址；未发起网络请求。`,
    };
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return {
      ok: false,
      reason: `已拦截不允许的协议「${parsed.protocol}」：web_fetch 仅支持公开的 http:// 与 https:// 网页（禁止 file:// 等本地或非 HTTP 协议）。如需读取本地文件请改用 read 或 office_read_document；未发起网络请求。`,
    };
  }

  const host = stripBracketsAndTrailingDot(parsed.hostname);
  if (!host) {
    return { ok: false, reason: "网址缺少有效主机名，未发起网络请求。" };
  }

  if (BLOCKED_HOSTNAMES.has(host) || BLOCKED_SUFFIXES.some((suffix) => host.endsWith(suffix))) {
    return {
      ok: false,
      reason: `已拦截本机/内网主机（${host}）：为防止 SSRF，web_fetch 拒绝访问 localhost 及内网保留域名。未发起网络请求。`,
    };
  }

  if (isBlockedIpAddress(host)) {
    return {
      ok: false,
      reason: `已拦截回环或私网 IP 地址（${host}）：为防止 SSRF，web_fetch 仅允许访问公网地址（禁止 127.0.0.0/8、::1、10.x、172.16-31.x、192.168.x、169.254.x 等）。未发起网络请求。`,
    };
  }

  return { ok: true, url: parsed };
}

const defaultDnsLookup: DnsLookupFn = async (hostname) => {
  return lookup(hostname, { all: true, verbatim: true });
};

export type HostResolutionResult =
  | { readonly ok: true; readonly addresses: readonly ResolvedAddress[]; readonly viaFakeIpTun?: boolean }
  | { readonly ok: false; readonly reason: string };

export interface HostResolutionOptions {
  /** Override Fake-IP TUN detection in tests; defaults to live `hasActiveFakeIpTunInterface()`. */
  readonly allowFakeIpTun?: boolean;
}

/**
 * Resolves the hostname via DNS and ensures none of the target IP addresses are loopback/private.
 * Returns the validated addresses so the HTTP transport can pin connections to them and prevent
 * DNS-rebinding SSRF bypasses.
 *
 * When a verified local Fake-IP TUN interface (`198.18.0.0/15` on `utun*`/`tun*`) is active and
 * the target is a valid multi-label public domain (never an IP literal or local hostname), DNS
 * results exclusively in `198.18.0.0/15` are accepted as proxy-routed Fake-IP addresses.
 */
export async function assertPublicHostResolution(
  url: URL,
  dnsLookup: DnsLookupFn = defaultDnsLookup,
  options?: HostResolutionOptions,
): Promise<HostResolutionResult> {
  const host = stripBracketsAndTrailingDot(url.hostname);
  if (isIPv4(host) || isIPv6(host)) {
    return isBlockedIpAddress(host)
      ? {
          ok: false,
          reason: `已拦截回环或私网 IP 地址（${host}）：为防止 SSRF，未发起网络请求。`,
        }
      : { ok: true, addresses: [{ address: host, family: isIPv4(host) ? 4 : 6 }] };
  }

  let addresses: readonly ResolvedAddress[];
  try {
    addresses = await dnsLookup(host);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      reason: `无法解析域名「${host}」（${msg}）。请检查网址拼写或网络连接后重试；未发起页面抓取。`,
    };
  }

  if (addresses.length === 0) {
    return {
      ok: false,
      reason: `域名「${host}」未返回任何可用 IP 地址，未发起页面抓取。`,
    };
  }

  const publicDomain = isPublicDomainHostname(host);
  const fakeIpTunActive = publicDomain && (options?.allowFakeIpTun ?? hasActiveFakeIpTunInterface());
  let usedFakeIp = false;

  for (const entry of addresses) {
    if (isBlockedIpAddress(entry.address)) {
      if (fakeIpTunActive && isFakeIpBenchmarkIpv4(entry.address)) {
        usedFakeIp = true;
        continue;
      }
      return {
        ok: false,
        reason: `已拦截域名「${host}」：其 DNS 解析结果包含本机或私网地址（${entry.address}），为防止 SSRF 已中止访问。`,
      };
    }
  }

  return usedFakeIp ? { ok: true, addresses, viaFakeIpTun: true } : { ok: true, addresses };
}
