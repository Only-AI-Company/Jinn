import { ArrowUpRight, ChevronRight } from "lucide-react";
import { useCallback, useEffect, useState, type ReactElement } from "react";
import type { TaskRecord } from "@shared/domain";
import { resolveTaskDisplayState, type TaskListItem } from "@shared/taskIpc";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { getJinnApi } from "@/lib/bridge";
import { cn } from "@/lib/cn";
import { useDomainRevision } from "@/lib/useDomainRevision";
import { useAppStore } from "@/store/useAppStore";

interface GoalTaskListProps {
  readonly goalId: string;
  readonly tasks: readonly TaskListItem[];
  /** Server-side open / total counts for this goal so the header never misstates progress. */
  readonly openTotal?: number;
  readonly tasksTotal?: number;
  /** Opens the selected task directly inside the shared `SubTaskDrawer`. */
  readonly onOpenTask?: (taskId: string) => void;
}

const PRIORITY_LABELS: Readonly<Record<number, string>> = { 1: "P1", 2: "P2", 3: "P3" };

function isOpen(task: TaskRecord): boolean {
  return task.status !== "done" && task.status !== "cancelled";
}

/**
 * Compact read-only Task summary folded under a Goal card.
 * All creation, editing, deletion, ordering, and collaboration happen in one unified place —
 * the Task Workbench (`ResourceLibraryPage`) — clicking any task jumps straight there.
 */
export function GoalTaskList({ goalId, tasks, openTotal, tasksTotal, onOpenTask }: GoalTaskListProps): ReactElement {
  const [expanded, setExpanded] = useState(tasks.length > 0);
  const [items, setItems] = useState<readonly TaskListItem[]>(tasks);
  const [total, setTotal] = useState(tasksTotal ?? tasks.length);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadedFull, setLoadedFull] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  const focusResource = useAppStore((state) => state.focusResource);
  const setPage = useAppStore((state) => state.setPage);
  const setResourceLibraryGoal = useAppStore((state) => state.setResourceLibraryGoal);

  useEffect(() => {
    if (!loadedFull) {
      setItems(tasks);
      setTotal(tasksTotal ?? tasks.length);
    }
  }, [tasks, tasksTotal, loadedFull]);

  const reload = useCallback(async (mode: "preview" | "firstPage" | "more", cursor?: string | null): Promise<void> => {
    const api = getJinnApi();
    if (!api) return;
    try {
      if (mode === "preview") {
        const page = await api.goals.pageTasks({ goalId, limit: 6 });
        setItems(page.items);
        setTotal(page.total);
        setNextCursor(null);
        setHasMore(page.hasMore && expanded);
        setLoadedFull(expanded);
      } else if (mode === "firstPage") {
        const page = await api.goals.pageTasks({ goalId, limit: 50 });
        setItems(page.items);
        setTotal(page.total);
        setNextCursor(page.nextCursor);
        setHasMore(page.hasMore);
        setLoadedFull(true);
      } else {
        setLoadingMore(true);
        const page = await api.goals.pageTasks({ goalId, limit: 50, cursor: cursor ?? null });
        setItems((current) => {
          const seen = new Set(current.map((item) => item.id));
          return [...current, ...page.items.filter((item) => !seen.has(item.id))];
        });
        setTotal(page.total);
        setNextCursor(page.nextCursor);
        setHasMore(page.hasMore);
      }
      setLoadError(null);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : "任务列表刷新失败；已显示的内容保留。");
    } finally {
      setLoadingMore(false);
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [goalId, expanded]);

  useDomainRevision(["goals"], async () => {
    await reload(expanded ? "firstPage" : "preview");
  });

  const toggleExpanded = (): void => {
    const next = !expanded;
    setExpanded(next);
    void reload(next ? "firstPage" : "preview");
  };

  const openInWorkbench = (taskId?: string): void => {
    setResourceLibraryGoal(goalId);
    if (taskId) {
      void focusResource(`task:${taskId}`, "resources");
      return;
    }
    setPage("resources");
  };

  const openCount = loadedFull ? items.filter(isOpen).length : (openTotal ?? items.filter(isOpen).length);

  return (
    <div className="pt-1">
      <div className="flex items-center justify-between gap-2">
        <button
          type="button"
          aria-expanded={expanded}
          onClick={toggleExpanded}
          className="flex min-w-0 flex-1 items-center gap-1.5 rounded-lg px-2 py-1 text-left text-xs font-medium text-muted-foreground transition-colors hover:bg-background/70 hover:text-foreground"
        >
          <ChevronRight className={cn("size-3.5 shrink-0 transition-transform", expanded && "rotate-90")} />
          <span>关联任务（进行中 {openCount} / 共 {total} 条）</span>
        </button>
        <button
          type="button"
          onClick={() => openInWorkbench()}
          className="inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-[11px] text-muted-foreground transition-colors hover:bg-background/70 hover:text-foreground"
        >
          <span>在任务工作台管理</span>
          <ArrowUpRight className="size-3" />
        </button>
      </div>

      {expanded && (
        <div className="mt-2 flex flex-col gap-1">
          {loadError && (
            <div role="alert" className="flex items-center justify-between gap-2 rounded-xl bg-destructive/8 px-3 py-2 text-[11px] text-destructive">
              <span>{loadError}</span>
              <Button size="xs" variant="ghost" onClick={() => void reload(loadedFull ? "firstPage" : "preview")}>重试</Button>
            </div>
          )}
          {items.length === 0 && !loadError && (
            <p className="px-2 py-2 text-[11px] text-muted-foreground">
              该目标下还没有任务。可前往任务工作台创建，或在对话中让助手编排。
            </p>
          )}
          {items.map((task) => {
            const closed = !isOpen(task);
            const display = resolveTaskDisplayState({ status: task.status, collabSummary: task.collabSummary });
            return (
              <button
                key={task.id}
                type="button"
                data-resource-ref={`task:${task.id}`}
                aria-label={`查看任务 ${task.title}`}
                onClick={() => (onOpenTask ? onOpenTask(task.id) : openInWorkbench(task.id))}
                className="flex w-full items-start justify-between gap-2 rounded-xl px-2.5 py-1.5 text-left transition-colors hover:bg-background/80 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className={cn("truncate text-[12.5px] font-medium", closed && "text-muted-foreground line-through")}>
                      {task.title}
                    </span>
                    <Badge variant={display.tone}>{display.label}</Badge>
                    {task.childProgress && task.childProgress.total > 0 && (
                      <span className="text-[10.5px] tabular-nums text-muted-foreground">
                        {task.childProgress.done}/{task.childProgress.total}
                      </span>
                    )}
                    <span className="text-[10.5px] tabular-nums text-muted-foreground">
                      {PRIORITY_LABELS[task.priority] ?? "P2"}
                    </span>
                  </div>
                  {task.collabSummary && (
                    <p className="mt-0.5 truncate text-[11px] text-foreground/80">
                      {task.collabSummary.deliveryCount > 0 ? `第 ${task.collabSummary.deliveryCount} 次交付 · ` : ""}
                      {task.collabSummary.handlerLabel ? `${task.collabSummary.handlerLabel} · ` : ""}
                      {task.collabSummary.nextStep}
                    </p>
                  )}
                </div>
                <ArrowUpRight className="mt-1 size-3.5 shrink-0 text-muted-foreground/70" />
              </button>
            );
          })}

          {hasMore && (
            <Button
              size="xs"
              variant="secondary"
              disabled={loadingMore}
              onClick={() => void reload("more", nextCursor)}
            >
              {loadingMore ? "正在加载…" : `加载更多（已加载 ${items.length} / 共 ${total} 条）`}
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
