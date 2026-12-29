import { toast } from "sonner";
import type { StateCreator } from "zustand";
import { parseResourceRef, resourceKindLabel, type ResourceKind, type ResourceRef } from "@shared/resourceRefs";
import type { ResourceSettingsTab, ResourceView } from "@shared/resourceIpc";
import { getJinnApi } from "@/lib/bridge";
import type { AppPageId, AppState } from "./useAppStore";

export interface ResourceFocus {
  readonly ref: string;
  readonly page: AppPageId;
  readonly nonce: number;
}

/** Where a click on something that no longer exists lands, and what it says when it gets there. */
interface MissingLanding {
  readonly notice: string;
  /** The settings section that manages things of this kind, when there is one. */
  readonly settingsTab?: ResourceSettingsTab;
  /** Else the page that holds things of this kind. Neither: stay where the person is. */
  readonly page?: AppPageId;
}

/**
 * A reference whose target is gone still leads somewhere useful, and always says what became of it.
 * Until 2026-12-15 only a removed extension or MCP server was followed (silently); a memory entry
 * that had been retracted, a note that had been deleted, anything else — the click did nothing at all.
 *
 * The reference itself is never rewritten: it stays in the conversation exactly as it was written.
 */
function missingLanding(ref: string, view: ResourceView | undefined): MissingLanding {
  const kind = view?.kind ?? parseResourceRef(ref)?.kind;
  switch (kind) {
    case "extension":
      return { settingsTab: "plugins", notice: "该扩展未安装或已移除；已打开扩展页，可在此重新安装。引用本身没有改动。" };
    case "mcp":
      return { settingsTab: "mcp", notice: "该 MCP 服务已移除；已打开 MCP 服务页，可在此重新添加。引用本身没有改动。" };
    case "skill":
      return { settingsTab: "skills", notice: "该技能已不存在或未加载；已打开技能页。引用本身没有改动。" };
    case "memory":
      return { page: "memory", notice: "这条记忆已不在当前生效列表中；引用本身没有改动。" };
    case "note":
      return { page: "memory", notice: "这条主题笔记已不存在；引用本身没有改动。" };
    case "inbox":
      return { page: "inbox", notice: "这条收件箱条目已不存在；引用本身没有改动。" };
    case "goal":
      return { page: "goals", notice: "这个目标已不存在；已打开目标页。引用本身没有改动。" };
    case "rhythm":
      return { page: "goals", notice: "这条定时任务已不存在；已打开目标页。引用本身没有改动。" };
    case "thread":
      // A conversation that is gone is no destination: opening the conversation page for it would
      // show some other conversation, as if it were the one that was pointed at.
      return { notice: "这段来源对话已不存在；引用本身没有改动。" };
    default:
      return { notice: missingReason(view) };
  }
}

/**
 * What the owning domain said became of it. Where it said nothing, its answer repeats the address —
 * which tells a person nothing — so the kind of thing is named instead.
 */
function missingReason(view: ResourceView | undefined): string {
  if (!view) return "引用指向的对象已不存在；引用本身没有改动。";
  return view.detail && view.detail !== view.target
    ? view.detail
    : `这个${resourceKindLabel(view.kind)}已不存在；引用本身没有改动。`;
}

/**
 * Resolved reference labels, the one-shot focus a click asks a page to reveal, and the two actions
 * that leave the app. Pages never build a reference from a name; they render a chip and this slice
 * decides where it goes.
 */
export interface ResourceSlice {
  readonly resourceViews: Readonly<Record<string, ResourceView>>;
  /** Cached refs marked stale by a domain change; keep showing the last label while re-resolving. */
  readonly staleResourceRefs: Readonly<Record<string, true>>;
  /** Why a reference could not be read, so a chip can say so instead of loading forever. */
  readonly resourceErrors: Readonly<Record<string, string>>;
  readonly resourceFocus: ResourceFocus | null;
  /** Canonical `kind:target` currently open in the in-app file/artifact preview dialog. */
  readonly previewingResourceRef: string | null;
  /** Partner job currently open in the global live runtime drawer (null = closed). */
  readonly viewingJobId: string | null;
  /** Goal scope carried into the Task & Artifact library from a goal card's "view all". */
  readonly resourceLibraryGoalId: string | null;
  /** Exact skill path a cross-page entry asked to open (plugin detail, search result). */
  readonly skillDetailRequest: { readonly path: string; readonly nonce: number } | null;

