import type { ApprovalRecord, ThreadRecord } from "@shared/domain";
import type {
  ChannelApprovalDecisionInput,
  ChannelApprovalPayload,
  ChannelApprovalUpdatePayload,
  ChannelInboundMessageInput,
  ChannelInboundMessageResult,
  ChannelNoticePayload,
  ChannelRegistration,
  ChannelReplyPayload,
  ChannelStatusView,
  HostChannelsFacet,
} from "@shared/hostBridge";
import type { ApprovalFinishedEvent } from "../safety/approvalEvents";

export interface ChannelApprovalCoordinator {
  resolve(
    approvalId: string,
    decision: "approved" | "denied",
    note?: string,
    allowSameSite?: boolean,
  ): Promise<ApprovalRecord>;
}

export interface ChannelInboundCoordinator {
  listThreads(): Promise<readonly ThreadRecord[]>;
  getThread?(threadId: string): Promise<ThreadRecord | null | undefined>;
  createThread(input: { readonly title: string }): Promise<ThreadRecord>;
  acceptMessage(input: {
    readonly threadId: string;
    readonly text: string;
    readonly triggerSource: "user";
    readonly authorLabel?: string;
  }): Promise<{ readonly kind: "started" | "steered" }>;
}

export interface ChannelThreadBinding {
  readonly channelId: string;
  readonly channelName?: string;
  readonly accountScope: string;
  readonly bindingKey: string;
  readonly threadId: string;
  readonly updatedAt: string;
  readonly previousThreadIds?: readonly string[];
  readonly recentEventIds?: readonly string[];
}

export interface ChannelBindingStore {
  get(channelId: string, accountScope: string, bindingKey: string): ChannelThreadBinding | null;
  listByThreadId(threadId: string): readonly ChannelThreadBinding[];
  set(binding: ChannelThreadBinding): void;
  deleteThread(threadId: string): void;
  clear(): void;
}

export type ChannelNoticeRoutingPolicy = (
  notice: ChannelNoticePayload,
  channel: ChannelRegistration,
) => boolean;

export interface ChannelRegistryDeps {
  readonly approvalService?: ChannelApprovalCoordinator;
  readonly inbound?: ChannelInboundCoordinator;
  readonly bindingStore?: ChannelBindingStore;
  readonly noticeRoutingPolicy?: ChannelNoticeRoutingPolicy;
  readonly onInboundAccepted?: (event: {
    readonly channelId: string;
    readonly threadId: string;
    readonly kind: "started" | "steered";
    readonly createdNewThread: boolean;
  }) => void;
  readonly onSystemEvent?: (event: {
    readonly channelId: string;
    readonly bindingKey: string;
    readonly accountScope: string;
    readonly reason: "archived" | "missing";
    readonly previousThreadId: string;
    readonly nextThreadId: string;
  }) => void;
}

const SUMMARY_MAX_CHARS = 400;
const BINDING_KEY_MAX_CHARS = 256;
const RECENT_EVENT_IDS_LIMIT = 128;

function defaultNoticeRoutingPolicy(
  notice: ChannelNoticePayload,
  channel: ChannelRegistration,
): boolean {
  if (!channel.capabilities.includes("notify") || typeof channel.sendNotice !== "function") {
    return false;
  }
  // Security alerts must not be broadcast to external channels by default.
  if (notice.category === "security") {
    return false;
  }
  return true;
}

class MemoryChannelBindingStore implements ChannelBindingStore {
  private readonly records = new Map<string, ChannelThreadBinding>();

  private keyOf(channelId: string, accountScope: string, bindingKey: string): string {
    return `${channelId}\u0000${accountScope}\u0000${bindingKey}`;
  }

  get(channelId: string, accountScope: string, bindingKey: string): ChannelThreadBinding | null {
    return this.records.get(this.keyOf(channelId, accountScope, bindingKey)) ?? null;
  }

  listByThreadId(threadId: string): readonly ChannelThreadBinding[] {
    const out: ChannelThreadBinding[] = [];
    for (const item of this.records.values()) {
      if (item.threadId === threadId) out.push(item);
    }
    return out;
  }

  set(binding: ChannelThreadBinding): void {
    this.records.set(this.keyOf(binding.channelId, binding.accountScope, binding.bindingKey), binding);
  }

