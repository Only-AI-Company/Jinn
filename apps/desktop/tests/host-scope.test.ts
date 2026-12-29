import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { expectLog } from "./helpers/strictLogs";
import type { JinnHostBridge } from "@shared/hostBridge";
import {
  getJinnHostBridge,
  hasHostCapability,
  HostFacetRefusedError,
  HOST_FACETS,
  setJinnHostBridge,
  scopedHostBridge,
  callerFileOf,
  type HostScope,
} from "@shared/hostBridge";
import { createClient } from "@libsql/client";
import { declaredScopeOf } from "../src/main/pi/extensionGrants";
import { migrateExtensionOwnership } from "../src/main/pi/extensionOwnership";
import { InboxSourceRegistry } from "../src/main/pi/inboxSourceRegistry";

/**
 * What a caller of the bridge may use: its own facets, nothing else, and what it keeps under its
 * own name whatever name it gives.
 */

const secretsKept = new Map<string, string>();
const cursorsKept = new Map<string, string>();
const ingested: Record<string, unknown>[] = [];
const raw = {
  protocolVersion: 1,
  resolveThreadId: () => undefined,
  secrets: {
    get: (name: string) => secretsKept.get(name),
    set: (name: string, value: string) => void secretsKept.set(name, value),
    listNames: async () => [...secretsKept.keys()],
  },
  cursors: {
    get: (_owner: string, key: string) => cursorsKept.get(key),
    set: (owner: string, key: string, value: string) => void cursorsKept.set(`${owner}/${key}`, value),
  },
  inbox: { ingest: (record: Record<string, unknown>) => void ingested.push(record), remove: () => true },
  partners: { listRuntimes: async () => ["claude"] },
} as unknown as JinnHostBridge;

const gmail: HostScope = { extensionId: "pi-ext-gmail", facets: ["secrets", "cursors", "inbox"] };
afterEach(() => setJinnHostBridge(null));

