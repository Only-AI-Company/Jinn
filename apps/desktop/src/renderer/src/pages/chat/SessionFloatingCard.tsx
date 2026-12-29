import {
  ChevronRight,
  FileDiff,
  GitBranch,
  Info,
  Layers,
  Loader2,
  Maximize2,
  MessagesSquare,
  Minimize2,
  RefreshCw,
} from "lucide-react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import type { PartnerConfig, TaskStatus, ThreadRecord } from "@shared/domain";
import { describePartnerJobHeadline, selectThreadJobFocus } from "@shared/domain";
import { formatResourceRef } from "@shared/resourceRefs";
import {
  resolveTaskDisplayState,
  selectThreadTaskFlowFocus,
  type TaskCollabSummary,
  type TaskListItem,
  type TaskWorkbenchDetailView,
} from "@shared/taskIpc";
import type { GitWorkspaceDiffResult } from "@shared/workspaceFiles";
import { OwlAvatar } from "@/components/domains/OwlAvatar";
import { SubTaskDrawer } from "@/components/domains/SubTaskDrawer";
import { groupChildrenByStage, stageUnlockLabel } from "@/components/domains/TaskWorkbenchDetail";
import { Invite } from "./RoomChat";
import { Button } from "@/components/ui/button";
import { getJinnApi } from "@/lib/bridge";
import { cn } from "@/lib/cn";
import { useAppStore } from "@/store/useAppStore";

type CardDrawerTab = "changes" | "tasks" | "jobs";

function taskStatusDotClass(status: TaskStatus, collabSummary?: TaskCollabSummary | null): string {
  const display = resolveTaskDisplayState({ status, collabSummary });
  switch (display.ring) {
    case "done":
      return "bg-success";
    case "active":
      return collabSummary?.working || status === "running" ? "bg-primary animate-pulse" : "bg-primary";
    case "attention":
      return "bg-warning";
    default:
      return "bg-muted-foreground/50";
  }
}

export interface SessionFloatingCardProps {
  readonly thread: ThreadRecord;
  readonly threadTitle: string;
  readonly partner?: PartnerConfig | null;
  readonly isStreaming: boolean;
  readonly isSessionRotating: boolean;
  readonly detailOpen: boolean;
  readonly sideOpen: boolean;
  readonly sideCount: number;
  readonly onToggleDetail: () => void;
  readonly onToggleSide: () => void;
}

/**
 * Seamless borderless session strip + expandable frosted-glass floating window.
 * Focuses strictly on real workspace Git changes and live delegated partner jobs (never raw tool
 * calls, which already live in the conversation timeline).
 */
