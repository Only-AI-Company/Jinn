import { randomUUID } from "node:crypto";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import { withFileLock } from "./atomicJsonStore";
import type { CredentialVault } from "./credentialVault";
import type { VaultCredentialStore } from "./vaultCredentialStore";
import { redactLikelySecrets } from "./redaction";
import { createEphemeralMasker, SecretMaskMap, type SecretMasker, type StreamingSecretRestorer } from "./secretMaskMap";

export interface VaultCipher {
  isAvailable(): boolean;
  encrypt(plaintext: string): Promise<Buffer>;
  decrypt(ciphertext: Buffer): Promise<string>;
  /** Optional lock signal: `KeychainVault` drops all plaintext caches the instant it fires. */
  onLocked?(listener: () => void): () => void;
}

/**
 * Unifies generic `keychain:<name>` secret storage onto the single canonical `CredentialVault` DEK
 * (`userData/jinn/vault/dek.wrapped`) — zero duplicate vault or secondary encryption key.
 */
export function createCredentialVaultCipher(vault: CredentialVault): VaultCipher {
  return {
    isAvailable: () => vault.status === "ready",
    encrypt: (plaintext: string) => vault.encrypt(Buffer.from(plaintext, "utf8")),
    decrypt: async (ciphertext: Buffer) => (await vault.decrypt(ciphertext)).toString("utf8"),
    onLocked: (listener) => vault.onLocked(listener),
  };
}

interface EncryptedVaultEnvelope {
  readonly version: 1;
  readonly entries: Record<string, string>;
}

const KEYCHAIN_REF_PREFIX = "keychain:";

/**
 * Unified secret & redaction facade backed by:
 *   1. `VaultCredentialStore` (`userData/jinn/vault/provider-store.enc` — primary v1/v2 store for providers & `mcp:<id>:<env>`)
 *   2. `secrets.enc` (`safeStorage` fallback for arbitrary `keychain:<name>` entries)
 * Zero plaintext on disk.
 */
export class KeychainVault {
  private readonly cache = new Map<string, string>();
  private loaded = false;
  /** The load under way, so callers that arrive meanwhile share it instead of each reading the file. */
  private loading: Promise<void> | null = null;
  /**
   * In-memory redaction snapshot (stored secret literals). Seeded once at unlock, rebuilt when the
   * provider keys change, dropped immediately when the vault locks — so every tool output redaction
   * is pure memory work instead of a disk read + full decryption.
   *
   * It is replaced whole, never emptied and refilled: a refill would hand a caller that arrives
   * mid-way a set without the provider keys in it. Only the newest rebuild may install a set, and a
   * locked vault installs none.
   */
  private redactionValues = new Set<string>();
  private redactionRebuild = 0;
  private readonly maskMap = new SecretMaskMap();
  private ephemeralMasker: SecretMasker = createEphemeralMasker();
  private unsubscribeProviderChanges: (() => void) | null = null;
  private unsubscribeLock: (() => void) | null = null;

  constructor(
    private readonly filePath: string,
    private readonly cipher: VaultCipher,
    private readonly providerStore?: VaultCredentialStore,
  ) {
    if (this.cipher.onLocked) {
      this.unsubscribeLock = this.cipher.onLocked(() => this.dropPlaintextCaches());
    }
  }

  private dropPlaintextCaches(): void {
    this.cache.clear();
    this.redactionValues = new Set<string>();
    this.maskMap.clearAll();
    this.ephemeralMasker = createEphemeralMasker();
    this.loaded = false;
    this.loading = null;
    this.redactionRebuild += 1;
  }

  private readEnvelope(): EncryptedVaultEnvelope {
    if (!existsSync(this.filePath)) {
      return { version: 1, entries: {} };
    }
    const parsed = JSON.parse(readFileSync(this.filePath, "utf8")) as Partial<EncryptedVaultEnvelope>;
    return {
      version: 1,
      entries: parsed.entries && typeof parsed.entries === "object" ? { ...parsed.entries } : {},
    };
  }

  private writeEnvelope(envelope: EncryptedVaultEnvelope): void {
    mkdirSync(dirname(this.filePath), { recursive: true, mode: 0o700 });
    const tempPath = `${this.filePath}.tmp-${process.pid}-${randomUUID()}`;
    const payload = `${JSON.stringify(envelope, null, 2)}\n`;
    const fd = openSync(tempPath, "wx", 0o600);
    try {
      writeSync(fd, payload, undefined, "utf8");
      fsyncSync(fd);
    } catch (error) {
      try {
        closeSync(fd);
      } catch {
        // ignore close error on failure path
      }
      rmSync(tempPath, { force: true });
      throw error;
    }
    closeSync(fd);
    try {
      renameSync(tempPath, this.filePath);
    } catch (error) {
      rmSync(tempPath, { force: true });
      throw error;
    }
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    // Marked loaded only once the redaction set exists: a caller that arrives before that waits here,
    // rather than redacting against an empty set.
    if (!this.loading) {
      const pending = this.load().finally(() => {
        if (this.loading === pending) this.loading = null;
      });
      this.loading = pending;
    }
    await this.loading;
  }

