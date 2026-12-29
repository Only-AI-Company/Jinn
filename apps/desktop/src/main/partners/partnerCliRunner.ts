import { spawn } from "node:child_process";
import { accessSync, constants, existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import {
  ACP_RUNTIME_PRESETS,
  CLI_RUNTIME_PRESETS,
  type DiscoveredLocalAgent,
} from "@shared/runtimePresets";
import type { ChildProcess, ChildProcessWithoutNullStreams } from "node:child_process";
import {
  requireSandboxedStart,
  sandboxedChildEnv,
  sandboxedHandle,
} from "../safety/processSandbox";

const NATIVE_ENV_KEYS = [
  "HOME", "USER", "LOGNAME", "PATH", "TMPDIR", "TMP", "TEMP", "SHELL", "TERM", "TERM_PROGRAM",
  "LANG", "LC_ALL", "LC_CTYPE", "SSL_CERT_FILE", "SSL_CERT_DIR",
] as const;

/** Native partner processes read sign-in state from their declared files, never inherited API keys. */
export function nativePartnerChildEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of NATIVE_ENV_KEYS) {
    const value = baseEnv[key];
    if (value !== undefined) env[key] = value;
  }
  return sandboxedChildEnv(env);
}

export interface StartPartnerProcessInput {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly authorizedRoots: readonly string[];
  readonly ownSignIns: readonly string[];
  readonly readOnlyWorkspace: boolean;
  /** Only an explicit Owner local-execution grant may skip Seatbelt. */
  readonly fullLocalExecution?: boolean;
}

/** Applies one process policy to CLI and ACP, preserving a direct start only for explicit full access. */
export function startPartnerProcess(input: StartPartnerProcessInput): ChildProcessWithoutNullStreams {
  const useFullLocal = input.fullLocalExecution === true && !input.readOnlyWorkspace;
  const sandbox = useFullLocal
    ? { command: input.command, args: [...input.args] }
    : requireSandboxedStart(input.command, input.args, input.authorizedRoots, {
        kind: "worker",
        ownSignIns: input.ownSignIns,
        ownStateDirs: ownStateDirsFromSignIns(input.ownSignIns),
        readOnlyWorkspace: input.readOnlyWorkspace,
        readOnlyRoots: input.readOnlyWorkspace
          ? [...new Set([input.cwd, ...input.authorizedRoots].filter((root) => resolve(root) !== "/"))]
          : [],
      });
  const child = spawn(sandbox.command, [...sandbox.args], {
    cwd: input.cwd,
    env: nativePartnerChildEnv(),
    stdio: ["pipe", "pipe", "pipe"],
    detached: true,
  });
  return sandboxedHandle(child);
}

/** Each stdout / stderr stream retains 256 KiB head + 256 KiB tail to prevent unbounded memory growth. */
const STREAM_HEAD_BYTES = 256 * 1024;
const STREAM_TAIL_BYTES = 256 * 1024;

function expandTilde(rawPath: string, home: string): string {
  const trimmed = rawPath.trim();
  if (trimmed.startsWith("~/")) return resolve(home, trimmed.slice(2));
  return resolve(trimmed);
}

