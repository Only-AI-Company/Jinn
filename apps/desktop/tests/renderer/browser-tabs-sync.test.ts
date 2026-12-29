import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  reconcileWorkbenchBrowserTabs,
  reconcileWorkbenchTerminalEvent,
  removeWorkbenchTab,
  type BrowserWorkbenchTabLike,
} from "../../src/renderer/src/store/browserTabsSync";

const toastMock = vi.hoisted(() => ({
  infoCalls: [] as Array<{
    readonly message: string;
    readonly opts?: { readonly description?: string; readonly action?: { readonly label: string; readonly onClick: () => void } };
  }>,
  successCalls: [] as string[],
}));

vi.mock("sonner", () => ({
  toast: {
    info: (message: string, opts?: { readonly description?: string; readonly action?: { readonly label: string; readonly onClick: () => void } }) => {
      toastMock.infoCalls.push({ message, opts });
    },
    success: (message: string) => {
      toastMock.successCalls.push(message);
    },
    error: vi.fn(),
  },
}));

const bridgeMock = vi.hoisted(() => ({
  defaultProfileId: "prof-personal",
  profiles: [
    { id: "default", name: "默认身份", purpose: "内置", partition: "persist:default", defaultUrl: "" },
    { id: "anonymous", name: "匿名无痕", purpose: "无痕", partition: "anon", defaultUrl: "" },
    { id: "prof-personal", name: "Personal", purpose: "个人", partition: "persist:personal", defaultUrl: "" },
    { id: "prof-business", name: "Business", purpose: "业务", partition: "persist:business", defaultUrl: "" },
  ],
  deletedSiteIds: [] as string[],
  emptyList: async () => [],
}));

vi.mock("@/lib/bridge", () => ({
  getJinnApi: () => ({
    settings: {
      getConfig: async () => ({ theme: "light" }),
      listModels: bridgeMock.emptyList,
      listToolMetadata: bridgeMock.emptyList,
    },
    chat: {
      listThreads: async () => [{ id: "thr-1", title: "测试", state: "idle", partnerId: "boss", workspacePath: null }],
      loadMessages: bridgeMock.emptyList,
    },
    partners: { list: bridgeMock.emptyList, listJobs: bridgeMock.emptyList },
    approvals: { listPending: bridgeMock.emptyList },
    inbox: { list: bridgeMock.emptyList },
    goals: { listGoals: bridgeMock.emptyList },
    browser: {
      listProfiles: async () => bridgeMock.profiles,
      getIdentitySnapshot: async () => ({
        defaultProfileId: bridgeMock.defaultProfileId,
        profiles: [],
        sites: [],
      }),
      deleteSite: async (siteId: string) => {
        bridgeMock.deletedSiteIds.push(siteId);
        return { defaultProfileId: bridgeMock.defaultProfileId, profiles: [], sites: [] };
      },
    },
  }),
}));

const { useAppStore } = await import("@/store/useAppStore");

