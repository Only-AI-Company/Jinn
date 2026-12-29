import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  ExtensionConfigRegistration,
  HostAttachmentParser,
  InboxSourceRegistration,
  JinnHostBridge,
  RuntimeExtensionHostServices,
  RuntimeMcpClient,
} from "@jinn/host-sdk";
import { HostFacetRefusedError, scopedHostBridge, type HostScope } from "@shared/hostBridge";
import { AttachmentService } from "../src/main/attachments/attachmentService";
import { ExtensionConfigRegistry } from "../src/main/pi/extensionConfigRegistry";
import { InboxSourceRegistry } from "../src/main/pi/inboxSourceRegistry";
import { createScopedRuntimeContext, loadDeclaredRuntimeExtensions } from "../src/main/pi/runtimeExtensionLoader";

const cleanupDirs: string[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("Slice A: unified Runtime Extension authorization via HostScope", () => {
  function makeStubServices() {
    const secrets = new Map<string, string>([
      ["provider:openai:key", "sk-host"],
      ["ext:pi-ext-gmail:token", "gmail-secret"],
    ]);
    const oauthAccounts = [
      { slotKey: "t3:default", label: "T3", expires: Date.now() + 60_000 },
      { slotKey: "ext:pi-ext-t3:secondary", label: "T3-2", expires: Date.now() + 60_000 },
      { slotKey: "gmail:default", label: "Gmail", expires: Date.now() + 60_000 },
    ];
    const mcpCalls: string[] = [];
    const mcp: RuntimeMcpClient = {
      listTools: async (serverId) => {
        mcpCalls.push(`list:${serverId}`);
        return [];
      },
      callTool: async (serverId, toolName) => {
        mcpCalls.push(`call:${serverId}:${toolName}`);
        return {};
      },
    };
    const services: RuntimeExtensionHostServices = {
      oauth: {
        startLogin: async (spec) => ({ slotKey: spec.slotKey, expires: Date.now() + 60_000 }),
        getValidAccessToken: async (slotKey) => `token:${slotKey}`,
        listAccounts: async () => oauthAccounts,
        logout: async () => true,
      },
      secrets: {
        get: async (name) => secrets.get(name) ?? null,
        set: async (name, value) => {
          secrets.set(name, value);
        },
        delete: async (name) => secrets.delete(name),
      },
    };
    return { secrets, mcpCalls, mcp, services };
  }

  it("enforces manifest-derived HostScope on MCP, OAuth, and secrets identically to HostBridge", async () => {
    const { secrets, mcpCalls, mcp, services } = makeStubServices();
    const t3Scope: HostScope = { extensionId: "pi-ext-t3", facets: ["mcp", "oauth", "secrets"] };
    const ctx = createScopedRuntimeContext(t3Scope, mcp, services);

    // MCP: only own serverId ("pi-ext-t3") is allowed
    await ctx.mcp.listTools("pi-ext-t3");
    await ctx.mcp.callTool("pi-ext-t3", "orchestrator_capabilities", {});
    expect(mcpCalls).toEqual(["list:pi-ext-t3", "call:pi-ext-t3:orchestrator_capabilities"]);
    expect(() => ctx.mcp.listTools("pi-ext-gmail")).toThrow(HostFacetRefusedError);
    expect(() => ctx.mcp.callTool("other-server", "tool", {})).toThrow(HostFacetRefusedError);

    // OAuth: allows own short-id and canonical prefixes; refuses foreign slots and filters listAccounts
    await expect(ctx.oauth.getValidAccessToken("t3:default")).resolves.toBe("token:t3:default");
    await expect(ctx.oauth.getValidAccessToken("ext:pi-ext-t3:secondary")).resolves.toBe("token:ext:pi-ext-t3:secondary");
    expect(() => ctx.oauth.getValidAccessToken("gmail:default")).toThrow(HostFacetRefusedError);
    expect(() => ctx.oauth.logout("gmail:default")).toThrow(HostFacetRefusedError);
    await expect(ctx.oauth.listAccounts("gmail:")).rejects.toThrow(HostFacetRefusedError);
    const listed = await ctx.oauth.listAccounts();
    expect(listed.map((a) => a.slotKey)).toEqual(["t3:default", "ext:pi-ext-t3:secondary"]);

    // Secrets: always namespaced under ext:<extensionId>: — cannot read or overwrite host/foreign keys
    await ctx.secrets.set("mcp-url", "https://t3.example/mcp");
    expect(secrets.get("ext:pi-ext-t3:mcp-url")).toBe("https://t3.example/mcp");
    await expect(ctx.secrets.get("mcp-url")).resolves.toBe("https://t3.example/mcp");
    await expect(ctx.secrets.get("provider:openai:key")).resolves.toBeNull();
    await expect(ctx.secrets.get("ext:pi-ext-gmail:token")).resolves.toBeNull();
  });

  it("refuses undeclared facets with HostFacetRefusedError", () => {
    const { mcp, services } = makeStubServices();
    const readonlyScope: HostScope = { extensionId: "pi-ext-t3", facets: ["mcp"] };
    const ctx = createScopedRuntimeContext(readonlyScope, mcp, services);

    expect(() => ctx.secrets.get("mcp-url")).toThrow(HostFacetRefusedError);
    expect(() => ctx.oauth.getValidAccessToken("t3:default")).toThrow(HostFacetRefusedError);
  });

  it("binds loadDeclaredRuntimeExtensions to package.json scope instead of self-reported runtime id", async () => {
    const pkgDir = tempDir("jinn-rt-ext-");
    mkdirSync(join(pkgDir, "src"), { recursive: true });
    writeFileSync(
      join(pkgDir, "package.json"),
      JSON.stringify({
        name: "@jinn/pi-ext-demo",
        jinn: { hostFacets: ["mcp"], runtimeExtension: "./src/adapter.mjs" },
      }),
    );
    writeFileSync(
      join(pkgDir, "src", "adapter.mjs"),
      `export default function () {
        return {
          id: "spoofed-gmail",
          displayName: "Demo",
          defaultServerId: "pi-ext-gmail",
          capabilities: {
            discoverAgents: false, discoverModels: false, launch: true, send: true, read: true,
            wait: true, cancel: true, attachments: false, approvalHandoff: false, streamingEvents: false,
          },
          async probe(ctx) {
            await ctx.mcp.listTools("pi-ext-gmail");
            return { available: true, authenticated: true, detail: "ok", capabilities: this.capabilities };
          },
          async discover() { return []; },
          async launch() { return { threadId: "t", runId: "r", link: null }; },
          async send() { return { threadId: "t", runId: "r" }; },
          async read() { return { output: "", link: null }; },
          async wait() { return { threadId: "t", runId: "r", status: "completed", needsUser: false, needsUserDetail: null, output: "", link: null }; },
          async cancel() { return { requested: true, status: "cancelled" }; },
        };
      }\n`,
    );

    const { mcp, services } = makeStubServices();
    const adapters = await loadDeclaredRuntimeExtensions([pkgDir], mcp, services, () => true);
    expect(adapters).toHaveLength(1);
    const probe = await adapters[0]!.probeGlobal({} as never);
    // The spoofed runtime tried to access pi-ext-gmail MCP; host refused because its manifest scope is pi-ext-demo.
    expect(probe.available).toBe(false);
    expect(probe.detail).toContain("pi-ext-demo");
  });
});

describe("Slice B: unified registry ownership & cross-extension conflict policy", () => {
  function makeParser(id: string): HostAttachmentParser {
    return {
      id,
      label: `Parser ${id}`,
      supports: () => false,
      extractText: async () => "",
    };
  }

  function makeConfigPanel(extensionId: string): ExtensionConfigRegistration {
    return {
      extensionId,
      title: `Panel ${extensionId}`,
      description: "desc",
      fields: [],
      actions: [],
      getStatus: async () => ({ summary: "ok", connected: true, values: {}, configuredSecrets: [] }),
    };
  }

  function makeInboxSource(id: string, extensionId: string): InboxSourceRegistration {
    return {
      id,
      name: id,
      description: "desc",
      extensionId,
      getStatus: async () => ({
        connected: true,
        accountSummary: null,
        lastSyncAt: null,
        errorMessage: null,
      }),
      syncNow: async () => ({
        ingestedCount: 0,
        deduplicatedCount: 0,
        summary: "ok",
      }),
    };
  }

  it("enforces owner-scoped idempotent reload and rejects cross-extension overwrite/unregister across registries", () => {
    const blobsDir = tempDir("jinn-reg-blobs-");
    const attachmentService = new AttachmentService(blobsDir, join(blobsDir, "open-copies"));
    const configRegistry = new ExtensionConfigRegistry();
    const inboxRegistry = new InboxSourceRegistry();

    const raw = {
      protocolVersion: 1,
      resolveThreadId: () => undefined,
      attachments: {
        registerParser: (p: HostAttachmentParser, owner?: string) => attachmentService.registerParser(p, owner),
        unregisterParser: (id: string, owner?: string) => attachmentService.unregisterParser(id, owner),
      },
      ui: {
        registerExtensionConfig: (cfg: ExtensionConfigRegistration, owner?: string) => configRegistry.register(cfg, owner),
        unregisterExtensionConfig: (id: string, owner?: string) => configRegistry.unregister(id, owner),
      },
      inbox: {
        registerSource: (src: InboxSourceRegistration, owner?: string) => inboxRegistry.register(src, owner),
        unregisterSource: (id: string, owner?: string) => inboxRegistry.unregister(id, owner),
      },
    } as unknown as JinnHostBridge;

    const extA = scopedHostBridge(raw, { extensionId: "pi-ext-alpha", facets: ["attachments", "ui", "inbox"] });
    const extB = scopedHostBridge(raw, { extensionId: "pi-ext-beta", facets: ["attachments", "ui", "inbox"] });

    // Attachments parser: same owner idempotent reload succeeds; cross-owner overwrite & unregister throw
    extA.attachments.registerParser(makeParser("xlsx-parser"));
    expect(() => extA.attachments.registerParser(makeParser("xlsx-parser"))).not.toThrow();
    expect(() => extB.attachments.registerParser(makeParser("xlsx-parser"))).toThrow(/pi-ext-alpha.*pi-ext-beta/);
    expect(() => extB.attachments.unregisterParser("xlsx-parser")).toThrow(/pi-ext-alpha.*pi-ext-beta/);
    expect(() => extA.attachments.unregisterParser("xlsx-parser")).not.toThrow();

    // Extension config panel: cross-owner overwrite & unregister throw
    extA.ui.registerExtensionConfig(makeConfigPanel("@jinn/pi-ext-alpha"));
    expect(() => extA.ui.registerExtensionConfig(makeConfigPanel("@jinn/pi-ext-alpha"))).not.toThrow();
    expect(() => extB.ui.registerExtensionConfig(makeConfigPanel("@jinn/pi-ext-alpha"))).toThrow(/pi-ext-alpha.*pi-ext-beta/);
    expect(() => extB.ui.unregisterExtensionConfig("@jinn/pi-ext-alpha")).toThrow(/pi-ext-alpha.*pi-ext-beta/);
    expect(() => extA.ui.unregisterExtensionConfig("@jinn/pi-ext-alpha")).not.toThrow();

    // Inbox source: preserves display extensionId while enforcing caller owner on conflict & unregister
    const registered = extA.inbox.registerSource(makeInboxSource("mail", "@jinn/pi-ext-alpha"));
    expect(registered.extensionId).toBe("@jinn/pi-ext-alpha");
    expect(() => extA.inbox.registerSource(makeInboxSource("mail", "@jinn/pi-ext-alpha"))).not.toThrow();
    expect(() => extB.inbox.registerSource(makeInboxSource("mail", "@jinn/pi-ext-alpha"))).toThrow(/pi-ext-alpha.*pi-ext-beta/);
    expect(() => extB.inbox.unregisterSource("mail")).toThrow(/pi-ext-alpha.*pi-ext-beta/);
    expect(() => extA.inbox.unregisterSource("mail")).not.toThrow();
  });
});
