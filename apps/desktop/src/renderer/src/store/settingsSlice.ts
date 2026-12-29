import type { StateCreator } from "zustand";
import type { AppPageId, AppState, SettingsTabId } from "./useAppStore";

/**
 * Where the app is, and which settings section it shows. Navigation is not conversation state, so
 * it lives in its own slice; the base store keeps everything else.
 */
export interface SettingsSlice {
  readonly page: AppPageId;
  readonly settingsTab: SettingsTabId;
  /** The page Settings was opened from: where its sidebar's back button returns to. */
  readonly pageBeforeSettings: AppPageId;
  /** Monotonic navigation counter so stale async resource resolutions never hijack a newer page. */
  readonly navEpoch: number;

  setPage(page: AppPageId): void;
  setSettingsTab(tab: SettingsTabId): void;
  openSettingsTab(tab: SettingsTabId): void;
}

export const createSettingsSlice: StateCreator<AppState, [], [], SettingsSlice> = (set) => ({
  page: "chat",
  settingsTab: "models",
  pageBeforeSettings: "chat",
  navEpoch: 0,

  setPage: (page) =>
    set((state) => ({
      page,
      navEpoch: state.navEpoch + 1,
      // Settings remembers where it was opened from, so leaving it goes back there.
      pageBeforeSettings: page === "settings" && state.page !== "settings" ? state.page : state.pageBeforeSettings,
    })),
  setSettingsTab: (settingsTab) => set((state) => ({ settingsTab, navEpoch: state.navEpoch + 1 })),
  openSettingsTab: (settingsTab) =>
    set((state) => ({
      settingsTab,
      navEpoch: state.navEpoch + 1,
      pageBeforeSettings: state.page !== "settings" ? state.page : state.pageBeforeSettings,
      page: "settings",
    })),
});
