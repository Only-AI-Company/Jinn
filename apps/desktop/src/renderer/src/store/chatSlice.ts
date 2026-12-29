import { toast } from "sonner";
import type { StateCreator } from "zustand";
import type { ModelSelection, ThreadRecord } from "@shared/domain";
import type { ChatImageAttachment, ChatResource, ChatUntrustedBlock } from "@shared/chatResource";
import type { ChatHistoryMessage, ChatStreamEvent } from "@shared/chatStream";
import type { AcpAgentProbe } from "@shared/acpSessionConfig";
import { getJinnApi } from "@/lib/bridge";
import { mainAgentName } from "@/lib/agentName";
import { displayResourceText, expandDraftReferences, expandPartnerMentions, type DraftReference } from "@/lib/draftReferences";
import {
  forgetAcpThread,
  hydrateAcpModeOverridesByThread,
  hydrateAcpModePicksByPartner,
  hydrateAcpModelPicksByPartner,
  hydrateAcpModelPicksByThread,
  readAcpSelectionMemory,
  rememberAcpMode,
  rememberAcpModel,
} from "./acpSelectionMemory";
import { rememberActiveThread } from "./activeThreadMemory";
import { takeBack } from "./composerTakeBack";
import { reduceChatStreamEvent, type TurnActivity, type TurnTracking } from "./chatEventReducer";
import { newMessageId } from "./messageIds";
import { dropThreadWorkbench, switchThreadWorkbench } from "./threadWorkbench";
import { dropChatView } from "./viewMemory";
import type { AppState } from "./useAppStore";

export type TimelineMessage = ChatHistoryMessage;
export type TimelineToolStep = NonNullable<ChatHistoryMessage["steps"]>[number];

export interface QueuedDraftMessage {
  readonly id: string;
  readonly text: string;
  readonly resources: readonly ChatResource[];
  readonly references: readonly DraftReference[];
  readonly createdAt: string;
}

export interface SendMessageOptions {
  /**
   * Outside material that goes with the text as untrusted data (see `ChatUntrustedBlock`) — never as
   * the person's own words, whatever it says inside.
   */
  readonly untrustedBlocks?: readonly ChatUntrustedBlock[];
  /** A queued draft's resources/references, kept separate from text currently being typed. */
  readonly queuedResources?: readonly ChatResource[];
  readonly queuedReferences?: readonly DraftReference[];
  /** Restore a queued draft to the composer if explicit sending is refused. */
  readonly restoreQueuedDraftOnFailure?: boolean;
}

interface RoomPreferences {
  readonly anonymous?: boolean;
  readonly picked?: readonly string[];
  readonly tabs?: Readonly<Record<string, string>>;
}

export interface ChatSlice {
  readonly roomPreferences: Readonly<Record<string, RoomPreferences>>;
  setRoomPreferences(threadId: string, patch: RoomPreferences): void;
  readonly messagesByThread: Readonly<Record<string, readonly ChatHistoryMessage[]>>;
  readonly loadedHistoryThreads: Readonly<Record<string, boolean>>;
  readonly historyLoadingByThread: Readonly<Record<string, boolean>>;
  readonly historyErrorByThread: Readonly<Record<string, boolean>>;
  readonly draftsByThread: Readonly<Record<string, string>>;
  /** Resources sitting in the composer, not yet accepted. Each thread keeps its own. */
  readonly draftResourcesByThread: Readonly<Record<string, readonly ChatResource[]>>;
  readonly draftReferencesByThread: Readonly<Record<string, readonly DraftReference[]>>;
  /** Drafts waiting for dispatch; turn settlement starts the next queued message in order. */
  readonly queuedDraftsByThread: Readonly<Record<string, readonly QueuedDraftMessage[]>>;
  readonly queuedDispatchingByThread: Readonly<Record<string, boolean>>;
  readonly streamingByThread: Readonly<Record<string, boolean>>;
  readonly activityByThread: Readonly<Record<string, TurnActivity | undefined>>;
  /** How each thread's last turn settled (「执行完毕」 indicator); undefined until one has. */
  readonly turnOutcomeByThread: Readonly<Record<string, { readonly status: "completed" | "failed" | "cancelled" | "truncated"; readonly at: number } | undefined>>;
  readonly turnByThread: Readonly<Record<string, TurnTracking | undefined>>;
  /**
   * The model the person chose in a conversation's composer, by conversation. Only that choice is
   * sent with a message; without one the main process decides by precedence (the partner's own model,
   * then the app-wide default).
   */
  readonly modelPickByThread: Readonly<Record<string, ModelSelection | undefined>>;

