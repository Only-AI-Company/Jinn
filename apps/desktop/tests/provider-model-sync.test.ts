import { createCipheriv, createDecipheriv } from "node:crypto";
import { createServer, type Server } from "node:http";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildModelsEndpoint,
  extractChatGptAccountId,
  resolveProviderCatalogBaseUrl,
} from "../src/main/providers/catalogSync";
import { ProviderManager } from "../src/main/providers/providerManager";
import { CredentialVault } from "../src/main/storage/credentialVault";
import { VaultCredentialStore } from "../src/main/storage/vaultCredentialStore";
import { cleanupTempDirs, createMemoryProtector, makeTempDir } from "./helpers/vaultTestKit";

/**
 * A model sync that comes back with nothing must change nothing. A service whose /models endpoint
 * answers HTTP 200 with a body the parser cannot read as a model list (a subscription backend, an
 * unknown shape) used to wipe the whole catalog — the empty answer was taken as the truth.
 */

const PROVIDER = "file-provider";
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;

let server: Server | null = null;
let baseUrl = "";
/** What the fake service answers with next; each request consumes one entry, the last one repeats. */
let responses: string[] = [];

beforeEach(async () => {
  server = createServer((_req, res) => {
    const body = responses.length > 1 ? (responses.shift() as string) : (responses[0] ?? "{}");
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(body);
  });
  await new Promise<void>((resolveListen) => server!.listen(0, "127.0.0.1", resolveListen));
  baseUrl = `http://127.0.0.1:${(server!.address() as AddressInfo).port}/v1`;
  process.env.PI_CODING_AGENT_DIR = mkdtempSync(join(tmpdir(), "jinn-model-sync-pi-"));
});

afterEach(async () => {
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  await new Promise<void>((resolveClose) => server?.close(() => resolveClose()));
  server = null;
  cleanupTempDirs();
});

interface Profile {
  readonly userData: string;
  readonly manager: ProviderManager;
  readonly credentials: VaultCredentialStore;
}

async function makeProfile(): Promise<Profile> {
  const home = makeTempDir("jinn-model-sync-");
  const userData = join(home, "data");
  mkdirSync(userData, { recursive: true });
  writeFileSync(
    join(userData, "pi-models.json"),
    JSON.stringify({
      providers: {
        [PROVIDER]: {
          baseUrl,
          api: "openai-completions",
          models: [{ id: "from-file", name: "From File", contextWindow: 321_000 }],
        },
      },
    }),
  );
  writeFileSync(join(userData, "enabled-models.json"), JSON.stringify({ models: [] }));

  const vault = new CredentialVault(userData, createMemoryProtector());
  await vault.initialize({ createIfMissing: true, allowUserInteraction: false });
  const credentials = new VaultCredentialStore(userData, vault);
  const manager = new ProviderManager(userData, vault, credentials);
  await manager.ensureRuntime();
  return { userData, manager, credentials };
}

function catalogOf(userData: string): Record<string, unknown> {
  const raw = JSON.parse(readFileSync(join(userData, "provider-model-catalog.json"), "utf8")) as Record<string, unknown>;
  return (raw.providers ?? raw) as Record<string, unknown>;
}

