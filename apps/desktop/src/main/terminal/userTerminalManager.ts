import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { basename, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { newId } from "@shared/ids";
import type {
  HostTerminalReadResult,
  HostTerminalSessionView,
  HostTerminalStopResult,
  HostTerminalWaitResult,
} from "@shared/hostBridge";
import type { TerminalEvent, TerminalOwnerKind, TerminalSessionInfo } from "@shared/ipc";
import { isPathInsideWorkspaces } from "../safety/pathPolicy";
import { SANDBOX_UNAVAILABLE_REASON } from "../safety/processSandbox";
import { buildWorkspaceSeatbeltProfile, isMacOsSandboxAvailable } from "../safety/seatbeltSandbox";
import { HeadlessTerminalBuffer } from "./headlessBuffer";
import { lineAfter, terminalInputFor, type PendingLine } from "./typedLine";
import {
  processExited,
  PYTHON_PTY_BRIDGE,
  resolveAgentPosixShell,
  resolveDefaultShell,
  resolvePythonBinary,
} from "./ptyBridgeScript";

const MAX_SCROLLBACK_CHARS = 120_000;
const IPC_BATCH_INTERVAL_MS = 16;
const MAX_RUNNING_AGENT_TERMINALS_PER_THREAD = 8;

interface TerminalEntry {
  info: TerminalSessionInfo;
  readonly proc: ChildProcessWithoutNullStreams;
  readonly headless: HeadlessTerminalBuffer;
  /** What is typed on the line and not run yet: known only from what this wrote, so it is gone with the terminal. */
  pendingLine: PendingLine;
  scrollback: string;
  pendingChunk: string;
  flushTimer: ReturnType<typeof setTimeout> | null;
  readonly waiters: Set<() => void>;
}

function toHostView(info: TerminalSessionInfo, pendingLine: PendingLine): HostTerminalSessionView {
  return {
    id: info.id,
    title: info.title,
    cwd: info.cwd,
    command: info.command ?? null,
    status: info.status,
    exitCode: info.exitCode,
    sandboxed: info.sandboxed,
    createdAt: info.createdAt,
    pendingLine,
  };
}

function compileWaitPattern(pattern: string): (line: string) => boolean {
  try {
    const regex = new RegExp(pattern, "iu");
    return (line) => regex.test(line);
  } catch {
    const lower = pattern.toLowerCase();
    return (line) => line.toLowerCase().includes(lower);
  }
}

/**
 * Manages real interactive POSIX PTY terminal sessions for BOTH:
 *   1. User-opened personal terminals (`owner: "user"`, unrestricted local shell — strictly
 *      invisible and unwritable to Agents to prevent Seatbelt sandbox bypass).
 *   2. Agent-managed long-running / interactive terminals (`owner: "agent"`, kernel-enforced
 *      macOS Seatbelt sandbox, backed by official `@xterm/headless` for clean de-ANSI'd snapshots
 *      and mirrored live into Jinn's Workbench with 16ms IPC output batching).
 */
export class UserTerminalManager {
  private readonly sessions = new Map<string, TerminalEntry>();
  private readonly listeners = new Set<(event: TerminalEvent) => void>();

  onEvent(listener: (event: TerminalEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(event: TerminalEvent): void {
    for (const listener of this.listeners) listener(event);
  }

  /** Creates a user-owned interactive terminal (used by Renderer Workbench UI). */
  create(input: {
    readonly cwd: string;
    readonly cols?: number;
    readonly rows?: number;
    readonly title?: string;
  }): TerminalSessionInfo {
    return this.spawnSession({
      cwd: input.cwd,
      cols: input.cols,
      rows: input.rows,
      title: input.title,
      owner: "user",
      sandboxed: false,
    });
  }

  /** Creates an Agent-owned, Seatbelt-sandboxed interactive / background PTY terminal. */
  createAgentTerminal(input: {
    readonly threadId: string;
    readonly cwd: string;
    readonly workspaces: readonly string[];
    readonly fullLocalExecution?: boolean;
    readonly command?: string;
    readonly title?: string;
    readonly cols?: number;
    readonly rows?: number;
  }): HostTerminalSessionView {
    if (!input.fullLocalExecution && !isMacOsSandboxAvailable()) {
      throw new Error(SANDBOX_UNAVAILABLE_REASON);
    }
    if (input.workspaces.length === 0) {
      throw new Error(
        "当前执行没有有效文件授权，或授权已变更，未启动受管终端。请核对文件授权并在下一轮重试；本机文件未受影响。",
      );
    }
    const resolvedCwd = resolve(input.cwd);
    if (!existsSync(resolvedCwd)) {
      throw new Error(`终端工作目录不存在：${resolvedCwd}。请确认目录路径后重试；没有启动任何进程。`);
    }
    if (!isPathInsideWorkspaces(resolvedCwd, input.workspaces)) {
      throw new Error(
        `已阻止启动终端：目录（${resolvedCwd}）不在当前对话授权工作目录范围内。请改用授权目录内路径；本机文件未受影响。`,
      );
    }
    const runningForThread = Array.from(this.sessions.values()).filter(
      (e) => e.info.owner === "agent" && e.info.threadId === input.threadId && e.info.status === "running",
    );
    if (runningForThread.length >= MAX_RUNNING_AGENT_TERMINALS_PER_THREAD) {
      throw new Error(
        `当前对话同时运行的受管终端已达上限（${MAX_RUNNING_AGENT_TERMINALS_PER_THREAD} 个）。请先调用 terminal_stop 停止不再需要的终端后再启动新进程；已有进程未受影响。`,
      );
    }

    const seatbeltProfile = input.fullLocalExecution ? undefined : buildWorkspaceSeatbeltProfile(input.workspaces);
    const trimmedCommand = input.command?.trim() || null;
    const defaultTitle = trimmedCommand ? trimmedCommand.slice(0, 32) : `${basename(resolvedCwd) || "终端"} (${input.fullLocalExecution ? "完全访问" : "沙箱"})`;
    const info = this.spawnSession({
      cwd: resolvedCwd,
      cols: input.cols ?? 120,
      rows: input.rows ?? 32,
      title: input.title?.trim() || defaultTitle,
      owner: "agent",
      sandboxed: !input.fullLocalExecution,
      threadId: input.threadId,
      command: trimmedCommand,
      seatbeltProfile,
    });
    return toHostView(info, "");
  }

  /** Lists ONLY Agent-owned terminals for `threadId` (user terminals are strictly invisible). */
  listAgentTerminals(threadId: string): readonly HostTerminalSessionView[] {
    return Array.from(this.sessions.values())
      .filter((e) => e.info.owner === "agent" && e.info.threadId === threadId)
      .map((e) => toHostView(e.info, e.pendingLine));
  }

  async readAgentTerminal(threadId: string, terminalId: string, lines = 120): Promise<HostTerminalReadResult> {
    const entry = this.requireAgentEntry(threadId, terminalId);
    const tail = await entry.headless.readTail(lines);
    return {
      session: toHostView(entry.info, entry.pendingLine),
      text: tail.text,
      totalLines: tail.totalLines,
      truncated: tail.truncated,
    };
  }

  async waitAgentTerminal(
    threadId: string,
    terminalId: string,
    options: { readonly pattern?: string; readonly timeoutMs?: number; readonly signal?: AbortSignal } = {},
  ): Promise<HostTerminalWaitResult> {
    const entry = this.requireAgentEntry(threadId, terminalId);
    const matcher = options.pattern?.trim() ? compileWaitPattern(options.pattern.trim()) : null;
    const timeoutMs = Math.max(200, Math.min(120_000, Math.round(options.timeoutMs ?? 15_000)));
    const deadline = Date.now() + timeoutMs;

    const checkNow = async (): Promise<HostTerminalWaitResult | null> => {
      const snap = await entry.headless.readTail(120);
      if (matcher) {
        const hit = snap.lines.find((line) => matcher(line));
        if (hit !== undefined) {
          return { session: toHostView(entry.info, entry.pendingLine), matched: true, reason: "matched", matchedLine: hit, tail: snap.text };
        }
      }
      if (entry.info.status === "exited") {
        return { session: toHostView(entry.info, entry.pendingLine), matched: !matcher, reason: "exited", tail: snap.text };
      }
      return null;
    };

    const immediate = await checkNow();
    if (immediate) return immediate;

    while (Date.now() < deadline) {
      if (options.signal?.aborted) {
        throw new Error("已取消等待终端输出；进程本身未受影响。");
      }
      const remaining = Math.max(10, deadline - Date.now());
      await new Promise<void>((resolveWait, rejectWait) => {
        let settled = false;
        const finish = (cb: () => void): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          entry.waiters.delete(onActivity);
          options.signal?.removeEventListener("abort", onAbort);
          cb();
        };
        const onActivity = (): void => finish(resolveWait);
        const onAbort = (): void => finish(() => rejectWait(new Error("已取消等待终端输出；进程本身未受影响。")));
        const timer = setTimeout(() => finish(resolveWait), remaining);
        entry.waiters.add(onActivity);
        options.signal?.addEventListener("abort", onAbort, { once: true });
      });
      const next = await checkNow();
      if (next) return next;
    }

    const finalSnap = await entry.headless.readTail(120);
    return { session: toHostView(entry.info, entry.pendingLine), matched: false, reason: "timeout", tail: finalSnap.text };
  }

  writeAgentTerminal(threadId: string, terminalId: string, data: string, pressEnter = false): HostTerminalSessionView {
    const entry = this.requireAgentEntry(threadId, terminalId);
    if (entry.info.status !== "running") {
      throw new Error(`终端「${entry.info.title}」已退出（退出码 ${entry.info.exitCode ?? 0}），无法继续写入；请启动新的终端会话。`);
    }
    const written = terminalInputFor(data, pressEnter);
    if (!this.write(terminalId, written)) {
      throw new Error(`终端「${entry.info.title}」的输入没有送达：进程的输入通道已经关闭。没有执行任何内容；请读取终端画面确认状态。`);
    }
    // Only now, with the input on its way, is the line what this wrote after it.
    entry.pendingLine = lineAfter(entry.pendingLine, written);
    return toHostView(entry.info, entry.pendingLine);
  }

  async stopAgentTerminal(threadId: string, terminalId: string): Promise<HostTerminalStopResult> {
    const entry = this.requireAgentEntry(threadId, terminalId);
    const exitCode = await this.terminateAndAwaitExit(entry, 1_500);
    if (entry.info.status !== "exited" && !processExited(entry.proc)) return { stopped: false, exitCode };
    this.close(terminalId);
    return { stopped: true, exitCode };
  }

  stopFullAccessTerminals(threadId?: string): void {
    for (const [id, entry] of Array.from(this.sessions.entries())) {
      if (entry.info.owner === "agent" && !entry.info.sandboxed && (threadId === undefined || entry.info.threadId === threadId)) this.close(id);
    }
  }

  stopTerminalsForThread(threadId: string): void {
    for (const [id, entry] of Array.from(this.sessions.entries())) {
      if (entry.info.owner === "agent" && entry.info.threadId === threadId) {
        this.close(id);
      }
    }
  }

  /** Whether the input reached a terminal that is still running. */
  write(sessionId: string, data: string): boolean {
    const entry = this.sessions.get(sessionId);
    if (!entry || entry.info.status !== "running" || entry.proc.killed || entry.proc.stdin.destroyed) return false;
    const payload = JSON.stringify({ t: "i", d: Buffer.from(data, "utf8").toString("base64") });
    entry.proc.stdin.write(`${payload}\n`);
    return true;
  }

  resize(sessionId: string, cols: number, rows: number): void {
    const entry = this.sessions.get(sessionId);
    if (!entry || entry.info.status !== "running" || entry.proc.killed || entry.proc.stdin.destroyed) return;
    const c = Math.max(20, Math.round(cols));
    const r = Math.max(8, Math.round(rows));
    entry.headless.resize(c, r);
    entry.proc.stdin.write(`${JSON.stringify({ t: "r", c, r })}\n`);
  }

  getSnapshot(sessionId: string): string {
    const entry = this.sessions.get(sessionId);
    if (!entry) return "";
    this.flushBatch(entry);
    return entry.scrollback;
  }

  /** Clean de-ANSI'd tail text (used by Renderer's 1-click "Quote terminal output to chat" button). */
  async getCleanTail(sessionId: string, maxLines = 80): Promise<string> {
    const entry = this.sessions.get(sessionId);
    if (!entry) return "";
    return (await entry.headless.readTail(maxLines)).text;
  }

  list(): readonly TerminalSessionInfo[] {
    return Array.from(this.sessions.values()).map((entry) => entry.info);
  }

  close(sessionId: string): boolean {
    const entry = this.sessions.get(sessionId);
    if (!entry) return false;
    this.sessions.delete(sessionId);
    this.flushBatch(entry);
    entry.headless.dispose();
    this.notifyWaiters(entry);
    try {
      if (!entry.proc.stdin.destroyed) entry.proc.stdin.end();
      if (!processExited(entry.proc)) {
        entry.proc.kill("SIGTERM");
        setTimeout(() => {
          if (!processExited(entry.proc)) {
            try { entry.proc.kill("SIGKILL"); } catch { /* already exited */ }
          }
        }, 800).unref();
      }
    } catch {
      // Ignore already exited child
    }
    this.emit({ type: "closed", sessionId });
    return true;
  }

  async dispose(): Promise<void> {
    const entries = Array.from(this.sessions.values());
    await Promise.all(
      entries.map(async (entry) => {
        await this.terminateAndAwaitExit(entry, 1_500).catch(() => undefined);
        this.close(entry.info.id);
      }),
    );
  }

  private spawnSession(input: {
    readonly cwd: string;
    readonly cols?: number;
    readonly rows?: number;
    readonly title?: string;
    readonly owner: TerminalOwnerKind;
    readonly sandboxed: boolean;
    readonly threadId?: string | null;
    readonly command?: string | null;
    readonly seatbeltProfile?: string;
  }): TerminalSessionInfo {
    const cwd = input.cwd.trim();
    if (!cwd || !existsSync(cwd)) {
      throw new Error(`终端工作目录不存在：${cwd || "(未指定)"}`);
    }

    const id = newId("term");
    const shell = input.owner === "agent" ? resolveAgentPosixShell() : resolveDefaultShell();
    const pythonBin = resolvePythonBinary();
    const cols = Math.max(20, Math.round(input.cols ?? 100));
    const rows = Math.max(8, Math.round(input.rows ?? 30));

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      TERM: "xterm-256color",
      COLORTERM: "truecolor",
      LANG: process.env.LANG ?? "en_US.UTF-8",
      ...(input.seatbeltProfile ? { JINN_SEATBELT_PROFILE: input.seatbeltProfile } : {}),
      ...(input.command ? { JINN_PTY_COMMAND: input.command } : {}),
    };

    const proc = spawn(pythonBin, ["-u", "-c", PYTHON_PTY_BRIDGE, shell, String(cols), String(rows)], {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });

    const info: TerminalSessionInfo = {
      id,
      cwd,
      title: input.title?.trim() || basename(cwd) || "终端",
      shell: basename(shell),
      owner: input.owner,
      sandboxed: input.sandboxed,
      threadId: input.threadId ?? null,
      command: input.command ?? null,
      status: "running",
      exitCode: null,
      createdAt: new Date().toISOString(),
    };

    const entry: TerminalEntry = {
      info,
      proc,
      headless: new HeadlessTerminalBuffer(cols, rows),
      pendingLine: "",
      scrollback: "",
      pendingChunk: "",
      flushTimer: null,
      waiters: new Set(),
    };
    this.sessions.set(id, entry);
    this.emit({ type: "created", session: info });

    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");

    const ingestText = (text: string): void => {
      if (!text) return;
      const combined = entry.scrollback + text;
      if (combined.length > MAX_SCROLLBACK_CHARS) {
        const cut = combined.length - MAX_SCROLLBACK_CHARS;
        const nextNewline = combined.indexOf("\n", cut);
        entry.scrollback = nextNewline >= 0 && nextNewline - cut < 2_048 ? combined.slice(nextNewline + 1) : combined.slice(cut);
      } else {
        entry.scrollback = combined;
      }
      void entry.headless.write(text).then(() => this.notifyWaiters(entry));
      entry.pendingChunk += text;
      if (!entry.flushTimer) {
        entry.flushTimer = setTimeout(() => this.flushBatch(entry), IPC_BATCH_INTERVAL_MS);
      }
    };

    proc.stdout.on("data", (chunk: Buffer) => ingestText(stdoutDecoder.write(chunk)));
    proc.stderr.on("data", (chunk: Buffer) => ingestText(stderrDecoder.write(chunk)));

    proc.on("close", (code, signal) => {
      ingestText(stdoutDecoder.end());
      ingestText(stderrDecoder.end());
      this.flushBatch(entry);
      const resolvedCode = code ?? (signal ? 128 : 0);
      entry.info = { ...entry.info, status: "exited", exitCode: resolvedCode };
      void entry.headless.flush().finally(() => {
        this.notifyWaiters(entry);
        this.emit({ type: "exit", sessionId: id, exitCode: resolvedCode });
      });
    });

    proc.on("error", (err) => {
      const msg = `\r\n[终端启动失败] ${err.message}\r\n`;
      ingestText(msg);
      this.flushBatch(entry);
      entry.info = { ...entry.info, status: "exited", exitCode: 1 };
      this.notifyWaiters(entry);
      this.emit({ type: "exit", sessionId: id, exitCode: 1 });
    });

    return info;
  }

  private flushBatch(entry: TerminalEntry): void {
    if (entry.flushTimer) {
      clearTimeout(entry.flushTimer);
      entry.flushTimer = null;
    }
    if (!entry.pendingChunk) return;
    const data = entry.pendingChunk;
    entry.pendingChunk = "";
    this.emit({ type: "data", sessionId: entry.info.id, data });
  }

  private notifyWaiters(entry: TerminalEntry): void {
    for (const wake of Array.from(entry.waiters)) wake();
  }

  private requireAgentEntry(threadId: string, terminalId: string): TerminalEntry {
    const entry = this.sessions.get(terminalId);
    if (!entry || entry.info.owner !== "agent" || entry.info.threadId !== threadId) {
      throw new Error(
        `未找到属于当前对话的受管终端（${terminalId}）。Agent 只能访问自己启动的沙箱终端，不能读写用户手动打开的本机终端；请先调用 terminal_start 启动或确认终端编号。`,
      );
    }
    return entry;
  }

  private async terminateAndAwaitExit(entry: TerminalEntry, timeoutMs: number): Promise<number | null> {
    if (entry.info.status === "exited" || processExited(entry.proc)) {
      return entry.info.exitCode ?? entry.proc.exitCode;
    }
    return new Promise<number | null>((resolveExit) => {
      let done = false;
      const finish = (code: number | null): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        entry.proc.off("exit", finish);
        resolveExit(code);
      };
      entry.proc.once("exit", finish);
      let timer = setTimeout(() => {
        try {
          entry.proc.kill("SIGKILL");
        } catch (error) {
          console.warn("Unable to confirm terminal termination", error);
        }
        if (!done) timer = setTimeout(() => finish(entry.proc.exitCode), timeoutMs);
      }, timeoutMs);
      try {
        if (!entry.proc.stdin.destroyed) entry.proc.stdin.end();
        entry.proc.kill("SIGTERM");
      } catch (error) {
        console.warn("Unable to request terminal termination", error);
        finish(entry.proc.exitCode);
      }
    });
  }
}
