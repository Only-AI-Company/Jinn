import type { ApprovalRecord, PartnerConfig } from "@shared/domain";
import type { ChatResource } from "@shared/chatResource";
import type { ChatHistoryMessage, ChatStreamEvent, ChatToolStep, TurnActivityPhase } from "@shared/chatStream";
import { describeTurnFailure, type TurnFailure } from "@/lib/failureText";
import { mainAgentName } from "@/lib/agentName";
import { takeBack, type TakeBack } from "./composerTakeBack";
import { newMessageId } from "./messageIds";

/** Live phase of a running turn — what the boss is doing, never the content itself. */
export interface TurnActivity {
  readonly phase: TurnActivityPhase;
  readonly chars?: number;
  readonly toolName?: string;
  /** When this phase began (epoch ms); drives the elapsed counter and the slow-response hint. */
  readonly at: number;
  /** One-line lightweight notice for the live status line (e.g. a fallback-model switch). */
  readonly notice?: string;
}

/** What the renderer tracks about the turn a thread is running. */
export interface TurnTracking {
  readonly turnId: string;
  /** The assistant message currently receiving this turn's output. */
  readonly assistantMessageId: string;
  /** The user message that started the turn, when a user did — what a failed turn hands back. */
  readonly starterMessageId: string | undefined;
  /** The user messages sent into this turn as steers, oldest first. */
  readonly steerMessageIds: readonly string[];
}

export interface ChatReducerSlice {
  readonly activeThreadId?: string | null;
  readonly partners: readonly PartnerConfig[];
  readonly messagesByThread: Readonly<Record<string, readonly ChatHistoryMessage[]>>;
  readonly streamingByThread: Readonly<Record<string, boolean>>;
  readonly activityByThread: Readonly<Record<string, TurnActivity | undefined>>;
  /** How each thread's last turn settled (「执行完毕」 indicator); cleared when a newer turn starts. */
  readonly turnOutcomeByThread: Readonly<Record<string, { readonly status: "completed" | "failed" | "cancelled" | "truncated"; readonly at: number } | undefined>>;
  readonly sessionRotationByThread?: Readonly<Record<string, "rotating" | "ready" | undefined>>;
  readonly turnByThread: Readonly<Record<string, TurnTracking | undefined>>;
  readonly draftsByThread: Readonly<Record<string, string>>;
  readonly draftResourcesByThread: Readonly<Record<string, readonly ChatResource[]>>;
  readonly pendingApprovals: readonly ApprovalRecord[];
  readonly handoffNotice: {
    readonly threadId: string;
    readonly profileId: string;
    readonly reason: string;
    readonly url: string;
    readonly requestedAt?: number;
  } | null;
  readonly handoffNotices?: Readonly<Record<string, {
    readonly threadId: string;
    readonly profileId: string;
    readonly reason: string;
    readonly url: string;
    readonly requestedAt?: number;
  }>>;
  readonly activeBrowserProfileId: string;
  readonly workbenchOpen: boolean;
}

type ChatPatch = Partial<ChatReducerSlice>;
type ReducerResult = { readonly patch: ChatPatch; readonly shouldRefreshCounts: boolean };

const NOTHING_CHANGED: ReducerResult = { patch: {}, shouldRefreshCounts: false };
const STOPPED_TEXT =
  "已停止这一轮。停止前已经开始的操作（比如一条命令）可能已经生效，可以在右侧工作台核对。";
const FORCED_STOP_TEXT =
  "已停止这一轮。有一项操作没有响应取消，所以直接结束了这一轮；它可能已经生效，可以在右侧工作台核对。对话可以继续。";

function messagesOf(state: ChatReducerSlice, threadId: string): ChatHistoryMessage[] {
  return [...(state.messagesByThread[threadId] ?? [])];
}

function withMessages(state: ChatReducerSlice, threadId: string, messages: readonly ChatHistoryMessage[]): ChatPatch {
  return { messagesByThread: { ...state.messagesByThread, [threadId]: messages } };
}

function newAssistantMessage(authorName: string): ChatHistoryMessage {
  return {
    id: newMessageId("a"),
    role: "assistant",
    authorName,
    text: "",
    steps: [],
    createdAt: new Date().toISOString(),
  };
}

