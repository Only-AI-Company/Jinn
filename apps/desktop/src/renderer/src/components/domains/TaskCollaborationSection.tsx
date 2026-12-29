import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  GitCommitHorizontal,
  PackageCheck,
  Pencil,
  Play,
  RefreshCw,
  ShieldCheck,
  UserCog,
  XCircle,
} from "lucide-react";
import { newId } from "@shared/ids";
import { useCallback, useEffect, useState, type ReactElement } from "react";
import { toast } from "sonner";
import type { CollaborationEventKind, CollaborationSubject, PartnerConfig, TaskCollaborationEventRecord, TaskStatus } from "@shared/domain";
import {
  resolveTaskDisplayState,
  TASK_COLLAB_CONFLICT_MARK,
  type TaskCollaborationDetailView,
  type UserVerdictItemInput,
} from "@shared/taskIpc";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { getJinnApi } from "@/lib/bridge";
import { cn } from "@/lib/cn";
import { formatDateTime } from "@/lib/datetime";
import { ipcErrorMessage } from "@/lib/ipcError";
import { useAgentName } from "@/lib/useAgentName";
import { useAppStore } from "@/store/useAppStore";
import { PartnerPicker, reviewerOptions, ReviewerModeSegmented, type ReviewerMode } from "./TaskControlPrimitives";

/**
 * GitHub PR-aligned dynamic collaboration control surface inside Card ④ (评审与推进):
 * - Top status & role strip with 1-click dynamic role reassignment (including 免验收 toggle) and pause/resume.
 * - Vertical GitHub PR timeline spine with rich Delivery cards, Review Verdict cards (with
 *   structured criterion reasons), Check/Receipt events, and compact milestone nodes.
 * - Prominent GitHub PR bottom Review Box (when owner reviews) and green Merge/Settle Box.
 * Every write carries optimistic-lock revision + idempotency key and preserves drafts on conflict.
 */

type VerdictDecision = "pass" | "reject" | "missing";

const DECISION_LABELS: Readonly<Record<VerdictDecision, string>> = {
  pass: "通过",
  reject: "退回",
  missing: "缺证据",
};

// Friction contract: 通过 carries no required fields; 退回 must say why; 缺证据 must cite what to
// verify. Placeholders mirror the validator so the hint always matches what submit will enforce.
export const REASON_PLACEHOLDERS: Readonly<Record<VerdictDecision | "none", string>> = {
  pass: "判定理由（可留空）",
  reject: "判定理由（必填）",
  missing: "判定理由（可留空）",
  none: "判定理由（可留空）",
};

export const EVIDENCE_PLACEHOLDERS: Readonly<Record<VerdictDecision, string>> = {
  pass: "证据引用，可留空（空格或逗号分隔，如文件路径）",
  reject: "证据引用，可留空（空格或逗号分隔，如文件路径）",
  missing: "证据引用（必填），空格或逗号分隔（如文件路径）",
};

const EVENT_KIND_LABELS: Readonly<Record<CollaborationEventKind, string>> = {
  arrange: "建立协作",
  start: "开始执行",
  change: "安排已更新",
  dispatch: "已派发",
  receipt: "收到回执",
  delivery: "提交交付",
  verdict: "验收结论",
  pause: "已暂停",
  resume: "已恢复",
  reconcile: "结果核对",
  close: "已结算",
  reopen: "已重开",
};

function phaseLabelOf(
  summary: TaskCollaborationDetailView["summary"],
  taskStatus: TaskStatus,
): string {
  if (taskStatus === "done") return "已结算";
  return resolveTaskDisplayState({ status: taskStatus, collabSummary: summary }).label;
}

function subjectLabel(subject: CollaborationSubject, agentName: string): string {
  if (subject.kind === "user") return "你";
  if (subject.kind === "agent") return agentName;
  return subject.displayName;
}

function payloadRecordOf(event: TaskCollaborationEventRecord): Record<string, unknown> | null {
  if (event.payload.schemaVersion !== 1) return null;
  const fields = event.payload.fields;
  if (fields === null || typeof fields !== "object" || Array.isArray(fields)) return null;
  return fields as Record<string, unknown>;
}

function milestoneDetail(event: TaskCollaborationEventRecord): string | null {
  const record = payloadRecordOf(event);
  if (!record) return null;
  switch (event.kind) {
    case "pause":
    case "resume":
    case "close":
    case "reconcile":
      return typeof record.reason === "string" && record.reason.trim() ? record.reason : null;
    case "receipt": {
      const summary = typeof record.summary === "string" ? record.summary.trim() : "";
      if (summary) return summary;
      const status = typeof record.status === "string" ? record.status : "";
      return status === "completed" ? "执行已完成" : status === "failed" ? "执行失败" : status === "needs_user" ? "需要你介入" : null;
    }
    default:
      return null;
  }
}

interface ParsedDeliveryItem {
  readonly purpose?: string;
  readonly ref?: string;
}

