/**
 * One shape for every paged workbench list (task tree roots, board columns, artifacts): the four
 * UI states live in this one record — first load, quiet-refresh failure (stale data stays honest),
 * empty, and keyset "load more".
 */

import type { CursorPage } from "@shared/pagination";

export interface PagedListState<T> {
  readonly items: readonly T[];
  /** Server-side total for the whole filtered set, not the loaded window. */
  readonly total: number;
  readonly nextCursor: string | null;
  readonly hasMore: boolean;
  /** First load in flight; the list keeps whatever it had before. */
  readonly loading: boolean;
  readonly loadingMore: boolean;
  /** True once the first load settled (ok or failed) — the four states branch on it. */
  readonly loaded: boolean;
  readonly error: string | null;
  /** A QUIET refresh failed while data is on screen; the data below must say it is stale. */
  readonly stale: boolean;
}

export function emptyPagedList<T>(): PagedListState<T> {
  return { items: [], total: 0, nextCursor: null, hasMore: false, loading: true, loadingMore: false, loaded: false, error: null, stale: false };
}

/** A settled page becomes list state: a reset replaces, a follow-up page appends deduplicated. */
export function pageInto<T extends { readonly id: string }>(
  previous: PagedListState<T>,
  page: CursorPage<T>,
  reset: boolean,
): PagedListState<T> {
  const items = reset
    ? page.items
    : [...previous.items, ...page.items.filter((item) => !previous.items.some((existing) => existing.id === item.id))];
  return {
    items,
    total: page.total,
    nextCursor: page.nextCursor,
    hasMore: page.hasMore,
    loading: false,
    loadingMore: false,
    loaded: true,
    error: null,
    stale: false,
  };
}

/** A failed read keeps what is on screen; only the explanation and the stale mark change. */
export function failInto<T>(previous: PagedListState<T>, message: string, quiet: boolean): PagedListState<T> {
  return {
    ...previous,
    loading: false,
    loadingMore: false,
    error: message,
    stale: quiet && previous.loaded,
  };
}
