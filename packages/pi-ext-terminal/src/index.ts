import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  contributePromptSection,
  getJinnHostBridge,
  getToolHostBridge,
  type HostTerminalSessionView,
  type JinnHostBridge,
  type ToolRiskClassifier,
} from "../../host-sdk/src/index";
import { classifyTerminalCommand } from "./risk";

/**
 * What the host says is typed on the terminal's line and not run yet; `null` when that is not known.
 * A terminal the host does not have says nothing: the write fails by itself, and nothing runs.
 */
async function lineBeingTyped(bridge: Pick<JinnHostBridge["terminal"], "list">, sessionId: string, terminalId: string): Promise<string | null> {
  if (!terminalId) return "";
  const mine = await bridge.list(sessionId).catch(() => null);
  if (mine === null) return null;
  // `null` is the host's own word for "not known", and is kept apart from a host that says nothing.
  const line = mine.find((terminal) => terminal.id === terminalId)?.pendingLine;
  return line === undefined ? "" : line;
}

function formatTerminalSummary(session: HostTerminalSessionView): string {
  const status = session.status === "running" ? "运行中" : `已退出(${session.exitCode ?? 0})`;
  const cmd = session.command ? ` | 命令: ${session.command}` : "";
  return `[${session.id}] ${session.title} (${status}, ${session.sandboxed ? "沙箱受控" : "完全访问"}) | cwd=${session.cwd}${cmd}`;
}

/**
 * Standard Pi 1.8.0 Package: Jinn Managed Interactive Terminal Extension.
 *
 * Complements Pi's native one-shot `bash` tool with persistent PTY sessions governed by the effective local execution policy
 * backed by official `@xterm/headless` clean screen rendering and mirrored live into Jinn's
 * right-hand Workbench pane.
 *
 * Security boundary (Decision 2026-12-06):
 * - Every Agent-managed terminal runs inside macOS Seatbelt locked to authorized workspaces.
 * - User-opened personal terminals are completely invisible and unwritable through this extension.
 * - Outward commands (`git push`, `npm publish`, `deploy`, etc.) trigger Redline 2 approval.
 * - Outputs pass through `@jinn/pi-ext-safety` Redline 3 secret redaction and >16KB blob spill.
 */
