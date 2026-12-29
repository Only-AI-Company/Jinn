import {
  DndContext,
  DragOverlay,
  PointerSensor,
  closestCorners,
  useDroppable,
  useSensor,
  useSensors,
  type DragEndEvent,
  type DragStartEvent,
} from "@dnd-kit/core";
import { SortableContext, arrayMove, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { Plus } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type ReactElement, type RefObject } from "react";
import { toast } from "sonner";
import type { TaskBoardBucket, TaskListItem } from "@shared/taskIpc";
import { TASK_BOARD_BUCKET_LABELS } from "@shared/resourceLabels";
import { ErrorBanner } from "@/components/domains/ErrorBanner";
import { Button } from "@/components/ui/button";
import { getJinnApi } from "@/lib/bridge";
import { cn } from "@/lib/cn";
import { ipcErrorMessage } from "@/lib/ipcError";
import { useDomainRevision } from "@/lib/useDomainRevision";
import { TaskCard } from "./TaskCard";
import { boardQueryOf, DEFAULT_BOARD_DONE_DAYS, type TaskWorkbenchScope } from "./model";
import { useTaskListPage } from "./useTaskListPage";

/**
 * Interactive 4-column lifecycle Kanban board powered by `@dnd-kit`:
 * - Drag cards vertically inside a column to persist manual execution order (`sort_order`).
 * - Drag cards across columns to transition ordinary tasks (plan / active via startTaskNow / done);
 *   collaboration & dependency invariants stay fail-closed with clear Chinese feedback.
 */

const BOARD_BUCKETS: readonly TaskBoardBucket[] = ["plan", "active", "review", "done"];

function BucketIcon({ bucket }: { readonly bucket: TaskBoardBucket }): ReactElement {
  if (bucket === "plan") {
    return (
      <svg className="size-3.5 shrink-0 text-muted-foreground" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeDasharray="2.4 2" aria-hidden="true">
        <circle cx="8" cy="8" r="5.5" />
      </svg>
    );
  }
  if (bucket === "active") {
    return (
      <svg className="size-3.5 shrink-0 text-primary" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <circle cx="8" cy="8" r="5.5" stroke="currentColor" strokeWidth="1.5" opacity="0.3" />
        <path d="M8 2.5A5.5 5.5 0 0113.5 8" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
        <circle cx="8" cy="8" r="2" fill="currentColor" />
      </svg>
    );
  }
  if (bucket === "review") {
    return (
      <svg className="size-3.5 shrink-0 text-warning" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
        <circle cx="8" cy="8" r="5.5" />
        <circle cx="8" cy="8" r="2" fill="currentColor" stroke="none" />
      </svg>
    );
  }
  return (
    <svg className="size-3.5 shrink-0 text-success" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <circle cx="8" cy="8" r="6" fill="currentColor" opacity="0.16" />
      <circle cx="8" cy="8" r="5.5" stroke="currentColor" strokeWidth="1.5" />
      <path d="M5.5 8.2l1.7 1.7 3.4-3.5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

export interface TaskBoardProps {
  readonly scope: TaskWorkbenchScope;
  readonly onOpenTask: (taskId: string) => void;
  readonly onToggleDone?: (task: TaskListItem) => void;
  readonly onStartNow?: (task: TaskListItem) => void;
  readonly onChangePriority?: (task: TaskListItem, priority: number) => void;
  readonly onMoveToTop?: (task: TaskListItem) => void;
  readonly onDeleteTask?: (taskId: string) => void;
  readonly onCreateTask?: () => void;
  /** Bumping this re-checks every column after a page-level action (加载后回查). */
  readonly refreshKey: number;
}

function SortableBoardCard({
  bucket,
  task,
  suppressClickRef,
  onOpenTask,
  onToggleDone,
  onStartNow,
  onChangePriority,
  onMoveToTop,
  onDeleteTask,
}: {
  readonly bucket: TaskBoardBucket;
  readonly task: TaskListItem;
  readonly suppressClickRef: RefObject<boolean>;
  readonly onOpenTask: (taskId: string) => void;
  readonly onToggleDone?: (task: TaskListItem) => void;
  readonly onStartNow?: (task: TaskListItem) => void;
  readonly onChangePriority?: (task: TaskListItem, priority: number) => void;
  readonly onMoveToTop?: (task: TaskListItem) => void;
  readonly onDeleteTask?: (taskId: string) => void;
}): ReactElement {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: task.id,
    data: { bucket, task },
  });
  const style = {
    transform: CSS.Transform.toString(transform),
    transition,
  };
  return (
    <div ref={setNodeRef} style={style} className={cn(isDragging && "opacity-35")}>
      <TaskCard
        task={task}
        rowDragProps={{
          "aria-roledescription": attributes["aria-roledescription"],
          "aria-describedby": attributes["aria-describedby"],
          ...listeners,
        }}
        suppressClickRef={suppressClickRef}
        onOpen={onOpenTask}
        onToggleDone={onToggleDone}
        onStartNow={onStartNow}
        onChangePriority={onChangePriority}
        onMoveToTop={onMoveToTop}
        onDelete={onDeleteTask}
      />
    </div>
  );
}

