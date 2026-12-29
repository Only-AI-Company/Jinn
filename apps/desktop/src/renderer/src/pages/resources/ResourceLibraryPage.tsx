import { DndContext, DragOverlay, PointerSensor, closestCenter, useSensor, useSensors, type DragEndEvent, type DragStartEvent } from "@dnd-kit/core";
import { SortableContext, arrayMove, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { ArrowLeft, ArrowUpDown, Check, Layers, PanelLeft, Plus, Trash2, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type HTMLAttributes, type ReactElement, type RefObject } from "react";
import { toast } from "sonner";
import { parseResourceRef } from "@shared/resourceRefs";
import { resolveTaskDisplayState, type TaskListItem, type TaskSortBy, type TaskWorkbenchDetailView } from "@shared/taskIpc";
import { ArtifactDetailDialog } from "@/components/domains/ArtifactDetailDialog";
import { ErrorBanner } from "@/components/domains/ErrorBanner";
import { SubTaskDrawer } from "@/components/domains/SubTaskDrawer";
import { PrioritySegmented } from "@/components/domains/TaskControlPrimitives";
import { TaskDeleteDialog } from "@/components/domains/TaskDeleteDialog";
import { TaskWorkbenchDetail, taskScopeBadge, WORKBENCH_RAIL_COLLAPSE_PX } from "@/components/domains/TaskWorkbenchDetail";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { PageHeader, PageShell } from "@/components/ui/page-layout";
import { SearchInput } from "@/components/ui/search-input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { getJinnApi } from "@/lib/bridge";
import { cn } from "@/lib/cn";
import { ipcErrorMessage } from "@/lib/ipcError";
import { useDomainRevision } from "@/lib/useDomainRevision";
import { useOverlayGuard } from "@/store/overlayRegistry";
import { useAppStore } from "@/store/useAppStore";
import { ArtifactListSection } from "./workbench/ArtifactListSection";
import { DEFAULT_TASK_WORKBENCH_TAB, flatQueryOf, presentationOf, treeQueryOf, type TaskWorkbenchScope, type TaskWorkbenchTab } from "./workbench/model";
import { TaskBoard } from "./workbench/TaskBoard";
import { TaskCard } from "./workbench/TaskCard";
import { TaskCreateDialog } from "./workbench/TaskCreateDialog";
import { TaskTreeList } from "./workbench/TaskTreeList";
import { useArtifactList } from "./workbench/useArtifactList";
import { useNarrowWindow } from "./workbench/useNarrowWindow";
import { useTaskListPage } from "./workbench/useTaskListPage";
import { WorkbenchRail } from "./workbench/WorkbenchRail";

type LibraryTab = TaskWorkbenchTab | "artifacts";
type ListGroupBy = "tree" | "status" | "priority" | "goal";

function SortableFlatRow({
  task,
  enabled,
  highlighted,
  selected,
  selectionActive,
  suppressClickRef,
  onOpen,
  onToggleDone,
  onStartNow,
  onChangePriority,
  onMoveToTop,
  onToggleSelect,
  onDelete,
}: {
  readonly task: TaskListItem;
  readonly enabled: boolean;
  readonly highlighted: boolean;
  readonly selected: boolean;
  readonly selectionActive: boolean;
  readonly suppressClickRef: RefObject<boolean>;
  readonly onOpen: (taskId: string) => void;
  readonly onToggleDone: (task: TaskListItem) => void;
  readonly onStartNow: (task: TaskListItem) => void;
  readonly onChangePriority: (task: TaskListItem, priority: number) => void;
  readonly onMoveToTop: (task: TaskListItem) => void;
  readonly onToggleSelect: (taskId: string) => void;
  readonly onDelete: (taskId: string) => void;
}): ReactElement {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: task.id,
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
    <div ref={enabled ? setNodeRef : undefined} style={style} className={cn("px-1.5 py-0.5", isDragging && "opacity-35")}>
      <TaskCard
        task={task}
        variant="row"
        highlighted={highlighted}
        selected={selected}
        selectionActive={selectionActive}
        rowDragProps={dragProps}
        suppressClickRef={suppressClickRef}
        onOpen={onOpen}
        onToggleDone={onToggleDone}
        onStartNow={onStartNow}
        onChangePriority={onChangePriority}
        onMoveToTop={onMoveToTop}
        onToggleSelect={onToggleSelect}
        onDelete={onDelete}
      />
    </div>
  );
}

/**
 * Linear + GitHub PR aligned Task Workbench:
 * - Left rail (快捷筛选 / 目标范围 / 协作者实态), unified capsule toolbar (看板|列表|产物,
 *   优先级, 分组, 排序, 搜索), draggable list/board, multi-select batch bar, and keyboard shortcuts.
 * - Clicking a task opens the spacious FULL-STAGE in-page detail canvas with `SubTaskDrawer`.
 */
