import { describe, expect, it } from "vitest";
import type { ApprovalRecord, ThreadRecord } from "@shared/domain";
import {
  HostFacetRefusedError,
  scopedHostBridge,
  type ChannelApprovalPayload,
  type ChannelApprovalUpdatePayload,
  type ChannelNoticePayload,
  type JinnHostBridge,
} from "@shared/hostBridge";
import { ChannelRegistry } from "../src/main/channels/channelRegistry";
import { openJinnDatabase } from "../src/main/storage/database";
import { JinnRepositories } from "../src/main/storage/repositories";
import { ApprovalService } from "../src/main/safety/approvalService";
import { expectLog } from "./helpers/strictLogs";

describe("Slice 2A — Channel protocol, ChannelRegistry & HostBridge.channels isolation", () => {
  it("registers channels, isolates failures across channels, and disposes cleanly on clear", async () => {
    // A channel that fails is this test's subject; its failure is reported, and must not reach the others.
    expectLog("sendNotice failed for flaky");
    const registry = new ChannelRegistry();
    const notices: ChannelNoticePayload[] = [];
    let disposedCount = 0;

    registry.register({
      id: "healthy",
      name: "Healthy IM",
      description: "working channel",
      extensionId: "pi-ext-healthy",
      capabilities: ["notify"],
      getStatus: async () => ({ connected: true, ownerSummary: "owner:1" }),
      sendNotice: async (n) => {
        notices.push(n);
      },
      dispose: () => {
        disposedCount += 1;
      },
    });
    registry.register({
      id: "flaky",
      name: "Flaky IM",
      description: "throws on notice and status",
      extensionId: "pi-ext-flaky",
      capabilities: ["notify"],
      getStatus: async () => {
        throw new Error("network down");
      },
      sendNotice: async () => {
        throw new Error("send failed");
      },
      dispose: () => {
        disposedCount += 1;
      },
    });

    await registry.dispatchNotice({ title: "日预算提醒", body: "今日已达上限", severity: "warning" });
    expect(notices).toHaveLength(1);
    expect(notices[0]?.title).toBe("日预算提醒");

    const statuses = await registry.listStatuses();
    expect(statuses.find((s) => s.id === "healthy")?.connected).toBe(true);
    expect(statuses.find((s) => s.id === "flaky")).toMatchObject({
      connected: false,
      errorMessage: "network down",
    });

    // Cross-extension overwrite and unregister are rejected
    expect(() =>
      registry.register({
        id: "healthy",
        name: "Hijack",
        description: "",
        extensionId: "pi-ext-other",
        capabilities: ["notify"],
        getStatus: async () => ({ connected: true, ownerSummary: null }),
      }),
    ).toThrow(/拒绝覆盖/);
    expect(() => registry.unregister("healthy", "pi-ext-other")).toThrow(/不能注销/);

    await registry.clear();
    expect(disposedCount).toBe(2);
    expect(await registry.listStatuses()).toEqual([]);
  });

  it("bridges ApprovalService requests & settlements to channels and enforces single-shot remote decisions", async () => {
    const db = await openJinnDatabase(":memory:");
    try {
      const repos = new JinnRepositories(db.client);
      const approvalService = new ApprovalService(repos);
      const registry = new ChannelRegistry({ approvalService });

      const pushed: ChannelApprovalPayload[] = [];
      const updated: ChannelApprovalUpdatePayload[] = [];

      approvalService.onApprovalRequested((approval) => {
        void registry.dispatchApprovalRequested(approval);
      });
      approvalService.onApprovalFinished((event) => {
        void registry.dispatchApprovalFinished(event);
      });

      registry.register({
        id: "remote-im",
        name: "远程通道",
        description: "approval channel",
        extensionId: "pi-ext-remote",
        capabilities: ["approval"],
        getStatus: async () => ({ connected: true, ownerSummary: "owner-42" }),
        sendApprovalRequest: async (req) => {
          pushed.push(req);
        },
        updateApprovalStatus: async (upd) => {
          updated.push(upd);
        },
      });

      const pendingPromise = approvalService.requestApproval({
        threadId: "thr-1",
        partnerId: "boss",
        toolName: "gmail_send",
        actionSummary: "发送合作邮件给 client@example.com",
        payloadJson: JSON.stringify({ to: "client@example.com" }),
        idempotencyKey: "idem-channel-1",
      });

      // Wait briefly for the async requestApproval listener to push to the channel
      await new Promise((r) => setTimeout(r, 30));
      expect(pushed).toHaveLength(1);
      const approvalId = pushed[0]!.approvalId;
      expect(pushed[0]?.toolName).toBe("gmail_send");

      // Remote owner approves via channel
      const resolved = await registry.resolveApproval(
        {
          channelId: "remote-im",
          approvalId,
          decision: "approved",
          senderId: "owner-42",
          note: "手机端确认发出",
        },
        "pi-ext-remote",
      );
      expect(resolved.status).toBe("approved");

      const decision = await pendingPromise;
      expect(decision.status).toBe("approved");
      expect(decision.note).toContain("手机端确认发出");
      expect(decision.note).toContain("远程通道");

      await new Promise((r) => setTimeout(r, 20));
      expect(updated).toHaveLength(1);
      expect(updated[0]).toMatchObject({ approvalId, status: "approved" });
    } finally {
      db.close();
    }
  });

  it("routes authenticated inbound channel messages to an existing or newly created boss thread", async () => {
    const createdThreads: ThreadRecord[] = [];
    const acceptedCalls: { threadId: string; text: string; authorLabel?: string }[] = [];

    const registry = new ChannelRegistry({
      inbound: {
        listThreads: async () => createdThreads,
        createThread: async ({ title }) => {
          const t: ThreadRecord = {
            id: `thr-${createdThreads.length + 1}`,
            title,
            partnerId: "boss",
            goalId: null,
            workspacePath: null,
            workspacePaths: [],
            piSessionPath: "",
            state: "idle",
            pinned: false,
            updatedAt: new Date().toISOString(),
          };
          createdThreads.push(t);
          return t;
        },
        acceptMessage: async (input) => {
          acceptedCalls.push({ threadId: input.threadId, text: input.text, authorLabel: input.authorLabel });
          return { kind: "started" };
        },
      },
    });

    registry.register({
      id: "im-in",
      name: "移动端",
      description: "inbound",
      extensionId: "pi-ext-im",
      capabilities: ["inbound"],
      getStatus: async () => ({ connected: true, ownerSummary: "owner-1" }),
    });

    const first = await registry.deliverInbound(
      { channelId: "im-in", senderId: "owner-1", bindingKey: "chat-1:root-1", text: "查一下今天的订单" },
      "pi-ext-im",
    );
    expect(first).toEqual({ threadId: "thr-1", kind: "started" });
    expect(registry.getChannelBindingForThread("thr-1")).toEqual({
      channelName: "移动端",
      channelId: "im-in",
      bindingKey: "chat-1:root-1",
    });
    expect(acceptedCalls[0]).toEqual({
      threadId: "thr-1",
      text: "查一下今天的订单",
      authorLabel: "移动端 (owner-1)",
    });

    // Second message with the same bindingKey reuses the bound thread without creating a new one
    const second = await registry.deliverInbound(
      { channelId: "im-in", senderId: "owner-1", bindingKey: "chat-1:root-1", text: "顺便看看退款" },
      "pi-ext-im",
    );
    expect(second.threadId).toBe("thr-1");
    expect(createdThreads).toHaveLength(1);
    expect(registry.getChannelBindingForThread("thr-1")?.channelName).toBe("移动端");
  });

  it("enforces scopedHostBridge isolation on the channels facet", async () => {
    const registry = new ChannelRegistry();
    const rawBridge = {
      protocolVersion: 1,
      resolveThreadId: (id: string) => id,
      channels: registry.toHostBridgeFacet(),
    } as unknown as JinnHostBridge;

    // 1. Extension without `channels` grant is refused
    const deniedBridge = scopedHostBridge(rawBridge, { extensionId: "pi-ext-other", facets: ["inbox"] });
    expect(() =>
      deniedBridge.channels.registerChannel({
        id: "x",
        name: "X",
        description: "",
        extensionId: "pi-ext-other",
        capabilities: ["notify"],
        getStatus: async () => ({ connected: true, ownerSummary: null }),
      }),
    ).toThrow(HostFacetRefusedError);

    // 2. Extension with `channels` grant gets its extensionId enforced automatically and cannot unregister another's
    const extA = scopedHostBridge(rawBridge, { extensionId: "pi-ext-a", facets: ["channels"] });
    const extB = scopedHostBridge(rawBridge, { extensionId: "pi-ext-b", facets: ["channels"] });

    extA.channels.registerChannel({
      id: "chan-a",
      name: "A",
      description: "",
      extensionId: "forged-name",
      capabilities: ["notify"],
      getStatus: async () => ({ connected: true, ownerSummary: null }),
    });
    const list = await extA.channels.listChannels();
    expect(list[0]?.extensionId).toBe("pi-ext-a");
    expect(() => extB.channels.unregisterChannel("chan-a")).toThrow(/不能注销/);
  });

  it("routes settled turn replies back only to channels that delivered inbound messages for that thread", async () => {
    const repliesA: string[] = [];
    const repliesB: string[] = [];
    const registry = new ChannelRegistry({
      inbound: {
        listThreads: async () => [],
        createThread: async () => ({ id: "thr-inbound-1", state: "idle" }) as unknown as ThreadRecord,
        acceptMessage: async () => ({ kind: "started" }),
      },
    });
    registry.register({
      id: "slack",
      name: "Slack",
      description: "",
      extensionId: "pi-ext-slack",
      capabilities: ["inbound"],
      getStatus: async () => ({ connected: true, ownerSummary: "U1" }),
      sendReply: async (reply) => {
        repliesA.push(`${reply.threadId}:${reply.status}:${reply.text}`);
      },
    });
    registry.register({
      id: "other",
      name: "Other",
      description: "",
      extensionId: "pi-ext-other",
      capabilities: ["inbound"],
      getStatus: async () => ({ connected: true, ownerSummary: "O1" }),
      sendReply: async (reply) => {
        repliesB.push(reply.text);
      },
    });

    const delivered = await registry.deliverInbound(
      { channelId: "slack", senderId: "U1", bindingKey: "T1:D1:100.1", text: "汇报今天进展" },
      "pi-ext-slack",
    );
    expect(delivered.threadId).toBe("thr-inbound-1");
    expect(registry.hasReplyTargets("thr-inbound-1")).toBe(true);
    expect(registry.hasReplyTargets("thr-unrelated")).toBe(false);

    await registry.dispatchThreadReply({
      threadId: "thr-inbound-1",
      status: "completed",
      text: "已完成全部检查",
    });
    expect(repliesA).toEqual(["thr-inbound-1:completed:已完成全部检查"]);
    expect(repliesB).toEqual([]);
  });

  it("serializes concurrent first-time bindings, deduplicates eventId, splits archived/missing threads, and routes security notices away from external channels", async () => {
    let createdCount = 0;
    const threads = new Map<string, { id: string; state: string }>();
    const acceptedTexts: string[] = [];
    const systemEvents: { reason: string; previousThreadId: string; nextThreadId: string }[] = [];
    const notices: { title: string; category?: string }[] = [];

    const registry = new ChannelRegistry({
      onSystemEvent: (ev) => {
        systemEvents.push({ reason: ev.reason, previousThreadId: ev.previousThreadId, nextThreadId: ev.nextThreadId });
      },
      inbound: {
        listThreads: async () => Array.from(threads.values()) as unknown as readonly ThreadRecord[],
        getThread: async (id) => (threads.get(id) as unknown as ThreadRecord) ?? null,
        createThread: async ({ title }) => {
          const id = `thr-auto-${++createdCount}`;
          const row = { id, state: "idle", title };
          threads.set(id, row);
          return row as unknown as ThreadRecord;
        },
        acceptMessage: async ({ threadId, text }) => {
          acceptedTexts.push(`${threadId}:${text}`);
          return { kind: "started" };
        },
      },
    });

    registry.register({
      id: "slack",
      name: "Slack",
      description: "",
      extensionId: "pi-ext-slack",
      capabilities: ["inbound", "notify"],
      getStatus: async () => ({ connected: true, ownerSummary: "U1" }),
      sendNotice: async (n) => {
        notices.push({ title: n.title, ...(n.category ? { category: n.category } : {}) });
      },
    });

    // Security notice is not broadcast to external channels by default
    await registry.dispatchNotice({ title: "账号异地登录", body: "检测到非常规登录", category: "security", severity: "error" });
    await registry.dispatchNotice({ title: "定时巡检完成", body: "一切正常", category: "rhythm", severity: "info" });
    expect(notices).toEqual([{ title: "定时巡检完成", category: "rhythm" }]);

    // Concurrent first inbound on same bindingKey creates exactly one thread
    const [r1, r2] = await Promise.all([
      registry.deliverInbound({ channelId: "slack", senderId: "U1", accountScope: "T1", bindingKey: "T1:D1:1.0", eventId: "ev-1", text: "hi" }, "pi-ext-slack"),
      registry.deliverInbound({ channelId: "slack", senderId: "U1", accountScope: "T1", bindingKey: "T1:D1:1.0", eventId: "ev-1", text: "hi" }, "pi-ext-slack"),
    ]);
    expect(r1.threadId).toBe(r2.threadId);
    expect(createdCount).toBe(1);
    expect(r2.deduplicated).toBe(true);
    expect(acceptedTexts).toEqual([`${r1.threadId}:hi`]);

    // Archiving the bound thread splits to a new thread and records previousThreadId without falling back to desktop threads
    threads.set("thr-desktop-active", { id: "thr-desktop-active", state: "idle" });
    threads.get(r1.threadId)!.state = "archived";
    const r3 = await registry.deliverInbound({ channelId: "slack", senderId: "U1", accountScope: "T1", bindingKey: "T1:D1:1.0", eventId: "ev-2", text: "next" }, "pi-ext-slack");
    expect(r3.threadId).not.toBe("thr-desktop-active");
    expect(r3.threadId).not.toBe(r1.threadId);
    expect(systemEvents).toEqual([{ reason: "archived", previousThreadId: r1.threadId, nextThreadId: r3.threadId }]);
  });
});
