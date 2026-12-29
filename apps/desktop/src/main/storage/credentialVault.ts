import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, link, lstat, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  type ActionableVaultError,
  type VaultKeyInteractionOptions,
  type VaultKeyProtector,
  type VaultRecoveryAction,
  type VaultStatus,
  withRecoveryAction,
} from "./vaultKeyProtectors";

export {
  createPlatformVaultKeyProtector,
  MacKeychainHelperProtector,
  resolveMacKeychainHelperPath,
  SafeStorageKeyProtector,
  type SafeStorageLike,
  type VaultKeyInteractionOptions,
  type VaultKeyProtector,
  type VaultRecoveryAction,
  type VaultStatus,
} from "./vaultKeyProtectors";

const ENVELOPE_VERSION = 1;
const MAX_WRAPPED_DEK_BYTES = 128 * 1024;

/**
 * Single authoritative Jinn CredentialVault (`userData/jinn/vault/dek.wrapped`).
 * Encrypts both provider credentials (`provider-store.enc`) and generic `keychain:<name>` secrets
 * (`secrets.enc`) under one AES-256-GCM DEK protected by macOS Keychain.
 */
export class CredentialVault {
  private dek: Buffer | null = null;
  private currentState: VaultStatus = "vault_locked";
  private currentFailureReason: string | null = null;
  private currentRecoveryAction: VaultRecoveryAction = "retry";
  private readonly wrappedDekPath: string;
  private readonly providerStorePath: string;
  private readonly secretsPath: string;
  private readonly lockListeners = new Set<() => void>();

  constructor(
    userDataDir: string,
    private readonly protector: VaultKeyProtector,
  ) {
    this.wrappedDekPath = join(userDataDir, "jinn", "vault", "dek.wrapped");
    this.providerStorePath = join(userDataDir, "jinn", "vault", "provider-store.enc");
    this.secretsPath = join(userDataDir, "jinn", "vault", "secrets.enc");
  }

  get status(): VaultStatus {
    return this.currentState;
  }

  get failureReason(): string | null {
    return this.currentFailureReason;
  }

  get recoveryAction(): VaultRecoveryAction {
    return this.currentRecoveryAction;
  }

  /** Fires the moment the vault locks; plaintext caches must drop their contents immediately. */
  onLocked(listener: () => void): () => void {
    this.lockListeners.add(listener);
    return () => {
      this.lockListeners.delete(listener);
    };
  }

  async initialize(options?: { readonly createIfMissing?: boolean; readonly allowUserInteraction?: boolean }): Promise<void> {
    const createIfMissing = options?.createIfMissing ?? !existsSync(this.providerStorePath);
    const allowUserInteraction = options?.allowUserInteraction ?? false;
    this.lock();
    this.currentFailureReason = null;
    this.currentRecoveryAction = "retry";

    try {
      await mkdir(dirname(this.wrappedDekPath), { recursive: true, mode: 0o700 });
      await chmod(dirname(this.wrappedDekPath), 0o700);

      let wrapped: Buffer;
      try {
        const info = await lstat(this.wrappedDekPath);
        if (!info.isFile() || info.isSymbolicLink() || info.size < 1 || info.size > MAX_WRAPPED_DEK_BYTES) {
          throw new Error("Wrapped DEK file is invalid or exceeds its size limit");
        }
        wrapped = await readFile(this.wrappedDekPath);
      } catch (error) {
        if (!isMissingFile(error)) throw error;
        if (!createIfMissing) {
          throw withRecoveryAction("已有加密凭据库但缺少主密钥文件，拒绝覆盖原数据", "repair");
        }
        // A new master key may only be created when NEITHER encrypted data file exists. If either
        // survived while dek.wrapped did not, a fresh DEK would permanently orphan that data —
        // refuse even when the caller asked for createIfMissing.
        if (existsSync(this.providerStorePath) || existsSync(this.secretsPath)) {
          throw withRecoveryAction(
            "检测到旧的凭据数据（provider-store.enc 或 secrets.enc）但主密钥文件 dek.wrapped 缺失；为避免旧凭据永久无法解密，已拒绝生成新主密钥。请恢复主密钥文件，或确认不再需要旧凭据后清理 vault 目录再重试。",
            "repair",
          );
        }
        const freshDek = randomBytes(32);
        try {
          await this.createInitialDek(freshDek, { allowUserInteraction });
          return;
        } catch (createError) {
          freshDek.fill(0);
          throw createError;
        }
      }

      const interaction = { allowUserInteraction };
      const legacyDek = await this.protector.unwrapLegacy?.(wrapped, interaction);
      const dek = legacyDek ?? (await this.protector.unwrap(wrapped, interaction));
      try {
        if (dek.length !== 32) throw new Error("Invalid vault DEK length");
        if (legacyDek) {
          await this.migrateWrappedDek(wrapped, dek, interaction);
        }
        this.dek = dek;
        this.currentState = "ready";
      } catch (error) {
        dek.fill(0);
        throw error;
      }
    } catch (error) {
      this.lock();
      this.currentFailureReason = (error instanceof Error ? error.message : String(error)).slice(0, 300);
      if (error && typeof error === "object" && "recoveryAction" in error) {
        const action = (error as ActionableVaultError).recoveryAction;
        if (action === "authorize" || action === "retry" || action === "repair") {
          this.currentRecoveryAction = action;
        }
      }
    }
  }

