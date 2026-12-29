import {
  CheckCircle2,
  Circle,
  Copy,
  ExternalLink,
  ListChecks,
  Loader2,
  PanelRightClose,
  Square,
  Terminal,
  XCircle,
} from "lucide-react";
import { useEffect, useRef, useState, type ReactElement } from "react";
import { toast } from "sonner";
import type { PartnerJobProgressSnapshot, PartnerJobProgressStepStatus } from "@shared/partnerProgress";
import { PARTNER_JOB_BADGES } from "@shared/resourceLabels";
import { OwlAvatar } from "@/components/domains/OwlAvatar";
import { drawerWidthStyle } from "@/components/domains/TaskWorkbenchDetail";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { getJinnApi } from "@/lib/bridge";
import { cn } from "@/lib/cn";
import { formatDateTime, formatElapsedDuration } from "@/lib/datetime";
import { ipcErrorMessage } from "@/lib/ipcError";
import { formatPartnerRuntime } from "@/lib/labels";
import { useFocusReturn } from "@/lib/useFocusReturn";
import { useOverlayGuard } from "@/store/overlayRegistry";
import { useAppStore } from "@/store/useAppStore";

function StepIcon({ status }: { readonly status: PartnerJobProgressStepStatus }): ReactElement {
  if (status === "in_progress") {
    return <Loader2 className="size-3.5 shrink-0 animate-spin text-primary motion-reduce:animate-none" aria-hidden="true" />;
  }
  if (status === "completed") {
    return <CheckCircle2 className="size-3.5 shrink-0 text-success" aria-hidden="true" />;
  }
  if (status === "failed") {
    return <XCircle className="size-3.5 shrink-0 text-destructive" aria-hidden="true" />;
  }
  return <Circle className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />;
}

/**
 * Global read-only right drawer showing live bounded runtime progress for one partner job
 * (plan items, tool-call steps, streaming output tail, and direct stop control).
 * High-frequency updates stay local to this component instead of churning global Zustand state.
 */
