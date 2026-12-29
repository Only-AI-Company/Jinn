import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer, get } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { CdpConnection } from "./cdp";
import { ScriptedModel } from "./scriptedModel";
import { AppWindow } from "./ui";

/**
 * Launches the real app — the built `out/`, the real main process, the real window — on a profile of
 * its own, and hands over the means to drive it. Nothing of the person's own profile is touched:
 * another user-data directory, another `~/.jinn` (through `JINN_HOME_DIR`), another HOME, and a mock
 * keychain, so no vault key and no system prompt is ever involved.
 */

export interface AppDirs {
  readonly root: string;
  readonly home: string;
  /** The app's `~/.jinn`. */
  readonly jinnHome: string;
  readonly userData: string;
  /** A small directory to bind as a conversation's workspace. */
  readonly workspace: string;
  readonly artifacts: string;
}

export interface LaunchOptions {
  /** Reuse the directories of an earlier launch (a restart), else fresh ones are made. */
  readonly dirs?: AppDirs;
  readonly model?: ScriptedModel;
  /** Extra environment for this launch (e.g. JINN_TEST_FAIL_IPC fault plans). */
  readonly env?: Readonly<Record<string, string>>;
}

export interface LaunchedApp {
  readonly pid: number;
  readonly dirs: AppDirs;
  readonly window: AppWindow;
  readonly model: ScriptedModel;
  /** How long from starting the process to the first screen being usable. */
  readonly startupMs: number;
  /** Calls `window.jinn.<call>` in the page — the same bridge the interface uses — and returns the result. */
  bridge<T>(call: string): Promise<T>;
  /** Another page this app shows (a tab of its built-in browser), found by what its address contains. */
  pageShowing(urlPart: string): Promise<CdpConnection | null>;
  /** The page's console, for a look at what was logged. */
  readonly output: () => string;
  /**
   * A picture of this app's own window alone, the way the screen server composites it — native
   * browser view included, which the window's own page never contains — whatever is in front of it.
   */
  windowShot(name: string): Promise<string>;
  /** Quits the app the way the person quitting does; falls back to signals if it does not leave. */
  close(): Promise<{ readonly exit: "quit" | "signal" | "killed"; readonly afterMs: number }>;
  /** Processes of this launch still running (helpers, terminals); 0 once everything is gone. */
  leftoverProcesses(): number;
  /** Engine daemons (agent-browser) this launch started and did not close; 0 once they are gone. */
  leftoverEngines(): number;
}

const appDir = resolve(import.meta.dirname, "../../..");

/**
 * How the real app is started on a profile of its own — the isolation `launchApp` uses: another
 * user-data directory, another `~/.jinn` and HOME, a mock keychain, and none of the keys in the
 * developer's shell. `args` go before the app directory, as Electron takes them.
 */
function isSilentE2E(extraEnv: Readonly<Record<string, string>> = {}): boolean {
  const flag = extraEnv.JINN_E2E_SILENT ?? process.env.JINN_E2E_SILENT ?? "1";
  return flag !== "0" && flag.toLowerCase() !== "false";
}

// Start with OS/runtime essentials only. New provider integrations must not
// silently inherit credentials, home directories or cloud profiles from the host.
export function electronTestEnvironment(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of [
    "PATH", "USER", "LOGNAME", "SHELL", "TERM", "LANG", "LC_ALL", "LC_CTYPE", "TZ",
    "TMPDIR", "TEMP", "TMP", "SystemRoot", "ComSpec", "PATHEXT",
    "DISPLAY", "WAYLAND_DISPLAY", "XDG_RUNTIME_DIR", "JINN_CHROME_PATH",
  ]) {
    if (source[key] !== undefined) env[key] = source[key];
  }
  return env;
}

export function startAppProcess(
  dirs: AppDirs,
  args: readonly string[] = [],
  extraEnv: Readonly<Record<string, string>> = {},
): ChildProcess {
  const silentE2E = isSilentE2E(extraEnv);
  const env: NodeJS.ProcessEnv = {
    ...electronTestEnvironment(process.env),
    JINN_USER_DATA_DIR: dirs.userData,
    JINN_HOME_DIR: dirs.jinnHome,
    HOME: dirs.home,
    // The window renders off-screen, never takes focus and stays out of the Dock: a run must not
    // pop a window over whatever the person is doing (main process: `SILENT_E2E`).
    JINN_E2E_SILENT: silentE2E ? "1" : "0",
    // The isolated temp HOME has no login keychain; Chrome's macOS safe storage would otherwise
    // block its own network requests. This harness-only opt-in uses Chromium's mock keychain.
    JINN_CHROME_MOCK_KEYCHAIN: "1",
    // Nothing here is at the screen to dismiss a box: a start that cannot go on keeps its record and leaves.
    JINN_STARTUP_ERROR_BOX: "0",
    ...extraEnv,
  };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.ELECTRON_RENDERER_URL;
  return spawn(electronBinary(), [...args, "--use-mock-keychain", appDir], { env, stdio: ["ignore", "pipe", "pipe"] });
}

