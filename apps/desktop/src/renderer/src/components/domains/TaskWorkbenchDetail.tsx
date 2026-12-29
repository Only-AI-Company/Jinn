import {
  DndContext,
  PointerSensor,
  closestCenter,
  useDroppable,
  useSensor,
  useSensors,
  type DragEndEvent,
} from "@dnd-kit/core";
import { SortableContext, arrayMove, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import {
  ArrowDown,
  ArrowUp,
  ArrowUpRight,
  Check,
  ChevronRight,
  Clock,
  FileText,
  FolderOpen,
  GitBranch,
  GitPullRequest,
  Link2,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Trash2,
  Users,
  X,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState, type CSSProperties, type ReactElement, type ReactNode } from "react";
import { toast } from "sonner";
import type {
  PartnerConfig,
  TaskFlowOperation,
  TaskFlowStage,
  TaskFlowStages,
  TaskStageUnlockStatus,
  TaskStatus,
  TaskUpsertInput,
} from "@shared/domain";
import { TaskDependencyPicker } from "@/components/domains/TaskDependencyPicker";
import { TaskSchedulePicker, describeTaskSchedule, isValidScheduleCron, type TaskScheduleValue } from "@/components/domains/TaskSchedulePicker";
import {
  canStartTaskNow,
  resolveTaskDisplayState,
  TASK_COLLAB_CONFLICT_MARK,
  type TaskCollabSummary,
  type TaskCollaborationDetailView,
  type TaskWorkbenchChildView,
  type TaskWorkbenchDetailView,
} from "@shared/taskIpc";
import { ARTIFACT_STATUS_LABELS, TASK_STATUS_LABELS } from "@shared/resourceLabels";
import { formatResourceRef, parseResourceRef } from "@shared/resourceRefs";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { DatePicker } from "@/components/ui/date-picker";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { getJinnApi } from "@/lib/bridge";
import { cn } from "@/lib/cn";
import { formatDateTime } from "@/lib/datetime";
import { ipcErrorMessage } from "@/lib/ipcError";
import { useAgentName } from "@/lib/useAgentName";
import { useAppStore } from "@/store/useAppStore";
import { ErrorBanner } from "./ErrorBanner";
import { LinkedPartnerJobCard } from "./LinkedPartnerJobCard";
import { ResourceChip } from "./ResourceChip";
import { TaskCollaborationSection } from "./TaskCollaborationSection";
import { TaskExecutionSummary } from "./TaskExecutionSummary";
import {
  PartnerPicker,
  reviewerOptions,
  PrioritySegmented,
  ReviewerModeSegmented,
  type ReviewerMode,
} from "./TaskControlPrimitives";

/**
 * The one 4-domain task skeleton (V2.1 §5.3 + Linear & GitHub PR alignment + Jinn UI primitives):
 *   ① 任务定义 — EVERY user-owned attribute (title, description, priority, goal, status for
 *      ordinary tasks, boundaries, acceptanceCriteria) is consistently inline-editable with
 *      1-click controls or Jinn Radix `<Select>`; read-only system provenance (thread, partner
 *      job, progress summary, completion receipt) sits cleanly in a distinct muted footer.
 *   ② 关系与拆解 — Linear stage flow + 层级流/拓扑图 toggle + click-to-rename stage + subtask drawer.
 *   ③ 资源与产物 — Explicit read-only input refs vs deliverable artifacts.
 *   ④ 评审与推进 — GitHub PR vertical timeline + prominent bottom Review / Merge-Settle box.
 * ZERO native `<select>` or raw `<input type="checkbox">` anywhere.
 */

const NO_GOAL_VALUE = "__none__";
const NO_STAGE_VALUE = "__none__";

export const SUBTASK_DRAWER_WIDTH = "min(660px, calc(100vw - 48px))";
export const WORKBENCH_RAIL_COLLAPSE_PX = 1100;

export function drawerWidthStyle(): CSSProperties {
  return { width: SUBTASK_DRAWER_WIDTH, maxWidth: "calc(100vw - 48px)" };
}

export function stageUnlockLabel(status: TaskStageUnlockStatus): string {
  switch (status) {
    case "locked":
      return "未开放";
    case "pending_wake":
      return "等待启动";
    case "unlocked":
      return "已就绪";
  }
}

export interface TaskStageRelation {
  readonly stageLabel: string | null;
  readonly previousLabel: string | null;
  readonly nextLabel: string | null;
}

export function stageRelationOf(input: {
  readonly parentStageId: string | null;
  readonly parentStages: TaskFlowStages | null;
}): TaskStageRelation {
  const stages = input.parentStages?.items ?? [];
  if (input.parentStageId === null) return { stageLabel: null, previousLabel: null, nextLabel: null };
  const index = stages.findIndex((stage) => stage.id === input.parentStageId);
  if (index < 0) return { stageLabel: null, previousLabel: null, nextLabel: null };
  return {
    stageLabel: stages[index]!.label,
    previousLabel: index > 0 ? stages[index - 1]!.label : null,
    nextLabel: index + 1 < stages.length ? stages[index + 1]!.label : null,
  };
}

export interface TaskStageGroup {
  readonly stageId: string | null;
  readonly label: string;
  readonly unlock: TaskStageUnlockStatus | null;
  readonly children: readonly TaskWorkbenchChildView[];
}

export function groupChildrenByStage(
  children: readonly TaskWorkbenchChildView[],
  stages: TaskFlowStages | null,
): readonly TaskStageGroup[] {
  const byStage = new Map<string, TaskWorkbenchChildView[]>();
  const loose: TaskWorkbenchChildView[] = [];
  for (const child of children) {
    if (child.stepId === null) loose.push(child);
    else {
      const bucket = byStage.get(child.stepId);
      if (bucket) bucket.push(child);
      else byStage.set(child.stepId, [child]);
    }
  }
  if (stages === null) {
    return children.length > 0 ? [{ stageId: null, label: "子任务", unlock: null, children }] : [];
  }
  const groups: TaskStageGroup[] = [];
  for (const stage of stages.items) {
    const members = byStage.get(stage.id) ?? [];
    if (members.length === 0) continue;
    groups.push({ stageId: stage.id, label: stage.label, unlock: stage.unlockStatus, children: members });
  }
  if (loose.length > 0) groups.push({ stageId: null, label: "未挂到阶段", unlock: null, children: loose });
  return groups;
}

export function taskScopeBadge(view: Pick<TaskWorkbenchDetailView, "parent" | "parentStageLabel">): {
  readonly isChild: boolean;
  readonly text: string;
} {
  if (view.parent === null) return { isChild: false, text: "主任务" };
  return {
    isChild: true,
    text: `子任务 · 隶属「${view.parent.title}」${view.parentStageLabel ? ` · ${view.parentStageLabel}` : ""}`,
  };
}

export function parentBadgeText(parent: { readonly title: string } | null, stageLabel: string | null): string | null {
  if (parent === null) return null;
  return `隶属「${parent.title}」${stageLabel ? ` · ${stageLabel}` : ""}`;
}

export function isOptimisticConflict(message: string): boolean {
  return message.includes(TASK_COLLAB_CONFLICT_MARK);
}

export function parseInputRefDraft(raw: string): { readonly ok: true; readonly ref: string } | { readonly ok: false; readonly problem: string } {
  const ref = raw.trim();
  if (!parseResourceRef(ref)) return { ok: false, problem: "引用格式需为「类型:地址」（如 file:报告.md）；未写入。" };
  return { ok: true, ref };
}

const COMPLETION_ACTOR_LABELS: Readonly<Record<string, string>> = {
  user: "你（用户确认）",
  agent: "助手（Agent 确认）",
  run: "执行（运行结束确认）",
};

const ORDINARY_STATUS_OPTIONS: readonly { readonly value: TaskStatus; readonly label: string }[] = [
  { value: "pending", label: "待开始" },
  { value: "waiting", label: "等待中" },
  { value: "blocked", label: "受阻" },
  { value: "done", label: "已完成" },
  { value: "cancelled", label: "已取消" },
];

function StatusDot({
  status,
  collabSummary,
}: {
  readonly status: TaskStatus;
  readonly collabSummary?: TaskCollabSummary | null;
}): ReactElement {
  const display = resolveTaskDisplayState({ status, collabSummary });
  const cls =
    display.ring === "done"
      ? "bg-success"
      : display.ring === "attention"
        ? "bg-warning"
        : display.ring === "active"
          ? "bg-primary"
          : "bg-muted-foreground/50";
  return <span className={cn("size-2 shrink-0 rounded-full", cls)} aria-hidden="true" />;
}

/** Inline click-to-edit prose block used uniformly for description, boundaries, and criteria. */
function InlineProseField({
  label,
  value,
  placeholder,
  ariaLabel,
  busy,
  hideWhenEmpty = false,
  onSave,
  onEditingChange,
}: {
  readonly label?: string;
  readonly value: string;
  readonly placeholder: string;
  readonly ariaLabel: string;
  readonly busy: boolean;
  readonly hideWhenEmpty?: boolean;
  readonly onSave: (next: string) => Promise<void>;
  readonly onEditingChange?: (editing: boolean) => void;
}): ReactElement {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value);

  useEffect(() => {
    if (!editing) setDraft(value);
  }, [value, editing]);

  useEffect(() => {
    onEditingChange?.(editing && draft.trim() !== value.trim());
  }, [editing, draft, value, onEditingChange]);

  const start = (): void => {
    setDraft(value);
    setEditing(true);
  };

  const cancel = (): void => {
    setDraft(value);
    setEditing(false);
    onEditingChange?.(false);
  };

  const commit = async (): Promise<void> => {
    const trimmed = draft.trim();
    if (trimmed === value.trim()) {
      setEditing(false);
      onEditingChange?.(false);
      return;
    }
    await onSave(trimmed);
    setEditing(false);
    onEditingChange?.(false);
  };

  if (!editing && hideWhenEmpty && !value.trim()) return <></>;

  return (
    <div className="space-y-1">
      {label && <div className="text-[11px] font-medium text-muted-foreground">{label}</div>}
      {editing ? (
        <div className="space-y-2">
          <textarea
            data-inline-editor="true"
            aria-label={ariaLabel}
            autoFocus
            rows={3}
            value={draft}
            disabled={busy}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
                event.preventDefault();
                void commit();
              } else if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                cancel();
              }
            }}
            placeholder={placeholder}
            className="w-full resize-y rounded-lg border border-primary/50 bg-background px-3 py-2 text-[13px] leading-relaxed text-foreground focus:outline-none"
          />
          <div className="flex items-center justify-end gap-1.5">
            <Button size="xs" variant="ghost" disabled={busy} onClick={cancel}>取消</Button>
            <Button size="xs" variant="default" disabled={busy} onClick={() => void commit()}>
              {busy ? "保存中…" : "保存"}
            </Button>
          </div>
        </div>
      ) : (
        <button
          type="button"
          aria-label={`点击直接编辑${label ?? "任务说明"}`}
          onClick={start}
          className={cn(
            "group flex w-full items-start justify-between gap-2 rounded-lg text-left text-[13px] leading-relaxed transition-colors hover:bg-surface-recessed/80 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
            label ? "border border-border/70 bg-surface-recessed/35 px-3 py-2" : "-mx-2 w-[calc(100%+16px)] px-2 py-1.5",
            value.trim() ? "whitespace-pre-wrap break-words text-foreground/90" : "text-muted-foreground/65",
          )}
        >
          <span className="min-w-0 flex-1">{value.trim() ? value : placeholder}</span>
          <Pencil className="mt-0.5 size-3 shrink-0 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-70" aria-hidden="true" />
        </button>
      )}
    </div>
  );
}