interface ParsedVerdictItem {
  readonly criterionId?: string;
  readonly decision?: VerdictDecision;
  readonly reason?: string;
}

function TimelineItem({
  event,
  agentName,
}: {
  readonly event: TaskCollaborationEventRecord;
  readonly agentName: string;
}): ReactElement {
  const actor = subjectLabel(event.actor, agentName);
  const record = payloadRecordOf(event);

  if (event.kind === "delivery") {
    const rawItems = Array.isArray(record?.items) ? (record.items as readonly ParsedDeliveryItem[]) : [];
    const note = typeof record?.note === "string" && record.note.trim() ? record.note.trim() : null;
    return (
      <li className="relative">
        <span className="absolute -left-6 top-2.5 flex size-[18px] items-center justify-center rounded-full border border-primary/45 bg-card text-primary">
          <GitCommitHorizontal className="size-3" />
        </span>
        <div className="overflow-hidden rounded-lg border border-border bg-card">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/70 bg-surface-recessed/40 px-3 py-1.5 text-xs">
            <span>
              <strong className="font-medium text-foreground">{actor}</strong>
              <span className="ml-1.5 text-muted-foreground">提交交付</span>
            </span>
            <time className="text-[11px] tabular-nums text-muted-foreground">{formatDateTime(event.createdAt)}</time>
          </div>
          <div className="space-y-1.5 px-3 py-2 text-xs">
            <div className="text-foreground/90">
              交付 {rawItems.length} 项{note ? ` · ${note}` : ""}
            </div>
            {rawItems.length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {rawItems.slice(0, 4).map((item, idx) => (
                  <span
                    key={`${item.ref ?? item.purpose ?? idx}`}
                    className="inline-flex items-center gap-1 rounded-md border border-border bg-surface-recessed/70 px-2 py-0.5 text-[11px] text-foreground/85"
                  >
                    {item.purpose && <span className="text-muted-foreground">{item.purpose}</span>}
                    {item.ref && <span className="font-mono text-[10.5px]">{item.ref}</span>}
                  </span>
                ))}
                {rawItems.length > 4 && <span className="text-[11px] text-muted-foreground">+{rawItems.length - 4} 项</span>}
              </div>
            )}
          </div>
        </div>
      </li>
    );
  }

  if (event.kind === "verdict") {
    const status = record?.status;
    const isPass = status === "pass";
    const isReject = status === "reject";
    const isMissing = status === "missing";
    const rawItems = Array.isArray(record?.items) ? (record.items as readonly ParsedVerdictItem[]) : [];
    const statusLabel = isPass ? "通过" : isReject ? "退回" : isMissing ? "缺证据" : "验收结论";

    return (
      <li className="relative">
        <span
          className={cn(
            "absolute -left-6 top-2.5 flex size-[18px] items-center justify-center rounded-full border bg-card",
            isPass ? "border-success/50 text-success" : "border-warning/50 text-warning",
          )}
        >
          {isPass ? <CheckCircle2 className="size-3" /> : isReject ? <XCircle className="size-3" /> : <AlertTriangle className="size-3" />}
        </span>
        <div
          className={cn(
            "overflow-hidden rounded-lg border bg-card",
            isPass ? "border-success/40" : "border-warning/45",
          )}
        >
          <div
            className={cn(
              "flex flex-wrap items-center justify-between gap-2 border-b px-3 py-1.5 text-xs",
              isPass ? "border-success/25 bg-success/8" : "border-warning/25 bg-warning/8",
            )}
          >
            <span className="flex items-center gap-2">
              <strong className="font-medium text-foreground">{actor}</strong>
              <span className={cn("font-medium", isPass ? "text-success" : "text-warning")}>
                验收结论 · {statusLabel}
              </span>
            </span>
            <time className="text-[11px] tabular-nums text-muted-foreground">{formatDateTime(event.createdAt)}</time>
          </div>
          {rawItems.length > 0 && (
            <ul className="divide-y divide-border/60 px-3 py-1 text-xs">
              {rawItems.map((item, idx) => {
                const dec = item.decision;
                const prefix = dec === "reject" ? "退回" : dec === "missing" ? "缺证" : dec === "pass" ? "通过" : "";
                const reason = typeof item.reason === "string" && item.reason.trim() ? item.reason.trim() : null;
                return (
                  <li key={`${item.criterionId ?? idx}`} className="flex items-start gap-2 py-1.5">
                    <span
                      className={cn(
                        "mt-0.5 shrink-0 font-medium",
                        dec === "pass" ? "text-success" : "text-warning",
                      )}
                    >
                      {dec === "pass" ? "✓" : dec === "reject" ? "✕" : "!"}
                    </span>
                    <span className="min-w-0 break-words text-foreground/90">
                      {prefix && reason ? `${prefix}：${reason}` : reason ?? prefix}
                    </span>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </li>
    );
  }

  const detail = milestoneDetail(event);
  const isCheck = event.kind === "receipt";
  const isClose = event.kind === "close";
  const isWarn = event.kind === "reconcile" || event.kind === "pause";

  return (
    <li className="relative flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5 py-0.5 text-xs">
      <span
        className={cn(
          "absolute -left-6 top-0.5 flex size-[18px] items-center justify-center rounded-full border bg-card",
          isClose
            ? "border-success/45 text-success"
            : isWarn
              ? "border-warning/45 text-warning"
              : isCheck
                ? "border-primary/40 text-primary"
                : "border-border text-muted-foreground",
        )}
      >
        {isClose ? (
          <PackageCheck className="size-2.5" />
        ) : isCheck ? (
          <ShieldCheck className="size-2.5" />
        ) : isWarn ? (
          <AlertTriangle className="size-2.5" />
        ) : (
          <span className="size-1.5 rounded-full bg-current" />
        )}
      </span>
      <span className="min-w-0 flex-1 break-words">
        <span className="font-medium text-foreground/90">{EVENT_KIND_LABELS[event.kind]}</span>
        <span className="ml-1.5 text-muted-foreground">{actor}</span>
        {detail && <span className="ml-1.5 text-foreground/80">· {detail}</span>}
      </span>
      <time className="shrink-0 text-[11px] tabular-nums text-muted-foreground">{formatDateTime(event.createdAt)}</time>
    </li>
  );
}

export interface VerdictDraft {
  readonly decision: VerdictDecision | null;
  readonly reason: string;
  readonly evidence: string;
}

/** Evidence refs as submitted: comma / whitespace（含中英文逗号、顿号）separated tokens. */
function evidenceRefsOf(evidence: string): readonly string[] {
  return evidence.split(/[,\s，、]+/u).map((ref) => ref.trim()).filter(Boolean);
}

/** Required fields differ per decision: 通过 may stay empty; 退回 needs a reason; 缺证据 needs
 * evidence refs. The server's user door enforces the same rule (taskService.applyUserVerdict). */
export function verdictDraftValid(
  criteria: TaskCollaborationDetailView["card"]["criteria"],
  drafts: ReadonlyMap<string, VerdictDraft>,
): { readonly ok: boolean; readonly problem: string | null } {
  for (const criterion of criteria.items) {
    const draft = drafts.get(criterion.id);
    if (!draft || draft.decision === null) return { ok: false, problem: `还有未判定的标准：${criterion.text}` };
    if (draft.decision === "reject" && !draft.reason.trim()) {
      return { ok: false, problem: `「${criterion.text}」退回需要写明判定理由` };
    }
    if (draft.decision === "missing" && !evidenceRefsOf(draft.evidence).length) {
      return { ok: false, problem: `「${criterion.text}」缺证据判定需要引用可核验证据` };
    }
  }
  return { ok: true, problem: null };
}

/**
 * One-click carry-over (沿用上轮判定): prefill undecided drafts from the latest per-criterion
 * verdicts shown as the checklist badges (collaboration.checklist carries item.decision;
 * card.criteria.items does not). Undecided = draft missing or decision still null; a manually
 * chosen decision is never overridden; criteria without a previous verdict stay untouched.
 * Returns a new Map; neither input is mutated.
 */
export function carryoverDraftsFrom(
  checklist: TaskCollaborationDetailView["checklist"],
  drafts: ReadonlyMap<string, VerdictDraft>,
): ReadonlyMap<string, VerdictDraft> {
  const merged = new Map(drafts);
  for (const item of checklist) {
    const previous = item.decision;
    if (previous === null) continue;
    const draft = merged.get(item.criterionId);
    if (draft && draft.decision !== null) continue;
    merged.set(item.criterionId, { decision: previous, reason: "", evidence: "" });
  }
  return merged;
}

export function TaskCollaborationSection({
  taskId,
  taskStatus,
  threadId,
  collaboration,
  onChanged,
  onRefreshed,
  onFormGuardChange,
}: {
  readonly taskId: string;
  readonly taskStatus: TaskStatus;
  readonly threadId: string | null;
  readonly collaboration: TaskCollaborationDetailView;
  readonly onChanged: () => void;
  readonly onRefreshed: () => Promise<void>;
  readonly onFormGuardChange?: (state: { readonly dirty: boolean; readonly conflict: boolean }) => void;
}): ReactElement {
  const agentName = useAgentName();
  const focusResource = useAppStore((state) => state.focusResource);
  const openJobRuntime = useAppStore((state) => state.openJobRuntime);
  const { card, summary } = collaboration;
  const reviewerIsUser = card.roles.reviewer !== null && card.roles.reviewer.kind === "user";
  const verdictDue = summary.needsMe;
  const isDone = taskStatus === "done";
  const isCancelled = taskStatus === "cancelled";
  const isClosed = isDone || isCancelled;
  const canStart = !isClosed && card.phase === "plan" && card.startedEventId === null && card.hold === "none" && card.activeJobId === null;
  const canReconfigure = !isClosed && card.activeJobId === null;
  const canSettle =
    !isClosed &&
    card.hold === "none" &&
    card.activeJobId === null &&
    card.deliveryEventId !== null &&
    (card.roles.reviewer === null || card.verdictEventId !== null);
  // 沿用上轮判定 is offered only when at least one criterion carries a previous verdict.
  const hasCarryoverSource = collaboration.checklist.some((item) => item.decision !== null);

  const [drafts, setDrafts] = useState<ReadonlyMap<string, VerdictDraft>>(() => new Map());
  const [verdictKey, setVerdictKey] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [conflict, setConflict] = useState<string | null>(null);
  const [formProblem, setFormProblem] = useState<string | null>(null);

  const [reassignOpen, setReassignOpen] = useState(false);
  const [partners, setPartners] = useState<readonly PartnerConfig[]>([]);
  const [partnersLoading, setPartnersLoading] = useState(false);
  const [nextExecutorId, setNextExecutorId] = useState(card.roles.executor.id);
  const [nextReviewerMode, setNextReviewerMode] = useState<ReviewerMode>(
    card.roles.reviewer === null ? "free" : card.roles.reviewer.kind === "user" ? "user" : "partner",
  );
  const [nextReviewerPartnerId, setNextReviewerPartnerId] = useState(
    card.roles.reviewer && card.roles.reviewer.kind === "partner" ? card.roles.reviewer.id : "",
  );

  const [criteriaOpen, setCriteriaOpen] = useState(false);
  const [criteriaDraft, setCriteriaDraft] = useState("");
  const [settleNote, setSettleNote] = useState("");
  const [settleProblem, setSettleProblem] = useState<string | null>(null);

  const [history, setHistory] = useState<readonly TaskCollaborationEventRecord[]>(collaboration.events);
  const [historyCursor, setHistoryCursor] = useState<string | null>(collaboration.eventsCursor);
  const [historyMore, setHistoryMore] = useState(collaboration.eventsHasMore);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [expandedRounds, setExpandedRounds] = useState(true);

  const formHasDrafts =
    [...drafts.values()].some((draft) => draft.decision !== null || draft.reason.trim() || draft.evidence.trim()) ||
    reassignOpen ||
    criteriaOpen ||
    settleNote.trim() !== "";

  useEffect(() => {
    onFormGuardChange?.({ dirty: formHasDrafts, conflict: conflict !== null });
  }, [formHasDrafts, conflict, onFormGuardChange]);

  useEffect(() => {
    setHistory(collaboration.events);
    setHistoryCursor(collaboration.eventsCursor);
    setHistoryMore(collaboration.eventsHasMore);
    setDrafts(new Map());
    setVerdictKey(null);
    setConflict(null);
    setFormProblem(null);
    setReassignOpen(false);
    setCriteriaOpen(false);
    setCriteriaDraft("");
    setSettleNote("");
    setSettleProblem(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- deliberate: ONLY on task switch
  }, [taskId]);

  useEffect(() => {
    setHistory((current) => {
      const seen = new Set(current.map((event) => event.id));
      return [...collaboration.events.filter((event) => !seen.has(event.id)), ...current].sort((a, b) => b.seq - a.seq);
    });
    setHistoryCursor(collaboration.eventsCursor);
    setHistoryMore(collaboration.eventsHasMore);
  }, [collaboration.events, collaboration.eventsCursor, collaboration.eventsHasMore]);

  // A refresh can replace role objects while the person is editing the same assignment.
  const executorId = card.roles.executor.kind === "partner" ? card.roles.executor.id : "";
  const reviewerKind = card.roles.reviewer?.kind;
  const reviewerId = reviewerKind === "partner" ? card.roles.reviewer?.id : undefined;
  useEffect(() => {
    if (!reassignOpen) return;
    const api = getJinnApi();
    if (!api) return;
    let active = true;
    setPartnersLoading(true);
    void api.partners.list().then((rows) => {
      if (!active) return;
      const enabledWorkers = rows.filter((item) => item.enabled && item.role !== "boss");
      setPartners(enabledWorkers);
      setNextExecutorId(executorId || enabledWorkers[0]?.id || "");
      setNextReviewerMode(!reviewerKind ? "free" : reviewerKind === "user" ? "user" : "partner");
      setNextReviewerPartnerId(reviewerId ?? "");
      setPartnersLoading(false);
    }).catch((cause) => {
      if (!active) return;
      setPartnersLoading(false);
      toast.error(`读取伙伴列表失败：${ipcErrorMessage(cause)}`);
    });
    return () => { active = false; };
  }, [reassignOpen, executorId, reviewerKind, reviewerId]);

  const setDraft = (criterionId: string, patch: Partial<VerdictDraft>): void => {
    setDrafts((current) => {
      const next = new Map(current);
      next.set(criterionId, { decision: null, reason: "", evidence: "", ...next.get(criterionId), ...patch });
      return next;
    });
    setFormProblem(null);
  };

  const loadMoreHistory = useCallback(async (): Promise<void> => {
    const api = getJinnApi();
    if (!api || historyLoading || !historyMore) return;
    setHistoryLoading(true);
    try {
      const page = await api.goals.taskCollaborationHistory(taskId, { cursor: historyCursor, limit: 20 });
      setHistory((current) => {
        const seen = new Set(current.map((event) => event.id));
        return [...current, ...page.items.filter((event) => !seen.has(event.id))];
      });
      setHistoryCursor(page.nextCursor);
      setHistoryMore(page.hasMore);
    } catch (error) {
      toast.error(ipcErrorMessage(error) || "更早的记录没有读出来；已显示的记录保留。");
    } finally {
      setHistoryLoading(false);
    }
  }, [historyCursor, historyLoading, historyMore, taskId]);

  const runWrite = async (write: () => Promise<unknown>, successMessage: string, onSuccess?: () => void): Promise<void> => {
    const api = getJinnApi();
    if (!api || submitting) return;
    setSubmitting(true);
    try {
      await write();
      toast.success(successMessage);
      setConflict(null);
      setFormProblem(null);
      setSettleProblem(null);
      onSuccess?.();
      onChanged();
    } catch (error) {
      const message = ipcErrorMessage(error);
      if (message.includes(TASK_COLLAB_CONFLICT_MARK)) {
        setConflict("任务安排已更新。请刷新查看最新状态后再提交。你的输入仍在。");
      } else {
        toast.error(message || "操作没有完成；卡片保持原样，可以重试。");
      }
    } finally {
      setSubmitting(false);
    }
  };

  const startCollaboration = (): void => {
    void runWrite(
      () => getJinnApi()!.goals.startTaskCollaboration(taskId, {
        expectedRevision: card.revision,
        operationId: `ui-start-${crypto.randomUUID()}`,
      }),
      "协作已启动。",
    );
  };

  const pause = (): void => {
    void runWrite(
      () => getJinnApi()!.goals.pauseTaskCollaboration(taskId, {
        expectedRevision: card.revision,
        operationId: `ui-pause-${crypto.randomUUID()}`,
      }),
      "已暂停：不再开始新的执行；已在进行的执行不受影响。",
    );
  };

  const resume = (): void => {
    void runWrite(
      () => getJinnApi()!.goals.resumeTaskCollaboration(taskId, {
        expectedRevision: card.revision,
        operationId: `ui-resume-${crypto.randomUUID()}`,
      }),
      "已恢复：可以继续推进。",
    );
  };

  const resolveReconcile = (): void => {
    void runWrite(
      () => getJinnApi()!.goals.resolveTaskCollaborationReconcile(taskId, {
        expectedRevision: card.revision,
        operationId: `ui-reconcile-${crypto.randomUUID()}`,
        reason: "用户确认外部执行状态后解除待核对锁定",
      }),
      "已确认核对并解除锁定，可重新派发或继续推进。",
    );
  };

  const submitReassign = (): void => {
    if (!nextExecutorId) {
      toast.error("请选择执行伙伴。");
      return;
    }
    if (nextReviewerMode === "partner" && !resolvedReviewerId) {
      toast.error("验收伙伴不能与执行伙伴相同；请另选伙伴、改由你验收或切换免验收。");
      return;
    }
    void runWrite(
      () => getJinnApi()!.goals.reassignTaskCollaboration(taskId, {
        expectedRevision: card.revision,
        operationId: `ui-reassign-${crypto.randomUUID()}`,
        executorPartnerId: nextExecutorId,
        ...(nextReviewerMode === "free"
          ? { reviewFree: true }
          : nextReviewerMode === "user"
            ? { reviewerIsUser: true }
            : { reviewerPartnerId: resolvedReviewerId }),
      }),
      "协作角色已更新。",
      () => setReassignOpen(false),
    );
  };

  const submitCriteria = (): void => {
    const lines = criteriaDraft
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
    const items = lines.map((text, index) => {
      const existing = card.criteria.items.find((item) => item.text === text);
      return { id: existing?.id ?? newId("crit"), text };
    });
    void runWrite(
      () => getJinnApi()!.goals.changeTaskCollaboration(taskId, {
        expectedRevision: card.revision,
        operationId: `ui-criteria-${crypto.randomUUID()}`,
        criteria: items,
      }),
      "验收标准已更新。",
      () => {
        setCriteriaOpen(false);
        setCriteriaDraft("");
      },
    );
  };

  const submitVerdict = (): void => {
    const check = verdictDraftValid(card.criteria, drafts);
    if (!check.ok) {
      setFormProblem(check.problem);
      return;
    }
    const items: readonly UserVerdictItemInput[] = card.criteria.items.map((criterion) => {
      const draft = drafts.get(criterion.id)!;
      return {
        criterionId: criterion.id,
        decision: draft.decision!,
        reason: draft.reason.trim(),
        evidenceRefs: evidenceRefsOf(draft.evidence),
      };
    });
    const operationId = verdictKey ?? `ui-verdict-${crypto.randomUUID()}`;
    setVerdictKey(operationId);
    void runWrite(
      () => getJinnApi()!.goals.applyUserTaskVerdict(taskId, { expectedRevision: card.revision, operationId, items }),
      "验收结论已记录。",
      () => {
        setDrafts(new Map());
        setVerdictKey(null);
      },
    );
  };

  // Merge the previous round's verdicts into the undecided drafts; unresolved criteria (e.g. a
  // carried-over 缺证据 without evidence refs) are named by the same bottom prompt as usual.
  const carryOverVerdicts = (): void => {
    const merged = carryoverDraftsFrom(collaboration.checklist, drafts);
    setDrafts(merged);
    setFormProblem(verdictDraftValid(card.criteria, merged).problem);
  };

  const submitSettle = (): void => {
    const note = settleNote.trim() || (card.roles.reviewer === null ? "免验收：交付与回执核对无误，结算完成。" : "独立验收通过，结算完成。");
    if (!note) {
      setSettleProblem("请填写简短的结算说明。");
      return;
    }
    void runWrite(
      () => getJinnApi()!.goals.settleTaskCollaboration(taskId, {
        expectedRevision: card.revision,
        operationId: `ui-settle-${crypto.randomUUID()}`,
        completedNote: note,
      }),
      "任务已结算完成。",
      () => setSettleNote(""),
    );
  };

  const deliveryLabel = summary.deliveryCount > 0 ? `第 ${summary.deliveryCount} 次交付` : "尚未交付";
  const progressLine = summary.deliveryCount > 0 && card.phase === "review"
    ? `${deliveryLabel} · ${summary.nextStep}`
    : summary.nextStep;
  const { candidates: reviewerCandidates, selectedId: resolvedReviewerId } = reviewerOptions(partners, nextExecutorId, nextReviewerPartnerId);

  return (
    <section aria-label="协作进展" className="space-y-4">
      {/* PR Status & Role Header */}
      <div className="space-y-2.5 rounded-xl border border-border/80 bg-surface-recessed/45 p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <h4 className="text-[12.5px] font-semibold">协作进展</h4>
            {(() => {
              const label = phaseLabelOf(summary, taskStatus);
              if (summary.working && label === "执行中") {
                return (
                  <span className="inline-flex items-center gap-1.5 rounded-full border border-primary/35 bg-primary/10 px-2 py-0.5 text-[11px] font-medium text-primary">
                    <span className="size-1.5 rounded-full bg-primary" aria-hidden="true" />
                    执行中
                  </span>
                );
              }
              return (
                <>
                  <Badge variant={isDone ? "success" : summary.needsMe || card.hold !== "none" ? "warning" : summary.readyToSettle ? "accent" : "neutral"}>
                    {label}
                  </Badge>
                  {summary.working && (
                    <span className="inline-flex items-center gap-1.5 rounded-full border border-primary/35 bg-primary/10 px-2 py-0.5 text-[11px] font-medium text-primary">
                      <span className="size-1.5 rounded-full bg-primary" aria-hidden="true" />
                      执行中
                    </span>
                  )}
                </>
              );
            })()}
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {canReconfigure && (
              <Button size="xs" variant="ghost" disabled={submitting} onClick={() => setReassignOpen((open) => !open)}>
                <UserCog className="size-3.5" />
                {reassignOpen ? "收起改派" : "调整角色"}
              </Button>
            )}
            {canStart && (
              <Button size="xs" variant="default" disabled={submitting} onClick={startCollaboration}>
                <Play className="size-3" />
                开始协作
              </Button>
            )}
            {!isClosed && card.hold === "none" && (card.phase === "execute" || card.phase === "review") && (
              <Button size="xs" variant="outline" disabled={submitting} onClick={pause}>
                暂停协作
              </Button>
            )}
            {!isClosed && (card.hold === "paused" || card.hold === "input") && (
              <Button size="xs" variant="secondary" disabled={submitting} onClick={resume}>
                {card.hold === "input" ? "继续推进" : "恢复协作"}
              </Button>
            )}
            {!isClosed && card.hold === "reconcile" && (
              <Button size="xs" variant="secondary" disabled={submitting} onClick={resolveReconcile}>
                确认核对并解锁
              </Button>
            )}
            {card.activeJobId && (
              <Button size="xs" variant="outline" onClick={() => openJobRuntime(card.activeJobId!)}>
                查看实时进度
              </Button>
            )}
            {threadId && (
              <Button size="xs" variant="ghost" onClick={() => void focusResource(`thread:${threadId}`, "chat")}>
                查看对话审批
              </Button>
            )}
          </div>
        </div>

        <p className="text-[13px] leading-relaxed text-foreground/90" data-testid="collab-progress-line">
          {summary.needsMe && <span className="font-medium text-warning">需要你处理 · </span>}
          {progressLine}
          {summary.hold !== "none" && summary.holdReason && (
            <span className="mt-1 block text-xs text-warning">{summary.holdReason}</span>
          )}
        </p>

        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <span className="rounded-md border border-border bg-card px-2 py-0.5">
            执行：<strong className="font-medium text-foreground">{subjectLabel(card.roles.executor, agentName)}</strong>
          </span>
          <span className="rounded-md border border-border bg-card px-2 py-0.5">
            验收：<strong className="font-medium text-foreground">{card.roles.reviewer === null ? "免验收（无独立验收者）" : subjectLabel(card.roles.reviewer, agentName)}</strong>
          </span>
          <span className="rounded-md border border-border bg-card px-2 py-0.5">
            协调：{agentName}
          </span>
          {card.roles.planner && (
            <span className="rounded-md border border-border bg-card px-2 py-0.5">
              规划：{subjectLabel(card.roles.planner, agentName)}
            </span>
          )}
        </div>

        {reassignOpen && (
          <div className="space-y-3 border-t border-border/70 pt-3 text-xs">
            {partnersLoading ? (
              <p className="text-[11px] text-muted-foreground">正在读取可用伙伴…</p>
            ) : (
              <>
                <div className="space-y-1.5">
                  <div className="text-[11px] text-muted-foreground">执行伙伴</div>
                  <PartnerPicker
                    partners={partners}
                    value={nextExecutorId}
                    disabled={submitting}
                    ariaLabel="改派执行伙伴"
                    onChange={setNextExecutorId}
                  />
                </div>

                <div className="space-y-1.5">
                  <div className="text-[11px] text-muted-foreground">验收方式</div>
                  <ReviewerModeSegmented
                    value={nextReviewerMode}
                    partnerDisabled={reviewerCandidates.length === 0}
                    disabled={submitting}
                    ariaLabel="改派验收方式"
                    onChange={setNextReviewerMode}
                  />
                </div>

                {nextReviewerMode === "partner" && reviewerCandidates.length > 0 && (
                  <div className="space-y-1.5">
                    <div className="text-[11px] text-muted-foreground">验收伙伴</div>
                    <PartnerPicker
                      partners={reviewerCandidates}
                      value={resolvedReviewerId}
                      disabled={submitting}
                      ariaLabel="改派验收伙伴"
                      onChange={setNextReviewerPartnerId}
                    />
                  </div>
                )}

                <div className="flex justify-end gap-1.5">
                  <Button size="xs" variant="ghost" disabled={submitting} onClick={() => setReassignOpen(false)}>取消</Button>
                  <Button size="xs" variant="default" disabled={submitting} onClick={submitReassign}>保存角色调整</Button>
                </div>
              </>
            )}
          </div>
        )}
      </div>

      {conflict && (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-warning/40 bg-warning/10 p-2.5 text-xs text-warning">
          <span>{conflict}</span>
          <Button size="xs" variant="outline" onClick={() => void onRefreshed().then(() => {
            setDrafts(new Map());
            setVerdictKey(null);
            setFormProblem(null);
            setConflict(null);
          })}>
            <RefreshCw className="size-3" />
            刷新重核
          </Button>
        </div>
      )}

      {/* GitHub PR Vertical Timeline */}
      {history.length > 0 && (
        <div className="space-y-2.5">
          <button
            type="button"
            aria-expanded={expandedRounds}
            onClick={() => setExpandedRounds((value) => !value)}
            className="flex items-center gap-1 text-[11px] font-medium text-muted-foreground transition-colors hover:text-foreground"
          >
            {expandedRounds ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
            协作动态（共 {collaboration.eventsTotal} 条，最新在前）
          </button>

          {expandedRounds && (
            <ol className="relative space-y-2.5 pl-6 before:absolute before:bottom-2 before:left-[9px] before:top-2 before:w-px before:bg-border">
              {history.map((event) => (
                <TimelineItem key={event.id} event={event} agentName={agentName} />
              ))}
            </ol>
          )}

          {expandedRounds && historyMore && (
            <Button size="xs" variant="ghost" disabled={historyLoading} onClick={() => void loadMoreHistory()}>
              {historyLoading ? "正在读取…" : "加载更早记录"}
            </Button>
          )}
        </div>
      )}

      {/* 验收清单 / GitHub PR Review Box */}
      {(collaboration.checklist.length > 0 || card.roles.reviewer !== null || criteriaOpen) && (
        <div className={cn(
          "space-y-2.5 rounded-xl border p-3",
          verdictDue ? "border-warning/50 bg-warning/5" : "border-border/80 bg-surface-recessed/35",
        )}>
          <div className="flex items-center justify-between gap-2">
            <span className={cn("text-xs font-semibold", verdictDue ? "text-warning" : "text-foreground/90")}>
              {verdictDue ? "逐项验收本次交付" : "验收清单"}
            </span>
            {canReconfigure && !criteriaOpen && (
              <Button
                size="xs"
                variant="ghost"
                onClick={() => {
                  setCriteriaDraft(card.criteria.items.map((item) => item.text).join("\n"));
                  setCriteriaOpen(true);
                }}
              >
                <Pencil className="size-3" />
                编辑标准
              </Button>
            )}
          </div>

          {criteriaOpen ? (
            <div className="space-y-2 rounded-lg border border-border bg-card p-2.5">
              <Textarea
                aria-label="编辑验收标准"
                rows={3}
                value={criteriaDraft}
                disabled={submitting}
                onChange={(event) => setCriteriaDraft(event.target.value)}
                placeholder="每行一条验收标准…"
              />
              <div className="flex justify-end gap-1.5">
                <Button size="xs" variant="ghost" disabled={submitting} onClick={() => setCriteriaOpen(false)}>取消</Button>
                <Button size="xs" variant="default" disabled={submitting} onClick={submitCriteria}>保存标准</Button>
              </div>
            </div>
          ) : (
            <ul className="space-y-2">
              {collaboration.checklist.map((item) => {
                const draft = drafts.get(item.criterionId);
                return (
                  <li key={item.criterionId} className="rounded-lg border border-border bg-card p-2.5 text-xs">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="min-w-0 flex-1 break-words font-medium">{item.text}</span>
                      {item.decision ? (
                        <Badge variant={item.decision === "pass" ? "success" : "warning"}>{DECISION_LABELS[item.decision]}</Badge>
                      ) : card.roles.reviewer !== null ? (
                        <Badge variant="neutral">未判定</Badge>
                      ) : null}
                    </div>
                    {item.reason && <p className="mt-1 text-[11px] text-muted-foreground">{item.reason}</p>}
                    {verdictDue && (
                      <div className="mt-2.5 space-y-2 border-t border-border/70 pt-2.5">
                        <div role="group" aria-label={`标准判定：${item.text}`} className="flex flex-wrap gap-1.5">
                          {(["pass", "reject", "missing"] as const).map((decision) => (
                            <Button
                              key={decision}
                              size="xs"
                              variant={draft?.decision === decision ? "secondary" : "outline"}
                              aria-pressed={draft?.decision === decision}
                              onClick={() => setDraft(item.criterionId, { decision })}
                            >
                              {DECISION_LABELS[decision]}
                            </Button>
                          ))}
                        </div>
                        <Input
                          size="sm"
                          aria-label={`判定理由：${item.text}`}
                          placeholder={REASON_PLACEHOLDERS[draft?.decision ?? "none"]}
                          value={draft?.reason ?? ""}
                          onChange={(event) => setDraft(item.criterionId, { reason: event.target.value })}
                        />
                        {draft?.decision && (
                          <Input
                            size="sm"
                            aria-label={`证据引用：${item.text}`}
                            placeholder={EVIDENCE_PLACEHOLDERS[draft.decision]}
                            value={draft.evidence}
                            onChange={(event) => setDraft(item.criterionId, { evidence: event.target.value })}
                          />
                        )}
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}

          {verdictDue && (
            <div className="space-y-2 pt-1">
              {formProblem && (
                <p role="alert" className="text-xs text-warning">{formProblem}；输入都还在，补全后可提交。</p>
              )}
              <div className="flex flex-wrap items-center gap-2">
                <Button size="sm" variant="default" disabled={submitting} onClick={submitVerdict}>
                  {submitting ? "正在提交…" : "提交验收结论"}
                </Button>
                {hasCarryoverSource && (
                  <Button size="sm" variant="outline" disabled={submitting} onClick={carryOverVerdicts}>
                    沿用上轮判定
                  </Button>
                )}
                <span className="text-[11px] text-muted-foreground">任一退回会退回执行者；全部通过后可结算完成。</span>
              </div>
            </div>
          )}
          {!verdictDue && reviewerIsUser && card.phase === "review" && card.hold === "input" && (
            <p className="text-[11px] text-muted-foreground">上一次验收有缺证项；执行者补证重新交付后，这里会再次请你验收。</p>
          )}
        </div>
      )}

      {/* GitHub PR Green Merge / Settle Box */}
      {canSettle && (
        <div className="space-y-2.5 rounded-xl border border-success/45 bg-success/8 p-3.5">
          <div className="flex items-center gap-2 text-xs font-semibold text-success">
            <CheckCircle2 className="size-4 shrink-0" />
            <span>
              {card.roles.reviewer === null ? "已收到交付与回执（免验收），可直接结算完成" : "独立验收已通过，可结算完成"}
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Input
              aria-label="协作结算说明"
              size="sm"
              value={settleNote}
              disabled={submitting}
              onChange={(event) => { setSettleNote(event.target.value); setSettleProblem(null); }}
              placeholder="结算依据或完成说明（可选）"
              className="min-w-40 flex-1 bg-background"
            />
            <Button size="sm" variant="default" disabled={submitting} onClick={submitSettle}>
              {submitting ? "结算中…" : "结算完成"}
            </Button>
          </div>
          {settleProblem && <p role="alert" className="text-xs text-warning">{settleProblem}</p>}
        </div>
      )}
    </section>
  );
}
