import type {
  ChannelApprovalPayload,
  ChannelApprovalUpdatePayload,
  ChannelNoticePayload,
  ChannelReplyPayload,
  ChannelStatus,
  ExtensionConfigActionResult,
  ExtensionConfigRegistration,
  JinnHostBridge,
} from "../../host-sdk/src/index";
import {
  formatApprovalRequestMessage,
  formatApprovalSettledMessage,
  formatNoticeMessage,
  formatReplyChunks,
} from "./slackBlocks";
import {
  createBoltSocketTransport,
  type SlackApprovalActionEvent,
  type SlackCredentials,
  type SlackIncomingMessage,
  type SlackTransport,
  type SlackTransportFactory,
} from "./slackTransport";

export const SLACK_CHANNEL_ID = "slack";
export const SLACK_EXTENSION_ID = "@jinn/pi-ext-slack";

const SECRET_BOT_TOKEN = "bot_token";
const SECRET_APP_TOKEN = "app_token";
const SECRET_OWNER_USER_ID = "owner_user_id";

const MAX_TRACKED_THREADS = 200;
const MAX_TRACKED_APPROVALS = 200;

interface SlackThreadAnchor {
  readonly channel: string;
  readonly threadTs?: string;
}

function parseSlackBindingKey(bindingKey: string): SlackThreadAnchor | null {
  const parts = bindingKey.split(":");
  if (parts[0] === "dm" && parts.length === 3) {
    const channel = parts[2]?.trim() ?? "";
    return channel ? { channel } : null;
  }
  if (parts.length < 3) return null;
  const threadTs = parts.at(-1)?.trim() ?? "";
  const channel = parts.at(-2)?.trim() ?? "";
  if (!channel || !threadTs) return null;
  return { channel, threadTs };
}

interface TrackedApprovalCard {
  readonly channel: string;
  readonly ts: string;
  readonly approval: ChannelApprovalPayload;
}

export function validateSlackCredentials(input: {
  readonly botToken: string;
  readonly appToken: string;
  readonly ownerUserId: string;
}): SlackCredentials {
  const botToken = input.botToken.trim();
  const appToken = input.appToken.trim();
  const ownerUserId = input.ownerUserId.trim();
  if (!botToken.startsWith("xoxb-") && !botToken.startsWith("xoxe.xoxb-")) {
    throw new Error("Bot Token 格式无效，应以 xoxb-（或 xoxe.xoxb-）开头；请从 Slack App 的 OAuth & Permissions 页面复制。");
  }
  if (!appToken.startsWith("xapp-") && !appToken.startsWith("xoxe.xapp-")) {
    throw new Error("App-Level Token 格式无效，应以 xapp-（或 xoxe.xapp-）开头（需勾选 connections:write）；请开启 Socket Mode 后生成。");
  }
  if (!/^[UW][A-Z0-9]{6,}$/u.test(ownerUserId)) {
    throw new Error("Owner Slack User ID 格式无效（例如 U0123456789）；仅允许单用户白名单接入。");
  }
  return { botToken, appToken, ownerUserId };
}

function maskOwnerId(ownerUserId: string): string {
  return ownerUserId.length <= 5 ? ownerUserId : `${ownerUserId.slice(0, 4)}…${ownerUserId.slice(-3)}`;
}

function setBounded<K, V>(map: Map<K, V>, key: K, value: V, limit: number): void {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > limit) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

export class SlackChannelController {
  private transport: SlackTransport | null = null;
  private activeCreds: SlackCredentials | null = null;
  private ownerDmChannel: string | null = null;
  private lastError: string | null = null;
  private connecting: Promise<void> | null = null;
  private readonly slackThreadToJinn = new Map<string, string>();
  private readonly jinnThreadToSlack = new Map<string, SlackThreadAnchor>();
  private readonly approvalCards = new Map<string, TrackedApprovalCard>();
  private readonly threadAnchors = new Map<string, SlackThreadAnchor>();

  constructor(
    private readonly bridge: JinnHostBridge,
    private readonly createTransport: SlackTransportFactory = createBoltSocketTransport,
  ) {}

