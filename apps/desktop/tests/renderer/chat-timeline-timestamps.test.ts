import { createElement, createRef } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import type { ThreadRecord } from "@shared/domain";
import type { ChatHistoryMessage } from "@shared/chatStream";
import { ChatTimeline } from "@/pages/chat/ChatTimeline";
import { formatDateTime } from "@/lib/datetime";
import { useAppStore } from "@/store/useAppStore";

const THREAD: ThreadRecord = {
  id: "thr-ts",
  title: "时间戳回归验证",
  partnerId: "boss",
  goalId: null,
  rhythmId: null,
  workspacePath: null,
  workspacePaths: [],
  piSessionPath: "/tmp/thr-ts.jsonl",
  state: "idle",
  pinned: false,
  updatedAt: "2026-12-28T04:59:00.000Z",
};

const initialTurnByThread = useAppStore.getState().turnByThread;

afterEach(() => {
  useAppStore.setState({ turnByThread: initialTurnByThread });
});

function renderTimeline(messages: readonly ChatHistoryMessage[], isStreaming: boolean): string {
  return renderToStaticMarkup(
    createElement(ChatTimeline, {
      thread: THREAD,
      partnerId: "boss",
      partnerName: "Jinn",
      partnerAvatar: null,
      messages,
      historyLoading: false,
      historyError: false,
      isStreaming,
      scrollRef: createRef<HTMLDivElement>(),
      onScroll: () => undefined,
      onRetryHistory: () => undefined,
      onOpenResource: () => undefined,
    }),
  );
}

describe("ChatTimeline historical message timestamps", () => {
  it("keeps historical assistant, partner-receipt, and step-only timestamps visible while a newer turn is streaming", () => {
    const histReplyAt = "2026-12-28T04:31:35.000Z";
    const receiptAt = "2026-12-28T04:40:12.000Z";
    const stepOnlyAt = "2026-12-28T04:45:00.000Z";
    const liveStartAt = "2026-12-28T04:59:13.000Z";

    useAppStore.setState({
      turnByThread: {
        [THREAD.id]: {
          turnId: "turn-live",
          assistantMessageId: "a-live",
          starterMessageId: "u-live",
          steerMessageIds: [],
        },
      },
    });

    const markup = renderTimeline(
      [
        {
          id: "u-1",
          role: "user",
          authorName: "你",
          text: "先查一下情况",
          createdAt: "2026-12-28T04:01:05.000Z",
        },
        {
          id: "a-hist",
          role: "assistant",
          authorName: "Jinn",
          text: "历史回复正文",
          createdAt: histReplyAt,
        },
        {
          id: "a-receipt",
          role: "assistant",
          authorName: "Forge",
          partnerId: "forge",
          text: "伙伴回执",
          partnerReceipt: { jobId: "job-1", status: "completed" },
          untrustedBlocks: [{ source: "partner:forge:job-1", content: "已完成构建" }],
          createdAt: receiptAt,
        },
        {
          id: "a-steps-only",
          role: "assistant",
          authorName: "Jinn",
          text: "",
          steps: [{ id: "tc-1", toolName: "bash", status: "done", summary: "bash 已完成" }],
          createdAt: stepOnlyAt,
        },
        {
          id: "u-live",
          role: "user",
          authorName: "你",
          text: "继续执行下一步",
          createdAt: liveStartAt,
        },
        {
          id: "a-live",
          role: "assistant",
          authorName: "Jinn",
          text: "正在处理中…",
          createdAt: liveStartAt,
        },
      ],
      true,
    );

    expect(markup).toContain(`dateTime="${histReplyAt}"`);
    expect(markup).toContain(formatDateTime(histReplyAt));
    expect(markup).toContain(`dateTime="${receiptAt}"`);
    expect(markup).toContain(formatDateTime(receiptAt));
    expect(markup).toContain(`dateTime="${stepOnlyAt}"`);
    expect(markup).toContain(formatDateTime(stepOnlyAt));
    // Only the actively streaming assistant message omits its completion timestamp until turn_end.
    const liveMatches = markup.match(new RegExp(`dateTime="${liveStartAt}"`, "g")) ?? [];
    expect(liveMatches).toHaveLength(1); // the user message only, not the streaming assistant message
  });
});
