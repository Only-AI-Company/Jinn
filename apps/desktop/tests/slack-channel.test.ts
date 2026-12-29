import { describe, expect, it } from "vitest";
import type {
  ChannelApprovalPayload,
  ChannelApprovalUpdatePayload,
  ChannelInboundMessageInput,
  ChannelInboundMessageResult,
  ChannelNoticePayload,
  ChannelReplyPayload,
  JinnHostBridge,
} from "@shared/hostBridge";
import {
  ACTION_APPROVE,
  ACTION_DENY,
  SlackChannelController,
  stripLeadingBotMention,
  validateSlackCredentials,
} from "../../../packages/pi-ext-slack/src/index";
import {
  handleSlackSocketFrame,
  type SlackApprovalActionEvent,
  type SlackCredentials,
  type SlackIncomingMessage,
  type SlackPostedMessage,
  type SlackTransport,
  type SlackTransportHandlers,
} from "../../../packages/pi-ext-slack/src/slackTransport";

function makeHarness() {
  const secrets = new Map<string, string>();
  const deliveredInbound: ChannelInboundMessageInput[] = [];
  const resolvedApprovals: {
    readonly channelId: string;
    readonly approvalId: string;
    readonly decision: "approved" | "denied";
    readonly senderId: string;
  }[] = [];
  let threadCounter = 0;

  const bridge = {
    protocolVersion: 1,
    resolveThreadId: (id: string) => id,
    secrets: {
      get: async (name: string) => secrets.get(name) ?? null,
      set: async (name: string, value: string) => {
        secrets.set(name, value);
      },
      delete: async (name: string) => secrets.delete(name),
      listNames: async () => [...secrets.keys()],
    },
    channels: {
      deliverInbound: async (input: ChannelInboundMessageInput): Promise<ChannelInboundMessageResult> => {
        deliveredInbound.push(input);
        const threadId = `thr-slack-${++threadCounter}`;
        return { threadId, kind: "started" };
      },
      resolveApproval: async (input: {
        readonly channelId: string;
        readonly approvalId: string;
        readonly decision: "approved" | "denied";
        readonly senderId: string;
      }) => {
        resolvedApprovals.push(input);
        return { id: input.approvalId, status: input.decision };
      },
    },
  } as unknown as JinnHostBridge;

  let started = 0;
  let stopped = 0;
  let handlers: SlackTransportHandlers | null = null;
  const posted: {
    readonly channel: string;
    readonly text: string;
    readonly blocks?: readonly unknown[];
    readonly threadTs?: string;
    readonly ts: string;
  }[] = [];
  const updated: {
    readonly channel: string;
    readonly ts: string;
    readonly text: string;
    readonly blocks?: readonly unknown[];
  }[] = [];

  const transportFactory = (_creds: SlackCredentials, h: SlackTransportHandlers): SlackTransport => {
    handlers = h;
    return {
      async start() {
        started += 1;
      },
      async stop() {
        stopped += 1;
      },
      async openDm(userId: string) {
        return `D-${userId}`;
      },
      async postMessage(input): Promise<SlackPostedMessage> {
        const ts = `1700000000.${String(posted.length + 1).padStart(4, "0")}`;
        posted.push({ ...input, ts });
        return { channel: input.channel, ts };
      },
      async updateMessage(input) {
        updated.push(input);
      },
    };
  };

  const controller = new SlackChannelController(bridge, transportFactory);
  return {
    secrets,
    deliveredInbound,
    resolvedApprovals,
    posted,
    updated,
    controller,
    getStarted: () => started,
    getStopped: () => stopped,
    getHandlers: () => handlers,
  };
}

