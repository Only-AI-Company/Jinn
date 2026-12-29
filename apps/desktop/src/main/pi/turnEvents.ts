import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import type { ChatStreamEvent, TurnActivityPhase } from "@shared/chatStream";
import { cutByStopOf, cutByStopSentence, heldStepOf, NOT_DONE_LEAD, parkedStepRow, proposedStepOf, proposedStepRow, resultTextOf } from "../safety/notDone";
import { browserStepFactsOf } from "./browserStepFacts";
import { DENIAL_PHRASE } from "../safety/sandboxDenial";
import { redactLikelySecrets } from "../storage/redaction";
import type { StreamingSecretRestorer } from "../storage/secretMaskMap";
import { TurnCounter, type TurnCounters } from "./promptTurn";

export interface TurnSecretDisplay {
  /** Restores `[REDACTED:<KIND>_<id>]` placeholders in the local UI text stream only (never disk/LLM). */
  readonly createRestorer: (threadId: string) => StreamingSecretRestorer;
  /** Synchronous vault-aware redaction for `tool_start` `argsPreview`. */
  readonly redactPreview: (text: string, threadId: string) => string;
  /** Drops a deleted thread's reversible mappings from RAM. */
  readonly clearScope?: (threadId: string) => void;
}

/**
 * Translates one boss turn's Pi `AgentSessionEvent`s into the UI stream events (`text_delta`,
 * `tool_start` / `tool_end`, `activity`) and keeps the counters telemetry needs. It holds no session
 * state, so it is tested by feeding it synthetic events.
 */

export type { TurnCounters };

const ACTIVITY_THROTTLE_MS = 500;
/** How much of the reply's closing words a record carries: an opening, never the whole reply. */
const CLOSING_TEXT_MAX_CHARS = 200;
const REASON_MAX_CHARS = 160;
const SANDBOX_DENIED_REASON = "命令被安全策略拦截";
/** What the sandbox refused, as its own hint names it: `系统沙箱拒绝读取「…」`, `…拒绝运行「…」`. */
const SANDBOX_TARGET = /系统沙箱拒绝(运行|读取|写入|执行|访问)「([^」]+)」/;
const ERROR_LINE_PATTERN =
  /error|not permitted|denied|failed|failure|no such|cannot|can't|unable|not found|invalid|exception|timed? ?out|exited with code|无法|失败|不允许|未找到|超时|已阻止/i;
/**
 * Failures a person meets often, named in Chinese. The raw line stays in the step's output; the row
 * itself says what kind of failure it was.
 */
const KNOWN_FAILURES: readonly (readonly [RegExp, string])[] = [
  [/could not resolve host|getaddrinfo|enotfound|name or service not known|name resolution/i, "域名解析失败，请检查网址和网络"],
  [/connection timed out|timed? ?out|timeout|etimedout|esockettimedout/i, "等待超时，对方没有及时响应"],
  [/connection refused|econnrefused/i, "连接被拒绝，对方服务没有响应"],
  [/network is unreachable|no route to host|enetunreach|ehostunreach|err_internet_disconnected|err_network_changed|err_connection/i, "网络连不上，请检查网络"],
  [/certificate|err_cert|self[- ]signed|ssl/i, "安全证书校验失败"],
  [/\b429\b|too many requests|rate[- ]?limit|quota exceeded|insufficient[_ ]quota|额度不足|配额|请求过于频繁/i, "外部服务配额已用尽或触发限流，请稍后再试或切换工具"],
  [/\b401\b|\b403\b|unauthorized|invalid[_ ]api[_ ]key|authentication failed|api key.*invalid/i, "外部服务鉴权失败，请检查 API Key 或授权状态"],
  [/no such file or directory|\benoent\b/i, "找不到文件或目录"],
  [/permission denied|\beacces\b|\beperm\b|not authorized/i, "没有权限"],
  [/command not found|commandnotfound|not recognized as/i, "命令不存在或没有安装"],
  [/syntaxerror|unexpected token|parse error|unexpected end of/i, "内容格式有误，无法解析"],
  [/out of memory|heap limit|\bkilled\b|sigkill/i, "内存不足，进程被结束"],
  [/exit(?:ed with)? (?:code|status) [1-9]/i, "命令以失败状态退出"],
];

