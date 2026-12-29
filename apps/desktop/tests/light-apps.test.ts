import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LightAppRegistry } from "../src/main/apps/lightAppRegistry";
import { LightAppRunner } from "../src/main/apps/lightAppRunner";
import { LightAppService } from "../src/main/apps/lightAppService";
import { ConfigStore } from "../src/main/storage/configStore";
import { resolveJinnPaths } from "../src/main/storage/paths";

const dirs: string[] = [];
const runners: LightAppRunner[] = [];

afterEach(async () => {
  for (const runner of runners.splice(0)) await runner.stopAll();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "jinn-light-apps-"));
  dirs.push(dir);
  return dir;
}

function newRunner(): LightAppRunner {
  const runner = new LightAppRunner();
  runners.push(runner);
  return runner;
}

function writeApp(root: string, folder: string, manifest: unknown, files: Readonly<Record<string, string>> = {}): string {
  const dirPath = join(root, folder);
  mkdirSync(dirPath, { recursive: true });
  writeFileSync(join(dirPath, "app.json"), typeof manifest === "string" ? manifest : JSON.stringify(manifest));
  for (const [name, content] of Object.entries(files)) {
    const target = join(dirPath, name);
    mkdirSync(join(target, ".."), { recursive: true });
    writeFileSync(target, content);
  }
  return dirPath;
}

const staticManifest = (id: string): unknown => ({
  schemaVersion: 1,
  id,
  name: "静态页",
  description: "一个测试页面。",
  kind: "static",
  entry: "index.html",
});

describe("light app registry", () => {
  it("lists every folder with an app.json, keeps broken manifests isolated, and ignores plain folders", () => {
    const appsDir = scratch();
    writeApp(appsDir, "good", staticManifest("good"), { "index.html": "<h1>ok</h1>" });
    writeApp(appsDir, "Bad_ID", { ...(staticManifest("Bad_ID") as object) });
    writeApp(appsDir, "mismatch", { ...(staticManifest("other") as object) });
    writeApp(appsDir, "broken", "{ not json");
    mkdirSync(join(appsDir, "plain"), { recursive: true });

    const entries = new LightAppRegistry(appsDir).list();
    const byId = new Map(entries.map((entry) => [entry.id, entry]));

    expect(entries).toHaveLength(4);
    expect(byId.get("good")?.errorMessage).toBeNull();
    expect(byId.get("good")?.kind).toBe("static");
    expect(byId.get("Bad_ID")?.errorMessage).toMatch(/id/u);
    expect(byId.get("mismatch")?.errorMessage).toMatch(/不一致/u);
    expect(byId.get("broken")?.errorMessage).toMatch(/app\.json/u);
    expect(byId.has("plain")).toBe(false);

    const registry = new LightAppRegistry(appsDir);
    expect(registry.find("good")?.manifest?.name).toBe("静态页");
    expect(registry.find("Bad_ID")).toBeNull();
  });

  it("reports a missing apps directory as empty instead of throwing", () => {
    const appsDir = join(scratch(), "does-not-exist");
    expect(new LightAppRegistry(appsDir).list()).toEqual([]);
  });

  it("creates ~/.jinn/apps automatically during ConfigStore.ensureInitialized()", () => {
    const root = scratch();
    const paths = resolveJinnPaths({ homeDir: join(root, "home"), userDataDir: join(root, "data") });
    new ConfigStore(paths).ensureInitialized();
    expect(existsSync(paths.appsDir)).toBe(true);
    expect(new LightAppRegistry(paths.appsDir).list()).toEqual([]);
  });
});

