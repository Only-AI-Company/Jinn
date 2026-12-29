/**
 * Layer: integration contracts — the Web, Gmail, browser and inbox code against a stand-in HTTP
 * server the test starts.
 *
 * The HTTP exchanges are real, the services behind them are not: no Google account, no proxy, no
 * browser is reached. Not evidence of what works against the real services.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertPublicHostResolution,
  validatePublicHttpUrl,
} from "../../../packages/pi-ext-web/src/ssrfGuard";
import { fetchWithPinnedAddress, runWebFetch, runWebSearch } from "../../../packages/pi-ext-web/src/index";
import { buildRawMessage, replyContextFor, submitMessage } from "../../../packages/pi-ext-gmail/src/gmailCompose";
import { listDrafts } from "../../../packages/pi-ext-gmail/src/gmailDelivery";
import { gmailRequest } from "../../../packages/pi-ext-gmail/src/gmailApi";
import { isDisconnectedCdpMcpReply } from "../src/main/browser/browserManagerOps";
import { argumentsForPlaywright } from "../src/main/browser/playwrightToolSurface";
import { pickPostToolFocusedTab } from "../src/main/browser/browserPageDrive";
import { shapeToolReply } from "../src/main/browser/browserToolReceipts";
import { openJinnDatabase } from "../src/main/storage/database";
import { JinnOpsRepositories } from "../src/main/storage/opsRepositories";

const tempDirs: string[] = [];
afterEach(() => {
  delete (globalThis as Record<PropertyKey, unknown>)[Symbol.for("jinn.piExtGmail.fetch")];
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Phase 2 Web, Gmail, Browser & Inbox invariants", () => {
  it("enforces proxy-verified Fake-IP SSRF boundary (never blind allow)", async () => {
    // 1. Literal 198.18.0.1 URL is ALWAYS rejected.
    expect(validatePublicHttpUrl("http://198.18.0.1/admin").ok).toBe(false);
    const literalRes = await assertPublicHostResolution(new URL("http://198.18.0.1/"), undefined, {
      allowFakeIpTun: true,
    });
    expect(literalRes.ok).toBe(false);

    // 2. Local / single-label domains resolving to 198.18.x are ALWAYS rejected even with TUN.
    const fakeDns = async () => [{ address: "198.18.0.12", family: 4 }];
    expect(
      (await assertPublicHostResolution(new URL("https://intranet/secret"), fakeDns, { allowFakeIpTun: true })).ok,
    ).toBe(false);
    expect(
      (await assertPublicHostResolution(new URL("https://box.local/secret"), fakeDns, { allowFakeIpTun: true })).ok,
    ).toBe(false);

    // 3. Public domain resolving to 198.18.x is REJECTED when no real Fake-IP TUN is active.
    const noTun = await assertPublicHostResolution(new URL("https://stash.wiki/"), fakeDns, {
      allowFakeIpTun: false,
    });
    expect(noTun.ok).toBe(false);

    // 4. Public domain resolving exclusively to 198.18.x is ALLOWED when Fake-IP TUN is verified active.
    const withTun = await assertPublicHostResolution(new URL("https://stash.wiki/"), fakeDns, {
      allowFakeIpTun: true,
    });
    expect(withTun.ok).toBe(true);
    if (withTun.ok) expect(withTun.viaFakeIpTun).toBe(true);

    // 5. Mixed Fake-IP + loopback is ALWAYS rejected.
    const mixed = await assertPublicHostResolution(
      new URL("https://stash.wiki/"),
      async () => [
        { address: "198.18.0.12", family: 4 },
        { address: "127.0.0.1", family: 4 },
      ],
      { allowFakeIpTun: true },
    );
    expect(mixed.ok).toBe(false);
  });

  it("decompresses gzip responses and detects DDG soft-block 200 pages", async () => {
    const server = createServer((_req, res) => {
      const body = gzipSync(Buffer.from("<html><title>Test</title><body><main>Hello compressed world</main></body></html>", "utf8"));
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Content-Encoding": "gzip" });
      res.end(body);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    try {
      const resp = await fetchWithPinnedAddress(
        new URL(`http://example.com:${port}/`),
        [{ address: "127.0.0.1", family: 4 }],
        { headers: {}, signal: AbortSignal.timeout(5_000) },
      );
      expect(await resp.text()).toContain("Hello compressed world");
    } finally {
      server.close();
    }

    const softBlocked = await runWebSearch("stash proxy", 5, undefined, {
      fetchImpl: async () => new Response("<html><body><div>blocked</div></body></html>", { status: 200 }),
    });
    expect(softBlocked.ok).toBe(false);

    const gbkBytes = new Uint8Array([0x68, 0x65, 0x6c, 0x6c, 0x6f]);
    const fetched = await runWebFetch("https://example.com/doc", 2000, undefined, {
      fetchImpl: async () => new Response(gbkBytes, { status: 200, headers: { "Content-Type": "text/plain; charset=gbk" } }),
    });
    expect(fetched.ok).toBe(true);
  });

  it("fixes Gmail draft creation id, listDrafts metadata fetch, Name <email> parsing, and GET 429 retry", async () => {
    const built = buildRawMessage(
      {
        to: 'Alice Smith <alice@example.com>, "Bob, Jr." <bob@example.com>',
        cc: "Carol <carol@example.com>",
        subject: "Test",
        body: "Hello",
      },
      null,
    );
    expect(built.raw.length).toBeGreaterThan(0);

    let attempts = 0;
    const seenUrls: string[] = [];
    (globalThis as Record<PropertyKey, unknown>)[Symbol.for("jinn.piExtGmail.fetch")] = async (url: string, init?: RequestInit) => {
      seenUrls.push(String(url));
      if (String(url).includes("/drafts") && init?.method === "POST") {
        return new Response(JSON.stringify({ id: "r-draft-123", message: { id: "msg-999", threadId: "thr-1" } }), { status: 200 });
      }
      if (String(url).endsWith("/drafts?maxResults=20")) {
        return new Response(JSON.stringify({ drafts: [{ id: "r-draft-123", message: { id: "msg-999", threadId: "thr-1" } }] }), { status: 200 });
      }
      if (String(url).includes("/drafts/r-draft-123?format=metadata")) {
        return new Response(
          JSON.stringify({
            id: "r-draft-123",
            message: {
              id: "msg-999",
              threadId: "thr-1",
              snippet: "Draft snippet",
              payload: { headers: [{ name: "To", value: "alice@example.com" }, { name: "Subject", value: "Draft Subj" }] },
            },
          }),
          { status: 200 },
        );
      }
      if (String(url).includes("/threads/thr-1?format=minimal")) {
        return new Response(JSON.stringify({ messages: [{ id: "msg-last" }] }), { status: 200 });
      }
      if (String(url).includes("/messages/msg-last?")) {
        return new Response(
          JSON.stringify({
            id: "msg-last",
            threadId: "thr-1",
            payload: { headers: [{ name: "Subject", value: "Hello" }, { name: "Message-ID", value: "<m1@x>" }] },
          }),
          { status: 200 },
        );
      }
      if (String(url).includes("/retry-test")) {
        attempts += 1;
        if (attempts === 1) return new Response("rate limited", { status: 429, headers: { "retry-after": "0" } });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    };

    const created = await submitMessage("tok", { to: "a@b.example", subject: "S", body: "B" }, "draft", undefined);
    expect(created.id).toBe("r-draft-123");

    const drafts = await listDrafts("tok", 20);
    expect(drafts).toEqual([
      {
        draftId: "r-draft-123",
        messageId: "msg-999",
        threadId: "thr-1",
        to: "alice@example.com",
        subject: "Draft Subj",
        snippet: "Draft snippet",
      },
    ]);

    const reply = await replyContextFor("tok", { threadId: "thr-1" });
    expect(reply?.subject).toBe("Re: Hello");
    expect(seenUrls.some((u) => u.includes("/threads/thr-1?format=minimal"))).toBe(true);

    const retried = await gmailRequest<{ ok: boolean }>("/retry-test", "tok");
    expect(retried.ok).toBe(true);
    expect(attempts).toBe(2);
  });

  it("hardens browser CDP reconnect regex, frozen filename sanitization, tab focus, and empty-crash reply", () => {
    expect(
      isDisconnectedCdpMcpReply({
        jsonrpc: "2.0",
        result: { isError: true, content: [{ type: "text", text: "Error: Page crashed unexpectedly" }] },
      }),
    ).toBe(true);
    expect(
      isDisconnectedCdpMcpReply({
        jsonrpc: "2.0",
        result: { isError: true, content: [{ type: "text", text: "connect ECONNREFUSED 127.0.0.1:9222" }] },
      }),
    ).toBe(true);

    const frozen = Object.freeze({ intent: "read", isolatedContext: true, filename: "/tmp/out/snap.md", target: "e1" });
    const cleaned = argumentsForPlaywright(frozen);
    expect(cleaned).toEqual({ filename: "/tmp/out/snap.md", target: "e1" });
    expect(frozen.filename).toBe("/tmp/out/snap.md");

    const tabId = pickPostToolFocusedTab(
      [
        { tabId: "blank", profileId: "p1", url: "", title: "", webContents: { isDestroyed: () => false } } as never,
        { tabId: "real", profileId: "p1", url: "https://stash.wiki/docs", title: "Stash", webContents: { isDestroyed: () => false } } as never,
      ],
      "p1",
      { jsonrpc: "2.0", result: { content: [{ type: "text", text: "- Page URL: https://stash.wiki/docs" }] } },
      undefined,
      { driven: [], previous: "blank" },
    );
    expect(tabId).toBe("real");

    const lost = shapeToolReply("browser_snapshot", null, {
      profile: { id: "p1", name: "Default" },
      tabs: [],
      activeTabId: null,
      tabSetChanged: false,
      crashes: [],
      downloads: [],
      downloadsInProgress: [],
    });
    const lostText = ((lost.result as { content: { text: string }[] }).content[0]?.text ?? "");
    expect(lostText).toContain("没有重新打开");
  });

  it("normalizes empty inbox externalId to null and expands date-only to filters", async () => {
    const dir = mkdtempSync(join(tmpdir(), "jinn-inbox-p2-"));
    tempDirs.push(dir);
    const db = await openJinnDatabase(join(dir, "jinn.sqlite"));
    const ops = new JinnOpsRepositories(db.client);

    const first = await ops.ingestInboxItem({
      sourceExtensionId: "manual",
      externalId: "   ",
      title: "First",
      parts: [{ kind: "text", text: "one" }],
      snapshotText: "one",
    });
    const second = await ops.ingestInboxItem({
      sourceExtensionId: "manual",
      externalId: "",
      title: "Second",
      parts: [{ kind: "text", text: "two" }],
      snapshotText: "two",
    });
    expect(first.item.externalId).toBeNull();
    expect(second.item.externalId).toBeNull();
    expect(second.deduplicated).toBe(false);
    expect(first.item.id).not.toBe(second.item.id);

    const today = first.item.createdAt.slice(0, 10);
    const page = await ops.listInboxPage({ to: today });
    expect(page.total).toBe(2);
    db.close();
  });
});
