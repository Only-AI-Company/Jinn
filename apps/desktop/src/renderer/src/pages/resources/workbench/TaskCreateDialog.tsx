import { Users } from "lucide-react";
import { useEffect, useState, type FormEvent, type KeyboardEvent, type ReactElement } from "react";
import { toast } from "sonner";
import type { GoalRecord, PartnerConfig } from "@shared/domain";
import {
  PartnerPicker,
  reviewerOptions,
  PrioritySegmented,
  ReviewerModeSegmented,
  type ReviewerMode,
} from "@/components/domains/TaskControlPrimitives";
import { TaskDependencyPicker } from "@/components/domains/TaskDependencyPicker";
import { TaskSchedulePicker, isValidScheduleCron, type TaskScheduleValue } from "@/components/domains/TaskSchedulePicker";
import { Button } from "@/components/ui/button";
import { DatePicker } from "@/components/ui/date-picker";
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { getJinnApi } from "@/lib/bridge";
import { cn } from "@/lib/cn";
import { ipcErrorMessage } from "@/lib/ipcError";

const NO_GOAL_VALUE = "__none__";

type CreateTriggerChoice = "manual" | "immediate" | "scheduled" | "on_dependencies";

const START_MODE_OPTIONS: readonly { readonly value: CreateTriggerChoice; readonly label: string }[] = [
  { value: "manual", label: "待办池" },
  { value: "immediate", label: "立即执行" },
  { value: "scheduled", label: "定时启动" },
  { value: "on_dependencies", label: "等前置完成" },
];

function defaultScheduleValue(): TaskScheduleValue {
  const next = new Date();
  next.setHours(next.getHours() + 1, 0, 0, 0);
  return { scheduledAt: next.toISOString(), scheduleCron: null };
}

export interface TaskCreateDialogProps {
  readonly source?: {title:string;description:string;cwd:string|null};
  readonly open: boolean;
  readonly defaultGoalId: string | null;
  readonly goals: readonly GoalRecord[];
  readonly onClose: () => void;
  readonly onCreated: (taskId: string) => void;
}

/**
 * Linear-style minimalist task composer adhering strictly to Jinn UI primitives:
 * - Canvas-first borderless title + optional brief.
 * - 1-click segmented Priority (`P1 | P2 | P3`), Jinn Radix `<Select>` for Goals (only when goals
 *   exist), Jinn `<Switch>` for optional partner collaboration, and 1-click Partner/Reviewer pills.
 * - ZERO native `<select>` or raw `<input type="checkbox">`.
 * - Cmd/Ctrl+Enter submits immediately.
 */
