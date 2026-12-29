import { spawn, type ChildProcess } from "node:child_process";
import { createReadStream, realpathSync, statSync } from "node:fs";
import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createPortProbe } from "node:net";
import { extname, resolve, sep } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { LightAppStatus } from "@shared/lightApps";
import { buildWorkspaceSeatbeltProfile, isMacOsSandboxAvailable } from "../safety/seatbeltSandbox";
import type { LightAppEntry } from "./lightAppRegistry";
import { LifecycleQueue } from "../lifecycle/lifecycleQueue";

const LOG_LIMIT = 80;
const STOP_GRACE_MS = 3_000;
const KILL_WAIT_MS = 1_000;
const DEFAULT_STARTUP_TIMEOUT_MS = 15_000;
const HEALTH_POLL_INTERVAL_MS = 150;
const HEALTH_REQUEST_TIMEOUT_MS = 1_000;

/** Explicit allowlist of environment variables handed to sandboxed light-app child processes. */
const CHILD_ENV_ALLOWLIST: readonly string[] = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TERM",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TMPDIR",
  "VIRTUAL_ENV",
  "CONDA_PREFIX",
  "PYTHONPATH",
  "NODE_ENV",
];

function buildSafeChildEnv(port: number): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { HOST: "127.0.0.1", PORT: String(port) };
  for (const key of CHILD_ENV_ALLOWLIST) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

const MIME_TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".cjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".wasm": "application/wasm",
  ".pdf": "application/pdf",
  ".mp3": "audio/mpeg",
  ".mp4": "video/mp4",
};

export interface LightAppRuntime {
  readonly status: LightAppStatus;
  readonly url: string | null;
  readonly errorMessage: string | null;
}

interface RuntimeState {
  status: LightAppStatus;
  url: string | null;
  errorMessage: string | null;
  readonly logs: string[];
  droppedLogLines: number;
}

interface StaticHandle {
  readonly kind: "static";
  readonly server: Server;
}

interface ServiceHandle {
  readonly kind: "service";
  readonly child: ChildProcess;
  readonly exited: Promise<void>;
}

type Handle = StaticHandle | ServiceHandle;

const delay = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A free port on loopback, chosen by the OS so two apps never collide by accident. */
function findFreePort(): Promise<number> {
  return new Promise((done, fail) => {
    const probe = createPortProbe();
    probe.once("error", fail);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      probe.close((error) => {
        if (error) fail(error);
        else if (port <= 0) fail(new Error("没能分配到本地端口。"));
        else done(port);
      });
    });
  });
}

/** One `static` or `service` app at a time, keyed by id. Nothing survives a `stop`. */
export class LightAppRunner {
  private readonly states = new Map<string, RuntimeState>();
  private readonly handles = new Map<string, Handle>();
  private readonly lifecycle = new LifecycleQueue<LightAppRuntime>();
  constructor(private readonly onChanged?: () => void) {}

  getRuntime(id: string): LightAppRuntime {
    const state = this.states.get(id);
    return state
      ? { status: state.status, url: state.url, errorMessage: state.errorMessage }
      : { status: "stopped", url: null, errorMessage: null };
  }

  getLogs(id: string): readonly string[] {
    const state = this.states.get(id);
    if (!state) return [];
    if (state.droppedLogLines > 0) {
      return [`[已丢弃较早的 ${state.droppedLogLines} 行日志]`, ...state.logs];
    }
    return state.logs;
  }

  launch(entry: LightAppEntry): Promise<LightAppRuntime> {
    return this.lifecycle.run(entry.id, signal => this.launchOnce(entry, signal), true);
  }

  private async launchOnce(entry: LightAppEntry, signal: AbortSignal): Promise<LightAppRuntime> {
    if (signal.aborted) return this.getRuntime(entry.id);
    if (!entry.manifest) return this.fail(entry.id, entry.errorMessage ?? "app.json 无效。");
    const current = this.states.get(entry.id);
    if (current?.status === "running") return this.getRuntime(entry.id);
    if (this.handles.has(entry.id)) await this.stopOnce(entry.id);
    if (signal.aborted) return this.getRuntime(entry.id);
    this.move(entry.id, "starting", null, null);
    try {
      const url = entry.manifest.kind === "service" ? await this.startService(entry, signal) : await this.startStatic(entry);
      if (signal.aborted) return this.stopOnce(entry.id);
      this.move(entry.id, "running", url, null);
      return this.getRuntime(entry.id);
    } catch (error) {
      // Mark stopped before disposal so a deliberate process exit cannot overwrite the state.
      this.move(entry.id, "stopped", null, null);
      await this.disposeHandle(entry.id);
      return signal.aborted ? this.getRuntime(entry.id) : this.fail(entry.id, messageOf(error));
    }
  }

  restart(entry: LightAppEntry): Promise<LightAppRuntime> {
    this.lifecycle.cancel(entry.id);
    return this.lifecycle.run(entry.id, async signal => {
      await this.stopOnce(entry.id);
      return this.launchOnce(entry, signal);
    }, true);
  }