function BoardColumn({
  bucket,
  scope,
  showAllDone,
  onToggleShowAllDone,
  suppressClickRef,
  onOpenTask,
  onToggleDone,
  onStartNow,
  onChangePriority,
  onMoveToTop,
  onDeleteTask,
  onCreateTask,
  onItemsReported,
  onRegisterReorder,
  refreshKey,
}: {
  readonly bucket: TaskBoardBucket;
  readonly scope: TaskWorkbenchScope;
  readonly showAllDone: boolean;
  readonly onToggleShowAllDone: () => void;
  readonly suppressClickRef: RefObject<boolean>;
  readonly onOpenTask: (taskId: string) => void;
  readonly onToggleDone?: (task: TaskListItem) => void;
  readonly onStartNow?: (task: TaskListItem) => void;
  readonly onChangePriority?: (task: TaskListItem, priority: number) => void;
  readonly onMoveToTop?: (task: TaskListItem) => void;
  readonly onDeleteTask?: (taskId: string) => void;
  readonly onCreateTask?: () => void;
  readonly onItemsReported: (bucket: TaskBoardBucket, items: readonly TaskListItem[]) => void;
  readonly onRegisterReorder: (bucket: TaskBoardBucket, fn: (orderedIds: readonly string[]) => void) => void;
  readonly refreshKey: number;
}): ReactElement {
  const { state, reload, loadMore, reorderLocal } = useTaskListPage(
    boardQueryOf(scope, bucket, { showAllDone }),
    refreshKey,
  );
  const quietReload = useCallback((): Promise<void> => reload(true), [reload]);
  useDomainRevision(["goals"], quietReload);
  const { setNodeRef, isOver } = useDroppable({ id: `bucket:${bucket}`, data: { bucket } });
  const doneWindowActive = bucket === "done" && scope.search.trim() === "";

  useEffect(() => {
    onItemsReported(bucket, state.items);
  }, [bucket, state.items, onItemsReported]);

  useEffect(() => {
    onRegisterReorder(bucket, reorderLocal);
  }, [bucket, reorderLocal, onRegisterReorder]);

  return (
    <section
      ref={setNodeRef}
      aria-label={`${TASK_BOARD_BUCKET_LABELS[bucket]}列`}
      className={cn(
        "flex min-w-0 flex-col gap-2 rounded-xl border bg-surface-recessed/45 p-2 transition-colors",
        isOver ? "border-primary/60 bg-primary/5" : "border-border/70",
      )}
    >
      <div className="flex items-center justify-between gap-1.5 px-1 py-0.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <BucketIcon bucket={bucket} />
          <h3 className="truncate text-[12.5px] font-semibold text-foreground/90">{TASK_BOARD_BUCKET_LABELS[bucket]}</h3>
          <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground">{state.total}</span>
        </div>
        {bucket === "plan" && onCreateTask && (
          <Button size="icon-xs" variant="ghost" aria-label="在待规划列新建任务" onClick={onCreateTask}>
            <Plus className="size-3.5" />
          </Button>
        )}
        {doneWindowActive && (
          <button
            type="button"
            onClick={onToggleShowAllDone}
            title={showAllDone ? `切回仅看近 ${DEFAULT_BOARD_DONE_DAYS} 天已完成` : `默认仅展示近 ${DEFAULT_BOARD_DONE_DAYS} 天已完成，点击查看全部`}
            className="shrink-0 rounded-md px-1.5 py-0.5 text-[10.5px] text-muted-foreground transition-colors hover:bg-background/80 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
          >
            {showAllDone ? "全部" : `近 ${DEFAULT_BOARD_DONE_DAYS} 天`}
          </button>
        )}
      </div>

      {state.loading && !state.loaded ? (
        <p className="py-8 text-center text-[11px] text-muted-foreground">正在读取…</p>
      ) : state.error && state.items.length === 0 ? (
        <ErrorBanner
          whatHappened={state.error}
          whatToDo="点击重试重新读取这一列。"
          whatIsSafe="任务记录没有被改动。"
          onRetry={() => void reload()}
        />
      ) : state.items.length === 0 ? (
        <div className="flex flex-col items-center gap-1.5 rounded-lg border border-dashed border-border/60 px-2 py-7 text-center text-[11px] text-muted-foreground/80">
          <span>{doneWindowActive && !showAllDone ? `近 ${DEFAULT_BOARD_DONE_DAYS} 天无已完成` : "—"}</span>
          {doneWindowActive && !showAllDone && (
            <Button size="xs" variant="ghost" onClick={onToggleShowAllDone}>
              查看更早
            </Button>
          )}
        </div>
      ) : (
        <>
          <SortableContext items={state.items.map((item) => item.id)} strategy={verticalListSortingStrategy}>
            <div className="flex flex-col gap-2">
              {state.items.map((task) => (
                <SortableBoardCard
                  key={task.id}
                  bucket={bucket}
                  task={task}
                  suppressClickRef={suppressClickRef}
                  onOpenTask={onOpenTask}
                  onToggleDone={onToggleDone}
                  onStartNow={onStartNow}
                  onChangePriority={onChangePriority}
                  onMoveToTop={onMoveToTop}
                  onDeleteTask={onDeleteTask}
                />
              ))}
            </div>
          </SortableContext>
          {state.error && (
            <div className="space-y-1 px-1">
              <p role="alert" className="text-[11px] text-warning">{state.error}</p>
              <Button size="xs" variant="ghost" onClick={() => void reload(true)}>重试刷新</Button>
            </div>
          )}
          {state.hasMore && (
            <Button size="xs" variant="secondary" disabled={state.loadingMore} onClick={() => void loadMore()}>
              {state.loadingMore ? "正在加载…" : `加载更多（已加载 ${state.items.length} / 共 ${state.total} 条）`}
            </Button>
          )}
          {doneWindowActive && !showAllDone && !state.hasMore && (
            <button
              type="button"
              onClick={onToggleShowAllDone}
              className="w-full rounded-lg py-1 text-center text-[11px] text-muted-foreground/85 transition-colors hover:bg-background/70 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
            >
              查看 {DEFAULT_BOARD_DONE_DAYS} 天前已完成
            </button>
          )}
        </>
      )}
    </section>
  );
}