/** Streaming off, live line off, tracking gone — the thread is between turns. */
function idlePatch(state: ChatReducerSlice, threadId: string): ChatPatch {
  return {
    streamingByThread: { ...state.streamingByThread, [threadId]: false },
    activityByThread: { ...state.activityByThread, [threadId]: undefined },
    turnByThread: { ...state.turnByThread, [threadId]: undefined },
  };
}

function setActivity(state: ChatReducerSlice, threadId: string, activity: TurnActivity | undefined): ChatPatch {
  return { activityByThread: { ...state.activityByThread, [threadId]: activity } };
}

/**
 * Where this turn's output goes. When something was appended after the streaming message began (a steer,
 * a notice), the answer continues in a new assistant message after it — the timeline keeps the order the
 * conversation happened in, and nothing the turn says is dropped. A streaming message that is still empty
 * simply moves to the end instead.
 */
function openTurnOutput(
  state: ChatReducerSlice,
  threadId: string,
): { readonly messages: ChatHistoryMessage[]; readonly tracking: TurnTracking } | undefined {
  const tracking = state.turnByThread[threadId];
  if (!tracking) return undefined;
  const messages = messagesOf(state, threadId);
  const index = messages.findIndex((message) => message.id === tracking.assistantMessageId);
  if (index === -1) return undefined;
  const streaming = messages[index]!;
  if (index === messages.length - 1) return { messages, tracking };
  if (streaming.text || streaming.steps?.length) {
    messages[index] = { ...streaming, createdAt: new Date().toISOString() };
    const continuation = newAssistantMessage(streaming.authorName);
    messages.push(continuation);
    return { messages, tracking: { ...tracking, assistantMessageId: continuation.id } };
  }
  messages.splice(index, 1);
  messages.push(streaming);
  return { messages, tracking };
}

function reduceTurnStart(state: ChatReducerSlice, event: Extract<ChatStreamEvent, { type: "turn_start" }>): ReducerResult {
  const { threadId } = event;
  const partner = state.partners.find((p) => p.id === event.partnerId);
  const messages = messagesOf(state, threadId);
  const latest = messages[messages.length - 1];
  // The message that started this turn is the user's latest one, and only when it is the user's turn.
  const starterMessageId = event.triggerSource === "user" && latest?.role === "user" ? latest.id : undefined;
  const assistant = newAssistantMessage(partner?.name ?? mainAgentName(state.partners));
  messages.push(assistant);
  return {
    patch: {
      streamingByThread: { ...state.streamingByThread, [threadId]: true },
      activityByThread: { ...state.activityByThread, [threadId]: undefined },
      turnOutcomeByThread: { ...state.turnOutcomeByThread, [threadId]: undefined },
      ...withMessages(state, threadId, messages),
      turnByThread: {
        ...state.turnByThread,
        [threadId]: { turnId: event.turnId, assistantMessageId: assistant.id, starterMessageId, steerMessageIds: [] },
      },
    },
    shouldRefreshCounts: false,
  };
}

function reduceToolStart(state: ChatReducerSlice, event: Extract<ChatStreamEvent, { type: "tool_start" }>): ReducerResult {
  const output = openTurnOutput(state, event.threadId);
  if (!output) return NOTHING_CHANGED;
  const { messages, tracking } = output;
  const step: ChatToolStep = {
    id: event.toolCallId,
    toolName: event.toolName,
    status: "running",
    summary: event.summary,
    argsPreview: event.argsPreview,
  };
  const index = messages.length - 1;
  const streaming = messages[index]!;
  messages[index] = { ...streaming, steps: [...(streaming.steps ?? []), step] };
  return {
    patch: { ...withMessages(state, event.threadId, messages), turnByThread: { ...state.turnByThread, [event.threadId]: tracking } },
    shouldRefreshCounts: false,
  };
}

