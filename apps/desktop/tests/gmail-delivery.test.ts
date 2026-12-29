import { createCipheriv, randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { domainRig } from "./helpers/domainRig";
import { testScopeResolver } from "./helpers/testScope";
import { registerJinnHostBridge } from "../src/main/pi/hostBridge";
import { InboxSourceRegistry } from "../src/main/pi/inboxSourceRegistry";
import { TurnTrustRegistry } from "../src/main/pi/turnTrust";
import { MemoryService } from "../src/main/memory/memoryService";
import { PersonaService } from "../src/main/memory/personaService";
import { ApprovalService } from "../src/main/safety/approvalService";
import { classifyAuditFailureStatus } from "../src/main/safety/redlines";
import { BlobStore } from "../src/main/storage/blobStore";
import { ConfigStore } from "../src/main/storage/configStore";
import { CredentialVault, type VaultKeyProtector } from "../src/main/storage/credentialVault";
import { openJinnDatabase } from "../src/main/storage/database";
import { OAuthLoopbackService } from "../src/main/storage/oauthLoopbackService";
import { resolveJinnPaths } from "../src/main/storage/paths";
import { JinnRepositories } from "../src/main/storage/repositories";
import { createCredentialVaultCipher, KeychainVault } from "../src/main/storage/vault";
import { VaultCredentialStore } from "../src/main/storage/vaultCredentialStore";
import { setJinnHostBridge, type JinnHostBridge } from "../src/shared/hostBridge";
import jinnGmailExtension from "../../../packages/pi-ext-gmail/src/index";
import { carryAccountState } from "../../../packages/pi-ext-gmail/src/account";

/** A tool as the package registers it with Pi; only what this file calls. */
interface RegisteredTool {
  readonly name: string;
  execute(id: string, params: Record<string, unknown>, signal: AbortSignal | undefined, onUpdate: unknown, ctx: unknown):
    Promise<{ content: ReadonlyArray<{ text: string }> }>;
}

const SLOT = "gmail:demo@example.com";
const FETCH = Symbol.for("jinn.piExtGmail.fetch");
const API = "https://gmail.googleapis.com/gmail/v1/users/me";
const unb64 = (value: string): string => Buffer.from(value, "base64url").toString("utf8");
const b64 = (value: string): string => Buffer.from(value, "utf8").toString("base64url");
const okJson = (data: unknown): Response => new Response(JSON.stringify(data), { status: 200 });

interface Rig {
  readonly tools: ReadonlyMap<string, RegisteredTool>;
  readonly bridge: JinnHostBridge;
  readonly oauth: OAuthLoopbackService;
  readonly credStore: VaultCredentialStore;
  readonly repos: JinnRepositories;
  readonly blobsDir: string;
  readonly inbox: InboxSourceRegistry;
  readonly approvals: ApprovalService;
  close(): void;
}

const rigs: Rig[] = [];

function createMemoryProtector(): VaultKeyProtector {
  const kek = randomBytes(32);
  return {
    async wrap(dek: Buffer): Promise<Buffer> {
      const nonce = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", kek, nonce);
      return Buffer.concat([nonce, cipher.update(dek), cipher.final(), cipher.getAuthTag()]);
    },
    async unwrap(): Promise<Buffer> {
      throw new Error("the memory protector in this file never unwraps");
    },
  };
}

async function makeRig(): Promise<Rig> {
  const homeDir = mkdtempSync(join(tmpdir(), "jinn-gmail-home-"));
  const userDataDir = mkdtempSync(join(tmpdir(), "jinn-gmail-ud-"));
  const paths = resolveJinnPaths({ homeDir, userDataDir });
  const configStore = new ConfigStore(paths);
  configStore.ensureInitialized();
  const credVault = new CredentialVault(userDataDir, createMemoryProtector());
  await credVault.initialize({ createIfMissing: true, allowUserInteraction: false });
  const credStore = new VaultCredentialStore(userDataDir, credVault);
  const vault = new KeychainVault(paths.secretsFile, createCredentialVaultCipher(credVault), credStore);
  const db = await openJinnDatabase(paths.databaseFile);
  const repos = new JinnRepositories(db.client);
  const blobStore = new BlobStore(paths.blobsDir);
  const approvals = new ApprovalService(repos);
  const inbox = new InboxSourceRegistry();
  const oauth = new OAuthLoopbackService(credStore, { openExternalUrl: async () => undefined });
  const tools = new Map<string, RegisteredTool>();

  const bridge = registerJinnHostBridge({
    configStore,
    repos,
    vault,
    blobStore,
    approvalService: approvals,
    browserManager: {} as never,
    partnerManager: {} as never,
    sessionHost: { resolveThreadId: (id: string) => id } as never,
    inboxSourceRegistry: inbox,
    oauthService: oauth,
    memoryService: new MemoryService(paths, new TurnTrustRegistry()),
    turnTrust: new TurnTrustRegistry(),
    personaService: new PersonaService(configStore, new TurnTrustRegistry()),
    selfUpdates: { post: () => undefined },
    ...domainRig(repos, {} as never),
  } as never);
  // The package's tools find the bridge by the file they are called from, as in the app.
  setJinnHostBridge(bridge, testScopeResolver);
  jinnGmailExtension({ registerTool: (tool: RegisteredTool) => void tools.set(tool.name, tool) } as never);

  await credStore.modify(SLOT, async () => ({
    type: "oauth",
    access: "tok-1",
    refresh: "refresh-1",
    expires: Date.now() + 3_600_000,
    tokenEndpoint: "https://oauth2.googleapis.com/token",
    clientId: "cid",
  }));

  const rig: Rig = {
    tools,
    bridge,
    oauth,
    credStore,
    repos,
    blobsDir: paths.blobsDir,
    inbox,
    approvals,
    close(): void {
      approvals.dispose();
      db.close();
      setJinnHostBridge(null);
      rmSync(homeDir, { recursive: true, force: true });
      rmSync(userDataDir, { recursive: true, force: true });
    },
  };
  rigs.push(rig);
  return rig;
}

type ToolResult = { readonly content: ReadonlyArray<{ readonly text: string }> };

const textOf = (result: ToolResult): string => result.content.map((part) => part.text).join("\n");

const payloadOf = (result: ToolResult): unknown =>
  JSON.parse(textOf(result).replace(/^[\s\S]*?\[UNTRUSTED_EXTERNAL_DATA[^\n]*\n/u, "").replace(/\n\[\/UNTRUSTED_EXTERNAL_DATA\]$/u, ""));

/** Routes Gmail requests by path and method; `calls` records what was asked for. */
function fakeGmail(
  routes: (method: string, url: URL, body: string) => Response | Promise<Response> | undefined,
): { calls: { method: string; path: string; body: string }[] } {
  const calls: { method: string; path: string; body: string }[] = [];
  (globalThis as Record<PropertyKey, unknown>)[FETCH] = async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const body = typeof init?.body === "string" ? init.body : "";
    calls.push({ method: init?.method ?? "GET", path: url.pathname + url.search, body });
    const hit = routes(init?.method ?? "GET", url, body);
    if (hit) return hit;
    return new Response("Not Found", { status: 404 });
  };
  return { calls };
}

const originalMessage = (overrides: Record<string, unknown> = {}): Response =>
  okJson({
    id: "m-orig",
    threadId: "th-9",
    snippet: "Original",
    payload: {
      headers: [
        { name: "Subject", value: "Quarterly plan" },
        { name: "From", value: "Alice <alice@partner.example>" },
        { name: "To", value: "demo@example.com" },
        { name: "Message-ID", value: "<orig@partner.example>" },
        { name: "References", value: "<root@partner.example>" },
      ],
    },
    ...overrides,
  });

const ctx = { sessionManager: { getSessionId: () => "sess-g" } } as never;

afterEach(() => {
  delete (globalThis as Record<PropertyKey, unknown>)[FETCH];
  for (const rig of rigs.splice(0)) rig.close();
});

/** Sent mail as Gmail lists it: one letter to Alice and Bob, filed six hours ago. */
const sentAnHourAgo = () => (_method: string, url: URL): Response | undefined => {
  if (url.searchParams.get("q")?.startsWith("in:sent")) {
    expect(url.searchParams.get("q")).toContain("after:");
    return okJson({ messages: [{ id: "s-1" }] });
  }
  if (url.pathname.endsWith("/messages/s-1")) {
    return okJson({ id: "s-1", threadId: "t", snippet: "Here is the plan for this quarter", internalDate: String(Date.now() - 6 * 60 * 60 * 1000), payload: { headers: [
      { name: "To", value: "Alice <alice@partner.example>, Bob <bob@other.example>" }, { name: "Subject", value: "Quarterly plan" }, { name: "Date", value: "d" },
    ] } });
  }
  return undefined;
};

describe("Gmail package: replies, drafts, sent receipts, bounces, attachments", () => {
  it("sends a reply in its thread with the right headers and confirms it in Sent", async () => {
    const rig = await makeRig();
    const gmail = fakeGmail((method, url, body) => {
      if (url.pathname === "/gmail/v1/users/me/messages/m-orig") return originalMessage();
      if (url.pathname.endsWith("/messages/send")) return okJson({ id: "m-new", threadId: "th-9" });
      if (url.pathname.endsWith("/messages") && url.searchParams.get("q")?.startsWith("in:sent")) {
        return okJson({ messages: [{ id: "m-new" }] });
      }
      if (url.pathname.endsWith("/messages/m-new")) {
        return okJson({ id: "m-new", threadId: "th-9", payload: { headers: [
          { name: "To", value: "alice@partner.example" },
          { name: "Subject", value: "Re: Quarterly plan" },
          { name: "Date", value: "Wed, 09 Dec 2026 10:00:00 +0800" },
        ] } });
      }
      return undefined;
    });

    const result = await rig.tools.get("gmail_send")!.execute("t1", {
      to: "alice@partner.example",
      cc: "bob@corp.example",
      subject: "Quarterly plan",
      body: "Agreed.\nSecond line.",
      replyToMessageId: "m-orig",
    }, undefined, undefined, ctx);

    const raw = unb64(JSON.parse(gmail.calls.find((c) => c.path.endsWith("/messages/send"))!.body).raw);
    expect(raw).toContain("To: alice@partner.example");
    expect(raw).toContain("Cc: bob@corp.example");
    expect(raw).toContain("Subject: Re: Quarterly plan");
    expect(raw).toContain("In-Reply-To: <orig@partner.example>");
    expect(raw).toContain("References: <root@partner.example> <orig@partner.example>");
    // The body follows the blank line exactly as written.
    expect(raw.endsWith("\r\n\r\nAgreed.\nSecond line.")).toBe(true);
    expect(JSON.parse(gmail.calls.find((c) => c.path.endsWith("/messages/send"))!.body).threadId).toBe("th-9");
    const receipt = JSON.parse(textOf(result));
    expect(receipt).toMatchObject({ ok: true, id: "m-new", threadId: "th-9", receipt: { verified: true } });
  });

  it("refuses an address that carries a header of its own, and reports a send with no answer as unknown", async () => {
    const rig = await makeRig();
    const send = rig.tools.get("gmail_send")!;
    const injected = await send.execute("t2", { to: "a@b.example\r\nBcc: sneaky@evil.example", subject: "s", body: "b" }, undefined, undefined, ctx).catch((e: unknown) => e);
    expect(injected).toBeInstanceOf(Error);
    expect((injected as Error).message).toMatch(/格式不正确/u);

    fakeGmail(() => {
      throw new TypeError("fetch failed");
    });
    const unknown = await send.execute("t3", { to: "a@b.example", subject: "s", body: "b" }, undefined, undefined, ctx).catch((e: unknown) => e);
    expect((unknown as Error).message).toMatch(/^SEND_UNKNOWN/u);
    // The host reads that prefix and keeps the action open instead of recording a plain failure.
    expect(classifyAuditFailureStatus((unknown as Error).message)).toBe("unknown");

    fakeGmail(() => new Response("quota exceeded", { status: 429 }));
    const rejected = await send.execute("t4", { to: "a@b.example", subject: "s", body: "b" }, undefined, undefined, ctx).catch((e: unknown) => e);
    expect((rejected as Error).message).not.toMatch(/SEND_UNKNOWN/u);
    expect(classifyAuditFailureStatus((rejected as Error).message)).toBe("failed");
  });

  it("keeps a draft in the account, lists it and replaces it — nothing is sent", async () => {
    const rig = await makeRig();
    const gmail = fakeGmail((_method, url, body) => {
      if (url.pathname.endsWith("/messages/m-orig")) return originalMessage();
      if (url.pathname.endsWith("/drafts") && body) return okJson({ id: "d-1", message: { id: "dm-1", threadId: "th-9" } });
      if (url.pathname.endsWith("/drafts/d-1")) return okJson({ id: "d-1", message: { id: "dm-1", threadId: "th-9" } });
      if (url.pathname.endsWith("/drafts")) {
        return okJson({ drafts: [{ id: "d-1", message: { id: "dm-1", threadId: "th-9", snippet: "Draft body", payload: { headers: [
          { name: "To", value: "alice@partner.example" }, { name: "Subject", value: "Re: Quarterly plan" },
        ] } } }] });
      }
      return undefined;
    });

    const created = JSON.parse(textOf(await rig.tools.get("gmail_draft_create")!.execute("t5", {
      to: "alice@partner.example", subject: "Quarterly plan", body: "Draft body", replyToMessageId: "m-orig",
    }, undefined, undefined, ctx)));
    expect(created.draft.id).toBe("d-1");
    expect(gmail.calls.some((c) => c.path.endsWith("/messages/send"))).toBe(false);

    const updated = JSON.parse(textOf(await rig.tools.get("gmail_draft_update")!.execute("t6", {
      draftId: created.draft.id, to: "alice@partner.example", subject: "Quarterly plan", body: "Rewritten body",
    }, undefined, undefined, ctx)));
    const updateCall = gmail.calls.find((c) => c.path.endsWith("/drafts/d-1") && c.method === "PUT")!;
    expect(updateCall.method).toBe("PUT");
    expect(JSON.parse(updateCall.body).message.threadId).toBe("th-9");
    expect(unb64(JSON.parse(updateCall.body).message.raw)).toContain("Rewritten body");
    expect(updated.id).toBe("d-1");

    const listed = payloadOf(await rig.tools.get("gmail_draft_list")!.execute("t7", {}, undefined, undefined, ctx)) as { draftId: string }[];
    expect(listed.map((d) => d.draftId)).toEqual(["d-1"]);
  });

  it("says whether a given email is in Sent, and names what is not", async () => {
    const rig = await makeRig();
    const gmail = fakeGmail(sentAnHourAgo());

    const there = JSON.parse(textOf(await rig.tools.get("gmail_verify_sent")!.execute("t8", { to: "alice@partner.example", subject: "Quarterly plan" }, undefined, undefined, ctx)));
    expect(there.verified).toBe(true);
    expect(there.note).toMatch(/不要再重发/u);

    const missing = JSON.parse(textOf(await rig.tools.get("gmail_verify_sent")!.execute("t9", { to: "carol@elsewhere.example", subject: "Quarterly plan" }, undefined, undefined, ctx)));
    expect(missing.verified).toBe(false);
    expect(missing.note).toMatch(/稍后/u);
    expect(gmail.calls.filter((c) => c.path.endsWith("/messages/send"))).toHaveLength(0);
  });

  it("reads a delivery-failure notice and reports only the addresses whose delivery failed", async () => {
    const rig = await makeRig();
    const deliveryStatus = [
      "Reporting-MTA: dns; mail-pf.example.com",
      "",
      "Final-Recipient: rfc822; gone@partner.example",
      "Action: failed",
      "Status: 5.1.1",
      "Diagnostic-Code: smtp; 550 5.1.1 user unknown",
      "",
      "Final-Recipient: rfc822; ok@partner.example",
      "Action: delivered",
      "Status: 2.0.0",
    ].join("\r\n");
    fakeGmail((_method, url) => {
      if (url.searchParams.get("q")?.includes("Delivery Status Notification")) return okJson({ messages: [{ id: "dsn-1" }, { id: "plain-1" }] });
      if (url.pathname.endsWith("/messages/dsn-1")) {
        return okJson({ id: "dsn-1", payload: {
          headers: [{ name: "Date", value: "Tue, 08 Dec 2026 09:00:00 +0000" }, { name: "Subject", value: "Delivery Status Notification (Failure)" }],
          parts: [
            { mimeType: "text/plain", body: { data: b64("** Address not found **") } },
            { mimeType: "message/delivery-status", body: { data: b64(deliveryStatus) } },
            { mimeType: "text/rfc822-headers", body: { data: b64("From: demo@example.com\r\nSubject: Quarterly plan\r\n") } },
          ],
        } });
      }
      if (url.pathname.endsWith("/messages/plain-1")) {
        // Matches the search but carries no failure record: a newsletter quoting "mailer-daemon".
        return okJson({ id: "plain-1", payload: { headers: [{ name: "Subject", value: "About postmaster tools" }], parts: [{ mimeType: "text/plain", body: { data: b64("Hello") } }] } });
      }
      return undefined;
    });

    const result = payloadOf(await rig.tools.get("gmail_check_bounces")!.execute("t10", {}, undefined, undefined, ctx)) as { bounces: {
      noticeId: string; failedRecipients: string[]; certainty: string; diagnosticCode: string; originalSubject: string;
    }[] };
    expect(result.bounces).toHaveLength(1);
    expect(result.bounces[0]).toMatchObject({
      noticeId: "dsn-1",
      failedRecipients: ["gone@partner.example"],
      certainty: "failed",
      originalSubject: "Quarterly plan",
    });
    expect(result.bounces[0]?.diagnosticCode).toContain("550 5.1.1 user unknown");
  });

  it("saves an attachment to the blob directory, and does not fetch one over the limit", async () => {
    const rig = await makeRig();
    const bigSize = 16 * 1024 * 1024;
    fakeGmail((_method, url) => {
      if (url.pathname.endsWith("/messages/m-att")) {
        return okJson({ id: "m-att", payload: { headers: [{ name: "Subject", value: "Files" }], parts: [
          { partId: "p-small", filename: "notes.txt", mimeType: "text/plain", body: { attachmentId: "att-1", size: 5 } },
          { partId: "p-big", filename: "huge.zip", mimeType: "application/zip", body: { attachmentId: "att-2", size: bigSize } },
          { partId: "p-inline", filename: "sig.html", mimeType: "text/html", body: { data: b64("<b>hi</b>"), size: 10 } },
        ] } });
      }
      if (url.pathname.endsWith("/attachments/att-1")) return okJson({ data: b64("hello"), size: 5 });
      return undefined;
    });

    const read = payloadOf(await rig.tools.get("gmail_read")!.execute("t11", { messageId: "m-att" }, undefined, undefined, ctx)) as { attachments: { partId: string; filename: string; size: number }[] };
    expect(read.attachments.map((a) => a.partId).sort()).toEqual(["p-big", "p-inline", "p-small"]);

    const saved = payloadOf(await rig.tools.get("gmail_attachment_get")!.execute("t12", { messageId: "m-att", partId: "p-small" }, undefined, undefined, ctx)) as { blobPath: string; size: number };
    expect(saved.blobPath).toContain(rig.blobsDir);
    expect(readFileSync(saved.blobPath, "utf8")).toBe("hello");
    expect(saved.blobPath.endsWith(".txt")).toBe(true);

    const inline = payloadOf(await rig.tools.get("gmail_attachment_get")!.execute("t13", { messageId: "m-att", partId: "p-inline" }, undefined, undefined, ctx)) as { blobPath: string };
    expect(readFileSync(inline.blobPath, "utf8")).toBe("<b>hi</b>");

    const skipped = payloadOf(await rig.tools.get("gmail_attachment_get")!.execute("t14", { messageId: "m-att", partId: "p-big" }, undefined, undefined, ctx)) as { blobPath: null; note: string };
    expect(skipped.blobPath).toBeNull();
    expect(skipped.note).toMatch(/上限/u);
  });

  it("refreshes a refused token once and retries; a missing grant says how to get it", async () => {
    const rig = await makeRig();
    let tokenUsed = "";
    let refreshes = 0;
    let failWith = 401;
    const oauth = rig.oauth as unknown as { fetchFn: typeof fetch };
    oauth.fetchFn = (async (_input: unknown, init?: RequestInit) => {
      refreshes += 1;
      expect(String(init?.body)).toContain("grant_type=refresh_token");
      return okJson({ access_token: "tok-2", expires_in: 3600 });
    }) as unknown as typeof fetch;
    (globalThis as Record<PropertyKey, unknown>)[FETCH] = async (input: string | URL, init?: RequestInit) => {
      tokenUsed = String((init?.headers as Record<string, string>).Authorization);
      if (tokenUsed === "Bearer tok-1" && failWith) return new Response("unauthorized", { status: failWith });
      if (failWith === 403) return new Response('{"error":{"message":"Requested client not authorized.", "status":"INSUFFICIENT_PERMISSIONS"}}', { status: 403 });
      return okJson({ messages: [{ id: "x" }] });
    };

    const search = rig.tools.get("gmail_search")!;
    const found = await search.execute("t15", { query: "in:inbox" }, undefined, undefined, ctx);
    expect(textOf(found)).toContain("x");
    expect(tokenUsed).toBe("Bearer tok-2");
    expect(refreshes).toBe(1);
    const stored = await rig.credStore.read(SLOT);
    expect(stored?.type === "oauth" ? stored.access : null).toBe("tok-2");

    failWith = 403;
    const denied = await search.execute("t16", { query: "in:inbox" }, undefined, undefined, ctx).catch((e: unknown) => e);
    expect((denied as Error).message).toMatch(/重新连接该账号/u);
  });
});

describe("Gmail package: inbox sync keeps its cursor honest", () => {
  it("advances the cursor to the last record read when a page is cut short, so a busy mailbox drains over several syncs", async () => {
    const rig = await makeRig();
    let page = 0;
    const seen: string[] = [];
    fakeGmail((_method, url) => {
      if (url.pathname.endsWith("/profile")) return okJson({ emailAddress: "demo@example.com", historyId: "100" });
      if (url.pathname.endsWith("/messages")) return okJson({ messages: [] });
      if (url.pathname.endsWith("/history")) {
        page += 1;
        seen.push(url.searchParams.get("startHistoryId") ?? "");
        if (page === 1) return okJson({ historyId: "999", nextPageToken: "more", history: [
          { id: "101", messagesAdded: [{ message: { id: "a1" } }] },
          { id: "102", messagesAdded: [{ message: { id: "a2" } }] },
        ] });
        if (page === 2) return okJson({ historyId: "999", history: [
          { id: "103", messagesAdded: [{ message: { id: "a1" } }] },
        ] });
        if (page === 3) return okJson({ historyId: "999", history: [
          { id: "104", messagesAdded: [{ message: { id: "b1" } }] },
        ] });
        return okJson({ historyId: "999", history: [] });
      }
      const id = url.pathname.split("/").pop() ?? "";
      return okJson({ id, threadId: `t-${id}`, snippet: `mail ${id}`, payload: { headers: [
        { name: "Subject", value: `Subject ${id}` }, { name: "From", value: "s@x.example" }, { name: "Date", value: "d" },
      ] } });
    });

    const cursor = () => rig.repos.getCursor("ext:pi-ext-gmail", `history:${SLOT}`);
    // The first sync has no cursor yet: it starts from now and takes the newest list.
    await rig.inbox.syncSource("gmail", { maxResults: 2 });
    expect((await cursor())?.cursorValue).toBe("100");

    const first = await rig.inbox.syncSource("gmail", { maxResults: 2 });
    expect(first.ingestedCount).toBe(2);
    expect((await cursor())?.cursorValue).toBe("102");

    // Everything this page had is already in the Inbox: it still counts as read, and the cursor moves.
    const second = await rig.inbox.syncSource("gmail", { maxResults: 2 });
    expect([second.ingestedCount, second.deduplicatedCount]).toEqual([0, 1]);
    expect((await cursor())?.cursorValue).toBe("103");

    const third = await rig.inbox.syncSource("gmail", { maxResults: 2 });
    expect([third.ingestedCount, third.deduplicatedCount]).toEqual([1, 0]);
    expect((await cursor())?.cursorValue).toBe("104");

    // Nothing new: nothing ingested, and the cursor stays where it is.
    const quiet = await rig.inbox.syncSource("gmail", { maxResults: 2 });
    expect([quiet.ingestedCount, quiet.deduplicatedCount]).toEqual([0, 0]);
    expect((await cursor())?.cursorValue).toBe("104");
    expect((await rig.repos.listInbox("unread")).map((i) => i.title).sort()).toEqual([
      "[Gmail · demo@example.com] Subject a1",
      "[Gmail · demo@example.com] Subject a2",
      "[Gmail · demo@example.com] Subject b1",
    ]);
    expect(seen).toEqual(["100", "102", "103", "104"]);
  });

  it("keeps going when one account cannot be read, and reports which", async () => {
    const rig = await makeRig();
    const broken = "gmail:broken@example.com";
    await rig.credStore.modify(broken, async () => ({ type: "oauth", access: "", refresh: "", expires: 0 }));
    fakeGmail((_method, url) => {
      if (url.pathname.endsWith("/profile")) return okJson({ emailAddress: "demo@example.com", historyId: "100" });
      if (url.pathname.endsWith("/messages")) return okJson({ messages: [] });
      return new Response("Not Found", { status: 404 });
    });

    const result = await rig.inbox.syncSource("gmail", {});
    expect(result.summary).toMatch(/1\/2/u);
    expect(result.summary).toMatch(/broken@example.com/u);
  });

  it("a renamed account keeps where its inbox stopped reading, so nothing is brought in twice", async () => {
    const rig = await makeRig();
    try {
      const gmail = "@jinn/pi-ext-gmail";
      const from = "gmail:default";
      const to = "gmail:me@example.com";
      await rig.bridge.cursors.set(gmail, `history:${from}`, "500", ["t-1"]);
      await rig.bridge.cursors.set(gmail, "auth_status", JSON.stringify({ [from]: "令牌不可用，需要重新授权" }));
      await rig.credStore.modify(to, async () => ({ type: "oauth", access: "old", refresh: "old-r", expires: 1 }));
      await rig.credStore.modify(from, async () => ({ type: "oauth", access: "new", refresh: "new-r", expires: 1 }));

      expect(await rig.oauth.moveAccount(from, to)).toBe(true);
      await carryAccountState(rig.bridge as never, from, to);

      expect(await rig.bridge.cursors.get(gmail, `history:${to}`)).toMatchObject({ cursorValue: "500", watchedRefs: ["t-1"] });
      const status = JSON.parse((await rig.bridge.cursors.get(gmail, "auth_status"))?.cursorValue ?? "{}") as Record<string, string>;
      // The account was just signed in to again: the old "needs re-authorisation" does not follow it.
      expect(status[from]).toBeUndefined();
    } finally {
      rig.close();
    }
  });

  it("does not let a letter sent hours ago vouch for one whose result is unknown", async () => {
    const rig = await makeRig();
    try {
      fakeGmail(sentAnHourAgo());
      const verify = rig.tools.get("gmail_verify_sent")!;
      const sameLetter = { to: "alice@partner.example", subject: "Quarterly plan" };
      // Only by name and subject: the one from six hours ago is found, as before.
      expect(JSON.parse(textOf(await verify.execute("t10", sameLetter, undefined, undefined, ctx))).verified).toBe(true);
      // From the moment the unclear send began: six hours ago does not count.
      const since = new Date().toISOString();
      const recent = JSON.parse(textOf(await verify.execute("t11", { ...sameLetter, notBefore: since }, undefined, undefined, ctx)));
      expect(recent.verified).toBe(false);
      // By the opening of its body: the same heading over other words is another letter.
      const otherWords = JSON.parse(textOf(await verify.execute("t12", { ...sameLetter, bodyExcerpt: "Something else entirely" }, undefined, undefined, ctx)));
      expect(otherWords.verified).toBe(false);
      // A recipient is a whole address, not a part of one.
      const part = JSON.parse(textOf(await verify.execute("t13", { ...sameLetter, to: "ice@partner.example" }, undefined, undefined, ctx)));
      expect(part.verified).toBe(false);
      expect(textOf(await verify.execute("t14", { ...sameLetter, notBefore: "yesterday" }, undefined, undefined, ctx))).toContain("不是能认的时间");
    } finally {
      rig.close();
    }
  });

  it("a send Gmail took but whose answer could not be read is not a failure", async () => {
    const rig = await makeRig();
    try {
      fakeGmail(() => new Response("<html>maintenance</html>", { status: 200 }));
      const unreadable = await rig.tools.get("gmail_send")!.execute("t15", { to: "a@b.example", subject: "s", body: "b" }, undefined, undefined, ctx).catch((e: unknown) => e);
      expect((unreadable as Error).message).toMatch(/^SEND_UNKNOWN/u);
      expect((unreadable as Error).message).toMatch(/notBefore 填 \d{4}-\d\d-\d\dT/u);
      expect(classifyAuditFailureStatus((unreadable as Error).message)).toBe("unknown");
    } finally {
      rig.close();
    }
  });

  it("enforces explicit account selection on outgoing writes when multiple Gmail accounts are connected and supports role labels", async () => {
    const rig = await makeRig();
    try {
      const bizSlot = "gmail:biz@company.example";
      await rig.credStore.modify(bizSlot, async () => ({
        type: "oauth",
        access: "biz-token",
        refresh: "biz-refresh",
        expires: Date.now() + 3_600_000,
      }));

      // Assign role labels to personal & business accounts
      const labelTool = rig.tools.get("gmail_label_account")!;
      await labelTool.execute("t-lbl-1", { account: "demo@example.com", label: "个人" }, undefined, undefined, ctx);
      await labelTool.execute("t-lbl-2", { account: "biz@company.example", label: "业务" }, undefined, undefined, ctx);

      const accounts = JSON.parse(
        textOf(await rig.tools.get("gmail_accounts")!.execute("t-acc", {}, undefined, undefined, ctx)),
      ) as { accounts: Array<{ email: string; label: string | null }> };
      expect(accounts.accounts).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ email: "demo@example.com", label: "个人" }),
          expect.objectContaining({ email: "biz@company.example", label: "业务" }),
        ]),
      );

      // Fail-closed: omitting `account` on send or draft write MUST refuse when >=2 accounts exist
      const sendTool = rig.tools.get("gmail_send")!;
      const draftTool = rig.tools.get("gmail_draft_create")!;
      await expect(
        sendTool.execute("t-send-noacc", { to: "client@acme.example", subject: "Quote", body: "Hi" }, undefined, undefined, ctx),
      ).rejects.toThrow(/必须显式指定 account/);
      await expect(
        draftTool.execute("t-draft-noacc", { to: "client@acme.example", subject: "Quote", body: "Hi" }, undefined, undefined, ctx),
      ).rejects.toThrow(/必须显式指定 account/);

      // Specifying `account: "业务"` routes cleanly to the business token and records fromAccount/fromLabel
      const seenAuthHeaders: string[] = [];
      (globalThis as Record<PropertyKey, unknown>)[FETCH] = async (input: string | URL, init?: RequestInit) => {
        const url = String(input);
        const auth = new Headers(init?.headers).get("authorization") ?? "";
        seenAuthHeaders.push(auth);
        if (url.endsWith("/messages/send")) return okJson({ id: "msg-biz-1", threadId: "thr-biz-1" });
        if (url.includes("/messages?q=")) return okJson({ messages: [] });
        return okJson({});
      };
      const sent = JSON.parse(
        textOf(
          await sendTool.execute(
            "t-send-biz",
            { account: "业务", to: "client@acme.example", subject: "Proposal", body: "Attached." },
            undefined,
            undefined,
            ctx,
          ),
        ),
      ) as { ok: boolean; fromAccount: string; fromLabel: string | null; id: string };
      expect(sent).toMatchObject({ ok: true, fromAccount: "biz@company.example", fromLabel: "业务", id: "msg-biz-1" });
      expect(seenAuthHeaders[0]).toBe("Bearer biz-token");
    } finally {
      rig.close();
    }
  });

  it("attaches automatic in:sent pre-approval verification to gmail_send proposals without mutating rawInputJson", async () => {
    const rig = await makeRig();
    try {
      const offeredCalls: Array<{ payloadJson: string; rawInputJson: string; inputDigest: string }> = [];
      rig.approvals.useProposalSink({
        async consumeApproved() {
          return null;
        },
        async offer(input) {
          offeredCalls.push({
            payloadJson: input.payloadJson,
            rawInputJson: input.rawInputJson,
            inputDigest: input.inputDigest,
          });
          return {
            kind: "offered",
            proposal: {
              id: "prp-test-1",
              threadId: input.threadId,
              partnerId: input.partnerId,
              goalId: null,
              rhythmId: null,
              toolName: input.toolName,
              actionSummary: input.actionSummary,
              payloadJson: input.payloadJson,
              inputDigest: input.inputDigest,
              rawInputJson: input.rawInputJson,
              status: "pending",
              approvalId: null,
              note: null,
              reviseRequested: false,
              createdAt: new Date().toISOString(),
              decidedAt: null,
              executedAt: null,
            },
            note: "queued",
          };
        },
        async linkApproval() {},
      });

      const mailArgs = {
        to: "buyer@acme.example",
        subject: "Follow up",
        body: "Checking in.",
        threadId: "thr-gmail-1",
      };
      const rawJson = JSON.stringify(mailArgs);

      // 1) Clean Sent + clean thread -> level "ok"
      fakeGmail((_method, url) => {
        const href = url.href;
        if (href.includes("/threads/thr-gmail-1")) {
          return okJson({
            messages: [
              {
                id: "m-in-1",
                threadId: "thr-gmail-1",
                labelIds: ["INBOX"],
                payload: { headers: [{ name: "Subject", value: "Follow up" }, { name: "Date", value: "2026-12-26T08:00:00Z" }] },
              },
            ],
          });
        }
        if (href.includes("/messages?q=")) return okJson({ messages: [] });
        return okJson({});
      });

      const resOk = await rig.approvals.requestApproval(
        {
          threadId: "thr-1",
          partnerId: "boss",
          toolName: "gmail_send",
          actionSummary: "gmail_send",
          payloadJson: rawJson,
          idempotencyKey: "idem-precheck-ok",
        },
        {
          unattended: true,
          proposal: { inputDigest: "dig-ok", rawInputJson: rawJson },
        },
      );
      expect(resOk.status).toBe("deferred");
      expect(offeredCalls).toHaveLength(1);
      expect(offeredCalls[0]!.rawInputJson).toBe(rawJson);
      const okPayload = JSON.parse(offeredCalls[0]!.payloadJson) as { precheckLevel?: string; precheckNote?: string };
      expect(okPayload.precheckLevel).toBe("ok");
      expect(okPayload.precheckNote).toContain("已自动核查 Sent");
      expect(okPayload.precheckNote).toContain("buyer@acme.example");

      // 2) Recent Sent hit + SENT in thread -> level "warn"
      fakeGmail((_method, url) => {
        const href = url.href;
        if (href.includes("/threads/thr-gmail-1")) {
          return okJson({
            messages: [
              {
                id: "m-sent-1",
                threadId: "thr-gmail-1",
                labelIds: ["SENT"],
                payload: { headers: [{ name: "Subject", value: "Re: Follow up" }, { name: "Date", value: "2026-12-26T09:00:00Z" }] },
              },
            ],
          });
        }
        if (href.includes("/messages?q=")) return okJson({ messages: [{ id: "m-sent-1" }] });
        if (href.includes("/messages/m-sent-1")) {
          return okJson({
            id: "m-sent-1",
            threadId: "thr-gmail-1",
            labelIds: ["SENT"],
            payload: { headers: [{ name: "Subject", value: "Re: Follow up" }, { name: "Date", value: "2026-12-26T09:00:00Z" }] },
          });
        }
        return okJson({});
      });

      await rig.approvals.requestApproval(
        {
          threadId: "thr-1",
          partnerId: "boss",
          toolName: "gmail_send",
          actionSummary: "gmail_send",
          payloadJson: rawJson,
          idempotencyKey: "idem-precheck-warn",
        },
        {
          unattended: true,
          proposal: { inputDigest: "dig-warn", rawInputJson: rawJson },
        },
      );
      expect(offeredCalls).toHaveLength(2);
      expect(offeredCalls[1]!.rawInputJson).toBe(rawJson);
      const warnPayload = JSON.parse(offeredCalls[1]!.payloadJson) as { precheckLevel?: string; precheckNote?: string };
      expect(warnPayload.precheckLevel).toBe("warn");
      expect(warnPayload.precheckNote).toContain("发现可能重复");
      expect(warnPayload.precheckNote).toContain("Re: Follow up");

      // 3) API failure -> fail-open warn note
      fakeGmail(() => new Response("upstream error", { status: 500 }));
      await rig.approvals.requestApproval(
        {
          threadId: "thr-1",
          partnerId: "boss",
          toolName: "gmail_send",
          actionSummary: "gmail_send",
          payloadJson: rawJson,
          idempotencyKey: "idem-precheck-err",
        },
        {
          unattended: true,
          proposal: { inputDigest: "dig-err", rawInputJson: rawJson },
        },
      );
      expect(offeredCalls).toHaveLength(3);
      const errPayload = JSON.parse(offeredCalls[2]!.payloadJson) as { precheckLevel?: string; precheckNote?: string };
      expect(errPayload.precheckLevel).toBe("warn");
      expect(errPayload.precheckNote).toContain("未能自动核查 Sent");
    } finally {
      rig.close();
    }
  });
});
