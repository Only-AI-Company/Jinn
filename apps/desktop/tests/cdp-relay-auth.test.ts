import { request as httpRequest } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";

// Electron is not running under the unit runner; the relay only reads the app's user agent here.
vi.mock("electron", () => ({
  app: { userAgentFallback: "Jinn/2.0.0 Electron/45.6.1 Chrome/146.0.0.0", isPackaged: false, getVersion: () => "2.0.0" },
  session: { defaultSession: { setUserAgent: () => undefined } },
  BrowserWindow: class {},
}));

import { ElectronCdpRelay} from "../src/main/browser/electronCdpRelay";

function get(url: string, headers: Record<string, string> = {}): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const req = httpRequest({ hostname: parsed.hostname, port: parsed.port, path: `${parsed.pathname}${parsed.search}`, headers }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => { body += chunk; });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

function rawSocket(port: number, path: string, extraHeaders: string[]): Promise<{ statusLine: string | null }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ hostname: "127.0.0.1", port, path, headers: Object.fromEntries(extraHeaders.map((line) => { const i = line.indexOf(":"); return [line.slice(0, i).trim().toLowerCase(), line.slice(i + 1).trim()]; })) });
    req.on("response", (res) => { res.resume(); resolve({ statusLine: `HTTP ${res.statusCode}` }); });
    req.on("upgrade", (res) => { res.socket.destroy(); resolve({ statusLine: `HTTP ${res.statusCode} (upgrade)` }); });
    req.on("error", () => resolve({ statusLine: null }));
    req.end();
  });
}

let relay: ElectronCdpRelay | null = null;

afterEach(async () => {
  await relay?.close();
  relay = null;
});

function makeRelay(): ElectronCdpRelay {
  relay = new ElectronCdpRelay({
    viewHost: { listTabsForProfile: () => [], listTabs: () => [] },
    getActiveProfileId: () => "profile-a",
    createTabForProfile: async () => {
      throw new Error("not used here");
    },
    activateTab: () => undefined,
    closeTab: () => false,
  } as never);
  return relay;
}

describe("CDP relay: only the launch that opened it can drive the browser", () => {
  it("answers the endpoint it hands out, and refuses the same routes without the secret", async () => {
    const relay = makeRelay();
    const root = await relay.start();
    expect(root).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/t\/[0-9a-f]{48}$/u);

    const version = await get(`${root}/json/version`);
    expect(version.status).toBe(200);
    expect(JSON.parse(version.body).webSocketDebuggerUrl).toContain("/t/");

    const port = Number(new URL(root).port);
    expect((await get(`http://127.0.0.1:${port}/json/version`)).status).toBe(403);
    expect((await get(`http://127.0.0.1:${port}/json/list`)).status).toBe(403);
    expect((await get(`http://127.0.0.1:${port}/t/${"0".repeat(48)}/json/list`)).status).toBe(403);
  });

  it("refuses a request that names an origin, however it got the secret", async () => {
    const relay = makeRelay();
    const root = await relay.start();
    const port = Number(new URL(root).port);
    const tokenPath = new URL(root).pathname;

    // A page's WebSocket to the relay: an Origin header and an upgrade request.
    const upgrade = await rawSocket(port, `${tokenPath}/p/profile-a/devtools/browser`, [
      "Origin: https://evil.example",
      "Connection: Upgrade",
      "Upgrade: websocket",
      "Sec-WebSocket-Version: 13",
      "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
    ]);
    expect(upgrade.statusLine).toBeNull();
  });

  it("lists only the active identity's tabs when the route names no identity", async () => {
    const listed: string[] = [];
    relay = new ElectronCdpRelay({
      viewHost: {
        listTabsForProfile: (profileId: string) => { listed.push(profileId); return []; },
        listTabs: () => { throw new Error("every identity's tabs must not be listed"); },
      },
      getActiveProfileId: () => "profile-a",
      createTabForProfile: async () => { throw new Error("not used here"); },
      activateTab: () => undefined,
      closeTab: () => false,
    } as never);
    const root = await relay.start();
    expect((await get(`${root}/json/list`)).status).toBe(200);
    expect(listed).toEqual(["profile-a"]);
  });
});
