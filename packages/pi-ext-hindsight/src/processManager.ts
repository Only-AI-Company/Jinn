import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { createHindsightClient, errorMessageOf, type FetchLike, type HindsightHealthResult } from "./client";
import {
  EMBEDDINGS_PROVIDER_OPTIONS,
  LLM_PROVIDER_OPTIONS,
  type HindsightConfig,
} from "./config";
import { logWarning } from "./log";

export interface LocalServiceResult {
  readonly ok: boolean;
  readonly message: string;
  readonly pid?: number;
}

/** The two keys the local service may get, each from its own Keychain slot. */
export interface HindsightKeys {
  readonly apiKey: string | null;
  readonly embeddingsApiKey: string | null;
}

const execFileAsync = promisify(execFile);

/**
 * Where this package keeps what belongs to its own local service. Read when used, never held: a
 * path fixed when the module loads points at the real home directory even in a test that has moved
 * it, and a test then stops a process that is not its own.
 */
function jinnHomeDir(): string {
  const override = process.env.JINN_HOME_DIR?.trim();
  return override || path.join(os.homedir(), ".jinn");
}

export function hindsightRuntimeDir(): string {
  return path.join(jinnHomeDir(), "hindsight");
}

export function hindsightLogDir(): string {
  return path.join(hindsightRuntimeDir(), "logs");
}

export function hindsightPidFile(): string {
  return path.join(hindsightRuntimeDir(), "hindsight.pid");
}

export function hindsightLogFile(): string {
  return path.join(hindsightLogDir(), "hindsight.log");
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);

/**
 * What the service is given of this process's environment: where to find things, how to check
 * certificates, and standard HTTP/HTTPS/SOCKS proxy settings, nothing else. Provider API keys
 * and runtime injection variables from the shell are never passed through.
 */
const PASSTHROUGH_ENV: readonly string[] = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "LANG",
  "LC_ALL",
  "TMPDIR",
  "SHELL",
  "SSL_CERT_FILE",
  "REQUESTS_CA_BUNDLE",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "no_proxy",
];

const LOCAL_LLM_PROVIDERS: ReadonlySet<string> = new Set(["ollama"]);
const REMOTE_EMBEDDINGS_PROVIDERS: ReadonlySet<string> = new Set(["google", "openai"]);
const KNOWN_LLM_PROVIDERS: ReadonlySet<string> = new Set(LLM_PROVIDER_OPTIONS.map((option) => option.value));
const KNOWN_EMBEDDINGS_PROVIDERS: ReadonlySet<string> = new Set(EMBEDDINGS_PROVIDER_OPTIONS.map((option) => option.value));

/** Whether the two providers take the same company's key — the one case in which a single key serves both. */
function sameKeyVendor(llmProvider: string, embeddingsProvider: string): boolean {
  return (
    (llmProvider === "gemini" && embeddingsProvider === "google") ||
    (llmProvider === "openai" && embeddingsProvider === "openai")
  );
}

/**
 * The one key the embedding model gets: its own slot, or — only when the language model is the same
 * company's — the language model's. Another company's key is never handed over: until 2026-12-15 a
 * Google embedding model configured next to an Anthropic model received the Anthropic key.
 */
export function embeddingsKeyFor(config: HindsightConfig, keys: HindsightKeys): string | null {
  const own = keys.embeddingsApiKey?.trim();
  if (own) return own;
  return sameKeyVendor(config.llmProvider, config.embeddingsProvider) ? keys.apiKey?.trim() || null : null;
}

