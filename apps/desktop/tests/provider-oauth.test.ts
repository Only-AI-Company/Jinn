import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProvider, type OAuthCredential, type Provider } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { afterEach, describe, expect, it } from "vitest";
import type { ProviderOAuthSessionState } from "@shared/providers";
import { ProviderManager } from "../src/main/providers/providerManager";
import { isSafeExternalOAuthUrl, ProviderOAuthService } from "../src/main/providers/providerOAuthService";
import { CredentialVault, type VaultKeyProtector } from "../src/main/storage/credentialVault";
import { VaultCredentialStore } from "../src/main/storage/vaultCredentialStore";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function protectorFor(kek: Buffer): VaultKeyProtector {
  return {
    async wrap(dek: Buffer): Promise<Buffer> {
      const nonce = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", kek, nonce);
      return Buffer.concat([nonce, cipher.update(dek), cipher.final(), cipher.getAuthTag()]);
    },
    async unwrap(wrapped: Buffer): Promise<Buffer> {
      const decipher = createDecipheriv("aes-256-gcm", kek, wrapped.subarray(0, 12));
      decipher.setAuthTag(wrapped.subarray(wrapped.length - 16));
      return Buffer.concat([decipher.update(wrapped.subarray(12, wrapped.length - 16)), decipher.final()]);
    },
  };
}

async function createTestHarness(options?: { readonly locked?: boolean }): Promise<{
  readonly userData: string;
  readonly vault: CredentialVault;
  readonly store: VaultCredentialStore;
  readonly manager: ProviderManager;
  readonly openedUrls: string[];
  readonly oauth: ProviderOAuthService;
}> {
  const root = mkdtempSync(join(tmpdir(), "jinn-provider-oauth-"));
  tempDirs.push(root);
  const userData = join(root, "data");
  mkdirSync(userData, { recursive: true });
  const vault = new CredentialVault(userData, protectorFor(randomBytes(32)));
  if (!options?.locked) {
    await vault.initialize({ createIfMissing: true, allowUserInteraction: false });
  }
  const store = new VaultCredentialStore(userData, vault);
  const manager = new ProviderManager(userData, vault, store);
  const openedUrls: string[] = [];
  const oauth = new ProviderOAuthService({
    providerManager: manager,
    userDataDir: userData,
    openExternalUrl: async (url) => {
      openedUrls.push(url);
    },
    agentName: "Jinn",
  });
  return { userData, vault, store, manager, openedUrls, oauth };
}

function waitForState(
  oauth: ProviderOAuthService,
  providerId: string,
  predicate: (state: ProviderOAuthSessionState) => boolean,
  timeoutMs = 3_000,
): Promise<ProviderOAuthSessionState> {
  const current = oauth.getState(providerId);
  if (current && predicate(current)) return Promise.resolve(current);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      unsub();
      reject(new Error(`Timed out waiting for OAuth state on ${providerId}; latest=${JSON.stringify(oauth.getState(providerId))}`));
    }, timeoutMs);
    const unsub = oauth.onStateChanged((state) => {
      if (state.providerId !== providerId) return;
      if (!predicate(state)) return;
      clearTimeout(timer);
      unsub();
      resolve(state);
    });
  });
}

