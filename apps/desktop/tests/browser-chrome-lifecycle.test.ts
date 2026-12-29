import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({
  app: { userAgentFallback: "Jinn/2.0.0 Electron/45.6.1 Chrome/146.0.0.0", isPackaged: false, getVersion: () => "2.0.0" },
  session: {
    defaultSession: { setUserAgent: () => undefined },
    fromPartition: () => ({
      setUserAgent: () => undefined,
      setPermissionCheckHandler: () => undefined,
      setPermissionRequestHandler: () => undefined,
      on: () => undefined,
      clearStorageData: async () => undefined,
      clearCache: async () => undefined,
      flushStorageData: async () => undefined,
    }),
  },
  BrowserWindow: class {},
  WebContentsView: class {},
  shell: { openExternal: async () => "" },
}));

import { DualProfileBrowserManager } from "../src/main/browser/browserManager";
import { BrowserIdentityStore } from "../src/main/browser/browserIdentityStore";
import type { BrowserIdentitySnapshot } from "../src/shared/browser";
import { expectLog } from "./helpers/strictLogs";

/** A fake Chrome binary with just enough CDP surface to exercise the runtime's process lifecycle. */
const FAKE_CHROME = `#!/usr/bin/env node
const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const userDataArg = args.find((arg) => arg.startsWith('--user-data-dir='));
const profileDir = userDataArg ? userDataArg.slice('--user-data-dir='.length) : '';
fs.mkdirSync(profileDir, { recursive: true });
const headless = args.includes('--headless=new');
const argsFile = path.join(profileDir, headless ? 'headless-args.json' : 'login-args.json');
fs.writeFileSync(argsFile + '.tmp', JSON.stringify(args));
fs.renameSync(argsFile + '.tmp', argsFile);
if (headless) {
  let pageUrl = 'about:blank';
  let pageTitle = 'New Tab';
  let historyEntries = [{ id: 1, url: 'about:blank' }];
  let currentIndex = 0;
  const sendFrame = (socket, text) => {
    const payload = Buffer.from(text);
    let header;
    if (payload.length < 126) {
      header = Buffer.from([0x81, payload.length]);
    } else if (payload.length < 65536) {
      header = Buffer.alloc(4); header[0] = 0x81; header[1] = 126; header.writeUInt16BE(payload.length, 2);
    } else {
      header = Buffer.alloc(10); header[0] = 0x81; header[1] = 127; header.writeBigUInt64BE(BigInt(payload.length), 2);
    }
    socket.write(Buffer.concat([header, payload]));
  };
  const onUpgrade = (req, socket) => {
    if (!req.url || !req.url.startsWith('/devtools/')) { socket.destroy(); return; }
    const accept = crypto.createHash('sha1')
      .update(String(req.headers['sec-websocket-key'] || '') + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
      .digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Accept: ' + accept + '\\r\\n\\r\\n');
    let buffered = Buffer.alloc(0);
    const handleText = (text) => {
      let msg;
      try { msg = JSON.parse(text); } catch { return; }
      if (!msg || msg.id === undefined) return;
      let result = {};
      if (msg.method === 'Page.navigate') {
        const nextUrl = msg.params && msg.params.url ? String(msg.params.url) : pageUrl;
        pageUrl = nextUrl; pageTitle = nextUrl;
        if (historyEntries[currentIndex] && historyEntries[currentIndex].url !== nextUrl) {
          historyEntries = historyEntries.slice(0, currentIndex + 1);
          historyEntries.push({ id: historyEntries.length + 1, url: nextUrl });
          currentIndex = historyEntries.length - 1;
        }
        result = { frameId: 'fake-frame', loaderId: 'fake-loader' };
      } else if (msg.method === 'Page.getNavigationHistory') {
        result = { currentIndex, entries: historyEntries };
      } else if (msg.method === 'Page.navigateToHistoryEntry') {
        const idx = historyEntries.findIndex((entry) => entry.id === (msg.params && msg.params.entryId));
        if (idx >= 0) { currentIndex = idx; pageUrl = historyEntries[idx].url; pageTitle = pageUrl; }
      } else if (msg.method === 'Browser.setDownloadBehavior') {
        result = {};
      } else if (msg.method === 'Target.createTarget') {
        result = { targetId: 'fake-target' };
      } else if (msg.method === 'Target.closeTarget') {
        result = { success: true };
      }
      sendFrame(socket, JSON.stringify({ id: msg.id, result }));
    };
    socket.on('data', (chunk) => {
      buffered = Buffer.concat([buffered, chunk]);
      while (buffered.length >= 2) {
        const opcode = buffered[0] & 0x0f;
        const masked = (buffered[1] & 0x80) !== 0;
        let len = buffered[1] & 0x7f;
        let offset = 2;
        if (len === 126) {
          if (buffered.length < 4) return;
          len = buffered.readUInt16BE(2); offset = 4;
        } else if (len === 127) {
          if (buffered.length < 10) return;
          const big = buffered.readBigUInt64BE(2);
          if (big > 1048576n) { socket.destroy(); return; }
          len = Number(big); offset = 10;
        }
        const maskLen = masked ? 4 : 0;
        if (buffered.length < offset + maskLen + len) return;
        let payload = buffered.subarray(offset + maskLen, offset + maskLen + len);
        if (masked) {
          const mask = buffered.subarray(offset, offset + 4);
          payload = Buffer.from(payload.map((byte, index) => byte ^ mask[index % 4]));
        }
        buffered = buffered.subarray(offset + maskLen + len);
        if (opcode === 8) { socket.end(); return; }
        if (opcode === 1) handleText(payload.toString('utf8'));
      }
    });
    socket.on('error', () => undefined);
  };
  const server = http.createServer((req, res) => {
    const port = server.address().port;
    if (req.url === '/json/version') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ Browser: 'Chrome/159.0.0.0', webSocketDebuggerUrl: 'ws://127.0.0.1:' + port + '/devtools/browser/fake' }));
      return;
    }
    if (req.url === '/json/list') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify([{ id: 'fake-target', type: 'page', title: pageTitle, url: pageUrl, webSocketDebuggerUrl: 'ws://127.0.0.1:' + port + '/devtools/page/fake-target' }]));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  server.on('upgrade', onUpgrade);
  server.listen(0, '127.0.0.1', () => {
    const port = server.address().port;
    fs.writeFileSync(path.join(profileDir, 'DevToolsActivePort'), port + '\\n/devtools/browser/fake-' + process.pid);
  });
  process.on('SIGTERM', () => { server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 100); });
} else {
  process.on('SIGTERM', () => process.exit(0));
}
setInterval(() => {}, 1000);
`;