  async loadCredentials(): Promise<SlackCredentials | null> {
    const [botToken, appToken, ownerUserId] = await Promise.all([
      this.bridge.secrets.get(SECRET_BOT_TOKEN),
      this.bridge.secrets.get(SECRET_APP_TOKEN),
      this.bridge.secrets.get(SECRET_OWNER_USER_ID),
    ]);
    if (!botToken?.trim() || !appToken?.trim() || !ownerUserId?.trim()) return null;
    try {
      return validateSlackCredentials({ botToken, appToken, ownerUserId });
    } catch {
      return null;
    }
  }

  async connect(): Promise<void> {
    if (this.connecting) return this.connecting;
    this.connecting = this.connectInternal().finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }

  private async connectInternal(): Promise<void> {
    const creds = await this.loadCredentials();
    if (!creds) {
      await this.disconnect();
      this.lastError = null;
      return;
    }
    await this.disconnect();
    const transport = this.createTransport(creds, {
      onMessage: (msg) => this.handleIncomingMessage(msg),
      onApprovalAction: (action) => this.handleApprovalAction(action),
    });
    try {
      await transport.start();
      const dmChannel = await transport.openDm(creds.ownerUserId);
      this.transport = transport;
      this.activeCreds = creds;
      this.ownerDmChannel = dmChannel;
      this.lastError = null;
    } catch (error) {
      await transport.stop().catch(() => undefined);
      this.transport = null;
      this.activeCreds = null;
      this.ownerDmChannel = null;
      this.lastError = error instanceof Error ? error.message : String(error);
      throw error;
    }
  }

  async disconnect(): Promise<void> {
    const existing = this.transport;
    this.transport = null;
    this.activeCreds = null;
    this.ownerDmChannel = null;
    if (existing) {
      await existing.stop().catch(() => undefined);
    }
  }

  async getStatus(): Promise<ChannelStatus> {
    const creds = this.activeCreds ?? (await this.loadCredentials());
    return {
      connected: this.transport !== null,
      ownerSummary: creds ? `slack:${maskOwnerId(creds.ownerUserId)}` : null,
      errorMessage: this.lastError,
    };
  }

  private async ensureOwnerDm(): Promise<{ readonly transport: SlackTransport; readonly channel: string } | null> {
    if (!this.transport || !this.activeCreds) return null;
    if (!this.ownerDmChannel) {
      this.ownerDmChannel = await this.transport.openDm(this.activeCreds.ownerUserId);
    }
    return { transport: this.transport, channel: this.ownerDmChannel };
  }

  async sendNotice(notice: ChannelNoticePayload): Promise<void> {
    const ready = await this.ensureOwnerDm();
    if (!ready) return;
    const { text, blocks } = formatNoticeMessage(notice);
    await ready.transport.postMessage({ channel: ready.channel, text, blocks });
  }

  async sendApprovalRequest(approval: ChannelApprovalPayload): Promise<void> {
    const ready = await this.ensureOwnerDm();
    if (!ready) return;
    const anchor = this.threadAnchors.get(approval.threadId);
    const { text, blocks } = formatApprovalRequestMessage(approval);
    const posted = await ready.transport.postMessage({
      channel: anchor?.channel ?? ready.channel,
      threadTs: anchor?.threadTs,
      text,
      blocks,
    });
    setBounded(
      this.approvalCards,
      approval.approvalId,
      { channel: posted.channel, ts: posted.ts, approval },
      MAX_TRACKED_APPROVALS,
    );
  }

  async updateApprovalStatus(update: ChannelApprovalUpdatePayload): Promise<void> {
    if (!this.transport) return;
    const tracked = this.approvalCards.get(update.approvalId);
    if (!tracked) return;
    this.approvalCards.delete(update.approvalId);
    const { text, blocks } = formatApprovalSettledMessage(tracked.approval, update);
    await this.transport.updateMessage({
      channel: tracked.channel,
      ts: tracked.ts,
      text,
      blocks,
    });
  }

