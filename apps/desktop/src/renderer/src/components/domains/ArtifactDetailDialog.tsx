import { Archive, ArchiveRestore, CheckCircle2, ExternalLink, RefreshCw } from "lucide-react";
import { useFocusReturn } from "@/lib/useFocusReturn";
import { useCallback, useEffect, useState, type ReactElement } from "react";
import { toast } from "sonner";
import type { ArtifactStatus } from "@shared/domain";
import type { ArtifactDetailView } from "@shared/resourceIpc";
import { ARTIFACT_BADGES, ARTIFACT_KIND_LABELS, ARTIFACT_STATUS_LABELS, TASK_STATUS_LABELS } from "@shared/resourceLabels";
import { formatResourceRef } from "@shared/resourceRefs";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { getJinnApi } from "@/lib/bridge";
import { ipcErrorMessage } from "@/lib/ipcError";
import { useAppStore } from "@/store/useAppStore";
import { ErrorBanner } from "./ErrorBanner";
import { ResourceChip } from "./ResourceChip";

interface ArtifactDetailDialogProps {
  readonly artifactId: string | null;
  readonly onClose: () => void;
  readonly onChanged?: () => void;
}

function formatBytes(bytes: number | null): string {
  if (bytes === null) return "未记录";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** Unified Artifact metadata detail: real relations, evidence status and actual location reachability. */
export function ArtifactDetailDialog({ artifactId, onClose, onChanged }: ArtifactDetailDialogProps): ReactElement {
  useFocusReturn(artifactId !== null);
  const openResourceRef = useAppStore((state) => state.openResourceRef);
  const [detail, setDetail] = useState<ArtifactDetailView | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  const load = useCallback(async (): Promise<void> => {
    if (!artifactId) return;
    const api = getJinnApi();
    if (!api) {
      setError("桌面服务暂不可用。");
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const cwd = useAppStore.getState().threads.find((thread) => thread.id === useAppStore.getState().activeThreadId)?.workspacePath ?? null;
      const next = await api.resources.artifactDetail(artifactId, { cwd });
      setDetail(next);
      if (!next) setError("产物记录不存在或已被删除；引用与历史消息没有改动。");
    } catch (cause) {
      setError(ipcErrorMessage(cause));
    } finally {
      setLoading(false);
    }
  }, [artifactId]);

  useEffect(() => {
    setDetail(null);
    setError(null);
    void load();
  }, [artifactId, attempt, load]);

  const artifact = detail?.artifact ?? null;
  const locationAvailable = detail?.location.available === true;

  const changeStatus = async (status: ArtifactStatus, successMessage: string): Promise<void> => {
    const api = getJinnApi();
    if (!api || !artifact || busy) return;
    setBusy(true);
    try {
      const updated = await api.resources.updateArtifactStatus(artifact.id, status);
      if (!updated) {
        toast.error("产物记录不存在，状态未改变。");
        return;
      }
      toast.success(successMessage);
      await load();
      onChanged?.();
    } catch (cause) {
      toast.error(ipcErrorMessage(cause) || "更新产物状态失败，原记录未改动。");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={artifactId !== null} onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="flex max-h-[86dvh] flex-col overflow-hidden sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle className="flex flex-wrap items-center gap-2 pr-8 text-[16px] font-semibold">
            <span className="min-w-0 break-words">{artifact?.title ?? "产物详情"}</span>
            {artifact && <Badge variant={ARTIFACT_BADGES[artifact.status].tone}>{ARTIFACT_STATUS_LABELS[artifact.status]}</Badge>}
            {artifact && <Badge variant="neutral">{ARTIFACT_KIND_LABELS[artifact.kind]}</Badge>}
          </DialogTitle>
          <DialogDescription className="font-mono text-[11px] break-all">{artifactId}</DialogDescription>
        </DialogHeader>

        <DialogBody className="flex-1 space-y-4 overflow-y-auto">
          {loading && !detail ? (
            <p className="py-12 text-center text-xs text-muted-foreground">正在读取产物详情…</p>
          ) : error ? (
            <ErrorBanner
              whatHappened={`读取产物详情失败：${error}`}
              whatToDo="点击重试重新读取；记录本身与引用没有被改动。"
              whatIsSafe="产物记录和历史消息都保留原位。"
              onRetry={() => setAttempt((value) => value + 1)}
            />
          ) : detail && artifact ? (
            <>
              {!locationAvailable && (
                <div role="alert" className="rounded-lg border border-warning/40 bg-warning/10 p-3 text-xs text-warning">
                  <div className="font-medium">产物文件当前不可用</div>
                  <div className="mt-0.5 break-words">
                    {detail.location.reason ?? "文件不存在或已被移动。"} 记录本身仍然保留（状态：{ARTIFACT_STATUS_LABELS[artifact.status]}），不会被伪造成可打开。
                  </div>
                </div>
              )}
              {artifact.summary && <p className="text-xs leading-relaxed break-words text-muted-foreground">{artifact.summary}</p>}

              <section aria-label="产物元数据" className="space-y-2 rounded-xl border border-border bg-card p-3">
                <h3 className="text-[13px] font-semibold">实际位置与检查</h3>
                <dl className="grid gap-x-5 gap-y-2 text-xs sm:grid-cols-2">
                  <div className="min-w-0 sm:col-span-2">
                    <dt className="text-muted-foreground">记录位置（location）</dt>
                    <dd className="font-mono text-[11px] break-all">{artifact.location}</dd>
                  </div>
                  {detail.location.resolvedPath && detail.location.resolvedPath !== artifact.location && (
                    <div className="min-w-0 sm:col-span-2">
                      <dt className="text-muted-foreground">解析后的实际路径</dt>
                      <dd className="font-mono text-[11px] break-all">{detail.location.resolvedPath}</dd>
                    </div>
                  )}
                  <div className="min-w-0">
                    <dt className="text-muted-foreground">类型 / 状态</dt>
                    <dd>{ARTIFACT_KIND_LABELS[artifact.kind]} · {ARTIFACT_STATUS_LABELS[artifact.status]}</dd>
                  </div>
                  <div className="min-w-0">
                    <dt className="text-muted-foreground">位置可达性</dt>
                    <dd>
                      {detail.location.kind === "url"
                        ? locationAvailable
                          ? "外部网址（不会后台访问，点击打开时才访问）"
                          : "记录已标记缺失"
                        : locationAvailable
                          ? "文件当前存在且路径策略允许读取"
                          : "不可用"}
                    </dd>
                  </div>
                  <div className="min-w-0">
                    <dt className="text-muted-foreground">产出者（producer）</dt>
                    <dd className="break-all">{artifact.producer}</dd>
                  </div>
                  <div className="min-w-0">
                    <dt className="text-muted-foreground">MIME / 大小</dt>
                    <dd className="break-all">
                      {artifact.mimeType ?? "未记录"} · {formatBytes(artifact.sizeBytes)}
                    </dd>
                  </div>
                  <div className="min-w-0">
                    <dt className="text-muted-foreground">记录时间</dt>
                    <dd className="font-mono text-[11px] break-all">{artifact.createdAt}</dd>
                  </div>
                  <div className="min-w-0">
                    <dt className="text-muted-foreground">独立 attachment 标识</dt>
                    <dd className="font-mono text-[11px] break-all">{artifact.kind === "attachment" ? artifact.id : "无（不是附件记录）"}</dd>
                  </div>
                </dl>
              </section>

              <section aria-label="产物关联" className="space-y-2 rounded-xl border border-border bg-card p-3">
                <h3 className="text-[13px] font-semibold">真实关联</h3>
                <dl className="grid gap-x-5 gap-y-2 text-xs sm:grid-cols-2">
                  <div className="min-w-0">
                    <dt className="text-muted-foreground">目标（artifact.goalId）</dt>
                    <dd className="space-y-1 break-words">
                      {detail.goal ? (
                        <ResourceChip ref={formatResourceRef({ kind: "goal", target: detail.goal.id })} size="xs" />
                      ) : detail.goalMissing ? (
                        <span className="text-warning">关联目标已删除（{artifact.goalId}）；产物记录仍保留。</span>
                      ) : (
                        <span className="text-muted-foreground">未关联目标（不按会话目标推断）</span>
                      )}
                    </dd>
                  </div>
                  <div className="min-w-0">
                    <dt className="text-muted-foreground">来源对话（threadId）</dt>
                    <dd className="space-y-1 break-words">
                      {detail.thread ? (
                        <ResourceChip ref={formatResourceRef({ kind: "thread", target: detail.thread.id })} size="xs" />
                      ) : detail.threadMissing ? (
                        <span className="text-warning">来源对话已删除（{artifact.threadId}）；产物记录仍保留。</span>
                      ) : (
                        <span className="text-muted-foreground">无来源对话</span>
                      )}
                    </dd>
                  </div>
                  <div className="min-w-0">
                    <dt className="text-muted-foreground">关联任务（taskId）</dt>
                    <dd className="space-y-1 break-words">
                      {detail.task ? (
                        <>
                          <ResourceChip ref={formatResourceRef({ kind: "task", target: detail.task.id })} size="xs" />
                          <div className="text-[11px] text-muted-foreground">
                            状态：{TASK_STATUS_LABELS[detail.task.status]}
                          </div>
                        </>
                      ) : detail.taskMissing ? (
                        <span className="text-warning">关联任务已删除（{artifact.taskId}）；产物记录仍保留。</span>
                      ) : (
                        <span className="text-muted-foreground">未关联任务</span>
                      )}
                    </dd>
                  </div>
                  <div className="min-w-0">
                    <dt className="text-muted-foreground">伙伴任务（partnerJobId）</dt>
                    <dd className="space-y-1 break-words">
                      {detail.partnerJob ? (
                        <>
                          <ResourceChip ref={formatResourceRef({ kind: "job", target: detail.partnerJob.id })} size="xs" />
                          <div className="text-[11px] text-muted-foreground">
                            状态：{detail.partnerJob.status} · 伙伴：{detail.partnerJob.partnerId}
                          </div>
                        </>
                      ) : detail.partnerJobMissing ? (
                        <span className="text-warning">关联伙伴任务记录不存在（{artifact.partnerJobId}）。</span>
                      ) : (
                        <span className="text-muted-foreground">未关联伙伴任务</span>
                      )}
                    </dd>
                  </div>
                  <div className="min-w-0">
                    <dt className="text-muted-foreground">运行记录（runId）</dt>
                    <dd className="space-y-0.5 break-words">
                      {detail.run ? (
                        <>
                          <div className="font-mono text-[11px] break-all">{detail.run.id}</div>
                          <div className="text-[11px] text-muted-foreground">
                            状态：{detail.run.status} · 模型：{detail.run.modelId}
                            {detail.run.lastStepSummary ? ` · ${detail.run.lastStepSummary}` : ""}
                          </div>
                        </>
                      ) : detail.runMissing ? (
                        <span className="text-warning">运行记录不存在（{artifact.runId}）。</span>
                      ) : (
                        <span className="font-mono text-[11px] break-all">{artifact.runId ?? "未记录运行 id"}</span>
                      )}
                    </dd>
                  </div>
                </dl>
                <p className="text-[11px] leading-relaxed text-muted-foreground">
                  关联均来自真实记录的 goalId / taskId / threadId / partnerJobId / runId，不按会话或目标推测。
                </p>
              </section>

              {loading && (
                <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                  <RefreshCw className="size-3 animate-spin motion-reduce:animate-none" />
                  正在刷新产物详情…
                </div>
              )}
            </>
          ) : null}
        </DialogBody>

        <DialogFooter className="flex-wrap gap-2 border-t border-border pt-3">
          {detail && artifact && artifact.status !== "verified" && artifact.status !== "archived" && (
            <Button
              size="sm"
              variant="secondary"
              disabled={busy}
              onClick={() => void changeStatus("verified", "已标记产物为已验证")}
            >
              <CheckCircle2 className="size-3.5" />
              标记已验证
            </Button>
          )}
          {detail && artifact && (
            artifact.status === "archived" ? (
              <Button
                size="sm"
                variant="secondary"
                disabled={busy}
                onClick={() => void changeStatus("produced", "已取消归档，恢复为已产出")}
              >
                <ArchiveRestore className="size-3.5" />
                取消归档
              </Button>
            ) : (
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => void changeStatus("archived", "已归档产物记录")}
              >
                <Archive className="size-3.5" />
                归档
              </Button>
            )
          )}
          {detail && locationAvailable && (
            <Button
              size="sm"
              variant="default"
              onClick={() => {
                onClose();
                void openResourceRef(formatResourceRef({ kind: "artifact", target: detail.artifact.id }));
              }}
            >
              <ExternalLink className="size-3.5" />
              {detail.location.kind === "url" ? "打开链接" : "预览产物"}
            </Button>
          )}
          <Button size="sm" variant="outline" onClick={onClose}>
            关闭
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
