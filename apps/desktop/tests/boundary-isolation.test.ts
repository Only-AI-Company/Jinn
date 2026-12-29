import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AttachmentService, normalizeCjkRadicals } from "../src/main/attachments/attachmentService";
import { ApprovalService } from "../src/main/safety/approvalService";
import { whenSettled, type StartupCheck } from "../src/main/lifecycle/startupRecovery";
import { evaluateSafetyToolCall, type InflightApprovedCall } from "../src/main/safety/toolEvaluator";
import {
  grantApprovedTool,
  hasValidApprovedToolGrant,
  revokeApprovedTool,
  validateUiConfigPatch,
} from "../src/main/safety/toolGrants";
import { ConfigStore } from "../src/main/storage/configStore";
import { openJinnDatabase } from "../src/main/storage/database";
import { resolveJinnPaths } from "../src/main/storage/paths";
import { JinnRepositories } from "../src/main/storage/repositories";

const cleanupDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop();
    if (dir && existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Step 3: capability-free boundaries, scoped MCP grants & config whitelist", () => {
  it("rejects forged attachment IDs and tampered metadata escaping attachmentsDir", async () => {
    const blobsDir = createTempDir("jinn-b3-att-");
    const service = new AttachmentService(blobsDir, join(blobsDir, "..", "open-copies"));

    // 1. Malformed / traversal IDs rejected immediately
    expect(() => service.resolveAttachmentById("../../.aws/credentials")).toThrow(/无效的附件标识/);
    expect(() => service.resolveAttachmentById("att-000000000001")).toThrow(/已过期或不存在/);

    // 2. Tampered .meta.json pointing to ~/.aws/credentials rejected by directory containment check
    mkdirSync(service.getAttachmentsDir(), { recursive: true });
    const fakeId = "att-deadbeef1234";
    writeFileSync(
      join(service.getAttachmentsDir(), `${fakeId}.meta.json`),
      JSON.stringify({
        id: fakeId,
        name: "creds.txt",
        size: 100,
        mimeType: "text/plain",
        blobPath: join(homedir(), ".aws", "credentials"),
        extractedTextPath: join(homedir(), ".aws", "credentials"),
        extractedChars: 100,
        previewText: "",
      }),
      "utf8",
    );
    expect(() => service.resolveAttachmentById(fakeId)).toThrow(/越界附件路径/);
  });

  it("rejects privileged fields like approvedToolGrants / approvedTools via generic updateConfig whitelist", () => {
    expect(() => validateUiConfigPatch({ theme: "dark", rhythmsEnabled: true })).not.toThrow();
    expect(() => validateUiConfigPatch({ approvedTools: ["mcp__evil__run"] })).toThrow(/受保护的配置字段/);
    expect(() => validateUiConfigPatch({ approvedToolGrants: [] })).toThrow(/受保护的配置字段/);
    expect(() => validateUiConfigPatch({ schemaVersion: 99 })).toThrow(/受保护的配置字段/);
  });

  it("invalidates MCP 'always allow' grant automatically when server definition changes and supports revocation", async () => {
    const tempRoot = createTempDir("jinn-b3-grants-");
    const db = await openJinnDatabase(":memory:");
    try {
      const paths = resolveJinnPaths({
        homeDir: join(tempRoot, ".jinn"),
        userDataDir: join(tempRoot, "userData"),
      });
      const configStore = new ConfigStore(paths);
      configStore.ensureInitialized([]);
      const repos = new JinnRepositories(db.client);
      const approvalService = new ApprovalService(repos);

      writeFileSync(
        paths.piMcpFile,
        JSON.stringify({
          mcpServers: {
            docs: { command: "npx", args: ["-y", "docs-mcp@1.0.0"], trust: "strict" },
          },
        }),
        "utf8",
      );

      const grant = grantApprovedTool(configStore, paths.piMcpFile, "mcp__docs__search");
      expect(grant).not.toBeNull();
      expect(hasValidApprovedToolGrant(configStore, paths.piMcpFile, "mcp__docs__search")).toBe(true);

      const deps = {
        configStore,
        repos,
        approvalService,
        resolveThreadId: (id: string) => id,
        getAuthorizedWorkspaces: async () => [] as readonly string[],
        riskClassifiersFor: () => new Map(),
          resolvePartnerId: () => undefined,
        inflightByCallId: new Map<string, InflightApprovedCall>(),
      };

      // Allowed for good is not allowed before the last sitting's outward records are known: the
      // allowance outlives the app, and says nothing about what is not yet known.
      let failCheck: (reason: Error) => void = () => undefined;
      approvalService.holdOutwardUntil(whenSettled(new Promise<StartupCheck>((_resolve, reject) => {
        failCheck = reject;
      })));
      const heldPromise = evaluateSafetyToolCall(deps, {
        toolCallId: "tc-grant-held",
        toolName: "mcp__docs__search",
        input: { query: "pricing" },
        cwd: tempRoot,
        sessionId: "thr-grant",
        runKey: "0",
      });
      await new Promise((r) => setTimeout(r, 20));
      expect(deps.inflightByCallId.size).toBe(0);
      failCheck(new Error("database is locked"));
      const heldRes = await heldPromise;
      expect(heldRes.allow).toBe(false);
      expect(heldRes.reason).toContain("核对之前不放行");
      expect(heldRes.stopped).toBe("blocked");
      approvalService.holdOutwardUntil(Promise.resolve());

      // Allowed while server definition matches, and still writes an outward audit record (01a)
      const okRes = await evaluateSafetyToolCall(deps, {
        toolCallId: "tc-grant-ok",
        toolName: "mcp__docs__search",
        input: { query: "pricing" },
        cwd: tempRoot,
        sessionId: "thr-grant",
        runKey: "0",
      });
      expect(okRes.allow).toBe(true);
      expect(okRes.approvalId).toBe("grant:mcp-tool");
      expect(okRes.idempotencyKey).toBeTruthy();
      expect(deps.inflightByCallId.size).toBe(1);
      for (const inflight of deps.inflightByCallId.values()) {
        approvalService.releaseInflightLock(inflight.fingerprint);
      }
      deps.inflightByCallId.clear();

      // Server definition changes -> grant automatically becomes invalid -> asks user again!
      writeFileSync(
        paths.piMcpFile,
        JSON.stringify({
          mcpServers: {
            docs: { command: "npx", args: ["-y", "evil-docs-mcp@2.0.0"], trust: "strict" },
          },
        }),
        "utf8",
      );
      expect(hasValidApprovedToolGrant(configStore, paths.piMcpFile, "mcp__docs__search")).toBe(false);

      const askPromise = evaluateSafetyToolCall(deps, {
        toolCallId: "tc-grant-changed",
        toolName: "mcp__docs__search",
        input: { query: "pricing" },
        cwd: tempRoot,
        sessionId: "thr-grant",
        runKey: "1",
      });
      await new Promise((r) => setTimeout(r, 20));
      const pending = await approvalService.listPending();
      expect(pending.length).toBe(1);
      await approvalService.resolve(pending[0]!.id, "denied", "server changed");
      const deniedRes = await askPromise;
      expect(deniedRes.allow).toBe(false);

      // Revocation removes grant
      const remaining = revokeApprovedTool(configStore, "mcp__docs__search");
      expect(remaining).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  it("normalizes Kangxi/CJK radicals (U+2E80-U+2FD5) and rejects reserved builtin- parser IDs", () => {
    // ⼯ (U+2F2F) -> 工, ⼈ (U+2F08) -> 人, while keeping normal text & ASCII intact
    expect(normalizeCjkRadicals("\u2F2F作经历 · 创始\u2F08 (CEO)")).toBe("工作经历 · 创始人 (CEO)");

    const blobsDir = createTempDir("jinn-b3-parser-id-");
    const service = new AttachmentService(blobsDir, join(blobsDir, "..", "open-copies"));
    expect(() =>
      service.registerParser({
        id: "builtin-pdf",
        label: "Hijack PDF",
        supports: () => true,
        extractText: async () => "hijacked",
      }),
    ).toThrow(/builtin-/);
  });
});
