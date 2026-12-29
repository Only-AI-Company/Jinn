import { ArrowRight, Inbox } from "lucide-react";
import type { ReactElement } from "react";
import type { InboxItemRecord, InboxItemStatus, InboxStatusCounts, ManagedExtensionInfo } from "@shared/domain";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { InboxItemRow } from "./InboxItemRow";

const GROUPS: readonly { readonly status: InboxItemStatus; readonly label: string }[] = [
  { status: "unread", label: "未读" },
  { status: "processed", label: "已处理" },
  { status: "archived", label: "已归档" },
];

interface InboxListProps {
  readonly items: readonly InboxItemRecord[];
  /** Server-side totals for the current search/source/date filter; absent in legacy callers. */
  readonly counts?: InboxStatusCounts;
  readonly total?: number;
  readonly hasMore?: boolean;
  readonly loadingMore?: boolean;
  readonly onLoadMore?: () => void;
  readonly statusFilter: "all" | InboxItemStatus;
  readonly onStatusFilterChange: (filter: "all" | InboxItemStatus) => void;
  readonly selectedIds: ReadonlySet<string>;
  readonly onSelectionChange: (next: ReadonlySet<string>) => void;
  readonly loading: boolean;
  readonly batchBusy: boolean;
  /** The item a citation just pointed at; highlighted briefly while the page settles. */
  readonly highlightId: string | null;
  /** What the person calls their main agent; the batch action names it. */
  readonly agentName: string;
  readonly sourceNameOf: (item: InboxItemRecord) => string;
  readonly extensionOfItem: (item: InboxItemRecord) => ManagedExtensionInfo | undefined;
  readonly onOpenSource: (item: InboxItemRecord) => void;
  readonly onDelegate: (item: InboxItemRecord) => void;
  readonly onConvertToTask?: (item: InboxItemRecord) => void;
  readonly onDelegateSelected: () => void;
  readonly onMarkProcessed: (item: InboxItemRecord) => void;
  readonly onStatusChange: (item: InboxItemRecord, nextStatus: InboxItemStatus) => void;
  readonly onBulkStatus: (nextStatus: InboxItemStatus) => void;
  readonly onDelete: (item: InboxItemRecord) => void;
  /** Rollout 08: cites the item into the active conversation's composer; never sends. */
  readonly onCiteToDraft: (item: InboxItemRecord) => void;
}

