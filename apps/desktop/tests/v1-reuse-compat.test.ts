import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ANONYMOUS_PARTITION,
  BrowserIdentityStore,
  LEGACY_DEFAULT_PARTITION,
  partitionIdForProfile,
} from "../src/main/browser/browserIdentityStore";
import { ExtensionManager } from "../src/main/pi/extensionManager";
import { ProviderManager } from "../src/main/providers/providerManager";
import { ConfigStore } from "../src/main/storage/configStore";
import { CredentialVault, type VaultKeyProtector } from "../src/main/storage/credentialVault";
import { resolveJinnPaths } from "../src/main/storage/paths";
import { KeychainVault } from "../src/main/storage/vault";
import { VaultCredentialStore } from "../src/main/storage/vaultCredentialStore";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createTestKekProtector(kek: Buffer): VaultKeyProtector {
  return {
    async wrap(dek: Buffer): Promise<Buffer> {
      const nonce = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", kek, nonce);
      const ct = Buffer.concat([cipher.update(dek), cipher.final()]);
      return Buffer.concat([nonce, ct, cipher.getAuthTag()]); // 60 bytes matching CryptoKit AES.GCM.combined
    },
    async unwrap(wrapped: Buffer): Promise<Buffer> {
      const nonce = wrapped.subarray(0, 12);
      const tag = wrapped.subarray(wrapped.length - 16);
      const ct = wrapped.subarray(12, wrapped.length - 16);
      const decipher = createDecipheriv("aes-256-gcm", kek, nonce);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(ct), decipher.final()]);
    },
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("Jinn v1 Path, Vault, Provider & Browser Reuse Compatibility", () => {
  it("decrypts v1 binary dek.wrapped + provider-store.enc and registers custom providers into Pi ModelRuntime", async () => {
    const userData = makeTempDir("jinn-v1-compat-");
    const kek = randomBytes(32);
    const dek = randomBytes(32);
    const protector = createTestKekProtector(kek);

    // Seed exact v1 files on disk
    const vaultDir = join(userData, "jinn", "vault");
    mkdirSync(vaultDir, { recursive: true });
    writeFileSync(join(vaultDir, "dek.wrapped"), await protector.wrap(dek));

    const v1Payload = JSON.stringify({
      volcengine: { type: "api_key", key: "sk-v1-volc-secret-999999" },
      "opencode-go": { type: "api_key", key: "sk-v1-opencode-888888" },
    });
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", dek, nonce);
    const ct = Buffer.concat([cipher.update(Buffer.from(v1Payload, "utf8")), cipher.final()]);
    const validEnvelope = Buffer.concat([Buffer.from([1]), nonce, cipher.getAuthTag(), ct]);
    writeFileSync(join(vaultDir, "provider-store.enc"), validEnvelope);

    writeFileSync(
      join(userData, "providers.json"),
      JSON.stringify({
        providers: [
          {
            id: "volcengine",
            name: "火山引擎",
            api: "openai-completions",
            baseUrl: "https://ark.cn-beijing.volces.com/api/v3",
            authMode: "api-key",
            models: [
              { id: "doubao-seed-2-0-pro", name: "Doubao Seed 2.0 Pro", contextWindow: 256000 },
            ],
          },
        ],
      }),
    );

    writeFileSync(
      join(userData, "enabled-models.json"),
      JSON.stringify({
        models: [{ providerId: "volcengine", modelId: "doubao-seed-2-0-pro" }],
        customSeeded: true,
      }),
    );

    const vault = new CredentialVault(userData, protector);
    await vault.initialize({ createIfMissing: false, allowUserInteraction: false });
    expect(vault.status).toBe("ready");

    const credStore = new VaultCredentialStore(userData, vault);
    const manager = new ProviderManager(userData, vault, credStore);
    const runtime = await manager.ensureRuntime();

    // Verify custom provider + key + enabled model loaded straight into Pi 1.8.0 ModelRuntime
    const model = runtime.getModel("volcengine", "doubao-seed-2-0-pro");
    expect(model?.name).toBe("Doubao Seed 2.0 Pro");
    expect(model?.contextWindow).toBe(256000);
    expect(runtime.hasConfiguredAuth("volcengine")).toBe(true);

    const providers = await manager.listProviders();
    const volc = providers.find((p) => p.id === "volcengine");
    expect(volc?.source).toBe("user");
    expect(volc?.hasApiKey).toBe(true);
    expect(volc?.enabledModelCount).toBe(1);

    // Verify redaction covers provider-store.enc secrets automatically
    const facade = new KeychainVault(
      join(userData, "secrets.enc"),
      {
        isAvailable: () => true,
        encrypt: async (t) => Buffer.from(t, "utf8"),
        decrypt: async (b) => b.toString("utf8"),
      },
      credStore,
    );
    const redacted = await facade.redactSecrets("leaked=sk-v1-volc-secret-999999");
    expect(redacted).not.toContain("sk-v1-volc-secret-999999");

    // Verify custom provider CRUD round-trip writes cleanly to providers.json without plaintext keys
    await manager.createCustomProvider({
      id: "local-ollama",
      name: "本地 Ollama",
      api: "openai-completions",
      baseUrl: "http://127.0.0.1:11434/v1",
      authMode: "none",
    });
    await manager.addModel("local-ollama", { id: "qwen3:32b", name: "Qwen3 32B" });
    expect(runtime.getModel("local-ollama", "qwen3:32b")).toBeDefined();
    expect(readFileSync(join(userData, "providers.json"), "utf8")).not.toContain("sk-v1-volc-secret-999999");

    await manager.deleteCustomProvider("local-ollama");
    expect(runtime.getModel("local-ollama", "qwen3:32b")).toBeUndefined();
  });

  it("reuses v1 browser-identities.json partitions and domain auto-routing without re-login", () => {
    const userData = makeTempDir("jinn-v1-browser-");
    mkdirSync(join(userData, "jinn"), { recursive: true });
    writeFileSync(
      join(userData, "jinn", "browser-identities.json"),
      JSON.stringify({
        schemaVersion: 1,
        defaultProfileId: "prof-00000001",
        profiles: [
          {
            id: "prof-00000001",
            name: "Personal",
            mode: "isolated-partition",
            accountHint: "personal@example.com",
            createdAt: "2026-10-01T00:00:00.000Z",
            updatedAt: "2026-10-01T00:00:00.000Z",
          },
          {
            id: "prof-00000002",
            name: "Business",
            mode: "isolated-partition",
            accountHint: "business@example.com",
            createdAt: "2026-10-01T00:00:00.000Z",
            updatedAt: "2026-10-01T00:00:00.000Z",
          },
        ],
        sites: [
          {
            id: "site-gsc",
            name: "Google Search Console",
            url: "https://search.google.com/search-console",
            domain: "search.google.com",
            profileId: "prof-00000002",
            purpose: "查看商业站搜索流量",
            isDefaultForDomain: true,
            createdAt: "2026-10-01T00:00:00.000Z",
            updatedAt: "2026-10-01T00:00:00.000Z",
          },
        ],
      }),
    );

    const store = new BrowserIdentityStore(userData);
    const snap = store.snapshot();
    expect(snap.profiles.some((p) => p.id === "prof-00000001" && p.name === "Personal")).toBe(true);
    expect(snap.profiles.some((p) => p.id === "prof-00000002" && p.name === "Business")).toBe(true);
    expect(snap.profiles.some((p) => p.id === "default")).toBe(true);
    expect(snap.profiles.some((p) => p.id === "anonymous")).toBe(true);

    // Partition IDs MUST match existing Chromium Partitions/ directory names exactly
    expect(partitionIdForProfile({ id: "prof-00000002", mode: "isolated-partition" })).toBe(
      "persist:jinn-profile-prof-00000002",
    );
    expect(partitionIdForProfile({ id: "default", mode: "isolated-partition" })).toBe(LEGACY_DEFAULT_PARTITION);
    expect(partitionIdForProfile({ id: "anonymous", mode: "anonymous" })).toBe(ANONYMOUS_PARTITION);

    // Auto-route bound domain -> Business profile
    const route = store.resolveRouteForUrl("https://search.google.com/search-console/performance");
    expect(route.status).toBe("resolved");
    if (route.status === "resolved") {
      expect(route.profile.id).toBe("prof-00000002");
      expect(route.partition).toBe("persist:jinn-profile-prof-00000002");
    }

    // Ambiguity guard: two profiles bound to same domain with no default refuses to guess
    store.upsertSite({
      name: "GitHub Personal",
      url: "https://github.com",
      profileId: "prof-00000001",
      purpose: "个人开源仓库",
    });
    store.upsertSite({
      name: "GitHub Business",
      url: "https://github.com",
      profileId: "prof-00000002",
      purpose: "商业组织仓库",
    });
    const ambiguous = store.resolveRouteForUrl("https://github.com/org/repo");
    expect(ambiguous.status).toBe("ambiguous");
  });

  it("loads existing v1 userData/mcpServers.json alongside Pi packages in ExtensionManager", async () => {
    const home = makeTempDir("jinn-v1-mcp-home-");
    const userData = makeTempDir("jinn-v1-mcp-ud-");
    writeFileSync(
      join(userData, "mcpServers.json"),
      JSON.stringify({
        servers: [
          {
            id: "gsc-mcp",
            name: "Google Search Console MCP",
            command: "npx",
            args: ["-y", "gsc-mcp"],
            envKeys: ["GSC_TOKEN"],
            enabled: true,
          },
        ],
      }),
    );

    const paths = resolveJinnPaths({ homeDir: home, userDataDir: userData });
    const configStore = new ConfigStore(paths);
    const extManager = new ExtensionManager(paths, configStore);
    configStore.ensureInitialized(extManager.getBuiltinPackagePaths());
    const list = await extManager.reload();

    const gsc = list.find((e) => e.id === "mcp:gsc-mcp");
    expect(gsc).toBeDefined();
    expect(gsc?.sourceKind).toBe("mcp-server");
    expect(gsc?.enabled).toBe(true);
  });
});

