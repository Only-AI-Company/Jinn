import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

const MAX_HELPER_OUTPUT_BYTES = 64 * 1024;

export type VaultRecoveryAction = "authorize" | "retry" | "repair";
export type VaultStatus = "ready" | "vault_locked";

export interface VaultKeyInteractionOptions {
  readonly allowUserInteraction?: boolean;
}

export interface VaultKeyProtector {
  wrap(dek: Buffer, options?: VaultKeyInteractionOptions): Promise<Buffer>;
  unwrap(wrappedDek: Buffer, options?: VaultKeyInteractionOptions): Promise<Buffer>;
  unwrapLegacy?(wrappedDek: Buffer, options?: VaultKeyInteractionOptions): Promise<Buffer | undefined>;
}

export interface SafeStorageLike {
  isEncryptionAvailable(): boolean;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
  encryptStringAsync?: (plainText: string) => Promise<Buffer>;
  decryptStringAsync?: (encrypted: Buffer) => Promise<string | { readonly result: string }>;
}

export interface ActionableVaultError extends Error {
  recoveryAction?: VaultRecoveryAction;
}

export function withRecoveryAction(message: string, recoveryAction: VaultRecoveryAction): ActionableVaultError {
  const err: ActionableVaultError = new Error(message);
  err.recoveryAction = recoveryAction;
  return err;
}

async function decryptWithSafeStorage(safeStorage: SafeStorageLike, ciphertext: Buffer): Promise<string> {
  if (typeof safeStorage.decryptStringAsync === "function") {
    const out = await safeStorage.decryptStringAsync(ciphertext);
    return typeof out === "string" ? out : out.result;
  }
  return safeStorage.decryptString(ciphertext);
}

async function encryptWithSafeStorage(safeStorage: SafeStorageLike, plaintext: string): Promise<Buffer> {
  if (typeof safeStorage.encryptStringAsync === "function") {
    return safeStorage.encryptStringAsync(plaintext);
  }
  return safeStorage.encryptString(plaintext);
}

export class SafeStorageKeyProtector implements VaultKeyProtector {
  constructor(private readonly safeStorage: SafeStorageLike) {}

  async wrap(dek: Buffer): Promise<Buffer> {
    if (!this.safeStorage.isEncryptionAvailable()) {
      throw new Error("OS safeStorage unavailable; vault_locked");
    }
    return encryptWithSafeStorage(this.safeStorage, dek.toString("base64"));
  }

  async unwrap(wrappedDek: Buffer): Promise<Buffer> {
    if (!this.safeStorage.isEncryptionAvailable()) {
      throw new Error("OS safeStorage unavailable; vault_locked");
    }
    const text = await decryptWithSafeStorage(this.safeStorage, wrappedDek);
    const dek = Buffer.from(text, "base64");
    if (dek.length !== 32) {
      dek.fill(0);
      throw new Error("Invalid safeStorage DEK length");
    }
    return dek;
  }
}

export class MacKeychainHelperProtector implements VaultKeyProtector {
  constructor(
    private readonly helperPath: string,
    private readonly legacySafeStorage?: SafeStorageLike,
    private readonly timeoutMs = 15_000,
  ) {}

  async wrap(dek: Buffer, options?: VaultKeyInteractionOptions): Promise<Buffer> {
    if (dek.length !== 32) throw new Error("Invalid Keychain helper DEK length");
    const payload = Buffer.from(
      JSON.stringify({
        operation: "wrap",
        value: dek.toString("base64"),
        allowUserInteraction: Boolean(options?.allowUserInteraction),
      }),
      "utf8",
    );
    return decodeHelperResponse(
      await runKeychainHelper(this.helperPath, options?.allowUserInteraction ? 120_000 : this.timeoutMs, payload),
    );
  }

  async unwrap(wrappedDek: Buffer, options?: VaultKeyInteractionOptions): Promise<Buffer> {
    const payload = Buffer.from(
      JSON.stringify({
        operation: "unwrap",
        value: wrappedDek.toString("base64"),
        allowUserInteraction: Boolean(options?.allowUserInteraction),
      }),
      "utf8",
    );
    const plaintext = decodeHelperResponse(
      await runKeychainHelper(this.helperPath, options?.allowUserInteraction ? 120_000 : this.timeoutMs, payload),
    );
    if (plaintext.length !== 32) {
      plaintext.fill(0);
      throw new Error("Invalid Keychain helper DEK length");
    }
    return plaintext;
  }

  async unwrapLegacy(wrappedDek: Buffer, options?: VaultKeyInteractionOptions): Promise<Buffer | undefined> {
    if (!this.legacySafeStorage) return undefined;
    if (wrappedDek.length !== 51 || !wrappedDek.subarray(0, 3).equals(Buffer.from("v10"))) {
      return undefined;
    }
    if (!options?.allowUserInteraction) {
      throw withRecoveryAction("旧版凭据需要系统授权以迁移至原生钥匙串", "authorize");
    }
    if (!this.legacySafeStorage.isEncryptionAvailable()) {
      throw withRecoveryAction("旧版系统钥匙串不可用，原加密数据保留", "authorize");
    }
    const text = await decryptWithSafeStorage(this.legacySafeStorage, wrappedDek);
    const dek = Buffer.from(text, "base64");
    if (dek.length !== 32 || dek.toString("base64") !== text) {
      dek.fill(0);
      throw withRecoveryAction("旧版系统钥匙串未能解密原主密钥，原加密数据保留", "authorize");
    }
    return dek;
  }
}