describe("light app runner", () => {
  it("serializes simultaneous starts and stops; quit also cancels starts without handles", async()=>{
    const root=scratch();
    writeApp(root,"site",staticManifest("site"),{"index.html":"hello"});
    const entry=new LightAppRegistry(root).find("site")!;
    const runner=newRunner();
    const [first,second]=await Promise.all([runner.launch(entry),runner.launch(entry)]);
    expect(first.status).toBe("running");
    expect(second.url).toBe(first.url);
    await runner.stop("site");
    const launch=runner.launch(entry);
    const stop=runner.stop("site");
    await Promise.all([launch,stop]);
    expect(runner.getRuntime("site").status).toBe("stopped");
    const pending=runner.launch(entry);
    await runner.stopAll();
    await pending;
    expect(runner.getRuntime("site").status).toBe("stopped");
    expect((await runner.launch(entry)).status).toBe("stopped");
  });

  it("only starts selected apps; startup preference persists independently of manifest",async()=>{
    const root=scratch();
    const paths=resolveJinnPaths({homeDir:join(root,"home"),userDataDir:join(root,"data")});
    const config=new ConfigStore(paths);config.ensureInitialized();
    writeApp(paths.appsDir,"selected",staticManifest("selected"),{"index.html":"selected"});
    writeApp(paths.appsDir,"other",{...(staticManifest("other") as object),autoStart:true},{"index.html":"other"});
    expect(config.autoStartLightAppIds()).toEqual([]);
    config.setLightAppAutoStart("selected",true);
    const restored=new ConfigStore(paths);
    expect(restored.autoStartLightAppIds()).toEqual(["selected"]);
    const runner=newRunner();
    await runner.startSelected(new LightAppRegistry(paths.appsDir).list().filter(e=>restored.autoStartLightAppIds().includes(e.id)));
    expect(runner.getRuntime("selected").status).toBe("running");
    expect(runner.getRuntime("other").status).toBe("stopped");
    restored.setLightAppAutoStart("selected",false);
    expect(new ConfigStore(paths).autoStartLightAppIds()).toEqual([]);
  });

  it("serves a static app over loopback and refuses traversal and symlink escapes", async () => {
    const root = scratch();
    const appsDir = join(root, "apps");
    const appDir = writeApp(appsDir, "site", staticManifest("site"), { "index.html": "<h1>hello</h1>" });
    writeFileSync(join(root, "secret.txt"), "top secret");
    symlinkSync(join(root, "secret.txt"), join(appDir, "leak.txt"));

    const runner = newRunner();
    const entry = new LightAppRegistry(appsDir).find("site");
    expect(entry).not.toBeNull();

    const runtime = await runner.launch(entry!);
    expect(runtime.status).toBe("running");
    expect(runtime.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/$/u);

    const page = await fetch(runtime.url!);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("hello");

    const traversal = await fetch(`${runtime.url}%2e%2e%2fsecret.txt`);
    expect(traversal.status).toBe(403);

    const escapedLink = await fetch(`${runtime.url}leak.txt`);
    expect(escapedLink.status).toBe(403);

    const stopped = await runner.stop("site");
    expect(stopped.status).toBe("stopped");
    await expect(fetch(runtime.url!, { signal: AbortSignal.timeout(2_000) })).rejects.toBeDefined();
  });

  it("runs a service app in the sandbox, waits for health, strips parent secrets from env, keeps logs, and leaves nothing behind", async () => {
    const root = scratch();
    const appsDir = join(root, "apps");
    const script = [
      "const http = require('node:http');",
      "const port = Number(process.env.PORT);",
      "const server = http.createServer((req, res) => {",
      "  if (req.url === '/health') { res.writeHead(200); res.end('ok'); return; }",
      "  if (req.url === '/env') { res.writeHead(200); res.end(JSON.stringify({ host: process.env.HOST, leaked: process.env.JINN_TEST_PARENT_SECRET ?? null })); return; }",
      "  res.writeHead(404); res.end();",
      "});",
      "server.listen(port, '127.0.0.1', () => console.log('READY ' + port));",
    ].join("\n");
    writeApp(
      appsDir,
      "service",
      {
        schemaVersion: 1,
        id: "service",
        name: "本地服务",
        description: "测试用服务。",
        kind: "service",
        command: process.execPath,
        args: ["server.js"],
        healthPath: "/health",
        startupTimeoutMs: 15_000,
      },
      { "server.js": script },
    );

    const prevSecret = process.env.JINN_TEST_PARENT_SECRET;
    process.env.JINN_TEST_PARENT_SECRET = "should-not-leak";
    try {
      const runner = newRunner();
      const entry = new LightAppRegistry(appsDir).find("service");
      expect(entry).not.toBeNull();

      const runtime = await runner.launch(entry!);
      expect(runtime.status).toBe("running");
      expect(runtime.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/$/u);
      expect(runner.getLogs("service").join("\n")).toContain("READY");

      const health = await fetch(`${runtime.url}health`);
      expect(health.status).toBe(200);

      const envCheck = (await (await fetch(`${runtime.url}env`)).json()) as { host: string; leaked: string | null };
      expect(envCheck).toEqual({ host: "127.0.0.1", leaked: null });

      const stopped = await runner.stop("service");
      expect(stopped.status).toBe("stopped");
      expect(runner.getLogs("service").join("\n")).toContain("已停止");
      await expect(fetch(runtime.url!, { signal: AbortSignal.timeout(2_000) })).rejects.toBeDefined();
    } finally {
      if (prevSecret === undefined) delete process.env.JINN_TEST_PARENT_SECRET;
      else process.env.JINN_TEST_PARENT_SECRET = prevSecret;
    }
  });

  it("validates static entryFile, passes through metadata, and stops broken-manifest or deleted orphaned apps cleanly", async () => {
    const root = scratch();
    const paths = resolveJinnPaths({ homeDir: join(root, "home"), userDataDir: join(root, "data") });
    const config = new ConfigStore(paths);
    config.ensureInitialized();
    const runner = newRunner();
    const service = new LightAppService(paths.homeDir, runner, config);

    // 1. Metadata passthrough & missing static entryFile fail-fast
    writeApp(paths.appsDir, "no-entry", {
      ...(staticManifest("no-entry") as object),
      entry: "missing.html",
      metadata: { category: "dashboard", ownerNote: "keep" },
    });
    const noEntry = new LightAppRegistry(paths.appsDir).find("no-entry");
    expect(noEntry?.manifest?.metadata).toEqual({ category: "dashboard", ownerNote: "keep" });
    const failed = await runner.launch(noEntry!);
    expect(failed.status).toBe("error");
    expect(failed.errorMessage).toContain("missing.html");

    // 2. Stopping an app whose app.json became corrupted returns real status="stopped"
    const appDir = writeApp(paths.appsDir, "corrupt-later", staticManifest("corrupt-later"), { "index.html": "ok" });
    const launched = await service.control("corrupt-later", "launch");
    expect(launched.status).toBe("running");
    writeFileSync(join(appDir, "app.json"), "{ corrupted");
    const stoppedCorrupt = await service.control("corrupt-later", "stop");
    expect(stoppedCorrupt.status).toBe("stopped");

    // 3. Stopping an orphaned running app whose directory was deleted succeeds cleanly
    const orphanDir = writeApp(paths.appsDir, "orphan-app", staticManifest("orphan-app"), { "index.html": "ok" });
    const startedOrphan = await service.control("orphan-app", "launch");
    expect(startedOrphan.status).toBe("running");
    rmSync(orphanDir, { recursive: true, force: true });
    const stoppedOrphan = await service.control("orphan-app", "stop");
    expect(stoppedOrphan.status).toBe("stopped");
  });
});
