import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CredentialVault } from "../src/main/storage/credentialVault";
import { OAuthLoopbackService, OAuthReAuthRequiredError } from "../src/main/storage/oauthLoopbackService";
import { KeychainVault } from "../src/main/storage/vault";
import { VaultCredentialStore } from "../src/main/storage/vaultCredentialStore";
import {
  cleanupTempDirs,
  createMemoryProtector,
  createTestCipher,
  makeTempDir,
} from "./helpers/vaultTestKit";

afterEach(() => {
  cleanupTempDirs();
});

describe("Credential vault hardening", () => {
  it("only creates a new master key when BOTH encrypted data files are absent", async () => {
    // Fresh install: creating the DEK is correct.
    const fresh = makeTempDir("jinn-vaultkey-fresh-");
    const freshVault = new CredentialVault(fresh, createMemoryProtector());
    await freshVault.initialize({ createIfMissing: true, allowUserInteraction: false });
    expect(freshVault.status).toBe("ready");
    expect(existsSync(join(fresh, "jinn", "vault", "dek.wrapped"))).toBe(true);

    // provider-store.enc survived while dek.wrapped did not: a fresh DEK would orphan it forever.
    const orphanedProviders = makeTempDir("jinn-vaultkey-provider-");
    const orphanVaultDir = join(orphanedProviders, "jinn", "vault");
    mkdirSync(orphanVaultDir, { recursive: true });
    writeFileSync(join(orphanVaultDir, "provider-store.enc"), "legacy-ciphertext", "utf8");
    const orphanVault = new CredentialVault(orphanedProviders, createMemoryProtector());
    await orphanVault.initialize({ createIfMissing: true, allowUserInteraction: false });
    expect(orphanVault.status).toBe("vault_locked");
    expect(orphanVault.failureReason).toContain("拒绝生成新主密钥");
    expect(orphanVault.recoveryAction).toBe("repair");
    expect(existsSync(join(orphanedProviders, "jinn", "vault", "dek.wrapped"))).toBe(false);

    // Same refusal when only secrets.enc survived.
    const orphanedSecrets = makeTempDir("jinn-vaultkey-secrets-");
    const secretsVaultDir = join(orphanedSecrets, "jinn", "vault");
    mkdirSync(secretsVaultDir, { recursive: true });
    writeFileSync(join(secretsVaultDir, "secrets.enc"), "{}", "utf8");
    const secretsVault = new CredentialVault(orphanedSecrets, createMemoryProtector());
    await secretsVault.initialize({ createIfMissing: true, allowUserInteraction: false });
    expect(secretsVault.status).toBe("vault_locked");
    expect(secretsVault.failureReason).toContain("拒绝生成新主密钥");
    expect(existsSync(join(orphanedSecrets, "jinn", "vault", "dek.wrapped"))).toBe(false);
  });

  it("drops plaintext caches the moment the vault locks", async () => {
    const userData = makeTempDir("jinn-vaultlock-");
    const credVault = new CredentialVault(userData, createMemoryProtector());
    await credVault.initialize({ createIfMissing: true, allowUserInteraction: false });
    const credStore = new VaultCredentialStore(userData, credVault);
    await credStore.modify("openai", async () => ({ type: "api_key", key: "sk-vault-locked-check-123" }));
    const vault = new KeychainVault(
      join(userData, "jinn", "vault", "secrets.enc"),
      {
        isAvailable: () => credVault.status === "ready",
        encrypt: (plaintext: string) => credVault.encrypt(Buffer.from(plaintext, "utf8")),
        decrypt: async (ciphertext: Buffer) => (await credVault.decrypt(ciphertext)).toString("utf8"),
        onLocked: (listener) => credVault.onLocked(listener),
      },
      credStore,
    );
    await vault.setSecret("generic", "sk-generic-secret-value-999");

    // Everything readable while unlocked...
    expect(await vault.getSecret("generic")).toBe("sk-generic-secret-value-999");
    expect(await credStore.read("openai")).toMatchObject({ key: "sk-vault-locked-check-123" });

    credVault.lock();

    // ...and immediately unreadable after the lock: no cached plaintext path survives.
    await expect(credStore.read("openai")).resolves.toBeUndefined();
    expect(await credStore.collectSecretValuesForRedaction()).toEqual([]);
    await expect(vault.getSecret("generic")).rejects.toThrow(/Keychain encryption is unavailable/);
  });

  it("keeps every secret redacted while the redaction set is being rebuilt", async () => {
    const dir = makeTempDir("jinn-redact-rebuild-");
    // A provider store that takes its time the second time it is asked for its keys.
    let releaseReading!: () => void;
    let markReading!: () => void;
    const gate = new Promise<void>((resolveGate) => {
      releaseReading = resolveGate;
    });
    const readingStarted = new Promise<void>((resolveStarted) => {
      markReading = resolveStarted;
    });
    let asks = 0;
    let notifyChanged: (() => void) | null = null;
    const slowStore = {
      onCredentialsChanged: (listener: () => void) => {
        notifyChanged = listener;
        return () => undefined;
      },
      collectSecretValuesForRedaction: async () => {
        asks += 1;
        if (asks === 2) {
          markReading();
          await gate;
        }
        return ["sk-slow-provider-key-value-12345"];
      },
    } as unknown as VaultCredentialStore;

    const vault = new KeychainVault(join(dir, "s.enc"), createTestCipher(true), slowStore);
    await vault.setSecret("stored", "sk-stored-value-6789");
    expect(await vault.redactSecrets("sk-stored-value-6789 sk-slow-provider-key-value-12345")).not.toContain("sk-");

    // The provider keys change: the set is rebuilt, and the store is slow to answer.
    void Promise.resolve(notifyChanged!());
    await readingStarted;

    // Mid-rebuild, a tool output is redacted. The set in place is the whole old one — it is replaced
    // when the new one is ready, never emptied first.
    const midRebuild = await vault.redactSecrets("sk-stored-value-6789 sk-slow-provider-key-value-12345");
    expect(midRebuild).not.toContain("sk-stored-value-6789");
    expect(midRebuild).not.toContain("sk-slow-provider-key-value-12345");

    releaseReading();
    await new Promise((resolveTick) => setTimeout(resolveTick, 20));
    const afterRebuild = await vault.redactSecrets("sk-stored-value-6789 sk-slow-provider-key-value-12345");
    expect(afterRebuild).not.toContain("sk-");
  });

  it("a caller arriving before the first redaction set exists waits for it", async () => {
    const dir = makeTempDir("jinn-redact-first-");
    let releaseReading!: () => void;
    let markReading!: () => void;
    const gate = new Promise<void>((resolveGate) => {
      releaseReading = resolveGate;
    });
    const readingStarted = new Promise<void>((resolveStarted) => {
      markReading = resolveStarted;
    });
    const slowStore = {
      onCredentialsChanged: () => () => undefined,
      collectSecretValuesForRedaction: async () => {
        markReading();
        await gate;
        return ["sk-first-provider-key-value-12345"];
      },
    } as unknown as VaultCredentialStore;
    const vault = new KeychainVault(join(dir, "s.enc"), createTestCipher(true), slowStore);

    // The very first use loads the vault; a second use arrives while the provider keys are still being read.
    const first = vault.redactSecrets("sk-first-provider-key-value-12345");
    await readingStarted;
    const second = vault.redactSecrets("sk-first-provider-key-value-12345");
    releaseReading();
    for (const result of await Promise.all([first, second])) expect(result).not.toContain("sk-");
  });

  it("a load that fails while the vault is locked does not outlive the lock", async () => {
    const userData = makeTempDir("jinn-vaultpoison-");
    const credVault = new CredentialVault(userData, createMemoryProtector());
    await credVault.initialize({ createIfMissing: true, allowUserInteraction: false });
    const credStore = new VaultCredentialStore(userData, credVault);
    await credStore.modify("openai", async () => ({ type: "api_key", key: "sk-poisoned-load-check-123" }));
    const vault = new KeychainVault(
      join(userData, "jinn", "vault", "secrets.enc"),
      {
        isAvailable: () => credVault.status === "ready",
        encrypt: (plaintext: string) => credVault.encrypt(Buffer.from(plaintext, "utf8")),
        decrypt: async (ciphertext: Buffer) => (await credVault.decrypt(ciphertext)).toString("utf8"),
        onLocked: (listener) => credVault.onLocked(listener),
      },
      credStore,
    );
    await vault.setSecret("generic", "sk-generic-secret-value-999");
    expect(await vault.redactSecrets("token sk-generic-secret-value-999")).toMatch(/\[REDACTED:SECRET_[a-z2-7]{8}\]/);

    // Locked, and read: the load fails before its try block. Nothing half-read stays, and the failure
    // is not kept as the answer for every later caller.
    credVault.lock();
    await expect(vault.getSecret("generic")).rejects.toThrow(/Keychain encryption is unavailable/);
    await expect(vault.redactSecrets("anything")).rejects.toThrow();

    // Unlocked again (the app's "retry unlock" runs the same initialization): everything works.
    await credVault.initialize({ createIfMissing: true, allowUserInteraction: false });
    expect(await vault.getSecret("generic")).toBe("sk-generic-secret-value-999");
    expect(await vault.redactSecrets("token sk-generic-secret-value-999")).toMatch(/\[REDACTED:SECRET_[a-z2-7]{8}\]/);
    await vault.setSecret("later", "sk-written-after-unlock-777");
    expect(await vault.getSecret("later")).toBe("sk-written-after-unlock-777");
  });

  it("redacts Google, AWS, GitHub, GitLab, Slack, JWT and PEM secret shapes beyond the stored ones", async () => {
    // Use dummy fields so the repository never contains a complete Slack credential literal.
    const slackFixture = `xoxb-${"0".repeat(12)}-${"1".repeat(13)}-${"test".repeat(6)}`;
    const dir = makeTempDir("jinn-redact-shapes-");
    const vault = new KeychainVault(join(dir, "s.enc"), createTestCipher(true));
    await vault.setSecret("stored", "sk-live-stored-secret-9999");

    const redacted = await vault.redactSecrets(
      [
        "google=ya29.aBcD3fGhIjKlMnOpQrStUv",
        "aws=AKIAIOSFODNN7EXAMPLE",
        "pat=github_pat_11ABCDEFG0abcdefghijklmnopqrstuvwxyz",
        "jwt=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c",
        "-----BEGIN RSA PRIVATE KEY-----\nMIIBsecretmaterial\n-----END RSA PRIVATE KEY-----",
        `slack=${slackFixture}`,
        "gitlab=glpat-AbCdEfGhIjKlMnOpQrStUvWxYz0123",
        "stored=sk-live-stored-secret-9999",
      ].join("\n"),
    );

    expect(redacted).not.toContain("ya29.aBcD3fGhIjKlMnOpQrStUv");
    expect(redacted).not.toContain("AKIAIOSFODNN7EXAMPLE");
    expect(redacted).not.toContain("github_pat_11ABCDEFG0");
    expect(redacted).not.toContain("eyJhbGciOiJIUzI1NiJ9.eyJzdWIi");
    expect(redacted).not.toContain("MIIBsecretmaterial");
    expect(redacted).not.toContain(slackFixture);
    expect(redacted).not.toContain("xoxb-");
    expect(redacted).not.toContain("glpat-AbCdEfGh");
    expect(redacted).not.toContain("sk-live-stored-secret-9999");
    expect(redacted).toMatch(/\[REDACTED:TOKEN_[a-z2-7]{8}\]/);
    expect(redacted).toMatch(/\[REDACTED:PRIVATE_KEY_[a-z2-7]{8}\]/);
    expect(redacted).toMatch(/\[REDACTED:SECRET_[a-z2-7]{8}\]/);
  });

  it("refreshes OAuth tokens inside the credential store lock and never returns an expired token", async () => {
    const userData = makeTempDir("jinn-oauth-lock-");
    const credVault = new CredentialVault(userData, createMemoryProtector());
    await credVault.initialize({ createIfMissing: true, allowUserInteraction: false });
    const credStore = new VaultCredentialStore(userData, credVault);
    await credStore.modify("gmail:test", async () => ({
      type: "oauth",
      access: "ya29.expired-token",
      refresh: "1/refresh-token",
      expires: Date.now() - 60_000,
      tokenEndpoint: "https://token.example.com/refresh",
      clientId: "jinn-test-client",
    }));

    let refreshRequests = 0;
    const service = new OAuthLoopbackService(credStore, {
      openExternalUrl: async () => undefined,
      fetchImpl: async () => {
        refreshRequests += 1;
        return new Response(JSON.stringify({ access_token: "ya29.brand-new-token", expires_in: 3600 }), {
          status: 200,
        });
      },
    });

    // Two concurrent callers: the modify lock serializes them, so only ONE refresh request fires
    // and both observe the freshly written token.
    const [first, second] = await Promise.all([
      service.getValidAccessToken("gmail:test"),
      service.getValidAccessToken("gmail:test"),
    ]);
    expect(first).toBe("ya29.brand-new-token");
    expect(second).toBe("ya29.brand-new-token");
    expect(refreshRequests).toBe(1);

    const updated = await credStore.read("gmail:test");
    expect(updated?.type === "oauth" && updated.access).toBe("ya29.brand-new-token");

    // Token still fresh: no further refresh request.
    await service.getValidAccessToken("gmail:test");
    expect(refreshRequests).toBe(1);
  });

  it("throws a clear re-login error instead of handing out an expired or unrefreshable token", async () => {
    const userData = makeTempDir("jinn-oauth-reauth-");
    const credVault = new CredentialVault(userData, createMemoryProtector());
    await credVault.initialize({ createIfMissing: true, allowUserInteraction: false });
    const credStore = new VaultCredentialStore(userData, credVault);

    // Expired + refresh endpoint rejects (invalid_grant): re-login required.
    await credStore.modify("gmail:dead", async () => ({
      type: "oauth",
      access: "ya29.expired",
      refresh: "1/revoked",
      expires: Date.now() - 60_000,
    }));
    const rejecting = new OAuthLoopbackService(credStore, {
      openExternalUrl: async () => undefined,
      fetchImpl: async () => new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 }),
    });
    let thrown: unknown;
    try {
      await rejecting.getValidAccessToken("gmail:dead");
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(OAuthReAuthRequiredError);
    expect((thrown as Error).message).toContain("重新登录");

    // Expired + no refresh configuration at all: still never returns the expired access token.
    await credStore.modify("gmail:bare", async () => ({
      type: "oauth",
      access: "ya29.bare-expired",
      refresh: "",
      expires: Date.now() - 60_000,
    }));
    const bare = new OAuthLoopbackService(credStore, { openExternalUrl: async () => undefined });
    await expect(bare.getValidAccessToken("gmail:bare")).rejects.toThrow(/重新登录/);
  });

  it("clears failed KeychainVault.loading after synchronous cipher-unavailable rejection and recovers once unlocked", async () => {
    const dir = makeTempDir("jinn-vault-retry-");
    const secretsFile = join(dir, "secrets.enc");
    let available = true;
    const baseCipher = createTestCipher();
    const toggleableCipher = {
      isAvailable: () => available,
      encrypt: (plaintext: string) => baseCipher.encrypt(plaintext),
      decrypt: (ciphertext: Buffer) => baseCipher.decrypt(ciphertext),
    };

    // Seed one encrypted entry while available, then reopen with cipher locked at boot.
    const seeder = new KeychainVault(secretsFile, toggleableCipher);
    await seeder.setSecret("ext:demo:token", "secret-value-123456");

    available = false;
    const vault = new KeychainVault(secretsFile, toggleableCipher);
    await expect(vault.listSecretNames()).rejects.toThrow(/OS Keychain encryption is unavailable/);

    // Unlock later: ensureLoaded must NOT stay poisoned by the earlier rejected promise.
    available = true;
    await expect(vault.listSecretNames()).resolves.toEqual(["ext:demo:token"]);
    await expect(vault.getSecret("ext:demo:token")).resolves.toBe("secret-value-123456");
  });
});
