import { toast } from "sonner";
import type { StateCreator } from "zustand";
import type { LightAppView } from "@shared/lightApps";
import { getJinnApi } from "@/lib/bridge";
import type { AppPageId, AppState, WorkbenchTabItem } from "./useAppStore";

export const LIGHT_APP_TAB_PREFIX = "light-app:";
const PINNED_STORAGE_KEY = "jinn.lightApps.pinned";

export function lightAppTabId(appId: string): string {
  return `${LIGHT_APP_TAB_PREFIX}${appId}`;
}

function readPinnedIds(): readonly string[] {
  try {
    const raw = window.localStorage.getItem(PINNED_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === "string" && id.length > 0) : [];
  } catch {
    return [];
  }
}

function writePinnedIds(ids: readonly string[]): void {
  try {
    window.localStorage.setItem(PINNED_STORAGE_KEY, JSON.stringify(ids));
  } catch {
    // Ignore storage errors in restricted environments
  }
}

export interface LightAppsSlice {
  readonly lightApps: readonly LightAppView[];
  readonly lightAppsLoading: boolean;
  readonly lightAppsError: string | null;
  readonly lightAppBusyId: string | null;
  readonly activeLightAppId: string | null;
  readonly pageBeforeLightApp: AppPageId | null;
  readonly pinnedLightAppIds: readonly string[];

  refreshLightApps(quiet?: boolean): Promise<void>;
  togglePinLightApp(id: string): void;
  setActiveLightAppId(id: string | null): void;
  openLightAppFullscreen(id: string): Promise<void>;
  openLightAppInThread(id: string): Promise<void>;
  stopLightApp(id: string): Promise<void>;
  restartLightApp(id: string): Promise<void>;
  setLightAppAutoStart(id: string, enabled: boolean): Promise<void>;
  uninstallLightApp(id: string): Promise<boolean>;
  handOffLightAppToChat(id: string): Promise<void>;
}

