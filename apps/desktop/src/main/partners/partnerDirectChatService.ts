import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import type { ChatImageAttachment, ChatResource } from "@shared/chatResource";
import { imageExtensionFor, imageResource } from "@shared/chatResource";
import type { ChatHistoryMessage } from "@shared/chatStream";
import type { ModelSelection, PartnerRuntimeKind } from "@shared/domain";
import type { AttachmentService } from "../attachments/attachmentService";
import { resolveThreadExecution } from "../pi/threadPaths";
import { effectivePermissionPolicy, permissionPolicyFilePath } from "../safety/permissionPolicy";
import { canonicalizeToolPath, isPathInsideWorkspaces } from "../safety/pathPolicy";
import { writeTextFileAtomic } from "../storage/atomicJsonStore";
import type { ConfigStore } from "../storage/configStore";
import type { JinnPaths } from "../storage/paths";
import type { JinnRepositories } from "../storage/repositories";
import type { PartnerRuntimeAdapter, PartnerRuntimeContext } from "./runtimeRegistry";

interface PartnerDirectChatState {
  readonly sessionId: string | null;
  readonly resumeSupported: boolean | null;
  readonly messages: readonly ChatHistoryMessage[];
}

interface DirectChatMessage {
  readonly id: string;
  readonly role: "user" | "assistant" | "system";
  readonly authorName: string;
  readonly text: string;
  /** Attached resources carried on the message (e.g. images an ACP agent returned with its answer). */
  readonly resources?: readonly ChatResource[];
  readonly createdAt: string;
}

interface PartnerChatJournalEntry {
  readonly messages: readonly DirectChatMessage[];
  readonly sessionId: string | null;
  readonly resumeSupported: boolean | null;
}

/** A stored ChatResource must at least carry its handle facts; unknown extra shapes fail the record. */
function hasValidResources(value: unknown): boolean {
  if (!Array.isArray(value)) return false;
  return value.every((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return false;
    const record = item as Record<string, unknown>;
    return typeof record.id === "string" &&
      (record.kind === "file" || record.kind === "image") &&
      typeof record.name === "string" &&
      typeof record.size === "number" &&
      typeof record.mimeType === "string";
  });
}

function isPartnerDirectChatMessage(value: unknown): value is DirectChatMessage {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return typeof record.id === "string" &&
    (record.role === "user" || record.role === "assistant" || record.role === "system") &&
    typeof record.authorName === "string" && typeof record.text === "string" && typeof record.createdAt === "string" &&
    (record.resources === undefined || hasValidResources(record.resources));
}

function isPartnerChatJournalEntry(value: unknown): value is PartnerChatJournalEntry {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return Array.isArray(record.messages) && record.messages.every(isPartnerDirectChatMessage) &&
    (record.sessionId === null || typeof record.sessionId === "string") &&
    (record.resumeSupported === null || typeof record.resumeSupported === "boolean");
}

function isPartnerDirectChatState(value: unknown): value is PartnerDirectChatState {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    (record.sessionId === null || typeof record.sessionId === "string") &&
    (record.resumeSupported === null || typeof record.resumeSupported === "boolean") &&
    Array.isArray(record.messages) &&
    record.messages.every((message) => {
      if (!message || typeof message !== "object" || Array.isArray(message)) return false;
      const item = message as Record<string, unknown>;
      return (
        typeof item.id === "string" &&
        (item.role === "user" || item.role === "assistant" || item.role === "system") &&
        typeof item.authorName === "string" &&
        typeof item.text === "string" &&
        typeof item.createdAt === "string" &&
        (item.resources === undefined || hasValidResources(item.resources))
      );
    })
  );
}

export interface SendDirectChatOptions {
  readonly onDelta?: (delta: string) => void;
  /** Resource cards for the assistant message, handed out before the turn ends so the live timeline shows them. */
  readonly onAssistantResources?: (resources: readonly ChatResource[]) => void;
  readonly modelOverride?: ModelSelection | null;
  readonly modeOverride?: string | null;
  readonly images?: readonly ChatImageAttachment[];
  /** Bounded extracted document text appended to this turn's prompt without polluting persisted history. */
  readonly attachmentContext?: string | null;
  /** Lightweight file/image names persisted alongside user history for continuity. */
  readonly attachmentLabels?: readonly string[];
  readonly onFallbackNotes?: (notes: readonly string[]) => void;
}