function clampLine(line: string, maxChars: number): string {
  const trimmed = line.trim();
  return trimmed.length > maxChars ? `${trimmed.slice(0, maxChars)}…` : trimmed;
}

/**
 * First line that reads like an error, else the first non-empty line — the reason a tool failed.
 * A command the system sandbox refused is named as such instead of by its raw `operation not permitted` line,
 * saying what was refused; the sandbox's wording for that is fixed, and only the sandboxed shell adds it
 * to a tool result. Failures met often are named in Chinese; the raw line stays in the output.
 */
/** The engine refused the call because its arguments did not match the tool's definition. */
const ARGUMENTS_REFUSED = /^Validation failed for tool "[^"]*":[\s\S]*?-\s*(\w+):/;

export function failureReason(result: unknown): string | undefined {
  const text = resultTextOf(result);
  // The tool's own definition refused the call before anyone judged it. For a browser call that can
  // change something, what is missing is what kind of action it is — the boss adds it and calls again.
  const refused = text.match(ARGUMENTS_REFUSED);
  if (refused) {
    return refused[1] === "intent"
      ? "助手没有写对这次操作是哪一类，没有执行；它会补上以后重来"
      : "助手给出的参数不完整或不对，没有执行";
  }
  // Held back before it ran (a boundary, or the person's own decision): said as that, not as a breakdown.
  if (text.startsWith(NOT_DONE_LEAD)) return clampLine(text.slice(NOT_DONE_LEAD.length), REASON_MAX_CHARS) || undefined;
  if (/连不上系统钥匙串/.test(text)) return "沙箱里连不上系统钥匙串，需要已保存凭据的命令在这里会失败";
  if (DENIAL_PHRASE.test(text)) {
    const refused = text.match(SANDBOX_TARGET);
    return refused ? `${SANDBOX_DENIED_REASON}（${refused[1]}「${refused[2]}」被拒绝）` : SANDBOX_DENIED_REASON;
  }
  const lines = text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) return undefined;
  const errorLine = lines.find((line) => ERROR_LINE_PATTERN.test(line)) ?? lines[0]!;
  const known = KNOWN_FAILURES.find(([pattern]) => pattern.test(errorLine));
  return known?.[1] ?? clampLine(errorLine, REASON_MAX_CHARS) ?? undefined;
}

/**
 * The one-line digest shown for a finished tool call. A failure names its reason up front; a call
 * that was held back is not called a failure. It is the one wording of a finished call: a turn that
 * is running and a conversation read back from its file both say it this way.
 */
export function toolEndSummary(toolName: string, ok: boolean, result: unknown, cutByStop?: boolean): string {
  if (ok) return `${toolName} 已完成`;
  // The run was stopped while this call ran or waited: that is the person's doing, not the call failing.
  // While the turn ran, the counters said whether the stop cut this call (`cutByStop`), from the host's
  // own act; a conversation opened again from its file has only the sentence the engine left.
  if (cutByStop ?? cutByStopSentence(resultTextOf(result))) {
    return `${toolName} 已停止：这一轮被停止`;
  }
  const reason = failureReason(result);
  if (!reason) return `${toolName} 执行出错`;
  // A step parked for the person waits for them: an outcome of its own. What follows the lead in its
  // result is written for the model — what to put in its report — so the row says only what the
  // person needs (until 2026-12-13 it quoted all of it).
  if (heldStepOf(result) === "parked") {
    return proposedStepOf(result) ? proposedStepRow(toolName) : parkedStepRow(toolName);
  }
  return resultTextOf(result).startsWith(NOT_DONE_LEAD) ? `${toolName} 未执行：${reason}` : `${toolName} 失败：${reason}`;
}

function previewCompact(value: unknown, maxChars: number): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string") {
    return clampLine(value, maxChars) || undefined;
  }
  const text = resultTextOf(value);
  if (text.trim()) return clampLine(text, maxChars);
  try {
    const serialized = JSON.stringify(value);
    if (!serialized || serialized === "{}") return undefined;
    return clampLine(serialized, maxChars);
  } catch {
    return undefined;
  }
}