export function TaskCreateDialog({ source, open, defaultGoalId, goals, onClose, onCreated }: TaskCreateDialogProps): ReactElement {
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [goalId, setGoalId] = useState<string>(defaultGoalId ?? "");
  const [priority, setPriority] = useState<number>(2);
  const [dueDate, setDueDate] = useState<string>("");
  const [startMode, setStartMode] = useState<CreateTriggerChoice>("manual");
  const [schedule, setSchedule] = useState<TaskScheduleValue>(defaultScheduleValue);
  const [dependsOnIds, setDependsOnIds] = useState<readonly string[]>([]);
  const [withCollab, setWithCollab] = useState(false);
  const [partners, setPartners] = useState<readonly PartnerConfig[]>([]);
  const [partnersLoading, setPartnersLoading] = useState(false);
  const [partnersError, setPartnersError] = useState<string | null>(null);
  const [executorId, setExecutorId] = useState("");
  const [reviewerMode, setReviewerMode] = useState<ReviewerMode>("free");
  const [reviewerPartnerId, setReviewerPartnerId] = useState("");
  const [criteriaText, setCriteriaText] = useState("");
  const [startNow, setStartNow] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setTitle(source?.title ?? "");
    setDescription(source?.description ?? "");
    setGoalId(defaultGoalId ?? "");
    setPriority(2);
    setDueDate("");
    setStartMode("manual");
    setSchedule(defaultScheduleValue());
    setDependsOnIds([]);
    setWithCollab(false);
    setReviewerMode("free");
    setCriteriaText("");
    setStartNow(false);
    setError(null);
    setPartnersError(null);
  }, [open, defaultGoalId, source?.title, source?.description]);

  useEffect(() => {
    if (!open || !withCollab) return;
    const api = getJinnApi();
    if (!api) return;
    let active = true;
    setPartnersLoading(true);
    setPartnersError(null);
    void api.partners.list().then((rows) => {
      if (!active) return;
      const enabledWorkers = rows.filter((item) => item.enabled && item.role !== "boss");
      setPartners(enabledWorkers);
      if (enabledWorkers.length > 0 && !enabledWorkers.some((item) => item.id === executorId)) {
        setExecutorId(enabledWorkers[0]!.id);
      }
      setPartnersLoading(false);
    }).catch((cause) => {
      if (!active) return;
      setPartnersLoading(false);
      setPartnersError(`读取伙伴列表失败：${ipcErrorMessage(cause)}`);
    });
    return () => { active = false; };
  }, [open, withCollab, executorId]);

  const submit = async (): Promise<void> => {
    const api = getJinnApi();
    if (!api || submitting) return;
    const trimmedTitle = title.trim();
    if (!trimmedTitle) {
      setError("请填写任务标题；尚未创建任务。");
      return;
    }
    if (startMode === "scheduled" && !schedule.scheduleCron && !schedule.scheduledAt) {
      setError("请选择定时启动时间或重复周期；尚未创建任务。");
      return;
    }
    if (startMode === "on_dependencies" && dependsOnIds.length === 0) {
      setError("请选择至少一个前置任务，或改用「待办池 / 立即执行」。");
      return;
    }
    if (withCollab) {
      if (!executorId) {
        setError("请选择执行伙伴，或关闭「安排外部伙伴协作」以创建普通任务。");
        return;
      }
      if (reviewerMode === "partner" && !resolvedReviewerPartnerId) {
        setError("验收伙伴不能与执行伙伴相同；请另选伙伴、改由本人验收或选择免验收。");
        return;
      }
    }

    let createdId: string | undefined;
    setSubmitting(true);
    setError(null);
    try {
      if (startMode === "scheduled" && schedule.scheduleCron !== null && !isValidScheduleCron(schedule.scheduleCron)) {
        setError("定时表达式格式无效，请输入标准 5 段 Cron 后重试。");
        return;
      }

      const created = await api.goals.upsertTask({
        title: trimmedTitle,
        ...(source ? {executionCwd:source.cwd} : {}),
        description: description.trim(),
        goalId: goalId || null,
        priority,
        dueAt: dueDate ? `${dueDate}T23:59:59.000Z` : null,
        // Keep a recoverable task ID before any setup step that can fail independently.
        startMode: !withCollab && startMode === "immediate" ? "immediate" : "manual",
      });

      createdId = created.id;
      if (startMode === "on_dependencies") {
        await api.goals.setTaskDependencies(created.id, dependsOnIds);
      }
      if (withCollab) {
        const criteria = criteriaText
          .split("\n")
          .map((line) => line.trim())
          .filter(Boolean)
          .map((text, index) => ({ id: `crit-${index + 1}`, text }));
        const card = await api.goals.arrangeTaskCollaboration(created.id, {
          operationId: `ui-arrange-${crypto.randomUUID()}`,
          executorPartnerId: executorId,
          ...(reviewerMode === "free"
            ? { reviewFree: true }
            : reviewerMode === "user"
              ? { reviewerIsUser: true }
              : { reviewerPartnerId: resolvedReviewerPartnerId }),
          ...(criteria.length > 0 ? { criteria } : {}),
        });
        if ((startNow && startMode === "manual") || startMode === "immediate") {
          await api.goals.startTaskCollaboration(created.id, {
            expectedRevision: card.revision,
            operationId: `ui-start-${crypto.randomUUID()}`,
          });
        }
      }

      if (startMode === "on_dependencies") {
        await api.goals.upsertTask({ id: created.id, startMode });
      }
      if (startMode === "scheduled") {
        await api.goals.setTaskSchedule(created.id, {
          enabled: true,
          runOnce: !schedule.scheduleCron,
          runAt: schedule.scheduleCron ? null : schedule.scheduledAt,
          cronExpr: schedule.scheduleCron,
        });
      }

      if (startMode === "immediate" && !withCollab) {
        // Pure creation: `startMode = 'immediate'` writes a durable `pending_wake` marker;
        // the resident 10-second system Task Tick sweeps and starts it automatically.
        toast.success("已创建任务，系统将在 10 秒内自动调度执行");
      } else if (startMode === "scheduled") {
        toast.success("已创建定时任务，到点自动启动");
      } else if (startMode === "on_dependencies") {
        toast.success("已创建接力任务，前置完成后自动启动");
      } else {
        toast.success(withCollab ? (startNow || startMode === "immediate" ? "已创建并启动协作任务" : "已创建协作任务") : "已创建任务");
      }
      onCreated(created.id);
      onClose();
    } catch (cause) {
      if (createdId) {
        toast.error("任务已创建，后续设置未确认。请在任务详情中核对协作和启动状态，无需重新创建。");
        onCreated(createdId);
        onClose();
        return;
      }
      setError(`创建失败：${ipcErrorMessage(cause)}。请检查配置后重试，你的输入仍在。`);
    } finally {
      setSubmitting(false);
    }
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    void submit();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLFormElement>): void => {
    if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
      event.preventDefault();
      void submit();
    }
  };

  const { candidates: reviewerCandidates, selectedId: resolvedReviewerPartnerId } = reviewerOptions(partners, executorId, reviewerPartnerId);

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next && !submitting) onClose(); }}>
      <DialogContent className="overflow-hidden p-0 sm:max-w-[540px]">
        <DialogHeader className="border-b border-border/70 px-5 py-3">
          <DialogTitle className="text-[13px] font-medium text-muted-foreground">新建任务</DialogTitle>
        </DialogHeader>

        <form onSubmit={handleSubmit} onKeyDown={handleKeyDown} className="flex flex-col">
          <DialogBody className="space-y-3.5 px-5 py-4">
            <input
              id="create-task-title"
              aria-label="新任务标题"
              required
              autoFocus
              type="text"
              value={title}
              disabled={submitting}
              onChange={(event) => { setTitle(event.target.value); if (error) setError(null); }}
              placeholder="任务标题"
              className="w-full bg-transparent text-[17px] font-semibold tracking-tight text-foreground placeholder:text-muted-foreground/60 focus:outline-none"
            />

            <textarea
              id="create-task-desc"
              aria-label="新任务说明"
              rows={3}
              value={description}
              disabled={submitting}
              onChange={(event) => setDescription(event.target.value)}
              placeholder="补充目标、背景或具体要求（可选）…"
              className="w-full resize-none bg-transparent text-[13px] leading-relaxed text-foreground/90 placeholder:text-muted-foreground/55 focus:outline-none"
            />

            {/* 1-click Priority segmented bar + Jinn Radix Goal Select */}
            <div className="flex flex-wrap items-center gap-2.5 pt-1">
              <PrioritySegmented
                compact
                value={priority}
                disabled={submitting}
                ariaLabel="新任务优先级"
                onChange={(next) => { if (next !== null) setPriority(next); }}
              />

              {goals.length > 0 && (
                <Select
                  value={goalId || NO_GOAL_VALUE}
                  disabled={submitting}
                  onValueChange={(next) => setGoalId(next === NO_GOAL_VALUE ? "" : next)}
                >
                  <SelectTrigger size="sm" aria-label="新任务所属目标" className="h-8 max-w-[220px] rounded-full border-0 bg-surface-recessed px-3 text-xs shadow-none">
                    <SelectValue placeholder="不关联目标" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={NO_GOAL_VALUE} className="text-xs">不关联目标</SelectItem>
                    {goals.map((goal) => (
                      <SelectItem key={goal.id} value={goal.id} className="text-xs">{goal.title}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              )}

              <div className="inline-flex items-center gap-1.5">
                <span className="shrink-0 text-[11px] text-muted-foreground">截止</span>
                <DatePicker
                  variant="pill"
                  aria-label="新任务截止日期"
                  placeholder="无截止日"
                  value={dueDate}
                  disabled={submitting}
                  onChange={setDueDate}
                />
              </div>
            </div>

            {/* Execution trigger mode: backlog / immediate / scheduled (semantic cron) / wait for dependencies */}
            <div className="space-y-2">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-[11px] text-muted-foreground">触发方式</span>
                <div role="radiogroup" aria-label="任务触发方式" className="inline-flex h-8 items-center rounded-full bg-surface-recessed p-1">
                  {START_MODE_OPTIONS.map((opt) => {
                    const active = startMode === opt.value;
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        role="radio"
                        aria-checked={active}
                        disabled={submitting}
                        onClick={() => {
                          setStartMode(opt.value);
                          if (error) setError(null);
                        }}
                        className={cn(
                          "h-full rounded-full px-2.5 text-xs transition-all",
                          active ? "bg-background font-medium text-foreground shadow-2xs" : "text-muted-foreground hover:text-foreground",
                        )}
                      >
                        {opt.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              {startMode === "scheduled" && (
                <TaskSchedulePicker value={schedule} disabled={submitting} onChange={setSchedule} />
              )}

              {startMode === "on_dependencies" && (
                <div className="space-y-1.5 rounded-xl border border-border/80 bg-surface-recessed/40 p-3">
                  <p className="text-[11px] text-muted-foreground">
                    所选前置任务全部完成后，自动唤醒并携带前置产出接力执行；未选依赖的任务默认可并行。
                  </p>
                  <TaskDependencyPicker
                    selectedIds={dependsOnIds}
                    disabled={submitting}
                    onChange={(next) => {
                      setDependsOnIds(next);
                      if (error) setError(null);
                    }}
                  />
                </div>
              )}
            </div>

            {/* Optional external partner collaboration toggle (Jinn Switch) */}
            <div className="space-y-3 rounded-xl border border-border/80 bg-surface-recessed/40 px-3.5 py-2.5">
              <div className="flex items-center justify-between gap-2">
                <label htmlFor="create-task-collab-switch" className="flex cursor-pointer items-center gap-2 text-xs font-medium text-foreground/90">
                  <Users className="size-3.5 text-muted-foreground" />
                  <span>安排外部伙伴协作（可选）</span>
                </label>
                <Switch
                  id="create-task-collab-switch"
                  size="sm"
                  aria-label="安排外部伙伴协作"
                  checked={withCollab}
                  disabled={submitting}
                  onCheckedChange={setWithCollab}
                />
              </div>

              {withCollab && (
                <div className="space-y-3 border-t border-border/70 pt-3 text-xs">
                  {partnersLoading ? (
                    <p className="text-[11px] text-muted-foreground">正在读取可用伙伴…</p>
                  ) : partnersError ? (
                    <p role="alert" className="text-[11px] text-warning">{partnersError}</p>
                  ) : partners.length === 0 ? (
                    <p className="text-[11px] text-warning">当前没有已启用的执行伙伴；可先创建普通任务，或在伙伴页启用后再安排。</p>
                  ) : (
                    <>
                      <div className="space-y-1.5">
                        <div className="text-[11px] text-muted-foreground">执行伙伴</div>
                        <PartnerPicker
                          partners={partners}
                          value={executorId}
                          disabled={submitting}
                          ariaLabel="新任务执行伙伴"
                          onChange={setExecutorId}
                        />
                      </div>

                      <div className="space-y-1.5">
                        <div className="text-[11px] text-muted-foreground">验收方式</div>
                        <ReviewerModeSegmented
                          value={reviewerMode}
                          partnerDisabled={reviewerCandidates.length === 0}
                          disabled={submitting}
                          ariaLabel="新任务验收方式"
                          onChange={setReviewerMode}
                        />
                      </div>

                      {reviewerMode === "partner" && reviewerCandidates.length > 0 && (
                        <div className="space-y-1.5">
                          <div className="text-[11px] text-muted-foreground">验收伙伴</div>
                          <PartnerPicker
                            partners={reviewerCandidates}
                            value={resolvedReviewerPartnerId}
                            disabled={submitting}
                            ariaLabel="新任务验收伙伴"
                            onChange={setReviewerPartnerId}
                          />
                        </div>
                      )}

                      <textarea
                        aria-label="新任务验收标准"
                        rows={2}
                        value={criteriaText}
                        disabled={submitting}
                        onChange={(event) => setCriteriaText(event.target.value)}
                        placeholder="验收标准（每行一条，可选；留空可随时补充）"
                        className="w-full resize-none rounded-lg border border-border/70 bg-background/80 px-2.5 py-1.5 text-xs text-foreground placeholder:text-muted-foreground/60 focus:border-primary/50 focus:outline-none"
                      />

                      <div className="flex items-center justify-between gap-2">
                        <label htmlFor="create-task-start-switch" className="cursor-pointer text-xs text-muted-foreground">
                          创建后立即启动协作
                        </label>
                        <Switch
                          id="create-task-start-switch"
                          size="sm"
                          aria-label="创建后立即启动协作"
                          checked={startMode === "immediate" || (startMode === "manual" && startNow)}
                          disabled={submitting || startMode !== "manual"}
                          onCheckedChange={setStartNow}
                        />
                      </div>
                    </>
                  )}
                </div>
              )}
            </div>

            {error && <p role="alert" className="text-xs text-warning">{error}</p>}
          </DialogBody>

          <DialogFooter className="flex items-center justify-between border-t border-border/70 bg-surface-recessed/35 px-5 py-3">
            <span className="text-[11px] text-muted-foreground">⌘↵ 创建</span>
            <div className="flex items-center gap-2">
              <Button type="button" size="sm" variant="ghost" disabled={submitting} onClick={onClose}>取消</Button>
              <Button type="submit" size="sm" variant="default" disabled={submitting || !title.trim() || (withCollab && partners.length === 0)}>
                {submitting ? "正在创建…" : startMode === "immediate" ? "创建并立即执行" : "创建任务"}
              </Button>
            </div>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