export function JobRuntimeDrawer(): ReactElement {
  const jobId = useAppStore((s) => s.viewingJobId);
  const close = useAppStore((s) => s.closeJobRuntime);
  const partnerJobs = useAppStore((s) => s.partnerJobs);
  const partners = useAppStore((s) => s.partners);
  const refreshSidebarCounts = useAppStore((s) => s.refreshSidebarCounts);
  const setActiveThread = useAppStore((s) => s.setActiveThread);

  const open = jobId !== null;
  useOverlayGuard(open);
  useFocusReturn(open);

  const panelRef = useRef<HTMLElement | null>(null);
  const outputRef = useRef<HTMLPreElement | null>(null);
  const [progress, setProgress] = useState<PartnerJobProgressSnapshot | null>(null);
  const [loading, setLoading] = useState(false);
  const [autoScroll, setAutoScroll] = useState(true);
  const [cancelling, setCancelling] = useState(false);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  const job = jobId ? partnerJobs.find((item) => item.id === jobId) ?? null : null;
  const partnerId = progress?.partnerId ?? job?.partnerId ?? null;
  const partner = partnerId ? partners.find((item) => item.id === partnerId) ?? null : null;
  const phase = progress?.phase ?? job?.status ?? null;
  const isActive = phase === "queued" || phase === "starting" || phase === "running";
  const startedAt = progress?.startedAt ?? job?.createdAt ?? null;
  const finishedAt = progress?.finishedAt ?? job?.finishedAt ?? null;

  useEffect(() => {
    if (!open) return;
    panelRef.current?.focus();
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      close();
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [open, close]);

  useEffect(() => {
    if (!jobId) {
      setProgress(null);
      setLoading(false);
      return;
    }
    const api = getJinnApi();
    if (!api?.partners) {
      setProgress(null);
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setProgress(null);
    const unsub =
      typeof api.partners.onJobProgress === "function"
        ? api.partners.onJobProgress((snapshot) => {
            if (!cancelled && snapshot.jobId === jobId) {
              setProgress(snapshot);
              setLoading(false);
            }
          })
        : undefined;
    if (typeof api.partners.getJobProgress === "function") {
      void api.partners
        .getJobProgress(jobId)
        .then((snapshot) => {
          if (!cancelled) {
            setProgress((prev) => prev ?? snapshot);
            setLoading(false);
          }
        })
        .catch(() => {
          if (!cancelled) setLoading(false);
        });
    } else {
      setLoading(false);
    }
    return () => {
      cancelled = true;
      unsub?.();
    };
  }, [jobId]);

  useEffect(() => {
    if (!open || !isActive) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [open, isActive]);

  const outputText = progress?.outputTail || job?.resultSummary?.trim() || "";
  const isLiveOutput = Boolean(progress?.outputTail);

  useEffect(() => {
    if (!open || !autoScroll || !outputRef.current) return;
    outputRef.current.scrollTop = outputRef.current.scrollHeight;
  }, [open, autoScroll, outputText]);

  if (!open || jobId === null) return <></>;

  const runtime = progress?.runtime ?? job?.runtime ?? null;
  const badge =
    phase === "starting"
      ? { label: "启动中", tone: "accent" as const }
      : phase
        ? PARTNER_JOB_BADGES[phase]
        : { label: "未知状态", tone: "neutral" as const };
  const elapsed = startedAt ? formatElapsedDuration(startedAt, isActive ? null : finishedAt, nowMs) : "";
  const isNeedsUser = phase === "needs_user";
  const isReconcileNeeded =
    !isActive &&
    job?.status === "cancelled" &&
    Boolean(job.externalSessionId) &&
    /需核对|reconcil/iu.test(job.resultSummary ?? "");

  const handleStop = async (): Promise<void> => {
    const api = getJinnApi();
    if (!api || cancelling) return;
    setCancelling(true);
    try {
      await api.partners.cancelJob(jobId);
      toast.success(phase === "queued" ? "已取消排队中的伙伴作业" : "已请求停止伙伴作业");
      await refreshSidebarCounts();
    } catch (cause) {
      toast.error(ipcErrorMessage(cause));
    } finally {
      setCancelling(false);
    }
  };

  const handleCopy = (): void => {
    if (!outputText) return;
    void navigator.clipboard.writeText(outputText).then(
      () => toast.success("已复制当前输出"),
      () => toast.error("复制失败，请手动选中复制。"),
    );
  };

  return (
    <aside
      ref={panelRef}
      data-testid="job-runtime-drawer"
      role="dialog"
      aria-modal="true"
      aria-label="伙伴作业实时进度"
      tabIndex={-1}
      style={drawerWidthStyle()}
      className="fixed inset-y-0 right-0 z-[70] flex max-w-[calc(100vw-48px)] flex-col border-l border-border bg-background shadow-2xl outline-none"
    >
      <div className="flex shrink-0 items-start justify-between gap-2 border-b border-border px-4 py-3">
        <div className="flex min-w-0 flex-1 items-center gap-2.5">
          <OwlAvatar avatar={partner?.avatar} size="md" />
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="truncate text-[13.5px] font-semibold text-foreground">
                {partner?.name ?? partnerId ?? jobId}
              </span>
              {runtime && <Badge variant="neutral">{formatPartnerRuntime(runtime)}</Badge>}
              <Badge variant={badge.tone}>{badge.label}</Badge>
            </div>
            <div className="mt-0.5 flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
              <span className="font-mono">{jobId}</span>
              {elapsed && (
                <span className="tabular-nums">{isActive ? `已运行 ${elapsed}` : `耗时 ${elapsed}`}</span>
              )}
            </div>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {job?.parentThreadId && (
            <Button
              size="xs"
              variant="ghost"
              onClick={() => {
                close();
                void setActiveThread(job.parentThreadId);
              }}
            >
              <ExternalLink className="size-3" />
              对话
            </Button>
          )}
          {isActive && (
            <Button size="xs" variant="secondary" disabled={cancelling} onClick={() => void handleStop()}>
              <Square className="size-3 fill-current" />
              {cancelling ? "正在停止…" : phase === "queued" ? "取消排队" : "停止"}
            </Button>
          )}
          <Button size="icon-sm" variant="ghost" aria-label="关闭实时进度抽屉" onClick={close}>
            <PanelRightClose className="size-3.5" />
          </Button>
        </div>
      </div>

      {progress?.currentActivity && (
        <div className="flex shrink-0 items-center gap-2 border-b border-border/60 bg-surface-recessed/50 px-4 py-2 text-xs text-foreground/85">
          {isActive && <Loader2 className="size-3 shrink-0 animate-spin text-primary motion-reduce:animate-none" aria-hidden="true" />}
          <span className="truncate">{progress.currentActivity}</span>
        </div>
      )}

      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-4 py-3 text-xs">
        {(isNeedsUser || isReconcileNeeded) && (
          <div
            role="status"
            className={cn(
              "rounded-xl border px-3 py-2.5 leading-relaxed",
              isNeedsUser
                ? "border-warning/40 bg-warning/10 text-foreground"
                : "border-border bg-surface-recessed/70 text-foreground/90",
            )}
          >
            <div className="font-medium">
              {isNeedsUser ? "需要用户介入后继续" : "需核对远端最终状态"}
            </div>
            <p className="mt-0.5 text-[11.5px] text-muted-foreground">
              {isNeedsUser
                ? (job?.resultSummary?.trim() || "该伙伴任务已暂停并等待授权、登录或确认。")
                : "应用曾退出或未确认远端退出；请前往任务协作或伙伴页面核对最终结果。"}
            </p>
          </div>
        )}
        {loading && !progress && (
          <p className="py-4 text-center text-muted-foreground">正在读取实时进度…</p>
        )}

        {progress && progress.plan.length > 0 && (
          <section className="space-y-2">
            <div className="flex items-center gap-1.5 font-medium text-foreground/90">
              <ListChecks className="size-3.5 text-muted-foreground" aria-hidden="true" />
              <span>执行计划</span>
              <span className="text-[11px] font-normal tabular-nums text-muted-foreground">
                {progress.plan.filter((item) => item.status === "completed").length}/{progress.plan.length}
              </span>
            </div>
            <ul className="space-y-1 rounded-xl border border-border/60 bg-surface-recessed/40 p-2.5">
              {progress.plan.map((item, idx) => (
                <li key={`${idx}-${item.content}`} className="flex items-start gap-2 leading-relaxed">
                  <StepIcon status={item.status} />
                  <span className={cn("min-w-0 flex-1 break-words", item.status === "completed" && "text-muted-foreground line-through")}>
                    {item.content}
                  </span>
                </li>
              ))}
            </ul>
          </section>
        )}

        {progress && progress.steps.length > 0 && (
          <section className="space-y-2">
            <div className="flex items-center gap-1.5 font-medium text-foreground/90">
              <span>近期步骤</span>
              <span className="text-[11px] font-normal tabular-nums text-muted-foreground">{progress.steps.length}</span>
            </div>
            <ul className="space-y-1.5 rounded-xl border border-border/60 bg-surface-recessed/40 p-2.5">
              {progress.steps.map((step) => (
                <li key={step.id} className="flex items-start gap-2">
                  <StepIcon status={step.status} />
                  <div className="min-w-0 flex-1">
                    <div className="truncate font-medium text-foreground/90">{step.title}</div>
                    {step.detail && (
                      <div className="truncate font-mono text-[11px] text-muted-foreground">{step.detail}</div>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          </section>
        )}

        <section className="flex min-h-0 flex-1 flex-col space-y-2">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 font-medium text-foreground/90">
              <Terminal className="size-3.5 text-muted-foreground" aria-hidden="true" />
              <span>{isLiveOutput ? "实时输出尾段" : "返回摘要"}</span>
              {isLiveOutput && progress?.outputTruncated && (
                <span className="text-[10.5px] font-normal text-warning">仅保留最新 16,000 字</span>
              )}
            </div>
            {outputText && (
              <div className="flex items-center gap-2">
                {isLiveOutput && (
                  <label className="inline-flex cursor-pointer items-center gap-1 text-[11px] text-muted-foreground select-none">
                    <input
                      type="checkbox"
                      checked={autoScroll}
                      onChange={(event) => setAutoScroll(event.target.checked)}
                      className="size-3 accent-primary"
                    />
                    自动滚动
                  </label>
                )}
                <Button size="xs" variant="ghost" onClick={handleCopy}>
                  <Copy className="size-3" />
                  复制
                </Button>
              </div>
            )}
          </div>
          {outputText ? (
            <pre
              ref={outputRef}
              className="max-h-[45vh] min-h-[120px] flex-1 overflow-auto rounded-xl border border-border/60 bg-surface-recessed/55 p-3 font-mono text-[11.5px] leading-relaxed whitespace-pre-wrap break-words text-foreground/90"
            >
              {outputText}
            </pre>
          ) : (
            <div className="rounded-xl border border-dashed border-border/70 px-3 py-6 text-center text-muted-foreground">
              {isActive
                ? "正在等待伙伴输出实时步骤或文本…"
                : "本次运行未保留实时步骤与输出尾段（可能是历史作业或应用重启前记录）。"}
            </div>
          )}
        </section>

        {(job?.cwd || startedAt) && (
          <div className="space-y-1 border-t border-border/60 pt-2.5 text-[11px] text-muted-foreground">
            {job?.cwd && <div className="truncate font-mono">{job.cwd}</div>}
            {startedAt && (
              <div className="tabular-nums">
                开始于 {formatDateTime(startedAt)}
                {finishedAt ? ` · 结束于 ${formatDateTime(finishedAt)}` : ""}
              </div>
            )}
          </div>
        )}
      </div>
    </aside>
  );
}
