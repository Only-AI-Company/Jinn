import { ArrowUpToLine, CheckSquare, Clock, Link2, MoreHorizontal, Play, Trash2 } from "lucide-react";
import type { HTMLAttributes, ReactElement, RefObject } from "react";
import { canStartTaskNow, resolveTaskDisplayState, type TaskDisplayRing, type TaskListItem } from "@shared/taskIpc";
import { formatResourceRef } from "@shared/resourceRefs";
import { OwlAvatar } from "@/components/domains/OwlAvatar";
import { describeTaskSchedule } from "@/components/domains/TaskSchedulePicker";
import { Badge } from "@/components/ui/badge";
import { Checkbox } from "@/components/ui/checkbox";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/cn";
import { useAppStore } from "@/store/useAppStore";

/**
 * Dual-presentation workbench item (Linear alignment):
 * - ZERO wasted left gutter: no grip handle icon and no permanent empty checkbox column.
 * - Whole row / whole card supports press-and-hold drag (`rowDragProps`), while normal click
 *   opens detail directly. Inner buttons stop pointer propagation so they never trigger drag.
 */

export interface TaskCardProps {
  readonly task: TaskListItem;
  /** The parent stage's user-defined name; null hides the chip (never guessed). */
  readonly stageLabel?: string | null;
  /** `card` for 4-column board; `row` for Linear-style scannable tree/flat lists. */
  readonly variant?: "card" | "row";
  /** Keyboard J/K highlight state. */
  readonly highlighted?: boolean;
  /** Multi-select state. */
  readonly selected?: boolean;
  /** Only render the checkbox column once multi-select mode is active (zero idle gutter!). */
  readonly selectionActive?: boolean;
  /** Bound directly to the whole row / card for press-and-hold drag (`@dnd-kit/sortable`). */
  readonly rowDragProps?: HTMLAttributes<HTMLElement>;
  /** Shared ref that suppresses `onClick` right after a drag release. */
  readonly suppressClickRef?: RefObject<boolean>;
  readonly onOpen: (taskId: string) => void;
  /** Quick 1-click done/reopen toggle for ordinary non-running tasks. */
  readonly onToggleDone?: (task: TaskListItem) => void;
  /** Immediate execution trigger (`▶ 立即执行`). */
  readonly onStartNow?: (task: TaskListItem) => void;
  /** Quick priority change (`1/2/3`). */
  readonly onChangePriority?: (task: TaskListItem, priority: number) => void;
  /** Move task to top of manual queue. */
  readonly onMoveToTop?: (task: TaskListItem) => void;
  /** Toggle multi-select checkbox (also available from ⋯ menu or `X` key). */
  readonly onToggleSelect?: (taskId: string) => void;
  /** Safe delete trigger (opens TaskDeleteDialog). */
  readonly onDelete?: (taskId: string) => void;
}

function PriorityBars({ priority }: { readonly priority: number }): ReactElement {
  const tone = priority === 1 ? "text-destructive" : priority === 2 ? "text-primary" : "text-muted-foreground";
  return (
    <svg
      className={cn("size-3.5 shrink-0", tone)}
      viewBox="0 0 16 16"
      fill="currentColor"
      aria-label={`P${priority}`}
    >
      <rect x="2" y="9" width="2.6" height="4.5" rx="0.6" />
      <rect x="6.7" y="5.8" width="2.6" height="7.7" rx="0.6" opacity={priority <= 2 ? 1 : 0.25} />
      <rect x="11.4" y="2.5" width="2.6" height="11" rx="0.6" opacity={priority === 1 ? 1 : 0.25} />
    </svg>
  );
}

