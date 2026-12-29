import { CheckCircle2, RefreshCw, ShieldAlert } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type ReactElement } from "react";
import { toast } from "sonner";
import type { ActionAuditRecord, ActionAuditVerificationOutcome } from "@shared/domain";
import { formatResourceRef } from "@shared/resourceRefs";
import { ErrorBanner } from "@/components/domains/ErrorBanner";
import { ResourceChip } from "@/components/domains/ResourceChip";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { getJinnApi } from "@/lib/bridge";
import { formatDateTime } from "@/lib/datetime";

type AuditFilter = "unresolved" | "all" | "verified";
type PageFailure = string | null;

interface AuditPageState {
  readonly audits: readonly ActionAuditRecord[];
  readonly total: number;
  readonly nextCursor: string | null;
  readonly hasMore: boolean;
  readonly unresolved: number;
  readonly loading: boolean;
  readonly loadingMore: boolean;
  readonly loaded: boolean;
  readonly error: PageFailure;
  readonly stale: boolean;
}

const INITIAL: AuditPageState = {
  audits: [],
  total: 0,
  nextCursor: null,
  hasMore: false,
  unresolved: 0,
  loading: true,
  loadingMore: false,
  loaded: false,
  error: null,
  stale: false,
};

const OUTCOME_LABELS: Readonly<Record<ActionAuditVerificationOutcome, string>> = {
  confirmed_executed: "确已执行",
  confirmed_not_executed: "确认未执行",
  still_unknown: "仍无法确认",
};

function outcomeLabel(outcome: ActionAuditVerificationOutcome): string {
  return OUTCOME_LABELS[outcome];
}

function badgeFor(audit: ActionAuditRecord): {
  readonly label: string;
  readonly variant: "success" | "danger" | "warning" | "accent" | "neutral";
} {
  if (audit.status === "unknown") {
    if (!audit.verification) return { label: "结果待核验", variant: "warning" };
    switch (audit.verification.outcome) {
      case "confirmed_executed":
        return { label: `已核验：${outcomeLabel(audit.verification.outcome)}`, variant: "success" };
      case "confirmed_not_executed":
        return { label: `已核验：${outcomeLabel(audit.verification.outcome)}`, variant: "danger" };
      default:
        return { label: `已核验：${outcomeLabel(audit.verification.outcome)}`, variant: "warning" };
    }
  }
  switch (audit.status) {
    case "committed":
      return { label: "已完成", variant: "success" };
    case "failed":
      return { label: "未执行", variant: "danger" };
    default:
      return { label: "进行中", variant: "accent" };
  }
}

/**
 * Outward action history and the person's verification of unknown outcomes. Reads have their own
 * state: a server failure keeps the last successful page and says so instead of showing "none".
 */
