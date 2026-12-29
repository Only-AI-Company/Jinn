import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, extname, join } from "node:path";
import type {
  CatalogModelEntry,
  CatalogProviderEntry,
  ProviderIconAsset,
  ProviderIconCacheStatus,
  ProviderIconLookupInput,
  ProviderIconSyncResult,
} from "@shared/providerIconCatalog";

const DEFAULT_PROVIDERS_URL = "https://openrouter.ai/api/frontend/v1/public/catalog/all-providers";
const DEFAULT_MODELS_URL = "https://openrouter.ai/api/frontend/v1/public/catalog/catalog/models";
const REQUEST_TIMEOUT_MS = 20_000;
const ICON_TIMEOUT_MS = 10_000;
const MAX_ICON_BYTES = 512 * 1024;
const ICON_CONCURRENCY = 6;

interface CatalogSnapshot {
  readonly version: 1;
  readonly syncedAt: string;
  readonly providers: readonly CatalogProviderEntry[];
  readonly models: readonly CatalogModelEntry[];
}

interface IconManifestEntry {
  readonly fileName: string;
  readonly mimeType: string;
  readonly sourceUrl: string;
  readonly updatedAt: string;
  /** Absent on entries written before the flag existed; those are all favicons, i.e. full-colour images. */
  readonly mono?: boolean;
}

type IconManifest = Record<string, IconManifestEntry>;

