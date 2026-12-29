import type { AgentSession, AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { resolve, sep } from "node:path";
import type { RunTelemetryRecord, TelemetryRunStatus } from "@shared/domain";
import type { RunTelemetryInput } from "../storage/telemetryInput";
import { noteCutByStop } from "../safety/notDone";
import { takeToolCallStop } from "../safety/toolStops";

/**
 * The one way a prompt's outcome is decided, shared by boss turns and worker jobs.
 *
 * Pi 1.8.0 resolves `prompt()` on provider / HTTP errors with `stopReason: "error"` on the
 * synthesized assistant message instead of throwing. So the outcome is read from the model's final
 * stop reason, never from whether the promise settled: a run that errored or was aborted is never
 * `completed`.
 */

export interface TurnCounters {
  /** Tool calls made, stopped ones included: a call the host stopped was still attempted. */
  readonly toolCalls: number;
  /** Tools that ran and failed. A call the host stopped is not among them. */
  readonly toolErrors: number;
  /** Calls the host stopped where nobody refused: a redline, the workspace boundary, a duplicate of one already done, a card nobody answered in time. */
  readonly blockedToolCalls: number;
  /** Calls the person refused — and only those: a decision nobody made is not counted here. */
  readonly rejectedToolCalls: number;
  /** Steps handed back because nobody was watching the run: they wait for the person, in the conversation. */
  readonly deferredToolCalls: number;
  /** Successful durable workspace writes completed during this turn, before artifact registration. */
  readonly writtenDeliverables: number;
  readonly errorBreakdown: Readonly<Record<string, number>>;
  readonly totalInputTokens: number;
  readonly totalOutputTokens: number;
  /** Actual context tokens reported on the first assistant response of the turn (0 if unavailable). */
  readonly firstContextTokens?: number;
  readonly lastStopReason: string | undefined;
  readonly lastErrorMessage: string | undefined;
}

function toolTargetPath(args: unknown): string | null {
  if (!args || typeof args !== "object" || Array.isArray(args)) return null;
  const values = args as Record<string, unknown>;
  const target = [values.path, values.file_path, values.filePath].find((value) => typeof value === "string");
  return typeof target === "string" && target.trim() ? target.trim() : null;
}

function hasDurableTargetPath(path: string): boolean {
  const normalized = resolve(path);
  const tempRoots = ["/tmp", "/private/tmp", "/var/folders", "/private/var/folders"];
  return !tempRoots.some((root) => normalized === root || normalized.startsWith(`${root}${sep}`));
}

/** Counts what one turn did, from Pi's events. Holds no session state and shows nothing. */
export class TurnCounter {
  private toolCalls = 0;
  private toolErrors = 0;
  private blockedToolCalls = 0;
  private rejectedToolCalls = 0;
  private deferredToolCalls = 0;
  private writtenDeliverables = 0;
  private readonly errorBreakdown: Record<string, number> = {};
  private totalInputTokens = 0;
  private totalOutputTokens = 0;
  private firstContextTokens = 0;
  private lastStopReason: string | undefined;
  private lastErrorMessage: string | undefined;
  /** Calls Pi reported the start of, so a call the host stopped is counted once whatever order the events come in. */
  private readonly startedCalls = new Set<string>();
  private readonly pendingWritePaths = new Map<string, string>();

  /**
   * @param stopAsked Says whether the host asked the engine to stop this run. A call that ends badly
   * after that was cut by the stop, whatever words it leaves — read from the host's own act, not from
   * the result. Until 2026-12-14 the words were read: `AbortError` in a real failure made it count as
   * stopped, and the engine's "Operation aborted" as a tool that failed.
   */
  constructor(private readonly stopAsked: () => boolean = () => false) {}

  readonly handle = (event: AgentSessionEvent): void => {
    if (event.type === "tool_execution_start") {
      this.startedCalls.add(event.toolCallId);
      this.toolCalls += 1;
      if (event.toolName === "write" || event.toolName === "edit") {
        const targetPath = toolTargetPath(event.args);
        if (targetPath) this.pendingWritePaths.set(event.toolCallId, targetPath);
      }
    } else if (event.type === "tool_execution_end") {
      const targetPath = this.pendingWritePaths.get(event.toolCallId);
      this.pendingWritePaths.delete(event.toolCallId);
      if (!event.isError && targetPath && hasDurableTargetPath(targetPath)) this.writtenDeliverables += 1;
      if (event.isError) {
        // A call the host stopped is an attempt, not a tool that failed; Pi reports it like one.
        const stopped = takeToolCallStop(event.toolCallId);
        // A step parked for the person stays parked whatever else ended the run, a stop included.
        if (stopped === "deferred") {
          if (!this.startedCalls.delete(event.toolCallId)) this.toolCalls += 1;
          this.deferredToolCalls += 1;
        } else if (this.stopAsked()) {
          // The run's stop cut it off — a card it waited on included, which the stop took back. Said
          // off the event to the conversation and the run's record, which see only the result.
          if (!this.startedCalls.delete(event.toolCallId)) this.toolCalls += 1;
          noteCutByStop(event);
        } else if (stopped !== undefined) {
          if (!this.startedCalls.delete(event.toolCallId)) this.toolCalls += 1;
          if (stopped === "rejected") this.rejectedToolCalls += 1;
          else this.blockedToolCalls += 1;
        } else {
          this.toolErrors += 1;
          this.errorBreakdown[event.toolName] = (this.errorBreakdown[event.toolName] ?? 0) + 1;
        }
      }
    } else if (event.type === "message_end" && event.message.role === "assistant") {
      const usage = event.message.usage;
      if (usage) {
        const turnContextTokens = (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
        if (this.firstContextTokens === 0 && turnContextTokens > 0) {
          this.firstContextTokens = turnContextTokens;
        }
        this.totalInputTokens += usage.input ?? 0;
        this.totalOutputTokens += usage.output ?? 0;
      }
      this.lastStopReason = event.message.stopReason;
      this.lastErrorMessage = event.message.errorMessage;
    }
  };

  get counters(): TurnCounters {
    return {
      toolCalls: this.toolCalls,
      toolErrors: this.toolErrors,
      blockedToolCalls: this.blockedToolCalls,
      rejectedToolCalls: this.rejectedToolCalls,
      deferredToolCalls: this.deferredToolCalls,
      writtenDeliverables: this.writtenDeliverables,
      errorBreakdown: { ...this.errorBreakdown },
      totalInputTokens: this.totalInputTokens,
      totalOutputTokens: this.totalOutputTokens,
      firstContextTokens: this.firstContextTokens,
      lastStopReason: this.lastStopReason,
      lastErrorMessage: this.lastErrorMessage,
    };
  }
}

export type PromptTurnStatus = "completed" | "truncated" | "failed" | "cancelled";

export interface PromptTurnSettlement {
  readonly status: PromptTurnStatus;
  readonly error?: string;
  /** The host ended the turn because a tool did not return after Stop. */
  readonly forced?: true;
}

export const TRUNCATED_NOTICE = "> ⚠️ 本轮输出达到模型单次长度上限，已被截断。回复「继续」可接着输出剩余内容。";
export const PROVIDER_FAILURE_FALLBACK = "模型服务调用失败，请检查模型配置、网络或 API Key。";
export const COMMAND_ONLY_NOTICE =
  "这条消息被当成扩展命令处理了，没有产生回复。去掉开头的 / 再发一次，或直接描述要做的事；历史记录不受影响。";

/** The telemetry table has three run statuses; a truncated turn completed what it could, so it counts as completed. */
export function telemetryStatusFor(status: PromptTurnStatus): TelemetryRunStatus {
  return status === "truncated" ? "completed" : status;
}

export interface SettleOptions {
  /** The host asked Pi to stop: it decides what a missing or cut-off stop reason means. */
  readonly stopAsked: boolean;
  /** The host gave up waiting on Pi and ended the turn itself. */
  readonly forced?: boolean;
}

/** Maps the model's final stop reason to the turn's outcome. */
export function settlePromptTurn(counters: TurnCounters, options: SettleOptions): PromptTurnSettlement {
  if (options.forced) return { status: "cancelled", forced: true };
  switch (counters.lastStopReason) {
    case "error":
      return { status: "failed", error: counters.lastErrorMessage?.trim() || PROVIDER_FAILURE_FALLBACK };
    case "aborted":
      return { status: "cancelled" };
    case "length":
      return { status: "truncated" };
    case undefined:
      // No assistant message at all: either the turn was stopped before the model was first asked, or
      // `prompt()` resolved without a model round because an extension command took the message.
      return options.stopAsked ? { status: "cancelled" } : { status: "failed", error: COMMAND_ONLY_NOTICE };
    case "toolUse":
      // The loop always asks the model again after tools, so a turn that stopped on a tool call was cut by Stop.
      return options.stopAsked ? { status: "cancelled" } : { status: "completed" };
    default:
      return { status: "completed" };
  }
}

export interface PromptTurnHooks {
  /** Sees every Pi event of the turn, after the counters did. */
  readonly onEvent?: (event: AgentSessionEvent) => void;
  /** Called when the model stopped on its length limit, so the person can be told it was cut short. */
  readonly onTruncated?: () => void;
  /** Says whether the host asked the engine to stop this run; absent, nothing did. */
  readonly stopAsked?: () => boolean;
  /** Identity of the run in `run_telemetry`; when given, the turn records itself. */
  readonly telemetry?: {
    readonly threadId: string;
    readonly partnerId: string;
    readonly triggerSource: RunTelemetryRecord["triggerSource"];
    readonly modelId: string;
    readonly startContextTokens: number;
    readonly record: (record: RunTelemetryInput) => Promise<unknown>;
  };
}

export interface PromptTurnResult extends PromptTurnSettlement {
  readonly counters: TurnCounters;
}

type PromptOptions = NonNullable<Parameters<AgentSession["prompt"]>[1]>;
export type TurnImage = NonNullable<PromptOptions["images"]>[number];

/**
 * Runs one prompt to the end of its turn and settles it from the stop reason. A prompt that is
 * running when `session.abort()` is called comes back `cancelled`; only a rejection of `prompt()`
 * itself propagates, as it does for a boss turn.
 */
export async function runPromptTurn(
  session: AgentSession,
  prompt: { readonly text: string; readonly images?: readonly TurnImage[] },
  hooks: PromptTurnHooks = {},
): Promise<PromptTurnResult> {
  const startedAt = Date.now();
  const counter = new TurnCounter(hooks.stopAsked);
  const unsub = session.subscribe((event) => {
    counter.handle(event);
    hooks.onEvent?.(event);
  });
  let counters: TurnCounters;
  try {
    await session.prompt(
      prompt.text,
      prompt.images && prompt.images.length > 0 ? { images: [...prompt.images] } : undefined,
    );
    counters = counter.counters;
    if (counters.lastStopReason === "length") {
      // Persisted so the notice survives reload; the history loader folds it into this assistant turn.
      session.sessionManager.appendCustomMessageEntry("jinn_truncation_notice", TRUNCATED_NOTICE, true);
      hooks.onTruncated?.();
    }
  } finally {
    unsub();
    counters ??= counter.counters;
  }
  const outcome = settlePromptTurn(counters, { stopAsked: false });
  if (hooks.telemetry) {
    const errorBreakdown: Record<string, number> = { ...counters.errorBreakdown };
    if (outcome.status === "truncated") errorBreakdown.truncated_length = (errorBreakdown.truncated_length ?? 0) + 1;
    await hooks.telemetry
      .record({
        threadId: hooks.telemetry.threadId,
        partnerId: hooks.telemetry.partnerId,
        triggerSource: hooks.telemetry.triggerSource,
        modelId: hooks.telemetry.modelId,
        startContextTokens: hooks.telemetry.startContextTokens,
        totalInputTokens: counters.totalInputTokens,
        totalOutputTokens: counters.totalOutputTokens,
        toolCalls: counters.toolCalls,
        toolErrors: counters.toolErrors,
        blockedToolCalls: counters.blockedToolCalls,
        rejectedToolCalls: counters.rejectedToolCalls,
        errorBreakdownJson: JSON.stringify(errorBreakdown),
        status: telemetryStatusFor(outcome.status),
        durationMs: Date.now() - startedAt,
      })
      .catch(() => undefined);
  }
  return { ...outcome, counters };
}
