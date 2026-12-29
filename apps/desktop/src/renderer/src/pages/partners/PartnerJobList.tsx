import type { ReactElement } from "react";
import type { ArtifactRecord, PartnerJobRecord } from "@shared/domain";
import { formatResourceRef } from "@shared/resourceRefs";
import { ResourceChip } from "@/components/domains/ResourceChip";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { formatDateTime } from "@/lib/datetime";
import { formatPartnerJobStatus } from "@/lib/labels";

interface PartnerJobListProps {
  readonly jobs: readonly PartnerJobRecord[];
  readonly artifactsByJob: Readonly<Record<string, readonly ArtifactRecord[]>>;
  readonly artifactErrors?: Readonly<Record<string, string>>;
  readonly pendingJobIds?: ReadonlySet<string>;
  readonly expanded?: boolean;
  readonly onShowMore?: () => void;
  readonly onInspectJob?: (job: PartnerJobRecord) => void;
  readonly onCancelJob: (job: PartnerJobRecord) => void;
}

/** Recent Delegated Jobs (Boss-Hub verification trail). */
export function PartnerJobList({ jobs, artifactsByJob, artifactErrors = {}, pendingJobIds = new Set(), expanded = false, onShowMore, onInspectJob, onCancelJob }: PartnerJobListProps): ReactElement {
  const visibleJobs = jobs.slice(0, expanded ? 100 : 8);
  return (
    <section className="space-y-2.5">
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-[13px] font-semibold tracking-tight text-foreground/90">近期委派记录（最近 {Math.min(jobs.length, 100)} 条中显示 {visibleJobs.length} 条）</h2>
        {!expanded && jobs.length > 8 && onShowMore && <Button size="xs" variant="ghost" onClick={onShowMore}>展开更多</Button>}
      </div>
      <div className="space-y-2.5">
        {visibleJobs.map((job) => {
          return (
            <div
              key={job.id}
              data-resource-ref={formatResourceRef({ kind: "job", target: job.id })}
              className="flex items-start justify-between gap-3 rounded-2xl bg-surface-recessed/70 p-4 text-xs"
            >
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <ResourceChip
                    ref={formatResourceRef({ kind: "partner", target: job.partnerId })}
                    size="sm"
                  />
                  <Badge
                    variant={
                      job.status === "completed"
                        ? "success"
                        : job.status === "running"
                          ? "accent"
                          : job.status === "failed"
                            ? "danger"
                            : "warning"
                    }
                  >
                    {formatPartnerJobStatus(job.status)}
                  </Badge>
                  <ResourceChip
                    ref={formatResourceRef({ kind: "thread", target: job.parentThreadId })}
                  />
                  {job.artifacts.length > 0 && <Badge variant="neutral">改动 {job.artifacts.length} 个文件</Badge>}
                  {(artifactsByJob[job.id]?.length ?? 0) > 0 && <Badge variant="neutral">产物 {artifactsByJob[job.id]!.length}</Badge>}
                </div>
                <p className="line-clamp-2 text-muted-foreground">{job.prompt}</p>
                {job.resultSummary?.trim() && (
                  <p className="line-clamp-3 rounded-lg bg-background/60 px-2.5 py-1.5 text-[11.5px] whitespace-pre-wrap break-words text-foreground/85">
                    {job.resultSummary.trim()}
                  </p>
                )}
                {artifactErrors[job.id] && (
                  <div role="alert" className="text-[11px] text-warning">
                    产物读取失败：{artifactErrors[job.id]}；未显示不代表没有交付物，可点击「重新检测状态」重试。
                  </div>
                )}
                {(artifactsByJob[job.id]?.length ?? 0) > 0 && <div className="flex flex-wrap items-center gap-1.5">
                  {artifactsByJob[job.id]!.slice(0, 5).map((artifact) => <ResourceChip key={artifact.id} ref={formatResourceRef({ kind: "artifact", target: artifact.id })} />)}
                  {artifactsByJob[job.id]!.length > 5 && <span className="text-muted-foreground">+{artifactsByJob[job.id]!.length - 5}</span>}
                </div>}
                <div className="truncate font-mono text-[11px] text-muted-foreground">
                  {job.cwd} · {formatDateTime(job.createdAt)}
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                {onInspectJob && (
                  <Button size="xs" variant="ghost" onClick={() => onInspectJob(job)}>
                    {job.status === "running" || job.status === "queued" ? "实时进度" : "执行详情"}
                  </Button>
                )}
                {(job.status === "running" || job.status === "queued") && (
                  <Button size="xs" variant="secondary" disabled={pendingJobIds.has(job.id)} onClick={() => onCancelJob(job)}>
                    {pendingJobIds.has(job.id) ? "正在取消…" : job.status === "queued" ? "取消排队" : "请求取消"}
                  </Button>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}
