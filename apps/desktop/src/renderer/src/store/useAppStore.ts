import { toast } from "sonner";
import { create } from "zustand";
import type { StateCreator } from "zustand";
import type { AppConfig, ApprovalRecord, BrowserProfileConfig, GoalRecord, PartnerConfig, PartnerJobRecord, ThreadRecord } from "@shared/domain";
import type { BrowserLiveState, Domain, ModelSummary, TerminalEvent, TerminalOwnerKind } from "@shared/ipc";
import type { ResourcePage, ResourceSettingsTab } from "@shared/resourceIpc";
import type { ResourceKind } from "@shared/resourceRefs";
import { getJinnApi } from "@/lib/bridge";
import { setDynamicToolLabels } from "@/lib/labels";
import {
  reconcileWorkbenchBrowserTabs,
  removeWorkbenchTab,
  shouldAutoOpenWorkbenchForBrowser,
} from "./browserTabsSync";
import { pickLaunchThread, rememberActiveThread } from "./activeThreadMemory";
import { createChatSlice, type ChatSlice } from "./chatSlice";
import { createLightAppsSlice, type LightAppsSlice } from "./lightAppsSlice";
import { createNotificationSlice, type NotificationSlice } from "./notificationSlice";
import { createProposalSlice, type ProposalSlice } from "./proposalSlice";
import { createResourceSlice, type ResourceSlice } from "./resourceSlice";
import { createSettingsSlice, type SettingsSlice } from "./settingsSlice";
import {
  collectClaimedTabIds, reduceTerminalWorkbenchEvent, switchThreadWorkbench, syncBackgroundBrowserTabs,
  type ThreadWorkbenchSnapshot,
} from "./threadWorkbench";

const closingBrowserTabIds = new Set<string>();
/** Live browser tab ids seen during this renderer session; used to prune tabs that vanished from a real page. */
let knownLiveBrowserTabIds = new Set<string>();
let bootstrapInFlight: Promise<void> | null = null;

export type AppPageId = ResourcePage;
export type SettingsTabId = ResourceSettingsTab;
export type WorkbenchTabId = "browser" | "terminal" | "files" | "changes" | "live";

export interface WorkbenchTabItem {
  readonly id: string;
  readonly kind: WorkbenchTabId;
  readonly title: string;
  readonly profileId?: string;
  readonly terminalSessionId?: string;
  readonly terminalOwner?: TerminalOwnerKind;
  readonly terminalSandboxed?: boolean;
  readonly terminalStatus?: "running" | "exited";
  readonly cwd?: string;
}

export interface HandoffNotice {
  readonly threadId: string;
  readonly profileId: string;
  readonly reason: string;
  readonly url: string;
  readonly requestedAt?: number;
}

/** Everything that is not the conversation itself: shared catalogs, the workbench, overlays. */
interface AppBaseSlice {
  readonly config: AppConfig | null;
  readonly threads: readonly ThreadRecord[];
  readonly activeThreadId: string | null;
  readonly partners: readonly PartnerConfig[];
  readonly partnerJobs: readonly PartnerJobRecord[];
  readonly models: readonly ModelSummary[];
  readonly browserProfiles: readonly BrowserProfileConfig[];
  readonly browserState: BrowserLiveState;
  readonly activeBrowserProfileId: string;
  readonly pendingApprovals: readonly ApprovalRecord[];
  readonly handoffNotice: HandoffNotice | null;
  /** One pending handoff card per identity, so a second thread/profile never overwrites the first. */
  readonly handoffNotices: Readonly<Record<string, HandoffNotice>>;
  readonly unreadInboxCount: number;
  readonly activeGoalCount: number;
  readonly activeRunningTaskCount: number;
  readonly goals: readonly GoalRecord[];
  readonly workbenchOpen: boolean;
  readonly workbenchTabs: readonly WorkbenchTabItem[];
  readonly activeWorkbenchTabId: string | null;
  readonly workbenchByThread: Readonly<Record<string, ThreadWorkbenchSnapshot<WorkbenchTabItem>>>;
  readonly commandOpen: boolean;