function reduceToolEnd(state: ChatReducerSlice, event: Extract<ChatStreamEvent, { type: "tool_end" }>): ReducerResult {
  let found = false;
  // A step ends in the message it began in, even when a steer has since moved this turn's output on.
  // Some providers reuse a call id across rounds, so the result goes to the first call still waiting.
  const messages = messagesOf(state, event.threadId).map((message) => {
    const steps = message.steps ?? [];
    const index = steps.findIndex((step) => step.id === event.toolCallId && step.status === "running");
    if (index === -1) return message;
    found = true;
    const waiting = steps[index]!;
    const ended: ChatToolStep = {
      ...waiting,
      status: event.ok ? "done" : event.held ? "held" : event.stopped ? "interrupted" : "error", // held back before it ran, or cut by the stop: neither is a failure
      ...(event.held ? { held: event.held } : {}),
      summary: event.summary,
      outputPreview: event.outputPreview ?? waiting.outputPreview,
      ...(event.browserStep ? { browserStep: event.browserStep } : {}),
    };
    return { ...message, steps: steps.map((step) => (step === waiting ? ended : step)) };
  });
  return found ? { patch: withMessages(state, event.threadId, messages), shouldRefreshCounts: false } : NOTHING_CHANGED;
}

function reduceHandoffExpired(state: ChatReducerSlice, event: Extract<ChatStreamEvent, { type: "handoff_expired" }>): ReducerResult {
  const receipt: ChatHistoryMessage = {
    id: newMessageId("hexp"),
    role: "system",
    authorName: "接管超时",
    tone: "warning",
    text: "等待你在浏览器中操作超时（10 分钟），Agent 已停止等待；如果没有完成，可以重新发起这一步，已完成的部分不受影响。",
    continuePrompt: "刚才浏览器接管超时了，请重新打开对应页面并接着完成刚才未完成的步骤。",
    createdAt: new Date().toISOString(),
  };
  const nextNotices = { ...(state.handoffNotices ?? {}) };
  delete nextNotices[event.profileId];
  const remaining = Object.values(nextNotices);
  return {
    patch: {
      ...(state.handoffNotices ? { handoffNotices: nextNotices } : {}),
      handoffNotice:
        state.handoffNotice?.profileId === event.profileId
          ? remaining[0] ?? null
          : state.handoffNotice,
      ...withMessages(state, event.threadId, [...messagesOf(state, event.threadId), receipt]),
    },
    shouldRefreshCounts: false,
  };
}

/** A change to the memory or the persona, as a card in the conversation. */
function reduceSelfUpdate(state: ChatReducerSlice, event: Extract<ChatStreamEvent, { type: "self_update" }>): ReducerResult {
  const notice: ChatHistoryMessage = {
    id: newMessageId("su"),
    role: "system",
    authorName:
      event.update.target === "boss_persona" ? `${mainAgentName(state.partners)} 人设` : "长期记忆",
    text: "",
    selfUpdate: event.update,
    createdAt: new Date().toISOString(),
  };
  return {
    patch: withMessages(state, event.threadId, [...messagesOf(state, event.threadId), notice]),
    shouldRefreshCounts: false,
  };
}

/** The person undid a change or decided on a proposal: the card says so where it is. */
function reduceSelfUpdateSettled(
  state: ChatReducerSlice,
  event: Extract<ChatStreamEvent, { type: "self_update_settled" }>,
): ReducerResult {
  const messages = messagesOf(state, event.threadId).map((message) =>
    message.selfUpdate?.changeId === event.changeId
      ? { ...message, selfUpdate: { ...message.selfUpdate, ...event.update, status: event.status } }
      : message,
  );
  return { patch: withMessages(state, event.threadId, messages), shouldRefreshCounts: false };
}

function reducePartnerJobFinished(
  _state: ChatReducerSlice,
  _event: Extract<ChatStreamEvent, { type: "partner_job_finished" }>,
): ReducerResult {
  // The durable worker-callback message is the single source of truth for the visible receipt.
  // This event only invalidates thread counts; rendering another copy here would duplicate it.
  return { patch: {}, shouldRefreshCounts: true };
}/**
 * A turn that ended leaves no step looking busy: one still marked running never got its result. With
 * `beforeMessageId`, only the messages before that one are touched — the ones after belong to a newer turn.
 */
function interruptRunningSteps(messages: ChatHistoryMessage[], beforeMessageId?: string): ChatHistoryMessage[] {
  const boundary = beforeMessageId ? messages.findIndex((message) => message.id === beforeMessageId) : messages.length;
  return messages.map((message, index) => {
    if (index >= boundary || !message.steps?.some((step) => step.status === "running")) return message;
    return {
      ...message,
      steps: message.steps.map((step) =>
        step.status === "running" ? { ...step, status: "interrupted", summary: `${step.toolName} 没有返回结果（这一轮已经结束）` } : step,
      ),
    };
  });
}

