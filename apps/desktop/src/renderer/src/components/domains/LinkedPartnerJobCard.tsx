import { Activity, ExternalLink, Square } from "lucide-react";
import { useEffect, useState, type ReactElement } from "react";
import { toast } from "sonner";
import type { PartnerJobRecord, TaskStatus } from "@shared/domain";
import { PARTNER_JOB_BADGES } from "@shared/resourceLabels";
import { formatResourceRef } from "@shared/resourceRefs";
import { OwlAvatar } from "@/components/domains/OwlAvatar";
import { ResourceChip } from "@/components/domains/ResourceChip";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { getJinnApi } from "@/lib/bridge";
import { formatDateTime, formatElapsedDuration } from "@/lib/datetime";
import { ipcErrorMessage } from "@/lib/ipcError";
import { formatPartnerRuntime } from "@/lib/labels";
import { useAppStore } from "@/store/useAppStore";

export interface LinkedPartnerJobCardProps {
  readonly jobId: string;
  readonly taskStatus: TaskStatus;
  readonly fallbackThreadId?: string | null;
  readonly onJobChanged?: () => void;
}

/**
 * Surfaces live partner job identity, status, elapsed time, summary, and stop control for ordinary
 * tasks bound via `task.partnerJobId` (without duplicating collaboration-card controls).
 */
export function LinkedPartnerJobCard({
  jobId,
  taskStatus,
  fallbackThreadId = null,
  onJobChanged,
}: LinkedPartnerJobCardProps): ReactElement {
  const partnerJobs = useAppStore((s) => s.partnerJobs);
  const partners = useAppStore((s) => s.partners);
  const refreshSidebarCounts = useAppStore((s) => s.refreshSidebarCounts);
  const setActiveThread = useAppStore((s) => s.setActiveThread);
  const openJobRuntime = useAppStore((s) => s.openJobRuntime);
  const job: PartnerJobRecord | null = partnerJobs.find((item) => item.id === jobId) ?? null;
  const partner = job ? partners.find((item) => item.id === job.partnerId) ?? null : null;
  const isActive = job !== null && (job.status === "queued" || job.status === "running");
  const awaitingCheck = job?.status === "completed" && taskStatus !== "done" && taskStatus !== "cancelled";

  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [cancelling, setCancelling] = useState(false);

  useEffect(() => {
    if (!isActive) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [isActive]);

  if (!job) {
    return (
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border/70 bg-surface-recessed/50 px-3 py-2 text-xs">
        <span className="inline-flex items-center gap-2 text-muted-foreground">
          <span>伙伴作业</span>
          <ResourceChip ref={formatResourceRef({ kind: "job", target: jobId })} size="xs" />
        </span>
      </div>
    );
  }

  const badge = PARTNER_JOB_BADGES[job.status];
  const elapsed = formatElapsedDuration(job.createdAt, job.finishedAt, nowMs);
  const targetThreadId = job.parentThreadId || fallbackThreadId;
  const summary = job.resultSummary?.trim() ?? "";

  const handleStop = async (): Promise<void> => {
    const api = getJinnApi();
    if (!api || cancelling) return;
    setCancelling(true);
    try {
      await api.partners.cancelJob(job.id);
      toast.success(job.status === "queued" ? "已取消排队中的伙伴作业" : "已请求停止伙伴作业");
      await refreshSidebarCounts();
      onJobChanged?.();
    } catch (cause) {
      toast.error(ipcErrorMessage(cause));
    } finally {
      setCancelling(false);
    }
  };

  return (
    <div
      data-testid="linked-partner-job-card"
      className="space-y-2 rounded-xl border border-border/70 bg-surface-recessed/50 px-3.5 py-2.5 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <OwlAvatar avatar={partner?.avatar} size="sm" />
          <span className="truncate font-medium text-foreground">{partner?.name ?? job.partnerId}</span>
          <Badge variant="neutral">{formatPartnerRuntime(job.runtime)}</Badge>
          <Badge variant={badge.tone}>{badge.label}</Badge>
          {elapsed && (
            <span className="tabular-nums text-[11px] text-muted-foreground">
              {isActive ? `已运行 ${elapsed}` : `耗时 ${elapsed}`}
            </span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <Button
            size="xs"
            variant="ghost"
            onClick={() => openJobRuntime(job.id)}
          >
            <Activity className="size-3" />
            {isActive ? "实时进度" : "执行详情"}
          </Button>
          {targetThreadId && (
            <Button
              size="xs"
              variant="ghost"
              onClick={() => void setActiveThread(targetThreadId)}
            >
              <ExternalLink className="size-3" />
              查看关联对话
            </Button>
          )}
          {isActive && (
            <Button
              size="xs"
              variant="secondary"
              disabled={cancelling}
              onClick={() => void handleStop()}
            >
              <Square className="size-3 fill-current" />
              {cancelling ? "正在停止…" : job.status === "queued" ? "取消排队" : "停止作业"}
            </Button>
          )}
        </div>
      </div>

      {awaitingCheck && (
        <div className="rounded-lg border border-success/35 bg-success/8 px-2.5 py-1.5 text-[11.5px] text-success">
          关联伙伴作业已完成（{formatDateTime(job.finishedAt ?? job.createdAt)}），请核验产出后将任务标记完成。
        </div>
      )}

      <div className="truncate font-mono text-[11px] text-muted-foreground">
        {job.cwd} · 开始于 {formatDateTime(job.createdAt)}
      </div>

      {summary && (
        <details className="rounded-lg bg-background/65 px-2.5 py-1.5 text-[11.5px] text-foreground/85">
          <summary className="cursor-pointer select-none font-medium text-muted-foreground hover:text-foreground">
            查看伙伴返回摘要
          </summary>
          <p className="mt-1.5 max-h-48 overflow-y-auto whitespace-pre-wrap break-words leading-relaxed">
            {summary}
          </p>
        </details>
      )}
    </div>
  );
}