/**
 * Internal and read-only local tools that do not bring untrusted third-party instructions into the
 * run: confirmed memory ledger/notes, local task/goal/rhythm/artifact/partner metadata, `tool_search`,
 * and workspace directory/search primitives (`ls`, `find`, `grep`).
 *
 * Every other tool — including `memory_search` (which spans Inbox, historical transcripts, and
 * external knowledge docs), `read` (arbitrary file content), `bash`, browser, inbox, mail,
 * partner delegation, Hindsight, and MCP tools — counts as having brought outside material in,
 * whether or not its result carries a marker (default deny).
 */
const INTERNAL_ONLY_TOOLS: ReadonlySet<string> = new Set([
  "tool_search",
  "memory_read",
  "memory_record",
  "memory_retract",
  "memory_candidates_list",
  "memory_consolidate",
  "memory_note_list",
  "memory_note_read",
  "artifact_list",
  "task_read",
  "task_update",
  "task_plan",
  "task_collaborate",
  "task_delete",
  "goal_manage",
  "rhythm_manage",
  "partner_list",
  "partner_status",
  // Changing the team is the model acting on what it already holds; the prompt it may write is
  // judged by the persona service, not by where the request came from.
  "partner_manage",
  "ls",
  "find",
  "grep",
]);

/** Local workspace file tools (still mark `untrusted` for `read`, not external third-party taint). */
const LOCAL_WORKSPACE_FILE_TOOLS: ReadonlySet<string> = new Set([
  "read",
  "write",
  "edit",
  "office_read_document",
]);

/** Whether a tool call let something from outside into the run. */
export function toolLetsOutsideIn(toolName: string): boolean {
  return !INTERNAL_ONLY_TOOLS.has(toolName);
}

export class TurnEvents {
  /** Counts what the turn did; told when the host asked for the run to stop, as the runner is. */
  private readonly counter: TurnCounter;
  private readonly textRestorer: StreamingSecretRestorer | null;
  private emittedText = false;
  /** Text since the assistant's last call began: what it closes the turn with. */
  private closing = "";
  /** Set when a tool runs after some text: the next text opens a new paragraph. */
  private needsParagraphBreak = false;
  private phase: TurnActivityPhase = "waiting_model";
  private phaseChars = 0;
  private lastPhaseEmitAt = 0;

  constructor(
    private readonly threadId: string,
    private readonly emit: (event: ChatStreamEvent) => void,
    private readonly onUntrusted: (kind: "local" | "external") => void = () => undefined,
    stopAsked: () => boolean = () => false,
    private readonly secretDisplay?: TurnSecretDisplay,
  ) {
    this.counter = new TurnCounter(stopAsked);
    this.textRestorer = secretDisplay ? secretDisplay.createRestorer(threadId) : null;
    this.emit({ type: "activity", threadId, phase: "waiting_model" });
  }

  readonly handle = (event: AgentSessionEvent): void => {
    // The counters see every event first; what follows is only what the interface shows.
    this.counter.handle(event);
    if (event.type === "message_update") {
      this.onMessageUpdate(event);
    } else if (event.type === "message_end") {
      this.flush();
    } else if (event.type === "tool_execution_start") {
      this.flush();
      this.onToolStart(event.toolCallId, event.toolName, event.args);
    } else if (event.type === "tool_execution_end") {
      if (toolLetsOutsideIn(event.toolName)) {
        this.onUntrusted(LOCAL_WORKSPACE_FILE_TOOLS.has(event.toolName) ? "local" : "external");
      }
      this.onToolEnd(event.toolCallId, event.toolName, event.isError, event.result, cutByStopOf(event));
    }
  };

  /** Flushes any buffered trailing text held while checking for a split `[REDACTED:...]` placeholder. */
  flush(): void {
    const tail = this.textRestorer?.flush() ?? "";
    if (tail) this.emitTextDelta(tail);
  }

  get counters(): TurnCounters {
    return this.counter.counters;
  }

  /**
   * The opening of what the assistant said after its last call — the reply's closing words, for a
   * record read without the conversation. Empty when it said nothing after its last call.
   */
  get closingText(): string {
    const text = this.closing.replace(/\s+/g, " ").trim();
    return text.length > CLOSING_TEXT_MAX_CHARS ? `${text.slice(0, CLOSING_TEXT_MAX_CHARS - 1)}…` : text;
  }