  private async load(): Promise<void> {
    try {
      const envelope = this.readEnvelope();
      if ((Object.keys(envelope.entries).length > 0 || this.providerStore !== undefined) && !this.cipher.isAvailable()) {
        throw new Error("OS Keychain encryption is unavailable; cannot decrypt stored secrets.");
      }
      for (const [name, b64] of Object.entries(envelope.entries)) {
        const plaintext = await this.cipher.decrypt(Buffer.from(b64, "base64"));
        this.cache.set(name, plaintext);
      }
      // False only when the vault was locked while the set was being read: nothing may count as loaded then.
      if (!(await this.refreshRedactionSnapshot())) throw new Error("凭据金库在读取途中被锁定；没有读取任何密钥，请解锁后重试。");
      this.loaded = true;
    } catch (error) {
      // A failed load must not outlive its cause: nothing half-read stays, and `ensureLoaded` clears `this.loading` on settle.
      this.dropPlaintextCaches();
      throw error;
    }
    if (this.providerStore && !this.unsubscribeProviderChanges) {
      this.unsubscribeProviderChanges = this.providerStore.onCredentialsChanged(() => {
        void this.refreshRedactionSnapshot();
      });
    }
  }

  /**
   * Rebuilds the in-memory redaction set from the caches — memory-only, no disk or decryption.
   * False when a newer rebuild or a lock superseded this one before it could install its set.
   */
  private async refreshRedactionSnapshot(): Promise<boolean> {
    const rebuild = ++this.redactionRebuild;
    // The provider keys go first: the vault's own values are read at the end, so a secret set or
    // removed while the provider store was being read is neither lost nor kept.
    const providerValues = this.providerStore ? await this.providerStore.collectSecretValuesForRedaction() : [];
    // A newer rebuild (or a lock) superseded this one while it read: the set in place is not this one's to replace.
    if (rebuild !== this.redactionRebuild) return false;
    const next = new Set<string>();
    for (const value of this.cache.values()) {
      if (value.length >= 8) next.add(value);
    }
    for (const value of providerValues) next.add(value);
    this.redactionValues = next;
    return true;
  }

  async setSecret(name: string, value: string): Promise<void> {
    const trimmedName = name.trim();
    if (!trimmedName) throw new Error("Secret name must not be empty.");
    if (this.providerStore && trimmedName.startsWith("api_key:")) {
      const providerId = trimmedName.slice("api_key:".length).trim();
      if (providerId) {
        await this.providerStore.modify(providerId, async () => ({ type: "api_key", key: value }));
        if (this.loaded && value.length >= 8) this.redactionValues.add(value);
        return;
      }
    }
    if (!this.cipher.isAvailable()) {
      throw new Error("OS Keychain encryption is unavailable; refusing to store plaintext secrets.");
    }
    await this.ensureLoaded();
    const encrypted = await this.cipher.encrypt(value);
    await withFileLock(this.filePath, () => {
      const envelope = this.readEnvelope();
      envelope.entries[trimmedName] = encrypted.toString("base64");
      this.writeEnvelope(envelope);
    });
    this.cache.set(trimmedName, value);
    if (value.length >= 8) this.redactionValues.add(value);
  }

  async getSecret(name: string): Promise<string | null> {
    const trimmedName = name.trim();
    if (this.providerStore) {
      const storeKey = trimmedName.startsWith("api_key:") ? trimmedName.slice("api_key:".length).trim() : trimmedName;
      const cred = await this.providerStore.read(storeKey).catch(() => undefined);
      if (cred?.type === "api_key" && cred.key) return cred.key;
    }
    await this.ensureLoaded();
    return this.cache.get(trimmedName) ?? null;
  }

  async hasSecret(name: string): Promise<boolean> {
    const val = await this.getSecret(name);
    return typeof val === "string" && val.length > 0;
  }

  async listSecretNames(): Promise<readonly string[]> {
    await this.ensureLoaded();
    const names = new Set<string>(this.cache.keys());
    if (this.providerStore) {
      const list = await this.providerStore.list().catch(() => []);
      for (const item of list) {
        names.add(item.providerId);
      }
    }
    return Array.from(names).sort();
  }

  async deleteSecret(name: string): Promise<boolean> {
    const trimmedName = name.trim();
    if (this.providerStore && trimmedName.startsWith("api_key:")) {
      const providerId = trimmedName.slice("api_key:".length).trim();
      if (providerId) {
        const cred = await this.providerStore.read(providerId).catch(() => undefined);
        await this.providerStore.delete(providerId);
        if (this.loaded && cred?.type === "api_key" && cred.key) this.redactionValues.delete(cred.key);
        return true;
      }
    }
    await this.ensureLoaded();
    const removed = await withFileLock(this.filePath, () => {
      const envelope = this.readEnvelope();
      if (!(trimmedName in envelope.entries)) return false;
      delete envelope.entries[trimmedName];
      this.writeEnvelope(envelope);
      return true;
    });
    if (!removed) return false;
    const previous = this.cache.get(trimmedName);
    this.cache.delete(trimmedName);
    if (previous && previous.length >= 8) this.redactionValues.delete(previous);
    return true;
  }