describe("the bridge as one caller may use it", () => {
  it("a facet not granted refuses before anything is read or written, and says so in three parts", async () => {
    const bridge = scopedHostBridge(raw, gmail);
    expect(() => bridge.partners.listRuntimes()).toThrow(HostFacetRefusedError);
    expect(() => bridge.goals.upsert({ title: "t", objective: "o" })).toThrow(/没有被授予「goals」能力.*所以没有读取或写入任何内容.*设置 → 插件/s);
    expect(hasHostCapability("partners")).toBe(false); // no bridge registered here
  });

  it("a caller the host does not know gets nothing at all", () => {
    const stranger = scopedHostBridge(raw, null);
    for (const facet of HOST_FACETS) {
      const section: unknown = (stranger as unknown as Record<string, unknown>)[facet];
      expect(() => (section as { anything: () => unknown }).anything()).toThrow(HostFacetRefusedError);
    }
  });

  it("secrets are kept under the extension's own name, and only its own are listed", async () => {
    const bridge = scopedHostBridge(raw, gmail);
    bridge.secrets.set("client_id", "a");
    bridge.secrets.set("ext:pi-ext-browser:token", "not mine to write");
    secretsKept.set("provider:openai:key", "the model's key");
    expect([...secretsKept.keys()]).toEqual(["ext:pi-ext-gmail:client_id", "ext:pi-ext-gmail:ext:pi-ext-browser:token", "provider:openai:key"]);
    expect(await bridge.secrets.listNames()).toEqual(["client_id", "ext:pi-ext-browser:token"]);
    expect(bridge.secrets.get("provider:openai:key")).toBeUndefined();
  });

  it("cursors and inbox records carry the extension's id whatever it says", () => {
    const bridge = scopedHostBridge(raw, gmail);
    bridge.cursors.set("ext:someone-else", "history", "p1");
    bridge.inbox.ingest(({ sourceExtensionId: "ext:someone-else", title: "hi", parts: [] } as unknown as Parameters<typeof bridge.inbox.ingest>[0]));
    expect(cursorsKept.has("ext:pi-ext-gmail/history")).toBe(true);
    expect(cursorsKept.has("ext:someone-else/history")).toBe(false);
    expect(ingested.at(-1)).toMatchObject({ sourceExtensionId: "ext:pi-ext-gmail" });
    // Which package a source belongs to is the package's to say: its settings panel is found by it.
    (raw.inbox as unknown as { registerSource: (source: Record<string, unknown>) => void }).registerSource = (source) => ingested.push(source);
    scopedHostBridge(raw, gmail).inbox.registerSource({ id: "gmail", extensionId: "@jinn/pi-ext-gmail" } as unknown as Parameters<typeof raw.inbox.registerSource>[0]);
    expect(ingested.at(-1)).toMatchObject({ extensionId: "@jinn/pi-ext-gmail" });
  });

  it("who is calling is read from where the call is made, and the same caller gets the same bridge", () => {
    const seen: string[] = [];
    setJinnHostBridge(raw, (caller) => {
      seen.push(caller ?? "none");
      return caller?.includes("/tests/") ? gmail : null;
    });
    expect(getJinnHostBridge()).toBe(getJinnHostBridge());
    expect(seen.length).toBeGreaterThan(0);
    for (const caller of seen) expect(caller.startsWith("/")).toBe(true);
    expect(hasHostCapability("secrets")).toBe(true);
    expect(hasHostCapability("partners")).toBe(false);
    expect(() => getJinnHostBridge()!.inbox.remove("x")).not.toThrow();
    expect(getJinnHostBridge()!.secrets.set("k", "v")).toBeUndefined();
    expect(secretsKept.has("ext:pi-ext-gmail:k")).toBe(true);
  });

  it("a package is granted what its manifest declares, and only names that are facets", () => {
    const dir = mkdtempSync(join(tmpdir(), "jinn-scope-"));
    try {
      writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "@jinn/pi-ext-odd", jinn: { hostFacets: ["inbox", "not-a-facet"] } }));
      expect(declaredScopeOf(dir)).toEqual({ extensionId: "pi-ext-odd", facets: ["inbox"] });
      writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "@jinn/pi-ext-odd", jinn: { hostFacets: ["made-up"] } }));
      expect(declaredScopeOf(dir)).toBeNull();
      writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "@jinn/pi-ext-odd" }));
      expect(declaredScopeOf(dir)).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("the caller's file is told from a stack even when the app's path has a space or non-ASCII letters", () => {
    const ownUrl = "file:///private/tmp/%E5%B8%A6%20%E7%A9%BA%E6%A0%BC/packages/host-sdk/src/index.ts";
    const ownFrame = "    at getJinnHostBridge (/tmp/带 空格/packages/host-sdk/src/index.ts:61:20)";
    const callerFrame = "    at who (/tmp/带 空格/packages/pi-ext-gmail/src/tools.ts:9:3)";
    // Structured frames, as the host captures them.
    const structured = { stack: [{ getFileName: () => "file:///tmp/带 空格/packages/host-sdk/src/index.ts" }, { getFileName: () => "/tmp/带 空格/packages/pi-ext-gmail/src/tools.ts" }] };
    expect(callerFileOf(structured as unknown as Error, ownUrl)).toBe("/tmp/带 空格/packages/pi-ext-gmail/src/tools.ts");
    // And the text, for a runtime that gives only that.
    const text = { stack: `Error\n${ownFrame}\n${callerFrame}` };
    expect(callerFileOf(text as unknown as Error, ownUrl)).toBe("/tmp/带 空格/packages/pi-ext-gmail/src/tools.ts");
    // The module's own frame is never the caller, and neither is a node: internal one.
    const nodeFirst = { stack: [{ getFileName: () => "node:internal/process/task_queues:96:3" }, { getFileName: () => "/tmp/x/packages/pi-ext-browser/src/index.ts" }] };
    expect(callerFileOf(nodeFirst as unknown as Error, ownUrl)).toBe("/tmp/x/packages/pi-ext-browser/src/index.ts");
  });

  it("what an older install kept under an extension's old names moves to its own, once, and nothing is lost", async () => {
    const secrets = new Map([
      ["gmail:oauth_client_id", "client-1"],
      ["gmail:oauth_client_secret", "secret-1"],
      ["provider:openai:key", "the model's key"],
      ["ext:pi-ext-gmail:gmail:oauth_client_id", "client-2"],
    ]);
    const vault = {
      listSecretNames: async () => [...secrets.keys()],
      getSecret: async (name: string) => secrets.get(name) ?? null,
      setSecret: async (name: string, value: string) => void secrets.set(name, value),
      deleteSecret: async (name: string) => secrets.delete(name),
    };
    const db = createClient({ url: ":memory:" });
    await db.executeMultiple(`
      CREATE TABLE extension_cursors (extension_id TEXT NOT NULL, cursor_key TEXT NOT NULL, cursor_value TEXT NOT NULL, watched_refs_json TEXT, updated_at TEXT NOT NULL, PRIMARY KEY (extension_id, cursor_key));
      CREATE TABLE inbox_items (id TEXT PRIMARY KEY, source_extension_id TEXT NOT NULL, external_id TEXT NOT NULL, title TEXT NOT NULL, parts_json TEXT NOT NULL, snapshot_text TEXT, snapshot_status TEXT NOT NULL, status TEXT NOT NULL, thread_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE (source_extension_id, external_id));
      INSERT INTO extension_cursors VALUES ('@jinn/pi-ext-gmail', 'history:a', '10', NULL, 't');
      INSERT INTO extension_cursors VALUES ('@jinn/pi-ext-gmail', 'last_sync_at', 'old', NULL, 't');
      INSERT INTO extension_cursors VALUES ('ext:pi-ext-gmail', 'last_sync_at', 'new', NULL, 't');
      INSERT INTO inbox_items VALUES ('i1', '@jinn/pi-ext-gmail', 'm1', 'old', '[]', NULL, 'none', 'unread', NULL, 't', 't');
      INSERT INTO inbox_items VALUES ('i2', '@jinn/pi-ext-gmail', 'm2', 'already kept anew', '[]', NULL, 'none', 'unread', NULL, 't', 't');
      INSERT INTO inbox_items VALUES ('i3', 'ext:pi-ext-gmail', 'm2', 'the new one', '[]', NULL, 'none', 'unread', NULL, 't', 't');
      INSERT INTO inbox_items VALUES ('i4', 'capture', 'c1', 'not an extension''s', '[]', NULL, 'none', 'unread', NULL, 't', 't');
    `);
    const renamed = [{ extensionId: "pi-ext-gmail", legacyExtensionId: "@jinn/pi-ext-gmail", legacySecretPrefix: "gmail:" }];
    await migrateExtensionOwnership(vault, db, renamed);
    await migrateExtensionOwnership(vault, db, renamed);

    expect([...secrets]).toEqual([
      ["provider:openai:key", "the model's key"],
      ["ext:pi-ext-gmail:gmail:oauth_client_id", "client-2"],
      ["ext:pi-ext-gmail:gmail:oauth_client_secret", "secret-1"],
    ]);
    const cursors = (await db.execute("SELECT extension_id, cursor_key, cursor_value FROM extension_cursors ORDER BY cursor_key")).rows;
    expect(cursors).toEqual([
      { extension_id: "ext:pi-ext-gmail", cursor_key: "history:a", cursor_value: "10" },
      { extension_id: "ext:pi-ext-gmail", cursor_key: "last_sync_at", cursor_value: "new" },
    ]);
    const items = (await db.execute("SELECT id, source_extension_id FROM inbox_items ORDER BY id")).rows;
    expect(items).toEqual([
      { id: "i1", source_extension_id: "ext:pi-ext-gmail" },
      { id: "i3", source_extension_id: "ext:pi-ext-gmail" },
      { id: "i4", source_extension_id: "capture" },
    ]);
    db.close();
  });

  it("a source's status says what its items are stored under, so a page can match them", async () => {
    const registry = new InboxSourceRegistry();
    registry.register({
      id: "gmail",
      name: "Gmail",
      description: "",
      extensionId: "@jinn/pi-ext-gmail",
      getStatus: async () => ({ connected: false, accountSummary: null, lastSyncAt: null, errorMessage: null }),
      syncNow: async () => ({ sourceId: "gmail", ingestedCount: 0, deduplicatedCount: 0, summary: "" }),
    });
    scopedHostBridge(raw, { ...gmail, facets: ["inbox"] }).inbox.ingest({ sourceExtensionId: "whoever", title: "hi", parts: [] } as unknown as Parameters<typeof raw.inbox.ingest>[0]);
    expect((await registry.listStatuses())[0]).toMatchObject({ extensionId: "@jinn/pi-ext-gmail", sourceExtensionId: ingested.at(-1)!.sourceExtensionId });
  });

  it("a move that fails keeps that package's sources from syncing until it succeeds, and says so", async () => {
    // The keychain being locked is this test's subject.
    expectLog("what pi-ext-gmail kept under its old name was not moved");
    const db = createClient({ url: ":memory:" });
    const locked = {
      listSecretNames: async (): Promise<readonly string[]> => {
        throw new Error("keychain locked");
      },
      getSecret: async () => null,
      setSecret: async () => undefined,
      deleteSecret: async () => true,
    };
    const notMoved = await migrateExtensionOwnership(locked, db, [{ extensionId: "pi-ext-gmail", legacyExtensionId: "@jinn/pi-ext-gmail", legacySecretPrefix: "gmail:" }]);
    expect(notMoved).toEqual(["pi-ext-gmail"]);
    db.close();

    const registry = new InboxSourceRegistry();
    let synced = 0;
    registry.register({
      id: "gmail",
      name: "Gmail",
      description: "",
      extensionId: "@jinn/pi-ext-gmail",
      getStatus: async () => ({ connected: true, accountSummary: "a@b.c", lastSyncAt: null, errorMessage: null }),
      syncNow: async () => {
        synced += 1;
        return { sourceId: "gmail", ingestedCount: 1, deduplicatedCount: 0, summary: "" };
      },
    });
    registry.holdSync(notMoved.map((id) => `@jinn/${id}`), "这次启动没能搬过来");
    await expect(registry.syncSource("gmail")).rejects.toThrow("这次启动不同步：这次启动没能搬过来");
    expect(synced).toBe(0);
    expect((await registry.listStatuses())[0]).toMatchObject({ connected: true, errorMessage: "这次启动没能搬过来" });
  });

  it("mcp facet confines listTools, callTool, and configureServer headers to the extension's own server and credentials", () => {
    const calls: string[] = [];
    const mcpRaw = {
      ...raw,
      mcp: {
        listTools: (serverId: string) => { calls.push(`list:${serverId}`); return Promise.resolve([]); },
        callTool: (serverId: string, toolName: string) => { calls.push(`call:${serverId}:${toolName}`); return Promise.resolve({}); },
        configureServer: (serverId: string) => { calls.push(`cfg:${serverId}`); return Promise.resolve(); },
      },
    } as unknown as JinnHostBridge;
    const t3Scope: HostScope = { extensionId: "pi-ext-t3", facets: ["mcp"] };
    const bridge = scopedHostBridge(mcpRaw, t3Scope);

    // Own serverId and own oauth/keychain references are allowed.
    expect(() => bridge.mcp.listTools("pi-ext-t3")).not.toThrow();
    expect(() => bridge.mcp.callTool("pi-ext-t3", "t3_thread_read", {})).not.toThrow();
    expect(() =>
      bridge.mcp.configureServer!("pi-ext-t3", {
        url: "https://example.com/mcp",
        headers: {
          Authorization: "Bearer oauth:t3:default",
          "X-Key": "keychain:ext:pi-ext-t3:token",
        },
        enabled: true,
        exposure: "hidden",
      }),
    ).not.toThrow();

    // Foreign serverId is refused on listTools, callTool, and configureServer.
    expect(() => bridge.mcp.listTools("other-server")).toThrow(HostFacetRefusedError);
    expect(() => bridge.mcp.callTool("other-server", "tool", {})).toThrow(HostFacetRefusedError);
    expect(() =>
      bridge.mcp.configureServer!("other-server", { url: "https://example.com/mcp", enabled: true }),
    ).toThrow(HostFacetRefusedError);

    // Foreign oauth slot or host/other-extension keychain secret in headers is refused.
    expect(() =>
      bridge.mcp.configureServer!("pi-ext-t3", {
        url: "https://example.com/mcp",
        headers: { Authorization: "Bearer oauth:gmail:default" },
        enabled: true,
      }),
    ).toThrow(HostFacetRefusedError);
    expect(() =>
      bridge.mcp.configureServer!("pi-ext-t3", {
        url: "https://example.com/mcp",
        headers: { Authorization: "Bearer keychain:provider:openai:key" },
        enabled: true,
      }),
    ).toThrow(HostFacetRefusedError);
    expect(calls).toEqual(["list:pi-ext-t3", "call:pi-ext-t3:t3_thread_read", "cfg:pi-ext-t3"]);
  });
});
