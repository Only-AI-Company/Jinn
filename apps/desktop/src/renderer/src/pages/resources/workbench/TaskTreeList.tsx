import {
  DndContext,
  DragOverlay,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
  type DragEndEvent,
  type DragStartEvent,
} from "@dnd-kit/core";
import { SortableContext, arrayMove, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { ChevronDown, ChevronRight } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type HTMLAttributes, type ReactElement, type ReactNode } from "react";
import type { TaskListItem } from "@shared/taskIpc";
import { ErrorBanner } from "@/components/domains/ErrorBanner";
import { Button } from "@/components/ui/button";
import { getJinnApi } from "@/lib/bridge";
import { cn } from "@/lib/cn";
import { ipcErrorMessage } from "@/lib/ipcError";
import { useDomainRevision } from "@/lib/useDomainRevision";
import { emptyPagedList, failInto, pageInto, type PagedListState } from "./listState";
import { childrenQueryOf, stageLabelFor, type TaskWorkbenchScope } from "./model";
import { TaskCard } from "./TaskCard";

/**
 * Recursive parent→child tree (V2.1 §5.3.1) + whole-row press-and-hold drag reordering:
 * - Quick click opens detail immediately; press-and-hold (~180ms) lifts the row to reorder.
 * - Zero wasted left gutter: expand chevron column only renders when at least one root has children.
 */

export interface TaskTreeListProps {
  readonly roots: PagedListState<TaskListItem>;
  readonly scope: TaskWorkbenchScope;
  readonly highlightedId?: string | null;
  readonly selectedIds?: ReadonlySet<string>;
  readonly canDragReorder?: boolean;
  readonly onOpenTask: (taskId: string) => void;
  readonly onToggleDone?: (task: TaskListItem) => void;
  readonly onStartNow?: (task: TaskListItem) => void;
  readonly onChangePriority?: (task: TaskListItem, priority: number) => void;
  readonly onMoveToTop?: (task: TaskListItem) => void;
  readonly onToggleSelect?: (taskId: string) => void;
  readonly onReorder?: (orderedIds: readonly string[]) => void;
  readonly onDeleteTask?: (taskId: string) => void;
  /** Bumping this re-reads every expanded node (the page's own load-after-action re-check). */
  readonly refreshKey: number;
}

function SortableRootShell({
  id,
  enabled,
  children,
}: {
  readonly id: string;
  readonly enabled: boolean;
  readonly children: (rowDragProps: HTMLAttributes<HTMLElement> | undefined) => ReactNode;
}): ReactElement {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id,
    disabled: !enabled,
  });
  const style = enabled ? { transform: CSS.Transform.toString(transform), transition } : undefined;
  const dragProps: HTMLAttributes<HTMLElement> | undefined = enabled
    ? {
        "aria-roledescription": attributes["aria-roledescription"],
        "aria-describedby": attributes["aria-describedby"],
        ...listeners,
      }
    : undefined;
  return (
    <div
      ref={enabled ? setNodeRef : undefined}
      style={style}
      className={cn("border-b border-border/60 last:border-b-0", isDragging && "opacity-35")}
    >
      {children(dragProps)}
    </div>
  );
}

function isClosedStatus(status: TaskListItem["status"]): boolean {
  return status === "done" || status === "cancelled";
}

