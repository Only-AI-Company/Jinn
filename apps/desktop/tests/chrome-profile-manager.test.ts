import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ChromeProfileManager } from "../src/main/browser/chromeProfileManager";
import { ChromeProfileError } from "../src/main/browser/chromePath";

const FAKE_CHROME = `#!/usr/bin/env node
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const userDataArg = args.find((arg) => arg.startsWith('--user-data-dir='));
const profileDir = userDataArg ? userDataArg.slice('--user-data-dir='.length) : '';
fs.mkdirSync(profileDir, { recursive: true });
// Publish a complete fixture receipt atomically; existence alone must not expose a partial JSON write.
const argsFile = path.join(profileDir, 'spawn-args.json');
fs.writeFileSync(argsFile + '.tmp', JSON.stringify(args));
fs.renameSync(argsFile + '.tmp', argsFile);
const headless = args.includes('--headless=new');
if (headless) {
  const server = http.createServer((req, res) => {
    if (req.url === '/json/version') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ Browser: 'Chrome/159.0.0.0' }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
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

const dirs: string[] = [];
const managers: ChromeProfileManager[] = [];

function makeChrome(): string {
  const root = mkdtempSync(join(tmpdir(), "jinn-chrome-fake-"));
  dirs.push(root);
  const binary = join(root, "fake-chrome");
  writeFileSync(binary, FAKE_CHROME, { mode: 0o755 });
  chmodSync(binary, 0o755);
  return binary;
}

function makeManager(chromePath: string): { manager: ChromeProfileManager; userDataDir: string } {
  const userDataDir = mkdtempSync(join(tmpdir(), "jinn-chrome-userdata-"));
  dirs.push(userDataDir);
  const manager = new ChromeProfileManager({ userDataDir, chromePath });
  managers.push(manager);
  return { manager, userDataDir };
}

function spawnedArgs(profileDir: string): readonly string[] {
  return JSON.parse(readFileSync(join(profileDir, "spawn-args.json"), "utf8")) as string[];
}

async function waitForSpawnedArgs(profileDir: string): Promise<readonly string[]> {
  const file = join(profileDir, "spawn-args.json");
  for (let i = 0; i < 100 && !existsSync(file); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return spawnedArgs(profileDir);
}

afterEach(async () => {
  for (const manager of managers.splice(0)) await manager.disposeAll().catch(() => undefined);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("ChromeProfileManager", () => {
  it("creates deterministic per-identity profile dirs and rejects unsafe ids", () => {
    const { manager, userDataDir } = makeManager(makeChrome());
    const personal = manager.ensureProfileDir("personal");
    const work = manager.ensureProfileDir("work");
    expect(personal).toBe(join(userDataDir, "jinn", "chrome-profiles", "personal"));
    expect(work).toBe(join(userDataDir, "jinn", "chrome-profiles", "work"));
    expect(existsSync(personal)).toBe(true);
    expect(() => manager.ensureProfileDir("../escape")).toThrowError(ChromeProfileError);
  });

  it("launches headless Chrome once per identity, reads DevToolsActivePort, and stops it cleanly", async () => {
    const { manager, userDataDir } = makeManager(makeChrome());
    const first = await manager.launchHeadless("personal");
    expect(first.cdpHttpUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/u);
    expect(manager.isRunning("personal")).toBe(true);
    expect(manager.currentMode("personal")).toBe("headless");
    expect(manager.getCdpHttpUrl("personal")).toBe(first.cdpHttpUrl);
    const profileDir = join(userDataDir, "jinn", "chrome-profiles", "personal");
    const args = spawnedArgs(profileDir);
    expect(args).toContain("--headless=new");
    expect(args).toContain("--remote-debugging-port=0");
    expect(args).toContain(`--user-data-dir=${profileDir}`);
    expect(args).toContain("--no-first-run");
    expect(args).toContain("--no-default-browser-check");
    expect(args).toContain("about:blank");

    const second = await manager.launchHeadless("personal");
    expect(second.pid).toBe(first.pid);
    await expect(manager.launchLoginWindow("personal")).rejects.toMatchObject({ code: "profile_locked" });

    const other = await manager.launchHeadless("work");
    expect(other.pid).not.toBe(first.pid);
    expect(other.cdpHttpUrl).not.toBe(first.cdpHttpUrl);

    await manager.stop("personal");
    expect(manager.isRunning("personal")).toBe(false);
    expect(manager.currentMode("personal")).toBe("idle");
    expect(existsSync(join(profileDir, "DevToolsActivePort"))).toBe(false);
    expect(manager.isRunning("work")).toBe(true);
  });

  it("clears a stale DevToolsActivePort before starting headless Chrome", async () => {
    const { manager, userDataDir } = makeManager(makeChrome());
    const profileDir = manager.ensureProfileDir("stale");
    writeFileSync(join(profileDir, "DevToolsActivePort"), "1\n/devtools/browser/stale");
    const launched = await manager.launchHeadless("stale");
    expect(launched.cdpHttpUrl).not.toBe("http://127.0.0.1:1");
    expect(readFileSync(join(profileDir, "DevToolsActivePort"), "utf8")).toMatch(/^\d+/u);
    expect(profileDir.startsWith(userDataDir)).toBe(true);
  });

  it("opens a login window without remote debugging, mutually exclusive with headless", async () => {
    const { manager, userDataDir } = makeManager(makeChrome());
    const login = await manager.launchLoginWindow("personal", "https://example.com/login");
    expect(manager.isRunning("personal")).toBe(true);
    expect(manager.currentMode("personal")).toBe("login");
    expect(manager.getCdpHttpUrl("personal")).toBeNull();
    const profileDir = join(userDataDir, "jinn", "chrome-profiles", "personal");
    const args = await waitForSpawnedArgs(profileDir);
    expect(args).toContain("--user-data-dir=" + profileDir);
    expect(args).not.toContain("--remote-debugging-port=0");
    expect(args.some((arg) => arg.includes("--remote-debugging-port"))).toBe(false);
    expect(args).toContain("--no-first-run");
    expect(args).toContain("https://example.com/login");
    await expect(manager.launchHeadless("personal")).rejects.toMatchObject({ code: "profile_locked" });
    expect(manager.currentMode("personal")).toBe("login");

    const again = await manager.launchLoginWindow("personal");
    expect(again.pid).toBe(login.pid);
    await manager.stop("personal");
    expect(manager.isRunning("personal")).toBe(false);
    const headless = await manager.launchHeadless("personal");
    expect(headless.cdpHttpUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/u);
  });

  it("keeps anonymous profiles outside the persistent tree and removes them on clear", async () => {
    const { manager, userDataDir } = makeManager(makeChrome());
    const dir = manager.ensureProfileDir("anonymous", { anonymous: true });
    expect(dir).toContain(join("jinn", "chrome-profiles-tmp"));
    expect(dir).not.toContain(join("jinn", "chrome-profiles", "anonymous"));
    await manager.launchHeadless("anonymous", { anonymous: true });
    expect(manager.isRunning("anonymous")).toBe(true);
    await manager.clearProfile("anonymous", { anonymous: true });
    expect(manager.isRunning("anonymous")).toBe(false);
    expect(existsSync(dir)).toBe(false);
    expect(manager.getProfileDir("personal")).toBe(join(userDataDir, "jinn", "chrome-profiles", "personal"));
  });
});