/** What the local service needs and is not given. Empty when it can be started. */
export function missingHindsightKeys(config: HindsightConfig, keys: HindsightKeys): readonly string[] {
  const problems: string[] = [];
  if (!KNOWN_LLM_PROVIDERS.has(config.llmProvider)) {
    problems.push(`未知的 LLM 供应商「${config.llmProvider}」，无法判断它需要哪一把 Key`);
  } else if (!LOCAL_LLM_PROVIDERS.has(config.llmProvider) && !keys.apiKey?.trim()) {
    // The one key serves both when the embedding model is the same company's, so this is the only key missing.
    const shared = sameKeyVendor(config.llmProvider, config.embeddingsProvider) ? "（向量模型与它共用这一把 Key）" : "";
    problems.push(`LLM 供应商「${config.llmProvider}」需要 API Key${shared}，钥匙串中还没有保存，请先在设置中填写并保存`);
  }
  if (!KNOWN_EMBEDDINGS_PROVIDERS.has(config.embeddingsProvider)) {
    problems.push(`未知的向量模型供应商「${config.embeddingsProvider}」，无法判断它需要哪一把 Key`);
  } else if (
    // Same company and still nothing to give it is said above: the language model's key is the one missing.
    REMOTE_EMBEDDINGS_PROVIDERS.has(config.embeddingsProvider) &&
    !embeddingsKeyFor(config, keys) &&
    !sameKeyVendor(config.llmProvider, config.embeddingsProvider)
  ) {
    problems.push(
      `向量模型供应商「${config.embeddingsProvider}」需要 API Key：它和 LLM（${config.llmProvider}）不是同一家，不会复用 LLM 的 Key，请在设置中单独填写「向量模型 API Key」`,
    );
  }
  return problems;
}

/** Builds process environment for hindsight-api with the Keychain keys kept strictly in memory. */
export function buildHindsightEnv(
  config: HindsightConfig,
  apiKey: string | null,
  endpoint: { readonly host: string; readonly port: string },
  embeddingsApiKey: string | null = null,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const name of PASSTHROUGH_ENV) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }

  env.HINDSIGHT_API_HOST = endpoint.host;
  env.HINDSIGHT_API_PORT = endpoint.port;
  env.HINDSIGHT_API_DATABASE_URL = "pg0";
  env.HINDSIGHT_API_LLM_PROVIDER = config.llmProvider;
  env.HINDSIGHT_API_LLM_MODEL = config.llmModel;
  env.HINDSIGHT_API_LLM_REASONING_EFFORT = config.reasoningEffort;
  env.HINDSIGHT_API_EMBEDDINGS_PROVIDER = config.embeddingsProvider;
  env.HINDSIGHT_API_RERANKER_PROVIDER = config.rerankerProvider;
  env.HINDSIGHT_API_ENABLE_AUTO_CONSOLIDATION = "true";
  // Jinn uses memory banks, not Hindsight's separate knowledge-base product.
  env.HINDSIGHT_API_ENABLE_KB = "false";

  if (config.reflectModel.trim()) {
    env.HINDSIGHT_API_REFLECT_LLM_MODEL = config.reflectModel.trim();
  }
  if (config.consolidationModel.trim()) {
    env.HINDSIGHT_API_CONSOLIDATION_LLM_MODEL = config.consolidationModel.trim();
  }

  // The language model's key goes to the language model, and only to one that takes a key: a local
  // one, or a provider this package does not know, is handed nothing.
  const llmKey = apiKey?.trim();
  if (llmKey && !LOCAL_LLM_PROVIDERS.has(config.llmProvider) && KNOWN_LLM_PROVIDERS.has(config.llmProvider)) {
    env.HINDSIGHT_API_LLM_API_KEY = llmKey;
  }

  const keys: HindsightKeys = { apiKey, embeddingsApiKey };
  const embeddingKey = embeddingsKeyFor(config, keys);
  if (config.embeddingsProvider === "google") {
    env.HINDSIGHT_API_EMBEDDINGS_GEMINI_MODEL = config.embeddingsModel;
    env.HINDSIGHT_API_KB_EMBEDDINGS_PROVIDER = "gemini";
    if (embeddingKey) {
      env.HINDSIGHT_API_EMBEDDINGS_GEMINI_API_KEY = embeddingKey;
    }
  } else if (config.embeddingsProvider === "openai") {
    env.HINDSIGHT_API_EMBEDDINGS_OPENAI_MODEL = config.embeddingsModel;
    if (embeddingKey) {
      env.HINDSIGHT_API_EMBEDDINGS_OPENAI_API_KEY = embeddingKey;
    }
  } else if (config.embeddingsProvider === "local") {
    // Local models take no key; until 2026-12-15 the model named for them was not passed on either.
    env.HINDSIGHT_API_EMBEDDINGS_LOCAL_MODEL = config.embeddingsModel;
  } else if (config.embeddingsProvider === "onnx") {
    env.HINDSIGHT_API_EMBEDDINGS_ONNX_MODEL_ID = config.embeddingsModel;
  }

  return env;
}

