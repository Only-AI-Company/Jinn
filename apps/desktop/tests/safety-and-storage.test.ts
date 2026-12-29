import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { evaluateContextPreflight } from "../src/main/pi/contextPreflight";
import { resolveMcpServerConfigs } from "../src/main/pi/mcpSecrets";
import { ApprovalService } from "../src/main/safety/approvalService";
import { isPathInsideWorkspaces } from "../src/main/safety/pathPolicy";
import { isIrreversibleOutwardTool } from "../src/main/safety/redlines";
import { BlobStore } from "../src/main/storage/blobStore";
import { openJinnDatabase } from "../src/main/storage/database";
import { JinnRepositories } from "../src/main/storage/repositories";
import { KeychainVault, type VaultCipher } from "../src/main/storage/vault";

function createTestCipher(available = true): VaultCipher {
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

describe("Safety redlines, KeychainVault, BlobStore, and cold-recovery approvals", () => {
  it("encrypts secrets, resolves keychain:<ref> for MCP in memory, and fails closed without OS cipher", async () => {
    const dir = mkdtempSync(join(tmpdir(), "jinn-v2-vault-"));
    try {
      const secretsFile = join(dir, "secrets.enc");
      const vault = new KeychainVault(secretsFile, createTestCipher(true));
      await vault.setSecret("gmail_token", "sk-live-secret-token-1234567890");

      const diskText = readFileSync(secretsFile, "utf8");
      expect(diskText).not.toContain("sk-live-secret-token-1234567890");

      const resolved = await resolveMcpServerConfigs(
        {
          gmail: {
            command: "npx",
            args: ["-y", "example-gmail-mcp"],
            env: { GMAIL_TOKEN: "keychain:gmail_token", PLAIN_FLAG: "1" },
            enabled: true,
          },
          disabledOne: {
            command: "npx",
            env: { TOKEN: "keychain:missing" },
            enabled: false,
          },
        },
        vault,
      );

      expect(resolved).toHaveLength(1);
      expect(resolved[0]?.env.GMAIL_TOKEN).toBe("sk-live-secret-token-1234567890");
      expect(resolved[0]?.env.PLAIN_FLAG).toBe("1");

      const redacted = await vault.redactSecrets("Auth header: sk-live-secret-token-1234567890 done");
      expect(redacted).not.toContain("sk-live-secret-token-1234567890");
      expect(redacted).toMatch(/\[REDACTED:SECRET_[a-z2-7]{8}\]/);

      const unavailableVault = new KeychainVault(join(dir, "blocked.enc"), createTestCipher(false));
      await expect(unavailableVault.setSecret("k", "v")).rejects.toThrow(/Keychain encryption is unavailable/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("resolves OAuth-backed MCP bearer headers only in memory", async () => {
    const dir = mkdtempSync(join(tmpdir(), "jinn-mcp-oauth-"));
    try {
      const vault = new KeychainVault(join(dir, "secrets.enc"), createTestCipher());
      const resolver = async (slotKey: string) => slotKey === "jinn:t3" ? "oauth-access-token-fixture" : null;
      const [resolved] = await resolveMcpServerConfigs({
        t3: {
          url: "https://example.invalid/mcp",
          headers: { Authorization: "Bearer oauth:jinn:t3" },
          enabled: true,
        },
      }, vault, resolver);
      expect(resolved?.headers.Authorization).toBe("Bearer oauth-access-token-fixture");
      await expect(resolveMcpServerConfigs({
        t3: { url: "https://example.invalid/mcp", headers: { Authorization: "Bearer oauth:jinn:t3" }, enabled: true },
      }, vault)).rejects.toThrow(/OAuth 凭据解析器未就绪/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("redacts browser spills before hashing/writing and refuses an unavailable vault snapshot", async () => {
    const dir = mkdtempSync(join(tmpdir(), "jinn-spill-"));
    try {
      const vault = new KeychainVault(join(dir, "secrets.enc"), createTestCipher());
      const blobs = join(dir, "blobs");
      const store = new BlobStore(blobs, (text, scope) => vault.redactForStorageSync(text, scope));
      const content = "session_token=fixture-cookie-value\nopaque-literal-unique";
      expect(() => store.spillLargeOutput("browser_evaluate", content)).toThrow();
      expect(existsSync(blobs)).toBe(false);
      await vault.setSecret("fixture", "opaque-literal-unique");
      const result = store.spillLargeOutput("browser_evaluate", content, "thread-a");
      const echo = store.spillLargeOutput("browser_evaluate", "bare fixture-cookie-value", "thread-a");
      expect(readFileSync(echo.blobPath, "utf8")).toContain("bare [REDACTED:");
      const saved = readFileSync(result.blobPath, "utf8");
      expect(saved).toContain("session_token=[REDACTED:");
      expect(saved).not.toContain("fixture-cookie-value");
      expect(saved).not.toContain("opaque-literal-unique");
      expect(result.totalBytes).toBe(Buffer.byteLength(saved));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("saves a whole oversized output under ~/.jinn/blobs, nothing cut", () => {
    const dir = mkdtempSync(join(tmpdir(), "jinn-v2-blobs-"));
    try {
      const store = new BlobStore(dir);
      const large = "A".repeat(25_000);
      const result = store.spillLargeOutput("web_fetch", large);
      expect(result.totalBytes).toBe(25_000);
      expect(result.blobPath.startsWith(dir)).toBe(true);
      expect(readFileSync(result.blobPath, "utf8")).toBe(large);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enforces workspace boundary and irreversible outward classification only", () => {
    const dir = mkdtempSync(join(tmpdir(), "jinn-v2-ws-"));
    try {
      expect(isPathInsideWorkspaces(join(dir, "src/index.ts"), [dir])).toBe(true);
      expect(isPathInsideWorkspaces(join(dir, "../escape.txt"), [dir])).toBe(false);

      expect(isIrreversibleOutwardTool("mcp__gmail__send_email")).toBe(true);
      expect(isIrreversibleOutwardTool("publish_release")).toBe(true);
      expect(
        isIrreversibleOutwardTool(
          "browser_act",
          { action: "click", ref: "submit-btn" },
          { dynamicRisk: { irreversibleOutward: true, labelHint: "元素: 提交订单" } },
        ),
      ).toBe(true);
      expect(
        isIrreversibleOutwardTool(
          "browser_act",
          { action: "click", ref: "next-tab" },
          { dynamicRisk: { irreversibleOutward: false } },
        ),
      ).toBe(false);
      expect(isIrreversibleOutwardTool("file_read")).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("persists pending approvals across restart and blocks duplicate actions via action_audit idempotency lock", async () => {
    const db = await openJinnDatabase(":memory:");
    try {
      const repos = new JinnRepositories(db.client);
      const service1 = new ApprovalService(repos);

      // Start pending approval and resolve in-flight
      const reqPromise = service1.requestApproval({
        threadId: "thr-1",
        partnerId: "boss",
        toolName: "mcp__gmail__send_email",
        actionSummary: "Send outreach email",
        payloadJson: '{"to":"ceo@example.com"}',
        idempotencyKey: "idem-mail-1",
      });
      await new Promise((r) => setTimeout(r, 20));
      const pending = await service1.listPending("thr-1");
      expect(pending).toHaveLength(1);
      await service1.resolve(pending[0]!.id, "approved");
      const decision = await reqPromise;
      expect(decision.status).toBe("approved");

      // Commit audit receipt
      await service1.recordActionAudit({
        idempotencyKey: "idem-mail-1",
        approvalId: pending[0]!.id,
        threadId: "thr-1",
        toolName: "mcp__gmail__send_email",
        targetSummary: "Send outreach email",
        status: "committed",
        externalReceiptJson: '{"messageId":"m-99"}',
      });

      // Duplicate outward call with same idempotencyKey must be denied immediately without re-sending
      const duplicate = await service1.requestApproval({
        threadId: "thr-1",
        partnerId: "boss",
        toolName: "mcp__gmail__send_email",
        actionSummary: "Send outreach email",
        payloadJson: '{"to":"ceo@example.com"}',
        idempotencyKey: "idem-mail-1",
      });
      expect(duplicate.status).toBe("denied");
      expect(duplicate.note).toMatch(/幂等锁|idempotency lock/i);

      // Simulate restart cold-recovery: create new ApprovalService over same SQLite DB
      const coldPending = await repos.createApproval({
        threadId: "thr-2",
        partnerId: "boss",
        toolName: "mcp__gmail__send_email",
        actionSummary: "Cold recovered mail",
        payloadJson: "{}",
        idempotencyKey: "idem-mail-2",
      });
      const service2 = new ApprovalService(repos);
      const recovered = await service2.listPending();
      expect(recovered.some((a) => a.id === coldPending.id)).toBe(true);
      const resolvedCold = await service2.resolve(coldPending.id, "denied");
      expect(resolvedCold.status).toBe("denied");
    } finally {
      db.close();
    }
  });

  it("blocks prompts exceeding 80% of real model context window during preflight", () => {
    const blocked = evaluateContextPreflight({
      estimatedBaseTokens: 8478,
      contextWindow: 8192,
      modelLabel: "small-window/model",
    });
    expect(blocked.ok).toBe(false);
    expect(blocked.message).toContain("已超过模型");

    const ok = evaluateContextPreflight({
      estimatedBaseTokens: 3200,
      contextWindow: 128_000,
      modelLabel: "any-provider/any-model",
    });
    expect(ok.ok).toBe(true);

    // Compactable history over 85% delegates to Pi native compaction when non-compactable input still fits (17).
    const compactable = evaluateContextPreflight({
      estimatedBaseTokens: 9000,
      nonCompactableTokens: 2000,
      contextWindow: 8192,
      modelLabel: "small-window/model",
    });
    expect(compactable.ok).toBe(true);
    expect(compactable.needsCompaction).toBe(true);

    // Non-compactable input alone exceeding the real model window still hard-rejects cleanly.
    const hardOver = evaluateContextPreflight({
      estimatedBaseTokens: 9500,
      nonCompactableTokens: 8500,
      contextWindow: 8192,
      modelLabel: "small-window/model",
    });
    expect(hardOver.ok).toBe(false);
  });
});