describe("Pi native OAuth provider integration", () => {
  it("exposes OAuth subscription metadata and supportsApiKey accurately for built-in providers", async () => {
    const { manager } = await createTestHarness();
    const list = await manager.listProviders();

    const codex = list.find((p) => p.id === "openai-codex");
    expect(codex).toBeDefined();
    expect(codex?.supportsApiKey).toBe(false);
    expect(codex?.oauth).toMatchObject({ isSubscription: true });

    const anthropic = list.find((p) => p.id === "anthropic");
    expect(anthropic).toBeDefined();
    expect(anthropic?.supportsApiKey).toBe(true);
    expect(anthropic?.oauth).toMatchObject({ isSubscription: true });

    const openai = list.find((p) => p.id === "openai");
    expect(openai?.supportsApiKey).toBe(true);
    expect(openai?.oauth).toMatchObject({ isSubscription: true });

    const codexDetail = await manager.getProviderDetail("openai-codex");
    expect(codexDetail?.supportsApiKey).toBe(false);
    expect(codexDetail?.oauth?.isSubscription).toBe(true);
  });

  it("handles browser callback racing against manual_code prompt, persists OAuth credential, verifies connection, and logs out cleanly", async () => {
    const { manager, store, openedUrls, oauth } = await createTestHarness();
    const runtime = await manager.ensureRuntime();

    let finishCallback!: () => void;
    const callbackDone = new Promise<void>((resolve) => {
      finishCallback = resolve;
    });
    const receivedDeviceIds: string[] = [];

    const mockProvider: Provider = createProvider({
      id: "mock-oauth-sub",
      name: "Mock Subscription",
      auth: {
        oauth: {
          name: "Mock Subscription",
          isSubscription: true,
          loginLabel: "Sign in with Mock",
          async login(interaction, options): Promise<OAuthCredential> {
            const devId = options?.getDeviceId?.();
            if (devId) receivedDeviceIds.push(devId);
            interaction.notify({
              type: "auth_url",
              url: "https://auth.example.com/authorize?state=abc",
              instructions: "Complete sign-in in browser",
            });
            const manualAbort = new AbortController();
            const manual = interaction
              .prompt({
                type: "manual_code",
                message: "Paste redirect URL if needed",
                placeholder: "http://localhost:1455/callback",
                signal: manualAbort.signal,
              })
              .catch(() => undefined);
            await callbackDone;
            manualAbort.abort();
            await manual;
            return {
              type: "oauth",
              access: "mock-access-token-12345678",
              refresh: "mock-refresh-token-12345678",
              expires: Date.now() + 3_600_000,
            };
          },
          async refresh(credential) {
            return credential;
          },
          async toAuth(credential) {
            return { apiKey: credential.access };
          },
        },
      },
      models: [
        {
          id: "mock-model-1",
          name: "Mock Model 1",
          api: "openai-completions",
          provider: "mock-oauth-sub",
          baseUrl: "https://api.example.com/v1",
          reasoning: false,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 128_000,
          maxTokens: 4_096,
        },
      ],
      api: openAICompletionsApi(),
    });
    runtime.registerNativeProvider(mockProvider);

    await oauth.startLogin("mock-oauth-sub");
    const waiting = await waitForState(oauth, "mock-oauth-sub", (s) => s.prompt?.type === "manual_code");
    expect(waiting.authUrl?.url).toBe("https://auth.example.com/authorize?state=abc");
    expect(openedUrls).toEqual(["https://auth.example.com/authorize?state=abc"]);

    finishCallback();
    const succeeded = await waitForState(oauth, "mock-oauth-sub", (s) => s.status === "succeeded");
    expect(succeeded.prompt).toBeNull();
    expect(succeeded.error).toBeNull();
    expect(receivedDeviceIds).toHaveLength(1);

    const saved = await store.read("mock-oauth-sub");
    expect(saved?.type).toBe("oauth");

    const detail = await manager.getProviderDetail("mock-oauth-sub");
    expect(detail?.hasApiKey).toBe(true);
    expect(detail?.authType).toBe("oauth");

    const testRes = await manager.testProviderConnection("mock-oauth-sub");
    expect(testRes.ok).toBe(true);

    await oauth.logout("mock-oauth-sub");
    expect(await store.read("mock-oauth-sub")).toBeUndefined();
    const afterLogout = await manager.getProviderDetail("mock-oauth-sub");
    expect(afterLogout?.authType).toBeUndefined();
  });

  it("handles select + empty text + device_code prompts and supports clean cancellation", async () => {
    const { manager, oauth } = await createTestHarness();
    const runtime = await manager.ensureRuntime();

    let sawMethod = "";
    let sawDomain: string | null = null;
    let aborted = false;

    const mockDeviceProvider: Provider = createProvider({
      id: "mock-device-sub",
      name: "Mock Device Subscription",
      auth: {
        oauth: {
          name: "Mock Device Subscription",
          isSubscription: true,
          async login(interaction): Promise<OAuthCredential> {
            sawMethod = await interaction.prompt({
              type: "select",
              message: "Select login method",
              options: [
                { id: "device", label: "Device code" },
                { id: "browser", label: "Browser" },
              ],
            });
            sawDomain = await interaction.prompt({
              type: "text",
              message: "Optional domain (blank for default)",
              placeholder: "company.example.com",
            });
            interaction.notify({
              type: "device_code",
              userCode: "ABCD-1234",
              verificationUri: "https://verify.example.com/device",
              expiresInSeconds: 600,
            });
            return new Promise<OAuthCredential>((_resolve, reject) => {
              interaction.signal.addEventListener(
                "abort",
                () => {
                  aborted = true;
                  reject(new Error("aborted"));
                },
                { once: true },
              );
            });
          },
          async refresh(credential) {
            return credential;
          },
          async toAuth(credential) {
            return { apiKey: credential.access };
          },
        },
      },
      models: [],
      api: openAICompletionsApi(),
    });
    runtime.registerNativeProvider(mockDeviceProvider);

    await oauth.startLogin("mock-device-sub");
    const step1 = await waitForState(oauth, "mock-device-sub", (s) => s.prompt?.type === "select");
    oauth.submitPrompt(step1.sessionId!, step1.prompt!.promptId, "device");

    const step2 = await waitForState(oauth, "mock-device-sub", (s) => s.prompt?.type === "text");
    // Empty string must be accepted for optional text prompts (e.g., GitHub Copilot default domain).
    oauth.submitPrompt(step2.sessionId!, step2.prompt!.promptId, "");

    const step3 = await waitForState(oauth, "mock-device-sub", (s) => s.deviceCode?.userCode === "ABCD-1234");
    expect(step3.deviceCode?.verificationUri).toBe("https://verify.example.com/device");
    expect(sawMethod).toBe("device");
    expect(sawDomain).toBe("");

    oauth.cancelLogin("mock-device-sub");
    const cancelled = await waitForState(oauth, "mock-device-sub", (s) => s.status === "cancelled");
    expect(cancelled.status).toBe("cancelled");
    expect(aborted).toBe(true);
  });

  it("refuses unsafe external OAuth URLs and refuses starting login while vault is locked", async () => {
    expect(isSafeExternalOAuthUrl("https://chatgpt.com/auth")).toBe(true);
    expect(isSafeExternalOAuthUrl("http://127.0.0.1:1455/callback")).toBe(true);
    expect(isSafeExternalOAuthUrl("http://evil.example.com/auth")).toBe(false);
    expect(isSafeExternalOAuthUrl("javascript:alert(1)")).toBe(false);
    expect(isSafeExternalOAuthUrl("file:///etc/passwd")).toBe(false);

    const { oauth } = await createTestHarness({ locked: true });
    await expect(oauth.startLogin("openai-codex")).rejects.toThrow("密钥库尚未解锁");
    await expect(oauth.openUrl("javascript:alert(1)")).rejects.toThrow("只能打开 HTTPS");
  });
});