export function SessionFloatingCard({
  thread,
  threadTitle,
  partner = null,
  isStreaming,
  isSessionRotating,
  detailOpen,
  sideOpen,
  sideCount,
  onToggleDetail,
  onToggleSide,
}: SessionFloatingCardProps): ReactElement {
  const reducedMotion = useReducedMotion() ?? false;
  const partnerJobs = useAppStore((s) => s.partnerJobs);
  const partners = useAppStore((s) => s.partners);
  const openResourcePreview = useAppStore((s) => s.openResourcePreview);
  const focusResource = useAppStore((s) => s.focusResource);
  const setPage = useAppStore((s) => s.setPage);
  const setWorkbenchOpen = useAppStore((s) => s.setWorkbenchOpen);
  const openUtilityTab = useAppStore((s) => s.openUtilityTab);

  const [expanded, setExpanded] = useState(false);
  const [drawer, setDrawer] = useState<CardDrawerTab>("changes");
  const [gitDiff, setGitDiff] = useState<GitWorkspaceDiffResult | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [threadTasks, setThreadTasks] = useState<readonly TaskListItem[]>([]);
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [taskDetail, setTaskDetail] = useState<TaskWorkbenchDetailView | null>(null);
  const [taskDetailLoading, setTaskDetailLoading] = useState(false);
  const [drawerTaskId, setDrawerTaskId] = useState<string | null>(null);
  const cardRef = useRef<HTMLDivElement | null>(null);
  const tasksReqRef = useRef(0);
  const detailReqRef = useRef(0);

  const workspacePath = thread.workspacePath ?? thread.workspacePaths[0] ?? null;
  const { activeJobs, latestActiveJob, needsUserCount, hasActiveJobs } = selectThreadJobFocus(
    partnerJobs,
    thread.id,
  );
  const { activeTasks, primaryTask, needsMeCount, hasActiveTasks } = useMemo(
    () => selectThreadTaskFlowFocus(threadTasks, thread.id),
    [threadTasks, thread.id],
  );
  const activeSelectedTask = useMemo(
    () => activeTasks.find((task) => task.id === selectedTaskId) ?? primaryTask,
    [activeTasks, primaryTask, selectedTaskId],
  );
  const activeSelectedTaskId = activeSelectedTask?.id ?? null;

  const effectiveDrawer: CardDrawerTab =
    drawer === "tasks" && hasActiveTasks
      ? "tasks"
      : drawer === "jobs" && hasActiveJobs
        ? "jobs"
        : drawer === "changes"
          ? "changes"
          : hasActiveTasks
            ? "tasks"
            : hasActiveJobs
              ? "jobs"
              : "changes";

  const openDrawer = (targetTab?: CardDrawerTab): void => {
    if (targetTab) {
      setDrawer(targetTab);
    } else if (hasActiveTasks) {
      setDrawer("tasks");
    } else if (hasActiveJobs) {
      setDrawer("jobs");
    } else {
      setDrawer("changes");
    }
    setExpanded(true);
  };

  const loadThreadTasks = useCallback(async (): Promise<void> => {
    const api = getJinnApi();
    if (!api || typeof api.goals?.pageTasks !== "function") {
      setThreadTasks([]);
      return;
    }
    const reqId = ++tasksReqRef.current;
    try {
      const page = await api.goals.pageTasks({
        threadId: thread.id,
        rootOnly: true,
        openOnly: true,
        sortBy: "updated",
        limit: 12,
      });
      if (tasksReqRef.current === reqId) {
        setThreadTasks(page.items);
      }
    } catch {
      if (tasksReqRef.current === reqId) {
        setThreadTasks([]);
      }
    }
  }, [thread.id]);

  const loadTaskDetail = useCallback(async (taskId: string): Promise<void> => {
    const api = getJinnApi();
    if (!api || typeof api.goals?.getTaskWorkbenchDetail !== "function") {
      setTaskDetail(null);
      return;
    }
    const reqId = ++detailReqRef.current;
    setTaskDetailLoading(true);
    try {
      const next = await api.goals.getTaskWorkbenchDetail(taskId);
      if (detailReqRef.current === reqId) {
        setTaskDetail(next);
      }
    } catch {
      if (detailReqRef.current === reqId) {
        setTaskDetail(null);
      }
    } finally {
      if (detailReqRef.current === reqId) {
        setTaskDetailLoading(false);
      }
    }
  }, []);

  const loadDiff = useCallback(async (): Promise<void> => {
    const api = getJinnApi();
    if (!api || !workspacePath) {
      setGitDiff(null);
      return;
    }
    setDiffLoading(true);
    try {
      const res = await api.settings.getGitDiff(workspacePath);
      setGitDiff(res);
    } catch {
      setGitDiff(null);
    } finally {
      setDiffLoading(false);
    }
  }, [workspacePath]);

  useEffect(() => {
    setExpanded(false);
    setDrawer("changes");
    setGitDiff(null);
    setThreadTasks([]);
    setSelectedTaskId(null);
    setTaskDetail(null);
    setDrawerTaskId(null);
  }, [thread.id]);

  useEffect(() => {
    void loadThreadTasks();
    const api = getJinnApi();
    if (!api || typeof api.onDomainChanged !== "function") return;
    return api.onDomainChanged((domain) => {
      if (domain === "goals" || domain === "partners") {
        void loadThreadTasks();
      }
    });
  }, [loadThreadTasks]);

  useEffect(() => {
    if (!expanded || effectiveDrawer !== "tasks" || !activeSelectedTaskId) return;
    void loadTaskDetail(activeSelectedTaskId);
    const api = getJinnApi();
    if (!api || typeof api.onDomainChanged !== "function") return;
    return api.onDomainChanged((domain) => {
      if (domain === "goals" || domain === "partners") {
        void loadTaskDetail(activeSelectedTaskId);
      }
    });
  }, [expanded, effectiveDrawer, activeSelectedTaskId, loadTaskDetail]);

  useEffect(() => {
    if (expanded && effectiveDrawer === "changes" && workspacePath && !gitDiff && !diffLoading) {
      void loadDiff();
    }
  }, [expanded, effectiveDrawer, workspacePath, gitDiff, diffLoading, loadDiff]);

  const stageGroups = useMemo(() => {
    if (!taskDetail || taskDetail.task.id !== activeSelectedTaskId) return [];
    return groupChildrenByStage(taskDetail.children, taskDetail.task.stages);
  }, [taskDetail, activeSelectedTaskId]);

  useEffect(() => {
    if (!expanded) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        event.stopPropagation();
        setExpanded(false);
      }
    };
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target as Node | null;
      if (target && cardRef.current && !cardRef.current.contains(target)) {
        setExpanded(false);
      }
    };
    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("pointerdown", onPointerDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("pointerdown", onPointerDown);
    };
  }, [expanded]);

  const changedFilesCount = gitDiff?.ok ? gitDiff.files.length : 0;

  return (
    <>
      {/* Seamless borderless canvas top strip: balanced left title + quiet right controls aligned with floating card */}
      <div className="flex h-10 shrink-0 items-center justify-between gap-3 pr-4 pl-6 select-none">
        <div className="flex min-w-0 items-center gap-2">
          {isStreaming && <span className="size-1.5 shrink-0 animate-pulse rounded-full bg-primary" />}
          <h1
            className="min-w-0 truncate text-[13px] font-medium tracking-tight text-foreground/80"
            title={threadTitle}
          >
            {threadTitle}
          </h1>
          {isSessionRotating && <span className="shrink-0 text-[11px] text-muted-foreground">整理会话中</span>}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <Button
            type="button"
            size="xs"
            variant={detailOpen ? "secondary" : "ghost"}
            onClick={onToggleDetail}
            aria-label={detailOpen ? "关闭会话详情" : "打开会话详情"}
            title={
              partner
                ? `当前对话对象：${partner.name} · 点击查看会话详情`
                : "会话详情：这条对话关联的记忆、技能与收件箱条目（只读）"
            }
            className="h-7 gap-1.5 rounded-full px-2 text-xs text-muted-foreground hover:bg-accent/70 hover:text-foreground"
          >
            {partner ? (
              <>
                <OwlAvatar avatar={partner.avatar} size="xs" className="size-4" />
                <span className="max-w-28 truncate font-medium text-foreground/85">{partner.name}</span>
              </>
            ) : (
              <Info className="size-3.5" />
            )}
          </Button>
          <Invite thread={thread} key={thread.id}/>
          <Button
            type="button"
            size="xs"
            variant={sideOpen ? "secondary" : "ghost"}
            onClick={onToggleSide}
            aria-label={sideCount > 0 ? `打开支线对话（${sideCount} 条）` : "打开支线对话"}
            title="支线对话（选中消息点「解释」会收在这里，不污染主对话上下文）"
            className="h-7 gap-1 rounded-full px-2 text-xs text-muted-foreground hover:bg-accent/70 hover:text-foreground"
          >
            <MessagesSquare className="size-3.5" />
            {sideCount > 0 && <span className="text-[11px] tabular-nums">{sideCount}</span>}
          </Button>
          {hasActiveTasks && primaryTask && (
            <Button
              type="button"
              size="xs"
              variant={expanded && effectiveDrawer === "tasks" ? "secondary" : "ghost"}
              onClick={() => openDrawer("tasks")}
              aria-label={
                needsMeCount > 0
                  ? `查看当前会话任务流程（${needsMeCount} 个待验收）`
                  : `查看当前会话进行中的任务流程：${primaryTask.title}`
              }
              title={
                primaryTask.childProgress && primaryTask.childProgress.total > 0
                  ? `${primaryTask.title}（${primaryTask.childProgress.done}/${primaryTask.childProgress.total}）`
                  : primaryTask.title
              }
              className={cn(
                "h-7 gap-1.5 rounded-full border px-2.5 text-xs font-medium",
                needsMeCount > 0
                  ? "border-warning/40 bg-warning/10 text-warning hover:bg-warning/15"
                  : "border-primary/25 bg-primary/8 text-primary hover:bg-primary/15",
              )}
            >
              {needsMeCount > 0 ? (
                <span className="size-2 shrink-0 rounded-full bg-warning" aria-hidden="true" />
              ) : (
                <GitBranch className="size-3 shrink-0" aria-hidden="true" />
              )}
              <span className="max-w-28 truncate">{primaryTask.title}</span>
              {primaryTask.childProgress && primaryTask.childProgress.total > 0 && (
                <span className="tabular-nums text-[11px] opacity-80">
                  {primaryTask.childProgress.done}/{primaryTask.childProgress.total}
                </span>
              )}
              {needsMeCount > 0 && (
                <span className="shrink-0 text-[11px]">· 待验收</span>
              )}
              {needsMeCount === 0 && activeTasks.length > 1 && (
                <span className="tabular-nums text-[11px] opacity-80">+{activeTasks.length - 1}</span>
              )}
            </Button>
          )}
          {hasActiveJobs && (
            <Button
              type="button"
              size="xs"
              variant={expanded && effectiveDrawer === "jobs" ? "secondary" : "ghost"}
              onClick={() => openDrawer("jobs")}
              aria-label={
                needsUserCount > 0
                  ? `查看当前会话 ${activeJobs.length} 个伙伴任务（${needsUserCount} 个待处理）`
                  : `查看当前会话 ${activeJobs.length} 个运行中的伙伴任务`
              }
              title={
                latestActiveJob
                  ? `最新：${latestActiveJob.partnerId}（${latestActiveJob.status === "needs_user" ? "待处理" : "运行中"}）`
                  : "查看当前会话正在运行的伙伴任务"
              }
              className={cn(
                "h-7 gap-1.5 rounded-full border px-2.5 text-xs font-medium",
                needsUserCount > 0
                  ? "border-warning/40 bg-warning/10 text-warning hover:bg-warning/15"
                  : "border-primary/25 bg-primary/8 text-primary hover:bg-primary/15",
              )}
            >
              {needsUserCount > 0 ? (
                <span className="size-2 shrink-0 rounded-full bg-warning" aria-hidden="true" />
              ) : (
                <Loader2 className="size-3 animate-spin" aria-hidden="true" />
              )}
              <span className="tabular-nums">
                {needsUserCount > 0
                  ? `${activeJobs.length} 委派 · ${needsUserCount} 待处理`
                  : `${activeJobs.length} 个伙伴工作中`}
              </span>
              {latestActiveJob && (
                <span className="max-w-24 truncate text-[11px] opacity-80">
                  · {latestActiveJob.partnerId}
                </span>
              )}
            </Button>
          )}
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            onClick={() => openDrawer()}
            aria-label="展开会话浮窗"
            aria-expanded={expanded}
            title={
              hasActiveTasks || hasActiveJobs
                ? "展开工作区变更、任务流程与委派状态浮窗"
                : "展开工作区文件变更浮窗"
            }
            className={cn(
              "size-7 rounded-full text-muted-foreground transition-colors hover:bg-accent/80 hover:text-foreground",
              expanded && "pointer-events-none opacity-0",
            )}
          >
            <Maximize2 className="size-3.5" />
          </Button>
        </div>
      </div>

      {/* Animated floating popover card anchored at top-right */}
      <AnimatePresence>
        {expanded && (
          <motion.div
            ref={cardRef}
            role="region"
            aria-label="会话变更与委派状态"
            initial={reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.92, y: -6 }}
            animate={reducedMotion ? { opacity: 1 } : { opacity: 1, scale: 1, y: 0 }}
            exit={reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.94, y: -4 }}
            transition={{ type: "spring", stiffness: 420, damping: 32, mass: 0.8 }}
            style={{ transformOrigin: "top right" }}
            className="pointer-events-auto absolute top-2.5 right-4 z-30 flex w-[min(352px,calc(100%-2rem))] flex-col overflow-hidden rounded-2xl border border-border/80 bg-background/94 shadow-floating backdrop-blur-xl"
          >
            {/* Header row: full title + Minimize2 */}
            <div className="flex items-center justify-between gap-2 px-3.5 pt-3 pb-2">
              <div className="flex min-w-0 items-center gap-1.5">
                {isStreaming && <span className="size-1.5 shrink-0 animate-pulse rounded-full bg-primary" />}
                <span className="min-w-0 truncate text-[13px] font-semibold tracking-tight text-foreground" title={threadTitle}>
                  {threadTitle}
                </span>
              </div>
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                onClick={() => setExpanded(false)}
                aria-label="收起会话浮窗"
                title="收起会话浮窗"
                className="size-6 shrink-0 rounded-full text-muted-foreground hover:bg-accent hover:text-foreground"
              >
                <Minimize2 className="size-3.5" />
              </Button>
            </div>

            {/* Segmented tab bar only appears when there are live task flows or delegated partner jobs */}
            {(hasActiveTasks || hasActiveJobs) && (
              <div className="px-3 pb-2.5">
                <div
                  className={cn(
                    "grid gap-1 rounded-lg bg-surface-recessed p-0.5",
                    hasActiveTasks && hasActiveJobs ? "grid-cols-3" : "grid-cols-2",
                  )}
                >
                  <button
                    type="button"
                    onClick={() => setDrawer("changes")}
                    className={cn(
                      "inline-flex h-6.5 items-center justify-center gap-1.5 rounded-[6px] text-[11.5px] font-medium transition-colors",
                      effectiveDrawer === "changes"
                        ? "bg-background text-foreground shadow-2xs"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    <FileDiff className="size-3" />
                    <span>文件变更</span>
                    {changedFilesCount > 0 && (
                      <span className="tabular-nums text-[10px] opacity-70">{changedFilesCount}</span>
                    )}
                  </button>

                  {hasActiveTasks && (
                    <button
                      type="button"
                      onClick={() => setDrawer("tasks")}
                      className={cn(
                        "inline-flex h-6.5 items-center justify-center gap-1.5 rounded-[6px] text-[11.5px] font-medium transition-colors",
                        effectiveDrawer === "tasks"
                          ? "bg-background text-foreground shadow-2xs"
                          : "text-muted-foreground hover:text-foreground",
                      )}
                    >
                      <GitBranch className="size-3 text-primary" />
                      <span>任务流程</span>
                      <span className="tabular-nums text-[10px] opacity-70">{activeTasks.length}</span>
                    </button>
                  )}

                  {hasActiveJobs && (
                    <button
                      type="button"
                      onClick={() => setDrawer("jobs")}
                      className={cn(
                        "inline-flex h-6.5 items-center justify-center gap-1.5 rounded-[6px] text-[11.5px] font-medium transition-colors",
                        effectiveDrawer === "jobs"
                          ? "bg-background text-foreground shadow-2xs"
                          : "text-muted-foreground hover:text-foreground",
                      )}
                    >
                      <Layers className="size-3 text-primary" />
                      <span>委派任务</span>
                      <span className="tabular-nums text-[10px] opacity-70">{activeJobs.length}</span>
                    </button>
                  )}
                </div>
              </div>
            )}

            {/* Tab body: Live Task Flow (reusing stage grouping & SubTaskDrawer) */}
            {effectiveDrawer === "tasks" && hasActiveTasks && activeSelectedTask && (
              <div className="max-h-72 overflow-y-auto bg-surface-recessed/55 px-3.5 py-2.5 text-[11.5px]">
                <div className="space-y-2">
                  <div className="flex items-center justify-between text-[10.5px] font-medium text-muted-foreground">
                    <span>进行中的任务流程 ({activeTasks.length})</span>
                    <button
                      type="button"
                      className="text-primary hover:underline"
                      onClick={() => {
                        setExpanded(false);
                        setPage("resources");
                      }}
                    >
                      任务工作台
                    </button>
                  </div>

                  {activeTasks.length > 1 && (
                    <div className="flex flex-wrap gap-1">
                      {activeTasks.map((task) => (
                        <button
                          key={task.id}
                          type="button"
                          onClick={() => setSelectedTaskId(task.id)}
                          className={cn(
                            "max-w-full truncate rounded-md px-2 py-0.5 text-[11px] transition-colors",
                            task.id === activeSelectedTask.id
                              ? "bg-background font-medium text-foreground shadow-2xs"
                              : "bg-background/45 text-muted-foreground hover:bg-background/80 hover:text-foreground",
                          )}
                          title={task.title}
                        >
                          {task.title}
                        </button>
                      ))}
                    </div>
                  )}

                  <button
                    type="button"
                    onClick={() => {
                      setExpanded(false);
                      setDrawerTaskId(activeSelectedTask.id);
                    }}
                    className="flex w-full items-center gap-2 rounded-lg bg-background/90 px-2.5 py-2 text-left transition-colors hover:bg-background"
                  >
                    <span className={cn("size-2 shrink-0 rounded-full", taskStatusDotClass(activeSelectedTask.status, activeSelectedTask.collabSummary))} />
                    <span className="min-w-0 flex-1 truncate font-medium text-foreground">
                      {activeSelectedTask.title}
                    </span>
                    {activeSelectedTask.childProgress && activeSelectedTask.childProgress.total > 0 && (
                      <span className="shrink-0 tabular-nums text-[10.5px] text-muted-foreground">
                        {activeSelectedTask.childProgress.done}/{activeSelectedTask.childProgress.total}
                      </span>
                    )}
                    <span className="shrink-0 text-[10px] text-muted-foreground">
                      {activeSelectedTask.collabSummary?.needsMe
                        ? "待验收"
                        : resolveTaskDisplayState({ status: activeSelectedTask.status, collabSummary: activeSelectedTask.collabSummary }).label}
                    </span>
                    <ChevronRight className="size-3 shrink-0 text-muted-foreground/70" />
                  </button>

                  {taskDetailLoading && (!taskDetail || taskDetail.task.id !== activeSelectedTask.id) ? (
                    <p className="py-2 text-center text-[11px] text-muted-foreground">正在读取阶段与子任务…</p>
                  ) : stageGroups.length > 0 ? (
                    <div className="space-y-2">
                      {stageGroups.map((group) => {
                        const doneCount = group.children.filter((c) => c.status === "done").length;
                        return (
                          <div key={group.stageId ?? group.label} className="space-y-1">
                            <div className="flex items-center justify-between gap-2 px-0.5 text-[10.5px] text-muted-foreground">
                              <span className="truncate font-medium text-foreground/80">{group.label}</span>
                              <div className="flex shrink-0 items-center gap-1.5 tabular-nums">
                                {group.unlock !== null && (
                                  <span className="rounded bg-background/80 px-1.5 py-0.5 text-[9.5px]">
                                    {stageUnlockLabel(group.unlock)}
                                  </span>
                                )}
                                <span>
                                  {doneCount}/{group.children.length}
                                </span>
                              </div>
                            </div>
                            <div className="space-y-1">
                              {group.children.map((child) => (
                                <button
                                  key={child.id}
                                  type="button"
                                  onClick={() => {
                                    setExpanded(false);
                                    setDrawerTaskId(child.id);
                                  }}
                                  className="flex w-full items-center gap-2 rounded-lg bg-background/75 px-2.5 py-1.5 text-left transition-colors hover:bg-background"
                                >
                                  <span className={cn("size-1.5 shrink-0 rounded-full", taskStatusDotClass(child.status, child.collabSummary))} />
                                  <span className="min-w-0 flex-1 truncate text-foreground/90">{child.title}</span>
                                  {child.progress.total > 0 && (
                                    <span className="shrink-0 tabular-nums text-[10px] text-muted-foreground">
                                      {child.progress.done}/{child.progress.total}
                                    </span>
                                  )}
                                  <span className="shrink-0 text-[10px] text-muted-foreground">
                                    {resolveTaskDisplayState({ status: child.status, collabSummary: child.collabSummary }).label}
                                  </span>
                                  <ChevronRight className="size-3 shrink-0 text-muted-foreground/60" />
                                </button>
                              ))}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  ) : (
                    <p className="px-1 text-[11px] leading-relaxed text-muted-foreground">
                      {activeSelectedTask.collabSummary?.nextStep ||
                        activeSelectedTask.nextAction ||
                        activeSelectedTask.progressSummary ||
                        "点击上方主任务查看详情、协作状态与交付物。"}
                    </p>
                  )}
                </div>
              </div>
            )}

            {/* Tab body: Live Delegated Partner Jobs for current session (latest round first) */}
            {effectiveDrawer === "jobs" && hasActiveJobs && (
              <div className="max-h-60 overflow-y-auto bg-surface-recessed/55 px-3.5 py-2.5 text-[11.5px]">
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between text-[10.5px] font-medium text-muted-foreground">
                    <span>运行中的委派任务 ({activeJobs.length})</span>
                    <button
                      type="button"
                      className="text-primary hover:underline"
                      onClick={() => {
                        setExpanded(false);
                        setWorkbenchOpen(true);
                        openUtilityTab("live");
                      }}
                    >
                      在工作台查看
                    </button>
                  </div>
                  {activeJobs.map((job, idx) => {
                    const meta = describePartnerJobHeadline(job);
                    return (
                      <button
                        key={job.id}
                        type="button"
                        onClick={() => {
                          setExpanded(false);
                          useAppStore.getState().openJobRuntime(job.id);
                        }}
                        className="flex w-full items-center gap-2 rounded-lg bg-background/85 px-2.5 py-1.5 text-left transition-colors hover:bg-background"
                      >
                        {meta.isAttention ? (
                          <span className="size-2 shrink-0 rounded-full bg-warning" />
                        ) : (
                          <Loader2 className="size-3 shrink-0 animate-spin text-primary" />
                        )}
                        <span className="shrink-0 font-medium text-foreground/85">{partners.find((item) => item.id === job.partnerId)?.name ?? job.partnerId}</span>
                        {idx === 0 && (
                          <span className="shrink-0 rounded bg-primary/10 px-1 py-0.5 text-[9.5px] text-primary">
                            最新
                          </span>
                        )}
                        <span className="min-w-0 flex-1 truncate text-foreground">{meta.headline}</span>
                        <span className="shrink-0 text-[10px] text-muted-foreground">
                          {meta.statusLabel}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            {/* Tab body: Workspace Git Changes */}
            {effectiveDrawer === "changes" && (
              <div className="max-h-60 overflow-y-auto bg-surface-recessed/55 px-3.5 py-2.5 text-[11.5px]">
                {!workspacePath ? (
                  <p className="py-3 text-center text-[11px] text-muted-foreground">
                    当前对话未绑定工作目录，绑定后可查看文件变更
                  </p>
                ) : (
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between gap-2 text-[10.5px] text-muted-foreground">
                      <span className="min-w-0 truncate font-mono">{gitDiff?.branchLine || workspacePath}</span>
                      <div className="flex shrink-0 items-center gap-2">
                        <button
                          type="button"
                          disabled={diffLoading}
                          onClick={() => void loadDiff()}
                          className="inline-flex items-center gap-0.5 hover:text-foreground disabled:opacity-50"
                          title="刷新变更"
                        >
                          <RefreshCw className={cn("size-3", diffLoading && "animate-spin")} />
                        </button>
                        <button
                          type="button"
                          className="text-primary hover:underline"
                          onClick={() => {
                            setExpanded(false);
                            setWorkbenchOpen(true);
                            openUtilityTab("changes");
                          }}
                        >
                          完整 Diff
                        </button>
                      </div>
                    </div>

                    {diffLoading && !gitDiff ? (
                      <p className="py-3 text-center text-[11px] text-muted-foreground">正在读取工作区变更…</p>
                    ) : gitDiff && !gitDiff.ok ? (
                      <p className="py-3 text-center text-[11px] text-muted-foreground">
                        {gitDiff.error || "当前目录非 Git 仓库"}
                      </p>
                    ) : !gitDiff || gitDiff.files.length === 0 ? (
                      <p className="py-3 text-center text-[11px] text-muted-foreground">工作区干净，暂无未提交变更</p>
                    ) : (
                      <ul className="space-y-0.5">
                        {gitDiff.files.slice(0, 12).map((file) => (
                          <li key={file.path}>
                            <button
                              type="button"
                              onClick={() =>
                                openResourcePreview(`file:${workspacePath.replace(/\/+$/u, "")}/${file.path}`)
                              }
                              className="flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1 text-left font-mono text-[11px] transition-colors hover:bg-background/85"
                            >
                              <span className="flex min-w-0 flex-1 items-center gap-1.5">
                                <span className="w-3.5 shrink-0 text-[10px] font-semibold text-primary">{file.status}</span>
                                <span className="truncate text-foreground/90">{file.path}</span>
                              </span>
                              <span className="flex shrink-0 items-center gap-1 tabular-nums text-[10px]">
                                <span className="text-success">+{file.additions}</span>
                                <span className="text-destructive">-{file.deletions}</span>
                              </span>
                            </button>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                )}
              </div>
            )}
          </motion.div>
        )}
      </AnimatePresence>

      <SubTaskDrawer
        taskId={drawerTaskId}
        closeLabel="返回对话"
        onClose={() => setDrawerTaskId(null)}
        onOpenInDrawer={(nextId) => setDrawerTaskId(nextId)}
        onExpandToMain={(targetId) => {
          setDrawerTaskId(null);
          void focusResource(formatResourceRef({ kind: "task", target: targetId }), "resources");
        }}
        onChanged={() => {
          void loadThreadTasks();
          if (activeSelectedTaskId) void loadTaskDetail(activeSelectedTaskId);
        }}
      />
    </>
  );
}
