import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, rmSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { ChromeProfileError, resolveChromeExecutable } from "./chromePath";
import { ANONYMOUS_PROFILE_ID } from "./browserIdentityFile";

export type ChromeRuntimeMode = "idle" | "headless" | "login";

export interface ChromeHeadlessLaunch {
  readonly cdpHttpUrl: string;
  readonly pid: number;
}

export interface ChromeLoginWindowLaunch {
  readonly pid: number;
}

export interface ChromeProfileManagerOptions {
  /** The app's user data directory; profiles live under `jinn/chrome-profiles/`. */
  readonly userDataDir: string;
  /** Test/operator override; otherwise auto-detected (or `JINN_CHROME_PATH`). */
  readonly chromePath?: string;
  /** Called whenever an identity's Chrome process starts, changes mode or exits. */
  readonly onStateChanged?: (identityId: string, mode: ChromeRuntimeMode) => void;
  /** Called after a process exits, saying whether this manager stopped it or it ended on its own. */
  readonly onProcessExit?: (
    identityId: string,
    mode: "headless" | "login",
    exit: { readonly expected: boolean; readonly code: number | null; readonly signal: NodeJS.Signals | null },
  ) => void;
}

export interface ChromeProfileRef {
  readonly anonymous?: boolean;
}

interface ProfileProcess {
  readonly identityId: string;
  readonly profileDir: string;
  readonly mode: "headless" | "login";
  readonly child: ChildProcess;
  readonly pid: number;
  cdpHttpUrl: string | null;
  stopping: boolean;
  /** True only after launch succeeded; an exit before that is reported by launchHeadless as a launch failure. */
  ready: boolean;
}

interface ResolvedProfile {
  readonly dir: string;
  readonly anonymous: boolean;
}

/**
 * Acceptance/automation runs isolate HOME to an empty directory, where Chrome's macOS keychain
 * lookup blocks every network request. The harness opts into Chromium's mock keychain explicitly;
 * a normal person's launch never sets this, so login windows keep the real Chrome keychain.
 */
function testChromeArgs(): readonly string[] {
  return process.env.JINN_CHROME_MOCK_KEYCHAIN === "1" ? ["--use-mock-keychain"] : [];
}

const CDP_START_TIMEOUT_MS = 15_000;
const STOP_TIMEOUT_MS = 5_000;
const LOCK_WAIT_TIMEOUT_MS = 5_000;
const SAFE_ID_RE = /^[a-zA-Z0-9_-]+$/u;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Runs one real Google Chrome per browser identity, each with its own `user-data-dir`.
 *
 * - Agent mode is headless (`--headless=new`) with a loopback CDP port; it never opens a visible
 *   window and never takes focus.
 * - The login window is a normal, visible Chrome launched WITHOUT `--remote-debugging-port`
 *   (Google rejects sign-in from CDP/headless Chrome). It and the headless process are strictly
 *   mutually exclusive for one profile.
 * - The caller's everyday Chrome profile is never referenced here.
 */
export class ChromeProfileManager {
  private readonly profilesRoot: string;
  private readonly tmpRoot: string;
  private readonly processes = new Map<string, ProfileProcess>();
  private readonly anonymousDirs = new Map<string, string>();
  private readonly queues = new Map<string, Promise<unknown>>();
  private disposed = false;
  private stoppingAll = false;

  constructor(private readonly options: ChromeProfileManagerOptions) {
    this.profilesRoot = join(options.userDataDir, "jinn", "chrome-profiles");
    this.tmpRoot = join(options.userDataDir, "jinn", "chrome-profiles-tmp");
  }

  /** Deterministic directory for an identity; never reads or writes the user's Chrome directory. */
  ensureProfileDir(identityId: string, ref: ChromeProfileRef = {}): string {
    const resolved = this.resolveProfile(identityId, ref);
    mkdirSync(resolved.dir, { recursive: true, mode: 0o700 });
    try { chmodSync(resolved.dir, 0o700); } catch { /* best effort */ }
    return resolved.dir;
  }