  setActiveThread(threadId: string): Promise<void>;
  setWorkbenchOpen(open: boolean, tab?: WorkbenchTabId): void;
  setActiveWorkbenchTab(tabId: string): void;
  openBrowserTab(profileId?: string, url?: string): Promise<WorkbenchTabItem>;
  openTerminalTab(cwd: string, title?: string): Promise<WorkbenchTabItem | null>;
  restartTerminalTab(tabId: string): Promise<void>;
  openUtilityTab(kind: "files" | "changes" | "live"): void;
  updateBrowserTabProfile(tabId: string, profileId: string): void;
  closeWorkbenchTab(tabId: string): Promise<void>;
  setActiveBrowserProfile(profileId: string): void;
  setCommandOpen(open: boolean): void;
  bootstrap(): Promise<void>;
  /** Reloads only the model catalog: what a provider key, a custom provider or an enabled model changed. */
  refreshModels(): Promise<void>;
  /** Bumped each time the main process says a domain changed; a page showing it reads it anew. */
  readonly domainVersions: Readonly<Record<Domain, number>>;
  handleDomainChanged(domain: Domain): void;
  /** Reloads only the browser identities: what an identity edit or deletion changed. */
  refreshBrowserProfiles(): Promise<void>;
  /** Reloads only the partner roster: what a partner save or removal changed. */
  refreshPartners(): Promise<void>;
  refreshSidebarCounts(): Promise<void>;
  resolveApproval(
    approvalId: string,
    decision: "approved" | "denied",
    note?: string,
    alwaysAllowTool?: boolean,
    allowSameSite?: boolean,
  ): Promise<void>;
  handleBrowserState(state: BrowserLiveState): void;
  handleTerminalEvent(event: TerminalEvent): void;
  updateConfig(patch: Partial<AppConfig>): Promise<void>;
}

export type AppState = AppBaseSlice & ChatSlice & SettingsSlice & ResourceSlice & NotificationSlice & LightAppsSlice & ProposalSlice;

function applyDocumentTheme(theme: AppConfig["theme"]): void {
  const prefersDark = window.matchMedia("(prefers-color-scheme: dark)").matches;
  const resolved = theme === "system" ? (prefersDark ? "dark" : "light") : theme;
  document.documentElement.dataset.theme = resolved;
  document.documentElement.classList.toggle("dark", resolved === "dark");
  document.documentElement.classList.toggle("light", resolved === "light");
}

const UTILITY_TAB_TITLES: Readonly<Record<"files" | "changes" | "live", string>> = {
  files: "文件",
  changes: "Git 变更",
  live: "伙伴任务",
};
const utilityTabTitle = (kind: "files" | "changes" | "live"): string => UTILITY_TAB_TITLES[kind];

/** True when the thread has a running/queued partner job, which also sets `thread.state === "active"`. */
function hasLivePartnerJob(jobs: readonly PartnerJobRecord[], threadId: string): boolean {
  return jobs.some((job) => job.parentThreadId === threadId && (job.status === "running" || job.status === "queued"));
}