describe("Browser identity deletion cleans its own disk partition", () => {
  function seedStore(userData: string, profiles: readonly string[]): BrowserIdentityStore {
    mkdirSync(join(userData, "jinn"), { recursive: true });
    const ts = "2026-10-01T00:00:00.000Z";
    writeFileSync(
      join(userData, "jinn", "browser-identities.json"),
      JSON.stringify({
        schemaVersion: 1,
        defaultProfileId: "default",
        profiles: profiles.map((id) => ({
          id,
          name: id === "default" ? "默认身份" : `身份 ${id}`,
          mode: "isolated-partition",
          builtIn: id === "default",
          createdAt: ts,
          updatedAt: ts,
        })),
        sites: [],
      }),
    );
    return new BrowserIdentityStore(userData);
  }

  it("deleting an identity removes exactly its Partitions directory, cookies and cache with it", () => {
    const userData = makeTempDir("jinn-del-profile-");
    const store = seedStore(userData, ["default", "prof-gone"]);
    // What Chromium would have written under the identity's partition while it was in use.
    const goneDir = join(userData, "Partitions", partitionIdForProfile({ id: "prof-gone", mode: "isolated-partition" }).slice("persist:".length));
    mkdirSync(join(goneDir, "Cache"), { recursive: true });
    writeFileSync(join(goneDir, "Cookies"), "cookies");
    const keepDir = join(userData, "Partitions", partitionIdForProfile({ id: "default", mode: "isolated-partition" }).slice("persist:".length));
    mkdirSync(join(keepDir, "Cache"), { recursive: true });
    writeFileSync(join(keepDir, "Cookies"), "default-identity-cookies");

    const snapshot = store.deleteProfile("prof-gone");

    expect(snapshot.profiles.some((profile) => profile.id === "prof-gone")).toBe(false);
    expect(existsSync(goneDir)).toBe(false);
    // The other identity's login state is untouched.
    expect(readFileSync(join(keepDir, "Cookies"), "utf8")).toBe("default-identity-cookies");
  });

  it("deleting refuses the built-in identities that have no deletable partition", () => {
    const userData = makeTempDir("jinn-del-builtin-");
    const store = seedStore(userData, ["default"]);
    expect(() => store.deleteProfile("default")).toThrow("内置身份不可删除");
  });
});
