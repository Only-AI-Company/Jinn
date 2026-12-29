import type { StateCreator } from "zustand";
import type { NotificationKind, NotificationRecord } from "@shared/notifications";
import { getJinnApi } from "@/lib/bridge";
import type { AppPageId, AppState } from "./useAppStore";

const PAGE_SIZE = 20;
/** Rows that only say "come look": opening the conversation they are about is the look. */
const SEEN_BY_OPENING: readonly NotificationKind[] = ["result_ready"];

export interface DismissAllResult {
  readonly ok: boolean;
  readonly ids: readonly string[];
}

export interface NotificationSlice {
  readonly notifications: readonly NotificationRecord[];
  readonly notificationTotal: number;
  readonly notificationUnread: number;
  readonly notificationLoading: boolean;
  readonly notificationError: string | null;
  readonly notificationOpen: boolean;
  /** Conversations with a result not looked at yet: they keep a light across restarts. */
  readonly resultReadyThreads: readonly string[];

  loadNotifications(reset?: boolean): Promise<void>;
  loadMoreNotifications(): Promise<void>;
  dismissNotification(id: string): Promise<boolean>;
  dismissAllNotifications(): Promise<DismissAllResult>;
  restoreNotifications(ids: readonly string[]): Promise<boolean>;
  openNotification(record: NotificationRecord): Promise<void>;
  /** The person opened the conversation: its results are looked at. */
  markThreadSeen(threadId: string): Promise<void>;
  setNotificationOpen(open: boolean): void;
  handleNotificationChanged(): void;
}

export const createNotificationSlice: StateCreator<AppState, [], [], NotificationSlice> = (set, get) => {
  // A page read that a cleanup overtook must not put the cleaned rows back on screen.
  let readSeq = 0;

  return {
    notifications: [],
    notificationTotal: 0,
    notificationUnread: 0,
    notificationLoading: false,
    notificationError: null,
    notificationOpen: false,
    resultReadyThreads: [],

    loadNotifications: async (reset = true) => {
      const api = getJinnApi();
      if (!api) return;
      const offset = reset ? 0 : get().notifications.length;
      const seq = ++readSeq;
      set({ notificationLoading: true, notificationError: null });
      try {
        // The page is what is shown; the lights read every unread result, past the page too. (A window
        // reopened while the host still runs the interface it was started with cannot ask: no light.)
        const [page, resultReadyThreads] = await Promise.all([
          api.notifications.page(PAGE_SIZE, offset),
          api.notifications.threadsUnread ? api.notifications.threadsUnread(SEEN_BY_OPENING) : [],
        ]);
        if (seq !== readSeq) return;
        set((state) => {
          const items = reset ? page.items : [...state.notifications, ...page.items];
          const unique = new Map(items.map((item) => [item.id, item]));
          return {
            notifications: [...unique.values()],
            notificationTotal: page.total,
            notificationUnread: page.unreadCount,
            notificationLoading: false,
            resultReadyThreads,
          };
        });
      } catch (err) {
        if (seq !== readSeq) return;
        set({
          notificationLoading: false,
          notificationError: err instanceof Error ? err.message : "通知读取失败，请重试。",
        });
      }
    },

    loadMoreNotifications: async () => {
      if (get().notificationLoading) return;
      await get().loadNotifications(false);
    },

    dismissNotification: async (id) => {
      const api = getJinnApi();
      if (!api) return false;
      readSeq += 1;
      const current = get().notifications.find((item) => item.id === id);
      set((state) => ({
        notifications: state.notifications.filter((item) => item.id !== id),
        notificationUnread: current ? Math.max(0, state.notificationUnread - 1) : state.notificationUnread,
        notificationTotal: current ? Math.max(0, state.notificationTotal - 1) : state.notificationTotal,
        notificationLoading: false,
      }));
      try {
        await api.notifications.dismiss(id);
        return true;
      } catch {
        // The next change notice reloads the file; a failed dismiss must not hide a real row.
        get().handleNotificationChanged();
        return false;
      }
    },

    dismissAllNotifications: async () => {
      const api = getJinnApi();
      if (!api) return { ok: false, ids: [] };
      readSeq += 1;
      // Clear what is on screen at once; the server's id list is what an undo puts back, including
      // rows past the loaded page.
      set({ notifications: [], notificationUnread: 0, notificationTotal: 0, notificationLoading: false });
      try {
        const ids = await api.notifications.dismissAll();
        return { ok: true, ids };
      } catch {
        get().handleNotificationChanged();
        return { ok: false, ids: [] };
      }
    },

    restoreNotifications: async (ids) => {
      const api = getJinnApi();
      if (!api || ids.length === 0) return false;
      try {
        await api.notifications.restore(ids);
        await get().loadNotifications(true);
        return true;
      } catch {
        await get().loadNotifications(true);
        return false;
      }
    },

  openNotification: async (record) => {
    set({ notificationOpen: false });
    // A row that waits for the person's word is not "seen" by being looked at: it goes when the
    // word is said, or the thing it asks about is settled. Until 2026-12-26 a click cleared it.
    if (record.kind !== "approval") await get().dismissNotification(record.id);
    if (record.target.ref) {
      await get().focusResource(record.target.ref, record.target.page as AppPageId);
    } else {
      get().setPage(record.target.page as AppPageId);
    }
  },

  markThreadSeen: async (threadId) => {
    const api = getJinnApi();
    if (!api) return;
    try {
      await api.notifications.markSeen(threadId, SEEN_BY_OPENING);
      set({ resultReadyThreads: await api.notifications.threadsUnread(SEEN_BY_OPENING) });
    } catch {
      // The rows stay; the light that reads them only fails to go out.
    }
  },

    setNotificationOpen: (open) => {
      set({ notificationOpen: open });
      if (open) void get().loadNotifications(true);
    },

    handleNotificationChanged: () => {
      void get().loadNotifications(true);
    },
  };
};