/**
 * The messages a turn ends with still owing the model: the follow-ups the person sent into it that
 * never reached the model (Pi delivers steers oldest first, so the ones still queued are the newest).
 */
function undeliveredSteers(threadId: string, knownTurn: TurnTracking | undefined, count: number): readonly string[] {
  if (count <= 0 || !knownTurn) return [];
  return knownTurn.steerMessageIds.slice(-count);
}

/** The line of a failure card that says where the message is now. */
function handBackLine(back: TakeBack | undefined, steersToo = false): string {
  if (!back) return "历史记录与草稿不受影响。";
  if (back.complete) {
    if (steersToo) {
      return back.attachments ? "那条消息、没发到的插话和附件都已经放回输入框，可以直接再发。" : "那条消息和没发到的插话都已经放回输入框，可以直接再发。";
    }
    return back.attachments ? "这条消息的文字和附件已经放回输入框，可以直接再发。" : "这条消息的文字已经放回输入框，可以直接再发。";
  }
  if (back.text) return "这条消息的文字已经放回输入框；它的附件还在上面的记录里，可以用下面的按钮一起放回。";
  return "输入框里还有没发完的内容，所以这条消息没有自动放回；它还在上面的记录里。";
}

function failureCardText(failure: TurnFailure, back: TakeBack | undefined, undelivered: number): string {
  const lines = [`本轮未能完成：${failure.title}。`, failure.advice];
  if (failure.detail) lines.push(`具体信息：${failure.detail}`);
  if (undelivered > 0) lines.push(`有 ${undelivered} 条插话没来得及交给模型。`);
  lines.push(handBackLine(back, undelivered > 0));
  return lines.join("\n");
}

