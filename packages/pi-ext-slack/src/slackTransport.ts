import { ACTION_APPROVE, ACTION_DENY, stripLeadingBotMention, type SlackBlock } from "./slackBlocks";

export interface SlackCredentials {
  readonly botToken: string;
  readonly appToken: string;
  readonly ownerUserId: string;
}

export interface SlackPostedMessage {
  readonly channel: string;
  readonly ts: string;
}

export interface SlackIncomingMessage {
  readonly userId: string;
  readonly teamId?: string;
  readonly channel: string;
  readonly threadTs: string;
  readonly isDirectMessage?: boolean;
  readonly eventId?: string;
  readonly text: string;
}

export interface SlackApprovalActionEvent {
  readonly userId: string;
  readonly approvalId: string;
  readonly decision: "approved" | "denied";
}

export interface SlackTransportHandlers {
  readonly onMessage: (msg: SlackIncomingMessage) => Promise<void>;
  readonly onApprovalAction: (action: SlackApprovalActionEvent) => Promise<void>;
}

/** Minimal transport seam over Slack Socket Mode + Web API so channel logic stays unit-testable. */
export interface SlackTransport {
  start(): Promise<void>;
  stop(): Promise<void>;
  openDm(userId: string): Promise<string>;
  postMessage(input: {
    readonly channel: string;
    readonly text: string;
    readonly blocks?: readonly SlackBlock[];
    readonly threadTs?: string;
  }): Promise<SlackPostedMessage>;
  updateMessage(input: {
    readonly channel: string;
    readonly ts: string;
    readonly text: string;
    readonly blocks?: readonly SlackBlock[];
  }): Promise<void>;
}

export type SlackTransportFactory = (
  creds: SlackCredentials,
  handlers: SlackTransportHandlers,
) => SlackTransport;

interface SlackApiResponse {
  readonly ok: boolean;
  readonly error?: string;
  readonly url?: string;
  readonly channel?: string | { readonly id?: string };
  readonly ts?: string;
}

interface SlackSocketEnvelope {
  readonly envelope_id?: string;
  readonly type?: string;
  readonly payload?: unknown;
}

const SLACK_API_BASE = "https://slack.com/api";
const INITIAL_RECONNECT_MS = 1_500;
const MAX_RECONNECT_MS = 30_000;

