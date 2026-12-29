import { basename } from "node:path";
import { existsSync, statSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { shell } from "electron";
import type { ModelSelection, ThreadRecord } from "@shared/domain";
import type { ChatThreadPatch } from "@shared/ipc";
import { THINKING_LEVEL_VALUES } from "@shared/thinkingLevels";
import type { ChatImageAttachment, ChatResource, ChatUntrustedBlock } from "@shared/chatResource";
import type { AttachmentService, StagedAttachmentRecord } from "../attachments/attachmentService";
import type { TrustedIpcHandle } from "./trustedHandle";
import type { PiSessionHost } from "../pi/sessionHost";
import type { PartnerManager } from "../partners/partnerManager";
import type { CreateThreadInput } from "../pi/threadLifecycle";
import type { ThreadService } from "../domain/threadService";
import type { ResourceResolver } from "../domain/resourceResolver";
import { readLastUsageSnapshotFromSessionFile, readThreadPreview } from "../pi/sessionHistory";

export interface ChatIpcDeps {
  readonly rooms?: import("../room/service").RoomService;
  readonly threads: ThreadService;
  readonly attachmentService: AttachmentService;
  readonly sessionHost: PiSessionHost;
  readonly partnerManager: PartnerManager;
  readonly resourceResolver: ResourceResolver;
  readonly onThreadDeleted?: (threadId: string) => void;
  readonly onThreadStop?: (threadId: string) => Promise<void> | undefined;
  /** Notifies derived search indexes when threads are created, renamed, archived, or deleted (24). */
  readonly onThreadCatalogChanged?: () => void;
  /** Optional external channel binding lookup (single source of truth from ChannelRegistry). */
  readonly getChannelBinding?: (threadId: string) => ThreadRecord["channelBinding"];
}

/**
 * Chat IPC. `sendMessage` resolves at acceptance — the renderer gets its draft state back at once and
 * follows progress through `jinn:chat:event`. File resources are addressed only by the opaque
 * attachment handle; every path stays on this side.
 */
export function registerChatIpcHandlers(deps: ChatIpcDeps, handle: TrustedIpcHandle): void {
  const { threads, attachmentService, sessionHost, resourceResolver } = deps;

  // Previews cost one bounded tail read per changed session; an unchanged file answers from cache.
  const previewCache = new Map<string, { at: number; size: number; preview: string }>();
  handle("jinn:chat:listThreads", async () => {
    const list = await threads.list();
    // A session file only appears once a first message landed in it: this separates a conversation
    // that has been used from a hollow shell created for a goal and never chatted in (goal entry
    // resolution picks the advancing conversation by it).
    const annotated = list.map((thread) => {
      let preview = "";
      try {
        const stat = statSync(thread.piSessionPath);
        const key = thread.piSessionPath;
        const cached = previewCache.get(key);
        if (cached && cached.at === stat.mtimeMs && cached.size === stat.size) {
          preview = cached.preview;
        } else {
          preview = readThreadPreview(thread.piSessionPath);
          previewCache.set(key, { at: stat.mtimeMs, size: stat.size, preview });
        }
      } catch {
        preview = "";
      }
      if(deps.rooms?.exists(thread.id)) return {...thread,room:true,hasMessages:true,preview:"临时群聊"};
      return { ...thread, hasMessages: existsSync(thread.piSessionPath), preview };
    });
    if (!deps.getChannelBinding) return annotated;
    return annotated.map((thread) => {
      const channelBinding = deps.getChannelBinding!(thread.id);
      return channelBinding ? { ...thread, channelBinding } : thread;
    });
  });
  handle("jinn:chat:loadMessages", async (_event, threadId: string) => {
    const partnerMessages = await deps.partnerManager.loadDirectChatMessages(threadId);
    return partnerMessages ?? sessionHost.loadThreadMessages(threadId);
  });
  handle("jinn:chat:createThread", async (_event, input: CreateThreadInput) => {
    const created = await sessionHost.createThread(input ?? {});
    deps.onThreadCatalogChanged?.();
    return created;
  });
  handle("jinn:chat:updateThread", async (_event, threadId: string, patch: ChatThreadPatch) => {
    const run = async () => {
    if(deps.rooms?.exists(threadId) && patch.partnerId!==undefined) throw Error("请在群聊内调整成员。");
    let nextPartnerId: string | undefined;
    if (patch.partnerId !== undefined) {
      const requestedPartnerId = patch.partnerId.trim();
      if (!requestedPartnerId) throw new Error("对话伙伴 ID 不能为空。");
      const existing = await threads.get(threadId);
      if (!existing) throw new Error(`未找到对话 ${threadId}`);
      if (requestedPartnerId !== existing.partnerId) {
        const directMessages = await deps.partnerManager.loadDirectChatMessages(threadId);
        const piMessages = directMessages ? [] : await sessionHost.loadThreadMessages(threadId);
        if ((directMessages?.length ?? 0) > 0 || piMessages.length > 0) {
          throw new Error("对话已发送过消息，无法再切换对话伙伴；请新建一条对话。");
        }
        const targetPartner = deps.partnerManager.getPartner(requestedPartnerId);
        if (!targetPartner) throw new Error(`未找到伙伴「${requestedPartnerId}」。`);
        if (!targetPartner.enabled) throw new Error(`伙伴「${targetPartner.name}」已停用，请先启用后再切换。`);
        nextPartnerId = targetPartner.id;
      }
    }
    const safePatch: ChatThreadPatch = {
      title: patch.title,
      partnerId: nextPartnerId,
      pinned: patch.pinned,
      workspacePath: patch.workspacePath,
      workspacePaths: patch.workspacePaths,
    };
    let updated: ThreadRecord = await threads.patch(threadId, safePatch);
    if (patch.archived !== undefined) {
      const archivedResult = await sessionHost.setThreadArchived(threadId, patch.archived);
      if (archivedResult) updated = archivedResult;
    }
    if (safePatch.workspacePath !== undefined || safePatch.workspacePaths !== undefined || nextPartnerId !== undefined) {
      sessionHost.invalidateThreadSession(threadId);
    }
    if (patch.title !== undefined || patch.archived !== undefined || patch.workspacePath !== undefined || nextPartnerId !== undefined) {
      deps.onThreadCatalogChanged?.();
    }
    return updated;
    };
    return deps.rooms ? deps.rooms.update(threadId,!!patch.archived || patch.workspacePath!==undefined || patch.workspacePaths!==undefined,run):run();
  });
  handle("jinn:chat:deleteThread", async (_event, threadId: string) => {
    const run=async()=>{
    await deps.onThreadStop?.(threadId);
    const jobs = await deps.partnerManager.listJobs(threadId).catch(() => []);
    const activeJobs = jobs.filter((job) => job.status === "queued" || job.status === "running");
    if (activeJobs.length > 0) {
      await Promise.allSettled(activeJobs.map((job) => deps.partnerManager.cancelJob(job.id)));
    }
    if (await deps.partnerManager.isDirectChatThread(threadId)) deps.partnerManager.deleteDirectChat(threadId);
    const deleted = await sessionHost.deleteThread(threadId);
    deps.onThreadDeleted?.(threadId);
    deps.onThreadCatalogChanged?.();
    return deleted;
    };
    return deps.rooms?deps.rooms.remove(threadId,run):run();
  });
  handle(
    "jinn:chat:stageAttachment",
    (_event, input: { readonly fileName: string; readonly mimeType: string; readonly dataBase64: string }) =>
      attachmentService.stageAttachment(input),
  );
  handle(
    "jinn:chat:sendMessage",
    async (
      _event,
      input: {
        readonly threadId: string;
        readonly text: string;
        readonly model?: ModelSelection;
        readonly modeOverride?: string | null;
        readonly thinkingLevel?: string;
        readonly images?: readonly ChatImageAttachment[];
        readonly imageAttachmentIds?: readonly string[];
        readonly attachmentIds?: readonly string[];
        readonly untrustedBlocks?: readonly ChatUntrustedBlock[];
      },
    ) => {
      if(deps.rooms?.blocked(input.threadId)) throw Error("请在群聊内点名发送。未发送附件。");
      const attachments = attachmentService.resolveAttachmentIds(input.attachmentIds);
      const images = [
        ...(input.images ?? []),
        ...(input.imageAttachmentIds ?? []).map((id) => attachmentService.readImageAttachment(id)),
      ];
      const thread = await threads.get(input.threadId);
      // `{{kind:target}}` is a stable address; the model gets the id and the current label.
      // A lookup that fails leaves the person's text exactly as typed.
      const text = await resourceResolver
        .renderText(input.text, { cwd: thread?.workspacePath ?? null })
        .catch(() => input.text);
      // A level the vocabulary does not name is not a level: it is dropped, and the turn runs on
      // the model's own order — the same as the person never picking one.
      const thinkingLevel = THINKING_LEVEL_VALUES.find((level) => level === input.thinkingLevel);
      await deps.onThreadStop?.(input.threadId);
      if (await deps.partnerManager.isDirectChatThread(input.threadId)) {
        if (!thread) throw new Error("伙伴对话不存在，消息未发送。");
        const attachmentContext = buildDirectChatAttachmentContext(attachments, attachmentService);
        const attachmentLabels = [
          ...attachments.map((att) => att.name),
          ...images.map((img, index) => img.name?.trim() || `图片 ${index + 1}`),
        ];
        const turnId = randomUUID();
        sessionHost.emitEvent({ type: "turn_start", threadId: input.threadId, turnId, partnerId: thread.partnerId, triggerSource: "user" });
        let streamed = false;
        let assistantResources: readonly ChatResource[] = [];
        let fallbackNotes: readonly string[] | undefined;
        try {
          const answer = await deps.partnerManager.sendDirectChatMessage(input.threadId, text, {
            modelOverride: input.model,
            modeOverride: input.modeOverride,
            ...(images.length > 0 ? { images } : {}),
            ...(attachmentContext ? { attachmentContext } : {}),
            ...(attachmentLabels.length > 0 ? { attachmentLabels } : {}),
            onFallbackNotes: (notes) => {
              fallbackNotes = notes;
            },
            onAssistantResources: (resources) => {
              assistantResources = resources;
            },
            onDelta: (delta) => {
              if (!delta) return;
              streamed = true;
              sessionHost.emitEvent({ type: "text_delta", threadId: input.threadId, delta });
            },
          });
          if (answer === null) throw new Error("该伙伴当前不支持直接交流。");
          if (!streamed) {
            sessionHost.emitEvent({ type: "text_delta", threadId: input.threadId, delta: answer });
          }
          sessionHost.emitEvent({
            type: "turn_end",
            threadId: input.threadId,
            turnId,
            status: "completed",
            finishedAt: new Date().toISOString(),
            ...(assistantResources.length > 0 ? { assistantResources } : {}),
            ...(fallbackNotes && fallbackNotes.length > 0 ? { fallbackNotes } : {}),
          });
          return "started";
        } catch (error) {
          const cancelled = deps.partnerManager.consumeDirectChatCancellation(input.threadId);
          sessionHost.emitEvent({
            type: "turn_end",
            threadId: input.threadId,
            turnId,
            status: cancelled ? "cancelled" : "failed",
            finishedAt: new Date().toISOString(),
            ...(!cancelled ? { error: error instanceof Error ? error.message : String(error) } : {}),
          });
          // Once `turn_start` has fired, the turn owns failure reporting via `turn_end`; rethrowing here
          // would make the renderer emit a duplicate pre-acceptance "没能发送" warning card.
          return "started";
        }
      }
      const accepted = await sessionHost.acceptMessage({
        threadId: input.threadId,
        text,
        model: input.model,
        ...(thinkingLevel ? { thinkingLevel } : {}),
        images,
        attachments: attachments.length > 0 ? attachments : undefined,
        untrustedBlocks: input.untrustedBlocks,
      });
      // A promise does not cross IPC; the renderer gets which of the two happened.
      return accepted.kind;
    },
  );
  handle("jinn:chat:readResource", (_event, attachmentId: string) =>
    attachmentService.readAttachmentText(attachmentId),
  );
  handle("jinn:chat:readImageResource", (_event, attachmentId: string) =>
    attachmentService.readImagePreview(attachmentId),
  );
  handle("jinn:chat:openResource", async (_event, attachmentId: string) => {
    const target = attachmentService.materializeOpenableCopy(attachmentId);
    attachmentService.assertOpenCopyIsRegularFile(target);
    const failure = await shell.openPath(target);
    if (failure) {
      throw new Error(
        `无法用默认应用打开「${basename(target)}」（${failure}）。可以在 Finder 里手动打开，或为这种文件换一个默认应用；原文件未受影响。`,
      );
    }
  });
  // The Finder gets the disposable copy too: a double-click there hands the file to another app.
  handle("jinn:chat:revealResource", (_event, attachmentId: string) => {
    shell.showItemInFolder(attachmentService.materializeOpenableCopy(attachmentId));
  });
  handle("jinn:chat:stop", async (_event, threadId: string) => {
    if (await deps.partnerManager.isDirectChatThread(threadId)) {
      deps.partnerManager.stopDirectChat(threadId);
      return;
    }
    try { await deps.onThreadStop?.(threadId); } finally { await sessionHost.stop(threadId); }
  });
  // Rollout 05b: the thread's current context summary (live in-memory view, with read-only JSONL usage fallback after restart).
  handle("jinn:chat:getContextSummary", async (_event, threadId: string) => {
    const live = sessionHost.contextSummaries.get(threadId);
    if (live?.request) return live;
    const thread = await threads.get(threadId).catch(() => null);
    const snapshot = thread?.piSessionPath ? readLastUsageSnapshotFromSessionFile(thread.piSessionPath) : null;
    if (!snapshot) return live;
    return {
      threadId,
      outline: live?.outline ?? null,
      compaction: live?.compaction ?? null,
      updatedAt: live && live.updatedAt > snapshot.at ? live.updatedAt : snapshot.at,
      request: snapshot,
      ...(live?.history ? { history: live.history } : {}),
    };
  });
}

const DIRECT_CHAT_ATTACHMENT_PER_FILE_CHARS = 16_000;
const DIRECT_CHAT_ATTACHMENT_TOTAL_CHARS = 48_000;

/**
 * Extracts bounded readable text from staged document attachments for external partner direct chats.
 * Fails closed before `turn_start` when an attachment carries no readable text (e.g. opaque binary)
 * so nothing is silently dropped.
 */
function buildDirectChatAttachmentContext(
  attachments: readonly StagedAttachmentRecord[],
  attachmentService: AttachmentService,
): string | null {
  if (attachments.length === 0) return null;
  let remaining = DIRECT_CHAT_ATTACHMENT_TOTAL_CHARS;
  const blocks: string[] = [];
  for (const attachment of attachments) {
    if (remaining <= 0) {
      blocks.push(`[附带文档：${attachment.name} (${attachment.id})，已达单轮总字数上限，未展开正文]`);
      continue;
    }
    let extracted: ReturnType<AttachmentService["readAttachmentText"]>;
    try {
      extracted = attachmentService.readAttachmentText(
        attachment.id,
        Math.min(DIRECT_CHAT_ATTACHMENT_PER_FILE_CHARS, remaining),
      );
    } catch {
      throw new Error(
        `附件「${attachment.name}」无法提取可读文本，外部伙伴直聊暂不支持无文本二进制文件；消息未发送，原文件未受影响。`,
      );
    }
    remaining = Math.max(0, remaining - extracted.text.length);
    const truncationNote = extracted.truncated
      ? `，已截取前 ${extracted.text.length}/${extracted.totalChars} 字`
      : "";
    blocks.push(`[附带文档：${attachment.name} (${attachment.id})${truncationNote}]\n${extracted.text}`);
  }
  return blocks.join("\n\n");
}
