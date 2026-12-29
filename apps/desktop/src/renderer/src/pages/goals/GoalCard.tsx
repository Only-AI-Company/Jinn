import { ArrowRight, Pencil } from "lucide-react";
import type { ReactElement } from "react";
import type {
  ArtifactRecord,
  GoalRecord,
  GoalTaskCountSnapshot,
  RhythmRecord,
} from "@shared/domain";
import type { TaskListItem } from "@shared/taskIpc";
import { formatResourceRef, isResourceKind } from "@shared/resourceRefs";
import { ResourceChip } from "@/components/domains/ResourceChip";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { DeleteButton } from "@/components/ui/delete-button";
import { formatGoalStatus } from "@/lib/labels";
import { GoalProgressBar } from "./GoalProgressBar";
import { GoalTaskList } from "./GoalTaskList";
import { useAppStore } from "@/store/useAppStore";

interface GoalCardProps {
  readonly goal: GoalRecord;
  readonly rhythms: readonly RhythmRecord[];
  readonly tasks: readonly TaskListItem[];
  readonly artifacts: readonly ArtifactRecord[];
  readonly taskCounts?: GoalTaskCountSnapshot;
  readonly openTasksTotal?: number;
  readonly tasksTotal?: number;
  readonly artifactsTotal?: number;
  readonly onOpenThread: () => void;
  readonly onOpenTask: (taskId: string) => void;
  readonly onOpenRecordProgress: () => void;
  readonly onQuickIncrement?: () => void;
  readonly onConfirmAchieved?: () => void;
  readonly onEdit: () => void;
  readonly onDelete: () => void;
}

export function GoalCard({
  goal,
  rhythms,
  tasks,
  artifacts,
  taskCounts,
  openTasksTotal,
  tasksTotal,
  artifactsTotal,
  onOpenThread,
  onOpenTask,
  onOpenRecordProgress,
  onQuickIncrement,
  onConfirmAchieved,
  onEdit,
  onDelete,
}: GoalCardProps): ReactElement {
  const setPage = useAppStore((state) => state.setPage);
  const setResourceLibraryGoal = useAppStore((state) => state.setResourceLibraryGoal);
  const openLibrary = (): void => {
    setResourceLibraryGoal(goal.id);
    setPage("resources");
  };
  const agentEditedFields = (["title", "objective", "successCriteria", "boundaries", "progress"] as const).filter(
    (key) => goal.definitionSources?.[key] === "agent",
  );
  const totalArtifacts = artifactsTotal ?? artifacts.length;
  const resolvedTaskCounts: GoalTaskCountSnapshot = taskCounts ?? {
    total: tasksTotal ?? tasks.length,
    done: tasks.filter((t) => t.status === "done").length,
  };
  const linkedRhythms = rhythms.filter((r) => r.goalId === goal.id);
  const hasCharterDetails = Boolean(goal.successCriteria.trim() || goal.boundaries.trim());

  return (
    <div
      data-resource-ref={formatResourceRef({ kind: "goal", target: goal.id })}
      className="flex min-w-0 flex-col gap-3.5 rounded-2xl bg-surface-recessed/70 p-5"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="min-w-0 break-words text-[15px] font-semibold tracking-tight [overflow-wrap:anywhere]">{goal.title}</h3>
            <Badge
              variant={goal.status === "active" ? "accent" : goal.status === "achieved" ? "success" : "neutral"}
            >
              {formatGoalStatus(goal.status)}
            </Badge>
            {agentEditedFields.length > 0 && (
              <Badge variant="warning" title="部分目标字段由 Agent 写入，尚未由你手动确认">
                Agent 编辑 · 待确认
              </Badge>
            )}
          </div>
          {goal.objective && <p className="mt-1.5 text-[13px] leading-relaxed text-foreground/80">{goal.objective}</p>}
          {goal.workspacePath && (
            <div className="mt-1.5 truncate font-mono text-[11px] text-muted-foreground">目录：{goal.workspacePath}</div>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <Button size="sm" variant="default" className="h-8 rounded-full px-3.5 text-xs" onClick={onOpenThread}>
            进入推进对话
            <ArrowRight className="size-3.5" />
          </Button>
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={`编辑目标 ${goal.title}`}
            className="rounded-full text-muted-foreground hover:bg-background/80 hover:text-foreground"
            onClick={onEdit}
          >
            <Pencil className="size-3.5" />
          </Button>
          <DeleteButton size="sm" label={`删除目标 ${goal.title}`} onConfirm={onDelete} />
        </div>
      </div>

      {/* Primary measurable progress block */}
      <GoalProgressBar
        goal={goal}
        taskCounts={resolvedTaskCounts}
        onOpenRecordDialog={onOpenRecordProgress}
        onQuickIncrement={onQuickIncrement}
        onConfirmAchieved={onConfirmAchieved}
      />

      {hasCharterDetails && (
        <div className="grid gap-3 rounded-xl bg-background/65 p-3 text-xs md:grid-cols-2">
          {goal.successCriteria.trim() && (
            <div>
              <div className="text-[11px] font-medium text-muted-foreground">补充衡量说明</div>
              <p className="mt-1 leading-relaxed text-foreground/85">{goal.successCriteria}</p>
            </div>
          )}
          {goal.boundaries.trim() && (
            <div>
              <div className="text-[11px] font-medium text-muted-foreground">边界与约束</div>
              <p className="mt-1 leading-relaxed text-foreground/85">{goal.boundaries}</p>
            </div>
          )}
        </div>
      )}

      {(linkedRhythms.length > 0 || totalArtifacts > 0 || goal.assets.length > 0) && (
        <div className="space-y-2 pt-0.5 text-[11px]">
          {linkedRhythms.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5 text-muted-foreground">
              <span>定时巡检：</span>
              {linkedRhythms.map((rhythm) => (
                <ResourceChip key={rhythm.id} ref={formatResourceRef({ kind: "rhythm", target: rhythm.id })} />
              ))}
            </div>
          )}
          {totalArtifacts > 0 && (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-muted-foreground">交付产物（共 {totalArtifacts} 条）：</span>
              {artifacts.slice(0, 6).map((artifact) => (
                <ResourceChip key={artifact.id} ref={formatResourceRef({ kind: "artifact", target: artifact.id })} />
              ))}
              {totalArtifacts > artifacts.slice(0, 6).length && (
                <button
                  type="button"
                  aria-label="查看该目标的全部产物"
                  onClick={openLibrary}
                  className="text-muted-foreground hover:text-foreground hover:underline"
                >
                  查看全部（共 {totalArtifacts} 条）
                </button>
              )}
            </div>
          )}
          {goal.assets.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5 text-muted-foreground">
              <span>业务资料：</span>
              {goal.assets.map((asset) =>
                isResourceKind(asset.kind) ? (
                  <ResourceChip
                    key={`${asset.kind}:${asset.target}`}
                    ref={formatResourceRef({ kind: asset.kind, target: asset.target })}
                  />
                ) : (
                  <Badge key={`${asset.kind}:${asset.target}`} variant="neutral">
                    {asset.label || asset.target}
                  </Badge>
                ),
              )}
            </div>
          )}
        </div>
      )}

      <GoalTaskList
        goalId={goal.id}
        tasks={tasks}
        openTotal={openTasksTotal}
        tasksTotal={tasksTotal}
        onOpenTask={onOpenTask}
      />
    </div>
  );
}