  /**
   * Clears the previous run's closing words. A turn can carry several runs (host re-prompts, model
   * recovery); what the last run said must never be mixed with what this one says — a promise from
   * an earlier run would otherwise keep judging every later run.
   */
  beginRun(): void {
    this.closing = "";
  }

  private emitTextDelta(rawDelta: string): void {
    if (!rawDelta) return;
    // Tool calls after a text segment end that paragraph: the model's next text starts a new one.
    const delta =
      this.needsParagraphBreak && this.emittedText && !rawDelta.startsWith("\n")
        ? `\n\n${rawDelta}`
        : rawDelta;
    this.needsParagraphBreak = false;
    this.emittedText = true;
    this.emit({ type: "text_delta", threadId: this.threadId, delta });
  }

  private onMessageUpdate(event: Extract<AgentSessionEvent, { type: "message_update" }>): void {
    const sub = event.assistantMessageEvent;
    if (sub.type === "text_delta" && sub.delta) {
      // Kept as the model wrote it, placeholders and all: it goes into records outside the conversation,
      // which never see a secret put back.
      if (this.closing.length < CLOSING_TEXT_MAX_CHARS * 2) this.closing += sub.delta;
      const restored = this.textRestorer ? this.textRestorer.push(sub.delta) : sub.delta;
      if (restored) this.emitTextDelta(restored);
      this.onActivity("writing", sub.delta.length);
    } else if (sub.type === "text_end") {
      this.flush();
    } else if (sub.type === "thinking_delta" && sub.delta) {
      this.onActivity("thinking", sub.delta.length);
    }
  }

  private onToolStart(toolCallId: string, toolName: string, args: unknown): void {
    if (this.emittedText) this.needsParagraphBreak = true;
    // What was said before a call is not the reply's closing words.
    this.closing = "";
    const rawPreview = previewCompact(args, 500) ?? "";
    this.emit({
      type: "tool_start",
      threadId: this.threadId,
      toolCallId,
      toolName,
      summary: `调用 ${toolName}`,
      // Shown in the conversation the moment a call starts: a key passed in the arguments is masked here.
      argsPreview: this.secretDisplay ? this.secretDisplay.redactPreview(rawPreview, this.threadId) : redactLikelySecrets(rawPreview),
    });
    this.onActivity("running_tool", 0, toolName);
  }

  private onToolEnd(toolCallId: string, toolName: string, isError: boolean, result: unknown, cutByStop: boolean): void {
    const details = typeof result === "object" && result !== null ? (result as { details?: unknown }).details : undefined;
    const browserStep = browserStepFactsOf(details);
    // Pi reports a call the host held back like a tool that failed; the step is told apart here.
    const held = isError ? heldStepOf(result) : undefined;
    this.emit({
      type: "tool_end",
      threadId: this.threadId,
      toolCallId,
      toolName,
      ok: !isError,
      ...(held ? { held } : {}),
      ...(isError && cutByStop ? { stopped: true as const } : {}),
      summary: toolEndSummary(toolName, !isError, result, cutByStop),
      outputPreview: previewCompact(result, 800),
      ...(browserStep ? { browserStep } : {}),
    });
    // The tool result goes back to the model, which is now the thing being waited on.
    this.onActivity("waiting_model", 0);
  }

  /** Phase changes are emitted at once; size updates inside a phase are throttled to stay cheap. */
  private onActivity(phase: TurnActivityPhase, deltaChars: number, toolName?: string): void {
    const now = Date.now();
    this.phaseChars = phase === this.phase ? this.phaseChars + deltaChars : deltaChars;
    if (phase !== this.phase || now - this.lastPhaseEmitAt >= ACTIVITY_THROTTLE_MS) {
      this.phase = phase;
      this.lastPhaseEmitAt = now;
      this.emitActivity(toolName);
    }
  }

  private emitActivity(toolName?: string): void {
    this.emit({
      type: "activity",
      threadId: this.threadId,
      phase: this.phase,
      chars: this.phase === "thinking" || this.phase === "writing" ? this.phaseChars : undefined,
      toolName,
    });
  }
}