export const createLightAppsSlice: StateCreator<AppState, [], [], LightAppsSlice> = (set, get) => {
  const replaceApp = (next: LightAppView): void => {
    set((state) => ({
      lightApps: state.lightApps.some((item) => item.id === next.id)
        ? state.lightApps.map((item) => (item.id === next.id ? next : item))
        : [...state.lightApps, next],
    }));
  };

  const resolveProfileId = (): string => {
    const state = get();
    return state.activeBrowserProfileId ?? state.browserProfiles[0]?.id ?? "default";
  };

  const ensureRunning = async (id: string): Promise<LightAppView | null> => {
    const api = getJinnApi();
    if (!api?.apps) return null;
    const existing = get().lightApps.find((item) => item.id === id);
    if (existing?.status === "running" && existing.url) return existing;
    if (get().lightAppBusyId) return null;
    set({ lightAppBusyId: id });
    try {
      const next = await api.apps.launch(id);
      replaceApp(next);
      if (!next.url) {
        toast.error(next.errorMessage ?? "这个轻应用没有成功启动。");
        return null;
      }
      return next;
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : String(cause));
      return null;
    } finally {
      set({ lightAppBusyId: null });
    }
  };

  return {
    lightApps: [],
    lightAppsLoading: false,
    lightAppsError: null,
    lightAppBusyId: null,
    activeLightAppId: null,
    pageBeforeLightApp: null,
    pinnedLightAppIds: readPinnedIds(),

    refreshLightApps: async (quiet = false) => {
      const api = getJinnApi();
      if (!api?.apps) {
        set({ lightAppsLoading: false, lightAppsError: "桌面服务暂不可用。" });
        return;
      }
      if (!quiet) set({ lightAppsLoading: true });
      try {
        const list = await api.apps.list();
        set({ lightApps: list, lightAppsError: null });
      } catch (cause) {
        set({ lightAppsError: cause instanceof Error ? cause.message : String(cause) });
      } finally {
        set({ lightAppsLoading: false });
      }
    },

    setLightAppAutoStart: async (id, enabled) => {
      const api = getJinnApi();
      if (!api?.apps) return;
      try { replaceApp(await api.apps.setAutoStart(id, enabled)); }
      catch (error) { toast.error(error instanceof Error ? error.message : String(error)); }
    },

    togglePinLightApp: (id) => {
      const current = get().pinnedLightAppIds;
      const next = current.includes(id) ? current.filter((item) => item !== id) : [...current, id];
      writePinnedIds(next);
      set({ pinnedLightAppIds: next });
    },

    setActiveLightAppId: (id) => {
      set({ activeLightAppId: id });
    },

    openLightAppFullscreen: async (id) => {
      const state = get();
      const prevPage = state.page !== "apps" ? state.page : state.pageBeforeLightApp;
      const running = await ensureRunning(id);
      if (!running?.url) return;
      const tabId = lightAppTabId(id);
      const profileId = resolveProfileId();
      const liveTab = get().browserState.tabs[tabId];
      if (!liveTab || liveTab.url !== running.url) {
        try {
          await getJinnApi()?.browser.openTab(tabId, profileId, running.url);
        } catch (cause) {
          toast.error(cause instanceof Error ? cause.message : "轻应用没有打开，可以重试；其他页面不受影响。");
        }
      }
      set({ page: "apps", activeLightAppId: id, pageBeforeLightApp: prevPage ?? "chat" });
    },

    openLightAppInThread: async (id) => {
      const state = get();
      if (!state.activeThreadId) {
        toast.info("当前没有活跃会话；请先打开或新建一个对话。");
        return;
      }
      const running = await ensureRunning(id);
      if (!running?.url) return;
      const tabId = `tab-lightapp-${state.activeThreadId}-${id}`;
      const profileId = resolveProfileId();
      const existing = get().workbenchTabs.find((tab) => tab.id === tabId);
      if (!existing) {
        const nextTab: WorkbenchTabItem = {
          id: tabId,
          kind: "browser",
          title: running.name,
          profileId,
        };
        set((s) => ({
          page: "chat",
          activeLightAppId: null,
          workbenchOpen: true,
          activeBrowserProfileId: profileId,
          workbenchTabs: [...s.workbenchTabs, nextTab],
          activeWorkbenchTabId: tabId,
        }));
      } else {
        set({
          page: "chat",
          activeLightAppId: null,
          workbenchOpen: true,
          activeBrowserProfileId: existing.profileId ?? profileId,
          activeWorkbenchTabId: tabId,
        });
      }
      const liveTab = get().browserState.tabs[tabId];
      if (!liveTab || liveTab.url !== running.url) {
        try {
          await getJinnApi()?.browser.openTab(tabId, profileId, running.url);
        } catch (cause) {
          toast.error(cause instanceof Error ? cause.message : "轻应用没有打开，可以重试；其他页面不受影响。");
        }
      }
    },

    stopLightApp: async (id) => {
      const api = getJinnApi();
      if (!api?.apps || get().lightAppBusyId) return;
      set({ lightAppBusyId: id });
      try {
        const next = await api.apps.stop(id);
        replaceApp(next);
        await api.browser.closeTab(lightAppTabId(id)).catch(() => undefined);
        const threadTabIds = get().workbenchTabs
          .filter((tab) => tab.kind === "browser" && tab.id.startsWith("tab-lightapp-") && tab.id.endsWith(`-${id}`))
          .map((tab) => tab.id);
        for (const tabId of threadTabIds) {
          await api.browser.closeTab(tabId).catch(() => undefined);
        }
        if (threadTabIds.length > 0) {
          const removed = new Set(threadTabIds);
          set((state) => {
            const remaining = state.workbenchTabs.filter((tab) => !removed.has(tab.id));
            const activeWorkbenchTabId =
              state.activeWorkbenchTabId && remaining.some((tab) => tab.id === state.activeWorkbenchTabId)
                ? state.activeWorkbenchTabId
                : remaining[0]?.id ?? null;
            return { workbenchTabs: remaining, activeWorkbenchTabId };
          });
        }
        if (get().activeLightAppId === id) {
          set({ activeLightAppId: null });
        }
      } catch (cause) {
        toast.error(cause instanceof Error ? cause.message : String(cause));
      } finally {
        set({ lightAppBusyId: null });
      }
    },

    restartLightApp: async (id) => {
      const api = getJinnApi();
      if (!api?.apps || get().lightAppBusyId) return;
      set({ lightAppBusyId: id });
      try {
        const next = await api.apps.restart(id);
        replaceApp(next);
        if (!next.url) {
          toast.error(next.errorMessage ?? "这个轻应用没有成功重启。");
          return;
        }
        if (get().activeLightAppId === id) {
          await api.browser.openTab(lightAppTabId(id), resolveProfileId(), next.url).catch((cause: unknown) => {
            toast.error(cause instanceof Error ? cause.message : "轻应用重新打开失败，请重试。");
          });
        }
        const threadTabs = get().workbenchTabs.filter(
          (tab) => tab.kind === "browser" && tab.id.startsWith("tab-lightapp-") && tab.id.endsWith(`-${id}`),
        );
        for (const tab of threadTabs) {
          await api.browser.openTab(tab.id, tab.profileId ?? resolveProfileId(), next.url).catch((cause: unknown) => {
            toast.error(cause instanceof Error ? cause.message : "轻应用重新打开失败，请重试。");
          });
        }
      } catch (cause) {
        toast.error(cause instanceof Error ? cause.message : String(cause));
      } finally {
        set({ lightAppBusyId: null });
      }
    },

    uninstallLightApp: async (id) => {
      const api = getJinnApi();
      if (!api?.apps || get().lightAppBusyId) return false;
      const app = get().lightApps.find((item) => item.id === id);
      set({ lightAppBusyId: id });
      try {
        await api.apps.uninstall(id, { confirmed: true });
        await api.browser.closeTab(lightAppTabId(id)).catch(() => undefined);
        const threadTabIds = get().workbenchTabs
          .filter((tab) => tab.kind === "browser" && tab.id.startsWith("tab-lightapp-") && tab.id.endsWith(`-${id}`))
          .map((tab) => tab.id);
        for (const tabId of threadTabIds) {
          await api.browser.closeTab(tabId).catch(() => undefined);
        }
        const nextPinned = get().pinnedLightAppIds.filter((item) => item !== id);
        if (nextPinned.length !== get().pinnedLightAppIds.length) writePinnedIds(nextPinned);
        set((state) => {
          const removedTabs = new Set(threadTabIds);
          const remainingTabs = threadTabIds.length > 0
            ? state.workbenchTabs.filter((tab) => !removedTabs.has(tab.id))
            : state.workbenchTabs;
          const activeWorkbenchTabId =
            state.activeWorkbenchTabId && remainingTabs.some((tab) => tab.id === state.activeWorkbenchTabId)
              ? state.activeWorkbenchTabId
              : remainingTabs[0]?.id ?? null;
          return {
            lightApps: state.lightApps.filter((item) => item.id !== id),
            pinnedLightAppIds: nextPinned,
            activeLightAppId: state.activeLightAppId === id ? null : state.activeLightAppId,
            workbenchTabs: remainingTabs,
            activeWorkbenchTabId,
          };
        });
        toast.success(`已卸载轻应用「${app?.name ?? id}」`);
        return true;
      } catch (cause) {
        toast.error(cause instanceof Error ? cause.message : String(cause));
        return false;
      } finally {
        set({ lightAppBusyId: null });
      }
    },

    handOffLightAppToChat: async (id) => {
      const app = get().lightApps.find((item) => item.id === id);
      if (!app) return;
      const prompt = [
        `请查看轻应用「${app.name}」（目录：${app.dirPath}）里的最新状态与数据变化，`,
        "基于当前记录直接推进下一步执行（涉及对外操作先发起审批或接管确认）；若没有待处理变更，请简要列出最关键的 1-2 个待确认事项。",
      ].join("\n");

      const currentThreadId = get().activeThreadId;
      const currentThread = currentThreadId ? get().threads.find((t) => t.id === currentThreadId) : null;
      const existingWorkspaces = currentThread?.workspacePaths ?? (currentThread?.workspacePath ? [currentThread.workspacePath] : []);

      // Reuse the active thread only when it already authorizes this app's directory;
      // never silently expand an unrelated thread's workspace permissions.
      if (currentThreadId && currentThread && existingWorkspaces.includes(app.dirPath)) {
        set({ page: "chat", activeLightAppId: null });
        const existingDraft = get().draftsByThread[currentThreadId] ?? "";
        const nextDraft = existingDraft.trim() ? `${existingDraft.trimEnd()}\n\n${prompt}` : prompt;
        get().setDraft(currentThreadId, nextDraft);
        toast.success(`已把「${app.name}」交办带入当前对话，确认后即可发送。`);
        return;
      }

      set({ activeLightAppId: null });
      try {
        await get().createNewThread({
          partnerId: "boss",
          workspacePath: app.dirPath,
          title: `处理：${app.name}`,
          seedDraft: prompt,
        });
      } catch (cause) {
        toast.error(cause instanceof Error ? cause.message : "新建交办对话失败，请重试。");
      }
    },
  };
};
