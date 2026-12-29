import { CheckCircle2, Plus, TrendingUp } from "lucide-react";
import type { ReactElement } from "react";
import {
  evaluateGoalProgress,
  formatGoalReadingDelta,
  type GoalRecord,
  type GoalTaskCountSnapshot,
} from "@shared/domain";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/cn";
import { formatDateTime } from "@/lib/datetime";

interface GoalProgressBarProps {
  readonly goal: GoalRecord;
  readonly taskCounts: GoalTaskCountSnapshot;
  readonly onOpenRecordDialog: () => void;
  readonly onQuickIncrement?: () => void;
  readonly onConfirmAchieved?: () => void;
}

/**
 * Unified Goal progress display: renders currency / number / duration / date / task-derived
 * progress with optional time-pacing marker, latest log entry, quick reading update, and
 * Owner-only achievement confirmation.
 */
export function GoalProgressBar({
  goal,
  taskCounts,
  onOpenRecordDialog,
  onQuickIncrement,
  onConfirmAchieved,
}: GoalProgressBarProps): ReactElement {
  const evalResult = evaluateGoalProgress(goal.progress, { taskCounts });
  const fillPercent = Math.round(evalResult.ratio * 100);
  const spec = goal.progress?.spec;
  const canQuickPlusOne =
    goal.status !== "archived" &&
    spec?.kind === "number" &&
    (spec.direction ?? "increase") === "increase" &&
    Boolean(onQuickIncrement);

  const pacingVariant =
    evalResult.pacing?.status === "ahead"
      ? "success"
      : evalResult.pacing?.status === "overdue"
        ? "danger"
        : evalResult.pacing?.status === "behind"
          ? "warning"
          : "neutral";

  const showPercent = evalResult.kind !== "tasks" || taskCounts.total > 0;

  return (
    <div className="space-y-2 rounded-xl bg-background/90 p-3.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-baseline gap-2">
          <span className="text-[14px] font-semibold tracking-tight tabular-nums text-foreground">
            {evalResult.primaryText}
          </span>
          {showPercent && (
            <span
              className={cn(
                "text-xs font-medium tabular-nums",
                evalResult.reached ? "text-success" : "text-primary",
              )}
            >
              {evalResult.percent}%
            </span>
          )}
          {evalResult.secondaryText && (
            <span className="text-[11px] text-muted-foreground">{evalResult.secondaryText}</span>
          )}
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          {evalResult.pacing && (
            <Badge variant={pacingVariant}>{evalResult.pacing.label}</Badge>
          )}
          {!evalResult.pacing && evalResult.daysRemaining !== null && !evalResult.reached && (
            <Badge variant={evalResult.daysRemaining < 0 ? "danger" : evalResult.daysRemaining <= 7 ? "warning" : "neutral"}>
              {evalResult.daysRemaining >= 0
                ? `剩 ${evalResult.daysRemaining} 天`
                : `已超期 ${Math.abs(evalResult.daysRemaining)} 天`}
            </Badge>
          )}
          {evalResult.reached && goal.status === "active" && onConfirmAchieved && (
            <Button
              type="button"
              size="xs"
              variant="default"
              className="h-6 gap-1 rounded-full px-2.5 text-[11px]"
              onClick={onConfirmAchieved}
            >
              <CheckCircle2 className="size-3" />
              已达标 · 确认结项
            </Button>
          )}
          {canQuickPlusOne && spec?.kind === "number" && (
            <Button
              type="button"
              size="xs"
              variant="secondary"
              className="h-6 gap-0.5 rounded-full px-2 text-[11px]"
              title={`快速 +1 ${spec.unit}`}
              onClick={onQuickIncrement}
            >
              <Plus className="size-3" />
              1 {spec.unit}
            </Button>
          )}
          {evalResult.canRecordReading && goal.status !== "archived" && (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              className="h-6 gap-1 rounded-full px-2 text-[11px] text-muted-foreground hover:text-foreground"
              onClick={onOpenRecordDialog}
            >
              <TrendingUp className="size-3" />
              记进度
            </Button>
          )}
        </div>
      </div>

      {/* Progress track + optional time-pacing vertical tick */}
      <div
        role="progressbar"
        aria-label={`${goal.title} 进度`}
        aria-valuenow={fillPercent}
        aria-valuemin={0}
        aria-valuemax={100}
        className="relative h-2 w-full overflow-hidden rounded-full bg-surface-recessed"
      >
        <div
          className={cn(
            "h-full rounded-full transition-[width] duration-300",
            evalResult.reached
              ? "bg-success"
              : evalResult.pacing?.status === "overdue"
                ? "bg-destructive"
                : evalResult.pacing?.status === "behind"
                  ? "bg-warning"
                  : "bg-primary",
          )}
          style={{ width: `${fillPercent}%` }}
        />
        {evalResult.pacing && evalResult.pacing.expectedRatio > 0 && evalResult.pacing.expectedRatio < 1 && (
          <div
            aria-hidden="true"
            title={`按起止时间应推进至 ${Math.round(evalResult.pacing.expectedRatio * 100)}%`}
            className="pointer-events-none absolute inset-y-0 w-0.5 bg-foreground/50"
            style={{ left: `${Math.round(evalResult.pacing.expectedRatio * 100)}%` }}
          />
        )}
      </div>

      {evalResult.latestEntry && spec && (
        <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
          <span className="tabular-nums">{formatDateTime(evalResult.latestEntry.at)}</span>
          {evalResult.latestEntry.delta !== undefined && evalResult.latestEntry.delta !== 0 && (
            <span className="font-medium tabular-nums text-foreground/85">
              {formatGoalReadingDelta(spec, evalResult.latestEntry.delta)}
            </span>
          )}
          {evalResult.latestEntry.note && (
            <span className="truncate text-foreground/75">· {evalResult.latestEntry.note}</span>
          )}
          {evalResult.latestEntry.by === "agent" && (
            <span className="rounded bg-surface-recessed px-1.5 py-0.5 text-[10px]">Agent 记录</span>
          )}
        </div>
      )}
    </div>
  );
}
