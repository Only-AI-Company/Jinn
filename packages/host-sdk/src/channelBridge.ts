/**
 * Generic, vendor-agnostic Channel extension protocol (`HostBridge.channels`).
 * Allows independent Pi Packages (e.g. Telegram, Feishu, WeCom) to receive outbound notices and
 * approval requests, sync settled approval status, and optionally deliver owner inbound messages
 * without adding any vendor code or SDKs to Jinn Host Core.
 */

import type { HostApprovalRecord, HostApprovalStatus } from "./records";

export type ChannelCapability = "notify" | "approval" | "inbound";

export interface ChannelStatus {
  readonly connected: boolean;
  /** Masked or short human-readable owner binding (e.g. "chat:1234…"), null when unconfigured. */
  readonly ownerSummary: string | null;
  readonly errorMessage?: string | null;
}

export interface ChannelStatusView extends ChannelStatus {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly extensionId: string;
  readonly capabilities: readonly ChannelCapability[];
}

export type ChannelNoticeSeverity = "info" | "warning" | "error";

export type ChannelNoticeCategory = "progress" | "rhythm" | "approval" | "security";

export interface ChannelNoticePayload {
  readonly title: string;
  readonly body: string;
  readonly severity?: ChannelNoticeSeverity;
  readonly category?: ChannelNoticeCategory;
  readonly createdAt: string;
}

export interface ChannelApprovalPayload {
  readonly approvalId: string;
  readonly threadId: string;
  readonly partnerId: string;
  readonly toolName: string;
  readonly actionSummary: string;
  readonly destructive: boolean;
  readonly createdAt: string;
}

export interface ChannelApprovalUpdatePayload {
  readonly approvalId: string;
  readonly status: HostApprovalStatus;
  readonly note: string | null;
  readonly decidedByPerson?: boolean;
  readonly resolvedAt: string;
}

export interface ChannelApprovalDecisionInput {
  readonly channelId: string;
  readonly approvalId: string;
  readonly decision: "approved" | "denied";
  readonly senderId: string;
  readonly note?: string;
}

export interface ChannelInboundMessageInput {
  readonly channelId: string;
  readonly senderId: string;
  readonly text: string;
  /** Opaque channel-scoped session binding key (e.g. workspace/channel/thread root); required for safe isolation. */
  readonly bindingKey: string;
  /** Optional account/workspace scope when one channelId hosts multiple accounts or workspaces. */
  readonly accountScope?: string;
  /** Optional upstream event/message ID for idempotent deduplication at the host. */
  readonly eventId?: string;
}

export interface ChannelInboundMessageResult {
  readonly threadId: string;
  readonly kind: "started" | "steered";
  readonly deduplicated?: boolean;
}

export interface ChannelReplyPayload {
  readonly threadId: string;
  readonly bindingKey: string;
  readonly accountScope?: string;
  readonly status: "completed" | "truncated" | "failed" | "cancelled";
  readonly text: string;
  readonly error?: string;
  readonly createdAt: string;
}

export interface ChannelRegistration {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly extensionId: string;
  readonly capabilities: readonly ChannelCapability[];
  getStatus(): Promise<ChannelStatus>;
  sendNotice?(notice: ChannelNoticePayload): Promise<void>;
  sendApprovalRequest?(approval: ChannelApprovalPayload): Promise<void>;
  updateApprovalStatus?(update: ChannelApprovalUpdatePayload): Promise<void>;
  /** Delivers the settled assistant reply (or turn failure) back to the originating channel. */
  sendReply?(reply: ChannelReplyPayload): Promise<void>;
  /** Called by the host on extension reload/shutdown to stop long-polling or close sockets cleanly. */
  dispose?(): Promise<void> | void;
}

export interface HostChannelsFacet {
  registerChannel(channel: ChannelRegistration): void;
  unregisterChannel(channelId: string, ownerExtensionId?: string): void;
  listChannels(): Promise<readonly ChannelStatusView[]>;
  /** Single-shot remote approval decision (never grants persistent/same-site exemptions). */
  resolveApproval(input: ChannelApprovalDecisionInput, ownerExtensionId?: string): Promise<HostApprovalRecord>;
  /** Delivers an authenticated owner message from a channel into the main agent session. */
  deliverInbound(input: ChannelInboundMessageInput, ownerExtensionId?: string): Promise<ChannelInboundMessageResult>;
}
