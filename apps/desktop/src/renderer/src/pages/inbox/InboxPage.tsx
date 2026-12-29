import { Plus } from "lucide-react";
import { useEffect, useRef, useState, type ReactElement } from "react";
import { toast } from "sonner";
import type { InboxItemRecord, InboxItemStatus, InboxListQuery, InboxPart, InboxStatusCounts, ManagedExtensionInfo } from "@shared/domain";
import type { InboxSourceStatus } from "@shared/hostBridge";
import { buildInboxForwardTurn } from "@shared/inboxForward";
import { formatResourceRef } from "@shared/resourceRefs";
import { ErrorBanner } from "@/components/domains/ErrorBanner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { PageHeader, PageShell } from "@/components/ui/page-layout";
import { SearchInput } from "@/components/ui/search-input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { getJinnApi } from "@/lib/bridge";
import { useAgentName } from "@/lib/useAgentName";
import { useAppStore } from "@/store/useAppStore";
import { consumeInboxView, saveInboxView } from "@/store/viewMemory";
import { useInboxCitation } from "./useInboxCitation";
import { InboxList } from "./InboxList";
import { InboxSourcesSection } from "./InboxSourcesSection";
import { useDomainRevision } from "@/lib/useDomainRevision";

export function InboxPage(): ReactElement {
  const createNewThread = useAppStore((s) => s.createNewThread);
  const sendMessage = useAppStore((s) => s.sendMessage);
  const openSettingsTab = useAppStore((s) => s.openSettingsTab);
  const focusResource = useAppStore((s) => s.focusResource);
  const clearResourceFocus = useAppStore((s) => s.clearResourceFocus);
  const agentName = useAgentName();

  // Returning from another page resumes the filter and any half-typed capture — consumed at most
  // once (review P0's twin), so a stale draft can never come back over newer edits.
  const restoredRef = useRef<ReturnType<typeof consumeInboxView> | null>(null);
  restoredRef.current ??= consumeInboxView();

  const [items, setItems] = useState<readonly InboxItemRecord[]>([]);
  const [statusFilter, setStatusFilter] = useState<"all" | InboxItemStatus>(() => restoredRef.current?.statusFilter ?? "unread");
  const [sources, setSources] = useState<readonly InboxSourceStatus[]>([]);
  const [extensions, setExtensions] = useState<readonly ManagedExtensionInfo[]>([]);
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(new Set());
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [stale, setStale] = useState(false);
  const [query, setQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [sourceFilter, setSourceFilter] = useState<string>("all");
  const [dateFilter, setDateFilter] = useState<"all" | "today" | "7d" | "30d">("all");
  const [counts, setCounts] = useState<InboxStatusCounts>({ unread: 0, processed: 0, archived: 0, all: 0 });
  const [total, setTotal] = useState(0);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);
  // Decorations (sources / owning extensions) fail and reload on their own, never hiding the items.
  const [sourcesError, setSourcesError] = useState<string | null>(null);
  const [sourcesStale, setSourcesStale] = useState(false);
  const [extensionsError, setExtensionsError] = useState<string | null>(null);
  const [extensionsStale, setExtensionsStale] = useState(false);
  const sourcesReading = useRef(0);
  const extensionsReading = useRef(0);
  const itemsRef = useRef<readonly InboxItemRecord[]>([]);
  itemsRef.current = items;
  const pinnedItemRef = useRef<InboxItemRecord | null>(null);
  const [title, setTitle] = useState(() => restoredRef.current?.title ?? "");
  const [body, setBody] = useState(() => restoredRef.current?.body ?? "");
  const [saving, setSaving] = useState(false);
  const [batchBusy, setBatchBusy] = useState(false);
  const [highlightId, setHighlightId] = useState<string | null>(null);
  const scrollRootRef = useRef<HTMLDivElement | null>(null);
  // Rollout rework (design pass): the folded capture opens itself while it holds unsaved content.
  const [captureOpen, setCaptureOpen] = useState(false);
  useEffect(() => {
    if (title.trim() || body.trim()) setCaptureOpen(true);
  }, [title, body]);

  // A read that was overtaken by a newer change is dropped on arrival: otherwise a change landing
  // while the list is being read would leave the page one write behind.
  const reading = useRef(0);
  const delegatingRef = useRef(false);

  const dateBounds = (): { readonly from?: string; readonly to?: string } => {
    if (dateFilter === "all") return {};
    const now = new Date();
    if (dateFilter === "today") {
      const start = new Date(now.getFullYear(), now.getMonth(), now.getDate()).toISOString();
      return { from: start };
    }
    const days = dateFilter === "7d" ? 7 : 30;
    return { from: new Date(now.getTime() - days * 24 * 60 * 60 * 1000).toISOString() };
  };

  const loadSources = async (quiet = false): Promise<void> => {
    const api = getJinnApi();
    if (!api) {
      setSourcesError("桌面服务暂不可用。");
      return;
    }
    const mine = ++sourcesReading.current;
    try {
      const next = await api.inbox.listSources();
      if (mine !== sourcesReading.current) return;
      setSources(next);
      setSourcesError(null);
      setSourcesStale(false);
    } catch (err) {
      if (mine !== sourcesReading.current) return;
      setSourcesError(err instanceof Error ? err.message : String(err));
      setSourcesStale(!quiet || true);
    }
  };

  const loadExtensions = async (): Promise<void> => {
    const api = getJinnApi();
    if (!api) {
      setExtensionsError("桌面服务暂不可用。");
      return;
    }
    const mine = ++extensionsReading.current;
    try {
      const next = await api.settings.listExtensions();
      if (mine !== extensionsReading.current) return;
      setExtensions(next);
      setExtensionsError(null);
      setExtensionsStale(false);
    } catch (err) {
      if (mine !== extensionsReading.current) return;
      setExtensionsError(err instanceof Error ? err.message : String(err));
      setExtensionsStale(true);
    }
  };

  const loadItems = async (options: { readonly reset: boolean; readonly quiet?: boolean; readonly cursor?: string | null }): Promise<boolean> => {
    const api = getJinnApi();
    if (!api) {
      setLoading(false);
      setError("桌面服务暂不可用。");
      return false;
    }
    const mine = ++reading.current;
    if (options.reset && !options.quiet) setLoading(true);
    if (!options.reset) setLoadingMore(true);
    const bounds = dateBounds();
    const search = debouncedQuery.trim() || undefined;
    const baseQuery = {
      ...(sourceFilter !== "all" ? { sourceExtensionId: sourceFilter } : {}),
      ...(search ? { search } : {}),
      ...bounds,
    };
    const pageQuery: InboxListQuery = {
      ...baseQuery,
      ...(statusFilter !== "all" ? { status: statusFilter } : {}),
      limit: 50,
      cursor: options.reset ? null : (options.cursor ?? null),
    };
    try {
      const [pageResult, countResult] = await Promise.allSettled([
        api.inbox.page(pageQuery),
        api.inbox.countByStatus(baseQuery),
      ]);
      if (mine !== reading.current) return false;
      let failure: string | null = null;
      if (pageResult.status === "fulfilled") {
        const page = pageResult.value;
        if (options.reset) {
          const pinned = pinnedItemRef.current;
          const merged = pinned && !page.items.some((item) => item.id === pinned.id) ? [pinned, ...page.items] : page.items;
          setItems(merged);
        } else {
          setItems((current) => {
            const seen = new Set(current.map((item) => item.id));
            return [...current, ...page.items.filter((item) => !seen.has(item.id))];
          });
        }
        setTotal(page.total + (options.reset && pinnedItemRef.current && !page.items.some((item) => item.id === pinnedItemRef.current!.id) ? 1 : 0));
        setNextCursor(page.nextCursor);
        setHasMore(page.hasMore);
        const currentList = options.reset
          ? (pinnedItemRef.current && !page.items.some((item) => item.id === pinnedItemRef.current!.id) ? [pinnedItemRef.current, ...page.items] : page.items)
          : itemsRef.current;
        setSelectedIds((current) => {
          if (current.size === 0) return current;
          const next = new Set(
            [...current].filter((id) => currentList.some((item) => item.id === id && item.status !== "archived")),
          );
          return next.size === current.size ? current : next;
        });
      } else {
        failure = `条目读取失败：${pageResult.reason instanceof Error ? pageResult.reason.message : String(pageResult.reason)}`;
      }
      if (countResult.status === "fulfilled") setCounts(countResult.value);
      else failure = `${failure ? `${failure}；` : ""}计数读取失败：${countResult.reason instanceof Error ? countResult.reason.message : String(countResult.reason)}`;
      if (failure) {
        setError(failure);
        setStale(itemsRef.current.length > 0);
      } else {
        setError(null);
        setStale(false);
      }
      return !failure;
    } finally {
      if (mine === reading.current) {
        setLoading(false);
        setLoadingMore(false);
      }
    }
  };

  const reload = async (quiet = true): Promise<void> => {
    await loadItems({ reset: true, quiet });
  };

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedQuery(query), 200);
    return () => window.clearTimeout(timer);
  }, [query]);

  useEffect(() => {
    void loadSources();
    void loadExtensions();
  }, []);

  useEffect(() => {
    void loadItems({ reset: true, quiet: itemsRef.current.length > 0 && loading === false ? false : false });
    // A filter change starts a fresh list; a query change is debounced above.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [statusFilter, sourceFilter, dateFilter, debouncedQuery]);

  // An item filed, captured or removed anywhere — by the model in a conversation included.
  useDomainRevision(["inbox", "extensions", "rhythms"], async () => {
    await Promise.all([loadItems({ reset: true, quiet: true }), loadSources(true), loadExtensions()]);
  });

  // Review #5: the scroll ratio is recorded continuously while the person scrolls — the unmount
  // cleanup runs after the DOM is gone, so reading the element there always measured 0.
  const savedScrollRatio = useRef(0);
  useEffect(() => {
    const el = scrollRootRef.current;
    if (!el) return;
    const onScroll = (): void => {
      const max = el.scrollHeight - el.clientHeight;
      savedScrollRatio.current = max > 0 ? el.scrollTop / max : 0;
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => el.removeEventListener("scroll", onScroll);
  }, []);

  // Leaving the page keeps the filter, the half-typed capture and the last scroll ratio.
  // Review P0 round 2 (memory page's twin): save on TRUE unmount only. With the state values as
  // dependencies this cleanup also ran when the person typed into the capture form, snapshotting
  // intermediate drafts that a later visit would then restore over newer work.
  const leavingStateRef = useRef({ statusFilter, title, body });
  leavingStateRef.current = { statusFilter, title, body };
  useEffect(
    () => () => {
      const leaving = leavingStateRef.current;
      saveInboxView({
        statusFilter: leaving.statusFilter,
        title: leaving.title,
        body: leaving.body,
        scrollRatio: savedScrollRatio.current,
      });
    },
    [],
  );

  // One-shot: after the first list arrives, put the scroll back to the saved ratio (bounded 0–1).
  const scrollRestoredRef = useRef(false);
  useEffect(() => {
    if (loading || scrollRestoredRef.current) return;
    const saved = restoredRef.current;
    scrollRestoredRef.current = true;
    restoredRef.current = null;
    if (!saved || saved.scrollRatio <= 0) return;
    const el = scrollRootRef.current;
    if (!el) return;
    const max = el.scrollHeight - el.clientHeight;
    if (max > 0) el.scrollTop = Math.min(saved.scrollRatio, 1) * max;
  }, [loading]);

  // A selection belongs to the list it was made on.
  useEffect(() => {
    setSelectedIds(new Set());
  }, [statusFilter]);

  const sourceOf = (item: InboxItemRecord): InboxSourceStatus | undefined =>
    sources.find((source) => source.sourceExtensionId === item.sourceExtensionId);
  const extensionOfItem = (item: InboxItemRecord): ManagedExtensionInfo | undefined => {
    const source = sourceOf(item);
    const extensionId = source?.extensionId ?? item.sourceExtensionId;
    return extensions.find((ext) => ext.id === extensionId || ext.name === extensionId);
  };
  const sourceNameOf = (item: InboxItemRecord): string => {
    if (item.sourceExtensionId === "manual") return "手动录入";
    return sourceOf(item)?.name ?? item.sourceExtensionId;
  };

  // Review recheck #5: a citation click routes to its row; items beyond the listing window are
  // fetched by id and pinned (see `useInboxCitation`).
  useInboxCitation({
    items,
    loading,
    statusFilter,
    setStatusFilter,
    setItems,
    setHighlightId,
    clearResourceFocus,
    pinItem: (item) => {
      pinnedItemRef.current = item;
      setItems((current) => (current.some((entry) => entry.id === item.id) ? current : [item, ...current]));
    },
  });

  useEffect(() => {
    if (!highlightId) return;
    const timer = window.setTimeout(() => setHighlightId(null), 2400);
    return () => window.clearTimeout(timer);
  }, [highlightId]);

  const handleOpenSource = (item: InboxItemRecord): void => {
    const source = sourceOf(item);
    const extensionId = extensionOfItem(item)?.id ?? source?.extensionId ?? item.sourceExtensionId;
    if (extensionId === "manual") {
      openSettingsTab("plugins");
      return;
    }
    void focusResource(formatResourceRef({ kind: "extension", target: extensionId }));
  };

  const handleCapture = async (): Promise<void> => {
    const api = getJinnApi();
    if (!api || (!title.trim() && !body.trim())) return;
    setSaving(true);
    try {
      const trimmedBody = body.trim();
      const parts: InboxPart[] = [];
      if (/^https?:\/\/\S+$/i.test(trimmedBody)) {
        parts.push({ kind: "url", url: trimmedBody, title: title.trim() || trimmedBody });
      } else if (trimmedBody) {
        parts.push({ kind: "text", text: trimmedBody });
      }
      await api.inbox.capture({
        title: title.trim() || trimmedBody.slice(0, 48),
        parts,
      });
      setTitle("");
      setBody("");
      toast.success("已录入收件箱（尚未执行）");
      // Rollout 08: the restored filter of a previous visit may hide fresh unread items ("当前筛选
      // 下暂无条目" right after recording reads as a loss). A new item is unread — land where it shows.
      setStatusFilter((current) => (current === "unread" || current === "all" ? current : "unread"));
      await reload(true);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "录入失败");
    } finally {
      setSaving(false);
    }
  };

  const handleStatusChange = async (
    item: InboxItemRecord,
    nextStatus: InboxItemStatus,
  ): Promise<void> => {
    const api = getJinnApi();
    if (!api) return;
    const prevStatus = item.status;
    try {
      await api.inbox.updateStatus(item.id, nextStatus);
      await reload(true);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "状态更新失败，条目保持原状态，请重试。");
      return;
    }
    toast.success(nextStatus === "archived" ? "已归档" : "状态已更新", {
      action: {
        label: "撤销",
        onClick: () => {
          void api.inbox
            .updateStatus(item.id, prevStatus)
            .then(async () => {
              await reload(true);
            })
            .catch(() => toast.error("撤销失败，条目保持当前状态。"));
        },
      },
    });
  };

  const handleMarkProcessed = async (item: InboxItemRecord): Promise<void> => {
    await handleStatusChange(item, "processed");
  };

  const handleDeleteItem = (item: InboxItemRecord): void => {
    void getJinnApi()
      ?.inbox.deleteItem(item.id)
      .then(async () => {
        toast.success("已彻底删除该收件箱条目");
        await reload(true);
      });
  };

  /**
   * Rollout 08: cites the item into the ACTIVE conversation's composer — the reference text is
   * inserted and nothing else happens. No send, no delegation, no new conversation; with no active
   * conversation the person is told rather than one being made for them.
   */
  const handleCiteToDraft = (item: InboxItemRecord): void => {
    const { activeThreadId, draftsByThread, setDraft: setThreadDraft, addDraftReference } = useAppStore.getState();
    if (!activeThreadId) {
      toast.info("还没有活跃的对话；先到「对话」里选一段对话，再回来引用。条目保持原状。");
      return;
    }
    const ref = formatResourceRef({ kind: "inbox", target: item.id });
    const citation = `{{${ref}}}`;
    const existing = draftsByThread[activeThreadId] ?? "";
    setThreadDraft(activeThreadId, existing.trim() ? `${existing.trimEnd()}\n\n${citation}` : citation);
    addDraftReference(activeThreadId, { text: citation, ref });
    toast.success("引用已放进当前对话的输入框；发送前可以继续编辑。条目状态未改动。");
  };

  /**
   * Hands one batch of items to the main agent as a single turn: what they have in common is the
   * point, and reading them together is what makes one pass enough. Long content stays behind the
   * item id — the model reads it with `inbox_read` only where it needs it.
   */
  const delegateItems = async (targets: readonly InboxItemRecord[]): Promise<void> => {
    const api = getJinnApi();
    if (!api || targets.length === 0 || delegatingRef.current) return;
    const single = targets.length === 1;
    // If a single item is already linked to a thread, jump back into it instead of creating a duplicate (12).
    if (single && targets[0]!.threadId) {
      void focusResource(formatResourceRef({ kind: "thread", target: targets[0]!.threadId }));
      return;
    }
    delegatingRef.current = true;
    // One builder for every forwarding surface: addresses in trusted text, titles and bodies in
    // untrusted blocks. A new inbox source never has to define a citation format of its own.
    const { text, blocks } = buildInboxForwardTurn(targets, { sourceName: sourceNameOf });
    try {
      const thread = await createNewThread({
        title: single ? targets[0]!.title.slice(0, 28) : `批量处理 ${targets.length} 条消息`,
      });
      if (!thread) {
        toast.error("打开对话失败，请稍后重试；条目保持原状态，内容未丢失。");
        return;
      }
      const accepted = await sendMessage(thread.id, text, { untrustedBlocks: blocks });
      if (!accepted) return;
      // Keep the item's open status and bind the thread link (12); completion happens only on explicit closure.
      const settled = await Promise.allSettled(
        targets.map((item) => api.inbox.updateStatus(item.id, item.status, thread.id)),
      );
      const failed = settled.filter((result) => result.status === "rejected").length;
      if (failed > 0) {
        toast.warning(`已交给 ${agentName}，但有 ${failed} 条未能关联对话；列表会按实际状态显示。`);
      } else {
        toast.success(
          single
            ? `已交给 ${agentName} 处理（保留在待办中，办结后可标记已处理）`
            : `已把 ${targets.length} 条交给 ${agentName} 处理（保留在待办中）`,
        );
      }
      setSelectedIds(new Set());
      await reload(true);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "委派失败，条目保持原状态，内容未丢失。");
    } finally {
      delegatingRef.current = false;
    }
  };

  const handleConvertToTask = async (item: InboxItemRecord): Promise<void> => {
    const api = getJinnApi();
    if (!api?.inbox.convertToTask) return;
    try {
      const { task } = await api.inbox.convertToTask({ itemId: item.id });
      await reload(true);
      toast.success(`已转为任务「${task.title}」`, {
        action: {
          label: "查看任务",
          onClick: () => void focusResource(formatResourceRef({ kind: "task", target: task.id })),
        },
      });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "转为任务失败，收件箱条目未改动。");
    }
  };

  const handleDelegateSelected = async (): Promise<void> => {
    const targets = items.filter((item) => selectedIds.has(item.id) && item.status !== "archived");
    if (targets.length === 0) return;
    setBatchBusy(true);
    try {
      await delegateItems(targets);
    } finally {
      setBatchBusy(false);
    }
  };

  const handleBulkStatus = async (nextStatus: InboxItemStatus): Promise<void> => {
    const api = getJinnApi();
    if (!api) return;
    const targets = items.filter(
      (item) => selectedIds.has(item.id) && item.status !== "archived" && item.status !== nextStatus,
    );
    if (targets.length === 0) {
      setSelectedIds(new Set());
      return;
    }
    const previous = targets.map((item) => ({ id: item.id, status: item.status }));
    const settled = await Promise.allSettled(
      targets.map((item) => api.inbox.updateStatus(item.id, nextStatus)),
    );
    const failed = settled.filter((result) => result.status === "rejected").length;
    setSelectedIds(new Set());
    await reload(true);
    if (failed > 0) {
      toast.warning(`有 ${failed} 条没能更新状态；列表会按实际状态显示。`);
      return;
    }
    toast.success(
      nextStatus === "archived" ? `已归档 ${targets.length} 条` : `已把 ${targets.length} 条标为已处理`,
      {
        action: {
          label: "撤销",
          onClick: () => {
            void Promise.allSettled(
              previous.map((entry) => api.inbox.updateStatus(entry.id, entry.status)),
            ).then(async () => {
              await reload(true);
            });
          },
        },
      },
    );
  };

  return (
    <PageShell scrollRef={scrollRootRef}>
      <PageHeader title="收件箱" description="待处理优先；来源渠道与快速录入收在下方，随时展开。" />

        {error && (
          <ErrorBanner
            whatHappened={stale ? `刷新收件箱失败，下面仍是上一次成功读取的条目：${error}` : `加载收件箱失败：${error}`}
            whatToDo="请点击重试，或在「设置 → 外观与目录」检查本地数据目录。"
            whatIsSafe="已录入的条目完好保存在本地，没有被改动或删除。"
            onRetry={() => void loadItems({ reset: true })}
          />
        )}

        <div className="flex flex-wrap items-center gap-2">
          <SearchInput
            wrapperClassName="min-w-48"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onClear={() => setQuery("")}
            placeholder="搜索收件箱标题、正文或编号…"
            aria-label="搜索收件箱"
          />
          <Select value={sourceFilter} onValueChange={setSourceFilter}>
            <SelectTrigger size="sm" aria-label="按来源筛选收件箱" className="h-8.5 w-[150px] rounded-full border-0 bg-surface-recessed px-3 text-xs shadow-none">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">全部来源</SelectItem>
              <SelectItem value="manual">手动录入</SelectItem>
              {sources.map((source) => (
                <SelectItem key={source.id} value={source.id}>
                  {source.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Select value={dateFilter} onValueChange={(value) => setDateFilter(value as "all" | "today" | "7d" | "30d")}>
            <SelectTrigger size="sm" aria-label="按日期筛选收件箱" className="h-8.5 w-[130px] rounded-full border-0 bg-surface-recessed px-3 text-xs shadow-none">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">全部日期</SelectItem>
              <SelectItem value="today">今天</SelectItem>
              <SelectItem value="7d">近 7 天</SelectItem>
              <SelectItem value="30d">近 30 天</SelectItem>
            </SelectContent>
          </Select>
        </div>

        <InboxList
          items={items}
          counts={counts}
          total={total}
          hasMore={hasMore}
          loadingMore={loadingMore}
          onLoadMore={() => void loadItems({ reset: false, cursor: nextCursor })}
          statusFilter={statusFilter}
          onStatusFilterChange={setStatusFilter}
          selectedIds={selectedIds}
          onSelectionChange={setSelectedIds}
          loading={loading}
          batchBusy={batchBusy}
          highlightId={highlightId}
          agentName={agentName}
          sourceNameOf={sourceNameOf}
          extensionOfItem={extensionOfItem}
          onOpenSource={handleOpenSource}
          onDelegate={(item) => void delegateItems([item])}
          onConvertToTask={(item) => void handleConvertToTask(item)}
          onDelegateSelected={() => void handleDelegateSelected()}
          onMarkProcessed={(item) => void handleMarkProcessed(item)}
          onStatusChange={(item, nextStatus) => void handleStatusChange(item, nextStatus)}
          onBulkStatus={(nextStatus) => void handleBulkStatus(nextStatus)}
          onDelete={handleDeleteItem}
          onCiteToDraft={handleCiteToDraft}
        />

        {/* Rollout rework (design pass): sources and quick capture fold BELOW the list — the
            pending items are what this page opens for. Capture opens itself the moment there is
            unsaved content, so typing (or restoring a draft) can never hide the button. */}
        <details
          open={captureOpen}
          onToggle={(event) => setCaptureOpen((event.target as HTMLDetailsElement).open)}
          className="rounded-2xl bg-surface-recessed/70"
        >
          <summary className="flex cursor-pointer select-none items-center justify-between gap-3 rounded-2xl px-4 py-3 text-[13px] font-medium transition-colors hover:bg-black/[0.025] dark:hover:bg-white/[0.03]">
            <span>快速录入</span>
            <span className="text-[11px] font-normal text-muted-foreground">
              {title.trim() || body.trim() ? "有未保存的内容" : "粘贴链接或随手想法"}
            </span>
          </summary>
          <div className="flex flex-col gap-2.5 px-4 pb-4">
            <Input
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              placeholder="标题（可选，如：Twitter SEO 外链案例）"
              className="rounded-xl border-0 bg-background/90 shadow-none"
            />
            <Textarea
              rows={2}
              value={body}
              onChange={(event) => setBody(event.target.value)}
              placeholder="粘贴网址、文章摘录或随手想法..."
              className="rounded-xl border-0 bg-background/90 shadow-none"
            />
            <div className="flex items-center justify-between">
              <span className="text-[11px] text-muted-foreground">仅安全保存，不会自动触发执行。</span>
              <Button
                size="sm"
                variant="default"
                className="h-8 rounded-full px-3.5 text-xs"
                disabled={saving || (!title.trim() && !body.trim())}
                onClick={() => void handleCapture()}
              >
                <Plus className="h-3.5 w-3.5" />
                录入收件箱
              </Button>
            </div>
          </div>
        </details>

        {sourcesError && (
          <ErrorBanner
            whatHappened={sourcesStale && sources.length > 0 ? `刷新收件箱来源失败，下面仍是上次读到的来源：${sourcesError}` : `读取收件箱来源失败：${sourcesError}`}
            whatToDo="点击重试会单独重读来源；收件箱条目列表不受影响。"
            whatIsSafe="已有来源配置与已录入条目均未改动。"
            onRetry={() => void loadSources()}
          />
        )}
        {extensionsError && (
          <ErrorBanner
            whatHappened={extensionsStale && extensions.length > 0 ? `刷新插件信息失败，来源卡片可能显示旧名称：${extensionsError}` : `读取插件信息失败：${extensionsError}`}
            whatToDo="点击重试会单独重读插件列表；收件箱条目与来源列表不受影响。"
            whatIsSafe="扩展配置与收件箱数据均未改动。"
            onRetry={() => void loadExtensions()}
          />
        )}
        {!(sourcesError && sources.length === 0) && <InboxSourcesSection
          sources={sources}
          extensions={extensions}
          reload={async () => { await loadItems({ reset: true, quiet: true }); await loadSources(true); await loadExtensions(); }}
          onOpenExtension={(extensionId) =>
            void focusResource(formatResourceRef({ kind: "extension", target: extensionId }))
          }
          onManage={() => openSettingsTab("plugins")}
        />}
    </PageShell>
  );
}