  stop(id: string): Promise<LightAppRuntime> {
    this.lifecycle.cancel(id);
    return this.lifecycle.run(id, () => this.stopOnce(id));
  }

  private async stopOnce(id: string): Promise<LightAppRuntime> {
    this.move(id, "stopped", null, null);
    await this.disposeHandle(id);
    this.appendLog(id, "已停止。");
    return this.getRuntime(id);
  }

  /** Owner-selected apps only; the manifest cannot opt itself into auto-execution. */
  async startSelected(entries: readonly LightAppEntry[]): Promise<void> {
    await Promise.all(entries.map(entry => this.launch(entry)));
  }

  /** Reject queued starts, and also include resources whose startup has not created a handle yet. */
  async stopAll(): Promise<void> {
    this.lifecycle.close();
    await Promise.all([...new Set([...this.handles.keys(), ...this.lifecycle.keys])].map(id => this.stop(id)));
  }

  private startStatic(entry: LightAppEntry): Promise<string> {
    const manifest = entry.manifest;
    if (!manifest) throw new Error(entry.errorMessage ?? "app.json 无效。");
    const root = realpathSync(entry.dirPath);
    const entryFile = manifest.entry ?? "index.html";
    const resolvedEntry = resolve(root, entryFile);
    if (!this.within(root, resolvedEntry)) {
      throw new Error(`静态入口「${entryFile}」超出应用目录范围。`);
    }
    let realEntry: string;
    try {
      realEntry = realpathSync(resolvedEntry);
      if (!this.within(root, realEntry) || !statSync(realEntry).isFile()) {
        throw new Error("not a regular file");
      }
    } catch {
      throw new Error(`静态入口文件「${entryFile}」不存在或不是普通文件。`);
    }
    return findFreePort().then(
      (port) =>
        new Promise<string>((done, fail) => {
          const server = createHttpServer((request, response) => this.serve(root, entryFile, request, response));
          server.once("error", fail);
          server.listen(port, "127.0.0.1", () => {
            server.off("error", fail);
            this.handles.set(entry.id, { kind: "static", server });
            this.appendLog(entry.id, `静态服务已启动：http://127.0.0.1:${port}/（根目录 ${root}）`);
            done(`http://127.0.0.1:${port}/`);
          });
        }),
    );
  }

  /** Read-only, loopback-only, and confined to the real app folder: even a symlink cannot leave it. */
  private serve(root: string, entryFile: string, request: IncomingMessage, response: ServerResponse): void {
    if (request.method !== "GET" && request.method !== "HEAD") {
      response.writeHead(405).end("Method Not Allowed");
      return;
    }
    let pathname: string;
    try {
      pathname = decodeURIComponent((request.url ?? "/").split("?")[0] ?? "/");
    } catch {
      response.writeHead(400).end("Bad Request");
      return;
    }
    const relative = pathname === "/" ? entryFile : pathname.replace(/^\/+/u, "");
    const target = resolve(root, relative);
    if (!this.within(root, target)) {
      response.writeHead(403).end("Forbidden");
      return;
    }
    let real: string;
    let size: number;
    try {
      real = realpathSync(target);
      const info = statSync(real);
      if (!info.isFile()) throw new Error("not a file");
      size = info.size;
    } catch {
      response.writeHead(404).end("Not Found");
      return;
    }
    if (!this.within(root, real)) {
      response.writeHead(403).end("Forbidden");
      return;
    }
    const contentType = MIME_TYPES[extname(real).toLowerCase()] ?? "application/octet-stream";
    response.writeHead(200, { "Content-Type": contentType, "Content-Length": size });
    if (request.method === "HEAD") {
      response.end();
      return;
    }
    createReadStream(real)
      .on("error", () => response.destroy())
      .pipe(response);
  }

  private within(root: string, candidate: string): boolean {
    return candidate === root || candidate.startsWith(root + sep);
  }

