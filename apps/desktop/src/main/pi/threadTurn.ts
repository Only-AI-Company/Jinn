import type { AgentSession } from "@earendil-works/pi-coding-agent";
import type { TelemetryTriggerSource, ThreadRecord } from "@shared/domain";
import type { ChatStreamEvent } from "@shared/chatStream";
import type { ModelRecoveryPolicy } from "../providers/modelPolicy";
import { recordRunTelemetryWithContext } from "./runTelemetry";
import { moveAbandonedSessionAside } from "./sessionRetire";
import { hostOwnBridge } from "./hostOwnBridge";
import { recordOutsideMaterial, type TurnTrustRegistry } from "./turnTrust";
import { startModelTurn, stopTurn, type ModelTurnContext, type RunningTurn, type TurnImage, type TurnObserver } from "./turnRunner";
import type { TurnSecretDisplay } from "./turnEvents";
import type { ActiveThreadSession, WarmSessionPool } from "./warmSessionPool";

/**
 * How one thread's turn is run and stopped, kept apart from the session bookkeeping in `sessionHost`:
 * the turn context the runner needs, and the Stop sequence shared by the person's button, a rhythm's
 * cancel and the app's quit.
 */

/** After Stop, a tool that honours the cancel signal returns at once. One that ignores it is not allowed to hold the turn open any longer than this. */
export const STOP_GRACE_MS = 3_000;

export interface TurnStartInput {
  readonly thread: ThreadRecord;
  readonly modelId: string;
  readonly triggerSource: TelemetryTriggerSource;
  readonly startContextTokens: number;
  readonly rhythmId?: string | null;
  readonly goalId?: string | null;
  readonly checkGoalProgress?: import("./turnInput").IncomingMessage["checkGoalProgress"];
  readonly timeoutMs?: number;
  readonly text: string;
  readonly images: readonly TurnImage[] | undefined;
  /** Optional same-tier failover policy for recoverable inference failures. */
  readonly modelRecovery?: ModelRecoveryPolicy;
}

/** Everything the turn may touch of the host: given as functions, so the runner holds no reference to the host itself. */
export interface TurnRunnerDeps {
  readonly sessions: WarmSessionPool;
  readonly turnTrust: TurnTrustRegistry;
  readonly emitEvent: (event: ChatStreamEvent) => void;
  readonly reconcileThreadState: (threadId: string) => Promise<unknown>;
  readonly recordTelemetry: (threadId: string, record: Parameters<typeof recordRunTelemetryWithContext>[2]) => Promise<unknown>;
  /** Pi may move the session file; the thread is re-bound to where its history is. */
  readonly bindSessionFile: (threadId: string, sessionId: string, sessionFile: string | undefined) => Promise<void>;
  /** Optional pluggable turn observers injected by host wiring (e.g. budget guard, live run lifecycle). */
  readonly observers?: readonly TurnObserver[];
  /** Optional local UI streaming secret restorer + vault-aware argsPreview redactor. */
  readonly secretDisplay?: TurnSecretDisplay;
  /** Blocks new input during bookkeeping between Pi completion and `turn_end`. */
  readonly onTurnSettling?: (threadId: string) => void;
  /** Optional callback fired after `turn_end` so host queues can drain FIFO. */
  readonly onTurnSettled?: (threadId: string) => void | Promise<void>;
  /** S0 anti-stall: true when the thread still owes active work, read fresh from SQLite per ask. */
  readonly hasActiveWork?: () => Promise<boolean>;
}

/** Starts one turn of `active`. */
export function startThreadTurn(deps: TurnRunnerDeps, active: ActiveThreadSession, turnId: string, input: TurnStartInput): RunningTurn {
  const { thread } = input;
  const ctx: ModelTurnContext = {
    thread,
    session: active.session,
    turnId,
    modelId: input.modelId,
    triggerSource: input.triggerSource,
    startContextTokens: input.startContextTokens,
    rhythmId: input.rhythmId ?? null,
    goalId: input.goalId ?? null,
    ...(input.checkGoalProgress ? { checkGoalProgress: input.checkGoalProgress } : {}),
    timeoutMs: input.timeoutMs,
    emit: deps.emitEvent,
    settle: async () => {
      deps.onTurnSettling?.(thread.id);
      active.running = false;
      deps.turnTrust.end(active.session.sessionId);
      await deps.reconcileThreadState(thread.id).catch((err: unknown) => {
        console.warn(`[Jinn Pi Turn] thread state reconcile failed after turn: ${String(err)}`);
      });
      // Extensions were reloaded under this turn: its result is saved, the next message starts from a fresh session.
      if (active.disposeAfterTurn) deps.sessions.retire(thread.id, active);
    },
    afterTurnEnd: () => deps.onTurnSettled?.(thread.id),
    onSessionFileChanged: (sessionFile) =>
      deps.bindSessionFile(thread.id, active.session.sessionId, sessionFile).catch(() => undefined),
    abandon: async (session: AgentSession) => {
      // Taken back first: moving the session aside gives it another id, and the approvals its
      // run waits for are kept under the one it has now.
      await hostOwnBridge()?.safety.endRun({ sessionId: session.sessionId });
      moveAbandonedSessionAside(session);
      deps.sessions.forget(thread.id, active);
    },
    markUntrusted: (session: AgentSession, kind: "local" | "external" = "external") => {
      recordOutsideMaterial(session.sessionManager);
      deps.turnTrust.markUntrusted(session.sessionId, kind);
    },
    recordTelemetry: (record) => deps.recordTelemetry(thread.id, record),
    ...(deps.hasActiveWork ? { hasActiveWork: deps.hasActiveWork } : {}),
    ...(input.modelRecovery ? { modelRecovery: input.modelRecovery } : {}),
    ...(deps.observers && deps.observers.length > 0 ? { observers: deps.observers } : {}),
    ...(deps.secretDisplay ? { secretDisplay: deps.secretDisplay } : {}),
  };
  return startModelTurn(ctx, { text: input.text, images: input.images });
}

/** Stops the thread's running turn the way Stop does: asks Pi first, force-ends a turn that will not come back. */
export async function stopThreadTurn(active: ActiveThreadSession | undefined): Promise<void> {
  const turn = active?.running ? active.turn : undefined;
  if (!turn || !active) return;
  void hostOwnBridge()?.safety.endRun({ sessionId: active.session.sessionId }).catch(() => undefined);
  await stopTurn(turn, STOP_GRACE_MS);
}