  getProfileDir(identityId: string, ref: ChromeProfileRef = {}): string {
    return this.resolveProfile(identityId, ref).dir;
  }

  isRunning(identityId: string): boolean {
    const state = this.processes.get(identityId);
    return Boolean(state && state.child.exitCode === null && state.child.signalCode === null && isAlive(state.pid));
  }

  currentMode(identityId: string): ChromeRuntimeMode {
    const state = this.processes.get(identityId);
    if (!state || state.child.exitCode !== null || state.child.signalCode !== null) return "idle";
    return state.mode;
  }

  getCdpHttpUrl(identityId: string): string | null {
    const state = this.processes.get(identityId);
    if (!state || state.mode !== "headless" || state.child.exitCode !== null || state.child.signalCode !== null) return null;
    return state.cdpHttpUrl;
  }

  /** Starts (or reuses) this identity's headless Chrome and returns its loopback HTTP CDP endpoint. */
  launchHeadless(identityId: string, ref: ChromeProfileRef = {}): Promise<ChromeHeadlessLaunch> {
    return this.enqueue(identityId, async () => {
      this.assertPlatformSupported();
      this.assertNotDisposed();
      this.assertNotStopping();
      const existing = this.processes.get(identityId);
      if (existing) {
        if (existing.mode === "login") {
          throw new ChromeProfileError(
            "profile_locked",
            `浏览器身份「${identityId}」的 Chrome 登录窗口还开着。请先关闭登录窗口或点「已完成」，再继续操作；这次没有启动新的浏览器进程。`,
          );
        }
        if (existing.cdpHttpUrl && existing.child.exitCode === null && existing.child.signalCode === null) {
          return { cdpHttpUrl: existing.cdpHttpUrl, pid: existing.pid };
        }
        await this.stopProcessRecord(existing);
      }
      this.assertNotDisposed();
      this.assertNotStopping();
      const resolved = this.resolveProfile(identityId, ref);
      mkdirSync(resolved.dir, { recursive: true, mode: 0o700 });
      try { chmodSync(resolved.dir, 0o700); } catch { /* best effort */ }
      this.cleanupStaleArtifacts(resolved.dir);
      const binary = resolveChromeExecutable(this.options.chromePath);
      const args = [
        `--user-data-dir=${resolved.dir}`,
        "--remote-debugging-port=0",
        "--headless=new",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-background-timer-throttling",
        "--disable-renderer-backgrounding",
        "--disable-backgrounding-occluded-windows",
        ...testChromeArgs(),
        "about:blank",
      ];
      const child = await this.spawnChrome(binary, args);
      if (this.disposed || this.stoppingAll) {
        await this.terminateChild(child);
        throw new ChromeProfileError("chrome_launch_failed", "浏览器正在停止，这次启动已取消；没有留下新的 Chrome 进程。");
      }
      const pid = child.pid ?? -1;
      const record: ProfileProcess = {
        identityId,
        profileDir: resolved.dir,
        mode: "headless",
        child,
        pid,
        cdpHttpUrl: null,
        stopping: false,
        ready: false,
      };
      this.processes.set(identityId, record);
      this.wireExit(record);
      this.options.onStateChanged?.(identityId, "headless");
      try {
        const port = await this.waitForDevToolsPort(record, resolved.dir);
        const cdpHttpUrl = `http://127.0.0.1:${port}`;
        record.cdpHttpUrl = cdpHttpUrl;
        record.ready = true;
        return { cdpHttpUrl, pid };
      } catch (error) {
        await this.stopProcessRecord(record);
        if (error instanceof ChromeProfileError) throw error;
        throw new ChromeProfileError(
          "chrome_launch_failed",
          `Chrome 的无窗口模式没有启动成功：${error instanceof Error ? error.message : String(error)}。当前没有执行任何浏览器操作。`,
        );
      }
    });
  }