export function ResourceLibraryPage(): ReactElement {
  const goalId = useAppStore((state) => state.resourceLibraryGoalId);
  const setResourceLibraryGoal = useAppStore((state) => state.setResourceLibraryGoal);
  const goals = useAppStore((state) => state.goals);
  const resourceFocus = useAppStore((state) => state.resourceFocus);
  const clearResourceFocus = useAppStore((state) => state.clearResourceFocus);

  const [tab, setTab] = useState<LibraryTab>(DEFAULT_TASK_WORKBENCH_TAB);
  const [groupBy, setGroupBy] = useState<ListGroupBy>("tree");
  const [query, setQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [needsMe, setNeedsMe] = useState(false);
  const [cancelled, setCancelled] = useState(false);
  const [partnerId, setPartnerId] = useState<string | null>(null);
  const [priority, setPriority] = useState<number | null>(null);
  const [sortBy, setSortBy] = useState<TaskSortBy>("default");
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [highlightedId, setHighlightedId] = useState<string | null>(null);
  const [batchBusy, setBatchBusy] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [deleteTaskId, setDeleteTaskId] = useState<string | null>(null);
  const [detailTaskId, setDetailTaskId] = useState<string | null>(null);
  const [detailView, setDetailView] = useState<TaskWorkbenchDetailView | null>(null);
  const [drawerTaskId, setDrawerTaskId] = useState<string | null>(null);
  const [confirmExitDetail, setConfirmExitDetail] = useState(false);
  const detailDirtyRef = useRef(false);
  const [detailArtifactId, setDetailArtifactId] = useState<string | null>(null);
  const [railOpen, setRailOpen] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);
  const [draggingFlatTask, setDraggingFlatTask] = useState<TaskListItem | null>(null);
  const suppressFlatClickRef = useRef(false);
  const focusHandled = useRef(0);

  // Press-and-hold (180ms) activates drag; quick click opens detail cleanly.
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { delay: 180, tolerance: 6 } }));
  const narrow = useNarrowWindow(WORKBENCH_RAIL_COLLAPSE_PX);
  // 4-column board needs extra room before keeping the left rail inline; collapse below 1280px so
  // 1100–1279px windows never clip the 4th column while the 1360px default still shows rail + 4 columns.
  const narrowForBoard = useNarrowWindow(1280);
  const railCollapsed = tab === "board" ? narrowForBoard : narrow;
  useOverlayGuard(railCollapsed && railOpen);

  useEffect(() => {
    setDetailView(null);
    setDrawerTaskId(null);
    setConfirmExitDetail(false);
    detailDirtyRef.current = false;
  }, [detailTaskId]);

  const closeDetailNow = useCallback((): void => {
    setDrawerTaskId(null);
    setConfirmExitDetail(false);
    detailDirtyRef.current = false;
    setDetailTaskId(null);
  }, []);

  const requestCloseDetail = useCallback((): void => {
    if (detailDirtyRef.current && !confirmExitDetail) {
      setConfirmExitDetail(true);
      return;
    }
    closeDetailNow();
  }, [confirmExitDetail, closeDetailNow]);

  const scope: TaskWorkbenchScope = { goalId, search: debouncedQuery, needsMe, cancelled, partnerId, priority, sortBy };
  const patchScope = useCallback((patch: Partial<TaskWorkbenchScope>): void => {
    if (patch.goalId !== undefined) setResourceLibraryGoal(patch.goalId);
    if (patch.needsMe !== undefined) setNeedsMe(patch.needsMe);
    if (patch.cancelled !== undefined) setCancelled(patch.cancelled);
    if (patch.partnerId !== undefined) setPartnerId(patch.partnerId);
    if (patch.priority !== undefined) setPriority(patch.priority);
    if (patch.sortBy !== undefined) setSortBy(patch.sortBy);
    setRailOpen(false);
    setDetailTaskId(null);
  }, [setResourceLibraryGoal]);

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedQuery(query), 200);
    return () => window.clearTimeout(timer);
  }, [query]);

  const basePresentation = presentationOf(tab === "board" ? "board" : "list", scope);
  const presentation = tab === "list" && groupBy !== "tree" ? "flat" : basePresentation;
  const tasksActive = tab !== "artifacts";
  const primaryFilter = presentation === "board" ? { rootOnly: true } : presentation === "tree" ? treeQueryOf(scope) : flatQueryOf(scope);
  const listVisible = tasksActive && presentation !== "board" && detailTaskId === null;
  const { state: primaryState, reload: reloadPrimary, loadMore: loadMorePrimary, reorderLocal } = useTaskListPage(primaryFilter, refreshKey, listVisible);
  const artifacts = useArtifactList(goalId, debouncedQuery, refreshKey, tab === "artifacts" && detailTaskId === null);

  useDomainRevision(["goals"], async () => {
    if (listVisible) await reloadPrimary(true);
    if (tab === "artifacts" && detailTaskId === null) await artifacts.reload(true);
  });

  const onTaskChanged = useCallback((): void => {
    setRefreshKey((key) => key + 1);
  }, []);

  const handleToggleDone = useCallback((task: TaskListItem): void => {
    const api = getJinnApi();
    if (!api) return;
    const nextStatus = task.status === "done" ? "pending" : "done";
    void api.goals.upsertTask({
      id: task.id,
      status: nextStatus,
      ...(nextStatus === "pending" ? { completionNote: null } : {}),
    }).then(() => {
      toast.success(nextStatus === "done" ? "任务已标记完成（由你确认）" : "任务已重开");
      setRefreshKey((key) => key + 1);
    }).catch((cause) => {
      toast.error(ipcErrorMessage(cause) || "任务状态未改变；列表保持原样。");
    });
  }, []);

  const handleStartNow = useCallback((task: TaskListItem): void => {
    const api = getJinnApi();
    if (!api) return;
    void api.goals.startTaskNow(task.id).then((result) => {
      toast.success(`已唤醒执行「${task.title}」`, {
        action: {
          label: "查看对话",
          onClick: () => {
            void useAppStore.getState().setActiveThread(result.threadId);
          },
        },
      });
      setRefreshKey((key) => key + 1);
    }).catch((cause) => {
      toast.error(ipcErrorMessage(cause));
    });
  }, []);

  const handleChangePriority = useCallback((task: TaskListItem, nextPriority: number): void => {
    const api = getJinnApi();
    if (!api) return;
    void api.goals.upsertTask({ id: task.id, priority: nextPriority }).then(() => {
      toast.success(`已将「${task.title}」设为 P${nextPriority}`);
      setRefreshKey((key) => key + 1);
    }).catch((cause) => {
      toast.error(ipcErrorMessage(cause));
    });
  }, []);

  const handleMoveToTop = useCallback((task: TaskListItem): void => {
    const api = getJinnApi();
    if (!api) return;
    void api.goals.moveTaskToTop(task.id).then(() => {
      toast.success(`已将「${task.title}」置顶到队首`);
      setRefreshKey((key) => key + 1);
    }).catch((cause) => {
      toast.error(ipcErrorMessage(cause));
    });
  }, []);

  const handleReorder = useCallback((orderedIds: readonly string[]): void => {
    const api = getJinnApi();
    if (!api || orderedIds.length < 2) return;
    // Instant optimistic reorder in React state — ZERO snap-back frame while SQLite persists!
    reorderLocal(orderedIds);
    void api.goals.reorderTasks(orderedIds).catch((cause) => {
      toast.error(`保存排序失败：${ipcErrorMessage(cause)}`);
      setRefreshKey((key) => key + 1);
    });
  }, [reorderLocal]);

  const toggleSelect = useCallback((taskId: string): void => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(taskId)) next.delete(taskId);
      else next.add(taskId);
      return next;
    });
  }, []);

  const clearSelection = useCallback((): void => setSelectedIds(new Set()), []);

  const runBatchPriority = async (nextPriority: number): Promise<void> => {
    const api = getJinnApi();
    if (!api || selectedIds.size === 0 || batchBusy) return;
    setBatchBusy(true);
    let ok = 0;
    const errors: string[] = [];
    for (const id of selectedIds) {
      try {
        await api.goals.upsertTask({ id, priority: nextPriority });
        ok += 1;
      } catch (cause) {
        errors.push(ipcErrorMessage(cause));
      }
    }
    setBatchBusy(false);
    if (ok > 0) toast.success(`已将 ${ok} 项任务设为 P${nextPriority}`);
    if (errors.length > 0) toast.error(`${errors.length} 项未修改：${errors[0]}`);
    clearSelection();
    setRefreshKey((key) => key + 1);
  };

  const runBatchDone = async (): Promise<void> => {
    const api = getJinnApi();
    if (!api || selectedIds.size === 0 || batchBusy) return;
    setBatchBusy(true);
    let ok = 0;
    const errors: string[] = [];
    for (const id of selectedIds) {
      try {
        await api.goals.upsertTask({ id, status: "done" });
        ok += 1;
      } catch (cause) {
        errors.push(ipcErrorMessage(cause));
      }
    }
    setBatchBusy(false);
    if (ok > 0) toast.success(`已完成 ${ok} 项任务`);
    if (errors.length > 0) toast.error(`${errors.length} 项未完成：${errors[0]}`);
    clearSelection();
    setRefreshKey((key) => key + 1);
  };

  const runBatchDelete = async (): Promise<void> => {
    const api = getJinnApi();
    if (!api || selectedIds.size === 0 || batchBusy) return;
    setBatchBusy(true);
    let ok = 0;
    const errors: string[] = [];
    for (const id of selectedIds) {
      try {
        await api.goals.removeTask(id, { confirmed: true, cascadeChildren: false });
        ok += 1;
      } catch (cause) {
        errors.push(ipcErrorMessage(cause));
      }
    }
    setBatchBusy(false);
    if (ok > 0) toast.success(`已删除 ${ok} 项任务`);
    if (errors.length > 0) toast.error(`${errors.length} 项受保护未删除：${errors[0]}`);
    clearSelection();
    setRefreshKey((key) => key + 1);
  };

  // Linear keyboard shortcuts (`C` create, `J/K` navigate, `Enter` open, `1/2/3` priority, `X` select, `Esc` clear).
  useEffect(() => {
    if (detailTaskId !== null || createOpen || deleteTaskId !== null || detailArtifactId !== null) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT" || target.isContentEditable)) {
        return;
      }
      if (document.querySelector("[role='dialog']")) return;
      const key = event.key.toLowerCase();
      if (key === "c") {
        event.preventDefault();
        setCreateOpen(true);
        return;
      }
      if (key === "escape" && selectedIds.size > 0) {
        event.preventDefault();
        clearSelection();
        return;
      }
      if (tab !== "list" || primaryState.items.length === 0) return;
      const items = primaryState.items;
      const curIndex = highlightedId ? items.findIndex((item) => item.id === highlightedId) : -1;
      if (key === "j" || event.key === "ArrowDown") {
        event.preventDefault();
        const nextIdx = curIndex < items.length - 1 ? curIndex + 1 : 0;
        setHighlightedId(items[nextIdx]!.id);
      } else if (key === "k" || event.key === "ArrowUp") {
        event.preventDefault();
        const prevIdx = curIndex > 0 ? curIndex - 1 : items.length - 1;
        setHighlightedId(items[prevIdx]!.id);
      } else if (event.key === "Enter" && curIndex >= 0) {
        event.preventDefault();
        setDetailTaskId(items[curIndex]!.id);
      } else if (key === "x" && curIndex >= 0) {
        event.preventDefault();
        toggleSelect(items[curIndex]!.id);
      } else if ((key === "1" || key === "2" || key === "3") && curIndex >= 0) {
        event.preventDefault();
        handleChangePriority(items[curIndex]!, Number(key));
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [detailTaskId, createOpen, deleteTaskId, detailArtifactId, tab, primaryState.items, highlightedId, selectedIds.size, clearSelection, toggleSelect, handleChangePriority]);

  useEffect(() => {
    if (!resourceFocus) return;
    const parsed = parseResourceRef(resourceFocus.ref);
    if (!parsed || (parsed.kind !== "task" && parsed.kind !== "artifact")) return;
    if (focusHandled.current === resourceFocus.nonce) return;
    focusHandled.current = resourceFocus.nonce;
    if (parsed.kind === "task") {
      setTab((prev) => (prev === "artifacts" ? DEFAULT_TASK_WORKBENCH_TAB : prev));
      setDetailArtifactId(null);
      setDetailTaskId(parsed.target);
    } else {
      setTab("artifacts");
      setDetailTaskId(null);
      setDetailArtifactId(parsed.target);
    }
    clearResourceFocus();
  }, [resourceFocus, clearResourceFocus]);

  useEffect(() => {
    if (detailTaskId === null || drawerTaskId !== null || createOpen || detailArtifactId !== null) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      if (document.activeElement instanceof HTMLElement && document.activeElement.dataset.inlineEditor === "true") {
        return;
      }
      if (document.querySelector("[role='dialog']")) return;
      event.preventDefault();
      event.stopPropagation();
      requestCloseDetail();
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [detailTaskId, drawerTaskId, createOpen, detailArtifactId, requestCloseDetail]);

  useEffect(() => {
    if (!railOpen || detailTaskId !== null || detailArtifactId !== null || createOpen) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      setRailOpen(false);
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [railOpen, detailTaskId, detailArtifactId, createOpen]);

  const goalTitle = goalId ? (goals.find((goal) => goal.id === goalId)?.title ?? goalId) : null;
  const goalTitleById = useMemo(() => new Map(goals.map((g) => [g.id, g.title])), [goals]);
  const hasFilters = Boolean(goalId || query.trim() || needsMe || cancelled || partnerId || priority !== null);
  const canDragReorder = sortBy === "default" || sortBy === "manual";
  const primaryEmpty = scope.cancelled
    ? (hasFilters ? "没有匹配的任务。" : "没有已取消的任务。")
    : needsMe && !goalId && !query.trim() && priority === null
      ? "没有需要你处理的任务。"
      : hasFilters
        ? "没有匹配的任务。"
        : "还没有持久任务。";

  const groupedSections = useMemo((): readonly { readonly key: string; readonly label: string; readonly items: readonly TaskListItem[] }[] | null => {
    if (presentation !== "flat" || groupBy === "tree") return null;
    const map = new Map<string, { label: string; items: TaskListItem[] }>();
    const add = (key: string, label: string, item: TaskListItem): void => {
      const entry = map.get(key) ?? { label, items: [] };
      entry.items.push(item);
      map.set(key, entry);
    };
    if (groupBy === "status") {
      const order: readonly string[] = [
        "待核对",
        "待处理",
        "验收中",
        "待结算",
        "执行中",
        "待派发",
        "等待中",
        "受阻",
        "已暂停",
        "待启动",
        "待开始",
        "已完成",
        "已取消",
      ];
      for (const label of order) {
        for (const item of primaryState.items) {
          if (resolveTaskDisplayState({ status: item.status, collabSummary: item.collabSummary }).label === label) {
            add(label, label, item);
          }
        }
      }
      for (const item of primaryState.items) {
        const label = resolveTaskDisplayState({ status: item.status, collabSummary: item.collabSummary }).label;
        if (!order.includes(label)) add(label, label, item);
      }
    } else if (groupBy === "priority") {
      for (const [p, label] of [[1, "P1 高优"], [2, "P2 普通"], [3, "P3 低优"]] as const) {
        for (const item of primaryState.items) {
          if (item.priority === p) add(`p${p}`, label, item);
        }
      }
    } else if (groupBy === "goal") {
      for (const item of primaryState.items) {
        const key = item.goalId ?? "__none__";
        const label = item.goalId ? (goalTitleById.get(item.goalId) ?? item.goalId) : "未归属目标";
        add(key, label, item);
      }
    }
    return [...map.entries()].map(([key, value]) => ({ key, label: value.label, items: value.items }));
  }, [presentation, groupBy, primaryState.items, goalTitleById]);

  const handleFlatDragStart = (items: readonly TaskListItem[]) => (event: DragStartEvent): void => {
    suppressFlatClickRef.current = true;
    setDraggingFlatTask(items.find((item) => item.id === String(event.active.id)) ?? null);
  };

  const clearFlatDragGuard = (): void => {
    setDraggingFlatTask(null);
    window.setTimeout(() => {
      suppressFlatClickRef.current = false;
    }, 100);
  };

  const handleFlatDragEnd = (items: readonly TaskListItem[]) => (event: DragEndEvent): void => {
    clearFlatDragGuard();
    if (!event.over || event.active.id === event.over.id) return;
    const oldIndex = items.findIndex((item) => item.id === String(event.active.id));
    const newIndex = items.findIndex((item) => item.id === String(event.over!.id));
    if (oldIndex < 0 || newIndex < 0 || oldIndex === newIndex) return;
    const activeClosed = items[oldIndex]!.status === "done" || items[oldIndex]!.status === "cancelled";
    const overClosed = items[newIndex]!.status === "done" || items[newIndex]!.status === "cancelled";
    if (activeClosed !== overClosed) return;
    const reordered = arrayMove([...items], oldIndex, newIndex);
    handleReorder(reordered.map((item) => item.id));
  };

  const detailScope = detailView ? taskScopeBadge(detailView) : null;
  const detailTask = detailView?.task ?? null;
  const selectionActive = selectedIds.size > 0;

  const tasksArea = presentation === "board" ? (
    <TaskBoard
      scope={scope}
      onOpenTask={setDetailTaskId}
      onToggleDone={handleToggleDone}
      onStartNow={handleStartNow}
      onChangePriority={handleChangePriority}
      onMoveToTop={handleMoveToTop}
      onDeleteTask={setDeleteTaskId}
      onCreateTask={() => setCreateOpen(true)}
      refreshKey={refreshKey}
    />
  ) : primaryState.error && primaryState.items.length === 0 ? (
    <ErrorBanner
      whatHappened={primaryState.error}
      whatToDo="点击重试会重新读取任务列表。"
      whatIsSafe="任务记录本身没有被改动，也不会被删除。"
      onRetry={() => void reloadPrimary()}
    />
  ) : (
    <>
      {primaryState.error && (
        <ErrorBanner
          whatHappened={`${primaryState.stale ? "刷新失败，下面仍是上次成功读取的结果；" : ""}${primaryState.error}`}
          whatToDo="点击重试重新读取任务；已显示的内容保留。"
          whatIsSafe="任务记录本身没有被改动。"
          onRetry={() => void reloadPrimary(true)}
        />
      )}
      {presentation === "tree" ? (
        <TaskTreeList
          roots={primaryState}
          scope={scope}
          highlightedId={highlightedId}
          selectedIds={selectedIds}
          canDragReorder={canDragReorder}
          onOpenTask={setDetailTaskId}
          onToggleDone={handleToggleDone}
          onStartNow={handleStartNow}
          onChangePriority={handleChangePriority}
          onMoveToTop={handleMoveToTop}
          onToggleSelect={toggleSelect}
          onReorder={handleReorder}
          onDeleteTask={setDeleteTaskId}
          refreshKey={refreshKey}
        />
      ) : primaryState.items.length === 0 ? (
        <p className="rounded-2xl bg-surface-recessed/65 py-12 text-center text-[13px] text-muted-foreground">{primaryEmpty}</p>
      ) : groupedSections ? (
        <div className="space-y-3">
          {groupedSections.map((group) => (
            <section key={group.key} className="overflow-hidden rounded-xl border border-border bg-card">
              <header className="flex items-center justify-between border-b border-border/70 bg-surface-recessed/50 px-3.5 py-2 text-xs">
                <span className="font-semibold text-foreground/90">{group.label}</span>
                <span className="tabular-nums text-[11px] text-muted-foreground">{group.items.length}</span>
              </header>
              <DndContext
                sensors={sensors}
                collisionDetection={closestCenter}
                onDragStart={handleFlatDragStart(group.items)}
                onDragCancel={clearFlatDragGuard}
                onDragEnd={handleFlatDragEnd(group.items)}
              >
                <SortableContext items={group.items.map((item) => item.id)} strategy={verticalListSortingStrategy}>
                  <div className="divide-y divide-border/60">
                    {group.items.map((task) => (
                      <SortableFlatRow
                        key={task.id}
                        task={task}
                        enabled={canDragReorder && task.status !== "done" && task.status !== "cancelled"}
                        highlighted={highlightedId === task.id}
                        selected={selectedIds.has(task.id)}
                        selectionActive={selectionActive}
                        suppressClickRef={suppressFlatClickRef}
                        onOpen={setDetailTaskId}
                        onToggleDone={handleToggleDone}
                        onStartNow={handleStartNow}
                        onChangePriority={handleChangePriority}
                        onMoveToTop={handleMoveToTop}
                        onToggleSelect={toggleSelect}
                        onDelete={setDeleteTaskId}
                      />
                    ))}
                  </div>
                </SortableContext>
                <DragOverlay>
                  {draggingFlatTask && (
                    <div className="rounded-lg border border-primary/40 bg-card/95 px-2 shadow-xl backdrop-blur">
                      <TaskCard task={draggingFlatTask} variant="row" onOpen={() => undefined} />
                    </div>
                  )}
                </DragOverlay>
              </DndContext>
            </section>
          ))}
        </div>
      ) : (
        <DndContext
          sensors={sensors}
          collisionDetection={closestCenter}
          onDragStart={handleFlatDragStart(primaryState.items)}
          onDragCancel={clearFlatDragGuard}
          onDragEnd={handleFlatDragEnd(primaryState.items)}
        >
          <SortableContext items={primaryState.items.map((item) => item.id)} strategy={verticalListSortingStrategy}>
            <div className="divide-y divide-border/60 overflow-hidden rounded-xl border border-border bg-card">
              {primaryState.items.map((task) => (
                <SortableFlatRow
                  key={task.id}
                  task={task}
                  enabled={canDragReorder && task.status !== "done" && task.status !== "cancelled"}
                  highlighted={highlightedId === task.id}
                  selected={selectedIds.has(task.id)}
                  selectionActive={selectionActive}
                  suppressClickRef={suppressFlatClickRef}
                  onOpen={setDetailTaskId}
                  onToggleDone={handleToggleDone}
                  onStartNow={handleStartNow}
                  onChangePriority={handleChangePriority}
                  onMoveToTop={handleMoveToTop}
                  onToggleSelect={toggleSelect}
                  onDelete={setDeleteTaskId}
                />
              ))}
            </div>
          </SortableContext>
          <DragOverlay>
            {draggingFlatTask && (
              <div className="rounded-lg border border-primary/40 bg-card/95 px-2 shadow-xl backdrop-blur">
                <TaskCard task={draggingFlatTask} variant="row" onOpen={() => undefined} />
              </div>
            )}
          </DragOverlay>
        </DndContext>
      )}
      {primaryState.loaded && primaryState.total > primaryState.items.length && (
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
          <span>已加载 {primaryState.items.length} 条 / 共 {primaryState.total} 条{primaryState.hasMore ? "" : "（已全部加载）"}</span>
          {primaryState.hasMore && (
            <Button size="xs" variant="secondary" disabled={primaryState.loadingMore} onClick={() => void loadMorePrimary()}>
              {primaryState.loadingMore ? "正在加载…" : "加载更多任务"}
            </Button>
          )}
        </div>
      )}
    </>
  );

  const rail = <WorkbenchRail goalId={goalId} scope={scope} onScopeChange={patchScope} />;
  const detailDisplay = detailTask
    ? resolveTaskDisplayState({ status: detailTask.status, collabSummary: detailView?.collabSummary })
    : null;
  const isBoardMainView = detailTaskId === null && tab === "board";

  return (
    <PageShell
      width="wide"
      className={isBoardMainView ? "px-4 py-5 sm:px-5" : undefined}
      contentClassName={isBoardMainView ? "max-w-[1440px] gap-4" : undefined}
    >
      {detailTaskId !== null ? (
        <div className="mx-auto flex w-full max-w-[880px] flex-col gap-4 pb-8">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/80 pb-3">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <Button size="xs" variant="ghost" onClick={requestCloseDetail}>
                <ArrowLeft className="size-3.5" />
                返回工作台
              </Button>
              {detailScope && (
                <Badge variant={detailScope.isChild ? "accent" : "neutral"} data-testid="task-scope-badge">
                  {detailScope.text}
                </Badge>
              )}
              {detailTask && detailDisplay && detailTask.status !== "done" && (
                <Badge variant={detailDisplay.tone}>{detailDisplay.label}</Badge>
              )}
              {detailTask && detailDisplay && detailTask.status === "done" && (
                <span className="text-xs font-medium text-success">{detailDisplay.label}</span>
              )}
              {detailTask && <span className="text-xs text-muted-foreground">P{detailTask.priority}</span>}
            </div>
            <div className="flex shrink-0 items-center gap-2">
              {detailTask && (
                <Button
                  size="xs"
                  variant="ghost"
                  aria-label="删除任务"
                  className="text-muted-foreground hover:text-destructive"
                  onClick={() => setDeleteTaskId(detailTask.id)}
                >
                  <Trash2 className="size-3.5" />
                  删除任务
                </Button>
              )}
              <span className="text-[11px] text-muted-foreground">Esc 返回</span>
            </div>
          </div>

          {confirmExitDetail && (
            <div role="alertdialog" aria-label="放弃未保存的输入？" data-testid="dialog-close-confirm" className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-warning/40 bg-warning/10 px-3.5 py-2.5 text-xs text-warning">
              <span>详情里有未提交的输入；现在关闭会丢弃这些输入。</span>
              <span className="flex items-center gap-1.5">
                <Button size="xs" variant="outline" onClick={() => setConfirmExitDetail(false)}>
                  继续编辑
                </Button>
                <Button size="xs" variant="destructive" onClick={closeDetailNow}>
                  放弃输入并关闭
                </Button>
              </span>
            </div>
          )}

          <TaskWorkbenchDetail
            taskId={detailTaskId}
            onOpenTask={(childId) => setDrawerTaskId(childId)}
            onChanged={onTaskChanged}
            onDirtyChange={(dirty) => { detailDirtyRef.current = dirty; if (!dirty) setConfirmExitDetail(false); }}
            onDetailLoaded={setDetailView}
          />

          <SubTaskDrawer
            taskId={drawerTaskId}
            onClose={() => setDrawerTaskId(null)}
            onExpandToMain={(childId) => {
              setDrawerTaskId(null);
              setDetailTaskId(childId);
            }}
            onOpenInDrawer={(nextId) => setDrawerTaskId(nextId)}
            onChanged={onTaskChanged}
          />
        </div>
      ) : (
        <>
          <PageHeader
            title="任务与产物"
            description="按目标与阶段组织任务、设定顺位与依赖触发，并追溯交付产物。"
            actions={
              <Button size="sm" variant="default" onClick={() => setCreateOpen(true)}>
                <Plus className="size-3.5" />
                新建任务
              </Button>
            }
          />

          <div className="flex flex-row items-start gap-4">
            {!railCollapsed && rail}
            <div className="flex min-w-0 flex-1 flex-col gap-4 pb-16">
              {goalId && (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-full bg-surface-recessed/70 px-3.5 py-1.5 text-xs">
                  <span className="min-w-0 truncate">仅看目标：<strong className="font-medium">{goalTitle}</strong></span>
                  <Button
                    size="xs"
                    variant="ghost"
                    shape="pill"
                    className="h-6 text-muted-foreground hover:bg-background/80 hover:text-foreground"
                    onClick={() => setResourceLibraryGoal(null)}
                  >
                    清除目标筛选
                  </Button>
                </div>
              )}

              <div className="flex flex-wrap items-center gap-2">
                {railCollapsed && (
                  <Button size="sm" variant="surface" shape="pill" className="h-8.5" aria-expanded={railOpen} onClick={() => setRailOpen((open) => !open)}>
                    <PanelLeft className="size-3.5" />
                    筛选与协作者
                  </Button>
                )}
                <Tabs value={tab} onValueChange={(value) => setTab(value as LibraryTab)}>
                  <TabsList>
                    <TabsTrigger value="board">看板</TabsTrigger>
                    <TabsTrigger value="list">列表</TabsTrigger>
                    <TabsTrigger value="artifacts">产物</TabsTrigger>
                  </TabsList>
                </Tabs>
                {tab !== "artifacts" && (
                  <>
                    <PrioritySegmented
                      includeAll
                      compact
                      size="toolbar"
                      value={priority}
                      ariaLabel="优先级筛选"
                      onChange={(next) => patchScope({ priority: next })}
                    />
                    {tab === "list" && (
                      <Select value={groupBy} onValueChange={(next) => setGroupBy(next as ListGroupBy)}>
                        <SelectTrigger
                          size="sm"
                          aria-label="列表分组"
                          className="h-8.5 rounded-full border-0 bg-surface-recessed px-3 text-xs shadow-none"
                        >
                          <span className="inline-flex items-center gap-1.5">
                            <Layers className="size-3.5 text-muted-foreground" aria-hidden="true" />
                            <SelectValue />
                          </span>
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="tree" className="text-xs">层级树</SelectItem>
                          <SelectItem value="status" className="text-xs">按状态分组</SelectItem>
                          <SelectItem value="priority" className="text-xs">按优先级分组</SelectItem>
                          <SelectItem value="goal" className="text-xs">按目标分组</SelectItem>
                        </SelectContent>
                      </Select>
                    )}
                    <Select
                      value={sortBy}
                      onValueChange={(next) => patchScope({ sortBy: next as TaskSortBy })}
                    >
                      <SelectTrigger
                        size="sm"
                        aria-label="任务排序"
                        className="h-8.5 rounded-full border-0 bg-surface-recessed px-3 text-xs shadow-none"
                      >
                        <span className="inline-flex items-center gap-1.5">
                          <ArrowUpDown className="size-3.5 text-muted-foreground" aria-hidden="true" />
                          <SelectValue />
                        </span>
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="default" className="text-xs">手动顺位</SelectItem>
                        <SelectItem value="priority" className="text-xs">按优先级</SelectItem>
                        <SelectItem value="updated" className="text-xs">最近更新</SelectItem>
                        <SelectItem value="created" className="text-xs">最新创建</SelectItem>
                        <SelectItem value="due" className="text-xs">截止时间</SelectItem>
                      </SelectContent>
                    </Select>
                  </>
                )}
                <SearchInput
                  wrapperClassName="min-w-[140px]"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  onClear={() => setQuery("")}
                  placeholder={tab === "artifacts" ? "搜索产物…" : "搜索任务…"}
                  aria-label={tab === "artifacts" ? "搜索产物" : "搜索任务"}
                />
              </div>

              {tab === "artifacts" ? (
                artifacts.state.loading && !artifacts.state.loaded ? (
                  <p className="py-12 text-center text-[13px] text-muted-foreground">正在读取产物…</p>
                ) : artifacts.state.error && artifacts.state.items.length === 0 ? (
                  <ErrorBanner
                    whatHappened={artifacts.state.error}
                    whatToDo="点击重试会重新读取产物列表。"
                    whatIsSafe="产物记录本身没有被改动，也不会被删除。"
                    onRetry={() => void artifacts.reload()}
                  />
                ) : (
                  <ArtifactListSection
                    state={artifacts.state}
                    hasFilters={hasFilters}
                    onOpenArtifact={setDetailArtifactId}
                    onRetry={() => artifacts.reload()}
                    onLoadMore={() => artifacts.loadMore()}
                  />
                )
              ) : (
                tasksArea
              )}
            </div>
          </div>

          {/* Floating Linear-style Multi-Select Batch Action Bar */}
          {selectedIds.size > 0 && (
            <div
              role="region"
              aria-label="批量操作栏"
              className="fixed bottom-5 left-1/2 z-40 flex -translate-x-1/2 items-center gap-2 rounded-full border border-border bg-background/95 px-4 py-2 text-xs shadow-xl backdrop-blur"
            >
              <span className="font-medium tabular-nums">已选 {selectedIds.size} 项</span>
              <span className="h-3.5 w-px bg-border" aria-hidden="true" />
              <Button size="xs" variant="ghost" disabled={batchBusy} onClick={() => void runBatchPriority(1)}>设为 P1</Button>
              <Button size="xs" variant="ghost" disabled={batchBusy} onClick={() => void runBatchPriority(2)}>设为 P2</Button>
              <Button size="xs" variant="ghost" disabled={batchBusy} onClick={() => void runBatchPriority(3)}>设为 P3</Button>
              <Button size="xs" variant="ghost" disabled={batchBusy} onClick={() => void runBatchDone()}>
                <Check className="size-3.5 text-success" />
                标记完成
              </Button>
              <Button
                size="xs"
                variant="ghost"
                disabled={batchBusy}
                className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                onClick={() => void runBatchDelete()}
              >
                <Trash2 className="size-3.5" />
                批量删除
              </Button>
              <Button size="icon-xs" variant="ghost" aria-label="取消多选" onClick={clearSelection}>
                <X className="size-3.5" />
              </Button>
            </div>
          )}

          {railCollapsed && railOpen && (
            <div className="fixed inset-0 z-[60]">
              <button type="button" aria-label="关闭筛选面板" className="absolute inset-0 bg-black/25" onClick={() => setRailOpen(false)} />
              <div
                data-testid="workbench-rail-overlay"
                style={{ width: "min(280px, calc(100vw - 48px))" }}
                className="absolute inset-y-0 left-0 max-w-[calc(100vw-48px)] overflow-y-auto border-r border-border bg-background p-3 shadow-2xl"
              >
                <div className="mb-2 flex items-center justify-between">
                  <span className="text-xs font-semibold">筛选与协作者</span>
                  <Button size="icon-sm" variant="ghost" aria-label="关闭筛选面板" onClick={() => setRailOpen(false)}>
                    <X className="size-3.5" />
                  </Button>
                </div>
                <WorkbenchRail goalId={goalId} scope={scope} onScopeChange={patchScope} className="w-full xl:w-full" />
              </div>
            </div>
          )}
        </>
      )}

      <TaskCreateDialog
        open={createOpen}
        defaultGoalId={goalId}
        goals={goals}
        onClose={() => setCreateOpen(false)}
        onCreated={(taskId) => {
          onTaskChanged();
          setDetailTaskId(taskId);
        }}
      />
      <TaskDeleteDialog
        taskId={deleteTaskId}
        onClose={() => setDeleteTaskId(null)}
        onDeleted={(deletedId) => {
          if (detailTaskId === deletedId) closeDetailNow();
          if (drawerTaskId === deletedId) setDrawerTaskId(null);
          onTaskChanged();
        }}
      />
      <ArtifactDetailDialog
        artifactId={detailArtifactId}
        onClose={() => setDetailArtifactId(null)}
      />
    </PageShell>
  );
}