function reduceTurnEnd(state: ChatReducerSlice, event: Extract<ChatStreamEvent, { type: "turn_end" }>): ReducerResult {
  const { threadId } = event;
  const outcomePatch: ChatPatch = {
    turnOutcomeByThread: {
      ...state.turnOutcomeByThread,
      [threadId]: { status: event.status, at: Date.now() },
    },
  };
  const tracking = state.turnByThread[threadId];
  // The end of a turn that a newer one has already replaced still gets its card, but must neither
  // switch off the live state of the newer one nor touch the draft on a turn's behalf it no longer knows.
  const knownTurn = tracking?.turnId === event.turnId ? tracking : undefined;
  const isCurrentTurn = tracking === undefined || knownTurn !== undefined;
  const messages = interruptRunningSteps(
    messagesOf(state, threadId),
    tracking && !isCurrentTurn ? tracking.assistantMessageId : undefined,
  );
  // Stamp the assistant message with completion time rather than turn-start time so long runs show when they finished.
  const finishedAt = event.finishedAt ?? new Date().toISOString();
  if (knownTurn) {
    const assistantIndex = messages.findIndex((message) => message.id === knownTurn.assistantMessageId);
    if (assistantIndex !== -1) {
      messages[assistantIndex] = { ...messages[assistantIndex]!, createdAt: finishedAt };
    }
  }
  let extra: ChatPatch = {};

  if (event.status === "failed") {
    const failure = describeTurnFailure(event.error);
    // Only the message that started this turn goes back: a turn started by a rhythm consumed nothing the user typed.
    const starter = knownTurn?.starterMessageId
      ? messages.find((message) => message.id === knownTurn.starterMessageId)
      : undefined;
    // And the follow-ups sent into the turn that never reached the model go back with it, as on a stop.
    const undelivered = event.undeliveredSteers ?? 0;
    const steerIds = undeliveredSteers(threadId, knownTurn, undelivered);
    const steers = messages.filter((message) => steerIds.includes(message.id));
    const back =
      starter || steers.length > 0 ? takeBack(state, threadId, [...(starter ? [starter] : []), ...steers], false) : undefined;
    const notPutBack = [...(starter && !back?.complete ? [starter.id] : []), ...(steers.length > 0 && !back?.complete ? steerIds : [])];
    messages.push({
      id: newMessageId("err"),
      role: "system",
      authorName: "执行受阻",
      tone: "failure",
      text: failureCardText(failure, back, undelivered),
      createdAt: new Date().toISOString(),
      retryOfMessageId: failure.retryable && starter ? starter.id : undefined,
      restoreMessageIds: notPutBack.length > 0 ? notPutBack : undefined,
    });
    extra = back?.patch ?? {};
  } else if (event.status === "cancelled") {
    const undelivered = event.undeliveredSteers ?? 0;
    const steerIds = undeliveredSteers(threadId, knownTurn, undelivered);
    const steers = messages.filter((message) => steerIds.includes(message.id));
    const back = steers.length > 0 ? takeBack(state, threadId, steers, false) : undefined;
    const lines = [event.forced ? FORCED_STOP_TEXT : STOPPED_TEXT];
    if (undelivered > 0) {
      lines.push(`有 ${undelivered} 条插话没来得及交给模型。`);
      lines.push(
        !back || back.complete
          ? "内容已经放回输入框。"
          : "输入框里还有没发完的内容，所以没有自动放回；内容还在上面的记录里。",
      );
    }
    messages.push({
      id: newMessageId("stop"),
      role: "system",
      authorName: "已停止",
      tone: "warning",
      text: lines.join("\n"),
      createdAt: new Date().toISOString(),
      restoreMessageIds: steers.length > 0 && !back?.complete ? steerIds : undefined,
    });
    extra = back?.patch ?? {};
  } else if (event.status === "truncated" || event.status === "completed") {
    if (event.status === "truncated" && knownTurn) {
      const at = messages.findIndex((message) => message.id === knownTurn.assistantMessageId);
      if (at !== -1) messages[at] = { ...messages[at]!, truncated: true };
    }
    // A direct-chat turn's own attachments (e.g. images an ACP agent returned): the live timeline
    // mounts them on the turn's answer here; the same cards are persisted and return with history.
    if (event.assistantResources && event.assistantResources.length > 0) {
      const targetId = knownTurn?.assistantMessageId;
      const at = targetId
        ? messages.findIndex((message) => message.id === targetId)
        : messages.findLastIndex((message) => message.role === "assistant");
      if (at !== -1) messages[at] = { ...messages[at]!, resources: event.assistantResources };
    }
    if (event.fallbackNotes && event.fallbackNotes.length > 0) {
      const notes = [...new Set(event.fallbackNotes.map((n) => n.trim()).filter((n) => n.length > 0))];
      if (notes.length > 0) {
        const text = notes.join("\n");
        const last = messages[messages.length - 1];
        if (!(last?.role === "system" && last.tone === undefined && last.text === text)) {
          messages.push({
            id: newMessageId("info"),
            role: "system",
            authorName: "配置回退",
            text,
            createdAt: new Date().toISOString(),
          });
        }
      }
    }
    const undelivered = event.undeliveredSteers ?? 0;
    if (undelivered > 0) {
      const steerIds = undeliveredSteers(threadId, knownTurn, undelivered);
      const steers = messages.filter((message) => steerIds.includes(message.id));
      const back = steers.length > 0 ? takeBack(state, threadId, steers, false) : undefined;
      messages.push({
        id: newMessageId("stop"),
        role: "system",
        authorName: "插话未送达",
        tone: "warning",
        text: `有 ${undelivered} 条插话在模型结束本轮后才到达，未送达本轮模型。\n${!back || back.complete ? "内容已放回输入框，可直接发出。" : "输入框里还有未发送内容，已保留在上方记录中。"}`,
        createdAt: new Date().toISOString(),
        restoreMessageIds: steers.length > 0 && !back?.complete ? steerIds : undefined,
      });
      extra = back?.patch ?? {};
    }
  }

  return {
    patch: {
      ...outcomePatch,
      ...extra,
      ...(isCurrentTurn ? idlePatch(state, threadId) : {}),
      ...withMessages(state, threadId, messages),
    },
    shouldRefreshCounts: true,
  };
}

/**
 * Pure fold of one stream event into store state. Every event type maps to exactly one branch, so the
 * timeline's reaction to the main process can be tested without rendering anything.
 */