export function expandHomePath(inputPath: string): string {
  const trimmed = inputPath.trim();
  if (trimmed === "~") return os.homedir();
  if (trimmed.startsWith("~/")) return path.join(os.homedir(), trimmed.slice(2));
  return trimmed;
}

function parseLoopbackEndpoint(baseUrl: string): { readonly host: string; readonly port: string } | null {
  try {
    const parsed = new URL(baseUrl);
    if (!LOOPBACK_HOSTS.has(parsed.hostname)) return null;
    const port = parsed.port || (parsed.protocol === "https:" ? "443" : "80");
    return { host: parsed.hostname, port };
  } catch {
    // Not an address at all, which is not a loopback one either: the caller says so in its own words.
    return null;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    // Not there any more, or not ours to ask about: either way it is not alive as far as this process can tell.
    return false;
  }
}

function removePidFile(pidFile: string, pid: number): void {
  try {
    fs.rmSync(pidFile, { force: true });
  } catch (error) {
    // The record of a process that is gone could not be cleared. It is read again next time and found stale again.
    logWarning(`could not clear the record of PID ${pid} at ${pidFile}: ${errorMessageOf(error)}`);
  }
}

export function readManagedPid(): number | null {
  const pidFile = hindsightPidFile();
  let raw: string;
  try {
    raw = fs.readFileSync(pidFile, "utf8");
  } catch (error) {
    // No file is the usual case: nothing was ever started. Anything else is worth a line in the log.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      logWarning(`could not read ${pidFile}: ${errorMessageOf(error)}`);
    }
    return null;
  }
  const pid = Number.parseInt(raw.trim(), 10);
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (!isProcessAlive(pid)) {
    removePidFile(pidFile, pid);
    return null;
  }
  return pid;
}

/** The command line of a process as the system reports it; `null` when the system will not say. */
async function commandLineOf(pid: number): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync("ps", ["-p", String(pid), "-o", "command="]);
    return stdout.trim();
  } catch {
    // `ps` could not read it. `null` is the caller's to answer for: the process is then not ours to stop.
    return null;
  }
}

/** What the service's own command line holds: the `hindsight-api` program, not a path that merely mentions hindsight. */
const HINDSIGHT_COMMAND = /\bhindsight[-_]api\b/iu;

async function waitForHealth(
  baseUrl: string,
  maxWaitMs: number,
  pollMs: number,
  fetchImpl?: FetchLike,
  signal?: AbortSignal,
): Promise<HindsightHealthResult> {
  const client = createHindsightClient(baseUrl, fetchImpl);
  const deadline = Date.now() + maxWaitMs;
  let last: HindsightHealthResult = { ok: false, error: "还没有探活" };
  while (Date.now() < deadline && !signal?.aborted) {
    last = await client.health(HEALTH_PROBE_MS, signal);
    if (last.ok) return last;
    await sleep(Math.min(pollMs, Math.max(0, deadline - Date.now())));
  }
  // Out of time is a failure. Until 2026-12-15 a service that never answered was reported as started.
  return { ok: false, error: last.error ?? "服务在限定时间内没有就绪" };
}

const HEALTH_PROBE_MS = 1200;
const STARTUP_WAIT_MS = 60_000;
const STOP_GRACE_MS = 5_000;
const POLL_MS = 600;
/** How long to wait for the reason a process could not start; it comes at once or not at all. */
const SPAWN_ERROR_WAIT_MS = 500;