function isExecutableFile(filePath: string): boolean {
  if (!existsSync(filePath)) return false;
  try {
    if (!statSync(filePath).isFile()) return false;
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function collectNvmBinDirs(home: string): readonly string[] {
  const dirs: string[] = [];
  if (process.env.NVM_BIN) dirs.push(process.env.NVM_BIN);
  const versionsDir = join(home, ".nvm", "versions", "node");
  if (!existsSync(versionsDir)) return dirs;
  try {
    const entries = readdirSync(versionsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    for (const version of entries) {
      dirs.push(join(versionsDir, version, "bin"));
    }
  } catch {
    // Ignore unreadable nvm directory.
  }
  return dirs;
}

export function findExecutable(
  binaryName: string,
  extraPaths: readonly string[] = [],
  home = homedir(),
): string | null {
  const trimmed = binaryName.trim();
  if (!trimmed) return null;
  if (isAbsolute(trimmed) || trimmed.includes("/")) {
    const expanded = expandTilde(trimmed, home);
    return isExecutableFile(expanded) ? expanded : null;
  }
  const candidates: string[] = [
    ...extraPaths.map((p) => expandTilde(p, home)),
    join(home, ".local", "bin", trimmed),
    ...collectNvmBinDirs(home).map((dir) => join(dir, trimmed)),
    join(home, ".npm-global", "bin", trimmed),
    `/opt/homebrew/bin/${trimmed}`,
    `/opt/homebrew/share/npm/bin/${trimmed}`,
    `/usr/local/bin/${trimmed}`,
    `/usr/bin/${trimmed}`,
  ];
  for (const pathEnv of (process.env.PATH ?? "").split(":")) {
    if (pathEnv) candidates.push(join(pathEnv, trimmed));
  }
  for (const candidate of candidates) {
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}

/**
 * Directories under the home directory an external worker owns from its sign-in list:
 * a file sign-in owns its parent directory, while a directory sign-in (e.g. `.zcode` or
 * `.gemini/antigravity-cli`) owns only itself so sibling credentials stay closed.
 */
export function ownStateDirsFromSignIns(signInPaths: readonly string[]): string[] {
  const dirs = new Set<string>();
  for (const raw of signInPaths) {
    const trimmed = raw.trim().replace(/\\/g, "/").replace(/\/+$/, "");
    if (!trimmed) continue;
    const base = trimmed.split("/").pop() ?? "";
    const parent = dirname(trimmed);
    const owned = base.includes(".") && parent && parent !== "." ? parent : trimmed;
    if (owned && owned !== ".") dirs.add(owned);
  }
  return [...dirs];
}

function hasAnySignInPath(signInPaths: readonly string[], home: string): boolean {
  return signInPaths.some((rel) => {
    const trimmed = rel.trim();
    if (!trimmed || trimmed.startsWith("/") || trimmed.includes("..")) return false;
    return existsSync(join(home, trimmed));
  });
}

/**
 * Scans local PATH, standard user bin directories, and preset `.app` paths against the SSOT
 * `ACP_RUNTIME_PRESETS` and `CLI_RUNTIME_PRESETS`. Pure filesystem read — never launches agents
 * and never reads credential contents.
 */
export function discoverLocalAgents(home = homedir()): readonly DiscoveredLocalAgent[] {
  const results: DiscoveredLocalAgent[] = [];

  for (const preset of ACP_RUNTIME_PRESETS) {
    const resolvedPath = findExecutable(preset.command, preset.probePaths, home);
    results.push({
      presetId: preset.id,
      name: preset.name,
      description: preset.description,
      runtime: "acp",
      command: preset.command,
      args: preset.args,
      signInPaths: preset.signInPaths,
      installed: resolvedPath !== null,
      resolvedPath,
      signInDetected: hasAnySignInPath(preset.signInPaths, home),
      ...(preset.installUrl ? { installUrl: preset.installUrl } : {}),
      ...(preset.installCommand ? { installCommand: preset.installCommand } : {}),
      ...(preset.loginCommand ? { loginCommand: preset.loginCommand } : {}),
    });
  }

  for (const preset of CLI_RUNTIME_PRESETS) {
    const resolvedPath = findExecutable(preset.command, preset.probePaths, home);
    results.push({
      presetId: preset.id,
      name: preset.name,
      description: preset.description,
      runtime: "cli",
      command: preset.command,
      args: preset.args,
      signInPaths: preset.signInPaths,
      installed: resolvedPath !== null,
      resolvedPath,
      signInDetected: hasAnySignInPath(preset.signInPaths, home),
      ...(preset.installUrl ? { installUrl: preset.installUrl } : {}),
      ...(preset.installCommand ? { installCommand: preset.installCommand } : {}),
      ...(preset.loginCommand ? { loginCommand: preset.loginCommand } : {}),
    });
  }

  return results.sort((a, b) => {
    const rank = (item: DiscoveredLocalAgent): number =>
      item.installed && item.signInDetected ? 0 : item.installed ? 1 : 2;
    const diff = rank(a) - rank(b);
    if (diff !== 0) return diff;
    return a.name.localeCompare(b.name, "zh-CN");
  });
}

class BoundedStreamBuffer {
  private headChunks: Buffer[] = [];
  private headBytes = 0;
  private tailChunks: Buffer[] = [];
  private tailBytes = 0;
  private droppedBytes = 0;

  /** True once the middle of the stream had to be dropped (head+tail window overflowed). */
  get truncated(): boolean {
    return this.droppedBytes > 0;
  }

  push(chunk: Buffer): void {
    if (this.headBytes < STREAM_HEAD_BYTES) {
      const remaining = STREAM_HEAD_BYTES - this.headBytes;
      if (chunk.length <= remaining) {
        this.headChunks.push(chunk);
        this.headBytes += chunk.length;
        return;
      }
      this.headChunks.push(chunk.subarray(0, remaining));
      this.headBytes += remaining;
      chunk = chunk.subarray(remaining);
    }
    this.tailChunks.push(chunk);
    this.tailBytes += chunk.length;
    while (this.tailBytes > STREAM_TAIL_BYTES && this.tailChunks.length > 0) {
      const excess = this.tailBytes - STREAM_TAIL_BYTES;
      const first = this.tailChunks[0]!;
      if (first.length <= excess) {
        this.tailChunks.shift();
        this.tailBytes -= first.length;
        this.droppedBytes += first.length;
      } else {
        this.tailChunks[0] = first.subarray(excess);
        this.tailBytes -= excess;
        this.droppedBytes += excess;
      }
    }
  }

  toString(): string {
    const head = Buffer.concat(this.headChunks).toString("utf8");
    if (this.tailChunks.length === 0) return head;
    const tail = Buffer.concat(this.tailChunks).toString("utf8");
    if (this.droppedBytes === 0) return head + tail;
    return `${head}\n... [省略中间 ${this.droppedBytes} 字节输出] ...\n${tail}`;
  }
}

export interface RunCliProcessInput {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly authorizedRoots: readonly string[];
  readonly ownSignIns: readonly string[];
  readonly readOnlyWorkspace: boolean;
  readonly fullLocalExecution?: boolean;
  readonly timeoutMs: number;
  readonly stdinText?: string;
  readonly onStarted?: () => void;
  readonly registerCancel: (cancelFn: () => void) => void;
  /** Optional raw streaming output observer for live job UI diagnostics. */
  readonly onOutputChunk?: (stream: "stdout" | "stderr", text: string) => void;
}

export interface CliProcessOutput {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  /** The stdout window dropped its middle: the full final answer is NOT recoverable from here. */
  readonly stdoutTruncated: boolean;
  /** False only when cancellation/timeout termination could not confirm the process group exited. */
  readonly exitConfirmed: boolean;
}

export async function runCliProcess(input: RunCliProcessInput): Promise<CliProcessOutput> {
  return new Promise<CliProcessOutput>((resolvePromise, rejectPromise) => {
    const child = startPartnerProcess(input);
    if (child.pid !== undefined) input.onStarted?.();
    let inputFailed = false;
    const stdoutBuf = new BoundedStreamBuffer();
    const stderrBuf = new BoundedStreamBuffer();
    let timedOut = false;
    let settled = false;
    let terminationPromise: Promise<KillProcessGroupResult> | null = null;

    const settle = (exitCode: number | null, exitConfirmed: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise({
        stdout: stdoutBuf.toString(),
        stderr: stderrBuf.toString(),
        exitCode: inputFailed ? null : exitCode,
        timedOut,
        stdoutTruncated: stdoutBuf.truncated,
        exitConfirmed,
      });
    };

    const killGroup = (): void => {
      if (!terminationPromise) {
        terminationPromise = killProcessGroupAndWait(child, { graceMs: 2_000 });
        void terminationPromise.then((res) => {
          if (!settled) settle(res.exitCode, res.confirmedExited);
        });
      }
    };

    // A child can exit before reading a large prompt. Never publish output for an incomplete input.
    child.stdin.once("error", () => {
      inputFailed = true;
      if (!settled) killGroup();
    });
    child.stdin.end(input.stdinText);
    input.registerCancel(killGroup);

    const timer = setTimeout(() => {
      timedOut = true;
      killGroup();
    }, input.timeoutMs);
    timer.unref();

    child.stdout?.on("data", (chunk: Buffer) => {
      stdoutBuf.push(chunk);
      try {
        input.onOutputChunk?.("stdout", chunk.toString("utf8"));
      } catch {
        // Progress observer errors must never break CLI execution.
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderrBuf.push(chunk);
      try {
        input.onOutputChunk?.("stderr", chunk.toString("utf8"));
      } catch {
        // Progress observer errors must never break CLI execution.
      }
    });

    child.once("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectPromise(err);
    });

    child.once("close", (code) => {
      if (settled) return;
      if (terminationPromise) {
        void terminationPromise.then((res) => settle(code, res.confirmedExited));
        return;
      }
      // Reap any orphaned grandchildren left in the detached process group even after leader close.
      if (child.pid !== undefined && isProcessGroupAlive(child.pid)) {
        void killProcessGroupAndWait(child, { graceMs: 1_000, killWaitMs: 1_000 }).then((res) => {
          settle(code, res.confirmedExited);
        });
        return;
      }
      settle(code, true);
    });
  });
}

export interface ExtractedCliOutcome {
  readonly text: string;
  readonly sessionId: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

/** A room publishes to other models. Neither diagnostics nor intermediate items are answers. */
export function roomCliAnswer(stdout: string): string | null {
  let answer: string | null = null;
  let completed = false;
  const lines = stdout.trim().split(/\r?\n/);
  for (const line of lines) {
    let event: unknown;
    try { event = JSON.parse(line); }
    catch { return null; }
    if (!isRecord(event) || completed || event.is_error === true) return null;
    if (event.type === "result" && lines.length === 1 && event.subtype === "success") {
      return typeof event.result === "string" ? event.result.trim() || null : null;
    }
    if (event.type === "error" || event.type === "turn.failed") return null;
    if (event.type === "item.completed" && isRecord(event.item) && event.item.type === "agent_message") {
      answer = typeof event.item.text === "string" ? event.item.text.trim() : null;
    }
    if (event.type === "turn.completed") completed = true;
  }
  return completed && answer ? answer : null;
}

function extractTextFromJson(obj: Record<string, unknown>): string | null {
  for (const key of ["result", "text", "output", "response", "final_message", "content"]) {
    const val = obj[key];
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  if (isRecord(obj.message) && typeof obj.message.content === "string" && obj.message.content.trim()) {
    return obj.message.content.trim();
  }
  if (isRecord(obj.item) && typeof obj.item.text === "string" && obj.item.text.trim()) {
    return obj.item.text.trim();
  }
  return null;
}

function extractSessionIdFromJson(obj: Record<string, unknown>): string | null {
  for (const key of ["session_id", "sessionId", "thread_id", "threadId"]) {
    const val = obj[key];
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  return null;
}

/**
 * Extracts final assistant text and optional external session ID from headless CLI stdout.
 * Supports single JSON object (`claude -p --output-format json`, `zcode -p --json`) and JSONL
 * event streams (`codex exec --json`), falling back cleanly to plain stdout/stderr.
 */
export function extractCliOutcome(stdout: string, stderr: string): ExtractedCliOutcome {
  const trimmed = stdout.trim();
  if (!trimmed) {
    return { text: stderr.trim(), sessionId: null };
  }

  // 1. Try whole-document JSON first.
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (isRecord(parsed)) {
      const text = extractTextFromJson(parsed);
      const sessionId = extractSessionIdFromJson(parsed);
      if (text) return { text, sessionId };
    }
  } catch {
    // Fall through to JSONL line parsing.
  }

  // 2. Try JSONL (scan lines, keeping the latest session ID and assistant text).
  const lines = trimmed.split("\n").map((l) => l.trim()).filter(Boolean);
  let lastText: string | null = null;
  let lastSessionId: string | null = null;
  let parsedAnyJson = false;
  for (const line of lines) {
    if (!line.startsWith("{")) continue;
    try {
      const parsed = JSON.parse(line) as unknown;
      if (!isRecord(parsed)) continue;
      parsedAnyJson = true;
      const sid = extractSessionIdFromJson(parsed);
      if (sid) lastSessionId = sid;
      const txt = extractTextFromJson(parsed);
      if (txt) lastText = txt;
    } catch {
      // Ignore non-JSON log lines mixed into stdout.
    }
  }

  if (parsedAnyJson && lastText) {
    return { text: lastText, sessionId: lastSessionId };
  }
  return { text: trimmed, sessionId: lastSessionId };
}

/**
 * Signals the whole process group of a detached child, so tool grandchildren it spawned die with
 * it — a bare `child.kill` reaches only the group leader and leaves workers running (J01). Falls
 * back to the child alone where group signals are unavailable or refused, and stays silent when
 * nothing is left to signal.
 */
export function killProcessGroup(child: ChildProcess, signal: NodeJS.Signals = "SIGTERM"): void {
  const pid = child.pid;
  if (pid === undefined) return;
  try {
    process.kill(-pid, signal);
    return;
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === "ESRCH") return; // Nothing left in that group.
  }
  // Some platforms refuse group signals; the child itself is still worth a try.
  try {
    child.kill(signal);
  } catch {
    // Already exited.
  }
}

export interface KillProcessGroupOptions {
  readonly graceMs?: number;
  readonly killWaitMs?: number;
}

export interface KillProcessGroupResult {
  readonly confirmedExited: boolean;
  readonly escalatedToSigkill: boolean;
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | null;
}

/** Returns true when at least one process remains alive in the detached process group `-pid`. */
export function isProcessGroupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    const code = (error as { code?: string }).code;
    return code === "EPERM";
  }
}

const inflightProcessGroupKills = new WeakMap<ChildProcess, Promise<KillProcessGroupResult>>();

/**
 * Sends SIGTERM to the detached process group, waits for BOTH the child process and any
 * grandchildren in `-pid` to exit, escalates to SIGKILL after graceMs if anything remains alive,
 * and returns whether termination was confirmed. Concurrent callers for the same `child` share
 * one single termination sequence.
 */
export function killProcessGroupAndWait(
  child: ChildProcess,
  options: KillProcessGroupOptions = {},
): Promise<KillProcessGroupResult> {
  const existing = inflightProcessGroupKills.get(child);
  if (existing) return existing;

  const task = performKillProcessGroupAndWait(child, options).finally(() => {
    inflightProcessGroupKills.delete(child);
  });
  inflightProcessGroupKills.set(child, task);
  return task;
}

async function performKillProcessGroupAndWait(
  child: ChildProcess,
  options: KillProcessGroupOptions,
): Promise<KillProcessGroupResult> {
  const graceMs = options.graceMs ?? 2_000;
  const killWaitMs = options.killWaitMs ?? 1_500;
  const pid = child.pid;
  const isGroupGone = (): boolean => {
    const leaderExited = child.exitCode !== null || child.signalCode !== null;
    if (!leaderExited) return false;
    if (pid === undefined) return true;
    return !isProcessGroupAlive(pid);
  };

  if (isGroupGone()) {
    return { confirmedExited: true, escalatedToSigkill: false, exitCode: child.exitCode, signalCode: child.signalCode };
  }

  const waitForGroupExit = (timeoutMs: number): Promise<boolean> =>
    new Promise<boolean>((resolve) => {
      if (isGroupGone()) {
        resolve(true);
        return;
      }
      let settled = false;
      const finish = (gone: boolean): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutTimer);
        clearInterval(pollTimer);
        child.off("exit", check);
        child.off("close", check);
        resolve(gone);
      };
      const check = (): void => {
        if (isGroupGone()) finish(true);
      };
      const timeoutTimer = setTimeout(() => finish(isGroupGone()), timeoutMs);
      timeoutTimer.unref?.();
      const pollTimer = setInterval(check, 25);
      pollTimer.unref?.();
      child.once("exit", check);
      child.once("close", check);
    });

  killProcessGroup(child, "SIGTERM");
  const exitedAfterTerm = await waitForGroupExit(graceMs);
  if (exitedAfterTerm) {
    return { confirmedExited: true, escalatedToSigkill: false, exitCode: child.exitCode, signalCode: child.signalCode };
  }
  killProcessGroup(child, "SIGKILL");
  const exitedAfterKill = await waitForGroupExit(killWaitMs);
  return {
    confirmedExited: exitedAfterKill,
    escalatedToSigkill: true,
    exitCode: child.exitCode,
    signalCode: child.signalCode,
  };
}
