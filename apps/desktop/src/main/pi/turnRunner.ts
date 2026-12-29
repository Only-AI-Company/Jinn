import type { AgentSession, AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import type { GoalRunOutcomeVerdict, TelemetryTriggerSource, ThreadRecord } from "@shared/domain";
import type { RunTelemetryInput } from "../storage/telemetryInput";
import type { ChatStreamEvent, TurnEndStatus } from "@shared/chatStream";
import { modelKeyFor, resolveThinkingLevelForTier, type ModelRecoveryPolicy } from "../providers/modelPolicy";
import {
  classifyInferenceError,
  cleanupIncompleteAttempt,
  fallbackNoticeText,
  inferenceErrorLabel,
  MODEL_RECOVERY_ENTRY,
  modelRecoveryFailureError,
  recoveryContinuationText,
  type InferenceErrorClassification,
  type InferenceErrorKind,
  type RecoveryContinuation,
} from "./inferenceRecovery";
import { settlePromptTurn, telemetryStatusFor, PROVIDER_FAILURE_FALLBACK, TRUNCATED_NOTICE, type TurnCounters, type TurnImage } from "./promptTurn";
import { retireSession } from "./sessionRetire";
import {
  classifyPromisedButNotDone,
  GOAL_OUTCOME_GATE_CONTINUATION_TEXT,
  MAX_NEEDS_ACTION_CONTINUES,
  NEEDS_ACTION_CONTINUATION_TEXT,
  NEEDS_ACTION_ENTRY,
  NEEDS_ACTION_STALL_NOTICE,
} from "./needsAction";
import { TurnEvents, type TurnSecretDisplay } from "./turnEvents";

export type { TurnImage } from "./promptTurn";

/**
 * Runs one boss turn on a Pi `AgentSession`: `prompt()` → stop-reason → telemetry → `turn_end`.
 * The outcome itself comes from `settlePromptTurn`, the same judgement a worker job gets.
 *
 * Pi's cancel is cooperative: it hands tools an abort signal and still awaits their return. A tool
 * that never returns would leave the turn open forever, so the host may end the turn itself through
 * `stop.force`; the turn is then bookkept as cancelled exactly once, and its session is taken out of
 * use for good.
 */

export interface TurnOutcome {
  readonly status: TurnEndStatus;
  readonly error?: string;
  /** The host ended the turn because a tool did not return after Stop. */
  readonly forced?: true;
  /** The host ended the turn because its wall-clock timeout elapsed. */
  readonly timedOut?: true;
  /** Optional machine-readable code supplied by an observer that stopped this turn (the one an observer may define). */
  readonly stopCode?: string;
  /** Messages the user sent into this turn that never reached the model. */
  readonly undeliveredSteers?: number;
  /** Non-zero tool failure/policy-stop counts during this turn, surfaced for background run visibility. */
  readonly toolErrors?: number;
  readonly blockedToolCalls?: number;
  readonly rejectedToolCalls?: number;
  /** Steps handed back because nobody was watching: they wait for the person. */
  readonly deferredToolCalls?: number;
  readonly writtenDeliverables?: number;
  /**
   * How often the host re-prompted a turn that promised action but made no tool call (S0
   * anti-stall). Absent when the turn never needed one.
   */
  readonly needsActionContinues?: number;
  /** The host stopped re-prompting: the model kept promising without acting. */
  readonly stalled?: true;
  /**
   * The opening of what the assistant said after its last call, as the model wrote it (secrets stay
   * placeholders). For a record read without the conversation; absent when it said nothing.
   */
  readonly summary?: string;
  readonly goalOutcomeVerdict?: GoalRunOutcomeVerdict;
}

export interface TurnStopRequest {
  readonly reason: string;
  readonly code?: string;
}

export interface TurnObserverFinishResult {
  readonly patch?: Partial<RunTelemetryInput>;
  /** Set true when this observer persisted the settled telemetry record itself. */
  readonly handled?: boolean;
}

/**
 * Pluggable turn lifecycle observer. Keeps cross-cutting concerns (budget guardrails, live run
 * lifecycle persistence, etc.) completely outside `turnRunner.ts`.
 */
export interface TurnObserver {
  onStart?(): Promise<void> | void;
  /** A failed required start (e.g. atomic task claim) prevents the model from running. */
  readonly requiredStart?: boolean;
  onEvent?(
    event: AgentSessionEvent,
    counters: TurnCounters,
    requestStop: (stop: TurnStopRequest) => void,
  ): void;
  onFinish?(
    telemetry: RunTelemetryInput,
    outcome: TurnOutcome,
  ): Promise<TurnObserverFinishResult | void> | TurnObserverFinishResult | void;
}

export interface ModelTurnContext {
  readonly thread: ThreadRecord;
  readonly session: AgentSession;
  /** Identifies this turn in `turn_start` / `turn_end`; a later turn on the same thread gets another. */
  readonly turnId: string;
  readonly modelId: string;
  readonly triggerSource: TelemetryTriggerSource;
  readonly startContextTokens: number;
  readonly rhythmId?: string | null;
  readonly goalId?: string | null;
  /** Optional wall-clock ceiling in ms; triggers cooperative Stop + grace force-end and reports `timedOut`. */
  readonly timeoutMs?: number;
  readonly emit: (event: ChatStreamEvent) => void;
  /** Host bookkeeping that must land before `turn_end` is emitted (release the running flag, reconcile thread state). */
  readonly settle: () => Promise<void>;
  /** Runs after `turn_end` has been emitted; maintenance work must not extend the turn lifecycle. */
  readonly afterTurnEnd?: () => void | Promise<void>;
  /** Pi may move the session file; the host re-binds the thread to it. */
  readonly onSessionFileChanged: (sessionFile: string) => Promise<void>;
  /**
   * Takes a force-ended turn's session out of use for good: nothing reuses it, and the Pi run behind
   * it — which may still be alive — never writes to the thread's session file again.
   */
  readonly abandon: (session: AgentSession) => void | Promise<void>;
  /** A tool handed the model something from outside during the run. */
  readonly markUntrusted: (session: AgentSession, kind?: "local" | "external") => void;
  readonly recordTelemetry: (record: RunTelemetryInput) => Promise<unknown>;
  /** Optional pluggable observers notified across start, session events, and settlement. */
  readonly observers?: readonly TurnObserver[];
  /**
   * When present, a recoverable inference failure (429 / quota / 5xx / stream cut) may switch to the
   * next capability-checked fallback model and continue this same turn on the persisted session tree.
   */
  readonly modelRecovery?: ModelRecoveryPolicy;
  /**
   * S0 anti-stall: true when this thread still owes active work, read fresh from SQLite when a turn
   * promises action without any tool call. Absent on callers without the probe — the gate stays closed.
   */
  readonly hasActiveWork?: () => Promise<boolean>;
  readonly checkGoalProgress?: (counters: TurnCounters) => Promise<{ readonly verdict: GoalRunOutcomeVerdict; readonly reasons: readonly string[] }>;
  /** Optional local UI streaming restorer + vault-aware argsPreview redactor. */
  readonly secretDisplay?: TurnSecretDisplay;
}

/** How the host stops a turn: it first asks Pi, and gives up waiting only when Pi does not come back. */
export interface TurnStop {
  readonly requested: Promise<void>;
  /** Whether the host has asked the engine to stop — read at the moment a call ends, not after a tick. */
  readonly isAsked: () => boolean;
  readonly force: Promise<void>;
  readonly isTimedOut: () => boolean;
  readonly triggerObserverStop: (stop: TurnStopRequest) => void;
  readonly observerStop: () => TurnStopRequest | null;
  /** Closes steer acceptance the moment the model finishes, before async session rebind (13). */
  readonly markClosing: () => void;
}

/** A turn as the host holds it while it runs: what Stop may ask of it, and how it comes out. */
export interface RunningTurn {
  readonly turnId: string;
  readonly outcome: Promise<TurnOutcome>;
  /** Set once the host asked Pi to stop; no more messages are steered into a turn that is stopping. */
  stopping: boolean;
  /** Set once the host gave up waiting for Pi and ended the turn itself. */
  forced: boolean;
  /** Asks Pi to stop. Steers only sit in Pi's queue, so they are taken back at once. */
  requestStop(): void;
  /** Ends the turn from the host side while Pi is still busy. Only ever called after `requestStop()`. */
  forceEnd(): void;
}

/**
 * Takes back the user messages that only sit in Pi's queue, and says how many there were. Pi delivers
 * a steer before the next model round; one still queued when the turn stops never reached the model.
 */
function reclaimSteers(session: AgentSession): number {
  const { steering } = session.clearQueue();
  return steering.length;
}

async function rebindSessionFile(ctx: ModelTurnContext): Promise<void> {
  const sessionFile = ctx.session.sessionFile;
  if (sessionFile) await ctx.onSessionFileChanged(sessionFile).catch(() => undefined);
}

async function resolveOutcome(ctx: ModelTurnContext, events: TurnEvents, stopAsked: boolean): Promise<TurnOutcome> {
  await rebindSessionFile(ctx);
  const outcome = settlePromptTurn(events.counters, { stopAsked });
  if (outcome.status === "truncated") {
    // Persisted so the notice survives reload; the history loader folds it into this assistant turn.
    ctx.session.sessionManager.appendCustomMessageEntry("jinn_truncation_notice", TRUNCATED_NOTICE, true);
    ctx.emit({ type: "text_delta", threadId: ctx.thread.id, delta: `\n\n${TRUNCATED_NOTICE}` });
  }
  const summary = events.closingText;
  return summary ? { ...outcome, summary } : outcome;
}

/** Starts the turn and returns the handle Stop acts on; the outcome is also reported as `turn_end`. */
export function startModelTurn(
  ctx: ModelTurnContext,
  prompt: { readonly text: string; readonly images?: readonly TurnImage[] },
): RunningTurn {
  let askStop: () => void = () => undefined;
  let giveUp: () => void = () => undefined;
  let timedOut = false;
  let observerStopReq: TurnStopRequest | null = null;
  let stopping = false;
  let stopAsked = false;
  let forced = false;
  const requested = new Promise<void>((resolve) => {
    askStop = resolve;
  });
  const force = new Promise<void>((resolve) => {
    giveUp = resolve;
  });
  const requestStop = (): void => {
    if (stopping) return;
    stopping = true;
    stopAsked = true;
    // Cancels a run that exists. One that has not started yet ignores this; it is stopped when it
    // starts (see the `agent_start` listener in `runModelTurn`), because Pi's abort leaves no trace.
    void ctx.session.abort().catch(() => undefined);
    askStop();
  };
  const forceEnd = (): void => {
    if (!stopping || forced) return;
    forced = true;
    giveUp();
  };
  let graceTimer: NodeJS.Timeout | undefined;
  const outcome = runModelTurn(ctx, prompt, {
    requested,
    isAsked: () => stopAsked,
    force,
    isTimedOut: () => timedOut,
    triggerObserverStop: (req) => {
      if (observerStopReq || stopping) return;
      observerStopReq = req;
      requestStop();
      graceTimer = setTimeout(() => {
        if (!forced) forceEnd();
      }, 3_000);
      graceTimer.unref();
    },
    observerStop: () => observerStopReq,
    markClosing: () => {
      stopping = true;
    },
  });
  void outcome.finally(() => {
    if (graceTimer) clearTimeout(graceTimer);
  });
  const turn: RunningTurn = {
    turnId: ctx.turnId,
    outcome,
    get stopping() {
      return stopping;
    },
    set stopping(v: boolean) {
      stopping = v;
    },
    get forced() {
      return forced;
    },
    set forced(v: boolean) {
      forced = v;
    },
    requestStop,
    forceEnd,
  };
  if (ctx.timeoutMs && ctx.timeoutMs > 0) {
    const timeoutTimer = setTimeout(() => {
      if (turn.stopping) return;
      timedOut = true;
      void stopTurn(turn, 3_000);
    }, ctx.timeoutMs);
    timeoutTimer.unref();
    void turn.outcome.finally(() => clearTimeout(timeoutTimer));
  }
  // The turn reports through `turn_end`; this only keeps an unexpected rejection from becoming an unhandled one.
  void turn.outcome.catch(() => undefined);
  return turn;
}

// Exponential backoff base for same-model transport retries: 2s -> 4s -> 8s.
const SAME_MODEL_RETRY_DELAY_MS = 2_000;
/**
 * How often a transport interruption is retried on the same model in one turn. Three retries with
 * exponential backoff (2s, 4s, 8s) absorb multi-second upstream blips without looping forever.
 */
const MAX_SAME_MODEL_RETRIES = 3;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms).unref();
  });
}

