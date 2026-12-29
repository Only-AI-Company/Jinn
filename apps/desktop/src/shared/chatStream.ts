/**
 * What a conversation shows: its messages as history, and the events of a turn while it runs.
 */

import type { ApprovalRecord, ApprovalStatus, PartnerJobRecord, PartnerJobStatus, TelemetryTriggerSource } from "./domain";
import type { ChatResource, ChatUntrustedBlock } from "./chatResource";
import type { BrowserStepFacts, SelfUpdateView } from "./hostBridge";

/**
 * How a call stopped by a decision stands — one whose result begins with the not-done sentence
 * (`notDone.ts`). `parked`: nobody was watching the run, so the step waits for the person's
 * decision. `not-run`: it was not let through while a decision was being waited for — the person
 * turned it down, did not answer in time, or the page they approved had changed by then. Nothing
 * happened in either, so neither is a failure. A call a rule stopped — by the workspace boundary,
 * by the lock on an action already sent, or while the last sitting's outward records are not
 * settled — keeps its own sentence and stays a failed call.
 */
export type HeldStep = "parked" | "not-run";

export interface ChatToolStep {
  readonly id: string;
  readonly toolName: string;
  /**
   * `interrupted`: the call was made but never got a result — the run was stopped or died while it ran.
   * `held`: the host held the call back on a decision before it ran; see `held` for which kind.
   */
  readonly status: "running" | "done" | "error" | "interrupted" | "held";
  /** Set for a held step: whether it waits for the person, or was not let through. */
  readonly held?: HeldStep;
  readonly summary: string;
  readonly argsPreview?: string;
  readonly outputPreview?: string;
  /** For a step in the browser: where it was made, so the person can say "always ask me about this". */
  readonly browserStep?: BrowserStepFacts;
}

/** What the boss is doing right now. Content is never included — only phase and size. */
export type TurnActivityPhase = "waiting_model" | "retrying" | "thinking" | "writing" | "running_tool";

/**
 * `truncated` is its own end state: the model stopped at its single-response length limit. The turn
 * did what it could, so nothing is refilled into the draft and nothing is reported as a failure.
 */
export type TurnEndStatus = "completed" | "failed" | "cancelled" | "truncated";

/** `started`: a new turn is running; `steered`: the message was queued into the turn already running. */
export type MessageAcceptance = "started" | "steered";

export interface ChatHistoryMessage {
  readonly id: string;
  readonly role: "user" | "assistant" | "system";
  readonly authorName: string;
  readonly text: string;
  readonly steps?: readonly ChatToolStep[];
  readonly resources?: readonly ChatResource[];
  /** Addresses of the things an untrusted block carried, in order: `inbox:<id>`. */
  readonly citationRefs?: readonly string[];
  /**
   * Outside material carried with a live turn. Kept on the message so "resend" sends the same
   * titles and bodies, not only the addresses in the text; history-loaded messages do not carry it.
   */
  readonly untrustedBlocks?: readonly ChatUntrustedBlock[];
  readonly createdAt: string;
  /**
   * On a system message the renderer adds for a failed turn that sending again can fix: the message to
   * send again. Only the renderer sets it — history loaded from the main process carries none — so the
   * timeline offers the retry by reading this, not by parsing the card's wording.
   */
  readonly retryOfMessageId?: string;
  /**
   * On a system message the renderer adds: messages whose text and attachments can be put back into the
   * composer — ones that never reached the model, or a failed turn's message when the composer was busy.
   * Only the renderer sets it, like `retryOfMessageId`.
   */
  readonly restoreMessageIds?: readonly string[];
  /**
   * On a system message the renderer adds: `failure` when something did not get done, `warning` when
   * the user should look. A notice without it is plain information.
   */
  readonly tone?: "failure" | "warning";
  /** Optional one-click recovery prompt on a timeout/expiry notice so the user can resume without retyping. */
  readonly continuePrompt?: string;
  /** The model stopped at its single-response length limit; asking it to go on continues the answer. */
  readonly truncated?: true;
  /** On a system message: a change to the boss persona or the memory, shown as a card with undo. */
  readonly selfUpdate?: SelfUpdateView;
  /** A message delivered by a partner; the job receipt is a message annotation, not a separate role. */
  readonly partnerId?: string;
  readonly partnerReceipt?: { readonly jobId: string; readonly status: PartnerJobStatus };
}

