import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ProviderManager } from "../src/main/providers/providerManager";
import { CredentialVault, type VaultKeyProtector } from "../src/main/storage/credentialVault";
import { VaultCredentialStore } from "../src/main/storage/vaultCredentialStore";

/**
 * Pi's model runtime keeps a models file and a models cache. Left to its default they live under the Pi
 * command line's own directory, so Jinn would read another app's models and write its cache there.
 */

const tempDirs: string[] = [];
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;

afterEach(() => {
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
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

describe("Where the model runtime keeps its files", () => {
  it("reads the models file from Jinn's data directory and leaves the Pi command line's directory alone", async () => {
    const home = mkdtempSync(join(tmpdir(), "jinn-runtime-files-"));
    tempDirs.push(home);
    const userData = join(home, "data");
    mkdirSync(userData, { recursive: true });
    // Where the Pi command line would keep its files, pointed at so the test can see anything landing there.
    const agentDir = join(home, "pi-agent");
    process.env.PI_CODING_AGENT_DIR = agentDir;

    writeFileSync(
      join(userData, "pi-models.json"),
      JSON.stringify({
        providers: {
          "file-provider": {
            baseUrl: "http://127.0.0.1:1/v1",
            api: "openai-completions",
            models: [{ id: "from-file", name: "From File", contextWindow: 321_000 }],
          },
        },
      }),
    );

    const vault = new CredentialVault(userData, protectorFor(randomBytes(32)));
    await vault.initialize({ createIfMissing: false, allowUserInteraction: false });
    const manager = new ProviderManager(userData, vault, new VaultCredentialStore(userData, vault));
    const runtime = await manager.ensureRuntime();

    // Read from Jinn's data directory: the provider the file defines is there.
    expect(runtime.getModel("file-provider", "from-file")).toMatchObject({ name: "From File", contextWindow: 321_000 });
    // Nothing was read from or written to the Pi command line's directory.
    expect(existsSync(agentDir)).toBe(false);
    // Jinn's own directory is where the runtime's files are.
    expect(existsSync(join(userData, "pi-models.json"))).toBe(true);
  });
});