describe("Workbench browser tab close & reconciliation invariants", () => {
  const profiles = [{ id: "default", name: "默认身份", purpose: "", partition: "persist:default", defaultUrl: "" }];
  const makeTab = (t: { readonly id: string; readonly profileId: string; readonly title: string }): BrowserWorkbenchTabLike => ({
    ...t,
    kind: "browser",
  });

  it("closing a non-active tab keeps the active tab intact and ignores racing state updates for the closing tab", () => {
    const initial: BrowserWorkbenchTabLike[] = [
      { id: "chrome-1", kind: "browser", profileId: "default", title: "旧页" },
      { id: "chrome-2", kind: "browser", profileId: "default", title: "Notion 简历" },
    ];
    const removed = removeWorkbenchTab(initial, "chrome-2", "chrome-1");
    expect(removed.workbenchTabs.map((t) => t.id)).toEqual(["chrome-2"]);
    expect(removed.activeWorkbenchTabId).toBe("chrome-2");

    // A stale IPC snapshot that still mentions chrome-1 while closeTab is in flight must not resurrect it.
    const reconciled = reconcileWorkbenchBrowserTabs({
      currentTabs: removed.workbenchTabs,
      currentActiveTabId: removed.activeWorkbenchTabId,
      priorBrowserActiveTabId: "chrome-2",
      workbenchOpen: true,
      browserProfiles: profiles,
      closingTabIds: new Set(["chrome-1"]),
      makeBrowserTab: makeTab,
      browserState: {
        activeTabId: "chrome-2",
        activeProfileId: "default",
        url: "https://notion.so/resume",
        title: "Notion 简历",
        overlaySnapshotUrl: null,
        tabs: {
          "chrome-1": { tabId: "chrome-1", profileId: "default", url: "https://old.example", title: "旧页", loading: false },
          "chrome-2": { tabId: "chrome-2", profileId: "default", url: "https://notion.so/resume", title: "Notion 简历", loading: false },
        },
      },
    });
    expect(reconciled.workbenchTabs.map((t) => t.id)).toEqual(["chrome-2"]);
    expect(reconciled.activeWorkbenchTabId).toBe("chrome-2");
  });

  it("prunes dead zombie chrome-* tabs and surfaces all newly opened live tabs without stealing selection", () => {
    const current: BrowserWorkbenchTabLike[] = [
      { id: "chrome-zombie", kind: "browser", profileId: "default", title: "已失效标签" },
      { id: "chrome-live", kind: "browser", profileId: "default", title: "Notion" },
    ];
    const reconciled = reconcileWorkbenchBrowserTabs({
      currentTabs: current,
      currentActiveTabId: "chrome-live",
      priorBrowserActiveTabId: "chrome-live",
      workbenchOpen: true,
      browserProfiles: profiles,
      makeBrowserTab: makeTab,
      browserState: {
        activeTabId: "chrome-live",
        activeProfileId: "default",
        url: "https://notion.so/resume",
        title: "Notion",
        overlaySnapshotUrl: null,
        tabs: {
          "chrome-live": { tabId: "chrome-live", profileId: "default", url: "https://notion.so/resume", title: "Notion", loading: false },
          "chrome-extra": { tabId: "chrome-extra", profileId: "default", url: "https://docs.example", title: "参考文档", loading: false },
        },
      },
    });
    expect(reconciled.workbenchTabs.map((t) => t.id)).toEqual(["chrome-live", "chrome-extra"]);
    expect(reconciled.activeWorkbenchTabId).toBe("chrome-live");
  });

  it("reconciles Agent sandbox terminal lifecycle events without stealing active user tab focus", () => {
    const existing: BrowserWorkbenchTabLike[] = [
      { id: "chrome-live", kind: "browser", profileId: "default", title: "Notion" },
    ];
    const makeTerm = (t: {
      readonly id: string;
      readonly title: string;
      readonly terminalSessionId: string;
      readonly terminalOwner: "user" | "agent";
      readonly terminalSandboxed: boolean;
      readonly terminalStatus: "running" | "exited";
      readonly cwd: string;
    }): BrowserWorkbenchTabLike => ({ ...t, kind: "terminal" });

    // User-created terminal events are ignored here (already added synchronously by openTerminalTab).
    expect(
      reconcileWorkbenchTerminalEvent({
        currentTabs: existing,
        currentActiveTabId: "chrome-live",
        makeTerminalTab: makeTerm,
        event: {
          type: "created",
          session: {
            id: "term-user-1", cwd: "/tmp", title: "zsh", shell: "zsh",
            owner: "user", sandboxed: false, status: "running", exitCode: null, createdAt: "2026-12-06T00:00:00Z",
          },
        },
      }),
    ).toBeNull();

    // Agent sandbox terminal auto-appears in Workbench strip without stealing focus from chrome-live.
    const added = reconcileWorkbenchTerminalEvent({
      currentTabs: existing,
      currentActiveTabId: "chrome-live",
      makeTerminalTab: makeTerm,
      event: {
        type: "created",
        session: {
          id: "term-agent-1", cwd: "/tmp/app", title: "Preview", shell: "zsh",
          owner: "agent", sandboxed: true, threadId: "thr-1", command: "pnpm dev",
          status: "running", exitCode: null, createdAt: "2026-12-06T00:00:00Z",
        },
      },
    });
    expect(added?.workbenchTabs.map((t) => t.id)).toEqual(["chrome-live", "tab-term-term-agent-1"]);
    expect(added?.activeWorkbenchTabId).toBe("chrome-live");
    expect(added?.workbenchTabs[1]).toMatchObject({ terminalOwner: "agent", terminalSandboxed: true, terminalStatus: "running" });

    // Exit flips status badge cleanly; closed removes the tab.
    const exited = reconcileWorkbenchTerminalEvent({
      currentTabs: added!.workbenchTabs,
      currentActiveTabId: "chrome-live",
      makeTerminalTab: makeTerm,
      event: { type: "exit", sessionId: "term-agent-1", exitCode: 0 },
    });
    expect(exited?.workbenchTabs[1]?.terminalStatus).toBe("exited");

    const closed = reconcileWorkbenchTerminalEvent({
      currentTabs: exited!.workbenchTabs,
      currentActiveTabId: "chrome-live",
      makeTerminalTab: makeTerm,
      event: { type: "closed", sessionId: "term-agent-1" },
    });
    expect(closed?.workbenchTabs.map((t) => t.id)).toEqual(["chrome-live"]);
  });
});