  async sendReply(reply: ChannelReplyPayload): Promise<void> {
    const ready = await this.ensureOwnerDm();
    if (!ready) return;
    const parsed = parseSlackBindingKey(reply.bindingKey);
    const anchor = parsed ?? this.threadAnchors.get(reply.threadId);
    let threadTs = anchor?.threadTs;
    for (const text of formatReplyChunks(reply)) {
      const posted = await ready.transport.postMessage({
        channel: anchor?.channel ?? ready.channel,
        ...(threadTs ? { threadTs } : {}),
        text,
      });
      // A direct message without an existing thread becomes the parent of subsequent chunks.
      if (!threadTs) threadTs = posted.ts;
    }
  }

  async handleIncomingMessage(msg: SlackIncomingMessage): Promise<void> {
    // Hard single-user invariant: silently drop any message from non-owner Slack users.
    if (!this.activeCreds || msg.userId !== this.activeCreds.ownerUserId) return;
    const text = msg.text.trim();
    if (!text) return;

    const teamId = msg.teamId?.trim() || "default";
    const bindingKey = msg.isDirectMessage
      ? `dm:${teamId}:${msg.channel}`
      : `${teamId}:${msg.channel}:${msg.threadTs}`;
    const result = await this.bridge.channels.deliverInbound({
      channelId: SLACK_CHANNEL_ID,
      senderId: msg.userId,
      bindingKey,
      accountScope: teamId,
      ...(msg.eventId ? { eventId: msg.eventId } : {}),
      text,
    });
    setBounded(
      this.threadAnchors,
      result.threadId,
      { channel: msg.channel, ...(msg.isDirectMessage ? {} : { threadTs: msg.threadTs }) },
      MAX_TRACKED_THREADS,
    );
  }

  async handleApprovalAction(action: SlackApprovalActionEvent): Promise<void> {
    // Hard single-user invariant: silently drop clicks from non-owner Slack users.
    if (!this.activeCreds || action.userId !== this.activeCreds.ownerUserId) return;
    await this.bridge.channels.resolveApproval({
      channelId: SLACK_CHANNEL_ID,
      approvalId: action.approvalId,
      decision: action.decision,
      senderId: action.userId,
    });
  }