export default function jinnTerminalExtension(pi: ExtensionAPI): void {
  const registeredSessions = new Set<string>();

  const registerClassifiers = (sessionId: string): void => {
    if (registeredSessions.has(sessionId)) return;
    const bridge = getJinnHostBridge();
    if (!bridge) return;
    registeredSessions.add(sessionId);

    const startClassifier: ToolRiskClassifier = (input) => {
      const command = typeof input.command === "string" ? input.command : "";
      return classifyTerminalCommand(command);
    };
    // Read only. The line is what the host wrote to the terminal and has not seen run: it is
    // asked of the host, which keeps it with the terminal, so a key sent with the parameters left
    // at their defaults or a rebuilt extension cannot lose it. When the host cannot say — the
    // terminal could not be listed, or a key the host cannot read changed the line — the write is
    // asked about, since what Enter would run is not known.
    const writeClassifier: ToolRiskClassifier = async (input) => {
      const termId = typeof input.terminalId === "string" ? input.terminalId.trim() : "";
      const data = typeof input.data === "string" ? input.data : "";
      const typed = await lineBeingTyped(bridge.terminal, sessionId, termId);
      if (typed === null) {
        return {
          irreversibleOutward: true,
          category: "publish",
          labelHint: "终端这一行前面有一次读不懂的按键（补全、退格或历史），按回车前请核对屏幕",
        };
      }
      return classifyTerminalCommand(`${typed}${data}`);
    };
    bridge.safety.registerRiskClassifier(sessionId, "terminal_start", startClassifier);
    bridge.safety.registerRiskClassifier(sessionId, "terminal_write", writeClassifier);
  };

  pi.on("session_start", (_event, ctx) => {
    registerClassifiers(ctx.sessionManager.getSessionId());
  });

  pi.on("before_agent_start", async (event, ctx) => {
    const sessionId = ctx.sessionManager.getSessionId();
    registerClassifiers(sessionId);
    const bridge = getJinnHostBridge();
    if (!bridge) return undefined;
    const terminals = pi.getActiveTools().includes("terminal_read") ? await bridge.terminal.list(sessionId).catch(() => []) : [];
    const activeTerminals = terminals.filter((t) => t.status === "running");
    // Empty when the last one stopped, so the section leaves the prompt again.
    contributePromptSection(
      event,
      "terminals",
      activeTerminals.length === 0
        ? ""
        : ["## 当前对话运行中的受管终端", ...activeTerminals.map((t) => `- ${formatTerminalSummary(t)}`)].join("\n"),
    );
  });

  const terminalLoadout = {
    exposure: "deferred" as const,
    namespace: {
      name: "terminal",
      aliases: ["终端", "pty"],
      description: "本机受管终端：启动、读取、输入、等待、停止长驻服务或交互式命令行",
    },
  };

  pi.registerTool({
    name: "terminal_start",
    ...terminalLoadout,
    label: "启动受管终端",
    description:
      "Start a persistent PTY terminal for dev servers, watchers, or interactive CLIs. Runs under the current session's effective local execution policy visible in Jinn's Workbench; use native `bash` for quick one-shot commands instead.",
    annotations: { readOnlyHint: false, openWorldHint: false },
    parameters: Type.Object({
      command: Type.Optional(
        Type.String({
          description:
            "Optional command to run inside the login shell (e.g. 'pnpm dev' or 'python3 -m http.server 8765'). Omit to open an interactive shell.",
        }),
      ),
      cwd: Type.Optional(
        Type.String({ description: "Working directory inside the effective file authorization. Defaults to the conversation's execution directory." }),
      ),
      title: Type.Optional(Type.String({ description: "Short human-readable tab title shown in the Workbench." })),
    }),
    execute: async (_id, params, signal, _onUpdate, ctx) => {
      const bridge = getToolHostBridge(signal);
      if (!bridge) throw new Error("Jinn 终端宿主未连接，请重启应用后再试。");
      const session = await bridge.terminal.start({
        sessionId: ctx.sessionManager.getSessionId(),
        cwd: params.cwd,
        command: params.command,
        title: params.title,
      });
      return {
        content: [
          {
            type: "text" as const,
            text: `已启动受管终端并同步到右侧工作台：\n${formatTerminalSummary(session)}\n\n可使用 terminal_wait 等待启动就绪日志，用 terminal_read 查看干净屏幕输出，结束后请调用 terminal_stop 释放端口。`,
          },
        ],
        details: { session },
      };
    },
  });

  pi.registerTool({
    name: "terminal_read",
    ...terminalLoadout,
    label: "读取终端画面",
    description:
      "Read clean ANSI-free output from a managed terminal, or list this conversation's terminals. Omit terminalId to list all terminals owned by this conversation.",
    annotations: { readOnlyHint: true, openWorldHint: false },
    parameters: Type.Object({
      terminalId: Type.Optional(
        Type.String({ description: "Target terminal id (e.g. 'term-xxxx'). Omit to list all terminals for this conversation." }),
      ),
      lines: Type.Optional(
        Type.Number({ description: "Maximum number of trailing screen lines to read (default 120, max 1000)." }),
      ),
    }),
    execute: async (_id, params, signal, _onUpdate, ctx) => {
      const bridge = getToolHostBridge(signal);
      if (!bridge) throw new Error("Jinn 终端宿主未连接，请重启应用后再试。");
      const sessionId = ctx.sessionManager.getSessionId();
      if (!params.terminalId?.trim()) {
        const list = await bridge.terminal.list(sessionId);
        return {
          content: [
            {
              type: "text" as const,
              text:
                list.length === 0
                  ? "当前对话还没有启动任何受管终端。可调用 terminal_start 启动长驻服务或交互式终端。"
                  : `当前对话的受管终端（${list.length}）：\n${list.map((s) => `- ${formatTerminalSummary(s)}`).join("\n")}`,
            },
          ],
          details: { terminals: list },
        };
      }
      const res = await bridge.terminal.read({
        sessionId,
        terminalId: params.terminalId.trim(),
        lines: params.lines,
      });
      const body = res.text || "（终端暂无可见输出）";
      const note = res.truncated ? `\n[仅展示末尾 ${params.lines ?? 120} 行，总计 ${res.totalLines} 行]` : "";
      return {
        content: [{ type: "text" as const, text: `${formatTerminalSummary(res.session)}\n\n${body}${note}` }],
        details: res,
      };
    },
  });

  pi.registerTool({
    name: "terminal_wait",
    ...terminalLoadout,
    label: "等待终端就绪",
    description:
      "Wait for a string or regex pattern in a managed terminal's output, process exit, or timeout. Example patterns: 'Local:.*http://' or 'listening on'.",
    annotations: { readOnlyHint: true, openWorldHint: false },
    parameters: Type.Object({
      terminalId: Type.String({ description: "Target managed terminal id." }),
      pattern: Type.Optional(
        Type.String({ description: "Regex or plain substring to wait for in clean terminal lines. Omit to wait for process exit." }),
      ),
      timeoutMs: Type.Optional(
        Type.Number({ description: "Maximum wait time in milliseconds (default 15000, max 120000)." }),
      ),
    }),
    execute: async (_id, params, signal, _onUpdate, ctx) => {
      const bridge = getToolHostBridge(signal);
      if (!bridge) throw new Error("Jinn 终端宿主未连接，请重启应用后再试。");
      const res = await bridge.terminal.wait(
        {
          sessionId: ctx.sessionManager.getSessionId(),
          terminalId: params.terminalId.trim(),
          pattern: params.pattern,
          timeoutMs: params.timeoutMs,
        },
        signal,
      );
      const header =
        res.reason === "matched"
          ? `已匹配到目标输出：${res.matchedLine ?? ""}`
          : res.reason === "exited"
            ? `终端进程已退出（退出码 ${res.session.exitCode ?? 0}）`
            : `等待超时（仍处于 ${res.session.status} 状态）`;
      return {
        content: [
          {
            type: "text" as const,
            text: `${formatTerminalSummary(res.session)}\n${header}\n\n${res.tail || "（暂无输出）"}`,
          },
        ],
        details: res,
      };
    },
  });

  pi.registerTool({
    name: "terminal_write",
    ...terminalLoadout,
    // One at a time, and before the next call is judged: what a write means depends on what was
    // written before it, and that is known only once the write before has run or failed.
    executionMode: "sequential",
    label: "向终端输入",
    description:
      "Send text input or control keys ('ctrl+c', 'ctrl+d', 'ctrl+z', 'ctrl+l') to a running Agent-managed terminal. IMPORTANT: text is appended with Enter (\r) by default and executes immediately — set pressEnter:false for character-exact input.",
    annotations: { readOnlyHint: false, openWorldHint: false },
    parameters: Type.Object({
      terminalId: Type.String({ description: "Target managed terminal id." }),
      data: Type.String({ description: "Input text or control key name ('ctrl+c', 'ctrl+d', 'ctrl+z', 'ctrl+l')." }),
      pressEnter: Type.Optional(Type.Boolean({ description: "Append Enter (\\r) after text input. Defaults to true unless sending a control key." })),
    }),
    execute: async (_id, params, signal, _onUpdate, ctx) => {
      const bridge = getToolHostBridge(signal);
      if (!bridge) throw new Error("Jinn 终端宿主未连接，请重启应用后再试。");
      const termId = params.terminalId.trim();
      const pressEnter = params.pressEnter ?? true;
      const session = await bridge.terminal.write({
        sessionId: ctx.sessionManager.getSessionId(),
        terminalId: termId,
        data: params.data,
        pressEnter,
      });
      return {
        content: [{ type: "text" as const, text: `已写入输入到终端：${formatTerminalSummary(session)}` }],
        details: { session },
      };
    },
  });

  pi.registerTool({
    name: "terminal_stop",
    ...terminalLoadout,
    label: "停止受管终端",
    description:
      "Request termination of a managed terminal and report whether its main process exited. Check dependent services separately.",
    annotations: { readOnlyHint: false, openWorldHint: false },
    parameters: Type.Object({
      terminalId: Type.String({ description: "Target managed terminal id to stop." }),
    }),
    execute: async (_id, params, signal, _onUpdate, ctx) => {
      const bridge = getToolHostBridge(signal);
      if (!bridge) throw new Error("Jinn 终端宿主未连接，请重启应用后再试。");
      const termId = params.terminalId.trim();
      const res = await bridge.terminal.stop(ctx.sessionManager.getSessionId(), termId);
      return {
        content: [
          {
            type: "text" as const,
            text: res.stopped
              ? `终端 ${termId} 的主进程已退出。子进程和端口状态未核实。`
              : `已请求停止终端 ${termId}，尚未确认退出。请先查看终端状态再决定是否重试。`,
          },
        ],
        details: { ...res, ok: res.stopped, outcome: res.stopped ? "success" : "unknown" },
      };
    },
  });
}