export function TaskBoard({
  scope,
  onOpenTask,
  onToggleDone,
  onStartNow,
  onChangePriority,
  onMoveToTop,
  onDeleteTask,
  onCreateTask,
  refreshKey,
}: TaskBoardProps): ReactElement {
  const [columnItems, setColumnItems] = useState<Partial<Record<TaskBoardBucket, readonly TaskListItem[]>>>({});
  const [activeTask, setActiveTask] = useState<TaskListItem | null>(null);
  const [localBump, setLocalBump] = useState(0);
  const [showAllDone, setShowAllDone] = useState(false);
  const suppressClickRef = useRef(false);
  const reorderByBucket = useRef<Partial<Record<TaskBoardBucket, (ids: readonly string[]) => void>>>({});
  const toggleShowAllDone = useCallback(() => setShowAllDone((prev) => !prev), []);

  // Press-and-hold (180ms) activates drag; quick click opens detail cleanly.
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { delay: 180, tolerance: 6 } }));

  const reportItems = useCallback((bucket: TaskBoardBucket, items: readonly TaskListItem[]) => {
    setColumnItems((prev) => (prev[bucket] === items ? prev : { ...prev, [bucket]: items }));
  }, []);

  const registerReorder = useCallback((bucket: TaskBoardBucket, fn: (ids: readonly string[]) => void) => {
    reorderByBucket.current[bucket] = fn;
  }, []);

  const handleDragStart = (event: DragStartEvent): void => {
    suppressClickRef.current = true;
    const task = event.active.data.current?.task as TaskListItem | undefined;
    setActiveTask(task ?? null);
  };

  const clearDragGuard = (): void => {
    setActiveTask(null);
    window.setTimeout(() => {
      suppressClickRef.current = false;
    }, 100);
  };

  const handleDragEnd = async (event: DragEndEvent): Promise<void> => {
    clearDragGuard();
    const { active, over } = event;
    if (!over) return;
    const activeData = active.data.current as { bucket?: TaskBoardBucket; task?: TaskListItem } | undefined;
    const sourceBucket = activeData?.bucket;
    const task = activeData?.task;
    if (!sourceBucket || !task) return;

    const overId = String(over.id);
    const targetBucket: TaskBoardBucket | undefined = overId.startsWith("bucket:")
      ? (overId.slice("bucket:".length) as TaskBoardBucket)
      : (over.data.current as { bucket?: TaskBoardBucket } | undefined)?.bucket;
    if (!targetBucket) return;

    const api = getJinnApi();
    if (!api) return;

    // 1. Same-column drag → instant optimistic reorder + persist manual execution order (`sort_order`).
    if (sourceBucket === targetBucket) {
      if (active.id === over.id || overId.startsWith("bucket:")) return;
      const items = columnItems[sourceBucket] ?? [];
      const oldIndex = items.findIndex((item) => item.id === String(active.id));
      const newIndex = items.findIndex((item) => item.id === overId);
      if (oldIndex < 0 || newIndex < 0 || oldIndex === newIndex) return;
      const reordered = arrayMove([...items], oldIndex, newIndex);
      const ids = reordered.map((item) => item.id);
      reorderByBucket.current[sourceBucket]?.(ids);
      try {
        await api.goals.reorderTasks(ids);
      } catch (cause) {
        toast.error(`调整顺位失败：${ipcErrorMessage(cause)}`);
        setLocalBump((v) => v + 1);
      }
      return;
    }

    // 2. Cross-column drag → transition lifecycle honestly (never bypass collaboration/run guards).
    try {
      if (targetBucket === "review") {
        toast.error("验收阶段由执行者提交交付后进入，无法手动拖入。");
        return;
      }
      if (task.collabSummary) {
        toast.error("协作任务的状态由协作流程与验收控制，请点进任务详情推进。");
        return;
      }
      if (targetBucket === "plan") {
        await api.goals.upsertTask({ id: task.id, status: "pending" });
        toast.success(`已将「${task.title}」移回待规划`);
      } else if (targetBucket === "active") {
        await api.goals.startTaskNow(task.id);
        toast.success(`已唤醒执行「${task.title}」`);
      } else if (targetBucket === "done") {
        await api.goals.upsertTask({ id: task.id, status: "done" });
        toast.success(`已完成「${task.title}」`);
      }
      setLocalBump((v) => v + 1);
    } catch (cause) {
      toast.error(ipcErrorMessage(cause));
    }
  };

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={closestCorners}
      onDragStart={handleDragStart}
      onDragCancel={clearDragGuard}
      onDragEnd={(event) => void handleDragEnd(event)}
    >
      <div data-testid="task-board" className="w-full overflow-x-auto pb-2">
        <div className="grid min-w-[660px] grid-cols-4 items-start gap-2.5">
          {BOARD_BUCKETS.map((bucket) => (
            <BoardColumn
              key={bucket}
              bucket={bucket}
              scope={scope}
              showAllDone={showAllDone}
              onToggleShowAllDone={toggleShowAllDone}
              suppressClickRef={suppressClickRef}
              onOpenTask={onOpenTask}
              onToggleDone={onToggleDone}
              onStartNow={onStartNow}
              onChangePriority={onChangePriority}
              onMoveToTop={onMoveToTop}
              onDeleteTask={onDeleteTask}
              onCreateTask={onCreateTask}
              onItemsReported={reportItems}
              onRegisterReorder={registerReorder}
              refreshKey={refreshKey + localBump}
            />
          ))}
        </div>
      </div>
      <DragOverlay>
        {activeTask && (
          <div className="w-[216px] rotate-1 opacity-95 shadow-xl">
            <TaskCard task={activeTask} onOpen={() => undefined} />
          </div>
        )}
      </DragOverlay>
    </DndContext>
  );
}