function StatusRing({ ring }: { readonly ring: TaskDisplayRing }): ReactElement {
  if (ring === "done") {
    return (
      <svg className="size-3.5 shrink-0 text-success" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <circle cx="8" cy="8" r="5.5" stroke="currentColor" strokeWidth="1.5" />
        <path d="M5.5 8.2l1.7 1.7 3.4-3.5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    );
  }
  if (ring === "attention") {
    return (
      <svg className="size-3.5 shrink-0 text-warning" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
        <circle cx="8" cy="8" r="5.5" />
        <circle cx="8" cy="8" r="2" fill="currentColor" stroke="none" />
      </svg>
    );
  }
  if (ring === "paused") {
    return (
      <svg className="size-3.5 shrink-0 text-muted-foreground" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
        <circle cx="8" cy="8" r="5.5" />
        <path d="M6.6 5.8v4.4M9.4 5.8v4.4" strokeLinecap="round" />
      </svg>
    );
  }
  if (ring === "active") {
    return (
      <svg className="size-3.5 shrink-0 text-primary" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <circle cx="8" cy="8" r="5.5" stroke="currentColor" strokeWidth="1.5" opacity="0.3" />
        <path d="M8 2.5A5.5 5.5 0 0113.5 8" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
        <circle cx="8" cy="8" r="2" fill="currentColor" />
      </svg>
    );
  }
  return (
    <svg className="size-3.5 shrink-0 text-muted-foreground" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeDasharray="2.4 2" aria-hidden="true">
      <circle cx="8" cy="8" r="5.5" />
    </svg>
  );
}

function QuickMenu({
  task,
  canStart,
  canQuickToggle,
  done,
  selected,
  onStartNow,
  onChangePriority,
  onMoveToTop,
  onToggleDone,
  onToggleSelect,
  onDelete,
}: {
  readonly task: TaskListItem;
  readonly canStart: boolean;
  readonly canQuickToggle: boolean;
  readonly done: boolean;
  readonly selected: boolean;
  readonly onStartNow?: (task: TaskListItem) => void;
  readonly onChangePriority?: (task: TaskListItem, priority: number) => void;
  readonly onMoveToTop?: (task: TaskListItem) => void;
  readonly onToggleDone?: (task: TaskListItem) => void;
  readonly onToggleSelect?: (taskId: string) => void;
  readonly onDelete?: (taskId: string) => void;
}): ReactElement | null {
  const hasAny = Boolean(
    (canStart && onStartNow) || onChangePriority || onMoveToTop || onToggleSelect || (canQuickToggle && onToggleDone) || onDelete,
  );
  if (!hasAny) return null;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label={`更多操作 ${task.title}`}
          title="快捷操作"
          onPointerDown={(e) => e.stopPropagation()}
          className="flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground opacity-0 transition-opacity hover:bg-background/80 hover:text-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none group-hover:opacity-100 data-[state=open]:opacity-100"
        >
          <MoreHorizontal className="size-3.5" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-[156px]">
        {canStart && onStartNow && (
          <DropdownMenuItem onSelect={() => onStartNow(task)}>
            <Play className="size-3.5 text-primary" />
            <span>立即执行</span>
          </DropdownMenuItem>
        )}
        {onMoveToTop && (
          <DropdownMenuItem onSelect={() => onMoveToTop(task)}>
            <ArrowUpToLine className="size-3.5 text-muted-foreground" />
            <span>置顶到队首</span>
          </DropdownMenuItem>
        )}
        {onChangePriority && (
          <>
            {task.priority !== 1 && (
              <DropdownMenuItem onSelect={() => onChangePriority(task, 1)}>
                <PriorityBars priority={1} />
                <span>设为 P1 高优</span>
              </DropdownMenuItem>
            )}
            {task.priority !== 2 && (
              <DropdownMenuItem onSelect={() => onChangePriority(task, 2)}>
                <PriorityBars priority={2} />
                <span>设为 P2 普通</span>
              </DropdownMenuItem>
            )}
            {task.priority !== 3 && (
              <DropdownMenuItem onSelect={() => onChangePriority(task, 3)}>
                <PriorityBars priority={3} />
                <span>设为 P3 低优</span>
              </DropdownMenuItem>
            )}
          </>
        )}
        {canQuickToggle && onToggleDone && (
          <DropdownMenuItem onSelect={() => onToggleDone(task)}>
            <span>{done ? "恢复待开始" : "标记已完成"}</span>
          </DropdownMenuItem>
        )}
        {onToggleSelect && (
          <DropdownMenuItem onSelect={() => onToggleSelect(task.id)}>
            <CheckSquare className="size-3.5 text-muted-foreground" />
            <span>{selected ? "取消选中" : "批量多选"}</span>
          </DropdownMenuItem>
        )}
        {onDelete && (
          <DropdownMenuItem
            onSelect={() => onDelete(task.id)}
            className="text-destructive data-[highlighted]:bg-destructive/10 data-[highlighted]:text-destructive"
          >
            <Trash2 className="size-3.5" />
            <span>删除任务</span>
          </DropdownMenuItem>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function TaskCard({
  task,
  stageLabel = null,
  variant = "card",
  highlighted = false,
  selected = false,
  selectionActive = false,
  rowDragProps,
  suppressClickRef,
  onOpen,
  onToggleDone,
  onStartNow,
  onChangePriority,
  onMoveToTop,
  onToggleSelect,
  onDelete,
}: TaskCardProps): ReactElement {
  const collab = task.collabSummary;
  const partnerJobs = useAppStore((s) => s.partnerJobs);
  const partners = useAppStore((s) => s.partners);
  const linkedJob = !collab && task.partnerJobId
    ? partnerJobs.find((job) => job.id === task.partnerJobId) ?? null
    : null;
  const linkedPartner = linkedJob
    ? partners.find((p) => p.id === linkedJob.partnerId) ?? null
    : null;
  const linkedJobActive = linkedJob !== null && (linkedJob.status === "queued" || linkedJob.status === "running");
  const linkedJobDoneAwaitingCheck = linkedJob?.status === "completed" && task.status !== "done" && task.status !== "cancelled";
  const done = task.status === "done";
  const cancelled = task.status === "cancelled";
  const waitingDepsCount = task.dependencySummary?.blockedByUnfinished ?? 0;
  const scheduleLabel = !done && !cancelled ? describeTaskSchedule(task.schedule) : null;
  const display = resolveTaskDisplayState({ status: task.status, collabSummary: collab });
  const needsAttention = display.needsAttention;
  const canQuickToggle = Boolean(onToggleDone && !collab && task.status !== "running" && !linkedJobActive && !cancelled);
  const startCheck = canStartTaskNow({
    status: task.status,
    collabSummary: collab,
    waitingDepsCount,
    linkedJobActive,
  });
  const canStart = Boolean(onStartNow && startCheck.allowed);
  const statusToneClass =
    display.tone === "success"
      ? "text-success"
      : display.tone === "warning"
        ? "text-warning"
        : display.tone === "accent"
          ? "text-primary"
          : "text-muted-foreground";
  const childPct = task.childProgress && task.childProgress.total > 0
    ? Math.round((task.childProgress.done / task.childProgress.total) * 100)
    : 0;

  const handleOpenClick = (): void => {
    if (suppressClickRef?.current) return;
    onOpen(task.id);
  };

  if (variant === "row") {
    return (
      <article
        {...rowDragProps}
        draggable={rowDragProps ? false : undefined}
        data-resource-ref={formatResourceRef({ kind: "task", target: task.id })}
        data-selected={selected ? "true" : undefined}
        className={cn(
          "group flex min-w-0 flex-1 items-center gap-1.5 rounded-lg px-2 transition-colors hover:bg-secondary/50",
          rowDragProps && "touch-none select-none",
          highlighted && "bg-secondary/65 ring-1 ring-primary/35",
          selected && "bg-primary/8",
        )}
      >
        {selectionActive && onToggleSelect && (
          <span
            onPointerDown={(e) => e.stopPropagation()}
            className="flex size-5 shrink-0 items-center justify-center"
          >
            <Checkbox
              checked={selected}
              aria-label={`选择任务 ${task.title}`}
              onCheckedChange={() => onToggleSelect(task.id)}
            />
          </span>
        )}

        {canQuickToggle ? (
          <button
            type="button"
            aria-label={`${done ? "重开" : "完成"}任务 ${task.title}`}
            title={done ? "点击重开任务" : "点击快速标记完成"}
            onPointerDown={(e) => e.stopPropagation()}
            onClick={() => onToggleDone?.(task)}
            className="flex size-6 shrink-0 items-center justify-center rounded-full transition-colors hover:bg-background/80 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
          >
            <StatusRing ring={display.ring} />
          </button>
        ) : (
          <span className="flex size-6 shrink-0 items-center justify-center">
            <StatusRing ring={display.ring} />
          </span>
        )}

        <button
          type="button"
          aria-label={`查看任务 ${task.title}`}
          onClick={handleOpenClick}
          className="flex min-w-0 flex-1 flex-wrap items-center justify-between gap-x-3 gap-y-1 py-2 pr-1 text-left focus-visible:rounded-md focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
        >
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <PriorityBars priority={task.priority} />
            <div className="min-w-0 flex-1">
              <div className="flex min-w-0 items-center gap-2">
                <span className={cn("truncate text-[13.5px] font-medium", done && "text-muted-foreground line-through")}>
                  {task.title}
                </span>
                {stageLabel && (
                  <span className="shrink-0 rounded-full bg-surface-recessed px-2 py-0.5 text-[10.5px] leading-none text-muted-foreground">
                    阶段：{stageLabel}
                  </span>
                )}
                {waitingDepsCount > 0 && !done && !cancelled && (
                  <span
                    className="inline-flex shrink-0 items-center gap-1 rounded-full bg-warning/12 px-2 py-0.5 text-[10.5px] leading-none text-warning"
                    title={`等待 ${waitingDepsCount} 个前置任务完成`}
                  >
                    <Link2 className="size-2.5" aria-hidden="true" />
                    <span>等前置 {waitingDepsCount}</span>
                  </span>
                )}
                {scheduleLabel && (
                  <span
                    className="hidden shrink-0 items-center gap-1 rounded-full bg-primary/10 px-2 py-0.5 text-[10.5px] leading-none text-primary sm:inline-flex"
                    title={`定时启动：${scheduleLabel}`}
                  >
                    <Clock className="size-2.5" aria-hidden="true" />
                    <span className="max-w-[140px] truncate">{scheduleLabel}</span>
                  </span>
                )}
              </div>
              {collab && !done && (
                <p className="mt-0.5 truncate text-[11.5px] text-muted-foreground" data-testid="collab-row-summary">
                  {collab.deliveryCount > 0 ? `第 ${collab.deliveryCount} 次交付 · ` : ""}
                  {collab.nextStep}
                </p>
              )}
              {task.blockedReason && !collab && (
                <p className="mt-0.5 truncate text-[11px] text-warning">受阻：{task.blockedReason}</p>
              )}
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-2 text-[11px]">
            {collab?.needsMe && <Badge variant="warning">待我处理</Badge>}
            {task.childProgress && (
              <span className="rounded-full bg-surface-recessed px-2 py-0.5 tabular-nums text-muted-foreground">
                {task.childProgress.done}/{task.childProgress.total}
              </span>
            )}
            <span className={cn("hidden shrink-0 sm:inline", statusToneClass)}>
              {display.label}
            </span>
            {collab?.handlerLabel && !done && (
              <span className={cn(
                "inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 leading-none",
                collab.needsMe ? "border-warning/45 bg-warning/10 text-warning" : "border-border bg-background/80 text-muted-foreground",
              )}>
                <span className="max-w-[96px] truncate">{collab.handlerLabel}</span>
                {collab.working && <span className="size-1.5 shrink-0 rounded-full bg-success" aria-hidden="true" />}
              </span>
            )}
            {linkedJob && !done && (
              <span className={cn(
                "inline-flex items-center gap-1.5 rounded-full border px-1.5 py-0.5 leading-none",
                linkedJobActive
                  ? "border-primary/40 bg-primary/8 text-foreground"
                  : linkedJobDoneAwaitingCheck
                    ? "border-success/40 bg-success/10 text-success"
                    : "border-border bg-background/80 text-muted-foreground",
              )}>
                <OwlAvatar avatar={linkedPartner?.avatar} size="xs" className="size-3.5 rounded-sm" />
                <span className="max-w-[84px] truncate">{linkedPartner?.name ?? linkedJob.partnerId}</span>
                {linkedJobActive && <span className="size-1.5 shrink-0 rounded-full bg-success" aria-hidden="true" />}
                {linkedJobDoneAwaitingCheck && <span className="shrink-0 text-[10px]">待验收</span>}
              </span>
            )}
            {task.dueAt && (
              <span className="hidden tabular-nums text-muted-foreground md:inline">{task.dueAt.slice(0, 10)}</span>
            )}
          </div>
        </button>

        <div className="flex shrink-0 items-center gap-0.5">
          {canStart && onStartNow && (
            <button
              type="button"
              aria-label={`立即执行 ${task.title}`}
              title="立即执行"
              onPointerDown={(e) => e.stopPropagation()}
              onClick={() => onStartNow(task)}
              className="flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground opacity-0 transition-opacity hover:bg-background/80 hover:text-primary focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none group-hover:opacity-100"
            >
              <Play className="size-3 fill-current" />
            </button>
          )}
          <QuickMenu
            task={task}
            canStart={canStart}
            canQuickToggle={canQuickToggle}
            done={done}
            selected={selected}
            onStartNow={onStartNow}
            onChangePriority={onChangePriority}
            onMoveToTop={onMoveToTop}
            onToggleDone={onToggleDone}
            onToggleSelect={onToggleSelect}
            onDelete={onDelete}
          />
          {onDelete && !onChangePriority && !onStartNow && (
            <button
              type="button"
              aria-label={`删除任务 ${task.title}`}
              title="删除任务"
              onPointerDown={(e) => e.stopPropagation()}
              onClick={() => onDelete(task.id)}
              className="flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground opacity-0 transition-opacity hover:bg-background/80 hover:text-destructive focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none group-hover:opacity-100"
            >
              <Trash2 className="size-3.5" />
            </button>
          )}
        </div>
      </article>
    );
  }

  return (
    <article
      {...rowDragProps}
      draggable={rowDragProps ? false : undefined}
      data-resource-ref={formatResourceRef({ kind: "task", target: task.id })}
      data-selected={selected ? "true" : undefined}
      className={cn(
        "group relative rounded-xl border bg-card transition-colors hover:border-primary/50",
        rowDragProps && "touch-none select-none",
        needsAttention ? "border-warning/55" : "border-border",
        selected && "ring-1 ring-primary",
      )}
    >
      <button
        type="button"
        aria-label={`查看任务 ${task.title}`}
        onClick={handleOpenClick}
        className="flex w-full flex-col gap-2 p-2.5 text-left outline-none focus-visible:rounded-xl focus-visible:ring-2 focus-visible:ring-ring"
      >
        <div className="flex items-center justify-between gap-1.5 text-[11px]">
          <div className="flex shrink-0 items-center gap-1.5">
            <PriorityBars priority={task.priority} />
            <span className={cn("shrink-0 font-medium", statusToneClass)}>
              {display.label}
            </span>
          </div>

          <div className="flex min-w-0 items-center gap-1">
            {collab?.handlerLabel && !done && (
              <span className={cn(
                "inline-flex min-w-0 items-center gap-1 rounded-full border px-1.5 py-0.5 text-[10.5px] leading-none",
                collab.needsMe ? "border-warning/45 bg-warning/10 text-warning" : "border-border bg-background/70 text-muted-foreground",
              )}>
                <span className="max-w-[72px] truncate">{collab.handlerLabel}</span>
                {collab.working && <span className="size-1.5 shrink-0 rounded-full bg-success" aria-hidden="true" />}
              </span>
            )}
            {linkedJob && !done && (
              <span className={cn(
                "inline-flex min-w-0 items-center gap-1 rounded-full border px-1.5 py-0.5 text-[10.5px] leading-none",
                linkedJobActive
                  ? "border-primary/40 bg-primary/8 text-foreground"
                  : linkedJobDoneAwaitingCheck
                    ? "border-success/40 bg-success/10 text-success"
                    : "border-border bg-background/70 text-muted-foreground",
              )}>
                <OwlAvatar avatar={linkedPartner?.avatar} size="xs" className="size-3.5 rounded-sm" />
                <span className="max-w-[68px] truncate">{linkedPartner?.name ?? linkedJob.partnerId}</span>
                {linkedJobActive && <span className="size-1.5 shrink-0 rounded-full bg-success" aria-hidden="true" />}
                {linkedJobDoneAwaitingCheck && <span className="shrink-0 text-[10px]">待验收</span>}
              </span>
            )}
          </div>
        </div>

        <p className={cn("line-clamp-2 break-words text-[13px] font-medium leading-[1.35]", done && "text-muted-foreground line-through")}>
          {task.title}
        </p>

        {task.childProgress && (
          <div className="space-y-1">
            <div className="h-1 overflow-hidden rounded-full bg-secondary">
              <div className="h-full rounded-full bg-primary transition-all" style={{ width: `${childPct}%` }} />
            </div>
            <div className="flex items-center justify-between text-[11px] tabular-nums text-muted-foreground">
              <span>子任务 {task.childProgress.done}/{task.childProgress.total}</span>
              <span>{childPct}%</span>
            </div>
          </div>
        )}

        {collab && !done && (
          <p className="line-clamp-2 text-[11px] leading-snug text-muted-foreground" data-testid="collab-row-summary">
            {collab.deliveryCount > 0 ? `第 ${collab.deliveryCount} 次交付 · ` : ""}
            {collab.nextStep}
          </p>
        )}

        {(collab?.needsMe || task.parentTaskId || stageLabel || waitingDepsCount > 0 || scheduleLabel || task.dueAt || task.blockedReason) && (
          <div className="flex flex-wrap items-center gap-1 text-[10.5px]">
            {collab?.needsMe && (
              <Badge variant="warning" className="px-1.5 py-0.5 text-[10px] leading-none">待我处理</Badge>
            )}
            {task.parentTaskId && (
              <span className="rounded-full bg-surface-recessed px-1.5 py-0.5 leading-none text-muted-foreground">
                子任务
              </span>
            )}
            {waitingDepsCount > 0 && !done && !cancelled && (
              <span className="inline-flex items-center gap-1 rounded-full bg-warning/12 px-1.5 py-0.5 leading-none text-warning">
                <Link2 className="size-2.5" aria-hidden="true" />
                <span>等前置 {waitingDepsCount}</span>
              </span>
            )}
            {scheduleLabel && (
              <span className="inline-flex items-center gap-1 rounded-full bg-primary/10 px-1.5 py-0.5 leading-none text-primary">
                <Clock className="size-2.5" aria-hidden="true" />
                <span className="max-w-[120px] truncate">{scheduleLabel}</span>
              </span>
            )}
            {stageLabel && (
              <span className="rounded-full bg-surface-recessed px-1.5 py-0.5 leading-none text-muted-foreground">
                阶段：{stageLabel}
              </span>
            )}
            {task.dueAt && (
              <span className="rounded-full bg-surface-recessed px-1.5 py-0.5 leading-none tabular-nums text-muted-foreground">
                截止 {task.dueAt.slice(0, 10)}
              </span>
            )}
            {task.blockedReason && (
              <span className="max-w-full truncate rounded-full bg-warning/10 px-1.5 py-0.5 leading-none text-warning">
                受阻：{task.blockedReason}
              </span>
            )}
          </div>
        )}
      </button>

      <div className="pointer-events-none absolute top-1.5 right-1.5 flex items-center gap-0.5 rounded-md bg-transparent transition-colors group-hover:pointer-events-auto group-hover:bg-card/95 group-hover:shadow-2xs group-hover:ring-1 group-hover:ring-border/60 group-focus-within:pointer-events-auto group-focus-within:bg-card/95 group-focus-within:shadow-2xs group-focus-within:ring-1 group-focus-within:ring-border/60">
        {canStart && onStartNow && (
          <button
            type="button"
            aria-label={`立即执行 ${task.title}`}
            title="立即执行"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={() => onStartNow(task)}
            className="flex size-6 items-center justify-center rounded-md text-muted-foreground opacity-0 transition-opacity hover:bg-surface-recessed hover:text-primary focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none group-hover:opacity-100"
          >
            <Play className="size-3 fill-current" />
          </button>
        )}
        <QuickMenu
          task={task}
          canStart={canStart}
          canQuickToggle={canQuickToggle}
          done={done}
          selected={selected}
          onStartNow={onStartNow}
          onChangePriority={onChangePriority}
          onMoveToTop={onMoveToTop}
          onToggleDone={onToggleDone}
          onToggleSelect={onToggleSelect}
          onDelete={onDelete}
        />
      </div>
    </article>
  );
}
