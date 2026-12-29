import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import type { ThreadRecord } from "@shared/domain";
import { syncGmailIntoInbox } from "../../../packages/pi-ext-gmail/src/inboxSync";
import type { GmailHostBridge } from "../../../packages/pi-ext-gmail/src/account";
import {
  browserMcpUrlViolation,
  isAllowedBrowserNavigationUrl,
} from "../src/main/browser/browserUrl";
import { CdpConnectionLite } from "../src/main/browser/chromeBrowserRuntime";
import { SideChatService } from "../src/main/pi/sideChatService";
import { resolveJinnPaths } from "../src/main/storage/paths";

const cleanupDirs: string[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("Phase 1 P2 backend cleanup regressions", () => {
  it("browserUrl blocks 169.254 cloud metadata and private networks while preserving loopback", () => {
    // Loopback addresses remain allowed for local dev servers and Light Apps.
    for (const allowed of [
      "http://127.0.0.1:3000/app",
      "http://localhost:5173/",
      "http://sub.localhost:8080/health",
      "http://[::1]:8080/",
      "https://example.com/docs",
    ]) {
      expect(isAllowedBrowserNavigationUrl(allowed).ok, allowed).toBe(true);
      expect(browserMcpUrlViolation("browser_navigate", { url: allowed }), allowed).toBeNull();
    }

    // Cloud metadata and RFC1918 / CGNAT / link-local / unique-local addresses are blocked.
    for (const blocked of [
      "http://169.254.169.254/latest/meta-data/",
      "http://metadata.google.internal/computeMetadata/v1/",
      "http://10.0.0.1/admin",
      "http://172.16.0.5:8080/",
      "http://192.168.1.1/",
      "http://100.64.0.1/",
      "http://0.0.0.0:8080/",
      "http://[fe80::1]/",
      "http://[fc00::1]/",
      "http://[::ffff:169.254.169.254]/",
      "http://[::ffff:10.0.0.1]/",
    ]) {
      expect(isAllowedBrowserNavigationUrl(blocked).ok, blocked).toBe(false);
      expect(browserMcpUrlViolation("browser_navigate", { url: blocked }), blocked).toContain("已阻止");
      expect(browserMcpUrlViolation("browser_tabs", { action: "new", url: blocked }), blocked).toContain("已阻止");
    }
  });

  it("CdpConnectionLite.send fails fast immediately when connection is closed", async () => {
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve) => wss.once("listening", () => resolve()));
    const addr = wss.address();
    if (!addr || typeof addr === "string") throw new Error("unexpected ws address");
    try {
      const conn = await CdpConnectionLite.connect(`ws://127.0.0.1:${addr.port}`);
      conn.close();
      // Wait briefly for close event to propagate.
      for (let i = 0; i < 20 && conn.isOpen(); i += 1) {
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(conn.isOpen()).toBe(false);

      const started = Date.now();
      await expect(conn.send("Page.navigate", { url: "https://example.com" }, 15_000)).rejects.toThrow("Chrome CDP 连接已关闭");
      expect(Date.now() - started).toBeLessThan(200);
    } finally {
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    }
  });

  it("pi-ext-gmail filtered sync does not overwrite global last_sync_at cursor", async () => {
    const cursors = new Map<string, string>();
    cursors.set("last_sync_at", "2026-12-19T00:00:00.000Z");

    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes("/profile")) {
        return new Response(JSON.stringify({ emailAddress: "a@example.com", historyId: "100" }), { status: 200 });
      }
      if (url.includes("/messages?")) {
        return new Response(JSON.stringify({ messages: [] }), { status: 200 });
      }
      return new Response("{}", { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const bridge = {
      oauth: {
        listAccounts: async () => [{ slotKey: "gmail:a@example.com", expires: Date.now() + 3600_000 }],
        getValidAccessToken: async () => "valid-token",
      },
      secrets: {
        get: async () => null,
        set: async () => undefined,
        listNames: async () => [],
        delete: async () => false,
      },
      cursors: {
        get: async (_ext: string, key: string) => (cursors.has(key) ? { cursorValue: cursors.get(key)! } : null),
        set: async (_ext: string, key: string, value: string) => {
          cursors.set(key, value);
          return { cursorValue: value };
        },
      },
      inbox: {
        ingest: async () => ({ item: { id: "inb-1" }, deduplicated: false }),
      },
    } as unknown as GmailHostBridge;

    // 1. Filtered query leaves both history cursor and last_sync_at untouched.
    await syncGmailIntoInbox(bridge, { query: "from:vip@example.com" });
    expect(cursors.get("last_sync_at")).toBe("2026-12-19T00:00:00.000Z");
    expect(cursors.has("history:gmail:a@example.com")).toBe(false);

    // 2. Regular unfiltered sync updates both history cursor and last_sync_at.
    await syncGmailIntoInbox(bridge);
    expect(cursors.get("last_sync_at")).not.toBe("2026-12-19T00:00:00.000Z");
    expect(cursors.get("history:gmail:a@example.com")).toBe("100");
  });

  it("SideChatService prunes deletedCardKeys on clear(threadId) and caps total size", async () => {
    const homeDir = tempDir("jinn-p2-sidechat-");
    const paths = resolveJinnPaths({ homeDir });
    const thread = {
      id: "thr-sc-1",
      piSessionPath: join(paths.sessionsDir, "thr-sc-1.jsonl"),
    } as unknown as ThreadRecord;

    const service = new SideChatService({
      paths,
      threads: { get: async () => thread } as never,
      configStore: { getConfig: () => ({}) } as never,
      sessionHost: {} as never,
    });

    const deletedSet = (service as unknown as { deletedCardKeys: Set<string> }).deletedCardKeys;

    // 1. Cap enforcement: removing > 500 cards never grows deletedCardKeys past 500.
    for (let i = 0; i < 540; i += 1) {
      await service.removeCard("thr-sc-1", `card-${i}`);
    }
    expect(deletedSet.size).toBe(500);
    expect(deletedSet.has("thr-sc-1:card-0")).toBe(false);
    expect(deletedSet.has("thr-sc-1:card-539")).toBe(true);

    // 2. clear(threadId) removes only that thread's entries and keeps other threads intact.
    await service.removeCard("thr-sc-2", "keep-card");
    await service.clear("thr-sc-1");
    expect(Array.from(deletedSet)).toEqual(["thr-sc-2:keep-card"]);
  });
});