/** The message list: filters, selection, and one row per item; sources stay in their own section above. */
export function InboxList({
  items,
  counts,
  total,
  hasMore = false,
  loadingMore = false,
  onLoadMore,
  statusFilter,
  onStatusFilterChange,
  selectedIds,
  onSelectionChange,
  loading,
  batchBusy,
  highlightId,
  agentName,
  sourceNameOf,
  extensionOfItem,
  onOpenSource,
  onDelegate,
  onConvertToTask,
  onDelegateSelected,
  onMarkProcessed,
  onStatusChange,
  onBulkStatus,
  onDelete,
  onCiteToDraft,
}: InboxListProps): ReactElement {
  const unreadCount = counts?.unread ?? items.filter((item) => item.status === "unread").length;
  const processedCount = counts?.processed ?? items.filter((item) => item.status === "processed").length;
  const archivedCount = counts?.archived ?? items.filter((item) => item.status === "archived").length;
  const allCount = counts?.all ?? items.length;
  const filteredItemsCount =
    total ?? (statusFilter === "all" ? items.length : items.filter((item) => item.status === statusFilter).length);
  const visibleGroups = statusFilter === "all" ? GROUPS : GROUPS.filter((group) => group.status === statusFilter);
  const selectableItems = items.filter(
    (item) => item.status !== "archived" && (statusFilter === "all" || item.status === statusFilter),
  );
  const selectedItems = items.filter((item) => selectedIds.has(item.id));
  const allSelected = selectableItems.length > 0 && selectableItems.every((item) => selectedIds.has(item.id));
  const someSelected = selectableItems.some((item) => selectedIds.has(item.id));

  const handleSelectAll = (checked: boolean | "indeterminate"): void => {
    const next = new Set(selectedIds);
    for (const item of selectableItems) {
      if (checked === true) next.add(item.id);
      else next.delete(item.id);
    }
    onSelectionChange(next);
  };

  const toggleSelected = (item: InboxItemRecord, selected: boolean): void => {
    const next = new Set(selectedIds);
    if (selected) next.add(item.id);
    else next.delete(item.id);
    onSelectionChange(next);
  };

  return (
    <>
      <Tabs value={statusFilter} onValueChange={(value) => onStatusFilterChange(value as "all" | InboxItemStatus)}>
        <TabsList>
          <TabsTrigger value="unread">未读 ({unreadCount})</TabsTrigger>
          <TabsTrigger value="processed">已处理 ({processedCount})</TabsTrigger>
          <TabsTrigger value="archived">已归档 ({archivedCount})</TabsTrigger>
          <TabsTrigger value="all">全部 ({items.length})</TabsTrigger>
        </TabsList>
      </Tabs>

      {selectedItems.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl bg-surface-recessed/85 px-4 py-2.5">
          <span className="text-xs text-muted-foreground">已选 {selectedItems.length} 条</span>
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              size="xs"
              variant="default"
              disabled={batchBusy}
              aria-label={`把选中的 ${selectedItems.length} 条交给 ${agentName}`}
              onClick={onDelegateSelected}
            >
              <ArrowRight className="size-3" />
              {batchBusy ? `正在交给 ${agentName}...` : `交给 ${agentName}`}
            </Button>
            <Button
              size="xs"
              variant="ghost"
              disabled={!selectedItems.some((item) => item.status === "unread")}
              aria-label={`把选中的 ${selectedItems.length} 条标为已处理`}
              onClick={() => onBulkStatus("processed")}
            >
              标已处理
            </Button>
            <Button
              size="xs"
              variant="ghost"
              aria-label={`归档选中的 ${selectedItems.length} 条`}
              onClick={() => onBulkStatus("archived")}
            >
              归档
            </Button>
            <Button size="xs" variant="ghost" onClick={() => onSelectionChange(new Set())}>
              取消选择
            </Button>
          </div>
        </div>
      )}

      {loading ? (
        <div className="py-12 text-center text-[13px] text-muted-foreground">加载收件箱中...</div>
      ) : filteredItemsCount === 0 ? (
        <div className="flex flex-col items-center gap-2 rounded-2xl bg-surface-recessed/65 py-14 text-center text-[13px] text-muted-foreground">
          <Inbox className="size-6 opacity-40" />
          <p>{items.length === 0 ? "收件箱目前为空。" : "当前筛选下暂无条目。"}</p>
          <p className="text-xs">你可以在下方粘贴第一条链接，或启用一个提供收件箱的插件同步外部消息。</p>
        </div>
      ) : (
        <>
          {selectableItems.length > 0 && (
            <div className="flex items-center justify-between gap-2 px-1">
              <div className="flex items-center gap-2">
                <Checkbox
                  checked={allSelected ? true : someSelected ? "indeterminate" : false}
                  aria-label="全选当前列表"
                  onCheckedChange={handleSelectAll}
                />
                <span className="text-[11px] text-muted-foreground">全选当前列表</span>
              </div>
              <span className="text-[11px] text-muted-foreground">
                {total !== undefined && total > items.length
                  ? `已加载 ${items.length} 条 / 共 ${filteredItemsCount} 条`
                  : `${filteredItemsCount} 条`}
              </span>
            </div>
          )}

          {visibleGroups.map((group) => {
            // Rollout 08: newest first inside each bucket, whatever order the storage returned.
            const list = items
              .filter((item) => item.status === group.status)
              .slice()
              .sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
            if (list.length === 0) return null;
            return (
              <section key={group.status} className="space-y-1.5">
                {statusFilter === "all" && (
                  <h2 className="px-1 text-[11px] font-semibold text-muted-foreground">
                    {group.label} ({list.length})
                  </h2>
                )}
                <div className="flex flex-col gap-1.5 rounded-2xl bg-surface-recessed/70 p-2">
                    {list.map((item) => {
                      const extension = extensionOfItem(item);
                      return (
                        <InboxItemRow
                          key={item.id}
                          item={item}
                          sourceName={sourceNameOf(item)}
                          sourceExtensionName={extension?.name ?? item.sourceExtensionId}
                          agentName={agentName}
                          onOpenSource={() => onOpenSource(item)}
                          showStatus={statusFilter === "all"}
                          selectable={item.status !== "archived"}
                          selected={selectedIds.has(item.id)}
                          highlighted={item.id === highlightId}
                          onToggleSelected={toggleSelected}
                          onDelegate={onDelegate}
                          onConvertToTask={onConvertToTask}
                          onMarkProcessed={onMarkProcessed}
                          onStatusChange={onStatusChange}
                          onDelete={onDelete}
                          onCiteToDraft={onCiteToDraft}
                        />
                      );
                    })}
                </div>
              </section>
            );
          })}
          {hasMore && onLoadMore && (
            <div className="flex justify-center pt-1">
              <Button size="sm" variant="secondary" disabled={loadingMore} onClick={onLoadMore}>
                {loadingMore ? "正在加载更多…" : `加载更多（还有 ${Math.max(0, (total ?? 0) - items.length)} 条）`}
              </Button>
            </div>
          )}
        </>
      )}
    </>
  );
}