  /**
   * Opens a normal visible Chrome window on this identity's own profile, without remote debugging.
   * Used only after the headless process was stopped and only when the person asked to log in/take over.
   */
  launchLoginWindow(identityId: string, startUrl?: string, ref: ChromeProfileRef = {}): Promise<ChromeLoginWindowLaunch> {
    return this.enqueue(identityId, async () => {
      this.assertPlatformSupported();
      this.assertNotDisposed();
      this.assertNotStopping();
      const existing = this.processes.get(identityId);
      if (existing) {
        if (existing.mode === "login" && existing.child.exitCode === null && existing.child.signalCode === null) {
          return { pid: existing.pid };
        }
        throw new ChromeProfileError(
          "profile_locked",
          `浏览器身份「${identityId}」的后台浏览器还在运行。请先停止它，再打开登录窗口；这次没有启动新的窗口。`,
        );
      }
      const resolved = this.resolveProfile(identityId, ref);
      mkdirSync(resolved.dir, { recursive: true, mode: 0o700 });
      try { chmodSync(resolved.dir, 0o700); } catch { /* best effort */ }
      this.cleanupStaleArtifacts(resolved.dir);
      const binary = resolveChromeExecutable(this.options.chromePath);
      const url = startUrl?.trim() || "chrome://newtab/";
      const args = [
        `--user-data-dir=${resolved.dir}`,
        "--no-first-run",
        "--no-default-browser-check",
        ...testChromeArgs(),
        url,
      ];
      const child = await this.spawnChrome(binary, args);
      if (this.disposed || this.stoppingAll) {
        await this.terminateChild(child);
        throw new ChromeProfileError("chrome_launch_failed", "浏览器正在停止，这次登录窗口没有打开；没有留下新的 Chrome 进程。");
      }
      const record: ProfileProcess = {
        identityId,
        profileDir: resolved.dir,
        mode: "login",
        child,
        pid: child.pid ?? -1,
        cdpHttpUrl: null,
        stopping: false,
        ready: true,
      };
      this.processes.set(identityId, record);
      this.wireExit(record);
      this.options.onStateChanged?.(identityId, "login");
      return { pid: record.pid };
    });
  }

  /** Stops this identity's Chrome process (headless or login window) and waits for its profile to unlock. */
  stop(identityId: string): Promise<void> {
    return this.enqueue(identityId, async () => {
      const state = this.processes.get(identityId);
      const dir = state?.profileDir ?? (this.safeResolveExistingDir(identityId));
      if (state) await this.stopProcessRecord(state);
      else if (dir) await this.killProfileProcesses(dir);
      if (dir) {
        this.removePortFile(dir);
        await this.waitUntilDirUnlocked(dir, identityId, LOCK_WAIT_TIMEOUT_MS);
      }
      if (this.processes.has(identityId)) this.processes.delete(identityId);
      this.options.onStateChanged?.(identityId, "idle");
    });
  }

  /** Stops Chrome and removes the profile directory; next use starts clean. */
  clearProfile(identityId: string, ref: ChromeProfileRef = {}): Promise<void> {
    return this.enqueue(identityId, async () => {
      const state = this.processes.get(identityId);
      if (state) await this.stopProcessRecord(state);
      const dir = state?.profileDir ?? this.resolveProfile(identityId, ref).dir;
      await this.killProfileProcesses(dir);
      rmSync(dir, { recursive: true, force: true });
      if (identityId === ANONYMOUS_PROFILE_ID || ref.anonymous) this.anonymousDirs.delete(identityId);
      this.processes.delete(identityId);
      this.options.onStateChanged?.(identityId, "idle");
    });
  }