export function resolveMacKeychainHelperPath(options: {
  readonly isPackaged: boolean;
  readonly resourcesPath: string;
  readonly appPath: string;
}): string {
  const bundled = join(options.resourcesPath, "app.asar.unpacked", "out", "native", "jinn-keychain-helper");
  if (options.isPackaged || existsSync(bundled)) return bundled;
  return join(options.appPath, "out", "native", "jinn-keychain-helper");
}

export function createPlatformVaultKeyProtector(options: {
  readonly isPackaged: boolean;
  readonly resourcesPath: string;
  readonly appPath: string;
  readonly safeStorage: SafeStorageLike;
  readonly isolatedUserDataOverride: boolean;
}): VaultKeyProtector {
  if (process.platform === "darwin") {
    if (!options.isPackaged && options.isolatedUserDataOverride) {
      return new SafeStorageKeyProtector(options.safeStorage);
    }
    const helperPath = resolveMacKeychainHelperPath(options);
    return new MacKeychainHelperProtector(helperPath, options.safeStorage);
  }
  return new SafeStorageKeyProtector(options.safeStorage);
}

async function runKeychainHelper(helperPath: string, timeoutMs: number, input: Buffer): Promise<Buffer> {
  if (!existsSync(helperPath)) {
    throw withRecoveryAction(
      "未找到签名版钥匙串助手。请使用 pnpm dev（带签名开发宿主）或正式打包后的 Jinn.app 启动，原密钥数据完好保留。",
      "retry",
    );
  }
  const child = spawn(helperPath, [], { stdio: ["pipe", "pipe", "pipe"] });
  return new Promise<Buffer>((resolvePromise, rejectPromise) => {
    const stdout: Buffer[] = [];
    let outputSize = 0;
    let diagnostic = "";
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);

    child.stderr.on("data", (chunk: Buffer | string) => {
      if (diagnostic.length < 256) diagnostic += chunk.toString().slice(0, 256 - diagnostic.length);
    });
    child.stdout.on("data", (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      outputSize += buf.length;
      if (outputSize > MAX_HELPER_OUTPUT_BYTES) child.kill("SIGKILL");
      else stdout.push(buf);
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      rejectPromise(new Error(`Jinn Keychain Helper could not be started; vault_locked (${error.message})`));
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (timedOut) {
        rejectPromise(new Error("Jinn Keychain Helper timed out; vault_locked"));
      } else if (code !== 0) {
        rejectPromise(parseHelperFailure(diagnostic));
      } else {
        resolvePromise(Buffer.concat(stdout));
      }
    });
    child.stdin.end(input);
  });
}

function parseHelperFailure(diagnostic: string): ActionableVaultError {
  const match = /^JINN_KEYCHAIN_FAILURE (caller|request|keychain|crypto) (-?\d{1,8})\s*$/u.exec(diagnostic.trim());
  if (!match) return withRecoveryAction("系统钥匙串操作失败；原加密数据保留。", "retry");
  const [, phase, code] = match;
  if (phase === "caller") {
    return withRecoveryAction(
      `应用签名校验未通过（${code}）。请通过 pnpm dev 或正式签名版 Jinn.app 启动以解锁现有钥匙串；原密钥完好保留。`,
      "repair",
    );
  }
  if (phase === "keychain") {
    if (code === "-25308") {
      return withRecoveryAction("需要 macOS 钥匙串授权。点击「系统授权解锁」并在系统弹窗中允许访问；原密钥完好保留。", "authorize");
    }
    if (code === "-25293" || code === "-128") {
      return withRecoveryAction("系统钥匙串授权未通过或已取消。可点击「系统授权解锁」重新授权；原密钥完好保留。", "authorize");
    }
    if (code === "-25300") {
      return withRecoveryAction("系统钥匙串中未找到对应主密钥，已拒绝覆盖原加密库。", "repair");
    }
    return withRecoveryAction(`系统钥匙串访问失败（${code}）；原加密数据保留。`, "retry");
  }
  if (phase === "crypto") {
    return withRecoveryAction("主密钥与现有加密数据不匹配，未修改原数据。", "repair");
  }
  return withRecoveryAction(`凭据保护请求无效（${code}）。`, "repair");
}

function decodeHelperResponse(response: Buffer): Buffer {
  const parsed = JSON.parse(response.toString("utf8")) as unknown;
  if (!parsed || typeof parsed !== "object" || !("value" in parsed) || typeof (parsed as { value: unknown }).value !== "string") {
    throw new Error("Jinn Keychain Helper returned an invalid response shape");
  }
  const decoded = Buffer.from((parsed as { value: string }).value, "base64");
  if (decoded.length === 0) throw new Error("Jinn Keychain Helper returned an empty value");
  return decoded;
}