function DomainCard({
  icon,
  label,
  rightMeta,
  children,
}: {
  readonly icon: ReactNode;
  readonly label: string;
  readonly rightMeta?: ReactNode;
  readonly children: ReactNode;
}): ReactElement {
  return (
    <section aria-label={label} className="overflow-hidden rounded-xl border border-border bg-card">
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-border/75 bg-surface-recessed/45 px-4 py-2.5">
        <div className="flex items-center gap-2">
          <span className="text-muted-foreground">{icon}</span>
          <h3 className="text-[12.5px] font-semibold tracking-tight">{label}</h3>
        </div>
        {rightMeta && <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">{rightMeta}</div>}
      </header>
      <div className="space-y-3.5 p-4">{children}</div>
    </section>
  );
}

function SubTaskRow({
  child,
  stageId,
  draggable = false,
  suppressClickRef,
  onOpenTask,
}: {
  readonly child: TaskWorkbenchChildView;
  readonly stageId?: string | null;
  readonly draggable?: boolean;
  readonly suppressClickRef?: { readonly current: boolean };
  readonly onOpenTask?: (taskId: string) => void;
}): ReactElement {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: child.id,
    disabled: !draggable,
    data: { childId: child.id, stageId: stageId ?? child.stepId ?? null },
  });
  const style = draggable
    ? { transform: CSS.Transform.toString(transform), transition }
    : undefined;
  return (
    <div
      ref={draggable ? setNodeRef : undefined}
      style={style}
      draggable={draggable ? false : undefined}
      {...(draggable
        ? {
            "aria-roledescription": attributes["aria-roledescription"],
            "aria-describedby": attributes["aria-describedby"],
            ...listeners,
          }
        : {})}
      className={cn(
        "group flex w-full items-center px-3 py-1.5 text-xs transition-colors hover:bg-secondary/60",
        draggable && "touch-none select-none",
        isDragging && "opacity-40",
      )}
    >
      <button
        type="button"
        aria-label={`查看子任务 ${child.title}`}
        onClick={() => {
          if (suppressClickRef?.current) return;
          onOpenTask?.(child.id);
        }}
        className="flex min-w-0 flex-1 items-center justify-between gap-2 py-0.5 text-left"
      >
        <span className="flex min-w-0 items-center gap-2">
          <StatusDot status={child.status} collabSummary={child.collabSummary} />
          <span className={cn("truncate font-medium", child.status === "done" ? "text-muted-foreground line-through" : "text-foreground")}>
            {child.title}
          </span>
        </span>
        <span className="flex shrink-0 items-center gap-2 text-[11px] text-muted-foreground">
          {child.progress.total > 0 && <span className="tabular-nums">{child.progress.done}/{child.progress.total}</span>}
          <span>{resolveTaskDisplayState({ status: child.status, collabSummary: child.collabSummary }).label}</span>
          <ChevronRight className="size-3.5 opacity-60" />
        </span>
      </button>
    </div>
  );
}

function DroppableStageBox({
  stageId,
  children,
}: {
  readonly stageId: string;
  readonly children: ReactNode;
}): ReactElement {
  const { setNodeRef, isOver } = useDroppable({ id: `stage:${stageId}`, data: { stageId } });
  return (
    <li
      ref={setNodeRef}
      className={cn(
        "overflow-hidden rounded-lg border bg-surface-recessed/50 transition-colors",
        isOver ? "border-primary/60 ring-1 ring-primary/30" : "border-border",
      )}
    >
      {children}
    </li>
  );
}