describe("Slack Channel extension (@jinn/pi-ext-slack)", () => {
  it("validates Slack credentials and strips leading bot mentions cleanly", () => {
    expect(() =>
      validateSlackCredentials({ botToken: "bad", appToken: "xapp-123", ownerUserId: "U01234567" }),
    ).toThrow(/xoxb-/);
    expect(() =>
      validateSlackCredentials({ botToken: "xoxb-123", appToken: "bad", ownerUserId: "U01234567" }),
    ).toThrow(/xapp-/);
    expect(() =>
      validateSlackCredentials({ botToken: "xoxb-123", appToken: "xapp-123", ownerUserId: "not-a-user" }),
    ).toThrow(/Owner Slack User ID/);
    expect(
      validateSlackCredentials({ botToken: " xoxb-ok ", appToken: " xapp-ok ", ownerUserId: " U0123ABCD " }),
    ).toEqual({ botToken: "xoxb-ok", appToken: "xapp-ok", ownerUserId: "U0123ABCD" });
    expect(
      validateSlackCredentials({ botToken: "xoxe.xoxb-rot", appToken: "xoxe.xapp-rot", ownerUserId: "U0123ABCD" }),
    ).toEqual({ botToken: "xoxe.xoxb-rot", appToken: "xoxe.xapp-rot", ownerUserId: "U0123ABCD" });

    expect(stripLeadingBotMention("<@U999BOT> 帮我看一下今天的收件箱")).toBe("帮我看一下今天的收件箱");
    expect(stripLeadingBotMention("<@U1> <@U2>   hello")).toBe("hello");
  });

  it("enforces single-owner whitelist on inbound messages and approval clicks", async () => {
    const h = makeHarness();
    const panel = h.controller.createConfigPanel();

    const connected = await panel.runAction!("connect", {
      botToken: "xoxb-test-token",
      appToken: "xapp-test-token",
      ownerUserId: "U01OWNER99",
    });
    expect(connected.ok).toBe(true);
    expect(h.getStarted()).toBe(1);
    expect((await h.controller.getStatus()).connected).toBe(true);

    const handlers = h.getHandlers()!;
    // Stranger message and stranger approval click are silently dropped
    await handlers.onMessage({ userId: "U99STRANGER", channel: "D-OTHER", threadTs: "100.1", text: "给我发钱" });
    await handlers.onApprovalAction({ userId: "U99STRANGER", approvalId: "apr-1", decision: "approved" });
    expect(h.deliveredInbound).toHaveLength(0);
    expect(h.resolvedApprovals).toHaveLength(0);

    // Owner message delivers inbound and binds Slack thread -> Jinn thread
    await handlers.onMessage({ userId: "U01OWNER99", teamId: "T01TEAM", channel: "D-U01OWNER99", threadTs: "200.1", eventId: "ev-1", text: "查一下进度" });
    expect(h.deliveredInbound).toHaveLength(1);
    expect(h.deliveredInbound[0]).toMatchObject({
      channelId: "slack",
      senderId: "U01OWNER99",
      accountScope: "T01TEAM",
      bindingKey: "T01TEAM:D-U01OWNER99:200.1",
      eventId: "ev-1",
      text: "查一下进度",
    });

    // Follow-up in same Slack thread sends bindingKey without injecting threadId
    await handlers.onMessage({ userId: "U01OWNER99", teamId: "T01TEAM", channel: "D-U01OWNER99", threadTs: "200.1", eventId: "ev-2", text: "再补一句" });
    expect(h.deliveredInbound).toHaveLength(2);
    expect((h.deliveredInbound[1] as { threadId?: string }).threadId).toBeUndefined();

    // Assistant reply routes back using Host-supplied bindingKey
    const reply: ChannelReplyPayload = {
      threadId: "thr-slack-1",
      bindingKey: "T01TEAM:D-U01OWNER99:200.1",
      accountScope: "T01TEAM",
      status: "completed",
      text: "一切正常，3 项已完成。",
      createdAt: "2026-12-22T00:00:00Z",
    };
    await h.controller.sendReply(reply);
    expect(h.posted).toHaveLength(1);
    expect(h.posted[0]).toMatchObject({
      channel: "D-U01OWNER99",
      threadTs: "200.1",
      text: "一切正常，3 项已完成。",
    });
  });

  it("posts Block Kit approval cards, routes owner decisions, and updates cards in place on settlement", async () => {
    const h = makeHarness();
    const panel = h.controller.createConfigPanel();
    await panel.runAction!("connect", {
      botToken: "xoxb-test-token",
      appToken: "xapp-test-token",
      ownerUserId: "U01OWNER99",
    });

    const notice: ChannelNoticePayload = {
      title: "定时任务完成",
      body: "今日简报已生成",
      severity: "info",
      createdAt: "2026-12-22T00:00:00Z",
    };
    await h.controller.sendNotice(notice);
    expect(h.posted).toHaveLength(1);
    expect(h.posted[0]?.channel).toBe("D-U01OWNER99");

    const approval: ChannelApprovalPayload = {
      approvalId: "apr-42",
      threadId: "thr-desktop-1",
      partnerId: "boss",
      toolName: "gmail_send",
      actionSummary: "向客户发送报价邮件",
      destructive: true,
      createdAt: "2026-12-22T00:00:00Z",
    };
    await h.controller.sendApprovalRequest(approval);
    expect(h.posted).toHaveLength(2);
    const card = h.posted[1]!;
    expect(JSON.stringify(card.blocks)).toContain(ACTION_APPROVE);
    expect(JSON.stringify(card.blocks)).toContain(ACTION_DENY);

    await h.getHandlers()!.onApprovalAction({
      userId: "U01OWNER99",
      approvalId: "apr-42",
      decision: "approved",
    });
    expect(h.resolvedApprovals).toEqual([
      { channelId: "slack", approvalId: "apr-42", decision: "approved", senderId: "U01OWNER99" },
    ]);

    const update: ChannelApprovalUpdatePayload = {
      approvalId: "apr-42",
      status: "approved",
      note: "经由通道 Slack 确认",
      decidedByPerson: true,
      resolvedAt: "2026-12-22T00:01:00Z",
    };
    await h.controller.updateApprovalStatus(update);
    expect(h.updated).toHaveLength(1);
    expect(h.updated[0]).toMatchObject({ channel: card.channel, ts: card.ts });
    expect(h.updated[0]?.text).toContain("已批准");

    // Disconnect stops transport and clears Keychain secrets
    const disconnected = await panel.runAction!("disconnect");
    expect(disconnected.ok).toBe(true);
    expect(h.getStopped()).toBe(1);
    expect(h.secrets.size).toBe(0);
    expect((await h.controller.getStatus()).connected).toBe(false);
  });

  it("splits long replies into ordered messages in one Slack thread", async () => {
    const h = makeHarness();
    const panel = h.controller.createConfigPanel();
    await panel.runAction!("connect", {
      botToken: "xoxb-test-token",
      appToken: "xapp-test-token",
      ownerUserId: "U01OWNER99",
    });

    await h.controller.sendReply({
      threadId: "thr-long",
      bindingKey: "dm:T01TEAM:D-U01OWNER99",
      status: "completed",
      text: "x".repeat(70_001),
      createdAt: "2026-12-22T00:00:00Z",
    });

    expect(h.posted).toHaveLength(3);
    expect(h.posted.every((item) => item.text.length <= 35_000)).toBe(true);
    expect(h.posted[0]?.threadTs).toBeUndefined();
    expect(h.posted[1]?.threadTs).toBe(h.posted[0]?.ts);
    expect(h.posted[2]?.threadTs).toBe(h.posted[0]?.ts);
    expect(`${h.posted[0]?.text}${h.posted[1]?.text.replace(/^（续）\n/u, "")}${h.posted[2]?.text.replace(/^（续）\n/u, "")}`).toBe("x".repeat(70_001));
  });

  it("acks and dispatches native Slack Socket Mode frames for DM, mention, approval actions, and disconnect", async () => {
    const acks: string[] = [];
    const messages: SlackIncomingMessage[] = [];
    const actions: SlackApprovalActionEvent[] = [];
    let disconnects = 0;
    const handlers: SlackTransportHandlers = {
      onMessage: async (msg) => { messages.push(msg); },
      onApprovalAction: async (act) => { actions.push(act); },
    };

    await handleSlackSocketFrame(
      JSON.stringify({
        envelope_id: "env-dm",
        type: "events_api",
        payload: {
          event_id: "Ev1",
          team_id: "T1",
          event: { type: "message", channel_type: "im", user: "U1", channel: "D1", ts: "1.0", text: " 你好 " },
        },
      }),
      handlers,
      (id) => acks.push(id),
      () => { disconnects += 1; },
    );

    await handleSlackSocketFrame(
      JSON.stringify({
        envelope_id: "env-mention",
        type: "events_api",
        payload: {
          event_id: "Ev2",
          event: { type: "app_mention", user: "U1", channel: "C1", ts: "2.0", text: "<@U9BOT> 汇总进展" },
        },
      }),
      handlers,
      (id) => acks.push(id),
      () => { disconnects += 1; },
    );

    await handleSlackSocketFrame(
      JSON.stringify({
        envelope_id: "env-act",
        type: "interactive",
        payload: {
          type: "block_actions",
          user: { id: "U1" },
          actions: [{ action_id: ACTION_APPROVE, value: "apr-9" }],
        },
      }),
      handlers,
      (id) => acks.push(id),
      () => { disconnects += 1; },
    );

    await handleSlackSocketFrame(
      JSON.stringify({ envelope_id: "env-disc", type: "disconnect" }),
      handlers,
      (id) => acks.push(id),
      () => { disconnects += 1; },
    );

    expect(acks).toEqual(["env-dm", "env-mention", "env-act", "env-disc"]);
    expect(messages).toEqual([
      { userId: "U1", teamId: "T1", channel: "D1", threadTs: "1.0", isDirectMessage: true, eventId: "Ev1", text: "你好" },
      { userId: "U1", channel: "C1", threadTs: "2.0", eventId: "Ev2", text: "汇总进展" },
    ]);
    expect(actions).toEqual([{ userId: "U1", approvalId: "apr-9", decision: "approved" }]);
    expect(disconnects).toBe(1);
  });
});
