import { randomBytes } from "node:crypto";
import { createCipheriv, createDecipheriv } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JinnHostBridge } from "@shared/hostBridge";
import type { VaultKeyProtector } from "../../src/main/storage/credentialVault";
import type { VaultCipher } from "../../src/main/storage/vault";

const tempDirs: string[] = [];

/** Registers a temp dir for the file's `afterEach` cleanup and returns it. */
export function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `${prefix}${Math.random().toString(36).slice(2)}`));
  tempDirs.push(dir);
  return dir;
}

export function cleanupTempDirs(): void {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
}

export function createMemoryProtector(): VaultKeyProtector {
  const kek = randomBytes(32);
  return {
    async wrap(dek: Buffer): Promise<Buffer> {
      const nonce = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", kek, nonce);
      const ct = Buffer.concat([cipher.update(dek), cipher.final()]);
      return Buffer.concat([nonce, ct, cipher.getAuthTag()]);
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

export function createTestCipher(available = true): VaultCipher {
  return {
    isAvailable: () => available,
    async encrypt(plaintext: string): Promise<Buffer> {
      return Buffer.from(`enc:${Buffer.from(plaintext, "utf8").toString("base64")}`, "utf8");
    },
    async decrypt(ciphertext: Buffer): Promise<string> {
      const text = ciphertext.toString("utf8");
      if (!text.startsWith("enc:")) throw new Error("Invalid ciphertext");
      return Buffer.from(text.slice(4), "base64").toString("utf8");
    },
  };
}

/** A bridge stub whose `safety` surface is fully specified, for extension-hook tests. */
export interface SafetyBridgeStubOptions {
  evaluateToolCall: JinnHostBridge["safety"]["evaluateToolCall"];
  redactSecrets: JinnHostBridge["safety"]["redactSecrets"];
  spillLargeOutput: JinnHostBridge["safety"]["spillLargeOutput"];
  finishApprovedToolCall?: JinnHostBridge["safety"]["finishApprovedToolCall"];
  endRun?: JinnHostBridge["safety"]["endRun"];
}

export function safetyBridgeStub(options: SafetyBridgeStubOptions): JinnHostBridge {
  return {
    protocolVersion: 1,
    safety: {
      redactSecrets: options.redactSecrets,
      evaluateToolCall: options.evaluateToolCall,
      spillLargeOutput: options.spillLargeOutput,
      ...(options.finishApprovedToolCall ? { finishApprovedToolCall: options.finishApprovedToolCall } : {}),
      ...(options.endRun ? { endRun: options.endRun } : {}),
    },
  } as unknown as JinnHostBridge;
}