export function electronBinary(): string {
  const require = createRequire(join(appDir, "package.json"));
  const packagePath = require.resolve("electron/package.json");
  const root = dirname(packagePath);
  const binary = process.platform === "darwin" ? join(root, "dist", "Electron.app", "Contents", "MacOS", "Electron") : join(root, "dist", process.platform === "win32" ? "electron.exe" : "electron");
  if (!existsSync(binary)) {
    throw new Error(`This checkout has no Electron runtime (${binary}). Run: node ${join(root, "install.js")}`);
  }
  return binary;
}

function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => resolvePort(port));
    });
  });
}

function fetchJson(url: string): Promise<unknown> {
  return new Promise((resolveJson, reject) => {
    get(url, (res) => {
      let body = "";
      res.on("data", (chunk: string) => {
        body += chunk;
      });
      res.on("end", () => {
        try {
          resolveJson(JSON.parse(body));
        } catch (error) {
          reject(error);
        }
      });
    }).on("error", reject);
  });
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The number the screen server gives the biggest window of a process. The list is read through
 * `osascript`, so nothing has to be compiled to run the acceptance.
 */
function biggestWindowId(pid: number): number {
  const script = `
    ObjC.import("CoreGraphics");
    function run(argv) {
      const pid = Number(argv[0]);
      const list = ObjC.castRefToObject($.CGWindowListCopyWindowInfo($.kCGWindowListOptionAll, $.kCGNullWindowID));
      let best = 0;
      let area = 0;
      for (let i = 0; i < list.count; i += 1) {
        const item = ObjC.deepUnwrap(list.objectAtIndex(i));
        if (item.kCGWindowOwnerPID !== pid) continue;
        const bounds = item.kCGWindowBounds || {};
        const size = (bounds.Width || 0) * (bounds.Height || 0);
        if (size > area) {
          area = size;
          best = item.kCGWindowNumber;
        }
      }
      return String(best);
    }`;
  return Number(execFileSync("osascript", ["-l", "JavaScript", "-e", script, String(pid)], { encoding: "utf8" }).trim());
}

/**
 * A real-model run cannot be built here on the person's own vault. The signed development host — the only
 * thing the Keychain helper trusts — deletes `JINN_USER_DATA_DIR` in its bootstrap, so such a run always
 * lands on the person's real profile and its real conversations. A probe that copied their provider files
 * and encrypted vault into an isolated directory therefore wrote into their real session: never again.
 *
 * The one real-model suite there is (`tests/real-model/`) starts from these same directories and the
 * same isolation, and is given a key for its model on purpose; it never goes near the vault.
 *
 * `artifactsDir` says where the run's evidence is kept; the acceptance suite has its own folder per run.
 */
export function makeDirs(artifactsDir?: string): AppDirs {
  const root = mkdtempSync(join(tmpdir(), "jinn-acceptance-"));
  const home = join(root, "home");
  const userData = join(root, "user-data");
  const workspace = join(root, "workspace");
  const artifacts = artifactsDir ?? resolve(appDir, "artifacts", "acceptance", new Date().toISOString().replace(/[:.]/g, "-"));
  for (const dir of [home, userData, workspace, artifacts]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(workspace, "README.md"), "# 验收用的工作目录\n\n这是一个用来检查文件工具的小目录。\n");
  writeFileSync(join(workspace, "notes.txt"), "first line\nsecond line\n");
  return { root, home, jinnHome: join(home, ".jinn"), userData, workspace, artifacts };
}

/**
 * Lets page scripts run in this profile without being asked: for scenarios that drive pages with
 * scripts and are not about that gate. A script is asked about on its own whatever it calls itself,
 * so a scenario that checks that launches without this. The same allowance the person can write
 * into their own `~/.jinn/permissions.json`.
 */
export function allowPageScripts(dirs: AppDirs): void {
  mkdirSync(dirs.jinnHome, { recursive: true });
  writeFileSync(
    join(dirs.jinnHome, "permissions.json"),
    JSON.stringify({ schemaVersion: 1, mode: "auto", allowSites: [], allowTools: [], allowCapabilities: ["scripts"], ask: [], deny: [] }),
  );
}

export function removeDirs(dirs: AppDirs): void {
  rmSync(dirs.root, { recursive: true, force: true });
}

/**
 * What a scenario file owes once it is over: the app gone, the profile it ran on gone (screenshots and
 * the log stay under `artifacts/`), and the stand-in model gone. Without the second part every run
 * leaves seven profiles in the temporary folder.
 */
export async function finish(...apps: ReadonlyArray<LaunchedApp | undefined>): Promise<void> {
  for (const app of apps) {
    if (!app) continue;
    await app.close();
    removeDirs(app.dirs);
    await app.model.close();
  }
}

/** Lists processes whose command line contains `needle` (their pids). */
export function processesMatching(needle: string): number[] {
  const listing = execFileSync("ps", ["-axo", "pid=,command="], { encoding: "utf8" });
  return listing
    .split("\n")
    .filter((line) => line.includes(needle) && !line.includes("ps -axo"))
    .map((line) => Number(line.trim().split(/\s+/)[0]))
    .filter((pid) => Number.isInteger(pid) && pid > 0);
}

export async function launchApp(options: LaunchOptions = {}): Promise<LaunchedApp> {
  if (!existsSync(join(appDir, "out", "main", "index.js")) || !existsSync(join(appDir, "out", "renderer", "index.html"))) {
    throw new Error("The app is not built. Run `pnpm build` first.");
  }
  const model = options.model ?? new ScriptedModel();
  if (!model.url) await model.listen();
  const dirs = options.dirs ?? makeDirs();
  const cdpPort = await freePort();

  const startedAt = Date.now();
  let output = "";
  // The debugging port is what this adds to a plain start: it is what the window is driven through.
  const child: ChildProcess = startAppProcess(dirs, [`--remote-debugging-port=${cdpPort}`], options.env ?? {});
  const collect = (chunk: Buffer): void => {
    output += chunk.toString("utf8");
  };
  child.stdout?.on("data", collect);
  child.stderr?.on("data", collect);
  const exited = new Promise<void>((resolveExit) => child.once("exit", () => resolveExit()));

  let page: CdpConnection | null = null;
  let browser: CdpConnection | null = null;
  const openedPages: CdpConnection[] = [];
  const cleanup = async (): Promise<void> => {
    page?.close();
    browser?.close();
    for (const opened of openedPages) opened.close();
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await exited;
    }
  };

  try {
    // The window's page, once the app has drawn it.
    let targetId = "";
    for (let attempt = 0; attempt < 150 && !targetId; attempt += 1) {
      try {
        const targets = (await fetchJson(`http://127.0.0.1:${cdpPort}/json/list`)) as Array<{ type?: string; url?: string; id?: string }>;
        targetId = targets.find((item) => item.type === "page" && (item.url ?? "").includes("renderer/index.html"))?.id ?? "";
      } catch {
        // Not listening yet.
      }
      if (!targetId) await sleep(200);
    }
    if (!targetId) throw new Error(`The app did not show its window. Output:\n${output.slice(-2_000)}`);
    const targets = (await fetchJson(`http://127.0.0.1:${cdpPort}/json/list`)) as Array<{ id?: string; webSocketDebuggerUrl?: string }>;
    const socketUrl = targets.find((item) => item.id === targetId)?.webSocketDebuggerUrl;
    if (!socketUrl) throw new Error("The window has no DevTools socket.");
    page = await CdpConnection.connect(socketUrl);
    await page.send("Runtime.enable");
    await page.send("Page.enable");
    await page.send("Log.enable");
    // The window is driven from outside and is often not the front one. Without this it has no
    // focus, and a page that asks for focus (the terminal's keyboard) never gets it: what a person
    // types after clicking into the window would be dropped, so the run says so here instead.
    await page.send("Emulation.setFocusEmulationEnabled", { enabled: true });
    const window = new AppWindow(page, async (name: string) => {
      const shot = await page?.send<{ data: string }>("Page.captureScreenshot", { format: "png" });
      if (!shot) throw new Error("The window is gone.");
      const file = join(dirs.artifacts, `${name}.png`);
      writeFileSync(file, Buffer.from(shot.data, "base64"));
      return file;
    }, () => model.check());
    await window.waitUntil("typeof window.jinn === 'object' && document.querySelectorAll('button').length > 3", 30_000);
    const startupMs = Date.now() - startedAt;

    try {
      const version = (await fetchJson(`http://127.0.0.1:${cdpPort}/json/version`)) as { webSocketDebuggerUrl?: string };
      browser = await CdpConnection.connect(version.webSocketDebuggerUrl ?? "");
      // Keep the window out of the way only when silent E2E was explicitly disabled (JINN_E2E_SILENT=0);
      // by default the app stays unmapped offscreen so moving bounds never brings it onto the screen.
      if (!isSilentE2E()) {
        const { windowId } = await browser.send<{ windowId: number }>("Browser.getWindowForTarget", { targetId });
        const screen = await page.evaluate<{ width: number; height: number }>("({ width: screen.availWidth, height: screen.availHeight })");
        const width = Math.min(1_280, screen.width - 80);
        const height = Math.min(820, screen.height - 120);
        await browser.send("Browser.setWindowBounds", {
          windowId,
          bounds: { windowState: "normal", left: Math.max(0, screen.width - width - 24), top: Math.max(24, screen.height - height - 60), width, height },
        });
      }
    } catch {
      // Where the window sits does not decide anything.
    }

    return {
      pid: child.pid ?? -1,
      dirs,
      window,
      model,
      startupMs,
      bridge: <T>(call: string) => page?.evaluate<T>(`window.jinn.${call}`) ?? Promise.reject(new Error("The window is gone.")),
      output: () => output,
      async windowShot(name) {
        if (isSilentE2E(options.env)) {
          // Silent E2E keeps the window unmapped off-screen, so macOS screencapture -l cannot
          // composite it; fall back to CDP page capture so artifacts stay non-blocking.
          return window.screenshot(name);
        }
        mkdirSync(dirs.artifacts, { recursive: true });
        const file = join(dirs.artifacts, `${name}.png`);
        execFileSync("screencapture", ["-x", `-l${biggestWindowId(child.pid ?? -1)}`, file]);
        return file;
      },
      async pageShowing(urlPart) {
        const live = await page
          ?.evaluate<{ cdpEndpoint?: string | null }>("window.jinn.browser.getLiveState()")
          .catch(() => null);
        if (!live?.cdpEndpoint) return null;
        try {
          const targets = (await fetchJson(`${live.cdpEndpoint}/json/list`)) as Array<{
            type?: string;
            url?: string;
            id?: string;
            webSocketDebuggerUrl?: string;
          }>;
          const found = targets.find((item) => item.type === "page" && (item.url ?? "").includes(urlPart));
          if (!found?.webSocketDebuggerUrl) return null;
          const connection = await CdpConnection.connect(found.webSocketDebuggerUrl);
          openedPages.push(connection);
          return connection;
        } catch {
          return null;
        }
      },
      async close() {
        const quitAt = Date.now();
        let exit: "quit" | "signal" | "killed" = "killed";
        try {
          // What the person's Quit does: the app runs its own shutdown, then leaves.
          await Promise.race([browser?.send("Browser.close").catch(() => undefined), sleep(2_000)]);
          for (let i = 0; i < 100 && child.exitCode === null && child.signalCode === null; i += 1) await sleep(100);
          if (child.exitCode === null && child.signalCode === null) {
            exit = "signal";
            child.kill("SIGTERM");
            for (let i = 0; i < 30 && child.exitCode === null && child.signalCode === null; i += 1) await sleep(100);
          } else {
            exit = "quit";
          }
        } finally {
          // What the main process said, kept with the screenshots for whoever looks into a failure.
          mkdirSync(dirs.artifacts, { recursive: true });
          writeFileSync(join(dirs.artifacts, "app.log"), output);
          await cleanup();
        }
        return { exit, afterMs: Date.now() - quitAt };
      },
      leftoverProcesses() {
        return processesMatching(dirs.userData).length;
      },
      // Isolated Chrome processes spawned by this app carry `dirs.userData` in `--user-data-dir=.../chrome-profiles/...`.
      leftoverEngines() {
        return processesMatching("chrome-profiles").filter((pid) => {
          try {
            return execFileSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" }).includes(dirs.userData);
          } catch {
            return false;
          }
        }).length;
      },
    };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