function StageTopologyGraph({
  stages,
  stageGroups,
  onOpenTask,
}: {
  readonly stages: TaskFlowStages;
  readonly stageGroups: readonly TaskStageGroup[];
  readonly onOpenTask?: (taskId: string) => void;
}): ReactElement {
  const columns = stages.items.map((stage, index) => ({
    stage,
    order: index + 1,
    members: stageGroups.find((entry) => entry.stageId === stage.id)?.children ?? [],
  }));
  const NODE_H = 66;
  const GAP = 10;
  const maxNodes = Math.max(1, ...columns.map((col) => Math.max(1, col.members.length)));
  const totalH = maxNodes * NODE_H + (maxNodes - 1) * GAP;
  const centerY = (count: number, idx: number): number => {
    const safeCount = Math.max(1, count);
    return (totalH - (safeCount * NODE_H + (safeCount - 1) * GAP)) / 2 + idx * (NODE_H + GAP) + NODE_H / 2;
  };

  return (
    <div data-testid="stage-topology-graph" className="overflow-x-auto rounded-lg border border-border bg-surface-recessed/40 p-3.5">
      <div className="inline-flex min-w-max items-start">
        {columns.map((col, colIdx) => {
          const nextCol = columns[colIdx + 1];
          const paths: ReactElement[] = [];
          if (nextCol) {
            const leftCount = Math.max(1, col.members.length);
            const rightCount = Math.max(1, nextCol.members.length);
            for (let i = 0; i < leftCount; i += 1) {
              const y1 = centerY(leftCount, i);
              const lit = col.members.length > 0 && col.members[i]?.status === "done";
              for (let j = 0; j < rightCount; j += 1) {
                const y2 = centerY(rightCount, j);
                paths.push(
                  <path
                    key={`${colIdx}-${i}-${j}`}
                    d={`M 0 ${y1} C 18 ${y1}, 18 ${y2}, 36 ${y2}`}
                    fill="none"
                    stroke={lit ? "var(--color-success, currentColor)" : "currentColor"}
                    strokeOpacity={lit ? 0.8 : 0.25}
                    strokeWidth={lit ? 1.8 : 1.3}
                    strokeDasharray={lit ? undefined : "4 3"}
                  />,
                );
              }
            }
          }
          return (
            <div key={col.stage.id} className="inline-flex items-start">
              <div className="flex w-[184px] shrink-0 flex-col">
                <div className="flex h-6 items-center justify-between gap-1.5 pb-1 text-xs font-medium text-muted-foreground">
                  <span className="truncate">
                    {String(col.order).padStart(2, "0")} · {col.stage.label}
                  </span>
                  {col.stage.unlockStatus === "pending_wake" && <Badge variant="accent">等待启动</Badge>}
                </div>
                <div className="flex flex-col justify-center" style={{ minHeight: `${totalH}px`, gap: `${GAP}px` }}>
                  {col.members.length === 0 ? (
                    <div
                      style={{ height: `${NODE_H}px` }}
                      className="flex items-center justify-center rounded-lg border border-dashed border-border/70 bg-background/50 px-2.5 text-[11px] text-muted-foreground/70"
                    >
                      空阶段
                    </div>
                  ) : (
                    col.members.map((child) => (
                      <button
                        key={child.id}
                        type="button"
                        aria-label={`查看子任务 ${child.title}`}
                        onClick={() => onOpenTask?.(child.id)}
                        style={{ height: `${NODE_H}px` }}
                        className={cn(
                          "flex w-full flex-col justify-between rounded-lg border bg-card p-2.5 text-left transition-colors hover:border-primary",
                          child.status === "done"
                            ? "border-success/40"
                            : child.status === "blocked"
                              ? "border-warning/50"
                              : "border-border",
                        )}
                      >
                        <div className="flex items-center justify-between gap-1.5 text-[11px] text-muted-foreground">
                          <span className="inline-flex items-center gap-1.5">
                            <StatusDot status={child.status} collabSummary={child.collabSummary} />
                            <span>{resolveTaskDisplayState({ status: child.status, collabSummary: child.collabSummary }).label}</span>
                          </span>
                          <span>P{child.priority}</span>
                        </div>
                        <div className={cn("truncate text-xs font-medium", child.status === "done" && "text-muted-foreground line-through")}>
                          {child.title}
                        </div>
                      </button>
                    ))
                  )}
                </div>
              </div>
              {nextCol && (
                <div className="w-9 shrink-0 pt-6 text-muted-foreground">
                  <svg width="36" height={totalH} viewBox={`0 0 36 ${totalH}`} className="block overflow-visible" aria-hidden="true">
                    {paths}
                  </svg>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

export interface TaskWorkbenchDetailProps {
  readonly taskId: string;
  readonly onOpenTask?: (taskId: string) => void;
  readonly onChanged?: () => void;
  readonly onDetailLoaded?: (view: TaskWorkbenchDetailView) => void;
  readonly onDirtyChange?: (dirty: boolean) => void;
  readonly inDrawer?: boolean;
}

export function TaskWorkbenchDetail({
  taskId,
  onOpenTask,
  onChanged,
  onDetailLoaded,
  onDirtyChange,
  inDrawer = false,
}: TaskWorkbenchDetailProps): ReactElement {
  const agentName = useAgentName();
  const goals = useAppStore((state) => state.goals);
  const storePartnerJobs = useAppStore((state) => state.partnerJobs);
  const storePartners = useAppStore((state) => state.partners);
  const focusResource = useAppStore((state) => state.focusResource);
  const [view, setView] = useState<TaskWorkbenchDetailView | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [collab, setCollab] = useState<TaskCollaborationDetailView | null>(null);
  const [collabLoading, setCollabLoading] = useState(false);
  const [collabError, setCollabError] = useState<string | null>(null);

  // Direct inline editors
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const [proseDirty, setProseDirty] = useState(false);
  const [inlineError, setInlineError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const quickMutatingRef = useRef(false);
  const selfWriteCountRef = useRef(0);
  const [completionNote, setCompletionNote] = useState("");

  // 关系与拆解
  const [subViewMode, setSubViewMode] = useState<"tree" | "graph">("tree");
  const [stageDraft, setStageDraft] = useState("");
  const [stageConflict, setStageConflict] = useState<string | null>(null);
  const [renamingStageId, setRenamingStageId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [splitTitle, setSplitTitle] = useState("");
  const [splitStageId, setSplitStageId] = useState("");
  const [flowBusy, setFlowBusy] = useState(false);
  const splitInputRef = useRef<HTMLInputElement | null>(null);

  // 资源与产物
  const [refDraft, setRefDraft] = useState("");
  const [refProblem, setRefProblem] = useState<string | null>(null);
  const [refConflict, setRefConflict] = useState<string | null>(null);

  // 动态安排外部伙伴协作
  const [arrangeOpen, setArrangeOpen] = useState(false);
  const [partners, setPartners] = useState<readonly PartnerConfig[]>([]);
  const [partnersLoading, setPartnersLoading] = useState(false);
  const [arrangeExecutorId, setArrangeExecutorId] = useState("");
  const [arrangeReviewerMode, setArrangeReviewerMode] = useState<ReviewerMode>("free");
  const [arrangeReviewerPartnerId, setArrangeReviewerPartnerId] = useState("");
  const [arrangeCriteriaText, setArrangeCriteriaText] = useState("");
  const [arrangeStartNow, setArrangeStartNow] = useState(false);
  const [arrangeBusy, setArrangeBusy] = useState(false);

  // v21: immediate start, inline schedule editor, dependency mutation, subtask DnD
  const [startingNow, setStartingNow] = useState(false);
  const [scheduleEditorOpen, setScheduleEditorOpen] = useState(false);
  const [scheduleDraft, setScheduleDraft] = useState<TaskScheduleValue>({ scheduledAt: null, scheduleCron: null });
  const [depsBusy, setDepsBusy] = useState(false);
  const subtaskSensors = useSensors(useSensor(PointerSensor, { activationConstraint: { delay: 180, tolerance: 6 } }));
  const suppressSubtaskClickRef = useRef(false);
  const handleSubtaskDragStart = (): void => {
    suppressSubtaskClickRef.current = true;
  };
  const clearSubtaskDragGuard = (): void => {
    window.setTimeout(() => {
      suppressSubtaskClickRef.current = false;
    }, 100);
  };

  const collabGuardRef = useRef<{ dirty: boolean; conflict: boolean }>({ dirty: false, conflict: false });
  const draftGuardRef = useRef(false);
  const onDirtyChangeRef = useRef(onDirtyChange);
  onDirtyChangeRef.current = onDirtyChange;
  const computeDirty = (): boolean =>
    (editingTitle && titleDraft.trim() !== (view?.task.title ?? "").trim()) ||
    proseDirty ||
    inlineError !== null ||
    arrangeOpen ||
    stageDraft.trim() !== "" ||
    renameDraft.trim() !== "" ||
    splitTitle.trim() !== "" ||
    refDraft.trim() !== "" ||
    stageConflict !== null ||
    refConflict !== null;
  const updateDraftGuard = (): void => {
    draftGuardRef.current = computeDirty();
    onDirtyChangeRef.current?.(draftGuardRef.current || collabGuardRef.current.dirty || collabGuardRef.current.conflict);
  };
  useEffect(updateDraftGuard);
  const reportCollabGuard = (collabGuard: { dirty: boolean; conflict: boolean }): void => {
    collabGuardRef.current = collabGuard;
    onDirtyChangeRef.current?.(draftGuardRef.current || collabGuard.dirty || collabGuard.conflict);
  };
  const hasLiveDraft = (): boolean => draftGuardRef.current || collabGuardRef.current.dirty || collabGuardRef.current.conflict;

  const loadCollab = useCallback(async (quiet: boolean): Promise<void> => {
    const api = getJinnApi();
    if (!api) return;
    if (!quiet) setCollabLoading(true);
    try {
      const next = await api.goals.taskCollaboration(taskId);
      setCollab(next);
      setCollabError(null);
    } catch (cause) {
      setCollabError(ipcErrorMessage(cause));
    } finally {
      setCollabLoading(false);
    }
  }, [taskId]);

  const onDetailLoadedRef = useRef(onDetailLoaded);
  onDetailLoadedRef.current = onDetailLoaded;
  const viewRef = useRef<TaskWorkbenchDetailView | null>(null);
  viewRef.current = view;

  const load = useCallback(async (quiet = false): Promise<void> => {
    const api = getJinnApi();
    if (!api) {
      setError("桌面服务暂不可用。");
      setLoading(false);
      return;
    }
    if (!quiet) setLoading(true);
    setError(null);
    try {
      const next = await api.goals.getTaskWorkbenchDetail(taskId);
      if (!next) {
        setView(null);
        setError("任务不存在或已被删除；记录没有改动。");
        return;
      }
      setView(next);
      setRefreshError(null);
      onDetailLoadedRef.current?.(next);
      if (next.collabSummary !== null) await loadCollab(quiet);
      else setCollab(null);
    } catch (cause) {
      const message = ipcErrorMessage(cause);
      if (quiet && viewRef.current !== null) setRefreshError(message);
      else setError(message);
    } finally {
      setLoading(false);
    }
  }, [taskId, loadCollab]);

  useEffect(() => {
    setView(null);
    setCollab(null);
    setCollabError(null);
    setEditingTitle(false);
    setTitleDraft("");
    setProseDirty(false);
    setInlineError(null);
    setCompletionNote("");
    setSubViewMode("tree");
    setStageDraft("");
    setStageConflict(null);
    setRenamingStageId(null);
    setRenameDraft("");
    setSplitTitle("");
    setSplitStageId("");
    setRefDraft("");
    setRefProblem(null);
    setRefConflict(null);
    setArrangeOpen(false);
    setArrangeReviewerMode("free");
    setArrangeCriteriaText("");
    setArrangeStartNow(false);
    setError(null);
    setRefreshError(null);
    void load();
  }, [taskId, attempt, load]);

  useEffect(() => {
    if (!arrangeOpen) return;
    const api = getJinnApi();
    if (!api) return;
    let active = true;
    setPartnersLoading(true);
    void api.partners.list().then((rows) => {
      if (!active) return;
      const enabledWorkers = rows.filter((item) => item.enabled && item.role !== "boss");
      setPartners(enabledWorkers);
      if (enabledWorkers.length > 0 && !enabledWorkers.some((item) => item.id === arrangeExecutorId)) {
        setArrangeExecutorId(enabledWorkers[0]!.id);
      }
      setPartnersLoading(false);
    }).catch((cause) => {
      if (!active) return;
      setPartnersLoading(false);
      toast.error(`读取伙伴列表失败：${ipcErrorMessage(cause)}`);
    });
    return () => { active = false; };
  }, [arrangeOpen, arrangeExecutorId]);

  useEffect(() => {
    if (!taskId) return;
    return getJinnApi()?.onDomainChanged((domain) => {
      if (domain !== "goals") return;
      if (selfWriteCountRef.current > 0 || hasLiveDraft()) return;
      void load(true);
    });
  }, [taskId, load]); // eslint-disable-line react-hooks/exhaustive-deps -- guard reads refs on purpose

  const applyUpdate = async (
    patch: TaskUpsertInput,
    successMessage: string,
    options?: { readonly silentBusy?: boolean },
  ): Promise<void> => {
    const api = getJinnApi();
    if (!api || !view) return;
    const silent = options?.silentBusy === true;
    if (silent ? quickMutatingRef.current : busy) return;
    const previous = view;
    const optimistic: TaskWorkbenchDetailView = {
      ...previous,
      task: {
        ...previous.task,
        ...(patch.priority !== undefined ? { priority: patch.priority } : {}),
        ...(patch.status !== undefined ? { status: patch.status } : {}),
        ...(patch.goalId !== undefined ? { goalId: patch.goalId } : {}),
        ...(patch.dueAt !== undefined ? { dueAt: patch.dueAt } : {}),
        ...(patch.blockedReason !== undefined ? { blockedReason: patch.blockedReason } : {}),
        ...(patch.completionNote !== undefined ? { completionNote: patch.completionNote } : {}),
      },
    };
    if (silent) {
      quickMutatingRef.current = true;
      setView(optimistic);
      onDetailLoadedRef.current?.(optimistic);
    } else {
      setBusy(true);
    }
    selfWriteCountRef.current += 1;
    try {
      await api.goals.upsertTask({ id: previous.task.id, ...patch });
      toast.success(successMessage);
      await load(true);
      onChanged?.();
    } catch (cause) {
      if (silent) {
        setView(previous);
        onDetailLoadedRef.current?.(previous);
      }
      toast.error(ipcErrorMessage(cause) || "任务没有改变；列表保持原样，可以重试。");
    } finally {
      selfWriteCountRef.current = Math.max(0, selfWriteCountRef.current - 1);
      if (silent) quickMutatingRef.current = false;
      else setBusy(false);
    }
  };

  /** Unified helper for saving task definition fields (routes through collaboration door when collaborated). */
  const saveDefinitionField = async (
    patch: { readonly title?: string; readonly description?: string; readonly boundaries?: string; readonly acceptanceCriteria?: string },
    successMessage: string,
  ): Promise<void> => {
    const api = getJinnApi();
    if (!api || !view || busy) return;
    setBusy(true);
    setInlineError(null);
    selfWriteCountRef.current += 1;
    try {
      if (view.collabSummary !== null && collab !== null && (patch.title !== undefined || patch.description !== undefined || patch.boundaries !== undefined)) {
        await api.goals.changeTaskCollaboration(view.task.id, {
          expectedRevision: collab.card.revision,
          operationId: `ui-def-${crypto.randomUUID()}`,
          ...(patch.title !== undefined ? { title: patch.title } : {}),
          ...(patch.description !== undefined ? { description: patch.description } : {}),
          ...(patch.boundaries !== undefined ? { boundaries: patch.boundaries } : {}),
        });
      } else {
        await api.goals.upsertTask({ id: view.task.id, ...patch });
      }
      toast.success(successMessage);
      await load(true);
      onChanged?.();
    } catch (cause) {
      const message = ipcErrorMessage(cause) || "保存失败，原内容未改动。";
      setInlineError(message);
      toast.error(message);
    } finally {
      selfWriteCountRef.current = Math.max(0, selfWriteCountRef.current - 1);
      setBusy(false);
    }
  };

  const commitTitle = async (): Promise<void> => {
    if (!view) return;
    const nextTitle = titleDraft.trim();
    if (!nextTitle) {
      setInlineError("任务标题不能为空；保持原标题。");
      return;
    }
    if (nextTitle === view.task.title) {
      setEditingTitle(false);
      setInlineError(null);
      return;
    }
    await saveDefinitionField({ title: nextTitle }, "标题已保存");
    setEditingTitle(false);
  };

  const submitArrangeCollaboration = async (): Promise<void> => {
    const api = getJinnApi();
    if (!api || !view || arrangeBusy) return;
    if (!arrangeExecutorId) {
      toast.error("请选择执行伙伴。");
      return;
    }
    if (arrangeReviewerMode === "partner" && !resolvedArrangeReviewerId) {
      toast.error("验收伙伴不能与执行伙伴相同；请另选伙伴、改由本人验收或切换免验收。");
      return;
    }
    setArrangeBusy(true);
    try {
      const criteria = arrangeCriteriaText
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean)
        .map((text, index) => ({ id: `crit-${index + 1}`, text }));
      const card = await api.goals.arrangeTaskCollaboration(view.task.id, {
        operationId: `ui-arrange-${crypto.randomUUID()}`,
        executorPartnerId: arrangeExecutorId,
        ...(arrangeReviewerMode === "free"
          ? { reviewFree: true }
          : arrangeReviewerMode === "user"
            ? { reviewerIsUser: true }
            : { reviewerPartnerId: resolvedArrangeReviewerId }),
        ...(criteria.length > 0 ? { criteria } : {}),
      });
      if (arrangeStartNow) {
        await api.goals.startTaskCollaboration(view.task.id, {
          expectedRevision: card.revision,
          operationId: `ui-start-${crypto.randomUUID()}`,
        });
      }
      toast.success(arrangeStartNow ? "已安排并启动协作" : "已安排伙伴协作");
      setArrangeOpen(false);
      setArrangeCriteriaText("");
      setArrangeStartNow(false);
      await load(true);
      onChanged?.();
    } catch (cause) {
      toast.error(ipcErrorMessage(cause) || "安排协作失败；任务保持原样，可以重试。");
    } finally {
      setArrangeBusy(false);
    }
  };

  const runFlowWrite = async (write: () => Promise<unknown>, successMessage: string, onConflict: (message: string) => void): Promise<boolean> => {
    const api = getJinnApi();
    if (!api || flowBusy) return false;
    setFlowBusy(true);
    try {
      await write();
      toast.success(successMessage);
      setStageConflict(null);
      setRefConflict(null);
      await load(true);
      onChanged?.();
      return true;
    } catch (cause) {
      const message = ipcErrorMessage(cause);
      if (isOptimisticConflict(message)) {
        onConflict("其他地方刚更新了这个任务。请刷新查看最新状态后再提交。你的输入仍在。");
      } else {
        toast.error(message || "操作没有完成；内容保持原样，可以重试。");
      }
      return false;
    } finally {
      setFlowBusy(false);
    }
  };

  const applyStageOperation = (operation: TaskFlowOperation, successMessage: string): void => {
    const api = getJinnApi();
    if (!api || !view) return;
    const expectedFlowVersion = view.task.flowVersion;
    void runFlowWrite(
      () => api.goals.updateTaskFlowStages({ taskId: view.task.id, expectedFlowVersion, operation }),
      successMessage,
      () => setStageConflict("阶段安排刚被其他地方更新。请刷新查看最新状态后再提交。你的输入仍在。"),
    ).then((applied) => {
      if (applied) {
        setStageDraft("");
        setRenamingStageId(null);
        setRenameDraft("");
      }
    });
  };

  const addChild = async (): Promise<void> => {
    const api = getJinnApi();
    if (!api || !view || !splitTitle.trim() || flowBusy) return;
    setFlowBusy(true);
    const title = splitTitle.trim();
    const toStepId = splitStageId || null;
    try {
      const child = await api.goals.upsertTask({
        title,
        parentTaskId: view.task.id,
        goalId: view.task.goalId,
        status: "pending",
        priority: 2,
      });
      if (toStepId !== null) {
        const fresh = await api.goals.getTaskWorkbenchDetail(view.task.id);
        if (!fresh) throw new Error("子任务已创建，但读取主任务最新状态失败；请刷新后把它挂到阶段上。");
        await api.goals.moveTaskToStage({ taskId: child.id, expectedFlowVersion: fresh.task.flowVersion, toStepId });
      }
      toast.success("已拆出子任务");
      setSplitTitle("");
      setStageConflict(null);
      setRefConflict(null);
      await load(true);
      onChanged?.();
    } catch (cause) {
      const message = ipcErrorMessage(cause);
      if (isOptimisticConflict(message)) {
        setStageConflict("阶段安排刚被其他地方更新。请刷新查看最新状态后再提交。子任务已创建，挂接未完成；你的输入仍在。");
      } else {
        toast.error(message || "子任务没有创建；输入的内容还在，可以重试。");
      }
    } finally {
      setFlowBusy(false);
    }
  };

  const addInputRef = (): void => {
    const api = getJinnApi();
    if (!api || !view || !refDraft.trim()) return;
    const parsed = parseInputRefDraft(refDraft);
    if (!parsed.ok) {
      setRefProblem(parsed.problem);
      return;
    }
    setRefProblem(null);
    const expectedFlowVersion = view.task.flowVersion;
    void runFlowWrite(
      () => api.goals.updateTaskInputRefs(view.task.id, { expectedFlowVersion, add: [{ ref: parsed.ref }] }),
      "已登记输入资料",
      () => setRefConflict("输入资料刚被其他地方更新。请刷新查看最新状态后再提交。你的输入仍在。"),
    ).then((applied) => {
      if (applied) setRefDraft("");
    });
  };

  const removeInputRef = (ref: string): void => {
    const api = getJinnApi();
    if (!api || !view) return;
    const expectedFlowVersion = view.task.flowVersion;
    void runFlowWrite(
      () => api.goals.updateTaskInputRefs(view.task.id, { expectedFlowVersion, removeRefs: [ref] }),
      "已移除输入资料",
      () => setRefConflict("输入资料刚被其他地方更新。请刷新查看最新状态后再提交。"),
    );
  };

  const conflictBanner = (banner: { message: string; onRefresh: () => void }): ReactElement => (
    <div role="alert" className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-warning/40 bg-warning/10 p-2.5 text-xs text-warning">
      <span>{banner.message}</span>
      <Button size="xs" variant="outline" onClick={banner.onRefresh}>
        <RefreshCw className="size-3" />
        刷新重核
      </Button>
    </div>
  );

  const task = view?.task ?? null;
  const stages = view?.task.stages ?? null;
  const hasCollab = view?.collabSummary !== null;
  const running = task?.status === "running";
  const closed = task?.status === "done" || task?.status === "cancelled";
  const relation = view ? stageRelationOf({ parentStageId: view.parentStageId, parentStages: view.parentStages }) : null;
  const stageGroups = view ? groupChildrenByStage(view.children, stages) : [];
  const childTitleById = new Map((view?.children ?? []).map((child) => [child.id, child.title]));
  const { candidates: arrangeReviewerCandidates, selectedId: resolvedArrangeReviewerId } = reviewerOptions(partners, arrangeExecutorId, arrangeReviewerPartnerId);
  const childrenDone = view ? view.children.filter((child) => child.status === "done").length : 0;
  const goalInList = task?.goalId ? goals.some((goal) => goal.id === task.goalId) : true;
  const hasSystemMeta = Boolean(task && (task.threadId || view?.children.length || task.progressSummary.trim() || task.nextAction?.trim()));
  const linkedPartnerJob = !hasCollab && task?.partnerJobId
    ? storePartnerJobs.find((item) => item.id === task.partnerJobId) ?? null
    : null;
  const linkedPartnerName = linkedPartnerJob
    ? (storePartners.find((item) => item.id === linkedPartnerJob.partnerId)?.name ?? linkedPartnerJob.partnerId)
    : null;
  const linkedJobActive = linkedPartnerJob !== null && (linkedPartnerJob.status === "queued" || linkedPartnerJob.status === "running");
  const dependencies = view?.dependencies ?? [];
  const dependents = view?.dependents ?? [];
  const unfinishedDependencies = dependencies.filter((dep) => dep.status !== "done");
  const boundSchedule = view?.schedule ?? null;
  const scheduleBadge = task && !closed ? describeTaskSchedule(boundSchedule) : null;
  const stageUnlocked = view?.parentStageId && view.parentStages
    ? view.parentStages.items.find((stage) => stage.id === view.parentStageId)?.unlockStatus === "unlocked"
    : true;
  const displayState = task
    ? resolveTaskDisplayState({ status: task.status, collabSummary: view?.collabSummary })
    : null;
  const startEligibility = task
    ? canStartTaskNow({
        status: task.status,
        collabSummary: view?.collabSummary,
        waitingDepsCount: unfinishedDependencies.length,
        linkedJobActive,
        stageUnlocked,
      })
    : { allowed: false, reason: null };
  const canStartNow = startEligibility.allowed;
  const showStartNowButton = Boolean(
    task && !closed && (hasCollab ? canStartNow : !running),
  );

  const handleStartNow = async (): Promise<void> => {
    const api = getJinnApi();
    if (!api || !task || startingNow) return;
    setStartingNow(true);
    setInlineError(null);
    try {
      const result = await api.goals.startTaskNow(task.id);
      toast.success(hasCollab ? "已触发协作任务执行" : "已唤醒主 Agent 开始执行", {
        action: {
          label: "查看对话",
          onClick: () => {
            void useAppStore.getState().setActiveThread(result.threadId);
          },
        },
      });
      await load(true);
      onChanged?.();
    } catch (cause) {
      const message = ipcErrorMessage(cause);
      setInlineError(message);
      toast.error(message);
    } finally {
      setStartingNow(false);
    }
  };

  const handleUpdateDependencies = async (nextIds: readonly string[]): Promise<void> => {
    const api = getJinnApi();
    if (!api || !task || depsBusy) return;
    setDepsBusy(true);
    setInlineError(null);
    try {
      const res = await api.goals.setTaskDependencies(task.id, nextIds);
      toast.success(res.woke ? "依赖已更新，前置均已完成，已触发自动接力" : "前置依赖已更新");
      await load(true);
      onChanged?.();
    } catch (cause) {
      const message = ipcErrorMessage(cause);
      setInlineError(message);
      toast.error(message);
    } finally {
      setDepsBusy(false);
    }
  };

  const handleSubtaskDragEnd = async (event: DragEndEvent): Promise<void> => {
    const api = getJinnApi();
    if (!api || !view || !task || !event.over) return;
    const activeId = String(event.active.id);
    const overId = String(event.over.id);
    const activeStageId = (event.active.data.current as { stageId?: string | null } | undefined)?.stageId ?? null;
    const targetStageId = overId.startsWith("stage:")
      ? overId.slice("stage:".length)
      : ((event.over.data.current as { stageId?: string | null } | undefined)?.stageId ?? null);

    // Cross-stage move when parent has dynamic stages.
    if (stages && targetStageId && targetStageId !== activeStageId) {
      setFlowBusy(true);
      try {
        await api.goals.moveTaskToStage({
          taskId: activeId,
          expectedFlowVersion: task.flowVersion,
          toStepId: targetStageId,
        });
        toast.success("子任务已移至目标阶段");
        await load(true);
        onChanged?.();
      } catch (cause) {
        toast.error(ipcErrorMessage(cause));
      } finally {
        setFlowBusy(false);
      }
      return;
    }

    // Within-stage / flat subtask reorder.
    if (activeId === overId || overId.startsWith("stage:")) return;
    const siblings = targetStageId
      ? (stageGroups.find((g) => g.stageId === targetStageId)?.children ?? [])
      : view.children;
    const oldIndex = siblings.findIndex((c) => c.id === activeId);
    const newIndex = siblings.findIndex((c) => c.id === overId);
    if (oldIndex < 0 || newIndex < 0 || oldIndex === newIndex) return;
    const reordered = arrayMove([...siblings], oldIndex, newIndex);
    try {
      await api.goals.reorderTasks(reordered.map((c) => c.id));
      await load(true);
      onChanged?.();
    } catch (cause) {
      toast.error(`调整子任务顺位失败：${ipcErrorMessage(cause)}`);
    }
  };

  return (
    <div data-testid="task-workbench-detail" className="space-y-4">
      {loading && !view ? (
        <p className="py-12 text-center text-xs text-muted-foreground">正在读取任务详情…</p>
      ) : error && !view ? (
        <ErrorBanner
          whatHappened={`读取任务详情失败：${error}`}
          whatToDo="点击重试重新读取；如果任务已被删除，关闭后列表会显示最新状态。"
          whatIsSafe="任务记录与它的执行历史没有被改动。"
          onRetry={() => setAttempt((value) => value + 1)}
        />
      ) : view && task ? (
        <>
          {refreshError && (
            <ErrorBanner
              whatHappened={`后台刷新失败，下面显示的是上次读取的内容：${refreshError}`}
              whatToDo="点击重试重新读取；重试前请以屏幕上的内容为准。"
              whatIsSafe="任务记录没有被改动；已有内容不会因刷新失败丢失。"
              onRetry={() => void load(true)}
            />
          )}

          {/* ① 任务定义 — 全部用户属性一致就地编辑；系统只读溯源独立置于底部弱化元信息条 */}
          <DomainCard
            icon={<FileText className="size-3.5" />}
            label="任务定义"
            rightMeta={
              <>
                {showStartNowButton && (
                  <Button
                    size="xs"
                    variant="default"
                    disabled={!canStartNow || startingNow}
                    title={
                      unfinishedDependencies.length > 0
                        ? `等待前置完成：${unfinishedDependencies.map((d) => d.title).join("、")}`
                        : startEligibility.reason ?? (hasCollab ? "立即触发协作执行" : "立即唤醒主 Agent 执行该任务")
                    }
                    onClick={() => void handleStartNow()}
                    className="h-7 rounded-full px-3 text-xs"
                  >
                    <Play className="size-3 fill-current" />
                    <span>{startingNow ? "正在启动…" : unfinishedDependencies.length > 0 ? "等待前置" : "立即执行"}</span>
                  </Button>
                )}
                <span className="text-[11px] tabular-nums">更新于 {formatDateTime(task.updatedAt)}</span>
              </>
            }
          >
            {inlineError && (
              <div role="alert" className="rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning">
                {inlineError}
              </div>
            )}

            {/* Direct Inline Editable Title */}
            <div>
              {editingTitle ? (
                <input
                  data-inline-editor="true"
                  aria-label="编辑任务标题"
                  autoFocus
                  type="text"
                  value={titleDraft}
                  disabled={busy}
                  onChange={(event) => { setTitleDraft(event.target.value); if (inlineError) setInlineError(null); }}
                  onBlur={() => void commitTitle()}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault();
                      void commitTitle();
                    } else if (event.key === "Escape") {
                      event.preventDefault();
                      event.stopPropagation();
                      setEditingTitle(false);
                      setTitleDraft(task.title);
                      setInlineError(null);
                    }
                  }}
                  className={cn(
                    "w-full rounded-lg border border-primary/50 bg-background px-2.5 py-1.5 font-semibold tracking-tight text-foreground focus:outline-none",
                    inDrawer ? "text-[16px]" : "text-[18px]",
                  )}
                />
              ) : (
                <button
                  type="button"
                  aria-label="点击直接编辑任务标题"
                  onClick={() => {
                    setTitleDraft(task.title);
                    setInlineError(null);
                    setEditingTitle(true);
                  }}
                  className={cn(
                    "group -mx-2 flex w-[calc(100%+16px)] items-center gap-2 rounded-lg px-2 py-1 text-left font-semibold tracking-tight text-foreground transition-colors hover:bg-surface-recessed/80 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
                    inDrawer ? "text-[16px]" : "text-[18px]",
                    task.status === "done" && "text-muted-foreground line-through",
                  )}
                >
                  <span className="min-w-0 flex-1 break-words">{task.title}</span>
                  <Pencil className="size-3.5 shrink-0 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-70" aria-hidden="true" />
                </button>
              )}
            </div>

            {/* Direct Inline Editable Description */}
            <InlineProseField
              value={task.description}
              placeholder="点击添加任务说明…"
              ariaLabel="编辑任务说明"
              busy={busy}
              onEditingChange={setProseDirty}
              onSave={(next) => saveDefinitionField({ description: next }, "说明已保存")}
            />

            {/* Consistent Interactive Property Bar: EVERY control here is genuinely interactive */}
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2.5 border-t border-border/60 pt-3 text-xs">
              {/* 1-click Priority segmented pills (ZERO dropdown, optimistic zero-flash update) */}
              <div className="flex items-center gap-2">
                <span className="text-[11px] text-muted-foreground">优先级</span>
                <PrioritySegmented
                  compact
                  value={task.priority}
                  ariaLabel="任务优先级"
                  onChange={(next) => {
                    if (next !== null && next !== task.priority) {
                      void applyUpdate({ priority: next }, "优先级已更新", { silentBusy: true });
                    }
                  }}
                />
              </div>

              {/* Status: interactive Jinn Select for ordinary non-running tasks; honest read-only badge when system-driven */}
              <div className="flex items-center gap-2">
                <span className="text-[11px] text-muted-foreground">状态</span>
                {!hasCollab && !running ? (
                  <Select
                    value={task.status}
                    onValueChange={(next) => {
                      const nextStatus = next as TaskStatus;
                      if (nextStatus === task.status) return;
                      void applyUpdate(
                        {
                          status: nextStatus,
                          ...(nextStatus === "pending" ? { blockedReason: null, completionNote: null } : {}),
                        },
                        `状态已更新为「${TASK_STATUS_LABELS[nextStatus]}」`,
                        { silentBusy: true },
                      );
                    }}
                  >
                    <SelectTrigger size="sm" aria-label="任务状态" className="h-8 rounded-full border-0 bg-surface-recessed px-3 text-xs shadow-none">
                      <span className="inline-flex items-center gap-1.5">
                        <StatusDot status={task.status} />
                        <SelectValue />
                      </span>
                    </SelectTrigger>
                    <SelectContent>
                      {ORDINARY_STATUS_OPTIONS.map((option) => (
                        <SelectItem key={option.value} value={option.value} className="text-xs">
                          {option.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                ) : (
                  <span
                    title={hasCollab ? "状态由协作流转自动推进" : "任务执行中，状态由运行态控制"}
                    className="inline-flex h-8 items-center gap-1.5 rounded-full bg-surface-recessed/65 px-3 text-xs text-muted-foreground"
                  >
                    <StatusDot status={task.status} collabSummary={view?.collabSummary} />
                    <span>{displayState?.label ?? TASK_STATUS_LABELS[task.status]}</span>
                  </span>
                )}
              </div>

              {/* Goal: editable via Jinn Radix Select; single crisp jump icon avoids duplicate title */}
              {(goals.length > 0 || task.goalId) && (
                <div className="flex min-w-0 items-center gap-1.5">
                  <span className="shrink-0 text-[11px] text-muted-foreground">所属目标</span>
                  {goals.length > 0 ? (
                    <Select
                      value={task.goalId && goalInList ? task.goalId : NO_GOAL_VALUE}
                      onValueChange={(next) => {
                        const nextGoalId = next === NO_GOAL_VALUE ? null : next;
                        if (nextGoalId === task.goalId) return;
                        void applyUpdate(
                          { goalId: nextGoalId },
                          nextGoalId ? "已更新所属目标" : "已取消关联目标",
                          { silentBusy: true },
                        );
                      }}
                    >
                      <SelectTrigger size="sm" aria-label="所属目标" className="h-8 max-w-[220px] rounded-full border-0 bg-surface-recessed px-3 text-xs shadow-none">
                        <SelectValue placeholder="不关联目标" />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value={NO_GOAL_VALUE} className="text-xs">不关联目标</SelectItem>
                        {goals.map((goal) => (
                          <SelectItem key={goal.id} value={goal.id} className="text-xs">{goal.title}</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  ) : null}
                  {task.goalId && goalInList && (
                    <Button
                      size="icon-xs"
                      variant="ghost"
                      aria-label="打开所属目标"
                      title="跳转到目标页"
                      onClick={() => void focusResource(formatResourceRef({ kind: "goal", target: task.goalId! }), "goals")}
                    >
                      <ArrowUpRight className="size-3.5 text-muted-foreground" />
                    </Button>
                  )}
                  {task.goalId && !goalInList && (
                    <ResourceChip ref={formatResourceRef({ kind: "goal", target: task.goalId })} size="xs" />
                  )}
                </div>
              )}

              {/* Due date: inline capsule date picker + 1-click clear */}
              <div className="flex items-center gap-1.5">
                <span className="shrink-0 text-[11px] text-muted-foreground">截止日</span>
                <DatePicker
                  variant="pill"
                  aria-label="截止日期"
                  placeholder="未设置"
                  value={task.dueAt ? task.dueAt.slice(0, 10) : ""}
                  onChange={(raw) => {
                    const nextDue = raw ? `${raw}T23:59:59.000Z` : null;
                    if (nextDue === task.dueAt) return;
                    void applyUpdate({ dueAt: nextDue }, nextDue ? "截止日期已更新" : "已清除截止日期", { silentBusy: true });
                  }}
                />
                {task.dueAt && (
                  <Button
                    size="icon-xs"
                    variant="ghost"
                    aria-label="清除截止日期"
                    onClick={() => void applyUpdate({ dueAt: null }, "已清除截止日期", { silentBusy: true })}
                  >
                    <X className="size-3 text-muted-foreground" />
                  </Button>
                )}
              </div>

              {/* Execution trigger mode: manual backlog / bound pure Tick (scheduled) / wait for dependencies */}
              {!closed && (
                <div className="flex items-center gap-1.5">
                  <span className="shrink-0 text-[11px] text-muted-foreground">触发</span>
                  <div role="radiogroup" aria-label="触发方式" className="inline-flex h-8 items-center rounded-full bg-surface-recessed p-1">
                    {([
                      ["manual", "手动"],
                      ["scheduled", "定时"],
                      ["on_dependencies", "等前置"],
                    ] as const).map(([mode, label]) => {
                      const hasActiveSchedule = Boolean(boundSchedule?.enabled);
                      const active =
                        mode === "scheduled"
                          ? hasActiveSchedule
                          : mode === "on_dependencies"
                            ? !hasActiveSchedule && task.startMode === "on_dependencies"
                            : !hasActiveSchedule && task.startMode !== "on_dependencies";
                      return (
                        <button
                          key={mode}
                          type="button"
                          role="radio"
                          aria-checked={active}
                          onClick={() => {
                            if (mode === "scheduled") {
                              const nextVal: TaskScheduleValue = {
                                scheduledAt: boundSchedule?.runAt ?? new Date(Date.now() + 3_600_000).toISOString(),
                                scheduleCron: boundSchedule && !boundSchedule.runOnce ? boundSchedule.cronExpr : null,
                              };
                              setScheduleDraft(nextVal);
                              setScheduleEditorOpen(true);
                              return;
                            }
                            setScheduleEditorOpen(false);
                            const api = getJinnApi();
                            void (async () => {
                              if (boundSchedule && api) {
                                await api.goals.clearTaskSchedule(task.id).catch(() => undefined);
                              }
                              await applyUpdate(
                                { startMode: mode },
                                mode === "on_dependencies" ? "已设为前置完成后自动接力" : "已切回手动触发",
                                { silentBusy: true },
                              );
                            })();
                          }}
                          className={cn(
                            "h-full rounded-full px-2.5 text-xs transition-all",
                            active ? "bg-background font-medium text-foreground shadow-2xs" : "text-muted-foreground hover:text-foreground",
                          )}
                        >
                          {label}
                        </button>
                      );
                    })}
                  </div>
                  {scheduleBadge && !scheduleEditorOpen && (
                    <button
                      type="button"
                      onClick={() => {
                        setScheduleDraft({
                          scheduledAt: boundSchedule?.runAt ?? null,
                          scheduleCron: boundSchedule && !boundSchedule.runOnce ? boundSchedule.cronExpr : null,
                        });
                        setScheduleEditorOpen(true);
                      }}
                      className="inline-flex h-7 items-center gap-1 rounded-full bg-primary/10 px-2.5 text-[11px] font-medium text-primary hover:bg-primary/15"
                    >
                      <Clock className="size-3" />
                      <span>{scheduleBadge}</span>
                    </button>
                  )}
                </div>
              )}
            </div>

            {scheduleEditorOpen && !closed && (
              <div className="space-y-2">
                <TaskSchedulePicker value={scheduleDraft} onChange={setScheduleDraft} />
                <div className="flex items-center justify-between gap-2">
                  <div>
                    {boundSchedule && (
                      <Button
                        size="xs"
                        variant="ghost"
                        disabled={busy}
                        className="text-muted-foreground hover:text-destructive"
                        onClick={() => {
                          const api = getJinnApi();
                          if (!api) return;
                          void api.goals.clearTaskSchedule(task.id).then(async () => {
                            setScheduleEditorOpen(false);
                            toast.success("已移除该任务的定时触发器");
                            await load(true);
                            onChanged?.();
                          }).catch((cause) => toast.error(ipcErrorMessage(cause)));
                        }}
                      >
                        移除定时
                      </Button>
                    )}
                  </div>
                  <div className="flex items-center gap-1.5">
                    <Button size="xs" variant="ghost" onClick={() => setScheduleEditorOpen(false)}>取消</Button>
                    <Button
                      size="xs"
                      variant="default"
                      disabled={busy || (scheduleDraft.scheduleCron !== null && !isValidScheduleCron(scheduleDraft.scheduleCron))}
                      onClick={() => {
                        const api = getJinnApi();
                        if (!api) return;
                        void api.goals
                          .setTaskSchedule(task.id, {
                            enabled: true,
                            runOnce: !scheduleDraft.scheduleCron,
                            runAt: scheduleDraft.scheduleCron ? null : scheduleDraft.scheduledAt,
                            cronExpr: scheduleDraft.scheduleCron,
                          })
                          .then(async () => {
                            setScheduleEditorOpen(false);
                            toast.success("定时触发器已绑定");
                            await load(true);
                            onChanged?.();
                          })
                          .catch((cause) => toast.error(ipcErrorMessage(cause)));
                      }}
                    >
                      保存定时
                    </Button>
                  </div>
                </div>
              </div>
            )}

            {!hasCollab && task.partnerJobId && (
              <LinkedPartnerJobCard
                jobId={task.partnerJobId}
                taskStatus={task.status}
                fallbackThreadId={task.threadId}
                onJobChanged={() => {
                  void load(true);
                  onChanged?.();
                }}
              />
            )}

            {running && (
              <div className="rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning">
                {linkedJobActive
                  ? `伙伴「${linkedPartnerName}」正在后台执行该任务：如需终止，可直接点击上方「停止作业」或等待执行结束。`
                  : "任务正在执行中：如需终止或标记完成，请先在关联对话停止执行或等待本轮结束。"}
              </div>
            )}

            {task.blockedReason && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning">
                <span className="min-w-0 break-words">受阻：{task.blockedReason}</span>
                {!hasCollab && !running && (
                  <Button size="xs" variant="outline" disabled={busy} onClick={() => void applyUpdate({ status: "pending", blockedReason: null }, "已解除阻塞，任务回到待开始")}>
                    解除阻塞
                  </Button>
                )}
              </div>
            )}

            {/* User-owned optional definition blocks: consistently inline-editable when present! */}
            <InlineProseField
              label="约束条件"
              value={task.boundaries}
              placeholder="点击补充约束条件…"
              ariaLabel="编辑约束条件"
              busy={busy}
              hideWhenEmpty
              onEditingChange={setProseDirty}
              onSave={(next) => saveDefinitionField({ boundaries: next }, "约束条件已保存")}
            />
            {!hasCollab && (
              <InlineProseField
                label="验收标准"
                value={task.acceptanceCriteria}
                placeholder="点击补充验收标准…"
                ariaLabel="编辑验收标准"
                busy={busy}
                hideWhenEmpty
                onEditingChange={setProseDirty}
                onSave={(next) => saveDefinitionField({ acceptanceCriteria: next }, "验收标准已保存")}
              />
            )}

            {/* Read-only System Provenance Footer (visually distinct from editable fields) */}
            {hasSystemMeta && (
              <div className="space-y-2 border-t border-border/60 pt-3 text-[11.5px] text-muted-foreground">
                <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5">
                  {view.children.length > 0 && (
                    <span className="tabular-nums">子任务进度：{childrenDone}/{view.children.length}</span>
                  )}
                  {task.threadId && (
                    <span className="inline-flex min-w-0 max-w-full items-center gap-1.5">
                      <span className="shrink-0">关联对话</span>
                      <ResourceChip ref={formatResourceRef({ kind: "thread", target: task.threadId })} size="xs" />
                    </span>
                  )}
                </div>
                <TaskExecutionSummary progressSummary={task.progressSummary} nextAction={task.nextAction} />
              </div>
            )}

            {task.status === "done" && (
              <div className="rounded-lg border border-success/30 bg-success/8 px-3 py-2 text-xs">
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                  <span className="font-medium text-success">完成确认</span>
                  <span>{task.completedBy ? (COMPLETION_ACTOR_LABELS[task.completedBy] ?? task.completedBy) : "未记录"}</span>
                  {task.completedAt && <span className="text-[11px] tabular-nums text-muted-foreground">{formatDateTime(task.completedAt)}</span>}
                </div>
                {task.completionNote && <p className="mt-1 break-words text-foreground/85">{task.completionNote}</p>}
              </div>
            )}
          </DomainCard>

          {/* ② 关系与拆解 */}
          <DomainCard
            icon={<GitBranch className="size-3.5" />}
            label="关系与拆解"
            rightMeta={
              <>
                {view.children.length > 0 && (
                  <span className="tabular-nums">
                    {childrenDone}/{view.children.length} 完成
                  </span>
                )}
                {stages !== null && !inDrawer && (
                  <div className="inline-flex h-7 items-center rounded-full bg-surface-recessed p-0.5 text-[11px]">
                    <button
                      type="button"
                      onClick={() => setSubViewMode("tree")}
                      className={cn(
                        "h-full rounded-full px-2.5 transition-colors",
                        subViewMode === "tree" ? "bg-background font-medium text-foreground shadow-2xs" : "text-muted-foreground hover:text-foreground",
                      )}
                    >
                      层级流
                    </button>
                    <button
                      type="button"
                      onClick={() => setSubViewMode("graph")}
                      className={cn(
                        "h-full rounded-full px-2.5 transition-colors",
                        subViewMode === "graph" ? "bg-background font-medium text-foreground shadow-2xs" : "text-muted-foreground hover:text-foreground",
                      )}
                    >
                      拓扑图
                    </button>
                  </div>
                )}
              </>
            }
          >
            {view.parent && relation && (
              <dl className="grid gap-x-5 gap-y-2 border-b border-border/60 pb-3 text-xs sm:grid-cols-2">
                <div className="min-w-0">
                  <dt className="text-[11px] text-muted-foreground">上级任务</dt>
                  <dd className="mt-0.5">
                    <Button size="xs" variant="outline" aria-label={`查看父任务 ${view.parent.title}`} onClick={() => onOpenTask?.(view.parent!.id)}>
                      {view.parent.title}（{TASK_STATUS_LABELS[view.parent.status]}）
                    </Button>
                  </dd>
                </div>
                {relation.stageLabel && (
                  <div className="min-w-0">
                    <dt className="text-[11px] text-muted-foreground">当前阶段</dt>
                    <dd className="mt-1 font-medium">{relation.stageLabel}</dd>
                  </div>
                )}
                {relation.previousLabel && (
                  <div className="min-w-0">
                    <dt className="text-[11px] text-muted-foreground">前置依赖</dt>
                    <dd className="mt-1">{relation.previousLabel}</dd>
                  </div>
                )}
                {relation.nextLabel && (
                  <div className="min-w-0">
                    <dt className="text-[11px] text-muted-foreground">完成后解锁</dt>
                    <dd className="mt-1">{relation.nextLabel}</dd>
                  </div>
                )}
                {view.stageSiblings.length > 0 && (
                  <div className="min-w-0 sm:col-span-2">
                    <dt className="text-[11px] text-muted-foreground">同阶段并行</dt>
                    <dd className="mt-1 flex flex-wrap gap-1.5">
                      {view.stageSiblings.map((sibling) => (
                        <Button key={sibling.id} size="xs" variant="outline" aria-label={`查看并行任务 ${sibling.title}`} onClick={() => onOpenTask?.(sibling.id)}>
                          {sibling.title}（{TASK_STATUS_LABELS[sibling.status]}）
                        </Button>
                      ))}
                    </dd>
                  </div>
                )}
              </dl>
            )}

            {/* Peer dependencies (Blocked by / Blocks — v21) */}
            <div className="space-y-2 border-b border-border/60 pb-3 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground">
                  <Link2 className="size-3" />
                  <span>前置依赖（Blocked by）</span>
                </span>
                {unfinishedDependencies.length > 0 && (
                  <span className="rounded-full bg-warning/12 px-2 py-0.5 text-[10.5px] font-medium text-warning">
                    等待 {unfinishedDependencies.length} 项前置完成
                  </span>
                )}
              </div>
              <TaskDependencyPicker
                excludeTaskId={task.id}
                selectedIds={dependencies.map((dep) => dep.id)}
                knownDependencies={dependencies}
                disabled={depsBusy || closed}
                onChange={(nextIds) => void handleUpdateDependencies(nextIds)}
                onOpenTask={onOpenTask}
              />
              {dependents.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5 pt-1">
                  <span className="text-[11px] text-muted-foreground">阻塞下游（Blocks）：</span>
                  {dependents.map((dep) => (
                    <Button
                      key={dep.id}
                      size="xs"
                      variant="outline"
                      onClick={() => onOpenTask?.(dep.id)}
                      className="h-6 rounded-full px-2.5 text-[11px]"
                    >
                      {dep.title}（{TASK_STATUS_LABELS[dep.status]}）
                    </Button>
                  ))}
                </div>
              )}
            </div>

            {(stages !== null || view.children.length > 0) && (
              <div className="space-y-2 text-xs">
                <div className="text-[11px] font-medium text-muted-foreground">
                  {stages !== null ? "阶段与子任务（自上而下执行）" : "子任务"}
                  {view.children.length > 0 && ` · 完成 ${childrenDone}/${view.children.length}`}
                </div>

                {stages !== null ? (
                  <>
                    {subViewMode === "graph" && !inDrawer ? (
                      <StageTopologyGraph stages={stages} stageGroups={stageGroups} onOpenTask={onOpenTask} />
                    ) : (
                      <DndContext
                        sensors={subtaskSensors}
                        collisionDetection={closestCenter}
                        onDragStart={handleSubtaskDragStart}
                        onDragCancel={clearSubtaskDragGuard}
                        onDragEnd={(event) => {
                          clearSubtaskDragGuard();
                          void handleSubtaskDragEnd(event);
                        }}
                      >
                        <ol className="space-y-2">
                          {stages.items.map((stage: TaskFlowStage, index: number) => {
                            const group = stageGroups.find((entry) => entry.stageId === stage.id);
                            const stageChildren = group?.children ?? [];
                            const allStageDone = stageChildren.length > 0 && stageChildren.every((child) => child.status === "done");
                            return (
                              <DroppableStageBox key={stage.id} stageId={stage.id}>
                              <div className="group flex flex-wrap items-center gap-1.5 px-3 py-2">
                                {renamingStageId === stage.id ? (
                                  <>
                                    <Input
                                      data-inline-editor="true"
                                      size="sm"
                                      autoFocus
                                      aria-label="新的阶段名称"
                                      value={renameDraft}
                                      onChange={(event) => setRenameDraft(event.target.value)}
                                      onKeyDown={(event) => {
                                        if (event.key === "Enter" && renameDraft.trim()) {
                                          event.preventDefault();
                                          applyStageOperation({ kind: "rename_stage", stageId: stage.id, label: renameDraft.trim() }, "阶段已重命名");
                                        } else if (event.key === "Escape") {
                                          event.preventDefault();
                                          event.stopPropagation();
                                          setRenamingStageId(null);
                                          setRenameDraft("");
                                        }
                                      }}
                                      className="min-w-0 flex-1"
                                    />
                                    <Button
                                      size="xs"
                                      variant="secondary"
                                      disabled={flowBusy || !renameDraft.trim()}
                                      onClick={() => applyStageOperation({ kind: "rename_stage", stageId: stage.id, label: renameDraft.trim() }, "阶段已重命名")}
                                    >
                                      保存
                                    </Button>
                                    <Button size="xs" variant="ghost" onClick={() => { setRenamingStageId(null); setRenameDraft(""); }}>
                                      取消
                                    </Button>
                                  </>
                                ) : (
                                  <>
                                    <span className={cn("font-mono text-[11px] tabular-nums", allStageDone ? "text-success" : "text-muted-foreground")}>
                                      {allStageDone ? <Check className="inline size-3.5" /> : String(index + 1).padStart(2, "0")}
                                    </span>
                                    <button
                                      type="button"
                                      onClick={() => { setRenamingStageId(stage.id); setRenameDraft(stage.label); }}
                                      title="点击直接重命名阶段"
                                      className="min-w-0 flex-1 truncate text-left font-medium text-foreground transition-colors hover:text-primary"
                                    >
                                      {stage.label}
                                    </button>
                                    {stageChildren.length > 1 && <span className="text-[11px] text-muted-foreground">· 并行</span>}
                                    {stage.unlockStatus === "pending_wake" && <Badge variant="accent">{stageUnlockLabel(stage.unlockStatus)}</Badge>}
                                    <div className="flex items-center gap-0.5">
                                      <Button
                                        size="icon-xs"
                                        variant="ghost"
                                        aria-label={`在阶段 ${stage.label} 新增子任务`}
                                        title="向此阶段添加子任务"
                                        onClick={() => {
                                          setSplitStageId(stage.id);
                                          splitInputRef.current?.focus();
                                        }}
                                      >
                                        <Plus className="size-3" />
                                      </Button>
                                      <Button
                                        size="icon-xs"
                                        variant="ghost"
                                        aria-label={`上移阶段 ${stage.label}`}
                                        disabled={flowBusy || index === 0}
                                        onClick={() => {
                                          const ordered = stages.items.map((item) => item.id);
                                          [ordered[index - 1], ordered[index]] = [ordered[index]!, ordered[index - 1]!];
                                          applyStageOperation({ kind: "reorder_stages", orderedStageIds: ordered }, "阶段顺序已更新");
                                        }}
                                      >
                                        <ArrowUp className="size-3" />
                                      </Button>
                                      <Button
                                        size="icon-xs"
                                        variant="ghost"
                                        aria-label={`下移阶段 ${stage.label}`}
                                        disabled={flowBusy || index === stages.items.length - 1}
                                        onClick={() => {
                                          const ordered = stages.items.map((item) => item.id);
                                          [ordered[index], ordered[index + 1]] = [ordered[index + 1]!, ordered[index]!];
                                          applyStageOperation({ kind: "reorder_stages", orderedStageIds: ordered }, "阶段顺序已更新");
                                        }}
                                      >
                                        <ArrowDown className="size-3" />
                                      </Button>
                                      <Button
                                        size="icon-xs"
                                        variant="ghost"
                                        aria-label={`重命名阶段 ${stage.label}`}
                                        onClick={() => { setRenamingStageId(stage.id); setRenameDraft(stage.label); }}
                                      >
                                        <Pencil className="size-3" />
                                      </Button>
                                      <Button
                                        size="icon-xs"
                                        variant="ghost"
                                        aria-label={`删除阶段 ${stage.label}`}
                                        disabled={flowBusy || stageChildren.length > 0}
                                        title={stageChildren.length > 0 ? "阶段下还有子任务；先移走或删除它们。" : undefined}
                                        onClick={() => applyStageOperation({ kind: "remove_stage", stageId: stage.id }, "阶段已删除")}
                                      >
                                        <Trash2 className="size-3" />
                                      </Button>
                                    </div>
                                  </>
                                )}
                              </div>
                              {stageChildren.length > 0 && (
                                <SortableContext items={stageChildren.map((c) => c.id)} strategy={verticalListSortingStrategy}>
                                  <div className="divide-y divide-border/60 border-t border-border/70 bg-card">
                                    {stageChildren.map((child) => (
                                      <SubTaskRow
                                        key={child.id}
                                        child={child}
                                        stageId={stage.id}
                                        draggable
                                        suppressClickRef={suppressSubtaskClickRef}
                                        onOpenTask={onOpenTask}
                                      />
                                    ))}
                                  </div>
                                </SortableContext>
                              )}
                            </DroppableStageBox>
                          );
                        })}
                        </ol>
                      </DndContext>
                    )}

                    <div className="flex items-center gap-1.5 pt-0.5">
                      <Input
                        size="sm"
                        aria-label="新增阶段名称"
                        placeholder="加一个阶段…"
                        value={stageDraft}
                        disabled={flowBusy}
                        onChange={(event) => setStageDraft(event.target.value)}
                        onKeyDown={(event) => {
                          if (event.key === "Enter" && stageDraft.trim()) {
                            event.preventDefault();
                            applyStageOperation({ kind: "add_stage", label: stageDraft.trim() }, "阶段已添加");
                          }
                        }}
                      />
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={flowBusy || !stageDraft.trim()}
                        onClick={() => applyStageOperation({ kind: "add_stage", label: stageDraft.trim() }, "阶段已添加")}
                      >
                        <Plus className="size-3.5" />
                        添加阶段
                      </Button>
                    </div>
                  </>
                ) : (
                  <DndContext
                    sensors={subtaskSensors}
                    collisionDetection={closestCenter}
                    onDragStart={handleSubtaskDragStart}
                    onDragCancel={clearSubtaskDragGuard}
                    onDragEnd={(event) => {
                      clearSubtaskDragGuard();
                      void handleSubtaskDragEnd(event);
                    }}
                  >
                    <SortableContext items={view.children.map((c) => c.id)} strategy={verticalListSortingStrategy}>
                      <div className="divide-y divide-border/60 overflow-hidden rounded-lg border border-border/80 bg-card">
                        {stageGroups.flatMap((group) => group.children).map((child) => (
                          <SubTaskRow
                            key={child.id}
                            child={child}
                            draggable
                            suppressClickRef={suppressSubtaskClickRef}
                            onOpenTask={onOpenTask}
                          />
                        ))}
                      </div>
                    </SortableContext>
                  </DndContext>
                )}

                {(() => {
                  const loose = stageGroups.find((group) => group.stageId === null);
                  if (!loose || stages === null) return null;
                  return (
                    <div className="space-y-1">
                      <div className="text-[11px] text-muted-foreground">未挂到阶段</div>
                      <div className="divide-y divide-border/60 overflow-hidden rounded-lg border border-border/80 bg-card">
                        {loose.children.map((child) => (
                          <SubTaskRow key={child.id} child={child} onOpenTask={onOpenTask} />
                        ))}
                      </div>
                    </div>
                  );
                })()}
              </div>
            )}

            {stageConflict && conflictBanner({
              message: stageConflict,
              onRefresh: () => {
                setStageConflict(null);
                void load(true);
              },
            })}

            {/* Slim Linear-style inline split bar (Jinn Radix Select for stage picker) */}
            <div className="flex flex-wrap items-center gap-1.5 rounded-lg border border-dashed border-border/80 bg-surface-recessed/30 p-2">
              <Input
                ref={splitInputRef}
                size="sm"
                aria-label="子任务标题"
                placeholder="拆出一条子任务（回车提交）…"
                value={splitTitle}
                disabled={flowBusy}
                onChange={(event) => setSplitTitle(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && splitTitle.trim()) {
                    event.preventDefault();
                    void addChild();
                  }
                }}
                className="min-w-40 flex-1 bg-background"
              />
              {stages !== null && stages.items.length > 0 && (
                <Select
                  value={splitStageId || NO_STAGE_VALUE}
                  disabled={flowBusy}
                  onValueChange={(next) => setSplitStageId(next === NO_STAGE_VALUE ? "" : next)}
                >
                  <SelectTrigger size="sm" aria-label="子任务挂接阶段" className="h-8 min-w-[128px] bg-background text-xs">
                    <SelectValue placeholder="不挂阶段" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={NO_STAGE_VALUE} className="text-xs">不挂阶段</SelectItem>
                    {stages.items.map((stage) => (
                      <SelectItem key={stage.id} value={stage.id} className="text-xs">阶段：{stage.label}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              )}
              <Button size="sm" variant="secondary" disabled={flowBusy || !splitTitle.trim()} onClick={() => void addChild()}>
                <Plus className="size-3.5" />
                拆出
              </Button>
            </div>
          </DomainCard>

          {/* ③ 资源与产物 */}
          <DomainCard
            icon={<FolderOpen className="size-3.5" />}
            label="资源与产物"
            rightMeta={
              (view.inputRefs.length > 0 || view.artifacts.length > 0) ? (
                <span className="tabular-nums">输入 {view.inputRefs.length} · 产物 {view.artifacts.length}</span>
              ) : undefined
            }
          >
            <div className="grid gap-4 md:grid-cols-2">
              <div className="space-y-2">
                <div className="text-[11px] font-medium text-muted-foreground">输入资料（只读引用）</div>
                {view.inputRefs.length > 0 && (
                  <ul className="space-y-1.5">
                    {view.inputRefs.map((entry) => (
                      <li key={entry.ref} className="space-y-1 rounded-lg border border-border bg-surface-recessed/50 p-2.5 text-xs">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <ResourceChip ref={entry.ref} size="xs" className="min-w-0" />
                          {entry.label && <span className="min-w-0 break-words">{entry.label}</span>}
                          {!entry.available && <Badge variant="warning">不可用</Badge>}
                          <Button
                            size="icon-xs"
                            variant="ghost"
                            aria-label={`移除输入资料 ${entry.label ?? entry.ref}`}
                            disabled={flowBusy}
                            className="ml-auto"
                            onClick={() => removeInputRef(entry.ref)}
                          >
                            <Trash2 className="size-3" />
                          </Button>
                        </div>
                        <div className="text-[10.5px] text-muted-foreground">
                          来源：{entry.addedBy === "user" ? "你" : agentName} · {formatDateTime(entry.addedAt)}
                        </div>
                        {!entry.available && entry.statusDetail && <div className="text-[11px] text-warning">{entry.statusDetail}</div>}
                      </li>
                    ))}
                  </ul>
                )}
                <div className="flex items-center gap-1.5">
                  <Input
                    size="sm"
                    aria-label="新增输入资料引用"
                    placeholder="file:报告.md 这类引用地址…"
                    value={refDraft}
                    disabled={flowBusy}
                    onChange={(event) => { setRefDraft(event.target.value); setRefProblem(null); }}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" && refDraft.trim()) {
                        event.preventDefault();
                        addInputRef();
                      }
                    }}
                  />
                  <Button size="sm" variant="secondary" disabled={flowBusy || !refDraft.trim()} onClick={addInputRef}>
                    <Plus className="size-3.5" />
                    登记
                  </Button>
                </div>
                {refProblem && <p role="alert" className="text-[11px] text-warning">{refProblem}</p>}
                {refConflict && conflictBanner({
                  message: refConflict,
                  onRefresh: () => {
                    setRefConflict(null);
                    void load(true);
                  },
                })}
              </div>

              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2 text-[11px] font-medium text-muted-foreground">
                  <span>验收交付物</span>
                  {view.artifacts.length > 0 && (
                    <button
                      type="button"
                      className="text-[11px] hover:text-foreground"
                      onClick={() => void focusResource(`artifact:${view.artifacts[0]!.id}`, "resources")}
                    >
                      在产物库查看
                    </button>
                  )}
                </div>
                {view.artifacts.length > 0 ? (
                  <div className="flex flex-wrap items-center gap-1.5">
                    {view.artifacts.slice(0, 6).map((artifact) => (
                      <span key={artifact.id} className="inline-flex items-center gap-1" title={artifact.title}>
                        <ResourceChip ref={formatResourceRef({ kind: "artifact", target: artifact.id })} size="xs" />
                        {artifact.status === "missing" && <Badge variant="warning">缺失</Badge>}
                      </span>
                    ))}
                    {view.artifacts.length > 6 && (
                      <span className="text-[11px] text-muted-foreground">+{view.artifacts.length - 6}</span>
                    )}
                  </div>
                ) : (
                  <p className="text-[11.5px] text-muted-foreground">暂无已登记交付物</p>
                )}
              </div>
            </div>
          </DomainCard>

          {/* ④ 评审与推进 */}
          <DomainCard
            icon={<GitPullRequest className="size-3.5" />}
            label="评审与推进"
            rightMeta={
              !hasCollab && task.status === "pending" && !task.partnerJobId && !arrangeOpen ? (
                <Button size="xs" variant="outline" onClick={() => setArrangeOpen(true)}>
                  <Users className="size-3.5" />
                  安排伙伴协作
                </Button>
              ) : undefined
            }
          >
            {hasCollab ? (
              collabError ? (
                <ErrorBanner
                  whatHappened={`读取协作进展失败：${collabError}`}
                  whatToDo="点击重试重新读取；任务本身没有改动。"
                  whatIsSafe="协作记录与验收结论都保留在磁盘上。"
                  onRetry={() => void loadCollab(false)}
                />
              ) : collab ? (
                <TaskCollaborationSection
                  taskId={task.id}
                  taskStatus={task.status}
                  threadId={task.threadId}
                  collaboration={collab}
                  onChanged={() => {
                    void load(true);
                    onChanged?.();
                  }}
                  onRefreshed={async () => {
                    await load(true);
                  }}
                  onFormGuardChange={reportCollabGuard}
                />
              ) : (
                <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
                  {collabLoading && <RefreshCw className="size-3 animate-spin motion-reduce:animate-none" />}
                  正在读取协作进展…
                </p>
              )
            ) : null}

            {/* 普通待开始任务可随时按需升级为伙伴协作（1-click 伙伴胶囊 + 分段验收方式 + Switch） */}
            {!hasCollab && arrangeOpen && (
              <div className="space-y-3 rounded-xl border border-primary/35 bg-surface-recessed/45 p-3.5 text-xs">
                <div className="flex items-center justify-between">
                  <span className="font-medium">安排伙伴协作</span>
                  <Button size="xs" variant="ghost" disabled={arrangeBusy} onClick={() => setArrangeOpen(false)}>取消</Button>
                </div>
                {partnersLoading ? (
                  <p className="text-[11px] text-muted-foreground">正在读取可用伙伴…</p>
                ) : partners.length === 0 ? (
                  <p className="text-[11px] text-warning">当前没有已启用的执行伙伴；可先在伙伴页启用后再安排。</p>
                ) : (
                  <>
                    <div className="space-y-1.5">
                      <div className="text-[11px] text-muted-foreground">执行伙伴</div>
                      <PartnerPicker
                        partners={partners}
                        value={arrangeExecutorId}
                        disabled={arrangeBusy}
                        ariaLabel="安排执行伙伴"
                        onChange={setArrangeExecutorId}
                      />
                    </div>
                    <div className="space-y-1.5">
                      <div className="text-[11px] text-muted-foreground">验收方式</div>
                      <ReviewerModeSegmented
                        value={arrangeReviewerMode}
                        partnerDisabled={arrangeReviewerCandidates.length === 0}
                        disabled={arrangeBusy}
                        ariaLabel="安排验收方式"
                        onChange={setArrangeReviewerMode}
                      />
                    </div>
                    {arrangeReviewerMode === "partner" && arrangeReviewerCandidates.length > 0 && (
                      <div className="space-y-1.5">
                        <div className="text-[11px] text-muted-foreground">验收伙伴</div>
                        <PartnerPicker
                          partners={arrangeReviewerCandidates}
                          value={resolvedArrangeReviewerId}
                          disabled={arrangeBusy}
                          ariaLabel="安排验收伙伴"
                          onChange={setArrangeReviewerPartnerId}
                        />
                      </div>
                    )}
                    <Textarea
                      aria-label="安排验收标准"
                      rows={2}
                      value={arrangeCriteriaText}
                      disabled={arrangeBusy}
                      onChange={(event) => setArrangeCriteriaText(event.target.value)}
                      placeholder="验收标准（每行一条，可选）"
                    />
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <Switch
                          id="arrange-start-switch"
                          size="sm"
                          aria-label="安排后立即启动协作"
                          checked={arrangeStartNow}
                          disabled={arrangeBusy}
                          onCheckedChange={setArrangeStartNow}
                        />
                        <label htmlFor="arrange-start-switch" className="cursor-pointer text-xs text-muted-foreground">
                          安排后立即启动协作
                        </label>
                      </div>
                      <Button size="xs" variant="default" disabled={arrangeBusy} onClick={() => void submitArrangeCollaboration()}>
                        {arrangeBusy ? "提交中…" : "确认安排"}
                      </Button>
                    </div>
                  </>
                )}
              </div>
            )}

            {/* 底部操作盒：普通任务直接标记完成；协作任务走上方 PR 结算盒，底部仅留辅助状态动作。 */}
            {(!hasCollab || closed || (!running && (collab?.card.activeJobId ?? null) === null)) && (
              <div className="space-y-2 rounded-lg border border-border bg-surface-recessed/50 p-3">
                {!hasCollab && !closed && !running && (
                  <Input
                    aria-label="完成确认备注"
                    size="sm"
                    value={completionNote}
                    onChange={(event) => setCompletionNote(event.target.value)}
                    placeholder="完成备注（可选）"
                    className="w-full bg-background"
                  />
                )}
                <div className="flex flex-wrap items-center gap-2">
                  {!hasCollab && !closed && !running && (
                    <Button
                      size="sm"
                      variant="default"
                      disabled={busy}
                      onClick={() => void applyUpdate({ status: "done", completionNote: completionNote.trim() || null }, "任务已标记完成（由你确认）")}
                    >
                      标记完成
                    </Button>
                  )}
                  {!hasCollab && task.status === "blocked" && !running && (
                    <Button size="sm" variant="secondary" disabled={busy} onClick={() => void applyUpdate({ status: "pending", blockedReason: null }, "已解除阻塞，任务回到待开始")}>
                      解除阻塞
                    </Button>
                  )}
                  {!hasCollab && task.status === "waiting" && !running && (
                    <Button size="sm" variant="secondary" disabled={busy} onClick={() => void applyUpdate({ status: "pending" }, "已回到待开始")}>
                      继续推进
                    </Button>
                  )}
                  {closed && (
                    <Button size="sm" variant="secondary" disabled={busy} onClick={() => void applyUpdate({ status: "pending", completionNote: null }, "任务已重开")}>
                      重开任务
                    </Button>
                  )}
                  {!closed && !running && (collab?.card.activeJobId ?? null) === null && (
                    <Button size="sm" variant="outline" disabled={busy} onClick={() => void applyUpdate({ status: "cancelled" }, "任务已取消")}>
                      取消任务
                    </Button>
                  )}
                </div>
              </div>
            )}
          </DomainCard>

          {loading && (
            <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
              <RefreshCw className="size-3 animate-spin motion-reduce:animate-none" />
              正在刷新任务详情…
            </div>
          )}
        </>
      ) : null}
    </div>
  );
}