describe("Renderer startup browser identity single source of truth", () => {
  beforeEach(() => {
    vi.stubGlobal("window", { matchMedia: () => ({ matches: false }) });
    vi.stubGlobal("document", { documentElement: { dataset: {}, classList: { toggle: vi.fn() } } });
    bridgeMock.defaultProfileId = "prof-personal";
    bridgeMock.deletedSiteIds = [];
    toastMock.infoCalls = [];
    toastMock.successCalls = [];
    useAppStore.setState({ activeBrowserProfileId: "default", browserProfiles: [] });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("bootstrap() and refreshBrowserProfiles() adopt persisted defaultProfileId instead of staying stuck on 'default'", async () => {
    await useAppStore.getState().bootstrap();
    expect(useAppStore.getState().activeBrowserProfileId).toBe("prof-personal");

    // Changing defaultProfileId in Settings and refreshing immediately updates Workbench default identity.
    bridgeMock.defaultProfileId = "prof-business";
    await useAppStore.getState().refreshBrowserProfiles();
    expect(useAppStore.getState().activeBrowserProfileId).toBe("prof-business");
  });

  it("handleBrowserState shows a revocable toast when login handoff auto-binds a domain", async () => {
    await useAppStore.getState().bootstrap();
    useAppStore.getState().handleBrowserState({
      activeTabId: "chrome-1",
      activeProfileId: "prof-personal",
      url: "https://app.notion.com/p/resume",
      title: "Notion",
      overlaySnapshotUrl: null,
      tabs: {},
      lastAutoBoundSite: {
        siteId: "site-auto-1",
        domain: "app.notion.com",
        profileId: "prof-personal",
        profileName: "Personal",
        at: "2026-12-06T23:00:00.000Z",
      },
    });
    const entry = toastMock.infoCalls.find((c) => c.message.includes("app.notion.com") && c.message.includes("Personal"));
    expect(entry).toBeTruthy();
    expect(entry?.opts?.action?.label).toBe("撤销");
    entry?.opts?.action?.onClick();
    await vi.waitFor(() => {
      expect(bridgeMock.deletedSiteIds).toEqual(["site-auto-1"]);
    });
  });

  it("auto-opens Workbench on Agent browser activity / new tab and Agent terminal start without fighting manual collapse", async () => {
    await useAppStore.getState().bootstrap();
    useAppStore.setState({ page: "chat", workbenchOpen: false, workbenchTabs: [], activeWorkbenchTabId: null });

    // Agent opens a live page -> Workbench auto-opens and focuses that tab!
    useAppStore.getState().handleBrowserState({
      activeTabId: "chrome-live-1",
      activeProfileId: "prof-personal",
      url: "https://app.notion.com/p/resume",
      title: "Casey Resume",
      overlaySnapshotUrl: null,
      agentStatus: { mode: "acting", tabId: "chrome-live-1", actionLabel: "打开网页", reason: null },
      tabs: {
        "chrome-live-1": { tabId: "chrome-live-1", profileId: "prof-personal", url: "https://app.notion.com/p/resume", title: "Casey Resume", loading: false },
      },
    });
    expect(useAppStore.getState().workbenchOpen).toBe(true);
    expect(useAppStore.getState().activeWorkbenchTabId).toBe("chrome-live-1");

    // User manually collapses Workbench while idle -> subsequent idle polls must NOT fight the user and re-open it.
    useAppStore.setState({ workbenchOpen: false });
    useAppStore.getState().handleBrowserState({
      activeTabId: "chrome-live-1",
      activeProfileId: "prof-personal",
      url: "https://app.notion.com/p/resume",
      title: "Casey Resume",
      overlaySnapshotUrl: null,
      agentStatus: { mode: "idle", tabId: null, actionLabel: null, reason: null },
      tabs: {
        "chrome-live-1": { tabId: "chrome-live-1", profileId: "prof-personal", url: "https://app.notion.com/p/resume", title: "Casey Resume", loading: false },
      },
    });
    expect(useAppStore.getState().workbenchOpen).toBe(false);

    // Agent starts a sandbox terminal -> Workbench auto-opens to that terminal tab!
    useAppStore.getState().handleTerminalEvent({
      type: "created",
      session: {
        id: "term-auto-1", cwd: "/tmp/app", title: "Dev Server", shell: "zsh",
        owner: "agent", sandboxed: true, threadId: "thr-1", command: "pnpm dev",
        status: "running", exitCode: null, createdAt: "2026-12-07T00:00:00Z",
      },
    });
    expect(useAppStore.getState().workbenchOpen).toBe(true);
    expect(useAppStore.getState().activeWorkbenchTabId).toBe("tab-term-term-auto-1");
  });

  it("prunes a user browser tab after its host page vanished, but keeps tabs that were never live yet", () => {
    const browserState = {
      activeTabId: null,
      activeProfileId: "default",
      url: "",
      title: "",
      overlaySnapshotUrl: null,
      tabs: {},
      agentStatus: { mode: "idle" as const, tabId: null, actionLabel: null, reason: null },
    };
    const currentTabs = [
      { id: "tab-browser-empty", kind: "browser" as const, title: "新标签", profileId: "default" },
      { id: "tab-browser-dead", kind: "browser" as const, title: "已崩溃", profileId: "default" },
    ];
    const neverLive = reconcileWorkbenchBrowserTabs({
      currentTabs,
      currentActiveTabId: "tab-browser-empty",
      priorBrowserActiveTabId: null,
      workbenchOpen: true,
      browserState,
      browserProfiles: [],
      makeBrowserTab: (t) => ({ ...t, kind: "browser" as const }),
    });
    expect(neverLive.workbenchTabs.map((tab) => tab.id)).toEqual(["tab-browser-empty", "tab-browser-dead"]);

    const pruned = reconcileWorkbenchBrowserTabs({
      currentTabs,
      currentActiveTabId: "tab-browser-dead",
      priorBrowserActiveTabId: null,
      workbenchOpen: true,
      browserState,
      browserProfiles: [],
      knownLiveTabIds: new Set(["tab-browser-dead"]),
      makeBrowserTab: (t) => ({ ...t, kind: "browser" as const }),
    });
    expect(pruned.workbenchTabs.map((tab) => tab.id)).toEqual(["tab-browser-empty"]);
    expect(pruned.activeWorkbenchTabId).toBe("tab-browser-empty");
  });

  it("keeps fullscreen light-app:* browser tabs isolated from the chat workbench strip", () => {
    const reconciled = reconcileWorkbenchBrowserTabs({
      currentTabs: [],
      currentActiveTabId: null,
      priorBrowserActiveTabId: null,
      workbenchOpen: false,
      browserProfiles: [],
      makeBrowserTab: (t) => ({ ...t, kind: "browser" as const }),
      browserState: {
        activeTabId: "light-app:biz-demo-ledger",
        activeProfileId: "default",
        url: "http://127.0.0.1:8765/",
        title: "DemoLedger",
        overlaySnapshotUrl: null,
        tabs: {
          "light-app:biz-demo-ledger": {
            tabId: "light-app:biz-demo-ledger",
            profileId: "default",
            url: "http://127.0.0.1:8765/",
            title: "DemoLedger",
            loading: false,
          },
        },
      },
    });
    expect(reconciled.workbenchTabs).toEqual([]);
    expect(reconciled.activeWorkbenchTabId).toBeNull();
  });

  it("isolates workbench open state and browser tabs per thread while keeping background tabs alive", () => {
    useAppStore.setState({
      page: "chat",
      activeThreadId: "thr-a",
      workbenchOpen: true,
      workbenchTabs: [
        { id: "tab-browser-a", kind: "browser", title: "客户站点", profileId: "default" },
      ],
      activeWorkbenchTabId: "tab-browser-a",
      workbenchByThread: {},
      browserState: {
        activeTabId: "tab-browser-a",
        activeProfileId: "default",
        url: "https://client-a.example",
        title: "客户站点",
        overlaySnapshotUrl: null,
        tabs: {
          "tab-browser-a": {
            tabId: "tab-browser-a",
            profileId: "default",
            url: "https://client-a.example",
            title: "客户站点",
            loading: false,
          },
        },
      },
    });

    // Switching to thread B starts with a clean, collapsed workbench.
    useAppStore.getState().setActiveThread("thr-b");
    expect(useAppStore.getState().workbenchOpen).toBe(false);
    expect(useAppStore.getState().workbenchTabs).toEqual([]);
    expect(useAppStore.getState().activeWorkbenchTabId).toBeNull();

    // Global browser broadcasts still contain thread A's live tab, but must NOT bleed into thread B.
    useAppStore.getState().handleBrowserState({
      activeTabId: "tab-browser-a",
      activeProfileId: "default",
      url: "https://client-a.example",
      title: "客户站点",
      overlaySnapshotUrl: null,
      tabs: {
        "tab-browser-a": {
          tabId: "tab-browser-a",
          profileId: "default",
          url: "https://client-a.example",
          title: "客户站点",
          loading: false,
        },
      },
    });
    expect(useAppStore.getState().workbenchTabs).toEqual([]);
    expect(useAppStore.getState().workbenchOpen).toBe(false);

    // Switching back to thread A restores its open workbench and tab intact.
    useAppStore.getState().setActiveThread("thr-a");
    expect(useAppStore.getState().workbenchOpen).toBe(true);
    expect(useAppStore.getState().workbenchTabs.map((t) => t.id)).toEqual(["tab-browser-a"]);
    expect(useAppStore.getState().activeWorkbenchTabId).toBe("tab-browser-a");
  });
});

it("routes delayed agent tabs and control changes to A after switching to B", () => {
  useAppStore.setState({
    page: "chat", activeThreadId: "thr-a", workbenchByThread: {}, workbenchOpen: false,
    workbenchTabs: [], activeWorkbenchTabId: null,
  });
  const store = useAppStore.getState();
  store.setActiveThread("thr-b");
  const tab = { tabId: "chrome-late", threadId: "thr-a", profileId: "default", url: "https://a.example", title: "A", loading: false };
  const action = { mode: "acting" as const, threadId: "thr-a", tabId: null, actionLabel: "打开", reason: null };
  const state = { activeTabId: null, activeProfileId: "default", url: "", title: "", overlaySnapshotUrl: null, tabs: {} };
  store.handleBrowserState({ ...state, agentStatus: action });
  expect(useAppStore.getState().workbenchOpen).toBe(false);
  const live = { ...state, activeTabId: tab.tabId, tabs: { [tab.tabId]: tab } };
  store.handleBrowserState(live);
  store.handleBrowserState(live);
  expect(useAppStore.getState().workbenchTabs).toEqual([]);
  expect(useAppStore.getState().workbenchOpen).toBe(false);
  store.setActiveThread("thr-a");
  expect(useAppStore.getState().workbenchTabs.map(t => t.id)).toEqual([tab.tabId]);
  expect(useAppStore.getState().activeWorkbenchTabId).toBe(tab.tabId);
  expect(useAppStore.getState().workbenchOpen).toBe(true);
});

it("keeps the background file selection and ignores another conversation's handoff", () => {
  useAppStore.setState({
    page: "chat", activeThreadId: "thr-b", workbenchOpen: false, workbenchTabs: [], activeWorkbenchTabId: null,
    workbenchByThread: {
      "thr-a": { open: true, tabs: [{ kind: "files", title: "文件", id: "files-a" }], activeTabId: "files-a" },
    },
  });
  const store = useAppStore.getState();
  store.handleChatEvent({ type: "handoff_requested", threadId: "thr-a", profileId: "default", reason: "登录", url: "" });
  const tab = { tabId: "chrome-new", threadId: "thr-a", profileId: "default", url: "https://a.example", title: "A", loading: false };
  store.handleBrowserState({
    activeTabId: tab.tabId, activeProfileId: tab.profileId, url: tab.url, title: tab.title,
    overlaySnapshotUrl: null, tabs: { [tab.tabId]: tab },
  });
  expect(useAppStore.getState().workbenchOpen).toBe(false);
  expect(useAppStore.getState().workbenchTabs).toEqual([]);
  expect(useAppStore.getState().workbenchByThread["thr-a"]?.activeTabId).toBe("files-a");
});
