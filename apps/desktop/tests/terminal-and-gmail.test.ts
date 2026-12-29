import { MemoryService } from "../src/main/memory/memoryService";
import { TurnTrustRegistry } from "../src/main/pi/turnTrust";
import { domainRig } from "./helpers/domainRig";
import { PersonaService } from "../src/main/memory/personaService";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ExtensionManager } from "../src/main/pi/extensionManager";
import { registerJinnHostBridge } from "../src/main/pi/hostBridge";
import { InboxSourceRegistry } from "../src/main/pi/inboxSourceRegistry";
import { isIrreversibleOutwardTool } from "../src/main/safety/redlines";
import { ApprovalService } from "../src/main/safety/approvalService";
import { BlobStore } from "../src/main/storage/blobStore";
import { ConfigStore } from "../src/main/storage/configStore";
import { CredentialVault, type VaultKeyProtector } from "../src/main/storage/credentialVault";
import { openJinnDatabase } from "../src/main/storage/database";
import { OAuthLoopbackService } from "../src/main/storage/oauthLoopbackService";
import { resolveJinnPaths } from "../src/main/storage/paths";
import { JinnRepositories } from "../src/main/storage/repositories";
import { createCredentialVaultCipher, KeychainVault } from "../src/main/storage/vault";
import { VaultCredentialStore } from "../src/main/storage/vaultCredentialStore";
import { UserTerminalManager } from "../src/main/terminal/userTerminalManager";
import { setJinnHostBridge } from "../src/shared/hostBridge";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createMemoryProtector(): VaultKeyProtector {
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

afterEach(() => {
  setJinnHostBridge(null);
  delete (globalThis as Record<PropertyKey, unknown>)[Symbol.for("jinn.piExtGmail.fetch")];
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("Real macOS PTY Terminal, Generic OAuth Loopback & Independent Gmail Pi Package", () => {
  it("spawns a real interactive PTY shell, handles input/resize/scrollback, and exits cleanly", async () => {
    const cwd = makeTempDir("jinn-pty-test-");
    const manager = new UserTerminalManager();
    let collected = "";
    let exitedCode: number | null = null;

    const unsub = manager.onEvent((ev) => {
      if (ev.type === "data") collected += ev.data;
      if (ev.type === "exit") exitedCode = ev.exitCode;
    });

    try {
      const session = manager.create({ cwd, cols: 90, rows: 24, title: "Test Shell" });
      expect(session.status).toBe("running");
      expect(manager.list()).toHaveLength(1);

      manager.resize(session.id, 120, 36);
      manager.write(session.id, "echo JINN_PTY_REAL_OK\r");

      const deadline = Date.now() + 8000;
      while (!collected.includes("JINN_PTY_REAL_OK") && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 100));
      }

      expect(collected).toContain("JINN_PTY_REAL_OK");
      expect(manager.getSnapshot(session.id)).toContain("JINN_PTY_REAL_OK");

      manager.write(session.id, "exit 0\r");
      const exitDeadline = Date.now() + 5000;
      while (exitedCode === null && Date.now() < exitDeadline) {
        await new Promise((r) => setTimeout(r, 80));
      }
      expect(exitedCode).toBe(0);
    } finally {
      unsub();
      manager.dispose();
    }
  }, 15_000);

  it("completes generic OAuth 2.0 PKCE loopback login, stores encrypted token, and auto-refreshes expired token", async () => {
    const userData = makeTempDir("jinn-oauth-test-");
    const vault = new CredentialVault(userData, createMemoryProtector());
    await vault.initialize({ createIfMissing: true, allowUserInteraction: false });
    const credStore = new VaultCredentialStore(userData, vault);

    let grantTypesSeen: string[] = [];
    const tokenServer = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk.toString("utf8");
      });
      req.on("end", () => {
        const params = new URLSearchParams(body);
        const grantType = params.get("grant_type") ?? "";
        grantTypesSeen.push(grantType);
        res.writeHead(200, { "Content-Type": "application/json" });
        if (grantType === "authorization_code") {
          res.end(
            JSON.stringify({
              access_token: "access-initial-token-12345",
              refresh_token: "refresh-token-abcde",
              expires_in: 120,
              scope: "read write",
            }),
          );
          return;
        }
        res.end(
          JSON.stringify({
            access_token: "access-refreshed-token-67890",
            expires_in: 3600,
          }),
        );
      });
    });

    await new Promise<void>((r) => tokenServer.listen(0, "127.0.0.1", () => r()));
    const tokenPort = (tokenServer.address() as AddressInfo).port;

    try {
      const oauth = new OAuthLoopbackService(credStore, {
        openExternalUrl: async (authUrl) => {
          const parsed = new URL(authUrl);
          expect(parsed.searchParams.get("code_challenge_method")).toBe("S256");
          const redirectUri = parsed.searchParams.get("redirect_uri")!;
          const state = parsed.searchParams.get("state")!;
          const callbackResp = await fetch(`${redirectUri}?code=test-auth-code&state=${encodeURIComponent(state)}`);
          expect(callbackResp.status).toBe(200);
        },
      });

      const login = await oauth.startLogin({
        slotKey: "gmail:owner@example.com",
        authorizationEndpoint: "https://example.invalid/oauth/authorize",
        tokenEndpoint: `http://127.0.0.1:${tokenPort}/token`,
        clientId: "test-client-id",
        scopes: ["read", "write"],
      });
      expect(login.slotKey).toBe("gmail:owner@example.com");

      const accounts = await oauth.listAccounts("gmail:");
      expect(accounts).toHaveLength(1);
      expect(accounts[0]?.slotKey).toBe("gmail:owner@example.com");

      const firstToken = await oauth.getValidAccessToken("gmail:owner@example.com");
      expect(firstToken).toBe("access-initial-token-12345");

      // Force token near expiry to verify transparent refresh_token flow
      await credStore.modify("gmail:owner@example.com", async (cur) =>
        cur && cur.type === "oauth" ? { ...cur, expires: Date.now() - 1000 } : cur,
      );
      const refreshedToken = await oauth.getValidAccessToken("gmail:owner@example.com");
      expect(refreshedToken).toBe("access-refreshed-token-67890");
      expect(grantTypesSeen).toEqual(["authorization_code", "refresh_token"]);

      expect(await oauth.logout("gmail:owner@example.com")).toBe(true);
      expect(await oauth.listAccounts("gmail:")).toHaveLength(0);
    } finally {
      await new Promise<void>((r) => tokenServer.close(() => r()));
    }
  });

  it("discovers, toggles, syncs deduplicated Inbox mail, and redline-guards gmail_send via independent @jinn/pi-ext-gmail", async () => {
    const homeDir = makeTempDir("jinn-gmail-home-");
    const userDataDir = makeTempDir("jinn-gmail-ud-");
    const paths = resolveJinnPaths({ homeDir, userDataDir });
    const configStore = new ConfigStore(paths);
    const packagesDir = resolve(process.cwd(), "../../packages");
    const extensionManager = new ExtensionManager(paths, configStore, packagesDir);
    configStore.ensureInitialized(extensionManager.getBuiltinPackagePaths());

    const credVault = new CredentialVault(userDataDir, createMemoryProtector());
    await credVault.initialize({ createIfMissing: true, allowUserInteraction: false });
    const credStore = new VaultCredentialStore(userDataDir, credVault);
    const vault = new KeychainVault(paths.secretsFile, createCredentialVaultCipher(credVault), credStore);
    const db = await openJinnDatabase(paths.databaseFile);
    const repos = new JinnRepositories(db.client);
    const blobStore = new BlobStore(paths.blobsDir);
    const approvalService = new ApprovalService(repos);
    const inboxSourceRegistry = new InboxSourceRegistry();
    const oauthService = new OAuthLoopbackService(credStore, {
      openExternalUrl: async () => undefined,
    });

    extensionManager.onBeforeReload(() => inboxSourceRegistry.clear());
    registerJinnHostBridge({
      configStore,
      repos,
      vault,
      blobStore,
      approvalService,
      browserManager: {} as never,
      partnerManager: {} as never,
      sessionHost: { resolveThreadId: (id: string) => id } as never,
      extensionManager,
      inboxSourceRegistry,
      oauthService,
      memoryService: new MemoryService(paths, new TurnTrustRegistry()),
      turnTrust: new TurnTrustRegistry(),
      personaService: new PersonaService(configStore, new TurnTrustRegistry()),
      selfUpdates: { post: () => undefined },
      ...domainRig(repos, extensionManager),
    });

    try {
      // 1. Discovered as opt-in independent official plugin, disabled by default
      const initialList = await extensionManager.reload();
      const gmailEntry = initialList.find((e) => e.name === "@jinn/pi-ext-gmail");
      expect(gmailEntry).toBeDefined();
      expect(gmailEntry?.sourceKind).toBe("official-optional");
      expect(gmailEntry?.enabled).toBe(false);
      expect(await inboxSourceRegistry.listStatuses()).toHaveLength(0);

      // 2. Enable independent Gmail plugin via standard toggleExtension
      const enabledList = await extensionManager.toggleExtension(gmailEntry!.id, true);
      const activeGmail = enabledList.find((e) => e.name === "@jinn/pi-ext-gmail");
      expect(activeGmail?.enabled).toBe(true);
      expect(activeGmail?.status).toBe("ready");
      // Listed as the host registered them; the order is Pi's, not a contract.
      expect([...(activeGmail?.tools ?? [])].sort()).toEqual(
        [
          "gmail_accounts",
          "gmail_attachment_get",
          "gmail_check_bounces",
          "gmail_connect",
          "gmail_draft_create",
          "gmail_draft_delete",
          "gmail_draft_list",
          "gmail_draft_update",
          "gmail_label_account",
          "gmail_list_sent",
          "gmail_read",
          "gmail_read_thread",
          "gmail_search",
          "gmail_send",
          "gmail_sync_inbox",
          "gmail_verify_sent",
        ].sort(),
      );
      expect(activeGmail?.skills).toContain("jinn-gmail");

      // 3. Verify ToolAnnotations on gmail_send trigger Redline 2 automatically (zero Gmail code in Host Core)
      const sendTool = extensionManager.findToolDefinition("gmail_send");
      expect(sendTool?.annotations?.openWorldHint).toBe(true);
      expect(sendTool?.annotations?.destructiveHint).toBe(true);
      expect(sendTool?.annotations?.idempotentHint).toBe(false);
      expect(
        isIrreversibleOutwardTool("custom_ext_action", {}, { annotations: sendTool?.annotations }),
      ).toBe(true);

      // 4. Generic Inbox source registered immediately, shows disconnected until OAuth token present
      const preStatuses = await inboxSourceRegistry.listStatuses();
      expect(preStatuses).toHaveLength(1);
      expect(preStatuses[0]?.id).toBe("gmail");
      expect(preStatuses[0]?.connected).toBe(false);

      // 5. Seed encrypted OAuth token + mock Gmail REST API -> sync into SQLite Inbox + cursor advance + dedupe
      await credStore.modify("gmail:demo@example.com", async () => ({
        type: "oauth",
        access: "mock-gmail-access-token",
        refresh: "mock-gmail-refresh-token",
        expires: Date.now() + 3_600_000,
      }));

      let syncCall = 0;
      (globalThis as Record<PropertyKey, unknown>)[Symbol.for("jinn.piExtGmail.fetch")] = async (
        input: string | URL,
      ) => {
        const url = String(input);
        const okJson = (data: unknown) =>
          new Response(JSON.stringify(data), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        if (url.endsWith("/profile")) {
          return okJson({ emailAddress: "demo@example.com", historyId: "9001" });
        }
        if (url.includes("/messages?")) {
          return okJson({ messages: [{ id: "msg-101" }] });
        }
        if (url.includes("/history?")) {
          syncCall += 1;
          return okJson({
            historyId: syncCall === 1 ? "9002" : "9003",
            // As the real API sends it: each history record carries its own id, which is the cursor.
            history: [{ id: syncCall === 1 ? "9002" : "9003", messagesAdded: [{ message: { id: "msg-101" } }] }],
          });
        }
        if (url.includes("/messages/msg-101")) {
          return okJson({
            id: "msg-101",
            threadId: "th-101",
            snippet: "Invoice Q4 attached for approval",
            payload: {
              headers: [
                { name: "Subject", value: "Q4 Partnership Renewal" },
                { name: "From", value: "Alice <alice@partner.example>" },
                { name: "Date", value: "Fri, 04 Dec 2026 10:00:00 +0800" },
              ],
            },
          });
        }
        return new Response("Not Found", { status: 404 });
      };

      const connectedStatuses = await inboxSourceRegistry.listStatuses();
      expect(connectedStatuses[0]?.connected).toBe(true);
      expect(connectedStatuses[0]?.accountSummary).toBe("demo@example.com");

      const firstSync = await inboxSourceRegistry.syncSource("gmail");
      expect(firstSync.ingestedCount).toBe(1);
      expect(firstSync.deduplicatedCount).toBe(0);

      const inboxItems = await repos.listInbox("unread");
      expect(inboxItems).toHaveLength(1);
      expect(inboxItems[0]?.sourceExtensionId).toBe("ext:pi-ext-gmail");
      expect(inboxItems[0]?.title).toContain("Q4 Partnership Renewal");

      const cursor = await repos.getCursor("ext:pi-ext-gmail", "history:gmail:demo@example.com");
      expect(cursor?.cursorValue).toBe("9001");

      // Second incremental sync sees same msg-101 via history API -> cleanly deduplicated & advances cursor
      const secondSync = await inboxSourceRegistry.syncSource("gmail");
      expect(secondSync.ingestedCount).toBe(0);
      expect(secondSync.deduplicatedCount).toBe(1);
      expect((await repos.getCursor("ext:pi-ext-gmail", "history:gmail:demo@example.com"))?.cursorValue).toBe(
        "9002",
      );

      // 6. Disabling the extension leaves the source remembered but dormant: the card stays so it can
      // be switched back on, and nothing can sync until then.
      await extensionManager.toggleExtension(gmailEntry!.id, false);
      const afterDisable = await inboxSourceRegistry.listStatuses();
      expect(afterDisable).toHaveLength(1);
      expect(afterDisable[0]).toMatchObject({ id: "gmail", available: false, connected: false });
    } finally {
      approvalService.dispose();
      db.close();
    }
  }, 20_000);

  it("closing a session ends the real shell process and cannot be closed twice", async () => {
    const cwd = makeTempDir("jinn-pty-close-");
    const manager = new UserTerminalManager();
    let exitedCode: number | null = null;
    const unsub = manager.onEvent((ev) => {
      if (ev.type === "exit") exitedCode = ev.exitCode;
    });

    try {
      const session = manager.create({ cwd, cols: 80, rows: 24, title: "Close Me" });
      manager.write(session.id, "echo ALIVE\r");
      const seenDeadline = Date.now() + 8000;
      while (!manager.getSnapshot(session.id).includes("ALIVE") && Date.now() < seenDeadline) {
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(manager.getSnapshot(session.id)).toContain("ALIVE");

      // Close sends SIGTERM and drops the session at once.
      expect(manager.close(session.id)).toBe(true);
      expect(manager.close(session.id)).toBe(false);
      expect(manager.list()).toHaveLength(0);
      expect(manager.getSnapshot(session.id)).toBe("");

      // The child process really exits (its signal arrives; the 800ms SIGKILL fallback never fires).
      const exitDeadline = Date.now() + 5000;
      while (exitedCode === null && Date.now() < exitDeadline) {
        await new Promise((r) => setTimeout(r, 80));
      }
      expect(exitedCode).not.toBeNull();
    } finally {
      unsub();
      manager.dispose();
    }
  }, 15_000);
});
