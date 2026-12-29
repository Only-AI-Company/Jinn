import { ArrowRightLeft, Clock, Pencil, Play, Square } from "lucide-react";
import type { ReactElement } from "react";
import type { RhythmRecord } from "@shared/domain";
import { formatResourceRef } from "@shared/resourceRefs";
import { ResourceChip } from "@/components/domains/ResourceChip";
import { describeRhythmSchedule } from "@/components/domains/TaskSchedulePicker";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { DeleteButton } from "@/components/ui/delete-button";
import { Switch } from "@/components/ui/switch";
import { formatDateTime } from "@/lib/datetime";

interface RhythmCardProps {
  readonly rhythm: RhythmRecord;
  readonly running: boolean;
  readonly onRestore: () => void;
  readonly onTriggerNow: () => void;
  readonly onCancel: () => void;
  readonly onEdit: () => void;
  readonly onToggle: (checked: boolean) => void;
  readonly onConvertToTask?: () => void;
  readonly onDelete: () => void;
}

export function RhythmCard({
  rhythm,
  running,
  onRestore,
  onTriggerNow,
  onCancel,
  onEdit,
  onToggle,
  onConvertToTask,
  onDelete,
}: RhythmCardProps): ReactElement {
  const targetRef = rhythm.targetRef?.trim() || null;
  const targetKindLabel = targetRef?.startsWith("task:")
    ? "任务触发"
    : targetRef?.startsWith("goal:")
      ? "目标巡检"
      : null;
  const isLegacyPrompt = !targetRef && Boolean(rhythm.prompt.trim());

  return (
    <div
      data-resource-ref={formatResourceRef({ kind: "rhythm", target: rhythm.id })}
      className="flex min-w-0 flex-col gap-3 rounded-2xl bg-surface-recessed/70 p-4"
    >
      <div className="min-w-0 flex-1 space-y-1.5">
        <div className="flex flex-wrap items-center gap-2">
          <span className="min-w-0 break-words text-[14px] font-medium tracking-tight [overflow-wrap:anywhere]">{rhythm.title}</span>
          {targetKindLabel && <Badge variant="neutral">{targetKindLabel}</Badge>}
          <span className="inline-flex items-center gap-1 rounded-full bg-background/85 px-2.5 py-0.5 text-[11px] text-muted-foreground">
            <Clock className="size-3" aria-hidden="true" />
            <span>{describeRhythmSchedule(rhythm)}</span>
          </span>
          {rhythm.timezone && (
            <Badge variant="outline" className="font-mono text-[10px]">
              {rhythm.timezone}
            </Badge>
          )}
          {running && <Badge variant="accent">运行中</Badge>}
          {!running && rhythm.lastStatus === "needs_verification" && (
            <Badge variant="warning">上次中断待核验</Badge>
          )}
          {!running && rhythm.lastStatus === "timeout" && <Badge variant="warning">上次超时</Badge>}
          {!running && rhythm.lastStatus === "cancelled" && <Badge variant="outline">已手动停止</Badge>}
          {!running && rhythm.lastStatus === "needs_user" && <Badge variant="warning">有步骤等你决定</Badge>}
          {!running && rhythm.lastStatus === "no_progress" && <Badge variant="warning">无实质进展</Badge>}
          {rhythm.consecutiveFailures >= 3 && <Badge variant="danger">连续失败已自动暂停</Badge>}
        </div>

        {targetRef ? (
          <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
            <span>触发对象：</span>
            <ResourceChip ref={targetRef} size="xs" />
          </div>
        ) : (
          <p className="line-clamp-2 break-words text-xs leading-relaxed text-muted-foreground [overflow-wrap:anywhere]" title={rhythm.prompt}>
            {rhythm.prompt}
          </p>
        )}

        <div className="text-[11px] text-muted-foreground">
          上次执行：{rhythm.lastRunAt ? formatDateTime(rhythm.lastRunAt) : "尚未触发"} · 下次：
          {rhythm.nextRunAt ? formatDateTime(rhythm.nextRunAt) : rhythm.runOnce && rhythm.lastRunAt ? "已完成一次" : "已暂停"}
          {rhythm.timeoutMinutes ? ` · 超时 ${rhythm.timeoutMinutes} 分钟` : ""}
        </div>
        {rhythm.lastError &&
          (rhythm.consecutiveFailures > 0 || rhythm.lastStatus === "needs_verification" || rhythm.lastStatus === "needs_user") && (
            <div
              className={`break-words text-xs [overflow-wrap:anywhere] ${rhythm.lastStatus === "needs_user" ? "text-warning" : "text-destructive"}`}
              title={rhythm.lastError}
            >
              状态说明：{rhythm.lastError}
            </div>
          )}
      </div>
      {running && !rhythm.lastThreadId && (
        <p className="text-xs text-muted-foreground">正在准备执行会话…</p>
      )}
      {rhythm.lastThreadId && (
        <div className="min-w-0 overflow-hidden">
          <ResourceChip
            ref={formatResourceRef({ kind: "thread", target: rhythm.lastThreadId })}
            size="sm"
            className="max-w-full"
          />
        </div>
      )}
      <div className="flex min-w-0 flex-wrap items-center justify-end gap-2 pt-1">
        {isLegacyPrompt && onConvertToTask && (
          <Button
            size="sm"
            variant="ghost"
            className="h-7.5 rounded-full bg-background/70 px-3 text-xs text-muted-foreground hover:bg-background hover:text-foreground"
            onClick={onConvertToTask}
          >
            <ArrowRightLeft className="size-3" />
            转为定时任务
          </Button>
        )}
        {!rhythm.enabled && rhythm.consecutiveFailures >= 3 && (
          <Button size="sm" variant="default" className="h-7.5 rounded-full px-3 text-xs" onClick={onRestore}>
            一键恢复
          </Button>
        )}
        {running ? (
          <Button size="sm" variant="destructive" className="h-7.5 rounded-full px-3 text-xs" onClick={onCancel}>
            <Square className="size-3" />
            停止
          </Button>
        ) : (
          <Button
            size="sm"
            variant="ghost"
            className="h-7.5 rounded-full bg-background/85 px-3 text-xs font-medium text-foreground hover:bg-background"
            onClick={onTriggerNow}
          >
            <Play className="size-3" />
            立即执行
          </Button>
        )}
        <Button
          size="icon-sm"
          variant="ghost"
          aria-label={`编辑定时任务 ${rhythm.title}`}
          className="rounded-full text-muted-foreground hover:bg-background/80 hover:text-foreground"
          onClick={onEdit}
        >
          <Pencil className="size-3.5" />
        </Button>
        <Switch checked={rhythm.enabled} aria-label={`启停定时任务 ${rhythm.title}`} onCheckedChange={onToggle} />
        <DeleteButton size="sm" label={`删除定时任务 ${rhythm.title}`} onConfirm={onDelete} />
      </div>
    </div>
  );
}