  /**
   * The thinking level the person chose in a conversation's composer, by conversation. Absent or
   * cleared follows the model and the task, as before.
   */
  readonly thinkingPickByThread: Readonly<Record<string, string | undefined>>;
  /** Per-thread ACP session mode override for direct-chat turns. */
  readonly acpModeOverrideByThread: Readonly<Record<string, string | undefined>>;
  /** Last chosen ACP model id per partner, inherited by new direct-chat threads and across reloads. */
  readonly acpModelPickByPartner: Readonly<Record<string, string | undefined>>;
  /** Last chosen ACP session mode per partner, inherited by new direct-chat threads and across reloads. */
  readonly acpModePickByPartner: Readonly<Record<string, string | undefined>>;
  /** Cached ACP `probeSessionConfig` results keyed by partner id. */
  readonly acpProbeByPartner: Readonly<Record<string, AcpAgentProbe | undefined>>;
  /** When each cached probe was read (ISO), so the menu can say 上次探测于. */
  readonly acpProbeAtByPartner: Readonly<Record<string, string | undefined>>;
  readonly acpProbeLoadingByPartner: Readonly<Record<string, boolean | undefined>>;
  readonly sessionRotationByThread?: Readonly<Record<string, "rotating" | "ready" | undefined>>;

  loadThreadHistory(threadId: string, force?: boolean): Promise<void>;
  setDraft(threadId: string, text: string): void;
  queueDraftMessage(threadId: string): boolean;
  editQueuedDraftMessage(threadId: string, messageId: string): void;
  sendQueuedDraftMessage(threadId: string, messageId: string): Promise<boolean>;
  sendNextQueuedDraftMessage(threadId: string): Promise<boolean>;
  addDraftReference(threadId: string, reference: DraftReference): void;
  addDraftResource(threadId: string, resource: ChatResource): void;
  removeDraftResource(threadId: string, resourceId: string): void;
  createNewThread(options?: {
    readonly partnerId?: string;
    readonly goalId?: string;
    readonly workspacePath?: string | null;
    readonly title?: string;
    readonly seedDraft?: string;
  }): Promise<ThreadRecord | null>;
  updateThread(
    threadId: string,
    patch: {
      readonly title?: string;
      readonly partnerId?: string;
      readonly pinned?: boolean;
      readonly archived?: boolean;
      readonly workspacePaths?: readonly string[];
      readonly workspacePath?: string | null;
    },
  ): Promise<void>;
  deleteThread(threadId: string): Promise<void>;
  /**
   * Sends `text` together with the thread's attached resources. The draft leaves the composer with the
   * message, at once — Enter cannot send it twice, and nothing typed meanwhile is wiped later. Resolves
   * as soon as the main process has accepted the message, never when the turn ends; if it is refused,
   * what was sent goes back into the composer and the optimistic message is withdrawn.
   */
  sendMessage(threadId: string, text: string, options?: SendMessageOptions): Promise<boolean>;
  /**
   * Chooses the model of one conversation, for that conversation only; the app-wide default is set
   * in 设置 → 模型服务, not here. Until 2026-12-19 a pick also rewrote the app-wide default.
   */
  pickModel(threadId: string, model: ModelSelection): Promise<void>;
  pickThinking(threadId: string, level: string | null): void;
  setAcpModeOverride(threadId: string, mode: string | null): void;
  invalidateAcpProbe(partnerId: string): void;
  probePartnerSessionConfig(partnerId: string, force?: boolean): Promise<AcpAgentProbe | null>;
  /**
   * Loads the partner's persisted probe answer from the main process. This never spawns an agent
   * process; a missing answer (or a failed read) leaves whatever is already shown untouched.
   */
  loadCachedProbe(partnerId: string): Promise<void>;
  /**
   * Sends an earlier message again: exactly its text and its resources. Refused, with a toast, while
   * the composer holds something — the resend would have to replace it.
   */
  resendMessage(threadId: string, message: TimelineMessage): Promise<boolean>;
  /**
   * Puts earlier messages back into the composer: their text below what is being typed, their
   * attachments beside the ones waiting. The card that offered it stops offering it.
   */
  restoreMessages(threadId: string, messageIds: readonly string[]): void;
  stopThread(threadId: string): Promise<void>;
  completeHandoff(profileId: string): Promise<void>;
  declineHandoff(threadId: string): Promise<void>;
  handleChatEvent(event: ChatStreamEvent): void;
}

const MAX_PASTED_IMAGES = 4;
const MAX_ATTACHED_FILES = 6;
const TITLE_MAX_CHARS = 28;

/** The first message stands in as the title until the person renames it: one line, cut with an ellipsis rather than mid-word. */
function titleFrom(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > TITLE_MAX_CHARS ? `${line.slice(0, TITLE_MAX_CHARS - 1)}…` : line;
}

/** Electron wraps IPC rejections as `Error invoking remote method '…': Error: <message>`; only the message is for the user. */
function ipcErrorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return raw.replace(/^Error invoking remote method '[^']*':\s*(?:Error:\s*)?/, "");
}


function toLegacyImagePayloads(resources: readonly ChatResource[]): ChatImageAttachment[] {
  return resources.flatMap((resource) => {
    if (resource.kind !== "image" || !resource.dataUrl) return [];
    return [{ dataBase64: resource.dataUrl.slice(resource.dataUrl.indexOf(",") + 1), mimeType: resource.mimeType, name: resource.name }];
  });
}