  deleteThread(threadId: string): void {
    for (const [k, item] of this.records) {
      if (item.threadId === threadId) this.records.delete(k);
    }
  }

  clear(): void {
    this.records.clear();
  }
}

function clampSummary(text: string): string {
  const compact = text.replace(/\s+/g, " ").trim();
  return compact.length <= SUMMARY_MAX_CHARS ? compact : `${compact.slice(0, SUMMARY_MAX_CHARS - 1)}…`;
}

/**
 * Vendor-agnostic registry and dispatcher for Jinn Channel extensions (Telegram, Feishu, WeCom, etc.).
 * Mirrors `InboxSourceRegistry`: Host Core holds zero vendor logic, isolates failures per channel,
 * enforces extension ownership on channel operations, and never allows remote channels to grant
 * persistent/same-site approval exemptions.
 */
export class ChannelRegistry {
  private readonly channels = new Map<string, ChannelRegistration>();
  private readonly threadChannels = new Map<string, Set<string>>();
  private readonly bindingStore: ChannelBindingStore;
  private readonly noticeRoutingPolicy: ChannelNoticeRoutingPolicy;
  private readonly bindingQueues = new Map<string, Promise<unknown>>();

  constructor(private readonly deps: ChannelRegistryDeps = {}) {
    this.bindingStore = deps.bindingStore ?? new MemoryChannelBindingStore();
    this.noticeRoutingPolicy = deps.noticeRoutingPolicy ?? defaultNoticeRoutingPolicy;
  }

  private runSerializedForBinding<T>(lockKey: string, task: () => Promise<T>): Promise<T> {
    const prev = this.bindingQueues.get(lockKey) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(task);
    const tracked = next.finally(() => {
      if (this.bindingQueues.get(lockKey) === tracked) {
        this.bindingQueues.delete(lockKey);
      }
    });
    this.bindingQueues.set(lockKey, tracked);
    return next;
  }

  register(channel: ChannelRegistration): void {
    const id = channel.id.trim();
    if (!id) throw new Error("通道 id 不能为空。");
    const existing = this.channels.get(id);
    if (existing && existing.extensionId !== channel.extensionId) {
      throw new Error(`通道「${id}」已由扩展 ${existing.extensionId} 注册，拒绝覆盖。`);
    }
    if (existing && existing.dispose) {
      void Promise.resolve(existing.dispose()).catch((err: unknown) => {
        console.warn(`[Jinn Channel] dispose before replace failed for ${id}: ${String(err)}`);
      });
    }
    this.channels.set(id, { ...channel, id });
  }

  unregister(channelId: string, ownerExtensionId?: string): void {
    const id = channelId.trim();
    const existing = this.channels.get(id);
    if (!existing) return;
    if (ownerExtensionId && existing.extensionId !== ownerExtensionId) {
      throw new Error(`扩展 ${ownerExtensionId} 不能注销归属 ${existing.extensionId} 的通道「${id}」。`);
    }
    this.channels.delete(id);
    for (const [threadId, channelIds] of this.threadChannels) {
      channelIds.delete(id);
      if (channelIds.size === 0) this.threadChannels.delete(threadId);
    }
    if (existing.dispose) {
      void Promise.resolve(existing.dispose()).catch((err: unknown) => {
        console.warn(`[Jinn Channel] dispose failed for ${id}: ${String(err)}`);
      });
    }
  }

  async clear(): Promise<void> {
    const current = Array.from(this.channels.values());
    this.channels.clear();
    this.threadChannels.clear();
    // Keep persistent ChannelBindingStore records intact across extension reloads/shutdown.
    await Promise.allSettled(
      current.map(async (channel) => {
        if (!channel.dispose) return;
        await Promise.resolve(channel.dispose()).catch((err: unknown) => {
          console.warn(`[Jinn Channel] dispose on clear failed for ${channel.id}: ${String(err)}`);
        });
      }),
    );
  }

  async listStatuses(): Promise<readonly ChannelStatusView[]> {
    const entries = Array.from(this.channels.values());
    return Promise.all(
      entries.map(async (channel): Promise<ChannelStatusView> => {
        try {
          const status = await channel.getStatus();
          return {
            id: channel.id,
            name: channel.name,
            description: channel.description,
            extensionId: channel.extensionId,
            capabilities: [...channel.capabilities],
            ...status,
          };
        } catch (error) {
          return {
            id: channel.id,
            name: channel.name,
            description: channel.description,
            extensionId: channel.extensionId,
            capabilities: [...channel.capabilities],
            connected: false,
            ownerSummary: null,
            errorMessage: error instanceof Error ? error.message : String(error),
          };
        }
      }),
    );
  }