export function reduceChatStreamEvent(state: ChatReducerSlice, event: ChatStreamEvent): ReducerResult {
  switch (event.type) {
    case "session_rotation":
      return { patch: { sessionRotationByThread: { ...(state.sessionRotationByThread ?? {}), [event.threadId]: event.status } }, shouldRefreshCounts: false };
    case "turn_start":
      return reduceTurnStart(state, event);
    case "activity": {
      const previous = state.activityByThread[event.threadId];
      // The main process repeats a phase every half second with its current size; only a change of phase
      // starts a new clock. A notice travels with the phase it belongs to and clears on the next one.
      const samePhase = previous?.phase === event.phase && previous.toolName === event.toolName;
      return {
        patch: setActivity(state, event.threadId, {
          phase: event.phase,
          chars: event.chars,
          toolName: event.toolName,
          at: samePhase ? previous.at : Date.now(),
          ...(event.notice !== undefined || !samePhase
            ? { notice: event.notice }
            : { notice: previous.notice }),
        }),
        shouldRefreshCounts: false,
      };
    }
    case "text_delta": {
      const output = openTurnOutput(state, event.threadId);
      if (!output) return NOTHING_CHANGED;
      const { messages, tracking } = output;
      const index = messages.length - 1;
      const streaming = messages[index]!;
      messages[index] = { ...streaming, text: `${streaming.text}${event.delta}` };
      return {
        patch: {
          ...withMessages(state, event.threadId, messages),
          turnByThread: { ...state.turnByThread, [event.threadId]: tracking },
        },
        shouldRefreshCounts: false,
      };
    }
    case "tool_start":
      return reduceToolStart(state, event);
    case "tool_end":
      return reduceToolEnd(state, event);
    case "approval_requested":
      return {
        patch: {
          pendingApprovals: [
            ...state.pendingApprovals.filter((a) => a.id !== event.approval.id),
            event.approval,
          ],
        },
        shouldRefreshCounts: false,
      };
    case "approval_finished": {
      // The approval left the pending state without the person acting here (a timeout, or settled
      // elsewhere): its card goes wherever it was shown, and the counts re-check the truth.
      const finished = state.pendingApprovals.find((a) => a.id === event.approvalId);
      if (!finished) return NOTHING_CHANGED;
      const nextApprovals = state.pendingApprovals.filter((a) => a.id !== event.approvalId);
      if (event.status === "expired") {
        // S1 松绑: approvals no longer expire on a wall clock — expired now means the run ended, the
        // partner ended or the app restarted. The event's note names the actual reason.
        const rawReason = event.note?.trim() || "所在运行已结束，该审批不再有效";
        const reason = rawReason.replace(/。\s*$/u, "");
        const notice: ChatHistoryMessage = {
          id: newMessageId("aexp"),
          role: "system",
          authorName: "审批未执行",
          tone: "warning",
          text: `${reason}，本次操作未执行（${finished.actionSummary}）。可以点下方按钮让助手重新发起确认。`,
          continuePrompt: "刚才有一项待确认操作没有执行，请重新发起这一步供我确认。",
          createdAt: new Date().toISOString(),
        };
        return {
          patch: {
            pendingApprovals: nextApprovals,
            ...withMessages(state, event.threadId, [...messagesOf(state, event.threadId), notice]),
          },
          shouldRefreshCounts: true,
        };
      }
      return {
        patch: { pendingApprovals: nextApprovals },
        shouldRefreshCounts: true,
      };
    }
    case "handoff_expired":
      return reduceHandoffExpired(state, event);
    case "handoff_requested": {
      const notice = {
        threadId: event.threadId,
        profileId: event.profileId,
        reason: event.reason,
        url: event.url,
        requestedAt: Date.now(),
      };
      return {
        patch: {
          handoffNotice: notice,
          handoffNotices: { ...(state.handoffNotices ?? {}), [event.profileId]: notice },
          ...(state.activeThreadId === event.threadId ? { activeBrowserProfileId: event.profileId, workbenchOpen: true } : {}),
        },
        shouldRefreshCounts: false,
      };
    }
    case "self_update":
      return reduceSelfUpdate(state, event);
    case "self_update_settled":
      return reduceSelfUpdateSettled(state, event);
    case "partner_job_finished":
      return reducePartnerJobFinished(state, event);
    case "turn_end":
      return reduceTurnEnd(state, event);
  }
}
