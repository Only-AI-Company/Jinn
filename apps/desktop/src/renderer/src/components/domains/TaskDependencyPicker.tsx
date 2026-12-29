import { Check, Link2, Plus, Search, X } from "lucide-react";
import { useEffect, useMemo, useState, type ReactElement } from "react";
import type { TaskDependencySummary } from "@shared/domain";
import { TASK_STATUS_LABELS } from "@shared/resourceLabels";
import type { TaskListItem } from "@shared/taskIpc";
import { Button } from "@/components/ui/button";
import { getJinnApi } from "@/lib/bridge";
import { cn } from "@/lib/cn";

export interface TaskDependencyPickerProps {
  /** Exclude this task from candidates (when editing an existing task). */
  readonly excludeTaskId?: string | null;
  /** Currently selected dependency IDs. */
  readonly selectedIds: readonly string[];
  /** Optional known dependency metadata (for displaying labels immediately before candidates load). */
  readonly knownDependencies?: readonly TaskDependencySummary[];
  readonly disabled?: boolean;
  readonly onChange: (nextIds: readonly string[]) => void;
  readonly onOpenTask?: (taskId: string) => void;
}

/**
 * Clean peer-dependency (`blocked by`) selector: shows selected upstream tasks as chips with
 * status dots and lets users pick any other task (running tasks listed first) in one click.
 */
export function TaskDependencyPicker({
  excludeTaskId,
  selectedIds,
  knownDependencies = [],
  disabled,
  onChange,
  onOpenTask,
}: TaskDependencyPickerProps): ReactElement {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [candidates, setCandidates] = useState<readonly TaskListItem[]>([]);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!open && selectedIds.length === 0) return;
    const api = getJinnApi();
    if (!api) return;
    let alive = true;
    setLoading(true);
    void api.goals
      .pageTasks({ limit: 80 })
      .then((page) => {
        if (!alive) return;
        setCandidates(page.items.filter((item) => item.id !== excludeTaskId && item.status !== "cancelled"));
      })
      .catch(() => {
        if (alive) setCandidates([]);
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => { alive = false; };
  }, [open, excludeTaskId, selectedIds.length]);

  const labelMap = useMemo(() => {
    const map = new Map<string, TaskDependencySummary>();
    for (const dep of knownDependencies) map.set(dep.id, dep);
    for (const item of candidates) {
      map.set(item.id, { id: item.id, title: item.title, status: item.status, priority: item.priority });
    }
    return map;
  }, [knownDependencies, candidates]);

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const list = needle
      ? candidates.filter((item) => item.title.toLowerCase().includes(needle) || item.id.toLowerCase().includes(needle))
      : candidates;
    // Running / active tasks first so "depend on the currently running task" is always 1 click away!
    return [...list].sort((a, b) => {
      const rank = (s: string): number => (s === "running" ? 0 : s === "waiting" ? 1 : s === "pending" ? 2 : s === "blocked" ? 3 : 4);
      return rank(a.status) - rank(b.status) || a.priority - b.priority;
    });
  }, [candidates, query]);

  const toggle = (taskId: string): void => {
    if (selectedIds.includes(taskId)) {
      onChange(selectedIds.filter((id) => id !== taskId));
    } else {
      onChange([...selectedIds, taskId]);
    }
  };

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-1.5">
        {selectedIds.map((id) => {
          const info = labelMap.get(id);
          const done = info?.status === "done";
          return (
            <span
              key={id}
              className={cn(
                "inline-flex h-7 max-w-[260px] items-center gap-1.5 rounded-full px-2.5 text-[11.5px]",
                done ? "bg-success/12 text-success" : "bg-warning/12 text-warning",
              )}
            >
              <span className={cn("size-1.5 shrink-0 rounded-full", done ? "bg-success" : "bg-warning")} />
              {onOpenTask ? (
                <button
                  type="button"
                  onClick={() => onOpenTask(id)}
                  className="truncate text-left hover:underline"
                  title={info ? `${info.title}（${TASK_STATUS_LABELS[info.status]}）` : id}
                >
                  {info?.title ?? id}
                </button>
              ) : (
                <span className="truncate">{info?.title ?? id}</span>
              )}
              {info && !done && (
                <span className="shrink-0 text-[10px] opacity-80">{TASK_STATUS_LABELS[info.status]}</span>
              )}
              {!disabled && (
                <button
                  type="button"
                  aria-label={`移除前置依赖 ${info?.title ?? id}`}
                  onClick={() => onChange(selectedIds.filter((item) => item !== id))}
                  className="rounded-full p-0.5 opacity-70 hover:bg-background/50 hover:opacity-100"
                >
                  <X className="size-3" />
                </button>
              )}
            </span>
          );
        })}

        {!disabled && (
          <Button
            type="button"
            size="xs"
            variant="ghost"
            onClick={() => setOpen((v) => !v)}
            className="h-7 rounded-full bg-surface-recessed px-2.5 text-[11.5px] text-muted-foreground hover:text-foreground"
          >
            <Plus className="size-3" />
            <span>{selectedIds.length > 0 ? "调整前置" : "选择前置任务"}</span>
          </Button>
        )}
      </div>

      {open && !disabled && (
        <div className="space-y-2 rounded-xl border border-border/80 bg-background p-2.5 shadow-sm">
          <div className="flex items-center gap-1.5 rounded-full bg-surface-recessed px-2.5 py-1">
            <Search className="size-3.5 shrink-0 text-muted-foreground" />
            <input
              type="text"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="搜索前置任务…"
              className="w-full bg-transparent text-xs text-foreground placeholder:text-muted-foreground/70 focus:outline-none"
            />
            <button
              type="button"
              aria-label="收起前置选择器"
              onClick={() => setOpen(false)}
              className="text-[11px] text-muted-foreground hover:text-foreground"
            >
              完成
            </button>
          </div>
          <div className="max-h-44 space-y-0.5 overflow-y-auto">
            {loading ? (
              <p className="py-3 text-center text-[11px] text-muted-foreground">正在加载可选任务…</p>
            ) : filtered.length === 0 ? (
              <p className="py-3 text-center text-[11px] text-muted-foreground">暂无可选前置任务</p>
            ) : (
              filtered.map((item) => {
                const picked = selectedIds.includes(item.id);
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => toggle(item.id)}
                    className={cn(
                      "flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs transition-colors",
                      picked ? "bg-primary/10 text-foreground" : "text-foreground/85 hover:bg-surface-recessed",
                    )}
                  >
                    <Link2 className="size-3 shrink-0 text-muted-foreground" />
                    <span className="min-w-0 flex-1 truncate">{item.title}</span>
                    <span className="shrink-0 text-[10.5px] text-muted-foreground">
                      P{item.priority} · {TASK_STATUS_LABELS[item.status]}
                    </span>
                    {picked && <Check className="size-3.5 shrink-0 text-primary" />}
                  </button>
                );
              })
            )}
          </div>
        </div>
      )}
    </div>
  );
}