export function ActionAuditsSection(): ReactElement {
  const [filter, setFilter] = useState<AuditFilter>("unresolved");
  const [state, setState] = useState<AuditPageState>(INITIAL);
  const [verifyTarget, setVerifyTarget] = useState<ActionAuditRecord | null>(null);
  const [outcome, setOutcome] = useState<ActionAuditVerificationOutcome>("confirmed_executed");
  const [evidence, setEvidence] = useState("");
  const [note, setNote] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const reading = useRef(0);
  const stateRef = useRef(state);
  stateRef.current = state;

  const load = useCallback(async (options: { readonly reset: boolean; readonly quiet?: boolean; readonly cursor?: string | null; readonly filter: AuditFilter }): Promise<void> => {
    const api = getJinnApi();
    if (!api) {
      setState((prev) => ({ ...prev, loading: false, error: "桌面服务暂不可用。", stale: prev.loaded }));
      return;
    }
    const mine = ++reading.current;
    const activeFilter = options.filter;
    if (options.reset && !options.quiet) setState((prev) => ({ ...prev, loading: true }));
    if (!options.reset) setState((prev) => ({ ...prev, loadingMore: true }));
    try {
      const cursor = options.reset ? null : (options.cursor ?? null);
      const [pageResult, countResult] = await Promise.allSettled([
        api.settings.pageActionAudits({ filter: activeFilter, limit: 20, cursor }),
        api.settings.countUnresolvedActionAudits(),
      ]);
      if (mine !== reading.current) return;
      let failure: string | null = null;
      let audits = stateRef.current.audits;
      let total = stateRef.current.total;
      let nextCursor = stateRef.current.nextCursor;
      let hasMore = stateRef.current.hasMore;
      let unresolved = stateRef.current.unresolved;
      if (pageResult.status === "fulfilled") {
        const page = pageResult.value;
        audits = options.reset
          ? page.items
          : [...audits, ...page.items.filter((item) => !audits.some((existing) => existing.id === item.id))];
        total = page.total;
        nextCursor = page.nextCursor;
        hasMore = page.hasMore;
      } else {
        const message = pageResult.reason instanceof Error ? pageResult.reason.message : String(pageResult.reason);
        failure = `读取外发记录失败：${message}`;
      }
      if (countResult.status === "fulfilled") unresolved = countResult.value;
      else {
        const message = countResult.reason instanceof Error ? countResult.reason.message : String(countResult.reason);
        failure = `${failure ? `${failure}；` : ""}读取待核验数量失败：${message}`;
      }
      setState((prev) => ({
        audits,
        total,
        nextCursor,
        hasMore,
        unresolved,
        loading: false,
        loadingMore: false,
        loaded: pageResult.status === "fulfilled" ? true : prev.loaded,
        error: failure,
        stale: failure !== null && prev.loaded,
      }));
    } finally {
      if (mine === reading.current) setState((prev) => ({ ...prev, loading: false, loadingMore: false }));
    }
  }, []);

  useEffect(() => {
    void load({ reset: true, filter });
  }, [filter, load]);

  const switchFilter = (next: AuditFilter): void => {
    setFilter(next);
  };

  const openVerify = (audit: ActionAuditRecord): void => {
    setVerifyTarget(audit);
    setOutcome(audit.verification?.outcome === "confirmed_executed" ? "confirmed_not_executed" : "confirmed_executed");
    setEvidence(audit.verification?.evidence ?? "");
    setNote(audit.verification?.note ?? "");
    setFormError(null);
  };

  const submitVerify = async (): Promise<void> => {
    const api = getJinnApi();
    if (!api || !verifyTarget || submitting) return;
    if (!evidence.trim()) {
      setFormError("请写明核验依据（例如在目标平台看到了什么）；没有写入任何核验结果。");
      return;
    }
    setSubmitting(true);
    setFormError(null);
    try {
      const updated = await api.settings.verifyActionAudit({
        auditId: verifyTarget.id,
        outcome,
        evidence: evidence.trim(),
        ...(note.trim() ? { note: note.trim() } : {}),
      });
      setState((prev) => ({
        ...prev,
        audits: prev.audits.map((item) => (item.id === updated.id ? updated : item)),
      }));
      setVerifyTarget(null);
      toast.success(
        updated.verification?.outcome === "still_unknown"
          ? "已记录：仍无法确认；执行锁保持，不会自动重发。"
          : `已核验：${outcomeLabel(updated.verification?.outcome ?? outcome)}；执行状态本身未被改写。`,
      );
      await load({ reset: true, quiet: true, filter });
    } catch (error) {
      setFormError(error instanceof Error ? error.message : "核验没有保存；记录保持原状，请重试。");
    } finally {
      setSubmitting(false);
    }
  };

  const needsCheck = state.unresolved;
  return (
    <section className="space-y-2">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h3 className="text-[13px] font-semibold">对外动作记录</h3>
          <p className="text-[11px] leading-relaxed text-muted-foreground">
            发送、提交、发布这类收不回的操作，每一条都记着它最后确定的状态。标着「结果待核验」的，是运行中断后没法确认有没有做成——先去目标平台核对，再记录你的核验结论；核验不会改写原始执行状态，也不会自动重发。
          </p>
        </div>
        <Button size="xs" variant="ghost" onClick={() => void load({ reset: true, quiet: true, filter })}>
          <RefreshCw className="size-3" />
          刷新
        </Button>
      </div>

      <div role="group" aria-label="按核验状态筛选外发记录" className="inline-flex flex-wrap items-center gap-0.5 rounded-full bg-surface-recessed p-1">
        {([
          ["unresolved", `待核验 (${needsCheck})`],
          ["all", "全部历史"],
          ["verified", "已核验"],
        ] as const).map(([value, label]) => (
          <Button
            key={value}
            type="button"
            size="xs"
            variant="ghost"
            aria-pressed={filter === value}
            onClick={() => switchFilter(value)}
            className={
              filter === value
                ? "h-6.5 rounded-full bg-background px-2.5 text-[11.5px] font-medium text-foreground shadow-2xs hover:bg-background"
                : "h-6.5 rounded-full px-2.5 text-[11.5px] text-muted-foreground hover:text-foreground"
            }
          >
            {label}
          </Button>
        ))}
      </div>

      {state.error && (
        <ErrorBanner
          whatHappened={state.stale ? `刷新外发记录失败，下面仍是上次成功读取的结果：${state.error}` : state.error}
          whatToDo="点击重试重新读取外发记录与待核验数量；已有记录与审批锁不受影响。"
          whatIsSafe="执行记录和幂等锁仍保存在本地数据库中，没有丢失或被改写。"
          onRetry={() => void load({ reset: true, filter })}
        />
      )}

      {state.loading && !state.loaded ? (
        <p className="rounded-2xl bg-surface-recessed/65 py-8 text-center text-xs text-muted-foreground">正在读取外发记录…</p>
      ) : state.audits.length > 0 ? (
        <div className="overflow-x-auto rounded-2xl bg-surface-recessed/70 p-2">
          <table className="w-full text-left text-xs">
            <thead className="text-[11px] text-muted-foreground">
              <tr>
                <th className="px-3 py-2">时间</th>
                <th className="px-3 py-2">动作</th>
                <th className="px-3 py-2">对象</th>
                <th className="px-3 py-2">状态</th>
                <th className="px-3 py-2">核验</th>
              </tr>
            </thead>
            <tbody>
              {state.audits.map((audit) => {
                const badge = badgeFor(audit);
                const canVerify = audit.status === "unknown" && (!audit.verification || audit.verification.outcome === "still_unknown");
                return (
                  <tr key={audit.id} className="border-b border-border last:border-0 hover:bg-list-row-hover">
                    <td className="px-3 py-2 text-muted-foreground">{formatDateTime(audit.createdAt)}</td>
                    <td className="px-3 py-2">
                      <div className="flex flex-wrap items-center gap-1">
                        <span className="font-mono text-[11px]">{audit.toolName}</span>
                        <ResourceChip ref={formatResourceRef({ kind: "thread", target: audit.threadId })} />
                      </div>
                    </td>
                    <td className="max-w-[280px] px-3 py-2">
                      <div className="truncate" title={audit.targetSummary}>{audit.targetSummary}</div>
                      {audit.verification && (
                        <div className="mt-0.5 line-clamp-2 text-[10.5px] text-muted-foreground" title={audit.verification.evidence}>
                          依据：{audit.verification.evidence} · {formatDateTime(audit.verification.verifiedAt)}
                        </div>
                      )}
                    </td>
                    <td className="px-3 py-2">
                      <Badge variant={badge.variant}>{badge.label}</Badge>
                    </td>
                    <td className="px-3 py-2">
                      {canVerify ? (
                        <Button size="xs" variant="secondary" onClick={() => openVerify(audit)}>
                          <ShieldAlert className="size-3" />
                          {audit.verification ? "再次核验" : "核验…"}
                        </Button>
                      ) : audit.verification ? (
                        <span className="inline-flex items-center gap-1 text-[11px] text-muted-foreground">
                          <CheckCircle2 className="size-3.5 text-success" />
                          {outcomeLabel(audit.verification.outcome)}
                        </span>
                      ) : (
                        <span className="text-[11px] text-muted-foreground">—</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : state.loaded && !state.error ? (
        <p className="rounded-2xl bg-surface-recessed/65 py-8 text-center text-xs text-muted-foreground">
          {filter === "unresolved"
            ? "没有待核验的对外动作。所有已记录的外发都有确定结果。"
            : "还没有符合条件的对外动作记录。"}
        </p>
      ) : null}

      {state.loaded && state.total > state.audits.length && (
        <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground">
          <span>
            已加载 {state.audits.length} 条 / 共 {state.total} 条
          </span>
          {state.hasMore && (
            <Button
              size="xs"
              variant="secondary"
              disabled={state.loadingMore}
              onClick={() => void load({ reset: false, cursor: state.nextCursor, filter })}
            >
              {state.loadingMore ? "正在加载…" : "加载更多"}
            </Button>
          )}
        </div>
      )}

      <Dialog open={verifyTarget !== null} onOpenChange={(open) => { if (!open && !submitting) setVerifyTarget(null); }}>
        <DialogContent className="max-w-lg">
          {verifyTarget && (
            <div className="flex flex-col gap-3">
              <DialogHeader>
                <DialogTitle className="text-[15px] font-semibold">核验外发结果</DialogTitle>
                <DialogDescription className="text-xs">
                  {verifyTarget.toolName} · {verifyTarget.targetSummary}
                </DialogDescription>
              </DialogHeader>
              <div className="space-y-1.5">
                <label className="text-[11px] font-medium text-muted-foreground">核验结论</label>
                <Select value={outcome} onValueChange={(value) => setOutcome(value as ActionAuditVerificationOutcome)}>
                  <SelectTrigger size="sm" aria-label="核验结论" className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="confirmed_executed">确已执行（目标平台能看到结果）</SelectItem>
                    <SelectItem value="confirmed_not_executed">确认未执行（目标平台没有结果）</SelectItem>
                    <SelectItem value="still_unknown">仍无法确认（保持锁，不自动重发）</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1.5">
                <label htmlFor="audit-evidence" className="text-[11px] font-medium text-muted-foreground">
                  依据（必填：你在目标平台看到了什么、何时查看）
                </label>
                <Textarea
                  id="audit-evidence"
                  rows={3}
                  value={evidence}
                  onChange={(event) => setEvidence(event.target.value)}
                  placeholder="例如：在已发送邮件里看到了这封邮件，时间 14:32。"
                  className="text-xs"
                />
              </div>
              <div className="space-y-1.5">
                <label htmlFor="audit-note" className="text-[11px] font-medium text-muted-foreground">
                  备注（可选）
                </label>
                <Textarea
                  id="audit-note"
                  rows={2}
                  value={note}
                  onChange={(event) => setNote(event.target.value)}
                  className="text-xs"
                />
              </div>
              <p className="rounded-lg bg-warning/10 px-3 py-2 text-[11px] leading-relaxed text-warning">
                核验只记录你的判断，不会把原始执行状态伪装成系统回执，也不会自动重发。要重新尝试同一个外发动作，需要新的一轮授权。
              </p>
              {formError && <p role="alert" className="text-xs text-destructive">{formError}</p>}
              <DialogFooter>
                <Button size="sm" variant="ghost" disabled={submitting} onClick={() => setVerifyTarget(null)}>
                  取消
                </Button>
                <Button size="sm" variant="default" disabled={submitting || !evidence.trim()} onClick={() => void submitVerify()}>
                  {submitting ? "保存中…" : "保存核验结果"}
                </Button>
              </DialogFooter>
            </div>
          )}
        </DialogContent>
      </Dialog>
    </section>
  );
}