interface IconCandidate {
  readonly url: string | null;
  readonly mono: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

function sanitizeSlug(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
}

function normalizeHost(rawUrl: string | null | undefined): string {
  if (!rawUrl) return "";
  try {
    return new URL(rawUrl).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return "";
  }
}

function isSafeHttpsUrl(rawUrl: string | null): URL | null {
  if (!rawUrl) return null;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:") return null;
    const host = parsed.hostname.toLowerCase();
    if (
      host === "localhost" ||
      host === "127.0.0.1" ||
      host === "::1" ||
      host.endsWith(".local") ||
      host.startsWith("10.") ||
      host.startsWith("192.168.")
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function detectImageMime(bytes: Buffer, contentTypeHeader: string | null): { mime: string; ext: string } | null {
  const header = (contentTypeHeader ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  if (bytes.length === 0 || bytes.length > MAX_ICON_BYTES) return null;

  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return { mime: "image/png", ext: "png" };
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { mime: "image/jpeg", ext: "jpg" };
  }
  if (
    bytes.length >= 12 &&
    bytes.subarray(0, 4).toString("ascii") === "RIFF" &&
    bytes.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return { mime: "image/webp", ext: "webp" };
  }
  if (bytes.subarray(0, 6).toString("ascii") === "GIF87a" || bytes.subarray(0, 6).toString("ascii") === "GIF89a") {
    return { mime: "image/gif", ext: "gif" };
  }
  if (bytes[0] === 0x00 && bytes[1] === 0x00 && bytes[2] === 0x01 && bytes[3] === 0x00) {
    return { mime: "image/x-icon", ext: "ico" };
  }
  const headText = bytes.subarray(0, 512).toString("utf8").trimStart();
  if (
    (header.includes("image/svg+xml") || headText.startsWith("<svg") || headText.startsWith("<?xml")) &&
    headText.includes("<svg") &&
    !headText.toLowerCase().includes("<script")
  ) {
    return { mime: "image/svg+xml", ext: "svg" };
  }
  return null;
}

function writeFileAtomic(targetPath: string, data: Buffer | string): void {
  const tmpPath = `${targetPath}.tmp.${process.pid}.${Date.now()}`;
  writeFileSync(tmpPath, data);
  renameSync(tmpPath, targetPath);
}

/**
 * Reads an icon body up to MAX_ICON_BYTES and no further: an oversized payload is cancelled
 * mid-stream instead of being downloaded in full and rejected afterwards.
 * Returns null when the body exceeds the cap; a connection error propagates to the caller.
 */
async function readIconBytes(res: Response): Promise<Buffer | null> {
  if (!res.body) return null;
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.byteLength;
    if (total > MAX_ICON_BYTES) {
      await reader.cancel();
      return null;
    }
  }
  return Buffer.concat(chunks);
}

function parseProvidersPayload(payload: unknown): CatalogProviderEntry[] {
  const root = isRecord(payload) && Array.isArray(payload.data) ? payload.data : Array.isArray(payload) ? payload : [];
  const entries: CatalogProviderEntry[] = [];
  for (const item of root) {
    if (!isRecord(item)) continue;
    const slugRaw = asString(item.slug) ?? asString(item.id);
    if (!slugRaw) continue;
    const slug = sanitizeSlug(slugRaw);
    if (!slug) continue;
    const icon = isRecord(item.icon) ? item.icon : null;
    entries.push({
      slug,
      name: asString(item.name) ?? slug,
      displayName: asString(item.displayName) ?? asString(item.display_name) ?? asString(item.name) ?? slug,
      baseUrl: asString(item.baseUrl) ?? asString(item.base_url),
      iconUrl: icon ? asString(icon.url) : asString(item.icon_url),
      iconKind: icon ? asString(icon.kind) : null,
      iconTreatment: icon ? asString(icon.treatment) : null,
    });
  }
  return entries;
}

function parseModelsPayload(payload: unknown): CatalogModelEntry[] {
  const root = isRecord(payload) && Array.isArray(payload.data) ? payload.data : Array.isArray(payload) ? payload : [];
  const entries: CatalogModelEntry[] = [];
  for (const item of root) {
    if (!isRecord(item)) continue;
    const slug = asString(item.slug) ?? asString(item.permaslug);
    if (!slug) continue;
    const endpoint = isRecord(item.endpoint) ? item.endpoint : null;
    const providerInfo = endpoint && isRecord(endpoint.provider_info) ? endpoint.provider_info : null;
    const providerIcon = providerInfo && isRecord(providerInfo.icon) ? providerInfo.icon : null;
    const reasoningConfig = isRecord(item.reasoning_config) ? item.reasoning_config : null;
    const efforts = Array.isArray(reasoningConfig?.supported_reasoning_efforts)
      ? reasoningConfig.supported_reasoning_efforts.filter((e): e is string => typeof e === "string" && e.trim().length > 0)
      : [];
    const providerSlugRaw = providerInfo ? asString(providerInfo.slug) : endpoint ? asString(endpoint.provider_permaslug) : null;
    entries.push({
      slug,
      name: asString(item.name) ?? slug,
      shortName: asString(item.short_name) ?? asString(item.name) ?? slug,
      author: asString(item.author),
      contextLength: asNumber(item.context_length),
      supportsReasoning: Boolean(item.supports_reasoning),
      reasoningEfforts: efforts,
      providerSlug: providerSlugRaw ? sanitizeSlug(providerSlugRaw) : null,
      providerDisplayName: providerInfo
        ? asString(providerInfo.displayName) ?? asString(providerInfo.name)
        : endpoint
          ? asString(endpoint.provider_display_name) ?? asString(endpoint.provider_name)
          : null,
      providerBaseUrl: providerInfo ? asString(providerInfo.baseUrl) : null,
      providerIconUrl: providerIcon ? asString(providerIcon.url) : null,
    });
  }
  return entries;
}

function normalizeToken(value: string): string {
  return value.trim().toLowerCase().replace(/[\s_]+/g, "-");
}

/**
 * Provider ids and display names (as `normalizeToken` leaves them) that are a catalog entry under
 * another slug. Exact matches only: a provider nobody listed gets no icon rather than a look-alike
 * brand.
 */
const GATEWAY_ALIAS_TO_SLUG: Readonly<Record<string, string>> = {
  // OpenAI
  "openai-codex": "openai",
  chatgpt: "openai",
  codex: "openai",
  // Anthropic
  claude: "anthropic",
  // Google
  google: "google-ai-studio",
  gemini: "google-ai-studio",
  "google-gemini": "google-ai-studio",
  vertex: "google-vertex",
  // Z.AI: the coding plans are served from other hosts than the catalog's api.z.ai
  zai: "z-ai",
  "z.ai": "z-ai",
  zhipu: "z-ai",
  "智谱": "z-ai",
  glm: "z-ai",
  "zai-coding-cn": "z-ai",
  "z.ai-coding-cn": "z-ai",
  "zai-coding-plan": "z-ai",
  "z.ai-coding-plan": "z-ai",
  // Moonshot / Kimi
  moonshot: "moonshotai",
  kimi: "moonshotai",
  "kimi-coding": "moonshotai",
  "moonshotai-cn": "moonshotai",
  // Regional plans whose API host differs from the catalog's
  "minimax-cn": "minimax",
  "xiaomi-token-plan-ams": "xiaomi",
  "xiaomi-token-plan-cn": "xiaomi",
  "xiaomi-token-plan-sgp": "xiaomi",
  "cloudflare-ai-gateway": "cloudflare",
  "cloudflare-workers-ai": "cloudflare",
  // xAI's catalog slug is spelled without the dash
  "x-ai": "xai",
  grok: "xai",
  // Qwen and the Alibaba endpoints that serve it
  qwen: "qwen",
  "通义千问": "qwen",
  通义: "qwen",
  "qwen-token-plan": "qwen",
  "qwen-token-plan-cn": "qwen",
  "qwen-token-plan-individual": "qwen",
  "qwen-token-plan-individual-cn": "qwen",
  dashscope: "qwen",
  bailian: "qwen",
  // Gateways the catalog does not carry at all: SUPPLEMENT_PROVIDERS below
  opencode: "opencode-go",
  ark: "volcengine",
  "volcengine-ark": "volcengine",
  "火山引擎": "volcengine",
  "火山方舟": "volcengine",
  antling: "ant-ling",
  百灵: "ant-ling",
  vercel: "vercel-ai-gateway",
};

/**
 * Gateways OpenRouter's catalog does not list, each with the icon its own site publishes. They have a
 * catalog entry's shape, so matching, syncing and caching treat them exactly like catalog providers.
 * `baseUrl` is only read for host matching: 火山引擎 is reached through `*.volces.com` API hosts.
 */
const SUPPLEMENT_PROVIDERS: readonly CatalogProviderEntry[] = [
  {
    slug: "opencode-go",
    name: "OpenCode",
    displayName: "OpenCode",
    baseUrl: "https://opencode.ai",
    iconUrl: "https://opencode.ai/favicon.svg",
    iconKind: "site",
    iconTreatment: "color",
  },
  {
    slug: "volcengine",
    name: "Volcengine",
    displayName: "火山引擎",
    baseUrl: "https://volces.com",
    iconUrl: "https://portal.volccdn.com/obj/volcfe/misc/favicon.png",
    iconKind: "site",
    iconTreatment: "color",
  },
  {
    slug: "ant-ling",
    name: "Ant Ling",
    displayName: "Ant Ling",
    baseUrl: "https://api.ant-ling.com",
    iconUrl: "https://www.ant-ling.com/favicon.ico",
    iconKind: "site",
    iconTreatment: "color",
  },
  {
    // The mark github.com/copilot itself declares. It is a single dark shape, so it takes the text colour.
    slug: "github-copilot",
    name: "GitHub",
    displayName: "GitHub Copilot",
    baseUrl: "https://githubcopilot.com",
    iconUrl: "https://github.githubassets.com/favicons/favicon.svg",
    iconKind: "site",
    iconTreatment: "mono",
  },
  {
    slug: "huggingface",
    name: "Hugging Face",
    displayName: "Hugging Face",
    baseUrl: "https://huggingface.co",
    iconUrl: "https://huggingface.co/front/assets/huggingface_logo-noborder.svg",
    iconKind: "site",
    iconTreatment: "color",
  },
  {
    slug: "openrouter",
    name: "OpenRouter",
    displayName: "OpenRouter",
    baseUrl: "https://openrouter.ai",
    iconUrl: "https://openrouter.ai/apple-touch-icon.png",
    iconKind: "site",
    iconTreatment: "color",
  },
  {
    slug: "qwen",
    name: "Qwen",
    displayName: "Qwen",
    baseUrl: "https://qwen.ai",
    iconUrl: "https://qwen.ai/favicon.ico",
    iconKind: "site",
    iconTreatment: "color",
  },
  {
    slug: "vercel-ai-gateway",
    name: "Vercel",
    displayName: "Vercel AI Gateway",
    baseUrl: "https://vercel.sh",
    iconUrl: "https://vercel.com/favicon.ico",
    iconKind: "site",
    iconTreatment: "color",
  },
];

export class ProviderIconCatalogService {
  private readonly cacheDir: string;
  private readonly iconsDir: string;
  private readonly snapshotPath: string;
  private readonly manifestPath: string;
  private readonly providersUrl: string;
  private readonly modelsUrl: string;

  private snapshot: CatalogSnapshot | null = null;
  private manifest: IconManifest = {};
  private lastError: string | null = null;
  private syncInFlight: Promise<ProviderIconSyncResult> | null = null;

  constructor(
    userDataDir: string,
    options?: {
      readonly providersUrl?: string;
      readonly modelsUrl?: string;
    },
  ) {
    this.cacheDir = join(userDataDir, "catalog-cache");
    this.iconsDir = join(this.cacheDir, "icons");
    this.snapshotPath = join(this.cacheDir, "openrouter-catalog.json");
    this.manifestPath = join(this.cacheDir, "icons-manifest.json");
    this.providersUrl = options?.providersUrl ?? DEFAULT_PROVIDERS_URL;
    this.modelsUrl = options?.modelsUrl ?? DEFAULT_MODELS_URL;
    this.loadFromDisk();
  }

  private loadFromDisk(): void {
    try {
      if (existsSync(this.snapshotPath)) {
        const raw = JSON.parse(readFileSync(this.snapshotPath, "utf8")) as CatalogSnapshot;
        if (raw && raw.version === 1 && Array.isArray(raw.providers) && Array.isArray(raw.models)) {
          this.snapshot = raw;
        }
      }
    } catch {
      this.snapshot = null;
    }

    try {
      if (existsSync(this.manifestPath)) {
        const raw = JSON.parse(readFileSync(this.manifestPath, "utf8")) as IconManifest;
        if (raw && typeof raw === "object") {
          this.manifest = raw;
        }
      }
    } catch {
      this.manifest = {};
    }
  }

  private persistManifest(): void {
    mkdirSync(this.iconsDir, { recursive: true });
    writeFileAtomic(this.manifestPath, JSON.stringify(this.manifest, null, 2));
  }

  getStatus(): ProviderIconCacheStatus {
    let cachedCount = 0;
    if (existsSync(this.iconsDir)) {
      try {
        const files = new Set(readdirSync(this.iconsDir));
        for (const entry of Object.values(this.manifest)) {
          if (entry && files.has(basename(entry.fileName))) {
            cachedCount += 1;
          }
        }
      } catch {
        cachedCount = 0;
      }
    }
    return {
      syncedAt: this.snapshot?.syncedAt ?? null,
      providerCount: this.snapshot?.providers.length ?? 0,
      modelCount: this.snapshot?.models.length ?? 0,
      cachedIconCount: cachedCount,
      lastError: this.lastError,
    };
  }

  private matchProviderEntry(input: ProviderIconLookupInput): CatalogProviderEntry | null {
    const bySlug = new Map<string, CatalogProviderEntry>();
    const byHost = new Map<string, CatalogProviderEntry>();
    for (const p of [...(this.snapshot?.providers ?? []), ...SUPPLEMENT_PROVIDERS]) {
      bySlug.set(p.slug.toLowerCase(), p);
      const host = normalizeHost(p.baseUrl);
      if (host && !byHost.has(host)) byHost.set(host, p);
    }

    const tokens = [input.provider, input.providerName]
      .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
      .map(normalizeToken);
    for (const token of tokens) {
      const byId = bySlug.get(sanitizeSlug(token));
      if (byId) return byId;
      const aliased = bySlug.get(GATEWAY_ALIAS_TO_SLUG[token] ?? "");
      if (aliased) return aliased;
    }

    const inputHost = normalizeHost(input.baseUrl);
    if (inputHost) {
      const exact = byHost.get(inputHost);
      if (exact) return exact;
      for (const [host, entry] of byHost) {
        if (inputHost.endsWith(`.${host}`) || host.endsWith(`.${inputHost}`)) return entry;
      }
    }

    return null;
  }

  private readCachedIcon(slug: string): { dataUrl: string; mono: boolean } | null {
    const entry = this.manifest[slug];
    if (!entry) return null;
    const safeName = basename(entry.fileName);
    if (safeName !== entry.fileName) return null;
    const filePath = join(this.iconsDir, safeName);
    if (!existsSync(filePath)) return null;
    try {
      const bytes = readFileSync(filePath);
      if (bytes.length === 0 || bytes.length > MAX_ICON_BYTES) return null;
      return { dataUrl: `data:${entry.mimeType};base64,${bytes.toString("base64")}`, mono: entry.mono === true };
    } catch {
      return null;
    }
  }

  lookupIcon(input: ProviderIconLookupInput): ProviderIconAsset {
    const matched = this.matchProviderEntry(input);
    if (!matched) return { slug: "", providerName: null, dataUrl: null, mono: false };
    const cached = this.readCachedIcon(matched.slug);
    return {
      slug: matched.slug,
      providerName: matched.displayName || matched.name,
      dataUrl: cached?.dataUrl ?? null,
      mono: cached?.mono ?? false,
    };
  }

  /** Read-only model search over the synced snapshot; no network, no new storage. */
  listCatalogModels(query?: string, authorHint?: string): readonly CatalogModelEntry[] {
    const models = this.snapshot?.models ?? [];
    const q = query?.trim().toLowerCase() ?? "";
    // Author ids arrive as Jinn provider ids, which drop the hyphens the catalog slug carries
    // ("primeintellect" vs "prime-intellect"); comparing both sides hyphen-free matches them.
    const author = authorHint?.trim().toLowerCase().replace(/[-_\s]+/g, "") ?? "";
    const stripped = (value: string): string => value.toLowerCase().replace(/[-_\s]+/g, "");
    const matched = models.filter((m) => {
      if (author) {
        const inAuthor = m.author ? stripped(m.author).includes(author) : false;
        const inProvider = m.providerSlug ? stripped(m.providerSlug).includes(author) : false;
        if (!inAuthor && !inProvider) return false;
      }
      if (!q) return true;
      return m.slug.toLowerCase().includes(q) || m.name.toLowerCase().includes(q) || m.shortName.toLowerCase().includes(q);
    });
    // A page renders this list: past a few hundred rows it stops being decoration.
    return matched.slice(0, 200);
  }

  private async fetchJson(url: string): Promise<unknown> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const res = await fetch(url, {
        signal: controller.signal,
        headers: { Accept: "application/json" },
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} from ${url}`);
      }
      return await res.json();
    } finally {
      clearTimeout(timer);
    }
  }

  /** The catalog publishes its brand icons as root-relative paths; they live on the catalog's own origin. */
  private absoluteIconUrl(rawUrl: string | null): string | null {
    if (!rawUrl) return null;
    if (!rawUrl.startsWith("/")) return rawUrl;
    try {
      return new URL(rawUrl, this.providersUrl).toString();
    } catch {
      return null;
    }
  }

  private async cacheSingleIcon(slug: string, candidate: IconCandidate): Promise<"downloaded" | "skipped" | "failed"> {
    const safeUrl = isSafeHttpsUrl(this.absoluteIconUrl(candidate.url));
    if (!safeUrl) return "skipped";

    const urlHash = createHash("sha256").update(safeUrl.toString()).digest("hex").slice(0, 12);
    const existing = this.manifest[slug];
    if (existing && existing.sourceUrl === safeUrl.toString()) {
      const existingPath = join(this.iconsDir, basename(existing.fileName));
      if (existsSync(existingPath)) {
        return "skipped";
      }
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ICON_TIMEOUT_MS);
    try {
      const res = await fetch(safeUrl.toString(), { signal: controller.signal });
      if (!res.ok) return "failed";
      const bytes = await readIconBytes(res);
      if (!bytes) return "failed";
      const detected = detectImageMime(bytes, res.headers.get("content-type"));
      if (!detected) return "failed";

      mkdirSync(this.iconsDir, { recursive: true });
      const fileName = `${slug}-${urlHash}.${detected.ext}`;
      const targetPath = join(this.iconsDir, fileName);
      writeFileAtomic(targetPath, bytes);

      if (existing && existing.fileName !== fileName) {
        const oldPath = join(this.iconsDir, basename(existing.fileName));
        if (oldPath.startsWith(this.iconsDir) && extname(oldPath) && existsSync(oldPath)) {
          try {
            rmSync(oldPath, { force: true });
          } catch {
            // Keep cache resilient on cleanup errors
          }
        }
      }

      this.manifest[slug] = {
        fileName,
        mimeType: detected.mime,
        sourceUrl: safeUrl.toString(),
        updatedAt: new Date().toISOString(),
        mono: candidate.mono,
      };
      return "downloaded";
    } catch {
      return "failed";
    } finally {
      clearTimeout(timer);
    }
  }

  /** Always fetches the catalog; icons already on disk are recognised by their address and not fetched again. */
  async syncCatalogAndIcons(): Promise<ProviderIconSyncResult> {
    if (this.syncInFlight) return this.syncInFlight;
    this.syncInFlight = this.runSync().finally(() => {
      this.syncInFlight = null;
    });
    return this.syncInFlight;
  }

  private async runSync(): Promise<ProviderIconSyncResult> {
    try {
      const [providersPayload, modelsPayload] = await Promise.all([
        this.fetchJson(this.providersUrl),
        this.fetchJson(this.modelsUrl).catch(() => null),
      ]);

      const providers = parseProvidersPayload(providersPayload);
      const models = modelsPayload ? parseModelsPayload(modelsPayload) : (this.snapshot?.models ?? []);
      if (providers.length === 0) {
        throw new Error("OpenRouter 供应商目录为空");
      }

      const syncedAt = new Date().toISOString();
      const nextSnapshot: CatalogSnapshot = {
        version: 1,
        syncedAt,
        providers,
        models,
      };

      mkdirSync(this.cacheDir, { recursive: true });
      writeFileAtomic(this.snapshotPath, JSON.stringify(nextSnapshot, null, 2));
      this.snapshot = nextSnapshot;

      const iconCandidates = new Map<string, IconCandidate>();
      for (const p of [...providers, ...SUPPLEMENT_PROVIDERS]) {
        iconCandidates.set(p.slug, { url: p.iconUrl, mono: p.iconTreatment === "mono" });
      }
      for (const m of models) {
        if (m.providerSlug && !iconCandidates.has(m.providerSlug) && m.providerIconUrl) {
          iconCandidates.set(m.providerSlug, { url: m.providerIconUrl, mono: false });
        }
      }

      let downloadedIcons = 0;
      let skippedIcons = 0;
      let failedIcons = 0;
      const queue = [...iconCandidates.entries()];

      const workers = Array.from({ length: Math.min(ICON_CONCURRENCY, Math.max(1, queue.length)) }, async () => {
        while (queue.length > 0) {
          const item = queue.shift();
          if (!item) break;
        const [slug, candidate] = item;
        const outcome = await this.cacheSingleIcon(slug, candidate);
          if (outcome === "downloaded") downloadedIcons += 1;
          else if (outcome === "skipped") skippedIcons += 1;
          else failedIcons += 1;
        }
      });
      await Promise.all(workers);

      this.persistManifest();
      this.lastError = null;

      return {
        status: this.getStatus(),
        downloadedIcons,
        skippedIcons,
        failedIcons,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : "同步 OpenRouter 目录失败";
      this.lastError = message;
      return {
        status: this.getStatus(),
        downloadedIcons: 0,
        skippedIcons: 0,
        failedIcons: 0,
      };
    }
  }
}
