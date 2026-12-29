import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { AttachmentService } from "../src/main/attachments/attachmentService";
import { encodePromptEnvelope } from "../src/main/pi/envelope";
import { ExtensionManager } from "../src/main/pi/extensionManager";
import { loadChatHistoryFromSessionFile } from "../src/main/pi/sessionHistory";
import { PiSessionHost } from "../src/main/pi/sessionHost";
import { ProviderManager } from "../src/main/providers/providerManager";
import { ApprovalService } from "../src/main/safety/approvalService";
import { ConfigStore } from "../src/main/storage/configStore";
import { CredentialVault, type VaultKeyProtector } from "../src/main/storage/credentialVault";
import { openJinnDatabase } from "../src/main/storage/database";
import { resolveJinnPaths } from "../src/main/storage/paths";
import { JinnRepositories } from "../src/main/storage/repositories";
import { VaultCredentialStore } from "../src/main/storage/vaultCredentialStore";

const memoryProtector: VaultKeyProtector = {
  async wrap(dek) {
    return Buffer.from(dek);
  },
  async unwrap(wrapped) {
    return Buffer.from(wrapped);
  },
};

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

describe("Step 4: single thread-state writer, deletion cleanup & truncation reload", () => {
  it("keeps thread 'active' when a waiting worker is cancelled while another execution is still running, and respects archived > waiting > active > idle", async () => {
    const home = createTempDir("jinn-s4-home-");
    const userData = createTempDir("jinn-s4-ud-");
    const db = await openJinnDatabase(":memory:");
    try {
      const paths = resolveJinnPaths({ homeDir: home, userDataDir: userData });
      const configStore = new ConfigStore(paths);
      const extManager = new ExtensionManager(paths, configStore);
      configStore.ensureInitialized(extManager.getBuiltinPackagePaths());

      const vault = new CredentialVault(userData, memoryProtector);
      await vault.initialize({ createIfMissing: true });
      const providerManager = new ProviderManager(userData, vault, new VaultCredentialStore(userData, vault));
      const repos = new JinnRepositories(db.client);
      const approvalService = new ApprovalService(repos);
      const sessionHost = new PiSessionHost(paths, configStore, repos, providerManager, extManager);

      approvalService.onThreadStateMaybeChanged((tid) => {
        void sessionHost.reconcileThreadState(tid);
      });

      const thread = await sessionHost.createThread({ title: "Lifecycle State Test" });

      // Simulate an active running partner job (or running Boss execution)
      const job = await repos.createPartnerJob({
        parentThreadId: thread.id,
        partnerId: "bob",
        runtime: "acp",
        prompt: "run analysis",
        cwd: home,
        externalSessionId: null,
      });
      expect(await sessionHost.reconcileThreadState(thread.id)).toBe("active");

      // Worker requests permission -> thread transitions to "waiting"
      const aprPromise = approvalService.requestApproval({
        threadId: thread.id,
        partnerId: "claude-dev",
        toolName: "acp_permission",
        actionSummary: "run npm test",
        payloadJson: "{}",
        idempotencyKey: `idem-s4-${Date.now()}`,
      });
      await new Promise((r) => setTimeout(r, 20));
      expect((await repos.getThread(thread.id))?.state).toBe("waiting");

      // Cancel that waiting worker -> because bob is STILL running, thread MUST return to "active" (NOT "idle")!
      await approvalService.expireApprovalsForPartner(thread.id, "claude-dev");
      await aprPromise;
      await new Promise((r) => setTimeout(r, 20));
      expect((await repos.getThread(thread.id))?.state).toBe("active");

      // Archive takes top priority over active
      await sessionHost.setThreadArchived(thread.id, true);
      expect(await sessionHost.reconcileThreadState(thread.id)).toBe("archived");

      // Unarchiving recomputes real state ("active" while job runs, "idle" after job finishes)
      await sessionHost.setThreadArchived(thread.id, false);
      expect((await repos.getThread(thread.id))?.state).toBe("active");

      await repos.finishPartnerJob(job.id, "completed", "done");
      expect(await sessionHost.reconcileThreadState(thread.id)).toBe("idle");
    } finally {
      db.close();
    }
  });

  it("deletes owned attachment blobs, .txt, .meta.json, and session JSONL when deleting a thread", async () => {
    const home = createTempDir("jinn-s4-del-home-");
    const userData = createTempDir("jinn-s4-del-ud-");
    const db = await openJinnDatabase(":memory:");
    try {
      const paths = resolveJinnPaths({ homeDir: home, userDataDir: userData });
      const configStore = new ConfigStore(paths);
      const extManager = new ExtensionManager(paths, configStore);
      configStore.ensureInitialized(extManager.getBuiltinPackagePaths());

      const vault = new CredentialVault(userData, memoryProtector);
      await vault.initialize({ createIfMissing: true });
      const providerManager = new ProviderManager(userData, vault, new VaultCredentialStore(userData, vault));
      const repos = new JinnRepositories(db.client);
      const sessionHost = new PiSessionHost(paths, configStore, repos, providerManager, extManager);
      const attachmentService = new AttachmentService(paths.blobsDir, join(paths.blobsDir, "..", "open-copies"));

      // Stage a real attachment
      const handle = await attachmentService.stageAttachment({
        fileName: "contract-draft.md",
        mimeType: "text/markdown",
        dataBase64: Buffer.from("Confidential contract terms", "utf8").toString("base64"),
      });
      const staged = attachmentService.resolveAttachmentById(handle.id);
      const metaPath = join(attachmentService.getAttachmentsDir(), `${handle.id}.meta.json`);

      // Write an envelope referencing this attachment into a real Pi JSONL session file
      const sm = SessionManager.create(home, paths.sessionsDir);
      sm.appendMessage({
        role: "user",
        content: [
          {
            type: "text",
            text: encodePromptEnvelope({
              source: "user",
              text: "帮我看下合同条款",
              attachments: [staged],
            }),
          },
        ],
        timestamp: Date.now(),
      });
      const sessionFile = sm.getSessionFile()!;

      const thread = await sessionHost.createThread({ title: "Thread To Delete" });
      await repos.upsertThread({ ...thread, piSessionPath: sessionFile });

      expect(existsSync(staged.blobPath)).toBe(true);
      expect(existsSync(staged.extractedTextPath)).toBe(true);
      expect(existsSync(metaPath)).toBe(true);
      expect(existsSync(sessionFile)).toBe(true);

      const deleted = await sessionHost.deleteThread(thread.id);
      expect(deleted).toBe(true);
      expect(await repos.getThread(thread.id)).toBeNull();
      expect(existsSync(staged.blobPath)).toBe(false);
      expect(existsSync(staged.extractedTextPath)).toBe(false);
      expect(existsSync(metaPath)).toBe(false);
      expect(existsSync(sessionFile)).toBe(false);
    } finally {
      db.close();
    }
  });

  it("merges jinn_truncation_notice onto the assistant turn tail instead of creating a detached system card", () => {
    const dir = createTempDir("jinn-s4-trunc-");
    const sm = SessionManager.create(dir, dir);
    sm.appendMessage({
      role: "user",
      content: [{ type: "text", text: encodePromptEnvelope({ source: "user", text: "写一份长报告" }) }],
      timestamp: Date.now(),
    });
    sm.appendMessage({
      role: "assistant",
      content: [{ type: "text", text: "第一部分内容..." }],
      api: "openai-completions",
      provider: "mock",
      model: "mock-model",
      usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: "length",
      timestamp: Date.now(),
    });
    sm.appendCustomMessageEntry(
      "jinn_truncation_notice",
      "> ⚠️ 本轮输出达到模型单次长度上限，已被截断。回复「继续」可接着输出剩余内容。",
      true,
    );

    const history = loadChatHistoryFromSessionFile(sm.getSessionFile()!, "老板");
    expect(history).toHaveLength(2);
    expect(history[1]?.role).toBe("assistant");
    expect(history[1]?.text).toContain("第一部分内容...");
    expect(history[1]?.text).toContain("已被截断");
    // The flag is what lets the timeline offer to go on, instead of the wording of the notice.
    expect(history[1]?.truncated).toBe(true);
  });
});