/** What the service manager touches outside itself; left out, each is the real one. */
export interface LocalServiceDeps {
  readonly fetchImpl?: FetchLike;
  readonly startupWaitMs?: number;
  readonly signal?: AbortSignal;
  readonly pollMs?: number;
}

/** True only for an explicitly local service address. */
export function isLocalHindsightEndpoint(url: string): boolean { return parseLoopbackEndpoint(url) !== null; }

const START_SLOT = Symbol.for("jinn.hindsight.startInFlight");
/** Spawns at most one detached local daemon per app process. */
export async function startLocalHindsight(
  config: HindsightConfig,
  keys: HindsightKeys,
  deps: LocalServiceDeps = {},
): Promise<LocalServiceResult> {
  const slots = globalThis as unknown as Record<PropertyKey, unknown>;
  const existing = slots[START_SLOT] as Promise<LocalServiceResult> | undefined;
  const start = async (): Promise<LocalServiceResult> => {
    const { connectionExhausted, ...first } = await startLocalHindsightOnce(config, keys, deps);
    if (!connectionExhausted || deps.signal?.aborted) return first;
    logWarning("startup connection attempts exhausted; retrying local service once");
    try {
      await delay(START_RETRY_MS, undefined, { signal: deps.signal });
    } catch (error) {
      if (!deps.signal?.aborted) throw error;
      return { ok: false, message: "服务启动已取消。" };
    }
    const { connectionExhausted: _ignored, ...last } = await startLocalHindsightOnce(config, keys, deps);
    return last;
  };
  const pending = existing ? existing.then(start, start) : start();
  slots[START_SLOT] = pending;
  try { return await pending; }
  finally { if (slots[START_SLOT] === pending) delete slots[START_SLOT]; }
}

const START_RETRY_MS = 2_000;
const START_LOG_LIMIT = 64 * 1024;

// Only inspect bytes appended by this launch. Unknown diagnostics must not trigger another spawn.
function exhaustedStartupConnection(log: number, offset: number): boolean {
  try {
    const end = fs.fstatSync(log).size;
    const length = Math.min(end - offset, START_LOG_LIMIT);
    if (length <= 0) return false;
    const tail = Buffer.alloc(length);
    const read = fs.readSync(log, tail, 0, length, end - length);
    return /remote_retry .*\(ClientConnectorError\) and the [\d.]+s retry budget is exhausted, giving up/u.test(tail.toString("utf8", 0, read));
  } catch (error) {
    logWarning(`cannot inspect local startup diagnostics: ${errorMessageOf(error)}`);
    return false;
  }
}