  resolveResources(refs: readonly string[], cwd?: string | null): Promise<void>;
  focusResource(ref: string, page?: AppPageId): Promise<void>;
  openResourceRef(ref: string, options?: { readonly external?: boolean }): Promise<void>;
  revealResourceRef(ref: string): Promise<void>;
  openResourcePreview(ref: string): void;
  closeResourcePreview(): void;
  openJobRuntime(jobId: string): void;
  closeJobRuntime(): void;
  /** Opens the library for one Goal's tasks/artifacts (null clears the scope). */
  setResourceLibraryGoal(goalId: string | null): void;
  /** Opens one discovered skill's detail by exact path in the settings skills page. */
  openSkillDetail(path: string): void;
  clearSkillDetailRequest(): void;
  invalidateResources(kinds: readonly ResourceKind[]): void;
  clearResourceFocus(): void;
}

const inFlight = new Set<string>();

export const createResourceSlice: StateCreator<AppState, [], [], ResourceSlice> = (set, get) => ({
  resourceViews: {},
  staleResourceRefs: {},
  resourceErrors: {},
  resourceFocus: null,
  previewingResourceRef: null,
  viewingJobId: null,
  resourceLibraryGoalId: null,
  skillDetailRequest: null,

  resolveResources: async (refs, cwd = null) => {
    const api = getJinnApi();
    if (!api) return;
    const wanted = [...new Set(refs)].filter(
      (ref) => (!get().resourceViews[ref] || get().staleResourceRefs[ref] === true) && !inFlight.has(ref) && parseResourceRef(ref) !== null,
    );
    if (wanted.length === 0) return;
    for (const ref of wanted) inFlight.add(ref);
    // A retry starts from "loading", not from the previous failure.
    set((state) => {
      let changed = false;
      const next = { ...state.resourceErrors };
      for (const ref of wanted) {
        if (ref in next) {
          delete next[ref];
          changed = true;
        }
      }
      return changed ? { resourceErrors: next } : state;
    });
    try {
      const views = await api.resources.resolve(wanted, { cwd });
      if (views.length === 0) return;
      // A file label is tied to the workspace it was resolved in. If the person moved to another
      // conversation while this was in flight, the answer belongs to the old scope; drop it so the
      // chip re-resolves (the AppShell invalidation cleared the cached file view).
      const active = get().threads.find((thread) => thread.id === get().activeThreadId);
      const activeCwd = active?.workspacePath ?? null;
      const fresh = views.filter((view) => view.kind !== "file" || cwd === activeCwd);
      if (fresh.length === 0) return;
      set((state) => {
        const nextStale = { ...state.staleResourceRefs };
        for (const view of fresh) delete nextStale[view.ref];
        return {
          resourceViews: {
            ...state.resourceViews,
            ...Object.fromEntries(fresh.map((view) => [view.ref, view])),
          },
          staleResourceRefs: nextStale,
        };
      });
    } catch (error) {
      // A label that cannot be read is not an app error: the chip says so and offers a retry.
      const reason = error instanceof Error ? error.message : "读取失败";
      set((state) => ({
        resourceErrors: {
          ...state.resourceErrors,
          ...Object.fromEntries(wanted.map((ref) => [ref, reason])),
        },
      }));
    } finally {
      for (const ref of wanted) inFlight.delete(ref);
    }
  },

  focusResource: async (ref, page) => {
    const api = getJinnApi();
    if (!api) return;
    const startEpoch = get().navEpoch;
    const startThreadId = get().activeThreadId;
    let view = get().resourceViews[ref];
    if (!view) {
      const active = get().threads.find((thread) => thread.id === get().activeThreadId);
      try {
        const views = await api.resources.resolve([ref], { cwd: active?.workspacePath ?? null });
        view = views.find((entry) => entry.ref === ref);
        if (view) set((state) => ({ resourceViews: { ...state.resourceViews, [ref]: view! } }));
      } catch {
        return;
      }
      // If the person already navigated elsewhere while the lookup was in flight, drop the late jump.
      if (get().navEpoch !== startEpoch || get().activeThreadId !== startThreadId) return;
    }
    if (!view || view.missing) {
      const landing = missingLanding(ref, view);
      // A kind with a section of its own lands there. Otherwise a page the caller asked for wins
      // over the kind's own, and a kind with no destination leaves the person where they are.
      if (landing.settingsTab) get().openSettingsTab(landing.settingsTab);
      else if (page) get().setPage(page);
      else if (landing.page) get().setPage(landing.page);
      toast.info(landing.notice);
      return;
    }

    const destination = view.kind === "skill" ? "settings" : page ?? view.route?.page;
    if (!destination) {
      if (view.action) await get().openResourceRef(ref);
      return;
    }

    if (destination === "chat" && view.route?.threadId) {
      get().setActiveThread(view.route.threadId);
    } else if (destination === "settings") {
      get().openSettingsTab(view.kind === "skill" ? "skills" : view.route?.settingsTab ?? get().settingsTab);
    } else {
      get().setPage(destination);
    }
    set({ resourceFocus: { ref, page: destination, nonce: Date.now() } });
  },

  openResourceRef: async (ref, options) => {
    const api = getJinnApi();
    if (!api) return;
    const parsed = parseResourceRef(ref);
    const previewableKind =
      parsed?.kind === "file" ||
      parsed?.kind === "artifact" ||
      parsed?.kind === "blob" ||
      parsed?.kind === "attachment";
    if (!options?.external && previewableKind && typeof api.resources.preview === "function") {
      set({ previewingResourceRef: ref });
      return;
    }
    const active = get().threads.find((thread) => thread.id === get().activeThreadId);
    try {
      await api.resources.open(ref, { cwd: active?.workspacePath ?? null });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "打开失败，原文件没有改动。");
    }
  },

  openResourcePreview: (ref) => set({ previewingResourceRef: ref }),
  closeResourcePreview: () => set({ previewingResourceRef: null }),
  openJobRuntime: (jobId) => set({ viewingJobId: jobId }),
  closeJobRuntime: () => set({ viewingJobId: null }),
  setResourceLibraryGoal: (goalId) => set({ resourceLibraryGoalId: goalId }),
  openSkillDetail: (path) => {
    get().openSettingsTab("skills");
    set({ skillDetailRequest: { path, nonce: Date.now() } });
  },
  clearSkillDetailRequest: () => set({ skillDetailRequest: null }),

  revealResourceRef: async (ref) => {
    const api = getJinnApi();
    if (!api) return;
    const active = get().threads.find((thread) => thread.id === get().activeThreadId);
    try {
      await api.resources.reveal(ref, { cwd: active?.workspacePath ?? null });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "无法在 Finder 中显示，原文件没有改动。");
    }
  },

  invalidateResources: (kinds) => {
    if (kinds.length === 0) return;
    const wanted = new Set(kinds);
    for (const ref of [...inFlight]) {
      const parsed = parseResourceRef(ref);
      if (parsed && wanted.has(parsed.kind)) inFlight.delete(ref);
    }
    set((state) => {
      let changed = false;
      // Stale-while-revalidate: keep last resolved labels on screen instead of flashing raw UUIDs,
      // except for workspace-relative `file:` refs which may belong to a different cwd after switching.
      const nextViews: Record<string, ResourceView> = { ...state.resourceViews };
      const nextStale: Record<string, true> = { ...state.staleResourceRefs };
      for (const [key] of Object.entries(state.resourceViews)) {
        const ref: ResourceRef | null = parseResourceRef(key);
        if (!ref || !wanted.has(ref.kind)) continue;
        if (ref.kind === "file") {
          delete nextViews[key];
          delete nextStale[key];
          changed = true;
        } else if (!nextStale[key]) {
          nextStale[key] = true;
          changed = true;
        }
      }
      const nextErrors: Record<string, string> = {};
      for (const [key, reason] of Object.entries(state.resourceErrors)) {
        const ref: ResourceRef | null = parseResourceRef(key);
        if (ref && wanted.has(ref.kind)) {
          changed = true;
          continue;
        }
        nextErrors[key] = reason;
      }
      return changed ? { resourceViews: nextViews, staleResourceRefs: nextStale, resourceErrors: nextErrors } : state;
    });
  },

  clearResourceFocus: () => set({ resourceFocus: null }),
});