describe("一次同步没有带回任何模型时", () => {
  it("订阅凭据读不出在线列表：当场恢复内置基线模型，无需重启，启用集合原样", async () => {
    const { userData, manager } = await makeProfile();

    // The service first answers with a real model, so there is a fetched catalog to lose.
    responses = [JSON.stringify({ data: [{ id: "remote-model", name: "Remote Model" }] })];
    await manager.refreshProviderModels(PROVIDER);
    expect((await manager.getProviderDetail(PROVIDER))?.models.map((m) => m.id)).toContain("remote-model");

    // Then the subscription credential starts answering 200 without a readable model list. The
    // built-in baseline comes back at once — one click heals, no restart — and the result carries
    // a notice saying so, because a heal is not an error.
    responses = [JSON.stringify({ detail: { authenticated: true } })];
    const healed = await manager.refreshProviderModels(PROVIDER);
    // prevModels were the overlay union (the synced one plus the baseline model), both replaced.
    expect(healed).toMatchObject({ providerId: PROVIDER, modelCount: 1, added: 0, removed: 2 });
    expect(healed.notice).toContain("已恢复内置");

    expect(catalogOf(userData)).toEqual({});
    const detail = await manager.getProviderDetail(PROVIDER);
    expect(detail?.models.map((m) => m.id)).toEqual(["from-file"]);
    expect(detail?.modelCatalog.lastRefreshError).toBeUndefined();
    // Restored means usable: the baseline model was switched on with the restore, not left for a
    // second manual pass.
    expect((await manager.listEnabledModels()).map((m) => `${m.providerId}/${m.modelId}`)).toEqual([`${PROVIDER}/from-file`]);
  });

  it("订阅登录的服务商：优先真实拉取在线模型列表（兼容 Codex slug 与 reasoning 档位）", async () => {
    const { manager, credentials } = await makeProfile();
    responses = [
      JSON.stringify({
        models: [
          {
            slug: "gpt-5.4",
            display_name: "GPT-5.4",
            supported_reasoning_levels: ["low", "medium", "high"],
          },
          {
            slug: "hidden-internal",
            display_name: "Hidden",
            visibility: "hide",
          },
        ],
      }),
    ];
    await credentials.modify(PROVIDER, async () => ({
      type: "oauth",
      access: "sub-token",
      refresh: "r",
      expires: Date.now() + 3_600_000,
    }));

    const result = await manager.refreshProviderModels(PROVIDER);
    expect(result.notice).toBeUndefined();
    expect(result).toMatchObject({ providerId: PROVIDER, modelCount: 1 });
    const detail = await manager.getProviderDetail(PROVIDER);
    expect(detail?.models.map((m) => m.id)).toContain("gpt-5.4");
    expect(detail?.models.map((m) => m.id)).not.toContain("hidden-internal");
    expect(detail?.models.find((m) => m.id === "gpt-5.4")?.reasoning).toBe(true);
  });

  it("订阅登录的服务商：在线接口不可用时自动兜底恢复内置清单并全部启用", async () => {
    const { userData, manager, credentials } = await makeProfile();
    responses = [JSON.stringify({ detail: { authenticated: true } })];
    await credentials.modify(PROVIDER, async () => ({
      type: "oauth",
      access: "sub-token",
      refresh: "r",
      expires: Date.now() + 3_600_000,
    }));

    const result = await manager.refreshProviderModels(PROVIDER);
    expect(result.notice).toContain("已恢复内置");
    expect(catalogOf(userData)).toEqual({});
    expect((await manager.getProviderDetail(PROVIDER))?.models.map((m) => m.id)).toEqual(["from-file"]);
    expect((await manager.listEnabledModels()).map((m) => `${m.providerId}/${m.modelId}`)).toEqual([`${PROVIDER}/from-file`]);
  });

  it("订阅登录成功挂钩：优先拉取在线模型并自动启用，无需第二次操作", async () => {
    const { manager } = await makeProfile();
    responses = [JSON.stringify({ models: [{ slug: "live-sub-model", display_name: "Live Sub Model" }] })];

    await manager.onSubscriptionLogin(PROVIDER);

    const detail = await manager.getProviderDetail(PROVIDER);
    expect(detail?.models.map((m) => m.id)).toContain("live-sub-model");
    expect((await manager.listEnabledModels()).map((m) => `${m.providerId}/${m.modelId}`)).toContain(
      `${PROVIDER}/live-sub-model`,
    );
  });

  it("自定义服务商没有基线可回退：拒绝写入，现有模型原样保留", async () => {
    const { userData, manager } = await makeProfile();
    await manager.createCustomProvider({ id: "custom-gateway", name: "自定义网关", api: "openai-completions", baseUrl });
    await manager.addModel("custom-gateway", { id: "kept-model", name: "Kept" });

    responses = [JSON.stringify({ data: [] })];
    await expect(manager.refreshProviderModels("custom-gateway")).rejects.toThrow(/已保留现有 1 个模型/);

    const catalog = catalogOf(userData);
    expect(catalog["custom-gateway"]).toBeUndefined();
    expect((await manager.getProviderDetail("custom-gateway"))?.models.map((m) => m.id)).toEqual(["kept-model"]);
  });

  it("远端真的列出了模型：照常写入，报告增删", async () => {
    const { manager } = await makeProfile();
    responses = [
      JSON.stringify({
        data: [
          { id: "alpha", name: "Alpha", context_window: 8_000 },
          { id: "beta", name: "Beta" },
        ],
      }),
    ];
    const result = await manager.refreshProviderModels(PROVIDER);
    expect(result).toMatchObject({ providerId: PROVIDER, modelCount: 2, added: 2 });
  });
});

describe("OpenAI / Codex OAuth 目录地址与账户 ID 解析", () => {
  it("OpenAI OAuth 切到 chatgpt.com codex 目录并自动补 client_version", () => {
    const base = resolveProviderCatalogBaseUrl("openai", "https://api.openai.com/v1", [], undefined, {
      isOAuth: true,
    });
    expect(base).toBe("https://chatgpt.com/backend-api/codex");
    expect(buildModelsEndpoint("openai", "openai-responses", base!)).toBe(
      "https://chatgpt.com/backend-api/codex/models?client_version=1.0.0",
    );
  });

  it("OpenAI 非 OAuth（API Key）保持官方 /v1/models", () => {
    const base = resolveProviderCatalogBaseUrl("openai", "https://api.openai.com/v1", [], undefined, {
      isOAuth: false,
    });
    expect(base).toBe("https://api.openai.com/v1");
    expect(buildModelsEndpoint("openai", "openai-responses", base!)).toBe("https://api.openai.com/v1/models");
  });

  it("从 OAuth Access Token JWT 中提取 chatgpt_account_id", () => {
    const header = Buffer.from(JSON.stringify({ alg: "RS256" })).toString("base64url");
    const payload = Buffer.from(
      JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acct_test_123" } }),
    ).toString("base64url");
    expect(extractChatGptAccountId(`${header}.${payload}.sig`)).toBe("acct_test_123");
    expect(extractChatGptAccountId("not-a-jwt")).toBeUndefined();
  });
});

describe("损坏数据防护", () => {
  it("临时目录用后即清", () => {
    const probe = mkdtempSync(join(tmpdir(), "jinn-model-sync-probe-"));
    expect(probe.startsWith(tmpdir())).toBe(true);
    rmSync(probe, { recursive: true, force: true });
  });
});
