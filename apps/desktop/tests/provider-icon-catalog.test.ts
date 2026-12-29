import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProviderIconCatalogService } from "../src/main/providerIcons/catalogService";

/**
 * Gateway logos are an optional feature. Its icons come from OpenRouter's catalog, which publishes
 * them as root-relative paths and lists none of several gateways Jinn ships; a lookup has to name the
 * right brand or none at all.
 */

const PROVIDERS_URL = "https://openrouter.ai/api/frontend/v1/public/catalog/all-providers";
const MODELS_URL = "https://openrouter.ai/api/frontend/v1/public/catalog/catalog/models";

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(8)]);
const ICO = Buffer.concat([Buffer.from([0x00, 0x00, 0x01, 0x00, 0x03, 0x00]), Buffer.alloc(8)]);
const MONO_SVG = Buffer.from('<svg fill="currentColor" viewBox="0 0 24 24"><path d="M0 0h24v24H0z"/></svg>');
const COLOR_SVG = Buffer.from('<svg viewBox="0 0 24 24"><path fill="#123456" d="M0 0h24v24H0z"/></svg>');

const CATALOG_PROVIDERS = [
  {
    slug: "openai",
    name: "OpenAI",
    baseUrl: "https://api.openai.com/v1",
    icon: { url: "/images/icons/brands/openai.svg?v=1", kind: "registry", treatment: "mono" },
  },
  {
    slug: "z-ai",
    name: "Z.AI",
    baseUrl: "https://api.z.ai/api/paas/v4",
    icon: { url: "/images/icons/brands/z-ai.svg?v=1", kind: "registry", treatment: "light-dark" },
  },
  {
    slug: "groq",
    name: "Groq",
    baseUrl: "https://api.groq.com/openai/v1",
    icon: { url: "https://icons.example/groq.png", kind: "favicon", treatment: "color" },
  },
];

/** The gateways the feature lists itself, next to the catalog. */
const SUPPLEMENTED_GATEWAYS = [
  "opencode-go",
  "volcengine",
  "ant-ling",
  "github-copilot",
  "huggingface",
  "openrouter",
  "qwen",
  "vercel-ai-gateway",
];

const ICON_ROUTES: Record<string, readonly [Buffer, string] | undefined> = {
  "https://openrouter.ai/images/icons/brands/openai.svg?v=1": [MONO_SVG, "image/svg+xml"],
  "https://openrouter.ai/images/icons/brands/z-ai.svg?v=1": [COLOR_SVG, "image/svg+xml"],
  "https://icons.example/groq.png": [PNG, "image/png"],
  "https://opencode.ai/favicon.svg": [COLOR_SVG, "image/svg+xml"],
  "https://portal.volccdn.com/obj/volcfe/misc/favicon.png": [PNG, "image/png"],
  "https://www.ant-ling.com/favicon.ico": [ICO, "image/vnd.microsoft.icon"],
  "https://github.githubassets.com/favicons/favicon.svg": [MONO_SVG, "image/svg+xml"],
  "https://huggingface.co/front/assets/huggingface_logo-noborder.svg": [COLOR_SVG, "image/svg+xml"],
  "https://openrouter.ai/apple-touch-icon.png": [PNG, "image/png"],
  "https://qwen.ai/favicon.ico": [ICO, "image/vnd.microsoft.icon"],
  "https://vercel.com/favicon.ico": [ICO, "image/vnd.microsoft.icon"],
};

const tempDirs: string[] = [];
const requested: string[] = [];

afterEach(() => {
  vi.unstubAllGlobals();
  requested.length = 0;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function catalogFixture(): string {
  const userDataDir = mkdtempSync(join(tmpdir(), "jinn-provider-icons-"));
  tempDirs.push(userDataDir);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request): Promise<Response> => {
      const url = input instanceof Request ? input.url : String(input);
      requested.push(url);
      if (url === PROVIDERS_URL) return Response.json({ data: CATALOG_PROVIDERS });
      if (url === MODELS_URL) return Response.json({ data: [] });
      const route = ICON_ROUTES[url];
      return route
        ? new Response(new Uint8Array(route[0]), { headers: { "Content-Type": route[1] } })
        : new Response(null, { status: 404 });
    }),
  );
  return userDataDir;
}