async function startLocalHindsightOnce(config: HindsightConfig, keys: HindsightKeys, deps: LocalServiceDeps): Promise<LocalServiceResult & { connectionExhausted?: boolean }> {
  if (deps.signal?.aborted) return {ok:false,message:"服务启动已取消。"};
  const endpoint = parseLoopbackEndpoint(config.baseUrl);
  if (!endpoint) {
    return {
      ok: false,
      message: `服务地址 ${config.baseUrl} 不是本机地址，仅支持在 127.0.0.1 / localhost 上启动本地服务。`,
    };
  }

  const client = createHindsightClient(config.baseUrl, deps.fetchImpl);
  const alreadyHealthy = await client.health(HEALTH_PROBE_MS);
  if (alreadyHealthy.ok) {
    return {
      ok: true,
      message: `Hindsight 已在 ${config.baseUrl} 运行中（如需应用新模型配置，请先停止服务再重启）。`,
      pid: readManagedPid() ?? undefined,
    };
  }

  if (!config.binaryPath.trim()) {
    return {
      ok: false,
      message: "还没有填写本地 hindsight-api 的可执行路径。请在设置中填写本机已安装服务的路径后再启动。",
    };
  }
  const binPath = expandHomePath(config.binaryPath);
  if (!fs.existsSync(binPath)) {
    return {
      ok: false,
      message: `找不到本地 hindsight-api 可执行文件：${binPath}。请在设置中填写正确路径。`,
    };
  }

  const missing = missingHindsightKeys(config, keys);
  if (missing.length > 0) {
    return { ok: false, message: `没有启动本地服务：${missing.join("；")}。` };
  }

  const existingPid = readManagedPid();
  if (existingPid !== null) {
    const command = await commandLineOf(existingPid);
    if (command === null || HINDSIGHT_COMMAND.test(command)) {
      return { ok: false, pid: existingPid, message: "已有本地 Hindsight 进程正在启动或尚未就绪；不会重复启动。请测试连接或停止后重试。" };
    }
    removePidFile(hindsightPidFile(), existingPid);
  }
  if (deps.signal?.aborted) return {ok:false,message:"服务启动已取消。"};
  fs.mkdirSync(hindsightLogDir(), { recursive: true, mode: 0o700 });
  const logFd = fs.openSync(hindsightLogFile(), "a+", 0o600);
  fs.fchmodSync(logFd, 0o600);
  try {
    const logStart = fs.fstatSync(logFd).size;
    const child = spawn(binPath, [], {
      detached: true,
      stdio: ["ignore", logFd, logFd],
      env: buildHindsightEnv(config, keys.apiKey, endpoint, keys.embeddingsApiKey),
    });
    // A binary that cannot start — missing, or not executable — says so on the child's `error`, after
    // `spawn` has returned. With no one listening, that error would bring this process down.
    const failure = new Promise<NodeJS.ErrnoException>((resolve) => child.once("error", resolve));
    if (child.pid === undefined) {
      const error = await Promise.race([failure, sleep(SPAWN_ERROR_WAIT_MS).then(() => null)]);
      return {
        ok: false,
        message: `无法启动 hindsight-api（${binPath}）：${error ? error.message : "进程没有启动"}。没有留下任何进程。`,
      };
    }
    child.on("error", (error) => logWarning(`the local service (PID ${child.pid}) reported: ${error.message}`));
    child.unref();
    fs.writeFileSync(hindsightPidFile(), String(child.pid), { encoding: "utf8", mode: 0o600 });

    const startupWaitMs = deps.startupWaitMs ?? STARTUP_WAIT_MS;
    let exited = false;
    const startupAbort = new AbortController();
    const exitResult = new Promise<HindsightHealthResult>(resolve => {
      child.once("exit", (code, signal) => {
        exited = true;
        resolve({ ok: false, error: "进程已退出（" + (signal ?? String(code)) + "）" });
      });
    });
    const cancel = () => startupAbort.abort();
    deps.signal?.addEventListener("abort", cancel, {once:true});
    if (deps.signal?.aborted) cancel();
    const ready = await Promise.race([waitForHealth(config.baseUrl, startupWaitMs, deps.pollMs ?? POLL_MS, deps.fetchImpl, startupAbort.signal), exitResult]);
    deps.signal?.removeEventListener("abort", cancel);
    startupAbort.abort();
    if (deps.signal?.aborted) return {ok:false,pid:child.pid,message:"服务启动已取消，等待宿主停止自有进程。"};
    if (!ready.ok) {
      if (exited || !isProcessAlive(child.pid)) {
        if (readManagedPid() === child.pid) removePidFile(hindsightPidFile(), child.pid);
        return { ok: false, connectionExhausted: exited && child.exitCode !== 0 && child.exitCode !== null && exhaustedStartupConnection(logFd, logStart),
          message: "Hindsight 启动后退出：" + ready.error + "。请查看本地服务日志：" + hindsightLogFile() };
      }
      return {
        ok: false,
        pid: child.pid,
        message:
          `本地 Hindsight 进程已拉起 (PID ${child.pid})，但 ${Math.round(startupWaitMs / 1000)} 秒内服务没有就绪：${ready.error}。` +
          `进程仍在后台，可稍后点击「测试连接」确认，或点击「停止本地服务」结束它（日志：${hindsightLogFile()}）。`,
      };
    }

    // The service being up and the memory bank being ready are two things; the second can fail alone.
    if (deps.signal?.aborted) return {ok:false,pid:child.pid,message:"服务启动已取消。"};
    const bankError = await client.ensureBank(config.bankId, deps.signal).then(
      () => null,
      (error: unknown) => errorMessageOf(error),
    );
    return bankError === null
      ? {
          ok: true,
          pid: child.pid,
          message: `本地 Hindsight 已启动 (PID ${child.pid})，模型：${config.llmProvider}/${config.llmModel}，记忆库「${config.bankId}」已就绪。`,
        }
      : {
          ok: false,
          pid: child.pid,
          message:
            `本地 Hindsight 已启动 (PID ${child.pid}) 并可以访问，但记忆库「${config.bankId}」初始化失败：${bankError}。` +
            `服务在运行；请确认 Bank ID 后点击「测试连接」，或点击「停止本地服务」。`,
        };
  } finally {
    fs.closeSync(logFd);
  }
}