  async waitUntilProfileUnlocked(identityId: string, timeoutMs: number, ref: ChromeProfileRef = {}): Promise<void> {
    const dir = this.processes.get(identityId)?.profileDir ?? this.resolveProfile(identityId, ref).dir;
    await this.waitUntilDirUnlocked(dir, identityId, timeoutMs);
  }

  private async waitUntilDirUnlocked(dir: string, identityId: string, timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (this.profileProcesses(dir).length === 0) {
        this.removeStaleLockFiles(dir);
        return;
      }
      if (Date.now() >= deadline) {
        throw new ChromeProfileError(
          "profile_locked",
          `浏览器身份「${identityId}」的 Chrome 还没有释放配置目录（可能有窗口或残留进程）。请稍后重试；现有登录态未受影响。`,
        );
      }
      await sleep(60);
    }
  }

  /** Cleans leftover Chrome processes from a previous crash and removes temporary profiles. */
  async reapOrphansOnStartup(): Promise<void> {
    const prefixes = [this.profilesRoot, this.tmpRoot];
    await this.killMatchingProcesses((command) => prefixes.some((prefix) => command.includes(`--user-data-dir=${prefix}`)));
    rmSync(this.tmpRoot, { recursive: true, force: true });
    if (!existsSync(this.profilesRoot)) return;
    for (const entry of readdirSync(this.profilesRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const dir = join(this.profilesRoot, entry.name);
      this.removePortFile(dir);
      this.removeStaleLockFiles(dir);
    }
  }

  /** Stops every Chrome process this manager owns (keeps persistent profile directories and removes temporary anonymous dirs). */
  async stopAll(): Promise<void> {
    this.stoppingAll = true;
    try {
      const identities = new Set<string>([
        ...this.processes.keys(),
        ...this.anonymousDirs.keys(),
        ...this.queues.keys(),
      ]);
      const failures: unknown[] = [];
      await Promise.all(
        Array.from(identities, (identityId) =>
          this.enqueue(identityId, async () => {
            const state = this.processes.get(identityId);
            if (state) await this.stopProcessRecord(state);
            const anonymousDir = this.anonymousDirs.get(identityId);
            const dir = anonymousDir ?? this.safeResolveExistingDir(identityId);
            if (dir) {
              await this.killProfileProcesses(dir);
              this.removePortFile(dir);
              this.removeStaleLockFiles(dir);
            }
            if (anonymousDir) {
              rmSync(anonymousDir, { recursive: true, force: true });
              this.anonymousDirs.delete(identityId);
            }
            this.processes.delete(identityId);
            this.options.onStateChanged?.(identityId, "idle");
          }).catch((error: unknown) => { failures.push(error); }),
        ),
      );
      if (this.anonymousDirs.size === 0) {
        await this.killMatchingProcesses((command) => command.includes(`--user-data-dir=${this.tmpRoot}`));
        rmSync(this.tmpRoot, { recursive: true, force: true });
      }
      if (failures.length > 0) {
        const detail = failures[0] instanceof Error ? failures[0].message : String(failures[0]);
        throw new ChromeProfileError(
          "chrome_cleanup_failed",
          `停止 Chrome 时仍有 ${failures.length} 个身份没有完成清理：${detail}。已清理的其他身份不受影响；请关闭残留 Chrome 窗口后重试。`,
        );
      }
    } finally {
      this.stoppingAll = false;
    }
  }

  async disposeAll(): Promise<void> {
    this.disposed = true;
    const identities = new Set<string>([
      ...this.processes.keys(),
      ...this.anonymousDirs.keys(),
      ...this.queues.keys(),
    ]);
    const failures: unknown[] = [];
    await Promise.all(
      Array.from(identities, (identityId) =>
        this.enqueue(identityId, async () => {
          const state = this.processes.get(identityId);
          if (state) await this.stopProcessRecord(state);
          const dir = this.anonymousDirs.get(identityId);
          if (dir) {
            await this.killProfileProcesses(dir);
            rmSync(dir, { recursive: true, force: true });
            this.anonymousDirs.delete(identityId);
          }
          this.processes.delete(identityId);
        }).catch((error: unknown) => { failures.push(error); }),
      ),
    );
    await this.killMatchingProcesses((command) => command.includes(`--user-data-dir=${this.tmpRoot}`));
    rmSync(this.tmpRoot, { recursive: true, force: true });
    this.processes.clear();
    this.anonymousDirs.clear();
    if (failures.length > 0) {
      const detail = failures[0] instanceof Error ? failures[0].message : String(failures[0]);
      throw new ChromeProfileError(
        "chrome_cleanup_failed",
        `关闭 Chrome 运行时时有 ${failures.length} 个身份没有完成清理：${detail}。请确认残留 Chrome 进程已退出。`,
      );
    }
  }

  private resolveProfile(identityId: string, ref: ChromeProfileRef): ResolvedProfile {
    if (!identityId || !SAFE_ID_RE.test(identityId)) {
      throw new ChromeProfileError(
        "invalid_identity_id",
        `浏览器身份 ID 含有不支持的字符，不能用作 Chrome 配置目录名：${identityId || "（空）"}`,
      );
    }
    const anonymous = ref.anonymous === true || identityId === ANONYMOUS_PROFILE_ID;
    if (!anonymous) return { dir: join(this.profilesRoot, identityId), anonymous: false };
    const existing = this.anonymousDirs.get(identityId);
    if (existing) return { dir: existing, anonymous: true };
    const dir = join(this.tmpRoot, `${identityId}-${randomUUID().slice(0, 8)}`);
    this.anonymousDirs.set(identityId, dir);
    return { dir, anonymous: true };
  }

  private safeResolveExistingDir(identityId: string): string | null {
    try {
      const anonymous = this.anonymousDirs.get(identityId);
      if (anonymous) return anonymous;
      if (!identityId || !SAFE_ID_RE.test(identityId)) return null;
      return join(this.profilesRoot, identityId);
    } catch {
      return null;
    }
  }

  private assertNotDisposed(): void {
    if (this.disposed) {
      throw new ChromeProfileError("chrome_launch_failed", "浏览器运行时已关闭，不能启动新的 Chrome；请重启应用后再试。");
    }
  }

  private assertNotStopping(): void {
    if (this.stoppingAll) {
      throw new ChromeProfileError("chrome_launch_failed", "浏览器正在停止，暂时不能启动新的 Chrome；请稍后重试。");
    }
  }

  private assertPlatformSupported(): void {
    if (process.platform === "win32") {
      throw new ChromeProfileError(
        "chrome_launch_failed",
        "Windows 暂不支持真 Chrome Profile 运行时（进程所有权与配置锁清理尚未实现）；请切回 electron-legacy。",
      );
    }
  }

  private async terminateChild(child: ChildProcess): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) return;
    try { child.kill("SIGTERM"); } catch { /* gone */ }
    const deadline = Date.now() + Math.min(STOP_TIMEOUT_MS, 1_500);
    while (Date.now() < deadline && child.exitCode === null && child.signalCode === null) await sleep(40);
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill("SIGKILL"); } catch { /* gone */ }
      await sleep(120);
    }
  }

  private enqueue<T>(identityId: string, work: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(identityId) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(work);
    const settled = next.then(
      () => undefined,
      () => undefined,
    );
    this.queues.set(identityId, settled);
    void settled.then(() => {
      if (this.queues.get(identityId) === settled) this.queues.delete(identityId);
    });
    return next;
  }

  private async spawnChrome(binary: string, args: readonly string[]): Promise<ChildProcess> {
    let child: ChildProcess;
    try {
      child = spawn(binary, [...args], { stdio: "ignore" });
    } catch (error) {
      throw new ChromeProfileError(
        "chrome_launch_failed",
        `Chrome 启动失败（${error instanceof Error ? error.message : String(error)}）。当前没有执行任何浏览器操作。`,
      );
    }
    await new Promise<void>((resolve, reject) => {
      const onSpawn = (): void => {
        child.off("error", onError);
        resolve();
      };
      const onError = (error: Error): void => {
        child.off("spawn", onSpawn);
        reject(new ChromeProfileError("chrome_launch_failed", `Chrome 启动失败（${error.message}）。当前没有执行任何浏览器操作。`));
      };
      child.once("spawn", onSpawn);
      child.once("error", onError);
    });
    if (!child.pid) {
      throw new ChromeProfileError("chrome_launch_failed", "Chrome 进程没有拿到 PID，启动失败；当前没有执行任何浏览器操作。");
    }
    return child;
  }

  private wireExit(record: ProfileProcess): void {
    let handled = false;
    const finish = (): void => {
      if (handled) return;
      handled = true;
      const current = this.processes.get(record.identityId) === record;
      if (current) {
        this.processes.delete(record.identityId);
        if (record.mode === "headless") this.removePortFile(record.profileDir);
        this.options.onStateChanged?.(record.identityId, "idle");
      }
      if (current || record.stopping) {
        // A headless process that dies before CDP is ready is reported through launchHeadless's error,
        // not as a later unexpected crash of an already-running Chrome.
        if (record.stopping || record.ready) {
          this.options.onProcessExit?.(record.identityId, record.mode, {
            expected: record.stopping,
            code: record.child.exitCode,
            signal: record.child.signalCode,
          });
        }
      }
    };
    record.child.once("exit", finish);
    record.child.once("error", finish);
  }

  private async waitForDevToolsPort(record: ProfileProcess, dir: string): Promise<number> {
    const file = join(dir, "DevToolsActivePort");
    const deadline = Date.now() + CDP_START_TIMEOUT_MS;
    let lastRead: { port: number; checkedAt: number } | null = null;
    for (;;) {
      if (record.child.exitCode !== null || record.child.signalCode !== null) {
        throw new ChromeProfileError(
          "chrome_launch_failed",
          `Chrome 无窗口进程启动后立即退出（退出码 ${record.child.exitCode ?? record.child.signalCode ?? "未知"}）。当前没有执行任何浏览器操作。`,
        );
      }
      if (existsSync(file)) {
        try {
          const content = readFileSync(file, "utf8").trim().split(/\r?\n/u);
          const port = Number(content[0]);
          if (Number.isInteger(port) && port > 0 && port < 65536) {
            if (!lastRead || lastRead.port !== port || Date.now() - lastRead.checkedAt > 1_000) {
              lastRead = { port, checkedAt: Date.now() };
              const ok = await this.probeCdp(`http://127.0.0.1:${port}`);
              if (ok) return port;
            }
          }
        } catch {
          // The file can be partially written; retry until the deadline.
        }
      }
      if (Date.now() >= deadline) {
        throw new ChromeProfileError(
          "cdp_timeout",
          `等待 Chrome 调试端口超时（${Math.round(CDP_START_TIMEOUT_MS / 1000)} 秒）。当前没有执行任何浏览器操作，可重试或检查本机 Chrome 是否正常。`,
        );
      }
      await sleep(100);
    }
  }

  private async probeCdp(httpUrl: string): Promise<boolean> {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 800);
      try {
        const res = await fetch(`${httpUrl}/json/version`, { signal: controller.signal });
        return res.ok;
      } finally {
        clearTimeout(timer);
      }
    } catch {
      return false;
    }
  }

  private async stopProcessRecord(record: ProfileProcess): Promise<void> {
    if (record.stopping) return;
    record.stopping = true;
    if (this.processes.get(record.identityId) === record) this.processes.delete(record.identityId);
    const exited = new Promise<void>((resolve) => {
      if (record.child.exitCode !== null || record.child.signalCode !== null) {
        resolve();
        return;
      }
      const timer = setTimeout(() => resolve(), STOP_TIMEOUT_MS);
      record.child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
    try {
      if (record.child.exitCode === null && record.child.signalCode === null) record.child.kill("SIGTERM");
      await exited;
      if (record.child.exitCode === null && record.child.signalCode === null) {
        try { record.child.kill("SIGKILL"); } catch { /* already gone */ }
        await sleep(150);
      }
    } catch {
      // Fall through to the profile-wide cleanup below.
    }
    await this.killProfileProcesses(record.profileDir);
    this.removePortFile(record.profileDir);
    this.removeStaleLockFiles(record.profileDir);
  }

  private profileProcesses(profileDir: string): number[] {
    if (process.platform === "win32") return [];
    const escaped = escapeRegExp(profileDir);
    const pattern = new RegExp(`(?:^|\\s)--user-data-dir=${escaped}(?:\\s|$)`, "u");
    return this.matchingProcesses((command) => pattern.test(command));
  }

  private matchingProcesses(predicate: (command: string) => boolean): number[] {
    if (process.platform === "win32") return [];
    let output = "";
    try {
      output = execFileSync("ps", ["-axo", "pid=,command="], { encoding: "utf8", timeout: 5_000 });
    } catch {
      return [];
    }
    const pids: number[] = [];
    for (const line of output.split("\n")) {
      const match = /^\s*(\d+)\s+(.*)$/u.exec(line);
      if (!match) continue;
      const pid = Number(match[1]);
      if (!Number.isInteger(pid) || pid === process.pid) continue;
      if (predicate(match[2] ?? "")) pids.push(pid);
    }
    return pids;
  }

  private async killMatchingProcesses(predicate: (command: string) => boolean): Promise<void> {
    const pids = this.matchingProcesses(predicate);
    if (pids.length === 0) return;
    for (const pid of pids) {
      try { process.kill(pid, "SIGTERM"); } catch { /* gone */ }
    }
    const deadline = Date.now() + 1_500;
    while (Date.now() < deadline && pids.some((pid) => isAlive(pid))) await sleep(60);
    for (const pid of pids) {
      if (!isAlive(pid)) continue;
      try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
    }
    await sleep(100);
  }

  private async killProfileProcesses(profileDir: string): Promise<void> {
    const pids = this.profileProcesses(profileDir);
    if (pids.length === 0) return;
    for (const pid of pids) {
      try { process.kill(pid, "SIGTERM"); } catch { /* gone */ }
    }
    const deadline = Date.now() + 2_000;
    while (Date.now() < deadline && pids.some((pid) => isAlive(pid))) await sleep(60);
    for (const pid of pids) {
      if (!isAlive(pid)) continue;
      try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
    }
    await sleep(100);
  }

  private cleanupStaleArtifacts(dir: string): void {
    if (this.profileProcesses(dir).length > 0) {
      throw new ChromeProfileError(
        "profile_locked",
        "这个浏览器身份的 Chrome 配置目录正被另一个进程占用。请关闭对应窗口后重试；现有登录态未受影响。",
      );
    }
    this.removePortFile(dir);
    this.removeStaleLockFiles(dir);
  }

  private removePortFile(dir: string): void {
    try { unlinkSync(join(dir, "DevToolsActivePort")); } catch { /* already gone */ }
  }

  private removeStaleLockFiles(dir: string): void {
    for (const name of ["SingletonLock", "SingletonSocket", "SingletonCookie"]) {
      const file = join(dir, name);
      try {
        const stat = lstatSync(file);
        if (stat.isSymbolicLink()) {
          const target = readlinkSync(file);
          const pidMatch = /-(\d+)$/u.exec(target);
          if (pidMatch && isAlive(Number(pidMatch[1]))) continue;
        }
        unlinkSync(file);
      } catch {
        // Not present or already removable.
      }
    }
  }
}