  /**
   * Resolves `keychain:<name>` references in env/header maps right before spawning an MCP server.
   * Supports both full values (`"keychain:tavily_key"`) and embedded tokens (`"Bearer keychain:tavily_key"`).
   */
  async resolveSecretRecord(
    record: Readonly<Record<string, string>> | undefined,
  ): Promise<Record<string, string>> {
    if (!record) return {};
    const resolved: Record<string, string> = {};
    for (const [key, rawValue] of Object.entries(record)) {
      if (rawValue.startsWith(KEYCHAIN_REF_PREFIX)) {
        const secretName = rawValue.slice(KEYCHAIN_REF_PREFIX.length).trim();
        const secretValue = await this.getSecret(secretName);
        if (secretValue === null) {
          throw new Error(`Missing Keychain secret referenced by ${key}: ${rawValue}`);
        }
        resolved[key] = secretValue;
      } else if (rawValue.includes(KEYCHAIN_REF_PREFIX)) {
        const matches = Array.from(rawValue.matchAll(/keychain:([^\s"'`]+)/gu));
        let out = rawValue;
        for (const match of matches) {
          const full = match[0];
          const secretName = (match[1] ?? "").trim();
          const secretValue = await this.getSecret(secretName);
          if (secretValue === null) {
            throw new Error(`Missing Keychain secret referenced by ${key}: ${full}`);
          }
          out = out.split(full).join(secretValue);
        }
        resolved[key] = out;
      } else {
        resolved[key] = rawValue;
      }
    }
    return resolved;
  }

  private applyRedaction(text: string, scopeId?: string): string {
    if (!text) return text;
    const masker = scopeId ? this.maskMap.maskerFor(scopeId) : this.ephemeralMasker;
    let redacted = text;
    const orderedSecrets = Array.from(this.redactionValues).sort((a, b) => b.length - a.length);
    for (const value of orderedSecrets) {
      if (redacted.includes(value)) {
        redacted = redacted.split(value).join(masker("SECRET", value));
      }
    }
    if (scopeId) {
      redacted = this.maskMap.reMaskKnownValues(scopeId, redacted);
    }
    return redactLikelySecrets(redacted, masker);
  }

  /**
   * Redacts the stored secrets, and then what is shaped like one, before output enters LLM context
   * or logs: the same rule as everywhere else (`redactLikelySecrets`). When `scopeId` (e.g. a
   * thread ID) is supplied, placeholders are recorded in the in-memory `SecretMaskMap` so
   * authorized local boundaries (file edits, trusted local commands, local UI stream) can restore
   * them safely while external LLMs, disk transcripts, notifications, and logs never see plaintext.
   */
  async redactSecrets(text: string, scopeId?: string): Promise<string> {
    if (!text) return text;
    await this.ensureLoaded();
    return this.applyRedaction(text, scopeId);
  }

  /**
   * Synchronous best-effort redaction using the in-memory stored-secret snapshot plus heuristic
   * patterns. Used on synchronous UI preview paths (such as `TurnEvents.onToolStart`) so restored
   * vault literals are re-masked back to the exact same scoped placeholder before display.
   */
  redactSync(text: string, scopeId?: string): string {
    return this.applyRedaction(text, scopeId);
  }

  /** Synchronous browser spills cannot wait for a keychain reload. Never persist a partial preview. */
  redactForStorageSync(text: string, scopeId?: string): string {
    if (!this.loaded) throw new Error("凭据脱敏尚未就绪，未保存工具输出。请解锁后重试，原文件不受影响。");
    return this.applyRedaction(text, scopeId);
  }

  /** Restores placeholders recorded under `scopeId` back to plaintext in RAM. */
  restoreText(text: string, scopeId: string): string {
    return this.maskMap.restoreText(scopeId, text);
  }

  /** Recursively restores placeholders in strings within `value` for `scopeId`. */
  restoreValue<T>(value: T, scopeId: string): { readonly value: T; readonly restored: boolean } {
    return this.maskMap.restoreValue(scopeId, value);
  }

  /** Creates a chunk-safe streaming restorer for local UI `text_delta` delivery. */
  createStreamingRestorer(scopeId: string): StreamingSecretRestorer {
    return this.maskMap.createStreamingRestorer(scopeId);
  }

  /** Drops one scope's reversible secret map from RAM. */
  clearRedactionScope(scopeId: string): void {
    this.maskMap.clearScope(scopeId);
  }
}