export const createChatSlice: StateCreator<AppState, [], [], ChatSlice> = (set, get) => {
  const initialAcpMemory = readAcpSelectionMemory();
  return {
  messagesByThread: {},
  loadedHistoryThreads: {},
  historyLoadingByThread: {},
  historyErrorByThread: {},
  roomPreferences: {},
  setRoomPreferences: (threadId, patch) => set(s => ({
    roomPreferences: {
      ...s.roomPreferences,
      [threadId]: { ...s.roomPreferences[threadId], ...patch },
    },
  })),
  draftsByThread: {},
  queuedDraftsByThread: {},
  queuedDispatchingByThread: {},
  draftResourcesByThread: {},
  draftReferencesByThread: {},
  streamingByThread: {},
  activityByThread: {},
  turnOutcomeByThread: {},
  turnByThread: {},
  modelPickByThread: hydrateAcpModelPicksByThread(initialAcpMemory),
  thinkingPickByThread: {},
  acpModeOverrideByThread: hydrateAcpModeOverridesByThread(initialAcpMemory),
  acpModelPickByPartner: hydrateAcpModelPicksByPartner(initialAcpMemory),
  acpModePickByPartner: hydrateAcpModePicksByPartner(initialAcpMemory),
  acpProbeByPartner: {},
  acpProbeAtByPartner: {},
  acpProbeLoadingByPartner: {},

  loadThreadHistory: async (threadId, force = false) => {
    const api = getJinnApi();
    if (!api || !threadId) return;
    // A thread that is streaming right now is never overwritten — `force` included: a reload would
    // renumber the message still receiving output, and everything after it would be dropped silently.
    if (get().streamingByThread[threadId]) return;
    if (!force && get().loadedHistoryThreads[threadId]) return;
    set((s) => ({ historyLoadingByThread: { ...s.historyLoadingByThread, [threadId]: true }, historyErrorByThread: { ...s.historyErrorByThread, [threadId]: false } }));
    try {
      const history = await api.chat.loadMessages(threadId);
      set((s) => {
        if (s.streamingByThread[threadId]) {
          return { loadedHistoryThreads: { ...s.loadedHistoryThreads, [threadId]: true }, historyLoadingByThread: { ...s.historyLoadingByThread, [threadId]: false } };
        }
        return {
          loadedHistoryThreads: { ...s.loadedHistoryThreads, [threadId]: true },
          messagesByThread: { ...s.messagesByThread, [threadId]: history.length > 0 ? history : (s.messagesByThread[threadId] ?? []) },
          historyLoadingByThread: { ...s.historyLoadingByThread, [threadId]: false },
        };
      });
    } catch {
      // Keep current timeline intact, but surface the failure instead of faking an empty chat
      set((s) => ({
        historyLoadingByThread: { ...s.historyLoadingByThread, [threadId]: false },
        historyErrorByThread: { ...s.historyErrorByThread, [threadId]: true },
      }));
    }
  },

  setDraft: (threadId, text) =>
    set((s) => ({
      draftsByThread: { ...s.draftsByThread, [threadId]: text },
      draftReferencesByThread: {
        ...s.draftReferencesByThread,
        [threadId]: (s.draftReferencesByThread[threadId] ?? []).filter((reference) => text.includes(reference.text)),
      },
    })),

  addDraftReference: (threadId, reference) =>
    set((s) => {
      const current = s.draftReferencesByThread[threadId] ?? [];
      if (current.some((entry) => entry.text === reference.text && entry.ref === reference.ref)) return {};
      return { draftReferencesByThread: { ...s.draftReferencesByThread, [threadId]: [...current, reference] } };
    }),

  addDraftResource: (threadId, resource) => {
    const current = get().draftResourcesByThread[threadId] ?? [];
    const sameKind = current.filter((item) => item.kind === resource.kind).length;
    const limit = resource.kind === "image" ? MAX_PASTED_IMAGES : MAX_ATTACHED_FILES;
    if (sameKind >= limit) {
      toast.error(
        resource.kind === "image"
          ? `一次最多发送 ${MAX_PASTED_IMAGES} 张图片，请先发送或移除部分图片。`
          : `一次最多附带 ${MAX_ATTACHED_FILES} 个文件，请先发送或移除部分文件。`,
      );
      return;
    }
    set((s) => ({
      draftResourcesByThread: { ...s.draftResourcesByThread, [threadId]: [...current, resource] },
    }));
  },

  removeDraftResource: (threadId, resourceId) =>
    set((s) => ({
      draftResourcesByThread: {
        ...s.draftResourcesByThread,
        [threadId]: (s.draftResourcesByThread[threadId] ?? []).filter((item) => item.id !== resourceId),
      },
    })),

  createNewThread: async (options) => {
    const api = getJinnApi();
    if (!api) return null;
    const created = await api.chat.createThread({
      partnerId: options?.partnerId ?? "boss",
      goalId: options?.goalId,
      workspacePath: options?.workspacePath ?? null,
      title: options?.title ?? "新对话",
    });
    const threads = await api.chat.listThreads();
    rememberActiveThread(created.id);
    set((s) => ({
      threads, activeThreadId: created.id, ...switchThreadWorkbench(s, created.id), page: "chat",
      loadedHistoryThreads: { ...s.loadedHistoryThreads, [created.id]: true },
      draftsByThread: options?.seedDraft ? { ...s.draftsByThread, [created.id]: options.seedDraft } : s.draftsByThread,
    }));
    return created;
  },

  updateThread: async (threadId, patch) => {
    const api = getJinnApi();
    if (!api) return;
    await api.chat.updateThread(threadId, patch);
    const threads = await api.chat.listThreads();
    set({ threads });
  },

  deleteThread: async (threadId) => {
    const api = getJinnApi();
    if (!api) return;
    await api.chat.deleteThread(threadId);
    const threads = await api.chat.listThreads();
    const wasActive = get().activeThreadId === threadId;
    let nextActive = get().activeThreadId;
    let nextThreads = threads;
    if (wasActive) {
      nextActive = threads.find((t) => t.state !== "archived")?.id ?? threads[0]?.id ?? null;
      if (!nextActive) {
        const created = await api.chat.createThread({ partnerId: "boss", title: "新对话" });
        nextActive = created.id;
        nextThreads = [created];
      }
    }
    const dropped = dropThreadWorkbench(get(), threadId, nextActive);
    dropChatView(threadId);
    forgetAcpThread(threadId);
    for (const tabId of dropped.browserTabIdsToClose) void api.browser.closeTab(tabId).catch(() => undefined);
    set((s) => ({
      threads: nextThreads,
      activeThreadId: nextActive,
      ...dropped.patch,
      messagesByThread: omit(s.messagesByThread, threadId),
      roomPreferences: omit(s.roomPreferences, threadId),
      draftsByThread: omit(s.draftsByThread, threadId),
      draftResourcesByThread: omit(s.draftResourcesByThread, threadId),
      draftReferencesByThread: omit(s.draftReferencesByThread, threadId),
      queuedDraftsByThread: omit(s.queuedDraftsByThread, threadId),
      queuedDispatchingByThread: omit(s.queuedDispatchingByThread, threadId),
      streamingByThread: omit(s.streamingByThread, threadId),
      activityByThread: omit(s.activityByThread, threadId),
      turnOutcomeByThread: omit(s.turnOutcomeByThread, threadId),
      turnByThread: omit(s.turnByThread, threadId),
      modelPickByThread: omit(s.modelPickByThread, threadId),
      thinkingPickByThread: omit(s.thinkingPickByThread, threadId),
      acpModeOverrideByThread: omit(s.acpModeOverrideByThread, threadId),
    }));
    if (wasActive && nextActive) {
      await get().loadThreadHistory(nextActive);
    }
  },

  queueDraftMessage: (threadId) => {
    const state = get();
    const text = state.draftsByThread[threadId] ?? "";
    const resources = state.draftResourcesByThread[threadId] ?? [];
    if (!text.trim() && resources.length === 0) return false;
    const message: QueuedDraftMessage = {
      id: newMessageId("q"),
      text,
      resources: [...resources],
      references: [...(state.draftReferencesByThread[threadId] ?? [])],
      createdAt: new Date().toISOString(),
    };
    set((s) => ({
      queuedDraftsByThread: {
        ...s.queuedDraftsByThread,
        [threadId]: [...(s.queuedDraftsByThread[threadId] ?? []), message],
      },
      draftsByThread: { ...s.draftsByThread, [threadId]: "" },
      draftResourcesByThread: { ...s.draftResourcesByThread, [threadId]: [] },
      draftReferencesByThread: { ...s.draftReferencesByThread, [threadId]: [] },
    }));
    if (!state.streamingByThread[threadId]) void get().sendNextQueuedDraftMessage(threadId);
    return true;
  },

  editQueuedDraftMessage: (threadId, messageId) => {
    const state = get();
    const queue = state.queuedDraftsByThread[threadId] ?? [];
    const message = queue.find((item) => item.id === messageId);
    if (!message) return;
    const currentText = state.draftsByThread[threadId] ?? "";
    const currentResources = state.draftResourcesByThread[threadId] ?? [];
    const currentReferences = state.draftReferencesByThread[threadId] ?? [];
    const nextText = currentText.trim() ? `${message.text.trimEnd()}\n\n${currentText}` : message.text;
    const nextResources = [
      ...message.resources,
      ...currentResources.filter((resource) => !message.resources.some((item) => item.id === resource.id)),
    ];
    const nextReferences = [
      ...message.references,
      ...currentReferences.filter((reference) =>
        !message.references.some((item) => item.text === reference.text && item.ref === reference.ref),
      ),
    ];
    const remaining = queue.filter((item) => item.id !== messageId);
    set((s) => ({
      queuedDraftsByThread: { ...s.queuedDraftsByThread, [threadId]: remaining },
      draftsByThread: { ...s.draftsByThread, [threadId]: nextText },
      draftResourcesByThread: { ...s.draftResourcesByThread, [threadId]: nextResources },
      draftReferencesByThread: { ...s.draftReferencesByThread, [threadId]: nextReferences },
    }));
  },

  sendQueuedDraftMessage: async (threadId, messageId) => {
    const state = get();
    const message = (state.queuedDraftsByThread[threadId] ?? []).find((item) => item.id === messageId);
    if (state.queuedDispatchingByThread[threadId]) return false;
    if (!message) return false;
    if (!getJinnApi()) return false;
    set((s) => ({
      queuedDraftsByThread: {
        ...s.queuedDraftsByThread,
        [threadId]: (s.queuedDraftsByThread[threadId] ?? []).filter((item) => item.id !== messageId),
      },
    }));
    return get().sendMessage(threadId, message.text, {
      queuedResources: message.resources,
      queuedReferences: message.references,
      restoreQueuedDraftOnFailure: true,
    });
  },

  sendNextQueuedDraftMessage: async (threadId) => {
    const state = get();
    if (state.streamingByThread[threadId] || state.queuedDispatchingByThread[threadId]) return false;
    const message = (state.queuedDraftsByThread[threadId] ?? [])[0];
    if (!message) return false;

    set((s) => ({
      queuedDispatchingByThread: { ...s.queuedDispatchingByThread, [threadId]: true },
      queuedDraftsByThread: {
        ...s.queuedDraftsByThread,
        [threadId]: (s.queuedDraftsByThread[threadId] ?? []).filter((item) => item.id !== message.id),
      },
    }));

    let accepted = false;
    try {
      accepted = await get().sendMessage(threadId, message.text, {
        queuedResources: message.resources,
        queuedReferences: message.references,
        restoreQueuedDraftOnFailure: false,
      });
    } catch {
      accepted = false;
    } finally {
      if (!accepted) {
        set((s) => {
          const current = s.queuedDraftsByThread[threadId] ?? [];
          return {
            queuedDraftsByThread: {
              ...s.queuedDraftsByThread,
              [threadId]: current.some((item) => item.id === message.id) ? current : [message, ...current],
            },
          };
        });
      }
      set((s) => ({ queuedDispatchingByThread: { ...s.queuedDispatchingByThread, [threadId]: false } }));
    }

    if (accepted && !get().streamingByThread[threadId] && (get().queuedDraftsByThread[threadId]?.length ?? 0) > 0) {
      void get().sendNextQueuedDraftMessage(threadId);
    }
    return accepted;
  },

  sendMessage: async (threadId, text, options) => {
    const api = getJinnApi();
    if (!api) return false;
    const state = get();
    const trimmed = text.trim();
    const resources = options?.queuedResources ?? state.draftResourcesByThread[threadId] ?? [];
    if (!trimmed && resources.length === 0) return false;

    // The draft carries what the person reads (`@名字`, `#目标:标题`); the message and the model get
    // the stable addresses those labels stand for.
    const draftReferences = options?.queuedReferences ?? state.draftReferencesByThread[threadId] ?? [];
    const messageText = expandPartnerMentions(expandDraftReferences(trimmed, draftReferences), state.partners);

    const imageIds = resources.filter((resource) => resource.kind === "image" && !resource.dataUrl).map((resource) => resource.id);
    const legacyImages = toLegacyImagePayloads(resources);
    const fileIds = resources.filter((resource) => resource.kind === "file").map((resource) => resource.id);
    // A first guess from the live state; what the main process answers below is what counts.
    const steered = Boolean(state.streamingByThread[threadId]);
    const citationRefs = [
      ...new Set((options?.untrustedBlocks ?? []).flatMap((block) => (block.ref ? [block.ref] : []))),
    ];
    // Shown at once; the main process streams the turn that follows.
    const userMsg: TimelineMessage = {
      id: newMessageId("u"),
      role: "user",
      authorName: state.sessionRotationByThread?.[threadId] === "rotating"
        ? "你（等待整理）"
        : steered ? "你（插话）" : "你",
      text: messageText,
      resources: resources.length > 0 ? resources : undefined,
      ...(citationRefs.length > 0 ? { citationRefs } : {}),
      ...(options?.untrustedBlocks && options.untrustedBlocks.length > 0
        ? { untrustedBlocks: options.untrustedBlocks }
        : {}),
      createdAt: new Date().toISOString(),
    };

    const currentThread = state.threads.find((t) => t.id === threadId);
    const shouldAutoTitle =
      (state.messagesByThread[threadId] ?? []).length === 0 &&
      (!currentThread?.title || currentThread.title === "新对话");
    // Only the text that was sent leaves the composer: a resend sends an earlier message's text and
    // leaves whatever the user is typing where it is.
    const takesTheDraft =
      options?.queuedResources === undefined &&
      options?.queuedReferences === undefined &&
      (state.draftsByThread[threadId] ?? "") === text;
    const restoreOnFailure = takesTheDraft || options?.restoreQueuedDraftOnFailure === true;
    const taken = { text: restoreOnFailure ? text : "", resources, references: draftReferences };
    set((s) => ({
      loadedHistoryThreads: { ...s.loadedHistoryThreads, [threadId]: true },
      messagesByThread: { ...s.messagesByThread, [threadId]: [...(s.messagesByThread[threadId] ?? []), userMsg] },
      draftsByThread: takesTheDraft ? { ...s.draftsByThread, [threadId]: "" } : s.draftsByThread,
      draftResourcesByThread: takesTheDraft ? { ...s.draftResourcesByThread, [threadId]: [] } : s.draftResourcesByThread,
      draftReferencesByThread: takesTheDraft ? { ...s.draftReferencesByThread, [threadId]: [] } : s.draftReferencesByThread,
    }));

    try {
      const partnerId = currentThread?.partnerId;
      const partner = partnerId ? state.partners.find((p) => p.id === partnerId) : undefined;
      const inheritedAcpModelId =
        partnerId && (partner === undefined || partner.runtime === "acp")
          ? state.acpModelPickByPartner[partnerId]
          : undefined;
      const effectiveModel =
        state.modelPickByThread[threadId] ??
        (inheritedAcpModelId ? { provider: "acp", modelId: inheritedAcpModelId } : undefined);
      const effectiveModeOverride =
        state.acpModeOverrideByThread[threadId] ??
        (partnerId && (partner === undefined || partner.runtime === "acp")
          ? state.acpModePickByPartner[partnerId]
          : undefined);
      const acceptance = await api.chat.sendMessage({
        threadId,
        text: messageText,
        // Never the app-wide default as such: sent as an explicit choice it would override the model
        // of a partner that has one of its own, in every conversation, forever.
        model: effectiveModel,
        modeOverride: effectiveModeOverride,
        ...(state.thinkingPickByThread[threadId] ? { thinkingLevel: state.thinkingPickByThread[threadId] } : {}),
        imageAttachmentIds: imageIds.length > 0 ? imageIds : undefined,
        images: legacyImages.length > 0 ? legacyImages : undefined,
        attachmentIds: fileIds.length > 0 ? fileIds : undefined,
        untrustedBlocks: options?.untrustedBlocks,
      });
      if (shouldAutoTitle && typeof api.chat.updateThread === "function") {
        const titleText = displayResourceText(trimmed, state.partners);
        const nextTitle = titleFrom(titleText || resources[0]?.name || "新对话");
        try {
          void Promise.resolve(api.chat.updateThread(threadId, { title: nextTitle }))
            .then(() =>
              set((s) => ({
                threads: s.threads.map((t) => (t.id === threadId ? { ...t, title: nextTitle } : t)),
              })),
            )
            .catch(() => undefined);
        } catch {
          // Non-fatal thread rename failure must never roll back an already-sent message.
        }
      }
      // Accepted. The main process decides whether this started a turn or steered the running one.
      const steered = acceptance === "steered";
      const authorName = steered ? "你（插话）" : "你";
      set((s) => {
        const tracking = s.turnByThread[threadId];
        return {
          messagesByThread: {
            ...s.messagesByThread,
            [threadId]: (s.messagesByThread[threadId] ?? []).map((message) =>
              message.id === userMsg.id && message.authorName !== authorName ? { ...message, authorName } : message,
            ),
          },
          // Remembered with its turn, so a steer that never reaches the model can be handed back by count.
          turnByThread:
            steered && tracking
              ? { ...s.turnByThread, [threadId]: { ...tracking, steerMessageIds: [...tracking.steerMessageIds, userMsg.id] } }
              : s.turnByThread,
        };
      });
      return true;
    } catch (error) {
      const refused: TimelineMessage = {
        id: newMessageId("e"),
        role: "system",
        authorName: "没能发送",
        tone: "warning",
        text: ipcErrorMessage(error),
        createdAt: new Date().toISOString(),
      };
      set((s) => {
        // Restore the refused text/references/resources while avoiding duplicating the exact same
        // line if it is already present in the composer, and deduplicate consecutive identical errors.
        const prevList = s.messagesByThread[threadId] ?? [];
        const withoutUser = prevList.filter((message) => message.id !== userMsg.id);
        const last = withoutUser[withoutUser.length - 1];
        const nextList =
          last?.role === "system" && last.tone === "warning" && last.text === refused.text
            ? withoutUser
            : [...withoutUser, refused];
        const typedMeanwhile = s.draftsByThread[threadId] ?? "";
        const alreadyHasTaken =
          Boolean(taken.text) &&
          (typedMeanwhile === taken.text ||
            typedMeanwhile.startsWith(`${taken.text}\n\n`) ||
            typedMeanwhile.endsWith(`\n\n${taken.text}`));
        const restoredText = !taken.text
          ? typedMeanwhile
          : alreadyHasTaken
            ? typedMeanwhile
            : typedMeanwhile.trim()
              ? `${taken.text}\n\n${typedMeanwhile}`
              : taken.text;
        const existingRefs = s.draftReferencesByThread[threadId] ?? [];
        const mergedRefs =
          taken.references.length > 0
            ? [
                ...existingRefs,
                ...taken.references.filter(
                  (ref) => !existingRefs.some((cur) => cur.text === ref.text && cur.ref === ref.ref),
                ),
              ]
            : existingRefs;
        const existingRes = s.draftResourcesByThread[threadId] ?? [];
        const mergedRes =
          taken.resources.length > 0
            ? [...existingRes, ...taken.resources.filter((res) => !existingRes.some((cur) => cur.id === res.id))]
            : existingRes;
        return {
          messagesByThread: {
            ...s.messagesByThread,
            [threadId]: nextList,
          },
          draftsByThread: restoreOnFailure ? { ...s.draftsByThread, [threadId]: restoredText } : s.draftsByThread,
          draftReferencesByThread: restoreOnFailure ? { ...s.draftReferencesByThread, [threadId]: mergedRefs } : s.draftReferencesByThread,
          draftResourcesByThread:
            taken.resources.length > 0
              ? { ...s.draftResourcesByThread, [threadId]: mergedRes }
              : s.draftResourcesByThread,
        };
      });
      return false;
    }
  },

  // A pick is this conversation's own: it is sent with the message and kept per conversation.
  // Until 2026-12-19 it also wrote the app-wide default, silently re-modeling every other
  // conversation that never picked one.
  pickModel: async (threadId, model) => {
    const partnerId = get().threads.find((t) => t.id === threadId)?.partnerId;
    if (model.provider === "acp") {
      rememberAcpModel(threadId, partnerId, model.modelId);
    }
    set((s) => ({
      modelPickByThread: { ...s.modelPickByThread, [threadId]: model },
      ...(model.provider === "acp" && partnerId
        ? { acpModelPickByPartner: { ...s.acpModelPickByPartner, [partnerId]: model.modelId } }
        : {}),
    }));
  },

  pickThinking: (threadId, level) => {
    set((s) => ({ thinkingPickByThread: { ...s.thinkingPickByThread, [threadId]: level ?? undefined } }));
  },

  setAcpModeOverride: (threadId, mode) => {
    const partnerId = get().threads.find((t) => t.id === threadId)?.partnerId;
    rememberAcpMode(threadId, partnerId, mode);
    set((s) => ({
      acpModeOverrideByThread: { ...s.acpModeOverrideByThread, [threadId]: mode ?? undefined },
      ...(partnerId
        ? { acpModePickByPartner: { ...s.acpModePickByPartner, [partnerId]: mode ?? undefined } }
        : {}),
    }));
  },

  invalidateAcpProbe: (partnerId) => {
    if (!partnerId) return;
    set((s) => ({
      acpProbeByPartner: omit(s.acpProbeByPartner, partnerId),
      acpProbeAtByPartner: omit(s.acpProbeAtByPartner, partnerId),
    }));
  },

  loadCachedProbe: async (partnerId) => {
    if (!partnerId) return;
    const api = getJinnApi();
    if (!api || typeof api.partners?.getCachedSessionConfig !== "function") return;
    // A probe already in flight owns the slot: its answer will be fresher than anything on disk.
    if (get().acpProbeLoadingByPartner[partnerId]) return;
    try {
      const snapshot = await api.partners.getCachedSessionConfig(partnerId);
      // No stored answer under the current launch configuration: keep what is shown, clear nothing.
      if (!snapshot) return;
      set((s) => ({
        acpProbeByPartner: { ...s.acpProbeByPartner, [partnerId]: snapshot.probe },
        acpProbeAtByPartner: { ...s.acpProbeAtByPartner, [partnerId]: snapshot.probedAt },
      }));
    } catch {
      // A failed cache read is not worth a toast: the shown list (if any) stays usable as-is.
    }
  },

  probePartnerSessionConfig: async (partnerId, force = false) => {
    if (!partnerId) return null;
    const state = get();
    if (!force && state.acpProbeByPartner[partnerId]) {
      return state.acpProbeByPartner[partnerId] ?? null;
    }
    if (state.acpProbeLoadingByPartner[partnerId]) return null;
    const api = getJinnApi();
    if (!api || typeof api.partners?.probeSessionConfig !== "function") return null;
    set((s) => ({ acpProbeLoadingByPartner: { ...s.acpProbeLoadingByPartner, [partnerId]: true } }));
    try {
      const probe = await api.partners.probeSessionConfig(partnerId, force);
      set((s) => ({
        acpProbeByPartner: { ...s.acpProbeByPartner, [partnerId]: probe },
        acpProbeAtByPartner: { ...s.acpProbeAtByPartner, [partnerId]: new Date().toISOString() },
        acpProbeLoadingByPartner: { ...s.acpProbeLoadingByPartner, [partnerId]: false },
      }));
      return probe;
    } catch {
      // Failure keeps the previous list (if any) on screen; only the loading flag clears.
      set((s) => ({ acpProbeLoadingByPartner: { ...s.acpProbeLoadingByPartner, [partnerId]: false } }));
      return null;
    }
  },

  resendMessage: async (threadId, message) => {
    // The resend sends exactly that message's text and attachments, so the composer must be free: what
    // waits there would be replaced, so it is left alone and the resend is refused.
    const busy =
      Boolean((get().draftsByThread[threadId] ?? "").trim()) || (get().draftResourcesByThread[threadId] ?? []).length > 0;
    if (busy) {
      toast.error("输入框里还有没发完的内容，这条消息没有重发。先发送或清空输入框，再点「重发」。");
      return false;
    }
    set((s) => ({
      draftResourcesByThread: { ...s.draftResourcesByThread, [threadId]: message.resources ?? [] },
    }));
    return get().sendMessage(threadId, message.text, {
      ...(message.untrustedBlocks ? { untrustedBlocks: message.untrustedBlocks } : {}),
    });
  },

  restoreMessages: (threadId, messageIds) => {
    const state = get();
    const messages = (state.messagesByThread[threadId] ?? []).filter((message) => messageIds.includes(message.id));
    if (messages.length === 0) return;
    const { patch } = takeBack(state, threadId, messages, true);
    set((s) => ({
      ...patch,
      messagesByThread: {
        ...s.messagesByThread,
        [threadId]: (s.messagesByThread[threadId] ?? []).map((message) =>
          message.restoreMessageIds ? { ...message, restoreMessageIds: undefined } : message,
        ),
      },
    }));
  },

  stopThread: async (threadId) => {
    await getJinnApi()?.chat.stop(threadId);
  },

  completeHandoff: async (profileId) => {
    const state = get();
    const notice = state.handoffNotices[profileId] ?? (state.handoffNotice?.profileId === profileId ? state.handoffNotice : undefined);
    if (!notice) return;
    try {
      const resumed = await getJinnApi()?.browser.completeHandoff(profileId);
      const nextNotices = { ...get().handoffNotices };
      delete nextNotices[profileId];
      const nextNotice = Object.values(nextNotices)[0] ?? null;
      set({ handoffNotices: nextNotices, handoffNotice: nextNotice });
      if (resumed === false) {
        toast.error("这次登录等待已经结束，没有需要继续的交接触发；需要时可重新发起。");
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "交还浏览器失败，登录窗口和登录态仍然保留，可以重试。");
    }
  },

  declineHandoff: async (threadId) => {
    const state = get();
    const profiles = new Set(
      Object.values(state.handoffNotices)
        .filter((notice) => notice.threadId === threadId)
        .map((notice) => notice.profileId),
    );
    if (state.handoffNotice?.threadId === threadId) profiles.add(state.handoffNotice.profileId);
    try {
      const declined = await getJinnApi()?.browser.declineHandoff(threadId);
      const nextNotices = { ...get().handoffNotices };
      for (const profileId of profiles) delete nextNotices[profileId];
      const nextNotice = Object.values(nextNotices)[0] ?? null;
      set({ handoffNotices: nextNotices, handoffNotice: nextNotice });
      if (declined === false) {
        toast.info("这次等待已经结束，无需再处理。");
        return;
      }
      toast.info(`已告诉 ${mainAgentName(get().partners)} 这次不处理。`);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "没能结束这次等待，请求还在，可以重试。");
    }
  },

  handleChatEvent: (event) => {
    const { patch, shouldRefreshCounts } = reduceChatStreamEvent(get(), event);
    set(patch);
    if (event.type === "turn_end") void get().sendNextQueuedDraftMessage(event.threadId);
    if (event.type === "turn_end" && event.fallbackNotes && event.fallbackNotes.length > 0) {
      const thread = get().threads.find((t) => t.id === event.threadId);
      if (thread?.partnerId) {
        // Refresh from the persisted probe cache in place instead of wiping the current list,
        // so the composer never flashes back to "未探测" or drops the mode selector on fallback.
        void get().loadCachedProbe(thread.partnerId);
      }
    }
    if (event.type === "handoff_requested" && event.threadId === get().activeThreadId) {
      const state = get();
      const liveTabs = state.browserState.tabs ?? {};
      const matching =
        state.workbenchTabs.find(
          (tab) => tab.kind === "browser" && tab.profileId === event.profileId && Boolean(liveTabs[tab.id]?.url),
        ) ?? state.workbenchTabs.find((tab) => tab.kind === "browser" && tab.profileId === event.profileId);
      if (matching) {
        set({ activeWorkbenchTabId: matching.id, activeBrowserProfileId: event.profileId });
      } else {
        void get().openBrowserTab(event.profileId);
      }
    }
    if (shouldRefreshCounts) {
      void get().refreshSidebarCounts();
    }
  },
  };
};

function omit<T>(record: Readonly<Record<string, T>>, key: string): Readonly<Record<string, T>> {
  const next = { ...record };
  delete next[key];
  return next;
}