const createBaseSlice: StateCreator<AppState, [], [], AppBaseSlice> = (set, get) => ({
  config: null,
  threads: [],
  activeThreadId: null,
  partners: [],
  partnerJobs: [],
  models: [],
  browserProfiles: [],
  browserState: { activeTabId: null, activeProfileId: null, url: "", title: "", overlaySnapshotUrl: null, tabs: {}, agentStatus: { mode: "idle", tabId: null, actionLabel: null, reason: null } },
  activeBrowserProfileId: "default",
  pendingApprovals: [],
  handoffNotice: null,
  handoffNotices: {},
  unreadInboxCount: 0,
  activeGoalCount: 0,
  activeRunningTaskCount: 0,
  goals: [],
  domainVersions: { goals: 0, rhythms: 0, inbox: 0, partners: 0, extensions: 0, memory: 0, apps: 0 },
  workbenchOpen: false,
  workbenchTabs: [],
  activeWorkbenchTabId: null,
  workbenchByThread: {},
  commandOpen: false,

  setActiveThread: (threadId) => {
    rememberActiveThread(threadId);
    // A lit outcome light (执行完毕/失败) means "come look"; opening the conversation is the look,
    // so the light goes out the moment the person is in — it never pulses at what they already read.
    set((s) => ({
      activeThreadId: threadId,
      page: "chat",
      ...switchThreadWorkbench(s, threadId),
      turnOutcomeByThread: { ...s.turnOutcomeByThread, [threadId]: undefined },
    }));
    // The same look settles what only asked to be looked at: results left while the person was away.
    void get().markThreadSeen(threadId);
    const wasStreaming = get().streamingByThread[threadId] === true;
    return get().loadThreadHistory(threadId, !wasStreaming).finally(() => {
      const s = get();
      const thread = s.threads.find((t) => t.id === threadId);
      if (thread?.state === "active" && !s.streamingByThread[threadId] && !hasLivePartnerJob(s.partnerJobs, threadId))
        set((cur) => ({ streamingByThread: { ...cur.streamingByThread, [threadId]: true } }));
    });
  },

  setWorkbenchOpen: (open, tab) => {
    if (!open) {
      set({ workbenchOpen: false });
      return;
    }
    const state = get();
    if (tab === "files" || tab === "changes" || tab === "live") {
      get().openUtilityTab(tab);
      return;
    }
    if (tab === "browser") {
      const existingBrowser = state.workbenchTabs.find((t) => t.kind === "browser");
      if (existingBrowser) {
        set({ workbenchOpen: true, activeWorkbenchTabId: existingBrowser.id });
        return;
      }
      void get().openBrowserTab(state.activeBrowserProfileId);
      return;
    }
    // Bare expand never auto-opens a surface: with no tabs yet, the Workbench
    // shows its launcher so the user picks terminal / browser / utility panels.
    set({
      workbenchOpen: true,
      activeWorkbenchTabId: state.activeWorkbenchTabId ?? state.workbenchTabs[0]?.id ?? null,
    });
  },

  setActiveWorkbenchTab: (tabId) => {
    const found = get().workbenchTabs.find((t) => t.id === tabId);
    if (!found) return;
    set({
      activeWorkbenchTabId: found.id,
      activeBrowserProfileId: found.profileId ?? get().activeBrowserProfileId,
    });
    if (found.kind === "browser") {
      void getJinnApi()?.browser.setActiveTab(found.id).catch(() => undefined);
    }
  },

  async openBrowserTab(profileId, url) {
    const state = get();
    const resolvedProfileId =
      profileId ??
      state.activeBrowserProfileId ??
      state.browserProfiles[0]?.id ??
      "default";
    const profile = state.browserProfiles.find((p) => p.id === resolvedProfileId);
    const id = `tab-browser-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const nextTab: WorkbenchTabItem = { id, kind: "browser", title: profile?.name ?? "浏览器", profileId: resolvedProfileId };
    set((s) => ({ workbenchOpen: true, activeBrowserProfileId: resolvedProfileId, workbenchTabs: [...s.workbenchTabs, nextTab], activeWorkbenchTabId: id }));
    if (url) {
      try {
        await getJinnApi()?.browser.openTab(id, resolvedProfileId, url, state.activeThreadId ?? undefined);
      } catch (error) {
        toast.error(error instanceof Error ? error.message : "网页没有打开，请检查网址后重试；标签页还在。");
      }
    }
    return nextTab;
  },

  async openTerminalTab(cwd, title) {
    const api = getJinnApi();
    if (!api) return null;
    const session = await api.terminal.create({ cwd, title });
    const id = `tab-term-${session.id}`;
    const nextTab: WorkbenchTabItem = {
      id, kind: "terminal", title: session.title, terminalSessionId: session.id,
      terminalOwner: session.owner, terminalSandboxed: session.sandboxed, terminalStatus: session.status, cwd: session.cwd,
    };
    set((s) => ({ workbenchOpen: true, workbenchTabs: [...s.workbenchTabs, nextTab], activeWorkbenchTabId: id }));
    return nextTab;
  },

  async restartTerminalTab(tabId) {
    const api = getJinnApi();
    const existing = get().workbenchTabs.find((t) => t.id === tabId);
    if (!api || !existing || existing.kind !== "terminal" || !existing.cwd) return;
    if (existing.terminalSessionId) await api.terminal.close(existing.terminalSessionId).catch(() => undefined);
    let session;
    try {
      session = await api.terminal.create({ cwd: existing.cwd, title: existing.title });
    } catch (err) {
      toast.error(err instanceof Error ? `${err.message}（可重新绑定工作目录后再试）` : "终端重启失败，请重试。");
      return;
    }
    set((s) => ({
      workbenchTabs: s.workbenchTabs.map((t) =>
        t.id === tabId
          ? { ...t, terminalSessionId: session.id, title: session.title, terminalOwner: session.owner, terminalSandboxed: session.sandboxed, terminalStatus: "running" }
          : t,
      ),
    }));
  },

  openUtilityTab: (kind) => {
    const existing = get().workbenchTabs.find((t) => t.kind === kind);
    if (existing) { set({ workbenchOpen: true, activeWorkbenchTabId: existing.id }); return; }
    const id = `tab-${kind}`;
    const nextTab: WorkbenchTabItem = { id, kind, title: utilityTabTitle(kind) };
    set((s) => ({ workbenchOpen: true, workbenchTabs: [...s.workbenchTabs, nextTab], activeWorkbenchTabId: id }));
  },

  updateBrowserTabProfile: (tabId, profileId) => {
    const profile = get().browserProfiles.find((p) => p.id === profileId);
    set((s) => ({
      activeBrowserProfileId: profileId,
      workbenchTabs: s.workbenchTabs.map((t) => (t.id === tabId ? { ...t, profileId, title: profile?.name ?? t.title } : t)),
    }));
  },

  async closeWorkbenchTab(tabId) {
    const api = getJinnApi();
    const initial = get().workbenchTabs.find((t) => t.id === tabId);
    if (!initial) return;
    if (initial.kind === "browser") closingBrowserTabIds.add(initial.id);
    set((s) => removeWorkbenchTab(s.workbenchTabs, s.activeWorkbenchTabId, tabId));
    try {
      if (initial.kind === "browser") {
        await api?.browser.closeTab(initial.id).catch(() => undefined);
      } else if (initial.kind === "terminal" && initial.terminalSessionId) {
        await api?.terminal.close(initial.terminalSessionId).catch(() => undefined);
      }
    } finally {
      closingBrowserTabIds.delete(initial.id);
    }
  },

  setActiveBrowserProfile: (profileId) => set({ activeBrowserProfileId: profileId }),

  setCommandOpen: (open) => {
    if (get().commandOpen === open) return;
    set({ commandOpen: open });
  },

  async bootstrap() {
    if (bootstrapInFlight) return bootstrapInFlight;
    const api = getJinnApi();
    if (!api) return;
    const run = (async (): Promise<void> => {
      try {
        const [
          config, threads, partners, partnerJobs, models, browserProfiles,
          identitySnapshot, pendingApprovals, unreadInbox, goals, toolMeta, liveTerminals, liveBrowser,
        ] = await Promise.all([
          api.settings.getConfig(), api.chat.listThreads(), api.partners.list(), api.partners.listJobs(),
          api.settings.listModels(), api.browser.listProfiles(),
          typeof api.browser?.getIdentitySnapshot === "function" ? api.browser.getIdentitySnapshot().catch(() => null) : Promise.resolve(null),
          api.approvals.listPending(), api.inbox.list("unread"), api.goals.listGoals(),
          typeof api.settings?.listToolMetadata === "function" ? api.settings.listToolMetadata().catch(() => []) : Promise.resolve([]),
          typeof api.terminal?.list === "function" ? api.terminal.list().catch(() => []) : Promise.resolve([]),
          typeof api.browser?.getLiveState === "function" ? api.browser.getLiveState().catch(() => null) : Promise.resolve(null),
        ]);
        setDynamicToolLabels(toolMeta);
        applyDocumentTheme(config.theme);
        let activeThreadId = pickLaunchThread(threads, get().activeThreadId);
        let nextThreads = threads;
        if (!activeThreadId) {
          const created = await api.chat.createThread({ partnerId: "boss", title: "新对话" });
          activeThreadId = created.id;
          nextThreads = [created];
        }
        rememberActiveThread(activeThreadId);
        const existingTabs = get().workbenchTabs;
        const termTabs: WorkbenchTabItem[] = liveTerminals
          .filter((sess) => !existingTabs.some((t) => t.terminalSessionId === sess.id))
          .map((sess) => ({
            id: `tab-term-${sess.id}`, kind: "terminal", title: sess.title, terminalSessionId: sess.id,
            terminalOwner: sess.owner, terminalSandboxed: sess.sandboxed, terminalStatus: sess.status, cwd: sess.cwd,
          }));
        set({
          config, threads: nextThreads, activeThreadId, partners, partnerJobs, models, browserProfiles,
          activeBrowserProfileId:
            browserProfiles.find((p) => p.id === identitySnapshot?.defaultProfileId)?.id ??
            browserProfiles[0]?.id ?? "default",
          pendingApprovals,
          unreadInboxCount: unreadInbox.length,
          activeGoalCount: goals.filter((g) => g.status === "active").length,
          goals,
          ...(termTabs.length > 0 ? { workbenchTabs: [...existingTabs, ...termTabs] } : {}),
        });
        if (liveBrowser) get().handleBrowserState(liveBrowser);
        void get().refreshLightApps(true);
        if (activeThreadId) await get().loadThreadHistory(activeThreadId, true);
        const activeStreaming = Object.fromEntries(
          nextThreads
            .filter((t) => t.state === "active" && !hasLivePartnerJob(partnerJobs, t.id))
            .map((t) => [t.id, true]),
        );
        if (Object.keys(activeStreaming).length > 0) set((s) => ({ streamingByThread: { ...s.streamingByThread, ...activeStreaming } }));
      } catch (err) {
        toast.error(err instanceof Error ? `启动加载失败：${err.message}；本地数据完好，可刷新重试。` : "启动加载失败，请刷新重试；本地数据完好。");
      }
    })();
    bootstrapInFlight = run;
    try { await run; } finally { if (bootstrapInFlight === run) bootstrapInFlight = null; }
  },

  handleDomainChanged: (domain) => {
    set((state) => ({ domainVersions: { ...state.domainVersions, [domain]: (state.domainVersions[domain] ?? 0) + 1 } }));
    const kinds: Readonly<Record<Domain, readonly ResourceKind[]>> = { goals: ["goal", "task", "artifact"], rhythms: ["rhythm"], inbox: ["inbox"], partners: ["partner", "job", "artifact"], extensions: ["extension", "mcp", "skill"], memory: ["memory", "note"], apps: ["app"] };
    get().invalidateResources(kinds[domain]);
    if (domain === "goals" || domain === "inbox" || domain === "partners") void get().refreshSidebarCounts();
    if (domain === "partners") void get().refreshPartners();
    if (domain === "apps") void get().refreshLightApps(true);
    if (domain === "extensions") {
      const api = getJinnApi();
      if (api && typeof api.settings.listToolMetadata === "function") {
        void api.settings.listToolMetadata().then(setDynamicToolLabels).catch(() => undefined);
      }
    }
  },

  async refreshModels() {
    const api = getJinnApi();
    if (!api) return;
    get().invalidateResources(["provider", "model"]);
    set({ models: await api.settings.listModels() });
  },

  async refreshBrowserProfiles() {
    const api = getJinnApi();
    if (!api) return;
    const [browserProfiles, identitySnapshot] = await Promise.all([
      api.browser.listProfiles(),
      typeof api.browser.getIdentitySnapshot === "function"
        ? api.browser.getIdentitySnapshot().catch(() => null)
        : Promise.resolve(null),
    ]);
    set({
      browserProfiles,
      // Follow persisted `defaultProfileId` when updated in Settings, or keep valid roster selection.
      activeBrowserProfileId:
        browserProfiles.find((p) => p.id === identitySnapshot?.defaultProfileId)?.id ??
        browserProfiles.find((p) => p.id === get().activeBrowserProfileId)?.id ??
        browserProfiles[0]?.id ??
        "default",
    });
  },

  async refreshPartners() {
    const api = getJinnApi();
    if (!api) return;
    set({ partners: await api.partners.list() });
  },

  async refreshSidebarCounts() {
    const api = getJinnApi();
    if (!api) return;
    const [threads, pendingApprovals, unreadInbox, goals, partnerJobs, runningTasksPage] = await Promise.all([
      api.chat.listThreads(),
      api.approvals.listPending(),
      api.inbox.list("unread"),
      api.goals.listGoals(),
      api.partners.listJobs(),
      typeof api.goals.pageTasks === "function"
        ? api.goals.pageTasks({ status: "running", limit: 1 }).catch(() => null)
        : Promise.resolve(null),
    ]);
    set({
      threads,
      pendingApprovals,
      unreadInboxCount: unreadInbox.length,
      activeGoalCount: goals.filter((g) => g.status === "active").length,
      activeRunningTaskCount: runningTasksPage?.total ?? get().activeRunningTaskCount,
      goals,
      partnerJobs,
    });
  },

  resolveApproval: async (approvalId, decision, note, alwaysAllowTool, allowSameSite) => {
    const api = getJinnApi();
    if (!api) return;
    const resolution = await api.approvals.resolve(approvalId, decision, note, alwaysAllowTool, allowSameSite);
    if (alwaysAllowTool && !resolution.toolGrantApplied) {
      // The decision stands; the standing permission did not. Say so instead of asking again silently.
      toast.warning("这次操作已批准，但这个工具不能被设为「总是允许」（它被声明为破坏性操作，或服务配置已变化）；下次仍会询问。");
    }
    const pendingApprovals = await api.approvals.listPending();
    set({ pendingApprovals });
  },

  handleBrowserState: (browserState) =>
    set((s) => {
      if (
        browserState.lastDownload &&
        browserState.lastDownload.at !== s.browserState.lastDownload?.at
      ) {
        toast.info(`已保存文件：${browserState.lastDownload.fileName}`, {
          description: browserState.lastDownload.savePath,
        });
      }
      if (
        browserState.lastAutoBoundSite &&
        browserState.lastAutoBoundSite.at !== s.browserState.lastAutoBoundSite?.at
      ) {
        const bound = browserState.lastAutoBoundSite;
        toast.info(`已记住 ${bound.domain} → ${bound.profileName}`, {
          description: "下次打开会自动使用该身份保留登录态，可在「设置 → 浏览器身份」修改。",
          action: {
            label: "撤销",
            onClick: () => {
              void getJinnApi()?.browser.deleteSite(bound.siteId).then(() => {
                toast.success(`已撤销 ${bound.domain} 的自动身份绑定`);
              });
            },
          },
        });
      }
      const workbenchByThread = syncBackgroundBrowserTabs(
        s.workbenchByThread, s.activeThreadId, browserState, closingBrowserTabIds, s.browserState.activeTabId,
        (tab): WorkbenchTabItem => ({ ...tab, kind: "browser" }),
      );
      const claimedTabIds = collectClaimedTabIds(workbenchByThread, s.activeThreadId);
      const autoOpen = s.page === "chat" && !s.workbenchOpen && shouldAutoOpenWorkbenchForBrowser(s.browserState, browserState, claimedTabIds, s.activeThreadId);
      const knownLiveTabIds = new Set(knownLiveBrowserTabIds);
      for (const tabId of Object.keys(browserState.tabs ?? {})) knownLiveTabIds.add(tabId);
      knownLiveBrowserTabIds = knownLiveTabIds;
      const { workbenchTabs, activeWorkbenchTabId } = reconcileWorkbenchBrowserTabs({
        currentTabs: s.workbenchTabs,
        currentActiveTabId: s.activeWorkbenchTabId,
        priorBrowserActiveTabId: s.browserState.activeTabId,
        workbenchOpen: s.workbenchOpen || autoOpen,
        browserState,
        browserProfiles: s.browserProfiles,
        closingTabIds: closingBrowserTabIds,
        claimedTabIds,
        knownLiveTabIds,
        makeBrowserTab: (t) => ({ ...t, kind: "browser" as const }),
      });
      const handoffCleared =
        s.handoffNotice !== null &&
        browserState.agentStatus?.mode !== "handoff" &&
        s.browserState.agentStatus?.mode === "handoff";
      let handoffNotices = s.handoffNotices;
      let handoffNotice = s.handoffNotice;
      if (browserState.pendingHandoffProfiles) {
        const pending = new Set(browserState.pendingHandoffProfiles);
        const next: Record<string, HandoffNotice> = {};
        for (const [profileId, notice] of Object.entries(handoffNotices)) {
          if (pending.has(profileId)) next[profileId] = notice;
        }
        if (Object.keys(next).length !== Object.keys(handoffNotices).length) {
          handoffNotices = next;
          handoffNotice = handoffNotice && pending.has(handoffNotice.profileId)
            ? handoffNotice
            : Object.values(next)[0] ?? null;
        }
      } else if (handoffCleared) {
        handoffNotices = {};
        handoffNotice = null;
      }
      return {
        browserState,
        workbenchTabs,
        activeWorkbenchTabId,
        handoffNotices,
        handoffNotice,
        ...(workbenchByThread !== s.workbenchByThread ? { workbenchByThread } : {}),
        ...(autoOpen ? { workbenchOpen: true } : {}),
      };
    }),

  handleTerminalEvent: (event) =>
    set((s) => {
      const patch = reduceTerminalWorkbenchEvent(s, event, (t) => ({ ...t, kind: "terminal" as const }));
      return patch ?? s;
    }),

  updateConfig: async (patch) => {
    const api = getJinnApi();
    if (!api) return;
    const updated = await api.settings.updateConfig(patch);
    applyDocumentTheme(updated.theme);
    set({ config: updated });
  },
});

/** The conversation (chat slice), navigation (settings slice) and everything around them share one store. */
export const useAppStore = create<AppState>()((...a) => ({
  ...createBaseSlice(...a),
  ...createChatSlice(...a),
  ...createSettingsSlice(...a),
  ...createResourceSlice(...a),
  ...createNotificationSlice(...a),
  ...createLightAppsSlice(...a),
  ...createProposalSlice(...a),
}));
