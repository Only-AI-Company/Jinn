import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ResourceResolveContext, ResourceView } from "@shared/resourceIpc";

const mock = vi.hoisted(() => ({
  resolve: vi.fn<(refs: readonly string[], context?: ResourceResolveContext) => Promise<readonly ResourceView[]>>(),
  /** What the slice said out loud: a reference whose target is gone is followed by a notice, never by silence. */
  infoNotices: [] as string[],
}));

vi.mock("sonner", () => ({
  toast: {
    info: (message: string) => {
      mock.infoNotices.push(message);
    },
    success: () => undefined,
    warning: () => undefined,
    error: () => undefined,
  },
}));

vi.mock("@/lib/bridge", () => ({
  getJinnApi: () => ({
    resources: { resolve: mock.resolve },
    chat: { loadMessages: async () => [] },
  }),
}));

const { useAppStore } = await import("@/store/useAppStore");

/** A reference the owning domain could not find: the label is a placeholder, the detail repeats the address. */
const gone = (ref: string, detail?: string): ResourceView => {
  const separator = ref.indexOf(":");
  const kind = ref.slice(0, separator) as ResourceView["kind"];
  const target = ref.slice(separator + 1);
  return { ref, kind, target, label: `[未知 ${target}]`, detail, missing: true };
};

beforeEach(() => {
  mock.resolve.mockReset();
  mock.infoNotices.length = 0;
  useAppStore.setState({
    page: "chat",
    settingsTab: "models",
    pageBeforeSettings: "chat",
    activeThreadId: "t1",
    threads: [
      {
        id: "t1",
        title: "对话一",
        partnerId: "boss",
        goalId: null,
        state: "idle",
        workspacePath: "/ws/a",
        workspacePaths: ["/ws/a"],
        piSessionPath: "/sessions/t1.jsonl",
        pinned: false,
        updatedAt: "2026-12-14T00:00:00.000Z",
      },
      {
        id: "t2",
        title: "对话二",
        partnerId: "boss",
        goalId: null,
        state: "idle",
        workspacePath: "/ws/b",
        workspacePaths: ["/ws/b"],
        piSessionPath: "/sessions/t2.jsonl",
        pinned: false,
        updatedAt: "2026-12-14T00:00:00.000Z",
      },
    ],
    resourceViews: {},
    resourceErrors: {},
    resourceFocus: null,
  });
});

describe("资源导航与解析契约：来源跳转、缺失兜底、切换工作目录丢弃迟到文件视图", () => {
  it("从收件箱点击扩展引用：切去设置插件页，记住原页为收件箱，并挂上一次性定位请求", async () => {
    useAppStore.getState().setPage("inbox");
    mock.resolve.mockResolvedValue([
      {
        ref: "extension:gmail",
        kind: "extension",
        target: "gmail",
        label: "Gmail",
        missing: false,
        route: { page: "settings", settingsTab: "plugins" },
      },
    ]);

    await useAppStore.getState().focusResource("extension:gmail");
    const s = useAppStore.getState();
    expect(s.page).toBe("settings");
    expect(s.settingsTab).toBe("plugins");
    expect(s.pageBeforeSettings).toBe("inbox");
    expect(s.resourceFocus?.ref).toBe("extension:gmail");
    expect(s.resourceFocus?.page).toBe("settings");
  });

  it("已卸载的扩展或 MCP 引用仍落到对应设置页以便重装，不会停在原地或白屏", async () => {
    mock.resolve.mockResolvedValueOnce([
      { ref: "extension:old-pkg", kind: "extension", target: "old-pkg", label: "[未知扩展]", missing: true },
    ]);
    await useAppStore.getState().focusResource("extension:old-pkg");
    expect(useAppStore.getState().page).toBe("settings");
    expect(useAppStore.getState().settingsTab).toBe("plugins");

    useAppStore.getState().setPage("chat");
    mock.resolve.mockResolvedValueOnce([
      { ref: "mcp:old-srv", kind: "mcp", target: "old-srv", label: "[未知 MCP]", missing: true },
    ]);
    await useAppStore.getState().focusResource("mcp:old-srv");
    expect(useAppStore.getState().page).toBe("settings");
    expect(useAppStore.getState().settingsTab).toBe("mcp");
  });

  it("切到另一个工作目录后，旧目录迟到的 file: 解析结果被丢弃，不污染新工作区", async () => {
    let finishResolve: (views: readonly ResourceView[]) => void = () => undefined;
    mock.resolve.mockReturnValue(
      new Promise<readonly ResourceView[]>((resolve) => {
        finishResolve = resolve;
      }),
    );

    const pending = useAppStore.getState().resolveResources(["file:README.md"], "/ws/a");
    // Switch active thread to one bound to /ws/b while the resolve for /ws/a is still in flight.
    useAppStore.setState({ activeThreadId: "t2" });
    finishResolve([
      { ref: "file:README.md", kind: "file", target: "README.md", label: "README.md", detail: "文件 · /ws/a/README.md", missing: false, action: "open" },
    ]);
    await pending;

    expect(useAppStore.getState().resourceViews["file:README.md"]).toBeUndefined();
  });

  it("来源跳转：技能引用直达设置技能页并记住来源页", async () => {
    useAppStore.getState().setPage("memory");
    mock.resolve.mockResolvedValueOnce([
      {
        ref: "skill:weekly-seo",
        kind: "skill",
        target: "weekly-seo",
        label: "weekly-seo",
        missing: false,
        route: { page: "settings", settingsTab: "skills" },
      },
    ]);
    await useAppStore.getState().focusResource("skill:weekly-seo");
    const s = useAppStore.getState();
    expect(s.page).toBe("settings");
    expect(s.settingsTab).toBe("skills");
    expect(s.pageBeforeSettings).toBe("memory");
  });

  it("点击引用后用户先切了页，迟到的解析不再把导航劫持到旧目标", async () => {
    useAppStore.getState().setPage("memory");
    let finishResolve: (views: readonly ResourceView[]) => void = () => undefined;
    mock.resolve.mockReturnValueOnce(
      new Promise<readonly ResourceView[]>((resolve) => {
        finishResolve = resolve;
      }),
    );

    const pending = useAppStore.getState().focusResource("goal:late");
    // The person navigates somewhere else before the lookup answers.
    useAppStore.getState().setPage("inbox");
    finishResolve([
      { ref: "goal:late", kind: "goal", target: "late", label: "迟到目标", missing: false, route: { page: "goals" } },
    ]);
    await pending;

    const s = useAppStore.getState();
    expect(s.page).toBe("inbox");
    expect(s.resourceFocus).toBeNull();
  });
});