/**
 * Stops a turn the way Stop does: Pi is asked first, and only a turn still running after `graceMs` —
 * a tool of its ignored the cancel — is ended from the host. Resolves once the turn is over either way.
 */
export async function stopTurn(turn: RunningTurn, graceMs: number): Promise<"ended" | "forced"> {
  turn.requestStop();
  const ended = await Promise.race([turn.outcome.then(() => true, () => true), delay(graceMs).then(() => false)]);
  if (ended) return "ended";
  turn.forceEnd();
  // A forced turn is bookkept without waiting on Pi, so this is only the few steps to `turn_end`.
  await turn.outcome.catch(() => undefined);
  return "forced";
}

async function runModelTurn(
  ctx: ModelTurnContext,
  prompt: { readonly text: string; readonly images?: readonly TurnImage[] },
  stop: TurnStop,
): Promise<TurnOutcome> {
  const startedAt = Date.now();
  const startedAtIso = new Date(startedAt).toISOString();
  const observers = ctx.observers ?? [];
  const events = new TurnEvents(ctx.thread.id, ctx.emit, (kind) => ctx.markUntrusted(ctx.session, kind), stop.isAsked, ctx.secretDisplay);
  let runStarted = false;
  let stopAsked = false;
  let undeliveredSteers = 0;
  let outcome: TurnOutcome = { status: "completed" };
  let forced = false;
  let runSettled: Promise<unknown> = Promise.resolve();
  // S0 anti-stall bookkeeping: the next run is the host's "act now" re-prompt, and how many have gone.
  let needsActionPending = false;
  let needsActionContinues = 0;
  let goalOutcomeGatePending = false;
  let goalOutcomeGateReasons: readonly string[] = [];
  let goalProgressContinues = 0;
  let goalOutcomeVerdict: GoalRunOutcomeVerdict | undefined;
  // Failover bookkeeping: which models this turn already used, how many switches happened, why.
  let modelId = ctx.modelId;
  let fallbackSwitches = 0;
  let sameModelRetries = 0;
  const recoveryBreakdown: Record<string, number> = {};
  const attemptedModels = new Set<string>();
  {
    const sessionModel = ctx.session.model;
    if (sessionModel) attemptedModels.add(modelKeyFor(sessionModel.provider, sessionModel.id));
  }
  const timedOutOutcome = (): TurnOutcome => ({
    status: "failed",
    timedOut: true,
    error: `任务执行超时（超过 ${Math.max(1, Math.round((ctx.timeoutMs ?? 0) / 1000))} 秒），已自动中止。`,
  });
  const tryModelFallback = async (
    classification: InferenceErrorClassification,
  ): Promise<RecoveryContinuation | null> => {
    const policy = ctx.modelRecovery;
    if (!policy || stop.isAsked() || stop.isTimedOut()) return null;
    if (fallbackSwitches >= policy.maxSwitches) return null;
    if (policy.tier === "critical" && !policy.allowQualityDowngrade) return null;
    const next = policy.nextFallback(
      attemptedModels,
      ctx.session.getContextUsage()?.tokens ?? ctx.startContextTokens,
    );
    if (!next) return null;
    // The failed/partial tail (half-streamed tool call included) leaves model context; the raw tree
    // stays append-only. Executed tool results earlier in the turn remain, so nothing is replayed.
    cleanupIncompleteAttempt(ctx.session);
    attemptedModels.add(modelKeyFor(next.selection.provider, next.selection.modelId));
    try {
      await ctx.session.setModel(next.model);
      ctx.session.setThinkingLevel(resolveThinkingLevelForTier(next.model, policy.tier));
    } catch {
      // A candidate that cannot be applied right now (credentials moved, model removed) is skipped;
      // the next fallback in the chain is tried instead.
      return tryModelFallback(classification);
    }
    if (stop.isAsked() || stop.isTimedOut()) return null;
    const toModelId = `${next.selection.provider}/${next.selection.modelId}`;
    const reasonLabel = inferenceErrorLabel(classification.kind);
    fallbackSwitches += 1;
    recoveryBreakdown.model_fallback = (recoveryBreakdown.model_fallback ?? 0) + 1;
    const reasonKey = `model_fallback_${classification.kind}`;
    recoveryBreakdown[reasonKey] = (recoveryBreakdown[reasonKey] ?? 0) + 1;
    ctx.emit({
      type: "activity",
      threadId: ctx.thread.id,
      phase: "waiting_model",
      notice: fallbackNoticeText({ fromModelId: modelId, toModelId, reasonLabel }),
    });
    const continuation: RecoveryContinuation = {
      fromModelId: modelId,
      toModelId,
      kind: classification.kind,
      reasonLabel,
    };
    modelId = toModelId;
    return continuation;
  };
  const tryRecovery = async (classification: InferenceErrorClassification): Promise<RecoveryContinuation | null> => {
    if (stop.isAsked() || stop.isTimedOut()) return null;
    const fallback = await tryModelFallback(classification);
    if (fallback) return fallback;
    // No usable fallback: transient transport failures may recover on the current model.
    // One retry for the entire host turn, never for quota/auth/invalid requests or user cancellation.
    if (!ctx.modelRecovery || sameModelRetries >= MAX_SAME_MODEL_RETRIES || stop.isAsked() || stop.isTimedOut()
      || !["stream_interrupted", "timeout"].includes(classification.kind)) return null;
    cleanupIncompleteAttempt(ctx.session);
    const reasonLabel = inferenceErrorLabel(classification.kind);
    ctx.emit({
      type: "activity", threadId: ctx.thread.id, phase: "retrying",
      notice: `原模型 ${modelId} 因${reasonLabel}中断，稍后将基于已完成结果续跑（第 ${sameModelRetries + 1} 次，最多 ${MAX_SAME_MODEL_RETRIES} 次）`,
    });
    // Exponential backoff across retries (2s, 4s, 8s) so repeated attempts don't hammer a transient blip.
    const retryDelayMs = SAME_MODEL_RETRY_DELAY_MS * (2 ** sameModelRetries);
    await Promise.race([delay(retryDelayMs), stop.requested]);
    if (!stop.isAsked() && !stop.isTimedOut()) {
      sameModelRetries += 1;
      recoveryBreakdown.model_retry = sameModelRetries;
      const key = `model_retry_${classification.kind}`;
      recoveryBreakdown[key] = (recoveryBreakdown[key] ?? 0) + 1;
    }
    return { fromModelId: modelId, toModelId: modelId, kind: classification.kind, reasonLabel };
  };
  const failedOutcomeWithGuidance = async (
    message: string,
    classification: InferenceErrorClassification,
  ): Promise<TurnOutcome> => {
    const policy = ctx.modelRecovery;
    await rebindSessionFile(ctx);
    return {
      status: "failed",
      error: modelRecoveryFailureError({
        originalError: sameModelRetries ? message + `\n\n原模型续跑 ${sameModelRetries} 次后仍未恢复，已停止自动重试；请基于已有结果继续。` : message,
        tier: policy?.tier ?? "reasoning",
        allowQualityDowngrade: policy?.allowQualityDowngrade ?? true,
        switches: fallbackSwitches,
        hadPolicy: Boolean(policy),
        hasCandidates: (policy?.fallbackCandidates.length ?? 0) > 0,
        kind: classification.kind,
      }),
    };
  };

  const onEvent = (event: AgentSessionEvent): void => {
    if (event.type === "agent_start") {
      runStarted = true;
      // A stop that landed before the run existed is lost by Pi; it takes effect now that it can.
      if (stopAsked) void ctx.session.abort().catch(() => undefined);
    }
    events.handle(event);
    for (const observer of observers) {
      try {
        observer.onEvent?.(event, events.counters, stop.triggerObserverStop);
      } catch {
        // An observer failure must never break the running turn.
      }
    }
  };
  const unsub = ctx.session.subscribe(onEvent);
  void stop.requested.then(() => {
    stopAsked = true;
    undeliveredSteers += reclaimSteers(ctx.session);
  });

  let continuation: RecoveryContinuation | null = null;
  try {
    for (const observer of observers) {
      if (!observer.onStart) continue;
      try { await observer.onStart(); } catch (error) {
        if (observer.requiredStart) throw error;
      }
    }
    for (;;) {
      if (stop.isAsked() || stop.isTimedOut()) {
        stop.markClosing();
        outcome = stop.isTimedOut() ? timedOutOutcome() : { status: "cancelled" };
        break;
      }
      // This run's reply is judged on its own words: the previous run's closing text is dropped,
      // or an earlier run's promise would keep firing the anti-stall gate (S0 review fix).
      events.beginRun();
      const run = continuation
        ? ctx.session.sendCustomMessage(
            {
              customType: MODEL_RECOVERY_ENTRY,
              content: [{ type: "text", text: recoveryContinuationText(continuation, events.counters.toolCalls) }],
              display: false,
              details: { fromModelId: continuation.fromModelId, toModelId: continuation.toModelId, reason: continuation.kind },
            },
            { triggerTurn: true },
          )
        : needsActionPending
          ? ctx.session.sendCustomMessage(
              {
                customType: NEEDS_ACTION_ENTRY,
                content: [{ type: "text", text: NEEDS_ACTION_CONTINUATION_TEXT }],
                display: false,
                details: { attempt: needsActionContinues },
              },
              { triggerTurn: true },
          )
          : goalOutcomeGatePending
            ? ctx.session.sendCustomMessage(
                {
                  customType: "jinn_goal_outcome_gate",
                  content: [{ type: "text", text: `${GOAL_OUTCOME_GATE_CONTINUATION_TEXT}\n宿主诊断：${goalOutcomeGateReasons.join("；")}` }],
                  display: false,
                  details: { attempt: goalProgressContinues },
                },
                { triggerTurn: true },
              )
            : ctx.session.prompt(
              prompt.text,
              prompt.images && prompt.images.length > 0 ? { images: [...prompt.images] } : undefined,
            );
      needsActionPending = false;
      goalOutcomeGatePending = false;
      continuation = null;
      let runError: unknown;
      let runFailed = false;
      // Carries the run's rejection, so a run abandoned below that fails later is still observed.
      runSettled = run.then(
        () => undefined,
        (error: unknown) => {
          runError = error;
          runFailed = true;
        },
      );
      const first = await Promise.race([runSettled.then(() => "run" as const), stop.force.then(() => "force" as const)]);
      if (first === "force") {
        stop.markClosing();
        forced = true;
        outcome = stop.isTimedOut() ? { ...timedOutOutcome(), forced: true } : { status: "cancelled", forced: true };
        break;
      }
      if (runFailed) {
        const message = runError instanceof Error ? runError.message : String(runError);
        if (stop.isTimedOut()) {
          stop.markClosing();
          outcome = timedOutOutcome();
          break;
        }
        const classification = classifyInferenceError(message, { stopReason: events.counters.lastStopReason });
        if (classification.recoverable) {
          const switched = await tryRecovery(classification);
          if (switched) {
            continuation = switched;
            continue;
          }
          stop.markClosing();
          outcome = await failedOutcomeWithGuidance(message, classification);
          break;
        }
        stop.markClosing();
        await rebindSessionFile(ctx);
        outcome = /abort/i.test(message) ? { status: "cancelled" } : { status: "failed", error: message };
        break;
      }
      const settled = settlePromptTurn(events.counters, { stopAsked });
      if (settled.status === "failed" && !stopAsked && !stop.isTimedOut()) {
        const message = settled.error ?? PROVIDER_FAILURE_FALLBACK;
        const classification = classifyInferenceError(message, { stopReason: events.counters.lastStopReason });
        if (classification.recoverable) {
          const switched = await tryRecovery(classification);
          if (switched) {
            continuation = switched;
            continue;
          }
          stop.markClosing();
          outcome = await failedOutcomeWithGuidance(message, classification);
          break;
        }
      }
      // S0 anti-stall: a completed turn with zero tool calls that promises to act is idling. When
      // the thread still owes active work, the host re-prompts — bounded; every other shape of
      // turn (tools used, blocked, rejected, deferred, truncated, failed) never enters here.
      if (
        settled.status === "completed" &&
        needsActionContinues < MAX_NEEDS_ACTION_CONTINUES &&
        !stopAsked &&
        !stop.isTimedOut() &&
        events.counters.toolCalls === 0 &&
        events.counters.blockedToolCalls === 0 &&
        events.counters.rejectedToolCalls === 0 &&
        events.counters.deferredToolCalls === 0 &&
        ctx.hasActiveWork !== undefined &&
        classifyPromisedButNotDone(events.closingText) &&
        (await ctx.hasActiveWork().catch(() => false))
      ) {
        needsActionPending = true;
        needsActionContinues += 1;
        recoveryBreakdown.needs_action_continue = needsActionContinues;
        ctx.emit({
          type: "activity",
          threadId: ctx.thread.id,
          phase: "retrying",
          notice: `上一条回复只承诺行动但没有执行任何工具调用，宿主自动续推（第 ${needsActionContinues}/${MAX_NEEDS_ACTION_CONTINUES} 次）。`,
        });
        continue;
      }
      if (settled.status === "completed" && !stopAsked && !stop.isTimedOut() && ctx.checkGoalProgress && goalProgressContinues < 1) {
        const progress = await ctx.checkGoalProgress(events.counters);
        goalOutcomeVerdict = progress.verdict;
        if (progress.verdict === "no_progress") {
          goalOutcomeGateReasons = progress.reasons;
          goalOutcomeGatePending = true;
          goalProgressContinues += 1;
          recoveryBreakdown.goal_outcome_gate = goalProgressContinues;
          ctx.emit({
            type: "activity",
            threadId: ctx.thread.id,
            phase: "retrying",
            notice: `目标进展核验未发现实质推进，宿主自动续推（第 ${goalProgressContinues} 次）。`,
          });
          continue;
        }
      }
      if (goalProgressContinues > 0 && settled.status === "completed" && !stopAsked && !stop.isTimedOut() && ctx.checkGoalProgress) {
        const progress = await ctx.checkGoalProgress(events.counters);
        goalOutcomeVerdict = progress.verdict;
      }
      stop.markClosing();
      outcome = await resolveOutcome(ctx, events, stopAsked);
      if (goalOutcomeVerdict) outcome = { ...outcome, goalOutcomeVerdict };
      if (stop.isTimedOut() && outcome.status === "cancelled") outcome = timedOutOutcome();
      // Still promising after the last re-prompt: say so in the conversation and on the record.
      if (
        needsActionContinues > 0 &&
        settled.status === "completed" &&
        events.counters.toolCalls === 0 &&
        events.counters.blockedToolCalls === 0 &&
        events.counters.rejectedToolCalls === 0 &&
        events.counters.deferredToolCalls === 0 &&
        classifyPromisedButNotDone(events.closingText)
      ) {
        ctx.session.sessionManager.appendCustomMessageEntry("jinn_stall_notice", NEEDS_ACTION_STALL_NOTICE, true);
        ctx.emit({ type: "text_delta", threadId: ctx.thread.id, delta: `\n\n${NEEDS_ACTION_STALL_NOTICE}` });
        outcome = { ...outcome, needsActionContinues, stalled: true };
      } else if (needsActionContinues > 0) {
        outcome = { ...outcome, needsActionContinues };
      }
      break;
    }
  } catch (error) {
    await rebindSessionFile(ctx);
    const message = error instanceof Error ? error.message : String(error);
    outcome = stop.isTimedOut()
      ? timedOutOutcome()
      : /abort/i.test(message)
        ? { status: "cancelled" }
        : { status: "failed", error: message };
  } finally {
    // The thread still counts as running, so nothing more can be queued: what is queued now never reached the model.
    undeliveredSteers += reclaimSteers(ctx.session);
    if (undeliveredSteers > 0) outcome = { ...outcome, undeliveredSteers };
    if (forced && runStarted) {
      // Pi may have moved the session file while the turn ran; the thread must point at where its history is.
      await rebindSessionFile(ctx);
      unsub();
      await Promise.resolve(ctx.abandon(ctx.session)).catch(() => undefined);
      await retireSession(ctx.session);
    } else if (forced) {
      // The run behind this turn has not started, and may still. Disposing now would remove the very
      // listener that stops it, so it is only taken out of use; it is disposed once the run has settled.
      await Promise.resolve(ctx.abandon(ctx.session)).catch(() => undefined);
      void runSettled
        .finally(() => {
          unsub();
          return retireSession(ctx.session);
        })
        .catch(() => undefined);
    } else {
      unsub();
    }
    await ctx.settle();
    const obsStop = stop.observerStop();
    if (obsStop && outcome.status !== "failed") {
      outcome = {
        ...outcome,
        status: "cancelled",
        error: obsStop.reason,
        ...(obsStop.code ? { stopCode: obsStop.code } : {}),
      };
    }
    const counters = events.counters;
    if (counters.writtenDeliverables > 0) outcome = { ...outcome, writtenDeliverables: counters.writtenDeliverables };
    if (counters.toolErrors > 0 || counters.blockedToolCalls > 0 || counters.rejectedToolCalls > 0 || counters.deferredToolCalls > 0) {
      outcome = {
        ...outcome,
        ...(counters.toolErrors > 0 ? { toolErrors: counters.toolErrors } : {}),
        ...(counters.blockedToolCalls > 0 ? { blockedToolCalls: counters.blockedToolCalls } : {}),
        ...(counters.rejectedToolCalls > 0 ? { rejectedToolCalls: counters.rejectedToolCalls } : {}),
        ...(counters.deferredToolCalls > 0 ? { deferredToolCalls: counters.deferredToolCalls } : {}),
      };
    }
    const errorBreakdown = { ...counters.errorBreakdown, ...recoveryBreakdown };
    if (outcome.status === "truncated") errorBreakdown.truncated_length = (errorBreakdown.truncated_length ?? 0) + 1;
    if (forced) errorBreakdown.forced_stop = (errorBreakdown.forced_stop ?? 0) + 1;
    if (outcome.timedOut) errorBreakdown.timeout = (errorBreakdown.timeout ?? 0) + 1;
    if (outcome.stopCode) errorBreakdown[outcome.stopCode] = (errorBreakdown[outcome.stopCode] ?? 0) + 1;
    let telemetryPayload: RunTelemetryInput = {
      threadId: ctx.thread.id,
      partnerId: ctx.thread.partnerId,
      triggerSource: ctx.triggerSource,
      rhythmId: ctx.rhythmId ?? null,
      goalId: ctx.goalId ?? ctx.thread.goalId ?? null,
      modelId,
      startContextTokens: (counters.firstContextTokens ?? 0) > 0 ? counters.firstContextTokens! : ctx.startContextTokens,
      totalInputTokens: counters.totalInputTokens,
      totalOutputTokens: counters.totalOutputTokens,
      toolCalls: counters.toolCalls,
      toolErrors: counters.toolErrors,
      blockedToolCalls: counters.blockedToolCalls,
      rejectedToolCalls: counters.rejectedToolCalls,
      errorBreakdownJson: JSON.stringify(errorBreakdown),
      status: telemetryStatusFor(outcome.status),
      durationMs: Date.now() - startedAt,
      turnId: ctx.turnId,
      startedAt: startedAtIso,
      finishedAt: new Date().toISOString(),
    };
    let telemetryHandled = false;
    for (const observer of observers) {
      if (!observer.onFinish) continue;
      // An observer's settlement failure (e.g. finishRun losing the SQLITE_BUSY race) must be
      // visible: a swallowed "running" telemetry row blocks that task's next autonomous claim
      // until restart (S1 review R-2). The turn's outcome itself is unaffected.
      const result = await Promise.resolve(observer.onFinish(telemetryPayload, outcome))
        .catch((error: unknown) => { console.warn("[Jinn TurnRunner] observer settlement failed", error); return undefined; });
      if (result?.patch) telemetryPayload = { ...telemetryPayload, ...result.patch };
      if (result?.handled) telemetryHandled = true;
    }
    if (!telemetryHandled) {
      await ctx.recordTelemetry(telemetryPayload).catch(() => undefined);
    }
    events.flush();
    ctx.emit({
      type: "turn_end",
      threadId: ctx.thread.id,
      turnId: ctx.turnId,
      status: outcome.status,
      finishedAt: new Date().toISOString(),
      error: outcome.error,
      forced: outcome.forced,
      undeliveredSteers: outcome.undeliveredSteers,
    });
    void Promise.resolve(ctx.afterTurnEnd?.()).catch((error: unknown) => {
      console.warn("[Jinn TurnRunner] post-turn maintenance scheduling failed", error);
    });
  }
  return outcome;
}