async function syncedService(): Promise<{ service: ProviderIconCatalogService; userDataDir: string }> {
  const userDataDir = catalogFixture();
  const service = new ProviderIconCatalogService(userDataDir);
  const result = await service.syncCatalogAndIcons();
  expect(result.status.lastError).toBeNull();
  return { service, userDataDir };
}

describe("provider icon catalog", () => {
  it("downloads the brand icons the catalog publishes as root-relative paths", async () => {
    const { service } = await syncedService();

    expect(requested).toContain("https://openrouter.ai/images/icons/brands/openai.svg?v=1");
    const zai = service.lookupIcon({ provider: "zai-coding-cn", providerName: "Z.AI Coding CN" });
    expect(zai.slug).toBe("z-ai");
    expect(zai.dataUrl).toMatch(/^data:image\/svg\+xml;base64,/);
    expect(zai.mono).toBe(false);
    expect(service.getStatus().cachedIconCount).toBe(CATALOG_PROVIDERS.length + SUPPLEMENTED_GATEWAYS.length);
  });

  it("reports a mono glyph, and keeps reporting it after a restart", async () => {
    const { userDataDir } = await syncedService();

    const before = new ProviderIconCatalogService(userDataDir).lookupIcon({ provider: "openai" });
    expect(before.dataUrl).toMatch(/^data:image\/svg\+xml;base64,/);
    expect(before.mono).toBe(true);

    const manifest = JSON.parse(readFileSync(join(userDataDir, "catalog-cache", "icons-manifest.json"), "utf8")) as {
      openai: { mono?: boolean };
    };
    expect(manifest.openai.mono).toBe(true);
  });

  it("reads an icon cached before the mono flag existed", async () => {
    const { userDataDir } = await syncedService();
    const manifestPath = join(userDataDir, "catalog-cache", "icons-manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, { mono?: boolean }>;
    for (const entry of Object.values(manifest)) delete entry.mono;
    writeFileSync(manifestPath, JSON.stringify(manifest));

    const legacy = new ProviderIconCatalogService(userDataDir).lookupIcon({ provider: "openai" });
    expect(legacy.slug).toBe("openai");
    expect(legacy.dataUrl).toMatch(/^data:image\/svg\+xml;base64,/);
    expect(legacy.mono).toBe(false);
  });

  it("syncs again whenever asked: an icon that could not be fetched last time is fetched now", async () => {
    const qwenUrl = "https://qwen.ai/favicon.ico";
    const userDataDir = catalogFixture();
    const service = new ProviderIconCatalogService(userDataDir);
    const route = ICON_ROUTES[qwenUrl];
    delete ICON_ROUTES[qwenUrl];
    try {
      const first = await service.syncCatalogAndIcons();
      expect(first.status.lastError).toBeNull();
      expect(first.failedIcons).toBe(1);
      expect(service.lookupIcon({ provider: "qwen" }).dataUrl).toBeNull();
    } finally {
      if (route) ICON_ROUTES[qwenUrl] = route;
    }

    const second = await service.syncCatalogAndIcons();
    expect(second.downloadedIcons).toBe(1);
    expect(second.failedIcons).toBe(0);
    expect(service.lookupIcon({ provider: "qwen" }).dataUrl).toMatch(/^data:image\/x-icon;base64,/);
  });

  it("recognises a provider by id, by a listed name, or by its API host", async () => {
    const { service } = await syncedService();

    expect(service.lookupIcon({ provider: "groq" }).slug).toBe("groq");
    expect(service.lookupIcon({ provider: "custom-1", providerName: "Z.AI Coding CN" }).slug).toBe("z-ai");
    expect(
      service.lookupIcon({ provider: "my-ark", providerName: "自建", baseUrl: "https://ark.cn-beijing.volces.com/api/coding/v3" })
        .slug,
    ).toBe("volcengine");
    expect(service.lookupIcon({ provider: "my-relay", baseUrl: "https://ai-gateway.vercel.sh" }).slug).toBe("vercel-ai-gateway");
  });

  it("gives an unlisted provider no icon at all, even when its name mentions a known brand", async () => {
    const { service } = await syncedService();

    const proxy = service.lookupIcon({
      provider: "my-proxy",
      providerName: "My OpenAI Proxy",
      baseUrl: "https://proxy.example.com/v1",
    });
    expect(proxy).toEqual({ slug: "", providerName: null, dataUrl: null, mono: false });
  });

  it("gives every gateway the catalog does not list the icon its own site publishes", async () => {
    const { service } = await syncedService();

    for (const slug of SUPPLEMENTED_GATEWAYS) {
      const icon = service.lookupIcon({ provider: slug });
      expect(icon.slug, slug).toBe(slug);
      expect(icon.dataUrl, slug).toMatch(/^data:image\/(svg\+xml|png|x-icon);base64,/);
    }
    expect(service.lookupIcon({ provider: "opencode" }).slug).toBe("opencode-go");
    expect(service.lookupIcon({ provider: "qwen-token-plan-cn", providerName: "Qwen Token Plan Team CN" }).slug).toBe("qwen");
    // The mark github.com/copilot declares is a single dark shape: it has to take the text colour.
    expect(service.lookupIcon({ provider: "github-copilot" }).mono).toBe(true);
    expect(service.lookupIcon({ provider: "volcengine", providerName: "火山引擎" }).providerName).toBe("火山引擎");
  });

  it("answers a gateway it knows before any icon is on disk, without inventing one", async () => {
    const service = new ProviderIconCatalogService(catalogFixture());

    expect(service.lookupIcon({ provider: "opencode-go" })).toEqual({
      slug: "opencode-go",
      providerName: "OpenCode",
      dataUrl: null,
      mono: false,
    });
    expect(service.lookupIcon({ provider: "openai" })).toEqual({ slug: "", providerName: null, dataUrl: null, mono: false });
  });
});
describe("listCatalogModels", () => {
  function serviceWithSnapshot(models: readonly unknown[]): ProviderIconCatalogService {
    const userDataDir = catalogFixture();
    const cacheDir = join(userDataDir, "catalog-cache");
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(
      join(cacheDir, "openrouter-catalog.json"),
      JSON.stringify({ version: 1, syncedAt: "2026-12-20T00:00:00.000Z", providers: [], models }),
    );
    return new ProviderIconCatalogService(userDataDir);
  }

  // The snapshot on disk is the parsed (camelCase) shape parseModelsPayload writes.
  const SNAPSHOT_MODELS = [
    { slug: "z-ai/glm-5", name: "Z.AI: GLM-5", shortName: "GLM-5", author: "z-ai", contextLength: 200_000, supportsReasoning: true, reasoningEfforts: ["high"], providerSlug: "z-ai", providerDisplayName: "Z.AI", providerBaseUrl: null, providerIconUrl: null },
    { slug: "deepseek/deepseek-chat", name: "DeepSeek: DeepSeek Chat", shortName: "DeepSeek Chat", author: "deepseek", contextLength: 128_000, supportsReasoning: false, reasoningEfforts: [], providerSlug: "deepseek", providerDisplayName: "DeepSeek", providerBaseUrl: null, providerIconUrl: null },
    { slug: "prime-intellect/intellect-4", name: "Prime Intellect: INTELLECT-4 (free)", shortName: "INTELLECT-4 (free)", author: "prime-intellect", contextLength: 1_048_576, supportsReasoning: true, reasoningEfforts: ["max"], providerSlug: "primeintellect", providerDisplayName: "Prime Intellect", providerBaseUrl: null, providerIconUrl: null },
  ];

  it("reads only the synced snapshot: no network, no new files", () => {
    const service = serviceWithSnapshot(SNAPSHOT_MODELS);
    expect(service.listCatalogModels()).toHaveLength(3);
    // The stubbed fetch records every call; the sync URL must not have been touched.
    expect(requested.filter((url) => url === PROVIDERS_URL)).toHaveLength(0);
  });

  it("filters by query across slug, name and short name, case-insensitively", () => {
    const service = serviceWithSnapshot(SNAPSHOT_MODELS);
    expect(service.listCatalogModels("intellect").map((m) => m.slug)).toEqual(["prime-intellect/intellect-4"]);
    expect(service.listCatalogModels("INTELLECT-4").map((m) => m.slug)).toEqual(["prime-intellect/intellect-4"]);
    expect(service.listCatalogModels("glm").map((m) => m.slug)).toEqual(["z-ai/glm-5"]);
    expect(service.listCatalogModels("deepseek/deepseek-chat")).toHaveLength(1);
    expect(service.listCatalogModels("no-such-model")).toEqual([]);
  });

  it("filters by author or provider slug, case-insensitively, and combines with query", () => {
    const service = serviceWithSnapshot(SNAPSHOT_MODELS);
    expect(service.listCatalogModels(undefined, "PRIMEINTELLECT").map((m) => m.slug)).toEqual(["prime-intellect/intellect-4"]);
    expect(service.listCatalogModels(undefined, "prime-intellect").map((m) => m.slug)).toEqual(["prime-intellect/intellect-4"]);
    expect(service.listCatalogModels(undefined, "deepseek")).toHaveLength(1);
    expect(service.listCatalogModels("chat", "z-ai")).toEqual([]);
  });

  it("caps the list at 200 entries", () => {
    const many = Array.from({ length: 260 }, (_, i) => ({
      slug: `prov/model-${i}`,
      name: `Model ${i}`,
      shortName: `Model ${i}`,
      contextLength: 1000,
      supportsReasoning: false,
      reasoningEfforts: [],
      author: null,
      providerSlug: null,
      providerDisplayName: null,
      providerBaseUrl: null,
      providerIconUrl: null,
    }));
    expect(serviceWithSnapshot(many).listCatalogModels()).toHaveLength(200);
  });

  it("is empty before any sync has run", () => {
    expect(new ProviderIconCatalogService(catalogFixture()).listCatalogModels()).toEqual([]);
  });
});

describe("oversized icon download cap", () => {
  const CHUNK = 64 * 1024;

  /**
   * A body that hands out one chunk per read, counting how much the consumer actually pulled and
   * whether it cancelled mid-stream. `errorAfterChunks` drops the connection mid-body.
   */
  function streamBody(totalChunks: number, options?: { readonly errorAfterChunks?: number }) {
    let pulledChunks = 0;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulledChunks += 1;
        if (options?.errorAfterChunks !== undefined && pulledChunks > options.errorAfterChunks) {
          controller.error(new Error("connection reset mid-body"));
          return;
        }
        if (pulledChunks > totalChunks) {
          controller.close();
          return;
        }
        const chunk = new Uint8Array(CHUNK);
        if (pulledChunks === 1) chunk.set([0x89, 0x50, 0x4e, 0x47]);
        controller.enqueue(chunk);
      },
      cancel() {
        cancelled = true;
      },
    });
    return { body, pulledChunks: () => pulledChunks, cancelled: () => cancelled };
  }

  function fixtureWithIcons(routes: Readonly<Record<string, () => Response>>): string {
    const userDataDir = mkdtempSync(join(tmpdir(), "jinn-provider-icons-cap-"));
    tempDirs.push(userDataDir);
    const catalogIconUrls = Object.keys(routes);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request): Promise<Response> => {
        const url = input instanceof Request ? input.url : String(input);
        if (url === PROVIDERS_URL) {
          return Response.json({
            data: catalogIconUrls.map((iconUrl, i) => ({
              slug: `prov-${i}`,
              name: `Provider ${i}`,
              baseUrl: `https://prov-${i}.example`,
              icon: { url: iconUrl, kind: "favicon", treatment: "color" },
            })),
          });
        }
        if (url === MODELS_URL) return Response.json({ data: [] });
        const mine = routes[url];
        if (mine) return mine();
        // The 8 hard-coded SUPPLEMENT_PROVIDERS favicons are served from the shared route table.
        const supplement = ICON_ROUTES[url];
        if (supplement) return new Response(new Uint8Array(supplement[0]), { headers: { "Content-Type": supplement[1] } });
        return new Response(null, { status: 404 });
      }),
    );
    return userDataDir;
  }

  it("cancels an oversized icon mid-stream instead of reading the whole body", async () => {
    // A 1MB body in 64KB chunks; the cap is 512KB, so a full read would pull all 16 chunks.
    const big = streamBody(16);
    const userDataDir = fixtureWithIcons({
      "https://icons.example/big.png": () => new Response(big.body, { headers: { "Content-Type": "image/png" } }),
    });
    const service = new ProviderIconCatalogService(userDataDir);

    const result = await service.syncCatalogAndIcons();

    expect(result.status.lastError).toBeNull();
    expect(result.failedIcons).toBe(1);
    expect(result.downloadedIcons).toBe(8);
    expect(big.pulledChunks()).toBeGreaterThanOrEqual(9);
    expect(big.pulledChunks()).toBeLessThanOrEqual(11);
    expect(big.cancelled()).toBe(true);
    expect(service.lookupIcon({ provider: "prov-0" }).dataUrl).toBeNull();
  });

  it("caches the icons under the cap byte-for-byte as before", async () => {
    const userDataDir = fixtureWithIcons({
      "https://icons.example/mono.svg": () => new Response(new Uint8Array(MONO_SVG), { headers: { "Content-Type": "image/svg+xml" } }),
      "https://icons.example/small.png": () => new Response(new Uint8Array(PNG), { headers: { "Content-Type": "image/png" } }),
      "https://icons.example/over.png": () => new Response(streamBody(16).body, { headers: { "Content-Type": "image/png" } }),
    });
    const service = new ProviderIconCatalogService(userDataDir);

    const result = await service.syncCatalogAndIcons();

    expect(result.status.lastError).toBeNull();
    expect(result.downloadedIcons).toBe(10);
    expect(result.failedIcons).toBe(1);
    expect(service.lookupIcon({ provider: "prov-0" }).dataUrl).toBe(`data:image/svg+xml;base64,${MONO_SVG.toString("base64")}`);
    expect(service.lookupIcon({ provider: "prov-1" }).dataUrl).toBe(`data:image/png;base64,${PNG.toString("base64")}`);
    expect(service.lookupIcon({ provider: "prov-2" }).dataUrl).toBeNull();
    const manifest = JSON.parse(readFileSync(join(userDataDir, "catalog-cache", "icons-manifest.json"), "utf8")) as Record<string, unknown>;
    expect(Object.keys(manifest).filter((slug) => slug.startsWith("prov-")).sort()).toEqual(["prov-0", "prov-1"]);
    expect(service.getStatus().cachedIconCount).toBe(10);
  });

  it("reports a mid-body connection failure as a failed icon and still completes the sync", async () => {
    const broken = streamBody(16, { errorAfterChunks: 2 });
    const userDataDir = fixtureWithIcons({
      "https://icons.example/broken.png": () => new Response(broken.body, { headers: { "Content-Type": "image/png" } }),
    });
    const service = new ProviderIconCatalogService(userDataDir);

    const result = await service.syncCatalogAndIcons();

    expect(result.status.lastError).toBeNull();
    expect(result.failedIcons).toBe(1);
    expect(result.downloadedIcons).toBe(8);
    expect(service.lookupIcon({ provider: "prov-0" }).dataUrl).toBeNull();
    expect(service.getStatus().cachedIconCount).toBe(8);
  });
});
