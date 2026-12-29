export interface WebSearchResult {
  readonly title: string;
  readonly url: string;
  readonly snippet: string;
}

export interface ExtractedWebPage {
  readonly title: string;
  readonly text: string;
}

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  nbsp: " ",
  amp: "&",
  lt: "<",
  gt: ">",
  quot: "\"",
  apos: "'",
  "#39": "'",
  mdash: "—",
  ndash: "–",
  hellip: "…",
  copy: "©",
  reg: "®",
  trade: "™",
  middot: "·",
  bull: "•",
  laquo: "«",
  raquo: "»",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
};

export function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    })
    .replace(/&#(\d+);/g, (_m, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    })
    .replace(/&([a-zA-Z]+);/g, (match, name: string) => {
      const found = NAMED_ENTITIES[name.toLowerCase()];
      return found !== undefined ? found : match;
    });
}

function stripTags(html: string): string {
  return decodeHtmlEntities(html.replace(/<[^>]+>/g, " "))
    .replace(/[ \t\r\f\v]+/g, " ")
    .trim();
}

function removeBlocks(html: string, tags: readonly string[]): string {
  let out = html.replace(/<!--[\s\S]*?-->/g, "");
  for (const tag of tags) {
    const re = new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}>`, "gi");
    out = out.replace(re, " ");
  }
  return out;
}

function htmlFragmentToText(fragment: string): string {
  const cleaned = removeBlocks(fragment, [
    "script",
    "style",
    "noscript",
    "template",
    "svg",
    "iframe",
    "nav",
    "footer",
    "aside",
  ]);

  const structured = cleaned
    .replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_m, level: string, inner: string) => {
      const text = stripTags(inner);
      return text ? `\n\n${"#".repeat(Number(level))} ${text}\n\n` : "\n";
    })
    .replace(/<li\b[^>]*>([\s\S]*?)<\/li>/gi, (_m, inner: string) => {
      const text = stripTags(inner);
      return text ? `\n- ${text}` : "";
    })
    .replace(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi, (_m, inner: string) => {
      const cells = Array.from(inner.matchAll(/<t[hd]\b[^>]*>([\s\S]*?)<\/t[hd]>/gi))
        .map((m) => stripTags(m[1] ?? ""))
        .filter(Boolean);
      return cells.length > 0 ? `\n${cells.join(" | ")}` : "\n";
    })
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<hr\s*\/?>/gi, "\n---\n")
    .replace(/<\/(p|div|section|article|main|header|blockquote|pre|table|ul|ol|dl|dt|dd)>/gi, "\n")
    .replace(/<[^>]+>/g, " ");

  const decoded = decodeHtmlEntities(structured);
  const lines = decoded
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t\f\v]+/g, " ").trim());

  const compact: string[] = [];
  let blankRun = 0;
  for (const line of lines) {
    if (!line) {
      blankRun += 1;
      if (blankRun <= 1 && compact.length > 0) compact.push("");
    } else {
      blankRun = 0;
      compact.push(line);
    }
  }
  return compact.join("\n").trim();
}

/**
 * Extracts a clean title and readable plain text from raw HTML, stripping scripts, styles, and navigation chrome.
 */
export function extractReadableTextFromHtml(html: string): ExtractedWebPage {
  const titleMatch = html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch?.[1] ? stripTags(titleMatch[1]) : "";

  const mainMatch = html.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i) ?? html.match(/<article\b[^>]*>([\s\S]*?)<\/article>/i);
  if (mainMatch?.[1]) {
    const mainText = htmlFragmentToText(mainMatch[1]);
    if (mainText.length >= 200) {
      return { title, text: mainText };
    }
  }

  const bodyMatch = html.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i);
  const bodySource = bodyMatch?.[1] ?? html;
  // Strip top-level header chrome when reading the whole body; keep fallback if stripping empties the page.
  const withoutHeader = removeBlocks(bodySource, ["header"]);
  const primaryText = htmlFragmentToText(withoutHeader);
  if (primaryText.length > 0) {
    return { title, text: primaryText };
  }
  return { title, text: htmlFragmentToText(bodySource) };
}

const ANTI_BOT_PATTERNS = [
  /anomaly-modal/i,
  /Unfortunately,\s*bots\s+use\s+DuckDuckGo/i,
  /Please\s+complete\s+the\s+following\s+challenge/i,
  /confirm\s+this\s+search\s+was\s+made\s+by\s+a\s+human/i,
  /g-recaptcha|h-captcha|cf-turnstile/i,
  /If this persists,\s*please\s+email\s+us/i,
];

export function isDuckDuckGoChallengePage(html: string): boolean {
  return ANTI_BOT_PATTERNS.some((pattern) => pattern.test(html));
}

export function isDuckDuckGoNoResultsPage(html: string): boolean {
  return /class="[^"]*\bno-results\b[^"]*"|No\s+results\.|未找到相关结果/i.test(html);
}

function unwrapDuckDuckGoUrl(rawHref: string): string {
  const decoded = decodeHtmlEntities(rawHref).trim();
  if (!decoded) return "";
  if (decoded.startsWith("http://") || decoded.startsWith("https://")) {
    try {
      const parsed = new URL(decoded);
      const uddg = parsed.searchParams.get("uddg");
      if (uddg && (uddg.startsWith("http://") || uddg.startsWith("https://"))) return uddg;
      return decoded;
    } catch {
      return decoded;
    }
  }
  if (decoded.startsWith("//")) {
    return unwrapDuckDuckGoUrl(`https:${decoded}`);
  }
  if (decoded.startsWith("/")) {
    try {
      const parsed = new URL(`https://html.duckduckgo.com${decoded}`);
      const uddg = parsed.searchParams.get("uddg");
      if (uddg && (uddg.startsWith("http://") || uddg.startsWith("https://"))) return uddg;
    } catch {
      return "";
    }
  }
  return "";
}

/**
 * Parses DuckDuckGo HTML endpoint search results into clean title/URL/snippet entries.
 */
export function parseDuckDuckGoHtml(html: string, maxResults: number): readonly WebSearchResult[] {
  const results: WebSearchResult[] = [];
  const seenUrls = new Set<string>();
  // Split roughly by result containers while tolerating minor markup variations on html.duckduckgo.com.
  const blocks = html.split(/<div[^>]*class="[^"]*\bresult\b[^"]*"[^>]*>/i).slice(1);

  for (const block of blocks) {
    if (results.length >= maxResults) break;
    if (/\bresult--ad\b|duckduckgo\.com\/y\.js/i.test(block.slice(0, 400))) continue;

    const linkMatch =
      block.match(/<a[^>]*class="[^"]*\bresult__a\b[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i) ??
      block.match(/<a[^>]*href="([^"]+)"[^>]*class="[^"]*\bresult__a\b[^"]*"[^>]*>([\s\S]*?)<\/a>/i);
    if (!linkMatch?.[1] || !linkMatch[2]) continue;

    const url = unwrapDuckDuckGoUrl(linkMatch[1]);
    if (!url || (!url.startsWith("http://") && !url.startsWith("https://"))) continue;
    if (seenUrls.has(url)) continue;

    const title = stripTags(linkMatch[2]);
    if (!title) continue;

    const snippetMatch = block.match(/<(?:a|div|span)[^>]*class="[^"]*\bresult__snippet\b[^"]*"[^>]*>([\s\S]*?)<\/(?:a|div|span)>/i);
    const snippet = snippetMatch?.[1] ? stripTags(snippetMatch[1]) : "";

    seenUrls.add(url);
    results.push({ title, url, snippet });
  }

  return results;
}