  async dispatchNotice(notice: Omit<ChannelNoticePayload, "createdAt"> & { readonly createdAt?: string }): Promise<void> {
    const payload: ChannelNoticePayload = {
      ...notice,
      createdAt: notice.createdAt ?? new Date().toISOString(),
    };
    const targets = Array.from(this.channels.values()).filter((ch) =>
      this.noticeRoutingPolicy({ ...notice, createdAt: payload.createdAt }, ch),
    );
    await Promise.allSettled(
      targets.map((ch) =>
        Promise.resolve(ch.sendNotice!(payload)).catch((err: unknown) => {
          console.warn(`[Jinn Channel] sendNotice failed for ${ch.id}: ${String(err)}`);
        }),
      ),
    );
  }

  async dispatchApprovalRequested(approval: ApprovalRecord): Promise<void> {
    const payload: ChannelApprovalPayload = {
      approvalId: approval.id,
      threadId: approval.threadId,
      partnerId: approval.partnerId,
      toolName: approval.toolName,
      actionSummary: clampSummary(approval.actionSummary),
      destructive: approval.destructive === true,
      createdAt: approval.createdAt,
    };
    const targets = Array.from(this.channels.values()).filter(
      (ch) => ch.capabilities.includes("approval") && typeof ch.sendApprovalRequest === "function",
    );
    await Promise.allSettled(
      targets.map((ch) =>
        Promise.resolve(ch.sendApprovalRequest!(payload)).catch((err: unknown) => {
          console.warn(`[Jinn Channel] sendApprovalRequest failed for ${ch.id}: ${String(err)}`);
        }),
      ),
    );
  }

  async dispatchApprovalFinished(event: ApprovalFinishedEvent): Promise<void> {
    const payload: ChannelApprovalUpdatePayload = {
      approvalId: event.approval.id,
      status: event.approval.status,
      note: event.note,
      decidedByPerson: event.decidedByPerson,
      resolvedAt: event.approval.resolvedAt ?? new Date().toISOString(),
    };
    const targets = Array.from(this.channels.values()).filter(
      (ch) => ch.capabilities.includes("approval") && typeof ch.updateApprovalStatus === "function",
    );
    await Promise.allSettled(
      targets.map((ch) =>
        Promise.resolve(ch.updateApprovalStatus!(payload)).catch((err: unknown) => {
          console.warn(`[Jinn Channel] updateApprovalStatus failed for ${ch.id}: ${String(err)}`);
        }),
      ),
    );
  }

  private assertOwnedChannel(channelId: string, ownerExtensionId?: string): ChannelRegistration {
    const channel = this.channels.get(channelId.trim());
    if (!channel) throw new Error(`未找到已注册的通道「${channelId}」。`);
    if (ownerExtensionId && channel.extensionId !== ownerExtensionId) {
      throw new Error(`扩展 ${ownerExtensionId} 无权操作归属 ${channel.extensionId} 的通道「${channel.id}」。`);
    }
    return channel;
  }

  async resolveApproval(
    input: ChannelApprovalDecisionInput,
    ownerExtensionId?: string,
  ): Promise<ApprovalRecord> {
    if (!this.deps.approvalService) {
      throw new Error("当前宿主未接入审批协调器，无法处理远程审批。");
    }
    const channel = this.assertOwnedChannel(input.channelId, ownerExtensionId);
    if (!channel.capabilities.includes("approval")) {
      throw new Error(`通道「${channel.id}」未声明 approval 能力，已拒绝提交审批决策。`);
    }
    if (!input.senderId.trim()) {
      throw new Error("远程审批必须提供已鉴权的 senderId。");
    }
    const rawNote = input.note?.trim();
    const auditNote = rawNote
      ? `${rawNote}（经由通道 ${channel.name}）`
      : `经由通道 ${channel.name} 确认`;
    // Hard security invariant: remote channel decisions are strictly single-shot (`allowSameSite = false`).
    return this.deps.approvalService.resolve(input.approvalId, input.decision, auditNote, false);
  }