describe("引用指向的东西已不在：落到有用的地方、出声说明，引用本身不改写", () => {
  /** The click is made from the conversation page, as it mostly is. */
  const follow = async (ref: string, view?: ResourceView): Promise<void> => {
    mock.resolve.mockResolvedValueOnce(view ? [view] : []);
    await useAppStore.getState().focusResource(ref);
  };

  it("撤回的记忆：落到记忆页并说明这一条不在了；不给页面一个找不到的定位请求", async () => {
    await follow("memory:m-1", gone("memory:m-1"));
    const s = useAppStore.getState();
    expect(s.page).toBe("memory");
    expect(mock.infoNotices).toEqual(["这条记忆已不在当前生效列表中；引用本身没有改动。"]);
    // Nothing on that page carries this address any more: a focus request would only scroll at random.
    expect(s.resourceFocus).toBeNull();
    expect(s.pageBeforeSettings).toBe("chat");
  });

  it("删掉的主题笔记：落到记忆页，提示说的是笔记", async () => {
    await follow("note:seo-playbook", gone("note:seo-playbook"));
    expect(useAppStore.getState().page).toBe("memory");
    expect(mock.infoNotices).toEqual(["这条主题笔记已不存在；引用本身没有改动。"]);
  });

  it("卸载或停用后不在了的技能：落到设置技能页", async () => {
    await follow("skill:jinn-browser", gone("skill:jinn-browser"));
    const s = useAppStore.getState();
    expect(s.page).toBe("settings");
    expect(s.settingsTab).toBe("skills");
    expect(mock.infoNotices).toEqual(["该技能已不存在或未加载；已打开技能页。引用本身没有改动。"]);
  });

  it("移除的扩展与 MCP 服务：各回各的设置页，并说可以去那里重新装回来", async () => {
    await follow("extension:old-pkg", gone("extension:old-pkg"));
    expect([useAppStore.getState().page, useAppStore.getState().settingsTab]).toEqual(["settings", "plugins"]);
    expect(mock.infoNotices).toEqual(["该扩展未安装或已移除；已打开扩展页，可在此重新安装。引用本身没有改动。"]);

    mock.infoNotices.length = 0;
    await follow("mcp:old-srv", gone("mcp:old-srv"));
    expect([useAppStore.getState().page, useAppStore.getState().settingsTab]).toEqual(["settings", "mcp"]);
    expect(mock.infoNotices).toEqual(["该 MCP 服务已移除；已打开 MCP 服务页，可在此重新添加。引用本身没有改动。"]);
  });

  it("删掉的收件箱条目与目标、定时任务：各回各的页面", async () => {
    await follow("inbox:inb-1", gone("inbox:inb-1"));
    expect(useAppStore.getState().page).toBe("inbox");
    expect(mock.infoNotices).toEqual(["这条收件箱条目已不存在；引用本身没有改动。"]);

    mock.infoNotices.length = 0;
    await follow("goal:g-1", gone("goal:g-1"));
    expect(useAppStore.getState().page).toBe("goals");
    expect(mock.infoNotices).toEqual(["这个目标已不存在；已打开目标页。引用本身没有改动。"]);

    mock.infoNotices.length = 0;
    await follow("rhythm:r-1", gone("rhythm:r-1"));
    expect(useAppStore.getState().page).toBe("goals");
    expect(mock.infoNotices).toEqual(["这条定时任务已不存在；已打开目标页。引用本身没有改动。"]);
  });

  it("来源对话已删：留在原来的页面——换了对话页会像是打开了另一段对话", async () => {
    useAppStore.getState().setPage("inbox");
    await follow("thread:t-gone", gone("thread:t-gone"));
    const s = useAppStore.getState();
    expect(s.page).toBe("inbox");
    expect(s.activeThreadId).toBe("t1");
    expect(s.resourceFocus).toBeNull();
    expect(mock.infoNotices).toEqual(["这段来源对话已不存在；引用本身没有改动。"]);
  });

  it("来源对话已删而调用方点名了要去的地方：去那里，仍然说明", async () => {
    useAppStore.getState().setPage("inbox");
    await follow("thread:t-gone", gone("thread:t-gone"));
    expect(useAppStore.getState().page).toBe("inbox");

    // The same reference, this time with a page the caller named.
    useAppStore.getState().setPage("inbox");
    mock.infoNotices.length = 0;
    mock.resolve.mockResolvedValueOnce([gone("thread:t-gone")]);
    await useAppStore.getState().focusResource("thread:t-gone", "chat");
    const s = useAppStore.getState();
    expect(s.page).toBe("chat");
    expect(mock.infoNotices).toEqual(["这段来源对话已不存在；引用本身没有改动。"]);
  });

  it("其余类型：领域给了原因就用它的原话", async () => {
    await follow("file:~/gone.md", gone("file:~/gone.md", "文件不存在，可能已被移动或删除；引用本身没有改动。"));
    const s = useAppStore.getState();
    expect(s.page).toBe("chat");
    expect(mock.infoNotices).toEqual(["文件不存在，可能已被移动或删除；引用本身没有改动。"]);
  });

  it("其余类型：领域只回了一句地址时，说出这是什么——不把一串 id 当提示", async () => {
    await follow("partner:claude-dev", gone("partner:claude-dev"));
    expect(mock.infoNotices).toEqual(["这个伙伴已不存在；引用本身没有改动。"]);

    mock.infoNotices.length = 0;
    await follow("job:job-77", gone("job:job-77"));
    expect(mock.infoNotices).toEqual(["这个伙伴任务已不存在；引用本身没有改动。"]);
  });

  it("什么都没读到（地址读不出来，或领域没有应答）：留在原处，说引用指向的东西不在了", async () => {
    mock.resolve.mockResolvedValueOnce([]);
    await useAppStore.getState().focusResource("not-a-reference");
    const s = useAppStore.getState();
    expect(s.page).toBe("chat");
    expect(mock.infoNotices).toEqual(["引用指向的对象已不存在；引用本身没有改动。"]);
  });

  it("已经读过、已知不在的引用：不再问一遍，照样落地出声", async () => {
    const view = gone("memory:m-cached");
    useAppStore.setState({ resourceViews: { [view.ref]: view } });
    await useAppStore.getState().focusResource(view.ref);
    expect(mock.resolve).not.toHaveBeenCalled();
    expect(useAppStore.getState().page).toBe("memory");
    expect(mock.infoNotices).toEqual(["这条记忆已不在当前生效列表中；引用本身没有改动。"]);
  });

  it("引用本身没有被改写：问的是原地址，记下的也还是原地址", async () => {
    await follow("note:seo-playbook", gone("note:seo-playbook"));
    expect(mock.resolve).toHaveBeenCalledTimes(1);
    expect(mock.resolve.mock.calls[0]?.[0]).toEqual(["note:seo-playbook"]);
    expect(useAppStore.getState().resourceViews["note:seo-playbook"]?.ref).toBe("note:seo-playbook");
  });

  it("东西还在的引用照常走：不多说一句，也不改道", async () => {
    mock.resolve.mockResolvedValueOnce([
      { ref: "note:kept", kind: "note", target: "kept", label: "kept", missing: false, route: { page: "memory" } },
    ]);
    await useAppStore.getState().focusResource("note:kept");
    const s = useAppStore.getState();
    expect(s.page).toBe("memory");
    expect(s.resourceFocus?.ref).toBe("note:kept");
    expect(mock.infoNotices).toEqual([]);
  });
});
