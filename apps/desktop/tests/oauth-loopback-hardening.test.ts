import { randomBytes } from "node:crypto";
import { request as httpRequest } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CredentialVault, type VaultKeyProtector } from "../src/main/storage/credentialVault";
import { OAuthLoopbackService, OAuthReAuthRequiredError } from "../src/main/storage/oauthLoopbackService";
import { VaultCredentialStore } from "../src/main/storage/vaultCredentialStore";

const AUTH = "https://accounts.example.com/authorize";
const TOKEN = "https://tokens.example.com/token";
const dirs: string[] = [];

const baseSpec = {
  authorizationEndpoint: AUTH,
  tokenEndpoint: TOKEN,
  clientId: "cid",
  scopes: ["mail.read"],
  timeoutMs: 5_000,
};

async function makeService(
  options: { fetchImpl?: typeof fetch; openExternalUrl?: (url: string) => Promise<void>; tokenRequestTimeoutMs?: number } = {},
): Promise<{ service: OAuthLoopbackService; store: VaultCredentialStore }> {
  const dir = mkdtempSync(join(tmpdir(), "jinn-oauth-"));
  dirs.push(dir);
  const protector: VaultKeyProtector = {
    async wrap(dek: Buffer): Promise<Buffer> {
      return Buffer.concat([randomBytes(12), dek]);
    },
    async unwrap(): Promise<Buffer> {
      throw new Error("not read back in this file");
    },
  };
  const vault = new CredentialVault(dir, protector);
  await vault.initialize({ createIfMissing: true, allowUserInteraction: false });
  const store = new VaultCredentialStore(dir, vault);
  const service = new OAuthLoopbackService(store, {
    openExternalUrl: async () => undefined,
    ...options,
  });
  return { service, store };
}

const spec = (slotKey: string, extra: Record<string, unknown> = {}) => ({ ...baseSpec, slotKey, ...extra });

/** The browser's part: asks for the page Google would redirect to. */
function callbackTo(redirectUri: string, query: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const url = new URL(`${redirectUri}${query}`);
    httpRequest(url, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode ?? 0));
    }).on("error", reject).end();
  });
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("OAuth loopback: what it refuses, what it bounds, how accounts are renamed", () => {
  it("refuses a token endpoint that is neither TLS nor this machine before any browser is opened", async () => {
    let opened = 0;
    const { service } = await makeService({ openExternalUrl: async () => void (opened += 1) });
    await expect(
      service.startLogin(spec("gmail:a", { tokenEndpoint: "http://tokens.example.com/token" })),
    ).rejects.toThrow(/令牌地址协议不安全/u);
    expect(opened).toBe(0);
    await expect(service.startLogin(spec("gmail:a", { tokenEndpoint: "not a url" }))).rejects.toThrow(/令牌地址无效/u);
  });

  it("closes the listener at once when the login is cancelled, and stores nothing", async () => {
    let redirectUri = "";
    const { service, store } = await makeService({
      openExternalUrl: async (url) => {
        redirectUri = new URL(url).searchParams.get("redirect_uri") ?? "";
      },
    });
    const controller = new AbortController();
    const login = service.startLogin(spec("gmail:a", { signal: controller.signal }));
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(redirectUri).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/oauth\/callback$/u);
    controller.abort(new Error(" stopped by the person"));
    await expect(login).rejects.toThrow(/stopped by the person/u);
    // A late callback has nowhere to land.
    await expect(callbackTo(redirectUri, "?code=late&state=x")).rejects.toThrow();
    expect(await store.read("gmail:a")).toBeUndefined();
  });

  it("fails a token exchange that never answers, in bounded time", async () => {
    const { service } = await makeService({
      tokenRequestTimeoutMs: 150,
      openExternalUrl: async (url) => {
        const parsed = new URL(url);
        void callbackTo(parsed.searchParams.get("redirect_uri") ?? "", `?code=c1&state=${parsed.searchParams.get("state")}`).catch(() => undefined);
      },
      fetchImpl: (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
        }),
    });
    const started = Date.now();
    await expect(service.startLogin(spec("gmail:a"))).rejects.toThrow(/令牌换取失败/u);
    expect(Date.now() - started).toBeLessThan(3_000);
  });

  it("moves an account to the slot of its own address, replacing the older grant found there", async () => {
    const { service, store } = await makeService();
    const older = { type: "oauth" as const, access: "old", refresh: "old-r", expires: Date.now() + 60_000 };
    const fresh = { type: "oauth" as const, access: "new", refresh: "new-r", expires: Date.now() + 60_000 };
    await store.modify("gmail:default", async () => fresh);
    await store.modify("gmail:me@example.com", async () => older);

    expect(await service.moveAccount("gmail:default", "gmail:me@example.com")).toBe(true);
    expect(await store.read("gmail:default")).toBeUndefined();
    // Reconnecting is what people do when the old grant stopped working: the one just consented to is what stays.
    expect((await store.read("gmail:me@example.com")) as { access?: string }).toMatchObject({ access: "new" });

    // Nothing under the old name: nothing moved, and what is elsewhere is left alone.
    expect(await service.moveAccount("gmail:none", "gmail:me@example.com")).toBe(false);
    expect((await store.read("gmail:me@example.com")) as { access?: string }).toMatchObject({ access: "new" });
  });

  it("does not hand back the token the service just refused when it cannot refresh", async () => {
    const { service, store } = await makeService();
    await store.modify("gmail:a", async () => ({ type: "oauth", access: "refused", refresh: "", expires: Date.now() + 60_000 }));
    expect(await service.getValidAccessToken("gmail:a")).toBe("refused");
    await expect(service.getValidAccessToken("gmail:a", undefined, { forceRefresh: true })).rejects.toBeInstanceOf(OAuthReAuthRequiredError);
    expect((await service.listAccounts("gmail:")).map((a) => a.slotKey)).toEqual(["gmail:a"]);
  });
});