export function TaskTreeList({
  roots,
  scope,
  highlightedId = null,
  selectedIds,
  canDragReorder = false,
  onOpenTask,
  onToggleDone,
  onStartNow,
  onChangePriority,
  onMoveToTop,
  onToggleSelect,
  onReorder,
  onDeleteTask,
  refreshKey,
}: TaskTreeListProps): ReactElement {
  const [expandedIds, setExpandedIds] = useState<readonly string[]>([]);
  const [childrenByParent, setChildrenByParent] = useState<Readonly<Record<string, PagedListState<TaskListItem>>>>({});
  const [draggingTask, setDraggingTask] = useState<TaskListItem | null>(null);
  const suppressClickRef = useRef(false);
  const readingByParent = useRef<Readonly<Record<string, number>>>({});
  const scopeRef = useRef(scope);
  scopeRef.current = scope;
  // Press-and-hold (180ms) activates drag; quick click opens detail cleanly.
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { delay: 180, tolerance: 6 } }));
  const selectionActive = (selectedIds?.size ?? 0) > 0;
  const hasAnyRootChildren = roots.items.some((row) => row.childProgress !== null);

  const readChildren = useCallback(async (parentId: string, options: { readonly reset: boolean; readonly quiet?: boolean; readonly cursor?: string | null }): Promise<void> => {
    const api = getJinnApi();
    const mine = (readingByParent.current[parentId] ?? 0) + 1;
    readingByParent.current = { ...readingByParent.current, [parentId]: mine };
    if (!api) {
      setChildrenByParent((prev) => ({ ...prev, [parentId]: failInto(prev[parentId] ?? emptyPagedList(), "桌面服务暂不可用。", options.quiet ?? false) }));
      return;
    }
    setChildrenByParent((prev) => {
      const base = prev[parentId] ?? emptyPagedList();
      const next = options.reset
        ? (options.quiet ? base : { ...base, loading: true })
        : { ...base, loadingMore: true };
      return { ...prev, [parentId]: next };
    });
    try {
      const page = await api.goals.pageTasks({
        ...childrenQueryOf(parentId, scopeRef.current),
        limit: 50,
        cursor: options.reset ? null : (options.cursor ?? null),
      });
      if (readingByParent.current[parentId] !== mine) return;
      setChildrenByParent((prev) => ({ ...prev, [parentId]: pageInto(prev[parentId] ?? emptyPagedList(), page, options.reset) }));
    } catch (error) {
      if (readingByParent.current[parentId] !== mine) return;
      setChildrenByParent((prev) => ({ ...prev, [parentId]: failInto(prev[parentId] ?? emptyPagedList(), `子任务读取失败：${ipcErrorMessage(error)}`, options.quiet ?? false) }));
    }
  }, []);

  const toggle = (row: TaskListItem): void => {
    if (expandedIds.includes(row.id)) {
      setExpandedIds((ids) => ids.filter((id) => id !== row.id));
      return;
    }
    setExpandedIds((ids) => [...ids, row.id]);
    const existing = childrenByParent[row.id];
    if (!existing || !existing.loaded) void readChildren(row.id, { reset: true });
  };

  const quietRefresh = useCallback((): Promise<void> => {
    if (expandedIds.length === 0) return Promise.resolve();
    return Promise.all(expandedIds.map((id) => readChildren(id, { reset: true, quiet: true }))).then(() => undefined);
  }, [expandedIds, readChildren]);
  useDomainRevision(["goals"], quietRefresh);

  const lastRefresh = useRef(refreshKey);
  useEffect(() => {
    if (lastRefresh.current === refreshKey) return;
    lastRefresh.current = refreshKey;
    void quietRefresh();
  }, [refreshKey, quietRefresh]); // eslint-disable-line react-hooks/exhaustive-deps -- refreshKey is an explicit re-check tick

  const handleRootDragStart = (event: DragStartEvent): void => {
    suppressClickRef.current = true;
    const hit = roots.items.find((item) => item.id === String(event.active.id)) ?? null;
    setDraggingTask(hit);
  };

  const finishDragGuard = (): void => {
    setDraggingTask(null);
    window.setTimeout(() => {
      suppressClickRef.current = false;
    }, 100);
  };

  const handleRootDragEnd = (event: DragEndEvent): void => {
    finishDragGuard();
    if (!onReorder || !event.over || event.active.id === event.over.id) return;
    const activeItem = roots.items.find((item) => item.id === String(event.active.id));
    const overItem = roots.items.find((item) => item.id === String(event.over!.id));
    if (!activeItem || !overItem) return;
    // Active tasks and closed tasks live in separate SQL partitions (`closed ASC`): keep reorder within same partition.
    if (isClosedStatus(activeItem.status) !== isClosedStatus(overItem.status)) return;
    const oldIndex = roots.items.findIndex((item) => item.id === activeItem.id);
    const newIndex = roots.items.findIndex((item) => item.id === overItem.id);
    if (oldIndex < 0 || newIndex < 0 || oldIndex === newIndex) return;
    const reordered = arrayMove([...roots.items], oldIndex, newIndex);
    onReorder(reordered.map((item) => item.id));
  };

  const renderNodeBody = (
    row: TaskListItem,
    parentRow: TaskListItem | null,
    depth: number,
    reserveChevron: boolean,
    rowDragProps?: HTMLAttributes<HTMLElement>,
  ): ReactElement => {
    const expanded = expandedIds.includes(row.id);
    const childState = childrenByParent[row.id];
    const expandable = row.childProgress !== null;
    const stageLabel = stageLabelFor(parentRow, row.stepId);
    const childHasGrandchildren = (childState?.items ?? []).some((c) => c.childProgress !== null);
    return (
      <>
        <div className="flex items-center gap-0.5 px-1.5 py-0.5">
          {reserveChevron && (
            <span className="flex w-5 shrink-0 items-center justify-center">
              {expandable && (
                <Button
                  size="icon-xs"
                  variant="ghost"
                  aria-expanded={expanded}
                  aria-label={`${expanded ? "收起" : "展开"}子任务 ${row.title}`}
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={() => toggle(row)}
                >
                  {expanded ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
                </Button>
              )}
            </span>
          )}
          <TaskCard
            task={row}
            stageLabel={stageLabel}
            variant="row"
            highlighted={highlightedId === row.id}
            selected={selectedIds?.has(row.id) ?? false}
            selectionActive={selectionActive}
            rowDragProps={rowDragProps}
            suppressClickRef={suppressClickRef}
            onOpen={onOpenTask}
            onToggleDone={onToggleDone}
            onStartNow={onStartNow}
            onChangePriority={onChangePriority}
            onMoveToTop={onMoveToTop}
            onToggleSelect={onToggleSelect}
            onDelete={onDeleteTask}
          />
        </div>
        {expanded && (
          <div className="mb-1.5 ml-6 border-l border-border/70 pl-2">
            {childState?.loading && !childState.loaded ? (
              <p className="py-1.5 text-center text-[11px] text-muted-foreground">正在读取子任务…</p>
            ) : childState?.error && childState.items.length === 0 ? (
              <ErrorBanner
                whatHappened={childState.error}
                whatToDo="点击重试重新读取这一层的子任务。"
                whatIsSafe="任务记录没有被改动。"
                onRetry={() => void readChildren(row.id, { reset: true })}
              />
            ) : (childState?.items.length ?? 0) === 0 ? (
              <p className="py-1.5 text-[11px] text-muted-foreground">没有子任务。</p>
            ) : (
              childState!.items.map((child) => (
                <div key={child.id}>{renderNodeBody(child, row, depth + 1, childHasGrandchildren)}</div>
              ))
            )}
            {childState && childState.loaded && childState.error && childState.items.length > 0 && (
              <p role="alert" className="px-2 text-[11px] text-warning">{childState.error}</p>
            )}
            {childState?.hasMore && (
              <div className="py-1 pl-2">
                <Button
                  size="xs"
                  variant="secondary"
                  disabled={childState.loadingMore}
                  onClick={() => void readChildren(row.id, { reset: false, cursor: childState.nextCursor })}
                >
                  {childState.loadingMore ? "正在加载…" : `加载更多子任务（已加载 ${childState.items.length} / 共 ${childState.total} 条）`}
                </Button>
              </div>
            )}
          </div>
        )}
      </>
    );
  };

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={closestCenter}
      onDragStart={handleRootDragStart}
      onDragCancel={finishDragGuard}
      onDragEnd={handleRootDragEnd}
    >
      <SortableContext items={roots.items.map((r) => r.id)} strategy={verticalListSortingStrategy}>
        <div className="overflow-hidden rounded-xl border border-border bg-card">
          {roots.items.map((row) => (
            <SortableRootShell key={row.id} id={row.id} enabled={canDragReorder && !isClosedStatus(row.status)}>
              {(rowDragProps) => renderNodeBody(row, null, 0, hasAnyRootChildren, rowDragProps)}
            </SortableRootShell>
          ))}
        </div>
      </SortableContext>
      <DragOverlay>
        {draggingTask && (
          <div className="rounded-lg border border-primary/40 bg-card/95 px-2 shadow-xl backdrop-blur">
            <TaskCard task={draggingTask} variant="row" onOpen={() => undefined} />
          </div>
        )}
      </DragOverlay>
    </DndContext>
  );
}