  createConfigPanel(): ExtensionConfigRegistration {
    return {
      extensionId: SLACK_EXTENSION_ID,
      title: "Slack 远程通道（Socket Mode）",
      description:
        "通过 Slack 官方 Socket Mode 建立免公网长连接：接收通知、单次审批不可逆操作，并在 DM / Thread 中远程对话。仅响应绑定的 Owner User ID。",
      fields: [
        {
          key: "botToken",
          label: "Bot Token (xoxb-)",
          type: "secret",
          required: true,
          placeholder: "xoxb-...",
          description: "Slack App 的 OAuth Bot User Token（安全存入 macOS Keychain）。",
        },
        {
          key: "appToken",
          label: "App-Level Token (xapp- / xoxe.xapp-)",
          type: "secret",
          required: true,
          placeholder: "xapp-... 或 xoxe.xapp-...",
          description: "开启 Socket Mode 并勾选 connections:write 后生成的 App-Level Token（建议关闭轮换以获得长期有效的 xapp-）。",
        },
        {
          key: "ownerUserId",
          label: "Owner Slack User ID",
          type: "text",
          required: true,
          placeholder: "U0123456789",
          description: "你的 Slack Member ID（单用户白名单；其他人的消息与按钮点击会被静默忽略）。",
        },
      ],
      actions: [
        {
          id: "connect",
          label: "连接 Slack",
          description: "保存凭据并启动 Socket Mode 长连接。",
        },
        {
          id: "disconnect",
          label: "断开并清除凭据",
          description: "关闭 Socket Mode 连接并从 Keychain 移除 Slack 凭据。",
          variant: "destructive",
        },
      ],
      getStatus: async () => {
        const [botToken, appToken, ownerUserId] = await Promise.all([
          this.bridge.secrets.get(SECRET_BOT_TOKEN),
          this.bridge.secrets.get(SECRET_APP_TOKEN),
          this.bridge.secrets.get(SECRET_OWNER_USER_ID),
        ]);
        const configuredSecrets: string[] = [];
        if (botToken) configuredSecrets.push("botToken");
        if (appToken) configuredSecrets.push("appToken");
        const status = await this.getStatus();
        const summary = status.connected
          ? `Slack Socket Mode 已连接（${status.ownerSummary ?? "已绑定"}）`
          : status.errorMessage
            ? `连接失败：${status.errorMessage}`
            : configuredSecrets.length === 2 && ownerUserId
              ? "凭据已保存，点击「连接 Slack」启动长连接。"
              : "尚未配置（请填写 Bot Token、App-Level Token 与 Owner User ID）。";
        return {
          summary,
          connected: status.connected,
          values: { ownerUserId: ownerUserId ?? "" },
          configuredSecrets,
        };
      },
      saveValues: async (values): Promise<ExtensionConfigActionResult> => {
        try {
          const [prevBot, prevApp, prevOwner] = await Promise.all([
            this.bridge.secrets.get(SECRET_BOT_TOKEN),
            this.bridge.secrets.get(SECRET_APP_TOKEN),
            this.bridge.secrets.get(SECRET_OWNER_USER_ID),
          ]);
          const creds = validateSlackCredentials({
            botToken: String(values.botToken ?? "").trim() || prevBot || "",
            appToken: String(values.appToken ?? "").trim() || prevApp || "",
            ownerUserId: String(values.ownerUserId ?? "").trim() || prevOwner || "",
          });
          await Promise.all([
            this.bridge.secrets.set(SECRET_BOT_TOKEN, creds.botToken),
            this.bridge.secrets.set(SECRET_APP_TOKEN, creds.appToken),
            this.bridge.secrets.set(SECRET_OWNER_USER_ID, creds.ownerUserId),
          ]);
          return { ok: true, configurationSaved: true, message: "Slack 凭据已安全存入 Keychain。" };
        } catch (error) {
          return { ok: false, message: error instanceof Error ? error.message : String(error) };
        }
      },
      runAction: async (actionId, values): Promise<ExtensionConfigActionResult> => {
        if (actionId === "disconnect") {
          await this.disconnect();
          await Promise.all([
            this.bridge.secrets.delete(SECRET_BOT_TOKEN),
            this.bridge.secrets.delete(SECRET_APP_TOKEN),
            this.bridge.secrets.delete(SECRET_OWNER_USER_ID),
          ]);
          this.lastError = null;
          return { ok: true, message: "已断开 Slack Socket Mode 并清除 Keychain 凭据。" };
        }
        if (actionId !== "connect") {
          return { ok: false, message: `未知的 Slack 操作：${actionId}` };
        }
        try {
          const [prevBot, prevApp, prevOwner] = await Promise.all([
            this.bridge.secrets.get(SECRET_BOT_TOKEN),
            this.bridge.secrets.get(SECRET_APP_TOKEN),
            this.bridge.secrets.get(SECRET_OWNER_USER_ID),
          ]);
          const creds = validateSlackCredentials({
            botToken: String(values?.botToken ?? "").trim() || prevBot || "",
            appToken: String(values?.appToken ?? "").trim() || prevApp || "",
            ownerUserId: String(values?.ownerUserId ?? "").trim() || prevOwner || "",
          });
          await Promise.all([
            this.bridge.secrets.set(SECRET_BOT_TOKEN, creds.botToken),
            this.bridge.secrets.set(SECRET_APP_TOKEN, creds.appToken),
            this.bridge.secrets.set(SECRET_OWNER_USER_ID, creds.ownerUserId),
          ]);
          await this.connect();
          return {
            ok: true,
            configurationSaved: true,
            message: `Slack Socket Mode 已连接，Owner 白名单：${maskOwnerId(creds.ownerUserId)}。`,
          };
        } catch (error) {
          return { ok: false, message: error instanceof Error ? error.message : String(error) };
        }
      },
    };
  }
}