  private async startService(entry: LightAppEntry, signal: AbortSignal): Promise<string> {
    const manifest = entry.manifest;
    if (!manifest || !manifest.command) throw new Error("service 类型缺少 command。");
    if (!isMacOsSandboxAvailable()) {
      throw new Error("这台电脑没有可用的系统沙箱，服务型轻应用不会在沙箱外启动。");
    }
    const port = await findFreePort();
    if (signal.aborted) throw Error("启动已取消。");
    const args = (manifest.args ?? []).map((arg) => arg.replaceAll("{{port}}", String(port)));
    const profile = buildWorkspaceSeatbeltProfile([entry.dirPath]);
    const child = spawn("/usr/bin/sandbox-exec", ["-p", profile, manifest.command, ...args], {
      cwd: entry.dirPath,
      env: buildSafeChildEnv(port),
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const exited = new Promise<void>((done) => child.once("exit", () => done()));
    this.handles.set(entry.id, { kind: "service", child, exited });
    this.appendLog(entry.id, `启动 ${manifest.command}，端口 ${port}。`);
    const attachLineStream = (stream: NodeJS.ReadableStream | null): (() => void) => {
      if (!stream) return () => undefined;
      const decoder = new StringDecoder("utf8");
      let remainder = "";
      stream.on("data", (chunk: Buffer) => {
        remainder += decoder.write(chunk);
        const lines = remainder.split(/\r?\n/u);
        remainder = lines.pop() ?? "";
        for (const raw of lines) {
          const line = raw.trimEnd();
          if (line.length > 0) this.appendLog(entry.id, line);
        }
      });
      return () => {
        remainder += decoder.end();
        const tail = remainder.trimEnd();
        remainder = "";
        if (tail.length > 0) this.appendLog(entry.id, tail);
      };
    };
    const flushStdout = attachLineStream(child.stdout);
    const flushStderr = attachLineStream(child.stderr);
    child.once("error", (error) => {
      flushStdout();
      flushStderr();
      this.handles.delete(entry.id);
      this.fail(entry.id, `服务进程启动失败：${error.message}`);
    });
    child.once("exit", (code, signal) => {
      flushStdout();
      flushStderr();
      const state = this.states.get(entry.id);
      // A process ending after a deliberate stop is not a failure.
      if (!state || (state.status !== "starting" && state.status !== "running")) return;
      this.handles.delete(entry.id);
      this.fail(entry.id, `服务进程已退出（${signal ? `信号 ${signal}` : `退出码 ${code ?? "未知"}`}）。`);
    });

    await this.waitForHealth(entry.id, port, manifest.healthPath ?? "/health", manifest.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS, signal);
    return `http://127.0.0.1:${port}/`;
  }

  private async waitForHealth(id: string, port: number, healthPath: string, timeoutMs: number, signal: AbortSignal): Promise<void> {
    const url = `http://127.0.0.1:${port}${healthPath}`;
    const deadline = Date.now() + timeoutMs;
    let problem = "还没有响应";
    while (Date.now() < deadline) {
      if (signal.aborted) throw Error("启动已取消。");
      const state = this.states.get(id);
      if (!state || state.status === "error" || state.status === "stopped") {
        throw new Error(state?.errorMessage ?? "服务进程在就绪前退出了。");
      }
      try {
        const response = await fetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(HEALTH_REQUEST_TIMEOUT_MS)]) });
        await response.arrayBuffer().catch(() => undefined);
        if (response.status >= 200 && response.status < 400) return;
        problem = `健康检查返回 HTTP ${response.status}`;
      } catch (error) {
        problem = messageOf(error);
      }
      await delay(HEALTH_POLL_INTERVAL_MS);
    }
    throw new Error(`启动超时（${timeoutMs}ms）：健康检查 ${url} 一直没有通过（${problem}）。`);
  }

  private async stopService(handle: ServiceHandle): Promise<void> {
    const pid = handle.child.pid;
    if (pid === undefined) return;
    const signalGroup = (signal: NodeJS.Signals): void => {
      try {
        process.kill(-pid, signal);
      } catch {
        try {
          handle.child.kill(signal);
        } catch {
          // Already gone: nothing left to stop.
        }
      }
    };
    signalGroup("SIGTERM");
    const timedOut = await Promise.race([handle.exited.then(() => false), delay(STOP_GRACE_MS).then(() => true)]);
    if (timedOut) {
      signalGroup("SIGKILL");
      await Promise.race([handle.exited, delay(KILL_WAIT_MS)]);
    }
  }

  private async disposeHandle(id: string): Promise<void> {
    const handle = this.handles.get(id);
    this.handles.delete(id);
    if (!handle) return;
    if (handle.kind === "static") {
      handle.server.closeAllConnections();
      await new Promise<void>((done) => handle.server.close(() => done()));
    } else {
      await this.stopService(handle);
    }
  }

  private appendLog(id: string, line: string): void {
    const state = this.state(id);
    state.logs.push(line);
    if (state.logs.length > LOG_LIMIT) {
      const excess = state.logs.length - LOG_LIMIT;
      state.logs.splice(0, excess);
      state.droppedLogLines += excess;
    }
  }

  private state(id: string): RuntimeState {
    const existing = this.states.get(id);
    if (existing) return existing;
    const created: RuntimeState = { status: "stopped", url: null, errorMessage: null, logs: [], droppedLogLines: 0 };
    this.states.set(id, created);
    return created;
  }

  private move(id: string, status: LightAppStatus, url: string | null, errorMessage: string | null): void {
    const state = this.state(id);
    const changed = state.status !== status || state.url !== url || state.errorMessage !== errorMessage;
    state.status = status;
    state.url = url;
    state.errorMessage = errorMessage;
    if (changed) this.onChanged?.();
  }

  private fail(id: string, errorMessage: string): LightAppRuntime {
    this.move(id, "error", null, errorMessage);
    this.appendLog(id, errorMessage);
    return this.getRuntime(id);
  }
}