const roots: string[] = [];
const managers: DualProfileBrowserManager[] = [];

function makeFakeChrome(): string {
  const root = mkdtempSync(join(tmpdir(), "jinn-chrome-life-fake-"));
  roots.push(root);
  const binary = join(root, "fake-chrome");
  writeFileSync(binary, FAKE_CHROME, { mode: 0o755 });
  chmodSync(binary, 0o755);
  return binary;
}

function profileDirFor(userDataDir: string, identityId: string): string {
  return join(userDataDir, "jinn", "chrome-profiles", identityId);
}

function processCommands(profileDir: string): string[] {
  const listing = execFileSync("ps", ["-axo", "pid=,command="], { encoding: "utf8" });
  return listing.split("\n").map((line) => line.trim()).filter((line) => line.includes(`--user-data-dir=${profileDir}`));
}

function processPid(line: string | undefined): number {
  const pid = Number(/^\s*(\d+)/u.exec(line ?? "")?.[1]);
  if (!Number.isInteger(pid) || pid <= 0) throw new Error(`No pid in process line: ${line ?? "(none)"}`);
  return pid;
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 8_000, label = "condition"): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function readArgs(profileDir: string, kind: "headless" | "login"): readonly string[] {
  return JSON.parse(readFileSync(join(profileDir, `${kind}-args.json`), "utf8")) as string[];
}