async function slackApiPost(
  method: string,
  token: string,
  body?: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<SlackApiResponse> {
  const response = await fetch(`${SLACK_API_BASE}/${method}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json; charset=utf-8",
    },
    body: body ? JSON.stringify(body) : "{}",
    signal,
  });
  if (!response.ok) {
    throw new Error(`Slack API ${method} HTTP ${response.status}`);
  }
  const data = (await response.json()) as SlackApiResponse;
  if (!data.ok) {
    throw new Error(`Slack API ${method} failed: ${data.error ?? "unknown_error"}`);
  }
  return data;
}

/**
 * Parses and dispatches one Slack Socket Mode JSON frame.
 * Exported for deterministic unit testing without opening a live socket.
 */
export async function handleSlackSocketFrame(
  rawText: string,
  handlers: SlackTransportHandlers,
  sendAck: (envelopeId: string) => void,
  onDisconnect: () => void,
): Promise<void> {
  let frame: SlackSocketEnvelope;
  try {
    frame = JSON.parse(rawText) as SlackSocketEnvelope;
  } catch {
    return;
  }
  if (typeof frame.envelope_id === "string" && frame.envelope_id.length > 0) {
    sendAck(frame.envelope_id);
  }
  if (frame.type === "disconnect") {
    onDisconnect();
    return;
  }
  if (frame.type === "events_api" && frame.payload && typeof frame.payload === "object") {
    const body = frame.payload as {
      readonly event_id?: string;
      readonly team_id?: string;
      readonly event?: {
        readonly type?: string;
        readonly subtype?: string;
        readonly bot_id?: string;
        readonly user?: string;
        readonly channel?: string;
        readonly channel_type?: string;
        readonly text?: string;
        readonly ts?: string;
        readonly thread_ts?: string;
        readonly client_msg_id?: string;
      };
    };
    const event = body.event;
    if (!event) return;
    if (event.type === "message") {
      if (event.subtype || event.bot_id) return;
      if (event.channel_type !== "im") return;
      if (!event.user || !event.channel || !event.ts || !event.text?.trim()) return;
      await handlers.onMessage({
        userId: event.user,
        ...(body.team_id ? { teamId: body.team_id } : {}),
        channel: event.channel,
        threadTs: event.thread_ts || event.ts,
        isDirectMessage: true,
        eventId: body.event_id ?? event.client_msg_id ?? `${event.channel}:${event.ts}`,
        text: event.text.trim(),
      });
      return;
    }
    if (event.type === "app_mention") {
      if (!event.user || !event.channel || !event.ts || !event.text) return;
      const cleaned = stripLeadingBotMention(event.text);
      if (!cleaned) return;
      await handlers.onMessage({
        userId: event.user,
        ...(body.team_id ? { teamId: body.team_id } : {}),
        channel: event.channel,
        threadTs: event.thread_ts || event.ts,
        eventId: body.event_id ?? event.client_msg_id ?? `${event.channel}:${event.ts}`,
        text: cleaned,
      });
    }
    return;
  }
  if (frame.type === "interactive" && frame.payload && typeof frame.payload === "object") {
    const payload = frame.payload as {
      readonly type?: string;
      readonly user?: { readonly id?: string };
      readonly actions?: readonly { readonly action_id?: string; readonly value?: string }[];
    };
    if (payload.type !== "block_actions" || !Array.isArray(payload.actions)) return;
    const userId = payload.user?.id?.trim() ?? "";
    if (!userId) return;
    for (const action of payload.actions) {
      const decision =
        action.action_id === ACTION_APPROVE
          ? "approved"
          : action.action_id === ACTION_DENY
            ? "denied"
            : null;
      const approvalId = typeof action.value === "string" ? action.value.trim() : "";
      if (!decision || !approvalId) continue;
      await handlers.onApprovalAction({ userId, approvalId, decision });
    }
  }
}

/**
 * Dependency-free Slack Socket Mode + Web API transport built on Node 22 native `fetch` and
 * `WebSocket`, adhering to Jinn's extension dependency protocol.
 */
export function createBoltSocketTransport(
  creds: SlackCredentials,
  handlers: SlackTransportHandlers,
): SlackTransport {
  let running = false;
  let socket: WebSocket | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let abortController: AbortController | null = null;
  let backoffMs = INITIAL_RECONNECT_MS;

  const clearReconnect = (): void => {
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  };

  const closeSocket = (): void => {
    const active = socket;
    socket = null;
    if (!active) return;
    try {
      active.close();
    } catch {
      // Ignore close errors on an already closed socket.
    }
  };

  const scheduleReconnect = (): void => {
    if (!running || reconnectTimer !== null) return;
    const delay = backoffMs;
    backoffMs = Math.min(MAX_RECONNECT_MS, Math.round(backoffMs * 1.8));
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (!running) return;
      void openSocket().catch(() => {
        scheduleReconnect();
      });
    }, delay);
    reconnectTimer.unref?.();
  };

  const openSocket = async (): Promise<void> => {
    const controller = new AbortController();
    abortController = controller;
    const opened = await slackApiPost("apps.connections.open", creds.appToken, undefined, controller.signal);
    const wssUrl = opened.url?.trim();
    if (!wssUrl || !wssUrl.startsWith("wss://")) {
      throw new Error("Slack Socket Mode 未返回有效的 wss 连接地址。");
    }
    if (!running) return;

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const ws = new WebSocket(wssUrl);
      socket = ws;

      const onOpen = (): void => {
        backoffMs = INITIAL_RECONNECT_MS;
        if (!settled) {
          settled = true;
          resolve();
        }
      };

      const onMessage = (event: MessageEvent): void => {
        const raw = typeof event.data === "string" ? event.data : String(event.data ?? "");
        void handleSlackSocketFrame(
          raw,
          handlers,
          (envelopeId) => {
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify({ envelope_id: envelopeId }));
            }
          },
          () => {
            if (socket === ws) {
              closeSocket();
              scheduleReconnect();
            }
          },
        ).catch((error: unknown) => {
          console.warn(`[Jinn Slack] socket frame handler failed: ${error instanceof Error ? error.message : String(error)}`);
        });
      };

      const onError = (): void => {
        if (!settled) {
          settled = true;
          reject(new Error("Slack Socket Mode WebSocket 连接失败。"));
        }
      };

      const onClose = (): void => {
        if (!settled) {
          settled = true;
          reject(new Error("Slack Socket Mode WebSocket 在握手完成前关闭。"));
          return;
        }
        if (socket === ws) {
          socket = null;
          scheduleReconnect();
        }
      };

      ws.addEventListener("open", onOpen);
      ws.addEventListener("message", onMessage);
      ws.addEventListener("error", onError);
      ws.addEventListener("close", onClose);
    });
  };

  return {
    async start() {
      if (running) return;
      running = true;
      backoffMs = INITIAL_RECONNECT_MS;
      try {
        await openSocket();
      } catch (error) {
        running = false;
        closeSocket();
        clearReconnect();
        throw error;
      }
    },
    async stop() {
      running = false;
      clearReconnect();
      abortController?.abort();
      abortController = null;
      closeSocket();
    },
    async openDm(userId: string) {
      const opened = await slackApiPost("conversations.open", creds.botToken, { users: userId });
      const channelId = typeof opened.channel === "object" ? opened.channel?.id : undefined;
      if (!channelId) throw new Error(`无法打开与 Slack 用户 ${userId} 的私信频道。`);
      return channelId;
    },
    async postMessage(input) {
      const res = await slackApiPost("chat.postMessage", creds.botToken, {
        channel: input.channel,
        text: input.text,
        ...(input.blocks ? { blocks: input.blocks } : {}),
        ...(input.threadTs ? { thread_ts: input.threadTs } : {}),
      });
      const channel = typeof res.channel === "string" ? res.channel : undefined;
      if (!res.ts || !channel) throw new Error("Slack postMessage 未返回有效消息时间戳。");
      return { channel, ts: res.ts };
    },
    async updateMessage(input) {
      await slackApiPost("chat.update", creds.botToken, {
        channel: input.channel,
        ts: input.ts,
        text: input.text,
        ...(input.blocks ? { blocks: input.blocks } : {}),
      });
    },
  };
}