export class PartnerDirectChatService {
  private readonly directChatCancels = new Map<string, () => void>();
  private readonly directChatRunning = new Set<string>();
  private readonly activePartnerByThread = new Map<string, string>();
  private readonly cancelledDirectChats = new Set<string>();

  constructor(
    private readonly paths: JinnPaths,
    private readonly configStore: ConfigStore,
    private readonly repos: JinnRepositories,
    private readonly resolveAdapter: (runtime: PartnerRuntimeKind) => PartnerRuntimeAdapter | undefined,
    private readonly runtimeContext: () => PartnerRuntimeContext,
    private readonly redact: (text: string) => Promise<string>,
    /** Stages images an external agent returned with its answer into `~/.jinn/blobs/attachments/`. */
    private readonly attachments?: AttachmentService,
  ) {}

  private directChatFile(threadId: string): string {
    if (!/^[A-Za-z0-9_-]+$/.test(threadId)) throw new Error("对话 ID 无效，无法定位伙伴聊天记录。");
    return join(this.paths.sessionsDir, `${threadId}.partner-chat.json`);
  }

  private directChatHistoryFile(threadId: string): string {
    return `${this.directChatFile(threadId)}l`;
  }

  private readDirectChatState(threadId: string): PartnerDirectChatState {
    const file = this.directChatFile(threadId);
    let parsed: PartnerDirectChatState = { sessionId: null, resumeSupported: null, messages: [] };
    if (existsSync(file)) {
      let raw: unknown;
      try { raw = JSON.parse(readFileSync(file, "utf8")) as unknown; }
      catch { throw new Error("伙伴聊天记录无法读取；原记录仍保留，请勿删除该文件。"); }
      if (!isPartnerDirectChatState(raw)) throw new Error("伙伴聊天记录格式不受支持；原记录仍保留，请勿覆盖。");
      parsed = raw;
    }
    const journal = this.directChatHistoryFile(threadId);
    if (!existsSync(journal)) return parsed;
    const rawJournal = readFileSync(journal, "utf8");
    const terminated = rawJournal.endsWith("\n");
    const lines = rawJournal.split("\n");
    if (terminated) lines.pop();
    const entries: PartnerChatJournalEntry[] = [];
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      if (!line) continue;
      let value: unknown;
      try { value = JSON.parse(line) as unknown; }
      catch (error) {
        const isIncompleteTail = !terminated && index === lines.length - 1;
        if (!isIncompleteTail) throw new Error("伙伴聊天历史分段格式无效；原记录仍保留。", { cause: error });
        this.recoverIncompleteJournalTail(journal, rawJournal, line);
        break;
      }
      if (!isPartnerChatJournalEntry(value)) {
        throw new Error("伙伴聊天历史分段格式无效；原记录仍保留。");
      }
      entries.push(value);
    }
    if (!terminated && entries.length === lines.filter(Boolean).length) appendFileSync(journal, "\n", { encoding: "utf8" });
    const byId = new Map<string, ChatHistoryMessage>();
    for (const message of parsed.messages) byId.set(message.id, message);
    for (const entry of entries) for (const message of entry.messages) byId.set(message.id, message);
    const latest = entries.at(-1);
    return latest ? { sessionId: latest.sessionId, resumeSupported: latest.resumeSupported, messages: [...byId.values()] } : parsed;
  }

  private recoverIncompleteJournalTail(file: string, raw: string, fragment: string): void {
    const backup = `${file}.corrupt-${Date.now()}-${randomUUID()}`;
    writeFileSync(backup, fragment, { encoding: "utf8", flag: "wx", mode: 0o600 });
    const lastNewline = raw.lastIndexOf("\n");
    writeTextFileAtomic(file, lastNewline < 0 ? "" : raw.slice(0, lastNewline + 1));
  }

  private appendDirectChatMessages(threadId: string, messages: readonly ChatHistoryMessage[], sessionId: string | null, resumeSupported: boolean | null): void {
    const journal = this.directChatHistoryFile(threadId);
    mkdirSync(dirname(journal), { recursive: true });
    const entry: PartnerChatJournalEntry = { messages, sessionId, resumeSupported };
    appendFileSync(journal, `${JSON.stringify(entry)}\n`, { encoding: "utf8", mode: 0o600 });
  }

  hasActiveDirectChatForPartner(partnerId: string): boolean {
    return [...this.activePartnerByThread.values()].includes(partnerId);
  }

  running(id: string): boolean { return this.directChatRunning.has(id); }

  async isDirectChatThread(threadId: string): Promise<boolean> {
    const thread = await this.repos.getThread(threadId);
    if (!thread) return false;
    const partner = this.configStore.getPartner(thread.partnerId);
    if (!partner) return false;
    return typeof this.resolveAdapter(partner.runtime)?.chatTurn === "function";
  }

  async loadDirectChatMessages(threadId: string): Promise<readonly ChatHistoryMessage[] | null> {
    const thread = await this.repos.getThread(threadId);
    if (!thread) return null;
    const partner = this.configStore.getPartner(thread.partnerId);
    if (!partner || typeof this.resolveAdapter(partner.runtime)?.chatTurn !== "function") return null;
    return this.readDirectChatState(threadId).messages;
  }

  async sendDirectChatMessage(threadId: string, text: string, options?: SendDirectChatOptions): Promise<string | null> {
    if (this.directChatRunning.has(threadId)) throw new Error("该伙伴正在回复，请等待本轮结束后再发送。");
    this.cancelledDirectChats.delete(threadId);
    this.directChatRunning.add(threadId);
    try {
      const thread = await this.repos.getThread(threadId);
      if (!thread) throw new Error("伙伴对话不存在，消息未发送。");
      const partner = this.configStore.getPartner(thread.partnerId);
      if (!partner) return null;
      const adapter = this.resolveAdapter(partner.runtime);
      if (!adapter?.chatTurn) return null;
      if (!partner.enabled) throw new Error(`伙伴「${partner.name}」已停用，请先启用后再交流。`);
      this.activePartnerByThread.set(threadId, partner.id);
      const trimmed = text.trim();
      const images = options?.images ?? [];
      const attachmentContext = options?.attachmentContext?.trim() ?? "";
      const attachmentLabels = (options?.attachmentLabels ?? [])
        .map((label) => label.trim())
        .filter((label) => label.length > 0);
      if (!trimmed && images.length === 0 && !attachmentContext) {
        throw new Error("消息内容为空，未发送。");
      }

      const permission = effectivePermissionPolicy(permissionPolicyFilePath(this.paths.homeDir), thread.id);
      const execution = await resolveThreadExecution(this.paths, this.repos, thread, permission);
      const requestedCwd = (partner.defaultCwd ?? "").trim() || execution.cwd;
      const cwd = canonicalizeToolPath(requestedCwd);
      if (!existsSync(cwd)) throw new Error(`伙伴工作目录不存在：${cwd}。请在伙伴配置中修正工作目录。`);
      if (!isPathInsideWorkspaces(cwd, execution.workspaces)) {
        throw new Error(`伙伴工作目录 ${cwd} 不在当前对话已授权的目录范围内；未启动 Agent。`);
      }

      const state = this.readDirectChatState(threadId);
      const history = state.resumeSupported === false
        ? state.messages.slice(-40).map((message) => `${message.role === "user" ? "用户" : partner.name}：\n${message.text}`).join("\n\n")
        : "";
      const baseMessage = trimmed || (images.length > 0 ? "请查看附带的图片并回复。" : "请查看附带的文档并回复。");
      const turnPayload = attachmentContext ? `${baseMessage}\n\n${attachmentContext}` : baseMessage;
      const prompt = history
        ? `以下是此前的一对一对话记录，请在此基础上继续，不要重复回答历史问题。\n\n${history}\n\n用户最新消息：\n${turnPayload}`
        : turnPayload;

      const outcome = await adapter.chatTurn(
        {
          partner,
          persona: this.configStore.readPartnerPrompt(partner).trim(),
          prompt,
          cwd,
          authorizedRoots: execution.workspaces,
          localExecution: partner.role === "boss" ? permission.localExecution : "sandboxed",
          externalSessionId: state.sessionId,
          ...(options?.modelOverride !== undefined ? { modelOverride: options.modelOverride } : {}),
          ...(options?.modeOverride !== undefined ? { modeOverride: options.modeOverride } : {}),
          ...(images.length > 0 ? { images } : {}),
          // Buffering until completion prevents secrets split across provider deltas from escaping redaction.
          registerCancel: (cancel) => {
            if (this.cancelledDirectChats.has(threadId)) cancel();
            else this.directChatCancels.set(threadId, cancel);
          },
          isCancelled: () => this.cancelledDirectChats.has(threadId),
        },
        this.runtimeContext(),
      );
      if (this.cancelledDirectChats.has(threadId)) throw new Error("伙伴对话已停止。");
      if (outcome.fallbackNotes && outcome.fallbackNotes.length > 0) {
        options?.onFallbackNotes?.(await Promise.all(outcome.fallbackNotes.map((note) => this.redact(note))));
      }
      const answer = (await this.redact(outcome.text)).trim();
      // The agent's own pictures are first-class attachments: staged into the same blob store the
      // person's uploads use, addressed by the same opaque handles. A picture that cannot be staged
      // is said in the message — never silently dropped, and never fatal to the text already earned.
      const assistantResources: ChatResource[] = [];
      const imageNotes: string[] = [];
      for (const [index, image] of (outcome.images ?? []).entries()) {
        const label = `第 ${index + 1} 张图片`;
        try {
          if (!this.attachments) throw new Error("附件存储未就绪");
          const handle = await this.attachments.stageAttachment({
            fileName: `伙伴图片-${index + 1}.${imageExtensionFor(image.mimeType)}`,
            mimeType: image.mimeType,
            dataBase64: image.dataBase64,
          });
          assistantResources.push(imageResource(handle));
        } catch (error) {
          const reason = await this.redact(error instanceof Error ? error.message : String(error));
          imageNotes.push(`${label}未能保存：${reason}`);
        }
      }
      const notesText = imageNotes.length > 0 ? `[${imageNotes.join("；")}]` : "";
      const assistantText = [answer, notesText].filter((part) => part.length > 0).join("\n\n");
      if (!assistantText && assistantResources.length === 0) {
        throw new Error(`伙伴「${partner.name}」没有返回文本。`);
      }
      options?.onDelta?.(assistantText);
      if (assistantResources.length > 0) options?.onAssistantResources?.(assistantResources);
      const now = new Date().toISOString();
      const storedUserText = trimmed
        ? attachmentLabels.length > 0
          ? `${trimmed}\n[附带：${attachmentLabels.join("、")}]`
          : trimmed
        : `[附带：${attachmentLabels.join("、") || (images.length > 0 ? `${images.length} 张图片` : "文档")}]`;
      const newMessages: readonly ChatHistoryMessage[] = [
        { id: randomUUID(), role: "user" as const, authorName: "你", text: storedUserText, createdAt: now },
        {
          id: randomUUID(),
          role: "assistant" as const,
          authorName: partner.name,
          text: assistantText,
          ...(assistantResources.length > 0 ? { resources: assistantResources } : {}),
          createdAt: now,
        },
      ];
      this.appendDirectChatMessages(threadId, newMessages, outcome.externalSessionId, outcome.resumeSupported);
      try {
        await this.repos.updateThread(threadId, {});
      } catch (error) {
        // The external turn and local history are already committed; surfacing a failure would invite duplicate execution.
        console.error("Partner direct chat history saved but thread metadata update failed", { threadId, error });
      }
      return assistantText;
    } catch (error) {
      throw new Error(await this.redact(error instanceof Error ? error.message : String(error)));
    } finally {
      this.directChatCancels.delete(threadId);
      this.directChatRunning.delete(threadId);
      this.activePartnerByThread.delete(threadId);
    }
  }

  deleteDirectChat(threadId: string): void {
    this.stopDirectChat(threadId);
    rmSync(this.directChatFile(threadId), { force: true });
    rmSync(this.directChatHistoryFile(threadId), { force: true });
  }

  stopDirectChat(threadId: string): void {
    this.cancelledDirectChats.add(threadId);
    this.directChatCancels.get(threadId)?.();
  }

  consumeDirectChatCancellation(threadId: string): boolean {
    const cancelled = this.cancelledDirectChats.has(threadId);
    this.cancelledDirectChats.delete(threadId);
    return cancelled;
  }

  stopAll(): void {
    for (const threadId of this.directChatRunning) this.stopDirectChat(threadId);
  }
}
