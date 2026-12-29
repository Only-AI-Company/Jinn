import { randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Credential, CredentialInfo, CredentialStore } from "@earendil-works/pi-ai";
import { withFileLock } from "./atomicJsonStore";
import type { CredentialVault } from "./credentialVault";

const MAX_CREDENTIAL_FILE_BYTES = 4 * 1024 * 1024;
type CredentialData = Record<string, Credential>;

/**
 * Pi 1.8.0 `CredentialStore` directly backed by Jinn's canonical encrypted store:
 * `~/Library/Application Support/@jinn/desktop/jinn/vault/provider-store.enc`.
 *
 * Binary & JSON schema is 100% compatible with Jinn v1 so existing API keys,
 * OAuth tokens, and `mcp:<serverId>:<envKey>` secrets work out of the box.
 */
export class VaultCredentialStore implements CredentialStore {
  private readonly filePath: string;
  /** Plaintext snapshot for cheap redaction reads; never served after the vault locks. */
  private snapshot: CredentialData | null = null;
  private readonly changeListeners = new Set<() => void>();

  constructor(
    userDataDir: string,
    private readonly vault: CredentialVault,
  ) {
    this.filePath = join(userDataDir, "jinn", "vault", "provider-store.enc");
    vault.onLocked(() => {
      this.snapshot = null;
    });
  }

  /** Fires after a successful write so redaction snapshots can refresh without re-reading disk. */
  onCredentialsChanged(listener: () => void): () => void {
    this.changeListeners.add(listener);
    return () => {
      this.changeListeners.delete(listener);
    };
  }

  async read(providerId: string): Promise<Credential | undefined> {
    if (this.vault.status !== "ready") return undefined;
    return (await this.readAll())[providerId];
  }

  async list(): Promise<readonly CredentialInfo[]> {
    if (this.vault.status !== "ready") return [];
    return Object.entries(await this.readAll()).map(([providerId, credential]) => ({
      providerId,
      type: credential.type,
    }));
  }

  async modify(
    providerId: string,
    fn: (current: Credential | undefined) => Promise<Credential | undefined>,
  ): Promise<Credential | undefined> {
    return withFileLock(this.filePath, async () => {
      await this.ensureFile();
      // Force a disk read inside the lock: another process may have written since our snapshot
      // was taken, and the mutation must apply on top of the freshest data.
      const credentials = await this.readAll({ forceFresh: true });
      const current = credentials[providerId];
      const next = await fn(current);
      if (next === undefined) return current;
      credentials[providerId] = next;
      await this.write(credentials);
      this.snapshot = credentials;
      this.notifyChanged();
      return next;
    });
  }

  async delete(providerId: string): Promise<void> {
    await withFileLock(this.filePath, async () => {
      await this.ensureFile();
      const credentials = await this.readAll({ forceFresh: true });
      delete credentials[providerId];
      await this.write(credentials);
      this.snapshot = credentials;
      this.notifyChanged();
    });
  }

  /** Collects secret values in memory ONLY for redaction (never logged or returned to renderer). */
  async collectSecretValuesForRedaction(): Promise<readonly string[]> {
    if (this.vault.status !== "ready") return [];
    try {
      const all = await this.readAll();
      const secrets: string[] = [];
      for (const cred of Object.values(all)) {
        if (cred.type === "api_key") {
          if (cred.key && cred.key.length >= 8) secrets.push(cred.key);
          if (cred.env) {
            for (const v of Object.values(cred.env)) {
              if (v.length >= 8) secrets.push(v);
            }
          }
        } else {
          if (cred.access.length >= 8) secrets.push(cred.access);
          if (cred.refresh.length >= 8) secrets.push(cred.refresh);
          const clientSecret = (cred as { readonly clientSecret?: unknown }).clientSecret;
          if (typeof clientSecret === "string" && clientSecret.length >= 8) {
            secrets.push(clientSecret);
          }
        }
      }
      return secrets;
    } catch {
      return [];
    }
  }

  private notifyChanged(): void {
    for (const listener of this.changeListeners) {
      listener();
    }
  }

  private async readAll(options?: { readonly forceFresh?: boolean }): Promise<CredentialData> {
    if (this.snapshot && options?.forceFresh !== true) return this.snapshot;
    if (!(await pathExists(this.filePath))) return {};
    const info = await lstat(this.filePath);
    if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_CREDENTIAL_FILE_BYTES) {
      throw new Error("Vault credential file is invalid or exceeds its size limit");
    }
    const envelope = await readFile(this.filePath);
    const plaintext = await this.vault.decrypt(envelope);
    let parsed: unknown;
    try {
      parsed = JSON.parse(plaintext.toString("utf8")) as unknown;
    } finally {
      plaintext.fill(0);
    }
    if (!isRecord(parsed)) throw new Error("Vault credential payload has an invalid shape");
    const credentials: CredentialData = {};
    for (const [providerId, credential] of Object.entries(parsed)) {
      if (!providerId.trim() || !isCredential(credential)) {
        throw new Error("Vault credential entry is invalid");
      }
      credentials[providerId] = credential;
    }
    this.snapshot = credentials;
    return credentials;
  }

  private async write(credentials: CredentialData): Promise<void> {
    if (this.vault.status !== "ready") throw new Error("vault_locked");
    const serialized = Buffer.from(JSON.stringify(credentials), "utf8");
    try {
      if (serialized.length > MAX_CREDENTIAL_FILE_BYTES) {
        throw new Error("Vault credentials exceed the size limit");
      }
      const encrypted = await this.vault.encrypt(serialized);
      const directory = dirname(this.filePath);
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const tempPath = join(directory, `.credentials-${randomUUID()}.tmp`);
      const handle = await open(tempPath, "wx", 0o600);
      try {
        await handle.writeFile(encrypted);
        await handle.sync();
        await rename(tempPath, this.filePath);
        await chmod(this.filePath, 0o600);
      } finally {
        await handle.close();
        await rm(tempPath, { force: true });
      }
    } finally {
      serialized.fill(0);
    }
  }

  private async ensureFile(): Promise<void> {
    if (!(await pathExists(this.filePath))) {
      await this.write({});
    }
  }
}

function isCredential(value: unknown): value is Credential {
  if (!isRecord(value)) return false;
  if (value.type === "api_key") {
    if (value.key !== undefined && typeof value.key !== "string") return false;
    if (value.env !== undefined) {
      if (!isRecord(value.env) || Object.values(value.env).some((entry) => typeof entry !== "string")) return false;
    }
    return true;
  }
  return (
    value.type === "oauth" &&
    typeof value.access === "string" &&
    typeof value.refresh === "string" &&
    typeof value.expires === "number" &&
    Number.isFinite(value.expires)
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && (error as NodeJS.ErrnoException).code === "ENOENT") {
      return false;
    }
    throw error;
  }
}
