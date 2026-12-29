import { useEffect, useMemo, useState, type ReactElement } from "react";
import type { PartnerJobRecord } from "@shared/domain";
import { describePartnerJobHeadline, selectThreadJobFocus } from "@shared/domain";
import { formatResourceRef } from "@shared/resourceRefs";
import { ResourceChip } from "@/components/domains/ResourceChip";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { formatPartnerJobStatus } from "@/lib/labels";
import { useAppStore } from "@/store/useAppStore";

interface WorkbenchJobsPaneProps {
  readonly jobs: readonly PartnerJobRecord[];
  readonly onInspectJob?: (jobId: string) => void;
  readonly onCancelJob: (jobId: string) => void;
}

/** Live Partner Jobs Surface (scoped to active thread by default, with full history toggle). */
export function WorkbenchJobsPane({ jobs, onInspectJob, onCancelJob }: WorkbenchJobsPaneProps): ReactElement {
  const activeThreadId = useAppStore((s) => s.activeThreadId);
  const [scope, setScope] = useState<"thread" | "all">(activeThreadId ? "thread" : "all");
  useEffect(() => {
    setScope(activeThreadId ? "thread" : "all");
  }, [activeThreadId]);
  const scopedJobs = useMemo(() => {
    if (scope === "thread" && activeThreadId) {
      const threadJobs = jobs.filter((job) => job.parentThreadId === activeThreadId);
      const focusIds = new Set(selectThreadJobFocus(threadJobs, activeThreadId).activeJobs.map((j) => j.id));
      const liveFirst = threadJobs.filter((j) => focusIds.has(j.id));
      const rest = threadJobs.filter((j) => !focusIds.has(j.id));
      return [...liveFirst, ...rest];
    }
    return jobs;
  }, [activeThreadId, jobs, scope]);

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto p-3">
      {activeThreadId && (
        <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
          <span>
            {scope === "thread" ? `当前会话作业 (${scopedJobs.length})` : `全部会话作业 (${scopedJobs.length})`}
          </span>
          <div className="inline-flex rounded-md bg-surface-recessed p-0.5">
            <button
              type="button"
              onClick={() => setScope("thread")}
              className={`rounded px-2 py-0.5 ${scope === "thread" ? "bg-background text-foreground shadow-2xs" : ""}`}
            >
              当前会话
            </button>
            <button
              type="button"
              onClick={() => setScope("all")}
              className={`rounded px-2 py-0.5 ${scope === "all" ? "bg-background text-foreground shadow-2xs" : ""}`}
            >
              全部
            </button>
          </div>
        </div>
      )}
      {scopedJobs.length === 0 ? (
        <p className="py-8 text-center text-xs text-muted-foreground">
          {scope === "thread" ? "当前会话没有委派的伙伴任务。" : "当前没有委派中的伙伴任务。"}
        </p>
      ) : (
        scopedJobs.map((job) => {
          const meta = describePartnerJobHeadline(job);
          return (
            <div
              key={job.id}
              data-resource-ref={formatResourceRef({ kind: "job", target: job.id })}
              className="rounded-xl border border-border bg-surface-recessed p-3 text-xs"
            >
              <div className="flex items-center justify-between gap-2">
                <ResourceChip
                  ref={formatResourceRef({ kind: "partner", target: job.partnerId })}
                  size="sm"
                />
                <Badge
                  variant={
                    job.status === "completed" ? "success" : job.status === "running" ? "accent" : job.status === "failed" ? "danger" : "warning"
                  }
                >
                  {formatPartnerJobStatus(job.status)}
                </Badge>
              </div>
              <p className="mt-1 line-clamp-2 text-muted-foreground">{meta.headline}</p>
              <div className="mt-2 flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
                <span className="truncate font-mono">{job.cwd}</span>
                <div className="flex shrink-0 items-center gap-1">
                  {onInspectJob && (
                    <Button size="xs" variant="ghost" onClick={() => onInspectJob(job.id)}>
                      {meta.canCancel ? "进度" : "详情"}
                    </Button>
                  )}
                  {meta.canCancel && (
                    <Button size="xs" variant="ghost" onClick={() => onCancelJob(job.id)}>
                      取消
                    </Button>
                  )}
                </div>
              </div>
            </div>
          );
        })
      )}
    </div>
  );
}