  async deliverInbound(
    input: ChannelInboundMessageInput,
    ownerExtensionId?: string,
  ): Promise<ChannelInboundMessageResult> {
    if (!this.deps.inbound) {
      throw new Error("当前宿主未接入对话路由，无法接收远程入站消息。");
    }
    const channel = this.assertOwnedChannel(input.channelId, ownerExtensionId);
    if (!channel.capabilities.includes("inbound")) {
      throw new Error(`通道「${channel.id}」未声明 inbound 能力，已拒绝投递入站消息。`);
    }
    const text = input.text.trim();
    if (!text) throw new Error("远程入站消息内容不能为空。");
    if (!input.senderId.trim()) throw new Error("远程入站消息必须提供已鉴权的 senderId。");
    const bindingKey = input.bindingKey?.trim() ?? "";
    if (!bindingKey || bindingKey.length > BINDING_KEY_MAX_CHARS || /[\u0000-\u001f]/u.test(bindingKey)) {
      throw new Error("远程入站消息必须提供合法且非空的 bindingKey。");
    }
    const accountScope = input.accountScope?.trim() || "default";
    const eventId = input.eventId?.trim() || undefined;
    const lockKey = `${channel.id}\u0000${accountScope}\u0000${bindingKey}`;

    return this.runSerializedForBinding(lockKey, async () => {
      const existing = this.bindingStore.get(channel.id, accountScope, bindingKey);
      if (eventId && existing?.recentEventIds?.includes(eventId)) {
        return { threadId: existing.threadId, kind: "steered", deduplicated: true };
      }

      let targetThreadId: string | null = null;
      let isNewThread = false;
      let previousThreadIds: readonly string[] = existing?.previousThreadIds ?? [];

      if (existing) {
        const thread =
          typeof this.deps.inbound!.getThread === "function"
            ? await this.deps.inbound!.getThread(existing.threadId)
            : (await this.deps.inbound!.listThreads()).find((t) => t.id === existing.threadId) ?? null;

        if (!thread) {
          isNewThread = true;
          previousThreadIds = [...previousThreadIds, existing.threadId];
          const created = await this.deps.inbound!.createThread({ title: `${channel.name} 远程对话` });
          targetThreadId = created.id;
          this.deps.onSystemEvent?.({
            channelId: channel.id,
            bindingKey,
            accountScope,
            reason: "missing",
            previousThreadId: existing.threadId,
            nextThreadId: targetThreadId,
          });
        } else if (thread.state === "archived") {
          isNewThread = true;
          previousThreadIds = [...previousThreadIds, existing.threadId];
          const created = await this.deps.inbound!.createThread({ title: `${channel.name} 远程对话` });
          targetThreadId = created.id;
          this.deps.onSystemEvent?.({
            channelId: channel.id,
            bindingKey,
            accountScope,
            reason: "archived",
            previousThreadId: existing.threadId,
            nextThreadId: targetThreadId,
          });
        } else {
          targetThreadId = existing.threadId;
        }
      } else {
        isNewThread = true;
        const created = await this.deps.inbound!.createThread({ title: `${channel.name} 远程对话` });
        targetThreadId = created.id;
      }

      const nextEvents = eventId
        ? [...(existing?.recentEventIds ?? []).filter((id) => id !== eventId), eventId].slice(-RECENT_EVENT_IDS_LIMIT)
        : existing?.recentEventIds;

      this.bindingStore.set({
        channelId: channel.id,
        channelName: channel.name,
        accountScope,
        bindingKey,
        threadId: targetThreadId,
        updatedAt: new Date().toISOString(),
        ...(previousThreadIds.length > 0 ? { previousThreadIds } : {}),
        ...(nextEvents && nextEvents.length > 0 ? { recentEventIds: nextEvents } : {}),
      });

      const accepted = await this.deps.inbound!.acceptMessage({
        threadId: targetThreadId,
        text,
        triggerSource: "user",
        authorLabel: `${channel.name} (${input.senderId.trim()})`,
      });
      let bound = this.threadChannels.get(targetThreadId);
      if (!bound) {
        bound = new Set<string>();
        this.threadChannels.set(targetThreadId, bound);
      }
      bound.add(channel.id);
      this.deps.onInboundAccepted?.({
        channelId: channel.id,
        threadId: targetThreadId,
        kind: isNewThread ? "started" : accepted.kind,
        createdNewThread: isNewThread,
      });
      return { threadId: targetThreadId, kind: isNewThread ? "started" : accepted.kind };
    });
  }

