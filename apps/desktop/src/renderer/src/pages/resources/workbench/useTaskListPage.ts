import { useCallback, useEffect, useRef, useState } from "react";
import type { TaskListFilter, TaskListItem } from "@shared/taskIpc";
import { getJinnApi } from "@/lib/bridge";
import { ipcErrorMessage } from "@/lib/ipcError";
import { emptyPagedList, failInto, pageInto, type PagedListState } from "./listState";
import { taskFilterKey } from "./model";

/**
 * One server-paged window of `pageTasks` for the workbench (V2.1 §5.2): a change of filter or an
 * explicit refresh tick resets, "load more" appends the next keyset page, and a quiet reload
 * keeps the rows on screen. The rows arrive with their host-projected `boardBucket` /
 * `childProgress` / `collabSummary` — nothing is inferred here. An overtaken read is dropped on
 * arrival, never written over a newer one.
 */
export interface TaskListPage {
  readonly state: PagedListState<TaskListItem>;
  /** First load or refresh; `quiet` keeps the current rows visible while re-reading. */
  reload(quiet?: boolean): Promise<void>;
  loadMore(): Promise<void>;
  /** Synchronously reorders loaded items in place for zero snap-back during drag-and-drop. */
  reorderLocal(orderedIds: readonly string[]): void;
}

export function useTaskListPage(filter: TaskListFilter, refreshKey = 0, enabled = true): TaskListPage {
  const [state, setState] = useState<PagedListState<TaskListItem>>(() => emptyPagedList());
  const key = `${taskFilterKey(filter)}|${refreshKey}|${enabled ? 1 : 0}`;
  const reading = useRef(0);
  const stateRef = useRef(state);
  stateRef.current = state;
  const filterRef = useRef(filter);
  filterRef.current = filter;

  const read = useCallback(async (options: { readonly reset: boolean; readonly quiet?: boolean; readonly cursor?: string | null }): Promise<void> => {
    const api = getJinnApi();
    const mine = ++reading.current;
    if (!api) {
      setState((prev) => failInto(prev, "桌面服务暂不可用。", options.quiet ?? false));
      return;
    }
    setState((prev) => (options.reset && !options.quiet ? { ...prev, loading: true } : options.reset ? prev : { ...prev, loadingMore: true }));
    try {
      const page = await api.goals.pageTasks({
        ...filterRef.current,
        limit: 50,
        cursor: options.reset ? null : (options.cursor ?? null),
      });
      if (mine !== reading.current) return;
      setState((prev) => pageInto(prev, page, options.reset));
    } catch (error) {
      if (mine !== reading.current) return;
      setState((prev) => failInto(prev, `任务读取失败：${ipcErrorMessage(error)}`, options.quiet ?? false));
    }
  }, []);

  // A filter change or refresh tick is a new question: it resets. Once initial data is loaded,
  // re-reads run quietly so filter clicks or returning from detail never flash a loading state.
  useEffect(() => {
    if (!enabled) return;
    void read({ reset: true, quiet: stateRef.current.loaded });
  }, [key, enabled, read]); // eslint-disable-line react-hooks/exhaustive-deps -- the serialized key IS the dependency

  const reload = useCallback(async (quiet = false): Promise<void> => {
    if (!enabled) return;
    await read({ reset: true, quiet });
  }, [enabled, read]);

  const loadMore = useCallback(async (): Promise<void> => {
    if (!enabled) return;
    const current = stateRef.current;
    if (!current.hasMore || current.loadingMore) return;
    await read({ reset: false, cursor: current.nextCursor });
  }, [enabled, read]);

  const reorderLocal = useCallback((orderedIds: readonly string[]): void => {
    setState((prev) => {
      if (prev.items.length < 2) return prev;
      const byId = new Map(prev.items.map((item) => [item.id, item]));
      const next: TaskListItem[] = [];
      const seen = new Set<string>();
      for (const id of orderedIds) {
        const hit = byId.get(id);
        if (hit && !seen.has(id)) {
          seen.add(id);
          next.push(hit);
        }
      }
      for (const item of prev.items) {
        if (!seen.has(item.id)) next.push(item);
      }
      return { ...prev, items: next };
    });
  }, []);

  return { state, reload, loadMore, reorderLocal };
}
