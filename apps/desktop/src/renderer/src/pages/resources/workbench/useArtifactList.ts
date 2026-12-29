import { useCallback, useEffect, useRef, useState } from "react";
import type { ArtifactRecord } from "@shared/domain";
import type { CursorPage } from "@shared/pagination";
import { getJinnApi } from "@/lib/bridge";
import { ipcErrorMessage } from "@/lib/ipcError";
import { emptyPagedList, failInto, pageInto, type PagedListState } from "./listState";

/**
 * The artifact side of the workbench: the same server search + keyset pagination the library page
 * has always used, moved behind the workbench's shared list state. One overtaken read is dropped,
 * never written over a newer one.
 */
export interface ArtifactList {
  readonly state: PagedListState<ArtifactRecord>;
  reload(quiet?: boolean): Promise<void>;
  loadMore(): Promise<void>;
}

export function useArtifactList(goalId: string | null, search: string, refreshKey = 0, enabled = true): ArtifactList {
  const [state, setState] = useState<PagedListState<ArtifactRecord>>(() => emptyPagedList());
  const key = `${goalId ?? ""}|${search}|${refreshKey}|${enabled ? 1 : 0}`;
  const reading = useRef(0);
  const stateRef = useRef(state);
  stateRef.current = state;
  const scopeRef = useRef({ goalId, search });
  scopeRef.current = { goalId, search };

  const read = useCallback(async (options: { readonly reset: boolean; readonly quiet?: boolean; readonly cursor?: string | null }): Promise<void> => {
    const api = getJinnApi();
    const mine = ++reading.current;
    if (!api) {
      setState((prev) => failInto(prev, "桌面服务暂不可用。", options.quiet ?? false));
      return;
    }
    setState((prev) => (options.reset && !options.quiet ? { ...prev, loading: true } : options.reset ? prev : { ...prev, loadingMore: true }));
    try {
      const page: CursorPage<ArtifactRecord> = await api.resources.pageArtifacts({
        ...(scopeRef.current.goalId ? { goalId: scopeRef.current.goalId } : {}),
        ...(scopeRef.current.search.trim() ? { search: scopeRef.current.search.trim() } : {}),
        limit: 50,
        cursor: options.reset ? null : (options.cursor ?? null),
      });
      if (mine !== reading.current) return;
      setState((prev) => pageInto(prev, page, options.reset));
    } catch (error) {
      if (mine !== reading.current) return;
      setState((prev) => failInto(prev, `产物读取失败：${ipcErrorMessage(error)}`, options.quiet ?? false));
    }
  }, []);

  useEffect(() => {
    if (!enabled) return;
    void read({ reset: true });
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

  return { state, reload, loadMore };
}