  async encrypt(plaintext: Buffer): Promise<Buffer> {
    const dek = this.requireDek();
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", dek, nonce);
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    return Buffer.concat([Buffer.from([ENVELOPE_VERSION]), nonce, cipher.getAuthTag(), ciphertext]);
  }

  async decrypt(envelope: Buffer): Promise<Buffer> {
    if (envelope.length < 29 || envelope[0] !== ENVELOPE_VERSION) {
      throw new Error("Unsupported vault envelope");
    }
    const decipher = createDecipheriv("aes-256-gcm", this.requireDek(), envelope.subarray(1, 13));
    decipher.setAuthTag(envelope.subarray(13, 29));
    return Buffer.concat([decipher.update(envelope.subarray(29)), decipher.final()]);
  }

  lock(): void {
    this.dek?.fill(0);
    this.dek = null;
    this.currentState = "vault_locked";
    for (const listener of this.lockListeners) {
      listener();
    }
  }

  private requireDek(): Buffer {
    if (!this.dek) throw new Error("vault_locked");
    return this.dek;
  }

  private async createInitialDek(dek: Buffer, options: VaultKeyInteractionOptions): Promise<void> {
    const wrappedDek = await this.protector.wrap(dek, options);
    if (wrappedDek.length < 1 || wrappedDek.length > MAX_WRAPPED_DEK_BYTES) {
      throw new Error("Vault protector returned an invalid wrapped DEK");
    }
    try {
      await atomicCreate(this.wrappedDekPath, wrappedDek);
      this.dek = dek;
      this.currentState = "ready";
      this.currentFailureReason = null;
    } catch (error) {
      if (!isAlreadyExists(error)) throw error;
      dek.fill(0);
      const winnerDek = await this.protector.unwrap(await readFile(this.wrappedDekPath), options);
      if (winnerDek.length !== 32) {
        winnerDek.fill(0);
        throw new Error("Invalid vault DEK length");
      }
      this.dek = winnerDek;
      this.currentState = "ready";
      this.currentFailureReason = null;
    }
  }

  private async migrateWrappedDek(
    original: Buffer,
    dek: Buffer,
    options: VaultKeyInteractionOptions,
  ): Promise<void> {
    if (existsSync(this.providerStorePath)) {
      const envelope = await readFile(this.providerStorePath);
      if (envelope.length < 29 || envelope[0] !== ENVELOPE_VERSION) {
        throw withRecoveryAction("旧凭据主密钥无法验证现有加密库，未修改原文件", "repair");
      }
      const decipher = createDecipheriv("aes-256-gcm", dek, envelope.subarray(1, 13));
      decipher.setAuthTag(envelope.subarray(13, 29));
      const p1 = decipher.update(envelope.subarray(29));
      try {
        decipher.final().fill(0);
      } finally {
        p1.fill(0);
      }
    }
    const replacement = await this.protector.wrap(dek, options);
    const verified = await this.protector.unwrap(replacement, options);
    try {
      if (!verified.equals(dek)) throw new Error("Vault migration read-back mismatch");
    } finally {
      verified.fill(0);
    }
    if (!(await readFile(this.wrappedDekPath)).equals(original)) {
      throw new Error("Vault key changed during migration; retry required");
    }
    await atomicWrite(this.wrappedDekPath, replacement);
  }
}

async function atomicWrite(path: string, data: Buffer): Promise<void> {
  const tmp = `${path}.${randomBytes(8).toString("hex")}.tmp`;
  const handle = await open(tmp, "wx", 0o600);
  try {
    await handle.writeFile(data);
    await handle.sync();
    await rename(tmp, path);
  } finally {
    await handle.close();
    await rm(tmp, { force: true });
  }
}

async function atomicCreate(path: string, data: Buffer): Promise<void> {
  const tmp = `${path}.${randomBytes(8).toString("hex")}.tmp`;
  const handle = await open(tmp, "wx", 0o600);
  try {
    await handle.writeFile(data);
    await handle.sync();
    await link(tmp, path);
  } finally {
    await handle.close();
    await rm(tmp, { force: true });
  }
}

function isMissingFile(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && (error as NodeJS.ErrnoException).code === "ENOENT");
}

function isAlreadyExists(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && (error as NodeJS.ErrnoException).code === "EEXIST");
}
