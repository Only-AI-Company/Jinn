import { beforeEach, describe, expect, it, vi } from "vitest";

const mock = vi.hoisted(() => ({
  sendMessage: vi.fn<(input: unknown) => Promise<"started" | "steered">>(),
  loadMessages: vi.fn<(threadId: string) => Promise<unknown[]>>(),
  emptyList: async () => [],
}));

vi.mock("@/lib/bridge", () => ({
  getJinnApi: () => ({
    chat: {
      sendMessage: mock.sendMessage,
      loadMessages: mock.loadMessages,
      listThreads: mock.emptyList,
      updateThread: async () => undefined,
    },
    settings: { updateConfig: async (patch: Record<string, unknown>) => ({ theme: "system", ...patch }) },
    approvals: { listPending: mock.emptyList },
    inbox: { list: mock.emptyList },
    goals: { listGoals: mock.emptyList },
    partners: { listJobs: mock.emptyList },
    browser: { listProfiles: mock.emptyList },
  }),
}));

const { useAppStore } = await import("@/store/useAppStore");

beforeEach(() => {
  mock.sendMessage.mockReset();
  mock.sendMessage.mockResolvedValue("started");
  mock.loadMessages.mockReset();
  mock.loadMessages.mockResolvedValue([]);
  useAppStore.setState({
    config: null,
    threads: [],
    partners: [],
    activeThreadId: null,
    messagesByThread: {},
    loadedHistoryThreads: {},
    draftsByThread: {},
    draftResourcesByThread: {},
    streamingByThread: {},
    activityByThread: {},
    turnByThread: {},
    modelPickByThread: {},
    partnerJobs: [],
  });
});

describe("continue-thread recovery notice handoff", () => {
  it("keeps the continue prompt on the timeline after the original conversation history loads", async () => {
    const interruptedHistory = [
      { id: "hist-u-1", role: "user", authorName: "你", text: "先整理资料", createdAt: "2026-12-15T00:00:00Z" },
      {
        id: "hist-a-1",
        role: "assistant",
        authorName: "主 Agent",
        text: "",
        steps: [
          {
            id: "c1",
            toolName: "memory_read",
            status: "interrupted",
            summary: "memory_read 没有返回结果（这一轮已经结束）",
          },
        ],
        createdAt: "2026-12-15T00:00:01Z",
      },
    ];
    const thread = {
      id: "thr-old",
      title: "旧对话",
      partnerId: "boss",
      goalId: null,
      workspacePath: null,
      workspacePaths: [],
      piSessionPath: "/tmp/thr-old.jsonl",
      state: "idle",
      pinned: false,
      updatedAt: "2026-12-15T00:00:01Z",
    };
    let resolveHistory: (messages: unknown[]) => void = () => undefined;
    mock.loadMessages.mockImplementation(
      () => new Promise<unknown[]>((resolve) => (resolveHistory = resolve)),
    );
    useAppStore.setState({ threads: [thread as never] });

    const store = useAppStore.getState();
    // App.tsx's continue-thread action awaits setActiveThread before sending.
    const opened = store.setActiveThread("thr-old");
    expect(opened).toBeInstanceOf(Promise);
    resolveHistory(interruptedHistory);
    await opened;
    expect(useAppStore.getState().messagesByThread["thr-old"]).toHaveLength(2);

    void store.sendMessage(
      "thr-old",
      "上次执行因应用退出中断，请先检查刚才已完成的进度，接着把剩下的部分做完。",
    );
    await Promise.resolve();
    store.handleChatEvent({
      type: "turn_start",
      threadId: "thr-old",
      turnId: "turn-new",
      partnerId: "boss",
      triggerSource: "user",
    });

    const messages = useAppStore.getState().messagesByThread["thr-old"] ?? [];
    expect(messages.map((message) => message.role)).toEqual(["user", "assistant", "user", "assistant"]);
    expect(messages[0]?.text).toBe("先整理资料");
    // Completed progress from the interrupted session stays visible.
    expect(messages[1]?.steps?.[0]).toMatchObject({ toolName: "memory_read", status: "interrupted" });
    expect(messages[2]?.text).toContain("上次执行因应用退出中断");
    expect(messages[3]?.role).toBe("assistant");
  });
});