/** What stopping touches outside this module; left out, each is the real one. */
export interface StopDeps {
  /** The command line of a process; `null` when it cannot be read. */
  readonly inspectCommand?: (pid: number) => Promise<string | null>;
  readonly isAlive?: (pid: number) => boolean;
  readonly sendSignal?: (pid: number) => void;
  readonly graceMs?: number;
  readonly pollMs?: number;
}

/**
 * Stops the locally managed hindsight-api daemon — only once the process behind its number is seen
 * to be hindsight-api. A number in the pid file outlives the process it named, and the system hands
 * it to the next process; until 2026-12-15 that process was sent the signal.
 */
export async function stopLocalHindsight(deps: StopDeps = {}): Promise<LocalServiceResult> {
  const pid = readManagedPid();
  if (pid === null) {
    return { ok: true, message: "没有由本插件管理的本地 Hindsight 进程在运行。" };
  }
  const pidFile = hindsightPidFile();
  const isAlive = deps.isAlive ?? isProcessAlive;
  const command = await (deps.inspectCommand ?? commandLineOf)(pid);

  if (command === null) {
    if (!isAlive(pid)) {
      removePidFile(pidFile, pid);
      return { ok: true, message: `PID ${pid} 的进程已经退出，无需停止。` };
    }
    return {
      ok: false,
      message: `没有停止任何进程：无法读取 PID ${pid} 的命令行，不能确认它是不是本插件启动的 hindsight-api。请稍后重试，或手动确认后结束它。`,
    };
  }
  if (!HINDSIGHT_COMMAND.test(command)) {
    // The number now belongs to something else. The record of it is stale and is cleared; the process is left alone.
    removePidFile(pidFile, pid);
    return {
      ok: false,
      message: `没有停止任何进程：PID ${pid} 现在属于「${command.slice(0, 160)}」，不是 hindsight-api（进程号已被其他进程复用）。失效的 PID 记录已清除。`,
    };
  }

  try {
    (deps.sendSignal ?? ((target: number) => process.kill(target, "SIGTERM")))(pid);
  } catch (error) {
    if (!isAlive(pid)) {
      removePidFile(pidFile, pid);
      return { ok: true, message: `PID ${pid} 的进程已经退出，无需停止。` };
    }
    return { ok: false, message: `停止进程 ${pid} 失败：${errorMessageOf(error)}。PID 记录已保留。` };
  }

  const graceMs = deps.graceMs ?? STOP_GRACE_MS;
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline && isAlive(pid)) {
    await sleep(deps.pollMs ?? POLL_MS);
  }
  if (isAlive(pid)) {
    // Said to stop and still there: the record stays, so that stopping can be tried again.
    return {
      ok: false,
      message: `已向本地 Hindsight 服务 (PID ${pid}) 发送终止信号，但 ${Math.round(graceMs / 1000)} 秒内它没有退出。可稍后再点「停止本地服务」，或在活动监视器中手动结束。`,
    };
  }
  removePidFile(pidFile, pid);
  return { ok: true, message: `已停止本地 Hindsight 服务 (PID ${pid})。` };
}
