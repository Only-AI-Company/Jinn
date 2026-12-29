import { useEffect, useRef } from "react";
import { toast } from "sonner";
import type { InboxItemRecord, InboxItemStatus } from "@shared/domain";
import { parseResourceRef } from "@shared/resourceRefs";
import { getJinnApi } from "@/lib/bridge";
import { useAppStore } from "@/store/useAppStore";

interface InboxCitationOptions {
  /** The listing as currently rendered (already window-limited by storage). */
  readonly items: readonly InboxItemRecord[];
  readonly loading: boolean;
  readonly statusFilter: "all" | InboxItemStatus;
  readonly setStatusFilter: (filter: "all" | InboxItemStatus) => void;
  readonly setItems: (update: (current: readonly InboxItemRecord[]) => readonly InboxItemRecord[]) => void;
  /** Keeps a fetched older item pinned across the filter-triggered page reload. */
  readonly pinItem?: (item: InboxItemRecord) => void;
  readonly setHighlightId: (id: string | null) => void;
  readonly clearResourceFocus: () => void;
}

/**
 * Review recheck #5: routes a citation click to its row. Brings the row into view even when the
 * current tab would hide it; an item beyond the listing window is FETCHED BY ID and pinned — a
 * real hit never degrades into "not found". Read-only: no status change, no side effects.
 * A `disposed` flag and a nonce guard prevent a stale async read from clobbering a newer focus.
 */
export function useInboxCitation({
  items,
  loading,
  statusFilter,
  setStatusFilter,
  setItems,
  setHighlightId,
  clearResourceFocus,
  pinItem,
}: InboxCitationOptions): void {
  const handledNonce = useRef(0);
  const mountedRef = useRef(true);
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const statusFilterRef = useRef(statusFilter);
  statusFilterRef.current = statusFilter;
  const focus = useAppStore((s) => s.resourceFocus);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!focus || focus.page !== "inbox" || loading) return;
    const { nonce, ref: rawRef } = focus;
    if (handledNonce.current === nonce) return;
    const ref = parseResourceRef(rawRef);
    if (ref?.kind !== "inbox") return;

    handledNonce.current = nonce;

    const clearIfCurrent = (): void => {
      if (useAppStore.getState().resourceFocus?.nonce === nonce) {
        clearResourceFocus();
      }
    };

    const reveal = (item: InboxItemRecord): void => {
      setHighlightId(item.id);
      // Double rAF: the first lets React commit any pending setItems, the second scrolls the
      // newly rendered row into view. A single rAF can fire before the row exists in the DOM.
      window.requestAnimationFrame(() => {
        window.requestAnimationFrame(() => {
          document
            .querySelector(`[data-resource-ref="inbox:${CSS.escape(item.id)}"]`)
            ?.scrollIntoView({ block: "center", behavior: "smooth" });
        });
      });
      clearIfCurrent();
    };

    const item = itemsRef.current.find((entry) => entry.id === ref.target);
    if (item) {
      if (statusFilterRef.current !== "all" && item.status !== statusFilterRef.current) setStatusFilter("all");
      reveal(item);
      return;
    }

    // Beyond the listing window: fetch by id and pin. The canonical read path — no status change.
    const api = getJinnApi();
    if (!api) {
      clearIfCurrent();
      return;
    }
    void api.inbox
      .readItem(ref.target)
      .then((fetched) => {
        if (!mountedRef.current || handledNonce.current !== nonce) return;
        if (!fetched) {
          toast.info("这个条目已经不存在了；引用本身没有改动。");
          clearIfCurrent();
          return;
        }
        pinItem?.(fetched);
        setItems((current) => (current.some((entry) => entry.id === fetched.id) ? current : [fetched, ...current]));
        setStatusFilter("all");
        reveal(fetched);
      })
      .catch(() => {
        if (!mountedRef.current || handledNonce.current !== nonce) return;
        toast.info("暂时读不到这个条目；可以稍后重试。引用本身没有改动。");
        clearIfCurrent();
      });
  }, [focus, loading, setStatusFilter, setItems, setHighlightId, clearResourceFocus, pinItem]);
}