  hasReplyTargets(threadId: string): boolean {
    const bindings = this.bindingStore.listByThreadId(threadId);
    if (bindings.length > 0) {
      return bindings.some((b) => {
        const ch = this.channels.get(b.channelId);
        return Boolean(ch && ch.capabilities.includes("inbound") && typeof ch.sendReply === "function");
      });
    }
    const bound = this.threadChannels.get(threadId);
    if (!bound || bound.size === 0) return false;
    for (const id of bound) {
      const ch = this.channels.get(id);
      if (ch && ch.capabilities.includes("inbound") && typeof ch.sendReply === "function") return true;
    }
    return false;
  }

  async dispatchThreadReply(
    reply: Omit<ChannelReplyPayload, "createdAt" | "bindingKey"> & {
      readonly bindingKey?: string;
      readonly createdAt?: string;
    },
  ): Promise<void> {
    const bindings = this.bindingStore.listByThreadId(reply.threadId);
    const createdAt = reply.createdAt ?? new Date().toISOString();
    if (bindings.length > 0) {
      const tasks: Promise<unknown>[] = [];
      for (const binding of bindings) {
        const ch = this.channels.get(binding.channelId);
        if (!ch || !ch.capabilities.includes("inbound") || typeof ch.sendReply !== "function") continue;
        const payload: ChannelReplyPayload = {
          threadId: reply.threadId,
          bindingKey: binding.bindingKey,
          ...(binding.accountScope !== "default" ? { accountScope: binding.accountScope } : {}),
          status: reply.status,
          text: reply.text,
          ...(reply.error ? { error: reply.error } : {}),
          createdAt,
        };
        tasks.push(
          Promise.resolve(ch.sendReply(payload)).catch((err: unknown) => {
            console.warn(`[Jinn Channel] sendReply failed for ${ch.id}: ${String(err)}`);
          }),
        );
      }
      if (tasks.length > 0) await Promise.allSettled(tasks);
      return;
    }

    const bound = this.threadChannels.get(reply.threadId);
    if (!bound || bound.size === 0 || !reply.bindingKey) return;
    const payload: ChannelReplyPayload = {
      threadId: reply.threadId,
      bindingKey: reply.bindingKey,
      status: reply.status,
      text: reply.text,
      ...(reply.error ? { error: reply.error } : {}),
      createdAt,
    };
    const targets = Array.from(bound)
      .map((id) => this.channels.get(id))
      .filter(
        (ch): ch is ChannelRegistration =>
          Boolean(ch && ch.capabilities.includes("inbound") && typeof ch.sendReply === "function"),
      );
    if (targets.length === 0) return;
    await Promise.allSettled(
      targets.map((ch) =>
        Promise.resolve(ch.sendReply!(payload)).catch((err: unknown) => {
          console.warn(`[Jinn Channel] sendReply failed for ${ch.id}: ${String(err)}`);
        }),
      ),
    );
  }

  getChannelBindingForThread(threadId: string):
    | { readonly channelName: string; readonly channelId: string; readonly bindingKey: string }
    | undefined {
    const first = this.bindingStore.listByThreadId(threadId)[0];
    if (!first) return undefined;
    const registeredName = this.channels.get(first.channelId)?.name;
    return {
      channelName: registeredName?.trim() || first.channelName?.trim() || "外部通道",
      channelId: first.channelId,
      bindingKey: first.bindingKey,
    };
  }

  toHostBridgeFacet(): HostChannelsFacet {
    return {
      registerChannel: (channel) => this.register(channel),
      unregisterChannel: (channelId, ownerExtensionId) => this.unregister(channelId, ownerExtensionId),
      listChannels: () => this.listStatuses(),
      resolveApproval: (input, ownerExtensionId) => this.resolveApproval(input, ownerExtensionId),
      deliverInbound: (input, ownerExtensionId) => this.deliverInbound(input, ownerExtensionId),
    };
  }
}

export function createNoopChannelsFacet(): HostChannelsFacet {
  return new ChannelRegistry().toHostBridgeFacet();
}