export type ChatStreamEvent =
  | { readonly type: "session_rotation"; readonly threadId: string; readonly status: "rotating" | "ready" }
  /** A change to the boss persona or the memory, applied now or waiting for the person. */
  | { readonly type: "self_update"; readonly threadId: string; readonly update: SelfUpdateView }
  /** The person undid a change, or decided on a proposal: the card changes where it is shown. */
  | {
      readonly type: "self_update_settled";
      readonly threadId: string;
      readonly changeId: string;
      readonly status: SelfUpdateView["status"];
      /** The card as it stands after the decision, when the decision gave it more to show. */
      readonly update?: SelfUpdateView;
    }
  | {
      /** `triggerSource` says whose turn this is: only a turn the user started hands its message back when it fails. */
      readonly type: "turn_start";
      readonly threadId: string;
      readonly turnId: string;
      readonly partnerId: string;
      readonly triggerSource: TelemetryTriggerSource;
    }
  | { readonly type: "text_delta"; readonly threadId: string; readonly delta: string }
  | {
      /** Phase change (or a throttled size update within a phase) — drives the live status line. */
      readonly type: "activity";
      readonly threadId: string;
      readonly phase: TurnActivityPhase;
      readonly chars?: number;
      readonly toolName?: string;
      /** One-line lightweight notice, e.g. that the turn auto-switched to a fallback model. */
      readonly notice?: string;
    }
  | {
      readonly type: "tool_start";
      readonly threadId: string;
      readonly toolCallId: string;
      readonly toolName: string;
      readonly summary: string;
      readonly argsPreview?: string;
    }
  | {
      /**
       * `summary` carries the real first-line reason when `ok` is false. `held` is set when a
       * decision stopped the call before it ran — it is then not a failure, whatever Pi's error flag says.
       * `stopped` is set when the host itself cut the call by stopping the turn: it is then interrupted,
       * the same as a call the end of a turn left without a result, and not a failure either.
       */
      readonly type: "tool_end";
      readonly threadId: string;
      readonly toolCallId: string;
      readonly toolName: string;
      readonly ok: boolean;
      readonly held?: HeldStep;
      readonly stopped?: true;
      readonly summary: string;
      readonly outputPreview?: string;
      readonly browserStep?: BrowserStepFacts;
    }
  | { readonly type: "approval_requested"; readonly threadId: string; readonly approval: ApprovalRecord }
  | {
      /**
       * An approval left the pending state without the person acting on it in this window: it timed out,
       * or it was settled elsewhere. The interface drops the card, whatever page it is on.
       */
      readonly type: "approval_finished";
      readonly threadId: string;
      readonly approvalId: string;
      readonly status: ApprovalStatus;
      /** Why it ended without the person acting here (run ended / partner ended / restart). Absent when the person decided. */
      readonly note?: string | null;
    }
  | { readonly type: "handoff_requested"; readonly threadId: string; readonly profileId: string; readonly reason: string; readonly url: string }
  | { readonly type: "handoff_expired"; readonly threadId: string; readonly profileId: string; readonly url: string }
  | { readonly type: "partner_job_finished"; readonly threadId: string; readonly job: PartnerJobRecord }
  | {
      /**
       * `turnId` matches the `turn_start` of the turn that is ending: a turn may finish bookkeeping after
       * the next one on the same thread has already started. `forced` means the host ended the turn
       * because a tool did not return after Stop. `undeliveredSteers` counts the messages the user sent
       * into this turn that never reached the model: they are the newest ones sent into it.
       */
      readonly type: "turn_end";
      readonly threadId: string;
      readonly turnId: string;
      readonly status: TurnEndStatus;
      /** ISO timestamp when execution finished; shown on the completed assistant message. */
      readonly finishedAt?: string;
      readonly error?: string;
      readonly fallbackNotes?: readonly string[];
      readonly forced?: true;
      readonly undeliveredSteers?: number;
      /**
       * Resource cards for the assistant message of a direct-chat turn (e.g. images an ACP agent
       * returned with its answer). The live timeline mounts them here; the same cards are persisted
       * on the message and come back with the next history load.
       */
      readonly assistantResources?: readonly ChatResource[];
    };