async function makeManager(): Promise<{
  manager: DualProfileBrowserManager;
  userDataDir: string;
  identityStore: BrowserIdentityStore;
  chromePath: string;
}> {
  const userDataDir = mkdtempSync(join(tmpdir(), "jinn-chrome-life-data-"));
  roots.push(userDataDir);
  const identityStore = new BrowserIdentityStore(userDataDir);
  const chromePath = makeFakeChrome();
  const manager = new DualProfileBrowserManager(
    identityStore,
    join(userDataDir, "jinn"),
    undefined,
    { runtime: "chrome-profile", chromePath },
  );
  managers.push(manager);
  await manager.reconcileOnStartup();
  return { manager, userDataDir, identityStore, chromePath };
}

beforeEach(() => {
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const manager of managers.splice(0).reverse()) await manager.dispose().catch(() => undefined);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("DualProfileBrowserManager with chrome-profile runtime", () => {
  it("routes a handoff through the dedicated login window and back to headless Chrome on complete, stop, and decline", async () => {
    const { manager, userDataDir } = await makeManager();
    const profileDir = profileDirFor(userDataDir, "default");

    await manager.openTab("tab-a", "default");
    await waitFor(() => manager.getLiveState().browserRuntimeState === "headless", 8_000, "headless start");
    expect(readArgs(profileDir, "headless")).toContain("--remote-debugging-port=0");
    expect(manager.getLiveState().tabs["tab-a"]).toBeDefined();
    expect(manager.getLiveState().cdpEndpoint).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/u);

    let completedResult: unknown = null;
    const completed = manager
      .requestHandoff("tab-a", "thread-complete", "请登录后继续")
      .then((outcome) => { completedResult = outcome; return outcome; });
    await waitFor(
      () => {
        const live = manager.getLiveState();
        return live.agentStatus?.mode === "handoff" && live.browserRuntimeState === "login_window";
      },
      8_000,
      "login window handoff",
    );
    await waitFor(() => existsSync(join(profileDir, "login-args.json")), 8_000, "login args");
    const loginArgs = readArgs(profileDir, "login");
    expect(loginArgs.some((arg) => arg.startsWith("--remote-debugging-port"))).toBe(false);
    expect(loginArgs).toContain(`--user-data-dir=${profileDir}`);
    expect(manager.getLiveState().cdpEndpoint).toBeNull();
    expect(processCommands(profileDir).every((line) => !line.includes("--headless=new"))).toBe(true);

    expect(await manager.handBack("default")).toBe(true);
    await completed;
    expect(completedResult).toMatchObject({ resumed: true });
    await waitFor(() => manager.getLiveState().browserRuntimeState === "headless" && manager.getLiveState().agentStatus?.mode === "idle", 8_000, "headless after handoff");
    expect(manager.getLiveState().cdpEndpoint).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/u);
    expect(processCommands(profileDir).some((line) => line.includes("--headless=new"))).toBe(true);

    // Stop/steer or a dropped turn ends the wait and closes the login window without relaunching headless.
    const aborter = new AbortController();
    const aborted = manager.requestHandoff("tab-a", "thread-stop", "请验证", aborter.signal);
    await waitFor(() => manager.getLiveState().browserRuntimeState === "login_window", 8_000, "second login window");
    aborter.abort();
    expect(await aborted).toMatchObject({ resumed: false });
    await waitFor(
      () => manager.getLiveState().agentStatus?.mode === "idle" && processCommands(profileDir).length === 0,
      8_000,
      "cleanup after abort",
    );
    expect(manager.getLiveState().browserRuntimeState).toBe("idle");

    // Decline closes the login window and leaves no Chrome process behind.
    await manager.openTab("tab-b", "default");
    await waitFor(() => manager.getLiveState().browserRuntimeState === "headless", 8_000, "headless before decline");
    const declinedWait = manager.requestHandoff("tab-b", "thread-decline", "请登录");
    await waitFor(() => manager.getLiveState().browserRuntimeState === "login_window", 8_000, "third login window");
    expect(manager.declineHandoff("thread-decline")).toBe(true);
    expect(await declinedWait).toMatchObject({ resumed: false, declinedByUser: true });
    await waitFor(
      () => manager.getLiveState().agentStatus?.mode === "idle" && processCommands(profileDir).length === 0,
      8_000,
      "cleanup after decline",
    );
    expect(manager.getLiveState().browserRuntimeState).toBe("idle");
  }, 60_000);

  it("login restarts headless Chrome but ordinary takeover preserves the same process", async () => {
    const { manager, userDataDir } = await makeManager();
    const profileDir = profileDirFor(userDataDir, "default");

    await manager.loginIdentity("default", "https://example.com/login");
    const afterLogin = manager.getLiveState();
    expect(afterLogin.agentStatus?.mode).toBe("user_control");
    expect(afterLogin.browserRuntimeState).toBe("user_control");
    expect(afterLogin.cdpEndpoint).toBeNull();
    await waitFor(() => existsSync(join(profileDir, "login-args.json")), 8_000, "login window for loginIdentity");
    expect(readArgs(profileDir, "login")).toContain("https://example.com/login");
    expect(readArgs(profileDir, "login").some((arg) => arg.startsWith("--remote-debugging-port"))).toBe(false);

    expect(await manager.handBack("default")).toBe(true);
    await waitFor(() => manager.getLiveState().browserRuntimeState === "headless" && manager.getLiveState().agentStatus?.mode === "idle", 8_000, "headless after login");
    expect(processCommands(profileDir).some((line) => line.includes("--headless=new"))).toBe(true);
    expect(manager.getIdentitySnapshot().profiles.find((p) => p.id === "default")?.signedInDomains).toContain("example.com");

    const endpoint = manager.getLiveState().cdpEndpoint;
    const pidBefore = processPid(processCommands(profileDir)[0]);
    const tabId = Object.values(manager.getLiveState().tabs).find((t) => t.profileId === "default")!.tabId;
    await expect(manager.sendManualInput("default", tabId, { type: "text", text: "blocked" })).rejects.toThrow("请先接管");
    await manager.takeOver(tabId, "我来检查一下");
    expect(manager.getLiveState().agentStatus?.mode).toBe("user_control");
    expect(manager.getLiveState().inlineControlProfiles).toEqual(["default"]);
    expect(manager.getLiveState().cdpEndpoint).toBe(endpoint);
    expect(processPid(processCommands(profileDir)[0])).toBe(pidBefore);
    await expect(manager.sendManualInput("anonymous", tabId, { type: "text", text: "blocked" })).rejects.toThrow();
    expect(await manager.handBack("default")).toBe(true);
    expect(manager.getLiveState().inlineControlProfiles).toEqual([]);
    expect(manager.getLiveState().cdpEndpoint).toBe(endpoint);
    expect(processPid(processCommands(profileDir)[0])).toBe(pidBefore);
    await expect(manager.sendManualInput("default", tabId, { type: "text", text: "blocked" })).rejects.toThrow("请先接管");
    await waitFor(() => manager.getLiveState().browserRuntimeState === "headless" && manager.getLiveState().agentStatus?.mode === "idle", 8_000, "headless after takeover");
  }, 60_000);

  it("reports an unexpected Chrome exit, clears stale tabs, and restarts the same identity on the next call", async () => {
    const { manager, userDataDir } = await makeManager();
    const profileDir = profileDirFor(userDataDir, "default");
    await manager.openTab("tab-crash", "default");
    await waitFor(() => manager.getLiveState().browserRuntimeState === "headless", 8_000, "headless before crash");
    const [line] = processCommands(profileDir);
    const pid = Number(/^\s*(\d+)/u.exec(line ?? "")?.[1]);
    expect(pid).toBeGreaterThan(0);
    expectLog("[Jinn Browser] Unexpected Chrome exit");
    process.kill(pid, "SIGKILL");
    await waitFor(
      () => manager.getLiveState().lastError?.includes("意外退出") === true && manager.getLiveState().browserRuntimeState === "idle",
      8_000,
      "unexpected exit reported",
    );
    expect(manager.getLiveState().lastError).toContain("signal=SIGKILL");
    expect(manager.getLiveState().tabs["tab-crash"]).toBeUndefined();
    expect(await manager.getPreview("default", "tab-crash")).toBeNull();
    await manager.openTab("tab-recovered", "default");
    await waitFor(() => manager.getLiveState().browserRuntimeState === "headless", 8_000, "relaunched headless");
    expect(manager.getLiveState().tabs["tab-recovered"]).toBeDefined();
    expect(manager.getLiveState().lastError).toBeNull();
  }, 60_000);

  it("keeps anonymous ownership across a clean unexpected exit and a new run", async () => {
    const { manager, identityStore, userDataDir } = await makeManager();
    identityStore.upsertSite({ name: "Private", url: "https://example.com/", profileId: "default", purpose: "private account" });
    await manager.switchIdentity("anonymous", undefined, "anon-thread");
    await manager.endAgentRun("anon-thread");
    const root = join(userDataDir, "jinn", "chrome-profiles-tmp");
    const dir = join(root, readdirSync(root).find((name) => name.startsWith("anonymous-"))!);
    const pid = processPid(processCommands(dir)[0]);
    expectLog("[Jinn Browser] Unexpected Chrome exit");
    process.kill(pid, "SIGTERM");
    await waitFor(() => manager.getLiveState().lastError?.includes("exitCode=0") === true, 8_000, "clean unexpected exit");
    const recovered = await manager.switchIdentity(undefined, "https://example.com/", "anon-thread");
    expect(recovered.profileId).toBe("anonymous");
    expect(processPid(processCommands(dir)[0])).not.toBe(pid);
    expect(identityStore.getThreadProfile("anon-thread")).toBe("anonymous");
    const explicitlyChanged = await manager.switchIdentity("default", undefined, "anon-thread");
    expect(explicitlyChanged.profileId).toBe("default");
  }, 60_000);

  it("keeps identities isolated, keeps anonymous profiles out of the persistent tree, and removes them on stopAll", async () => {
    const { manager, userDataDir, identityStore } = await makeManager();
    const snapshot = identityStore.upsertProfile({ name: "工作", mode: "isolated-partition" }) as BrowserIdentitySnapshot;
    const workId = snapshot.profiles.find((profile) => profile.name === "工作")?.id;
    expect(workId).toBeTruthy();
    if (!workId) return;

    await manager.openTab("tab-work", workId);
    await manager.openTab("tab-anon", "anonymous");
    const workDir = profileDirFor(userDataDir, workId);
    const anonymousDir = join(userDataDir, "jinn", "chrome-profiles", "anonymous");
    const tmpRoot = join(userDataDir, "jinn", "chrome-profiles-tmp");
    expect(existsSync(join(workDir, "headless-args.json"))).toBe(true);
    expect(existsSync(join(workDir, "DevToolsActivePort"))).toBe(true);
    expect(existsSync(anonymousDir)).toBe(false);
    expect(existsSync(tmpRoot)).toBe(true);

    await manager.stopAllProfiles();
    await waitFor(() => !existsSync(tmpRoot), 4_000, "anonymous temp profiles removed");
    expect(existsSync(anonymousDir)).toBe(false);
    expect(existsSync(workDir)).toBe(true);
    expect(processCommands(workDir).length).toBe(0);

    await manager.deleteProfile(workId);
    expect(existsSync(workDir)).toBe(false);
  }, 60_000);

  it("does not keep another identity's activeTabId on switchIdentity and serializes concurrent handBack", async () => {
    const { manager, identityStore } = await makeManager();
    const snapshot = identityStore.upsertProfile({ name: "副号", mode: "isolated-partition" }) as BrowserIdentitySnapshot;
    const altId = snapshot.profiles.find((profile) => profile.name === "副号")?.id;
    expect(altId).toBeTruthy();
    if (!altId) return;

    await manager.openTab("tab-default", "default");
    expect(manager.getLiveState().activeTabId).toBe("tab-default");

    await manager.switchIdentity(altId);
    const afterSwitch = manager.getLiveState();
    expect(afterSwitch.activeProfileId).toBe(altId);
    expect(afterSwitch.activeTabId).not.toBe("tab-default");
    if (afterSwitch.activeTabId) {
      expect(afterSwitch.tabs[afterSwitch.activeTabId]?.profileId).toBe(altId);
    }

    const handoff = manager.requestHandoff(altId, "thread-concurrent-handback", "请登录副号");
    await waitFor(
      () => manager.getLiveState().agentStatus?.mode === "handoff" && manager.getLiveState().browserRuntimeState === "login_window",
      8_000,
      "alt login window",
    );
    const [first, second] = await Promise.all([manager.handBack(altId), manager.handBack(altId)]);
    expect(first).toBe(true);
    expect(typeof second).toBe("boolean");
    expect(await handoff).toMatchObject({ resumed: true });
    expect(manager.getLiveState().browserRuntimeState).toBe("headless");
    expect(manager.getLiveState().agentStatus?.mode).toBe("idle");
  }, 60_000);

  it("preserves handoff gate when loginIdentity reopens the window and rolls back controlGate on failed login launch", async () => {
    const { manager } = await makeManager();
    await manager.openTab("tab-h", "default");
    const handoff = manager.requestHandoff("tab-h", "thread-reopen", "请完成登录");
    await waitFor(
      () => manager.getLiveState().agentStatus?.mode === "handoff" && manager.getLiveState().browserRuntimeState === "login_window",
      8_000,
      "handoff login window",
    );

    // Reopening the login window during an active handoff must keep mode === "handoff" so decline still releases the gate.
    await manager.loginIdentity("default");
    expect(manager.getLiveState().agentStatus?.mode).toBe("handoff");
    expect(manager.declineHandoff("thread-reopen")).toBe(true);
    expect(await handoff).toMatchObject({ resumed: false, declinedByUser: true });
    await waitFor(() => manager.getLiveState().agentStatus?.mode === "idle", 8_000, "gate idle after decline");

    // Failed login launch (missing Chrome binary) must not leave controlGate stuck in user_control.
    const brokenUserData = mkdtempSync(join(tmpdir(), "jinn-chrome-broken-"));
    roots.push(brokenUserData);
    const brokenStore = new BrowserIdentityStore(brokenUserData);
    const brokenManager = new DualProfileBrowserManager(
      brokenStore,
      join(brokenUserData, "jinn"),
      undefined,
      { runtime: "chrome-profile", chromePath: join(brokenUserData, "does-not-exist-chrome") },
    );
    managers.push(brokenManager);
    await expect(brokenManager.loginIdentity("default")).rejects.toThrow(/找不到/u);
    expect(brokenManager.getLiveState().agentStatus?.mode).toBe("idle");
  }, 60_000);

  it("releases control when the user closes the login window directly (manual login and handoff)", async () => {
    const { manager, userDataDir } = await makeManager();
    const profileDir = profileDirFor(userDataDir, "default");

    await manager.loginIdentity("default", "https://example.com/login");
    await waitFor(() => manager.getLiveState().agentStatus?.mode === "user_control" && processCommands(profileDir).length === 1, 8_000, "manual login window");
    process.kill(processPid(processCommands(profileDir)[0]), "SIGKILL");
    await waitFor(
      () => manager.getLiveState().agentStatus?.mode === "idle" && manager.getLiveState().browserRuntimeState === "idle" && processCommands(profileDir).length === 0,
      8_000,
      "manual login close releases control",
    );
    expect(manager.getLiveState().runtimeProfiles?.default).toBe("idle");

    const pending = manager.requestHandoff("default", "thread-close-window", "请登录");
    await waitFor(
      () => manager.getLiveState().agentStatus?.mode === "handoff" && processCommands(profileDir).length === 1,
      8_000,
      "handoff login window before close",
    );
    process.kill(processPid(processCommands(profileDir)[0]), "SIGKILL");
    expect(await pending).toMatchObject({ resumed: false, declinedByUser: true });
    await waitFor(
      () => manager.getLiveState().agentStatus?.mode === "idle" && manager.getLiveState().browserRuntimeState === "idle",
      8_000,
      "handoff close releases control",
    );
    expect(manager.getLiveState().pendingHandoffProfiles).toEqual([]);
  }, 60_000);

  it("never lets takeOver kill an active handoff login window or downgrade the gate", async () => {
    const { manager, userDataDir } = await makeManager();
    const profileDir = profileDirFor(userDataDir, "default");
    const pending = manager.requestHandoff("default", "thread-handoff-takeover", "请登录");
    let pidBefore: number | undefined;
    await waitFor(
      () => {
        if (manager.getLiveState().agentStatus?.mode !== "handoff") return false;
        // The handoff gate may be set before the old headless process exits.
        // Capture the actual login process from the same snapshot that proves readiness.
        const commands = processCommands(profileDir);
        if (commands.length !== 1 || commands[0]!.includes("--headless=new")) return false;
        if (!existsSync(join(profileDir, "login-args.json"))) return false;
        pidBefore = processPid(commands[0]);
        return true;
      },
      8_000,
      "handoff login window",
    );
    expect(pidBefore).toBeDefined();
    await manager.takeOver("default");
    expect(manager.getLiveState().agentStatus?.mode).toBe("handoff");
    const afterTakeover = processCommands(profileDir);
    expect(afterTakeover.length).toBe(1);
    expect(processPid(afterTakeover[0])).toBe(pidBefore);

    expect(manager.declineHandoff("thread-handoff-takeover")).toBe(true);
    expect(await pending).toMatchObject({ resumed: false, declinedByUser: true });
    await waitFor(
      () => manager.getLiveState().agentStatus?.mode === "idle" && processCommands(profileDir).length === 0,
      8_000,
      "gate and window released after decline",
    );
  }, 60_000);

  it("keeps another identity's pending handoff when a different identity hands back, and keeps a replacement handoff intact", async () => {
    const { manager, identityStore, userDataDir } = await makeManager();
    const snapshot = identityStore.upsertProfile({ name: "副号", mode: "isolated-partition" }) as BrowserIdentitySnapshot;
    const altId = snapshot.profiles.find((profile) => profile.name === "副号")?.id;
    expect(altId).toBeTruthy();
    if (!altId) return;
    const defaultDir = profileDirFor(userDataDir, "default");

    await manager.openTab("tab-default", "default");
    await manager.openTab("tab-alt", altId);
    const handoff = manager.requestHandoff("tab-default", "thread-cross", "请登录默认");
    await waitFor(() => manager.getLiveState().agentStatus?.mode === "handoff", 8_000, "default handoff");
    expect(await manager.handBack(altId)).toBe(false);
    expect(manager.getLiveState().agentStatus?.mode).toBe("handoff");
    expect(manager.getLiveState().pendingHandoffProfiles).toContain("default");
    expect(processCommands(defaultDir).length).toBe(1);

    // Replacing the same identity's handoff must not let the old caller close the new login window/gate.
    const replacement = manager.requestHandoff("default", "thread-cross-2", "请重新登录默认");
    expect(await handoff).toMatchObject({ resumed: false });
    expect(manager.getLiveState().agentStatus?.mode).toBe("handoff");
    expect(manager.getLiveState().pendingHandoffProfiles).toContain("default");
    await waitFor(() => processCommands(defaultDir).length === 1, 8_000, "replacement login window");
    expect(await manager.handBack("default")).toBe(true);
    expect(await replacement).toMatchObject({ resumed: true });
    await waitFor(
      () => manager.getLiveState().agentStatus?.mode === "idle" && manager.getLiveState().browserRuntimeState === "headless",
      8_000,
      "headless after replacement handoff",
    );
  }, 60_000);

  it("keeps control and reports the error when headless Chrome cannot restart after handing back", async () => {
    const { manager, userDataDir, chromePath } = await makeManager();
    const profileDir = profileDirFor(userDataDir, "default");
    await manager.loginIdentity("default", "https://example.com/login");
    await waitFor(
      () => manager.getLiveState().agentStatus?.mode === "user_control" && processCommands(profileDir).length === 1,
      8_000,
      "login window before failed restart",
    );
    rmSync(chromePath, { force: true });

    await expect(manager.handBack("default")).rejects.toThrow(/找不到|启动|Chrome/u);
    const live = manager.getLiveState();
    expect(live.agentStatus?.mode).toBe("user_control");
    expect(live.runtimeProfiles?.default).toBe("user_control");
    expect(live.lastError).toBeTruthy();
    expect(processCommands(profileDir).length).toBe(0);
  }, 60_000);
});
