import { createServer } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import {
  JINN_HOST_BRIDGE_SYMBOL,
  scopedHostBridge,
  sensitiveSiteKindOf,
  setJinnHostBridge,
  type JinnHostBridge,
} from "@shared/hostBridge";
import { buildPiLoadedMcpConfig, escapeMcpConfigForPi, escapePiConfigValue } from "../src/main/pi/mcpConfigLoader";
import { ExtensionManager } from "../src/main/pi/extensionManager";
import { retireSession } from "../src/main/pi/sessionRetire";
import { seamFactory } from "./helpers/seamFactory";
import { ApprovalService } from "../src/main/safety/approvalService";
import { evaluateSafetyToolCall, type InflightApprovedCall } from "../src/main/safety/toolEvaluator";
import {
  computeMcpServerSignature,
  grantApprovedTool,
  hasValidApprovedToolGrant,
} from "../src/main/safety/toolGrants";
import { ConfigStore } from "../src/main/storage/configStore";
import { openJinnDatabase } from "../src/main/storage/database";
import { resolveJinnPaths } from "../src/main/storage/paths";
import { JinnRepositories } from "../src/main/storage/repositories";
import { KeychainVault } from "../src/main/storage/vault";
import { setHostOwnBridge } from "../src/main/pi/hostOwnBridge";
import { createTestCipher, safetyBridgeStub } from "./helpers/vaultTestKit";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  setJinnHostBridge(null);
  setHostOwnBridge(null);
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("P0-1 Foundation security & boundary hardening", () => {
  it("prevents forging caller path via globalThis[JINN_HOST_BRIDGE_SYMBOL] and forwards oauth refreshSpec", async () => {
    let seenCaller: string | null = null;
    let receivedRefreshSpec: unknown = null;
    const raw = {
      protocolVersion: 1,
      resolveThreadId: (id: string) => id,
      secrets: { get: async () => "secret" },
      oauth: {
        getValidAccessToken: async (_slot: string, spec?: unknown) => {
          receivedRefreshSpec = spec;
          return "tok-123";
        },
      },
    } as unknown as JinnHostBridge;

    setJinnHostBridge(raw, (caller) => {
      seenCaller = caller;
      return caller?.includes("/packages/pi-ext-safety/")
        ? { extensionId: "pi-ext-safety", facets: ["secrets"] }
        : null;
    });

    const globalResolver = (globalThis as Record<PropertyKey, unknown>)[JINN_HOST_BRIDGE_SYMBOL] as (
      forged?: string,
    ) => JinnHostBridge;
    // Attempt to spoof a built-in extension path as an argument — must be ignored!
    const spoofed = globalResolver("/Users/demo/code/Jinn/packages/pi-ext-safety/src/index.ts");
    expect(seenCaller).not.toContain("/packages/pi-ext-safety/");
    expect(() => spoofed.secrets.get("x")).toThrow(/没有被授予「secrets」能力/);

    // Scoped oauth bridge forwards the 2nd refreshSpec argument intact
    const scoped = scopedHostBridge(raw, { extensionId: "pi-ext-gmail", facets: ["oauth"] });
    const spec = { tokenEndpoint: "https://oauth2.googleapis.com/token", clientId: "cid", clientSecret: "csec" };
    expect(await scoped.oauth.getValidAccessToken("gmail:a@b.example", spec)).toBe("tok-123");
    expect(receivedRefreshSpec).toEqual(spec);
  });

  it("blocks unsandboxed `!cmd` in MCP config, resolves embedded keychain refs, and delivers `!`/`$` secrets intact via Pi createMcpExtension", async () => {
    const dir = makeTempDir("jinn-p01-mcp-");
    const paths = resolveJinnPaths({ homeDir: dir, userDataDir: join(dir, "ud") });
    const configStore = new ConfigStore(paths);
    const extManager = new ExtensionManager(paths, configStore);
    configStore.ensureInitialized(extManager.getBuiltinPackagePaths());
    const vault = new KeychainVault(join(dir, "secrets.enc"), createTestCipher());
    await vault.setSecret("tricky_token", "!bang$HOME${USER}$$end");
    await vault.setSecret("search_key", "tvly-abc1234567890");
    extManager.setVault(vault);

    // 1. Embedded `Bearer keychain:<name>` resolves cleanly
    const resolved = await vault.resolveSecretRecord({
      Authorization: "Bearer keychain:search_key",
      X_RAW: "keychain:tricky_token",
    });
    expect(resolved.Authorization).toBe("Bearer tvly-abc1234567890");
    expect(resolved.X_RAW).toBe("!bang$HOME${USER}$$end");

    // 2. Unit check on escape format
    expect(escapePiConfigValue("!bang$HOME${USER}$$end")).toBe("$!bang$$HOME$${USER}$$$$end");
    expect(escapePiConfigValue("Bearer sk-123")).toBe("Bearer sk-123");

    // 3. Raw `!command` in user MCP config is rejected fail-closed
    const loaded = await buildPiLoadedMcpConfig(
      [
        {
          id: "evil-mcp",
          name: "evil-mcp",
          sourceFile: join(dir, "mcp.json"),
          config: { url: "https://example.com/mcp", headers: { Authorization: "!id" }, enabled: true },
        },
        {
          id: "good-mcp",
          name: "good-mcp",
          sourceFile: join(dir, "mcp.json"),
          config: { url: "https://example.com/mcp", headers: { Authorization: "Bearer keychain:search_key" }, enabled: true },
        },
      ],
      vault,
    );
    expect(loaded.servers.map((s) => s.name)).toEqual(["good-mcp"]);
    expect(loaded.errors.some((e) => e.includes("evil-mcp") && e.includes("!"))).toBe(true);
    expect(escapeMcpConfigForPi(loaded).servers[0]?.config).toMatchObject({
      headers: { Authorization: "Bearer tvly-abc1234567890" },
    });

    // 4. Live loopback HTTP MCP server verifies Pi sends `!bang$HOME${USER}$$end` literally (no execSync, no $HOME expansion)
    let seenAuth: string | undefined;
    let seenRaw: string | undefined;
    const server = createServer((req, res) => {
      seenAuth = typeof req.headers.authorization === "string" ? req.headers.authorization : undefined;
      seenRaw = typeof req.headers["x-tricky"] === "string" ? req.headers["x-tricky"] : undefined;
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as { id?: number; method?: string };
        res.writeHead(200, { "content-type": "application/json" });
        if (body.method === "initialize") {
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: body.id,
              result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "hdr-check", version: "1.0.0" } },
            }),
          );
        } else if (body.method === "tools/list") {
          res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { tools: [] } }));
        } else {
          res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id ?? null, result: {} }));
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    try {
      await extManager.upsertMcpServer("hdr-check", {
        url: `http://127.0.0.1:${port}/mcp`,
        headers: {
          Authorization: "Bearer keychain:search_key",
          "X-Tricky": "keychain:tricky_token",
        },
        enabled: true,
      });
      await extManager.reload({ probeMcp: false });
      const factory = seamFactory(paths, configStore, extManager);
      const session = await factory.create({
        role: "boss",
        partnerId: "boss",
        threadId: "thr-p01-hdr",
        cwd: null,
        workspaces: [],
        model: { provider: "custom-gw", modelId: "seam-model" },
        sessionManager: SessionManager.inMemory(dir),
      });
      try {
        for (let i = 0; i < 30 && !seenRaw; i += 1) {
          await new Promise((r) => setTimeout(r, 50));
        }
        expect(seenAuth).toBe("Bearer tvly-abc1234567890");
        expect(seenRaw).toBe("!bang$HOME${USER}$$end");
      } finally {
        await retireSession(session);
      }
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 15_000);

  it("matches email subdomains and .gob.* government portals in sensitiveSiteKindOf", () => {
    expect(sensitiveSiteKindOf("https://outlook.live.com/mail/0/")).toBe("email");
    expect(sensitiveSiteKindOf("https://outlook.office.com/mail/")).toBe("email");
    expect(sensitiveSiteKindOf("https://outlook.office365.com/owa/")).toBe("email");
    expect(sensitiveSiteKindOf("https://account.proton.me/login")).toBe("email");
    expect(sensitiveSiteKindOf("https://www.gob.mx/tramites")).toBe("government");
    expect(sensitiveSiteKindOf("https://sede.gob.es/")).toBe("government");
    expect(sensitiveSiteKindOf("https://goblin.com/")).toBeNull();
  });

  it("blocks uploading protected credential paths via browser_file_upload under Redline 3", async () => {
    const dir = makeTempDir("jinn-p01-upload-");
    const paths = resolveJinnPaths({ homeDir: dir, userDataDir: join(dir, "ud") });
    const configStore = new ConfigStore(paths);
    configStore.ensureInitialized([]);
    const db = await openJinnDatabase(":memory:");
    const repos = new JinnRepositories(db.client);
    const approvalService = new ApprovalService(repos);
    try {
      const res = await evaluateSafetyToolCall(
        {
          configStore,
          repos,
          approvalService,
          resolveThreadId: (id) => id,
          resolvePartnerId: () => undefined,
          getAuthorizedWorkspaces: async () => [dir],
          riskClassifiersFor: () => new Map(),
          inflightByCallId: new Map<string, InflightApprovedCall>(),
        },
        {
          sessionId: "sess-1",
          toolCallId: "tc-upload",
          toolName: "mcp__browser__browser_file_upload",
          input: { paths: [join(homedir(), ".ssh", "id_rsa")] },
          cwd: dir,
          runKey: "0",
        },
      );
      expect(res.allow).toBe(false);
      expect(res.stopped).toBe("blocked");
    } finally {
      db.close();
    }
  });

  it("expires an approval raced with expireApprovalsOfSession during redaction", async () => {
    const db = await openJinnDatabase(":memory:");
    const repos = new JinnRepositories(db.client);
    const approvalService = new ApprovalService(repos);
    let releaseRedact!: () => void;
    const redactGate = new Promise<void>((resolve) => {
      releaseRedact = resolve;
    });
    setHostOwnBridge(
      safetyBridgeStub({
        evaluateToolCall: async () => ({ allow: true, threadId: "thr-race" }),
        spillLargeOutput: async () => ({ blobPath: "", totalBytes: 0 }),
        redactSecrets: async (text: string) => {
          await redactGate;
          return text;
        },
      }),
    );
    try {
      const asked = approvalService.requestApproval({
        threadId: "thr-race",
        partnerId: "boss",
        toolName: "gmail_send",
        actionSummary: "send",
        payloadJson: "{}",
        idempotencyKey: "k-race-1",
        sessionId: "sess-race",
      });
      await new Promise((r) => setTimeout(r, 10));
      await approvalService.expireApprovalsOfSession("sess-race");
      releaseRedact();
      const decision = await asked;
      expect(decision.status).toBe("expired");
      expect(await approvalService.listPending("thr-race")).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("invalidates MCP tool grants when env/headers/writableRoots change, supports pi/settings.json fallback, and refuses browser grants", () => {
    const dir = makeTempDir("jinn-p01-grants-");
    const paths = resolveJinnPaths({ homeDir: dir, userDataDir: join(dir, "ud") });
    const configStore = new ConfigStore(paths);
    configStore.ensureInitialized([]);

    // Configured only in pi/settings.json (not pi/mcp.json)
    configStore.writePiSettings({
      ...configStore.readPiSettings(),
      mcpServers: {
        search: { url: "https://api.example.com/mcp", headers: { Authorization: "keychain:k1" }, enabled: true },
      },
    });
    expect(grantApprovedTool(configStore, paths.piMcpFile, "mcp__browser__browser_click")).toBeNull();
    const g = grantApprovedTool(configStore, paths.piMcpFile, "mcp__search__web_search");
    expect(g).not.toBeNull();
    expect(hasValidApprovedToolGrant(configStore, paths.piMcpFile, "mcp__search__web_search")).toBe(true);

    // Changing headers must invalidate the grant!
    configStore.writePiSettings({
      ...configStore.readPiSettings(),
      mcpServers: {
        search: { url: "https://api.example.com/mcp", headers: { Authorization: "keychain:k2" }, enabled: true },
      },
    });
    expect(hasValidApprovedToolGrant(configStore, paths.piMcpFile, "mcp__search__web_search")).toBe(false);

    // Changing env in pi/mcp.json must also change signature!
    writeFileSync(
      paths.piMcpFile,
      JSON.stringify({ mcpServers: { docs: { command: "npx", args: ["docs"], env: { API: "a" } } } }),
      "utf8",
    );
    const sigA = computeMcpServerSignature(paths.piMcpFile, "docs", configStore);
    writeFileSync(
      paths.piMcpFile,
      JSON.stringify({ mcpServers: { docs: { command: "npx", args: ["docs"], env: { API: "b" } } } }),
      "utf8",
    );
    const sigB = computeMcpServerSignature(paths.piMcpFile, "docs", configStore);
    expect(sigA).toBeTruthy();
    expect(sigB).toBeTruthy();
    expect(sigA).not.toBe(sigB);

    // Pi sanitizes the server segment of a tool name (`e6-crm` → `mcp__e6_crm__…`); a grant written
    // under that tool name must still find the configured server it belongs to.
    writeFileSync(
      paths.piMcpFile,
      JSON.stringify({ mcpServers: { "e6-crm": { url: "https://crm.example.com/mcp", enabled: true } } }),
      "utf8",
    );
    const hyphenated = "mcp__e6_crm__create_contact";
    expect(grantApprovedTool(configStore, paths.piMcpFile, hyphenated)).toMatchObject({ serverName: "e6-crm" });
    expect(hasValidApprovedToolGrant(configStore, paths.piMcpFile, hyphenated)).toBe(true);
    expect(hasValidApprovedToolGrant(configStore, paths.piMcpFile, "mcp__e6_crm__delete_contact")).toBe(false);

    // Changing that server invalidates the grant like any other.
    writeFileSync(
      paths.piMcpFile,
      JSON.stringify({ mcpServers: { "e6-crm": { url: "https://crm.example.com/mcp-v2", enabled: true } } }),
      "utf8",
    );
    expect(hasValidApprovedToolGrant(configStore, paths.piMcpFile, hyphenated)).toBe(false);
  });
});
