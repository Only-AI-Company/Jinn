import { useEffect, useState, type ReactElement } from "react";
import type { GoalRecord, RhythmSessionMode } from "@shared/domain";
import type { TaskListItem } from "@shared/taskIpc";
import { TaskSchedulePicker, isValidScheduleCron } from "@/components/domains/TaskSchedulePicker";
import { Button } from "@/components/ui/button";
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { FormField, FormRow } from "@/components/ui/form-field";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { getJinnApi } from "@/lib/bridge";
import { cn } from "@/lib/cn";
import type { RhythmDraft } from "./goalDrafts";

interface RhythmDialogProps {
  readonly draft: RhythmDraft | null;
  readonly goals: readonly GoalRecord[];
  readonly saving: boolean;
  readonly onChange: (next: RhythmDraft) => void;
  readonly onClose: () => void;
  readonly onSave: () => void;
}

type TargetKind = "task" | "goal" | "custom";

function targetKindOf(targetRef: string): TargetKind {
  if (targetRef.startsWith("task:")) return "task";
  if (targetRef.startsWith("goal:")) return "goal";
  return "custom";
}

/**
 * Pure Tick (Trigger) editor:
 * - Semantic schedule picker (`一次性 / 每小时 / 每天 / 每周 / 每月`, zero raw cron syntax).
 * - Decoupled target binding (`task:<id>` or `goal:<id>`) so work content stays in Task/Goal;
 *   legacy standalone prompt rows remain editable under "自定义".
 */
export function RhythmDialog({
  draft,
  goals,
  saving,
  onChange,
  onClose,
  onSave,
}: RhythmDialogProps): ReactElement {
  const [tasks, setTasks] = useState<readonly TaskListItem[]>([]);
  const [selectedKind, setSelectedKind] = useState<TargetKind>("task");

  useEffect(() => {
    if (!draft) return;
    if (draft.targetRef.startsWith("task:")) setSelectedKind("task");
    else if (draft.targetRef.startsWith("goal:")) setSelectedKind("goal");
    else if (draft.id && draft.prompt.trim()) setSelectedKind("custom");
    else setSelectedKind("task");
  }, [draft?.id]); // eslint-disable-line react-hooks/exhaustive-deps -- sync mode on modal open/switch

  useEffect(() => {
    if (!draft) return;
    const api = getJinnApi();
    if (!api) return;
    let alive = true;
    void api.goals
      .pageTasks({ limit: 80 })
      .then((page) => {
        if (alive) setTasks(page.items.filter((item) => item.status !== "cancelled"));
      })
      .catch(() => {
        if (alive) setTasks([]);
      });
    return () => { alive = false; };
  }, [draft !== null]); // eslint-disable-line react-hooks/exhaustive-deps -- load tasks when modal opens

  const targetKind = draft ? (draft.targetRef ? targetKindOf(draft.targetRef) : selectedKind) : "task";
  const boundTaskId = draft?.targetRef.startsWith("task:") ? draft.targetRef.slice(5) : "";
  const boundGoalId = draft?.targetRef.startsWith("goal:") ? draft.targetRef.slice(5) : "";

  const scheduleValid = Boolean(
    draft && (draft.runOnce ? Boolean(draft.runAt) : isValidScheduleCron(draft.cronExpr)),
  );

  const canSave = Boolean(
    draft &&
      draft.title.trim() &&
      scheduleValid &&
      ((targetKind === "task" && boundTaskId) ||
        (targetKind === "goal" && boundGoalId) ||
        (targetKind === "custom" && draft.prompt.trim())),
  );

  return (
    <Dialog open={draft !== null} onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="flex max-h-[85vh] flex-col overflow-hidden sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle className="text-[15px] font-semibold">
            {draft?.id ? "编辑定时触发器" : "新建定时触发器"}
          </DialogTitle>
          <DialogDescription>
            定时触发器只管何时唤醒；具体工作内容归属对应的任务或目标，休眠期间零消耗。
          </DialogDescription>
        </DialogHeader>
        {draft && (
          <>
            <DialogBody className="space-y-4">
              {/* Target binding: Task / Goal / Legacy Custom */}
              <div className="space-y-2">
                <div className="flex flex-wrap items-center gap-2.5">
                  <span className="text-xs text-muted-foreground">触发目标</span>
                  <div role="radiogroup" aria-label="触发目标类型" className="inline-flex h-8 items-center rounded-lg bg-surface-recessed p-0.5">
                    {([
                      ["task", "触发任务"],
                      ["goal", "推进目标"],
                      ["custom", "自定义内容"],
                    ] as const).map(([kind, label]) => {
                      const active = targetKind === kind;
                      return (
                        <button
                          key={kind}
                          type="button"
                          role="radio"
                          aria-checked={active}
                          onClick={() => {
                            setSelectedKind(kind);
                            if (kind === "custom") {
                              onChange({ ...draft, targetRef: "" });
                            } else if (kind === "task") {
                              const first = tasks[0];
                              onChange({
                                ...draft,
                                targetRef: first ? `task:${first.id}` : "",
                                title: draft.title.trim() || (first ? `定时触发：${first.title}` : ""),
                                prompt: "",
                              });
                            } else {
                              const firstGoal = goals[0];
                              onChange({
                                ...draft,
                                targetRef: firstGoal ? `goal:${firstGoal.id}` : "",
                                goalId: firstGoal ? firstGoal.id : "__none__",
                                title: draft.title.trim() || (firstGoal ? `定期推进：${firstGoal.title}` : ""),
                              });
                            }
                          }}
                          className={cn(
                            "h-full rounded-md px-3 text-xs transition-all",
                            active ? "bg-background font-medium text-foreground shadow-2xs" : "text-muted-foreground hover:text-foreground",
                          )}
                        >
                          {label}
                        </button>
                      );
                    })}
                  </div>
                </div>

                {targetKind === "task" && (
                  <Select
                    value={boundTaskId || "__empty__"}
                    onValueChange={(next) => {
                      if (next === "__empty__") return;
                      const picked = tasks.find((t) => t.id === next);
                      onChange({
                        ...draft,
                        targetRef: `task:${next}`,
                        goalId: picked?.goalId ?? "__none__",
                        title: draft.title.trim() ? draft.title : (picked ? `定时触发：${picked.title}` : draft.title),
                        prompt: "",
                      });
                    }}
                  >
                    <SelectTrigger size="sm" aria-label="选择要触发的任务" className="w-full text-xs">
                      <SelectValue placeholder="选择一个任务…" />
                    </SelectTrigger>
                    <SelectContent>
                      {tasks.length === 0 ? (
                        <SelectItem value="__empty__" disabled className="text-xs">暂无可选任务（请先在「任务与产物」创建任务）</SelectItem>
                      ) : (
                        tasks.map((task) => (
                          <SelectItem key={task.id} value={task.id} className="text-xs">
                            [P{task.priority}] {task.title}
                          </SelectItem>
                        ))
                      )}
                    </SelectContent>
                  </Select>
                )}

                {targetKind === "goal" && (
                  <Select
                    value={boundGoalId || "__empty__"}
                    onValueChange={(next) => {
                      if (next === "__empty__") return;
                      const picked = goals.find((g) => g.id === next);
                      onChange({
                        ...draft,
                        targetRef: `goal:${next}`,
                        goalId: next,
                        title: draft.title.trim() ? draft.title : (picked ? `定期推进：${picked.title}` : draft.title),
                      });
                    }}
                  >
                    <SelectTrigger size="sm" aria-label="选择要推进的目标" className="w-full text-xs">
                      <SelectValue placeholder="选择一个长期目标…" />
                    </SelectTrigger>
                    <SelectContent>
                      {goals.length === 0 ? (
                        <SelectItem value="__empty__" disabled className="text-xs">暂无可选目标</SelectItem>
                      ) : (
                        goals.map((goal) => (
                          <SelectItem key={goal.id} value={goal.id} className="text-xs">
                            {goal.title}
                          </SelectItem>
                        ))
                      )}
                    </SelectContent>
                  </Select>
                )}
              </div>

              <FormField label="触发器名称" required>
                <Input
                  size="sm"
                  value={draft.title}
                  onChange={(e) => onChange({ ...draft, title: e.target.value })}
                  placeholder="触发器名称（如：每周五经营复盘）"
                />
              </FormField>

              <FormField label="触发时间与频率" asDiv>
                <TaskSchedulePicker
                  value={{
                    scheduledAt: draft.runOnce ? draft.runAt : null,
                    scheduleCron: draft.runOnce ? null : (draft.cronExpr || "0 9 * * *"),
                  }}
                  disabled={saving}
                  onChange={(next) => {
                    onChange({
                      ...draft,
                      runOnce: !next.scheduleCron,
                      runAt: next.scheduleCron ? null : next.scheduledAt,
                      cronExpr: next.scheduleCron ?? "",
                    });
                  }}
                />
              </FormField>

              {targetKind === "goal" && (
                <FormField label="到点让它为这个目标做什么（可选）">
                  <Textarea
                    rows={3}
                    value={draft.prompt}
                    onChange={(e) => onChange({ ...draft, prompt: e.target.value })}
                    placeholder="留空就按默认：推进这个目标一步。写了就以你写的为准。"
                    aria-label="到点让它为这个目标做什么"
                  />
                </FormField>
              )}

              {targetKind === "custom" && (
                <FormField label="到点执行内容（建议优先把工作内容建在任务里，再绑定触发器）" required>
                  <Textarea
                    rows={3}
                    value={draft.prompt}
                    onChange={(e) => onChange({ ...draft, prompt: e.target.value })}
                    placeholder="到点自动执行什么巡检或动作…"
                  />
                </FormField>
              )}

              <FormRow columns={3}>
                <FormField label="时区（可选）">
                  <Input
                    size="sm"
                    value={draft.timezone}
                    onChange={(e) => onChange({ ...draft, timezone: e.target.value })}
                    placeholder="系统默认，如 Asia/Shanghai"
                  />
                </FormField>
                <FormField label="单次超时分钟数（可选）">
                  <Input
                    size="sm"
                    type="number"
                    min={1}
                    max={1440}
                    value={draft.timeoutMinutes}
                    onChange={(e) => onChange({ ...draft, timeoutMinutes: e.target.value })}
                    placeholder="留空不限时长"
                  />
                </FormField>
                <FormField label="对话隔离方式" asDiv>
                  <Select
                    value={draft.sessionMode}
                    onValueChange={(v) => onChange({ ...draft, sessionMode: v as RhythmSessionMode })}
                  >
                    <SelectTrigger size="sm" aria-label="对话隔离方式" className="w-full text-xs">
                      <SelectValue placeholder="选择对话隔离方式" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="dedicated">专属对话续跑</SelectItem>
                      <SelectItem value="fresh">每次全新干净上下文</SelectItem>
                      <SelectItem value="goal">复用关联目标主对话</SelectItem>
                    </SelectContent>
                  </Select>
                </FormField>
              </FormRow>
            </DialogBody>
            <DialogFooter>
              <Button size="sm" variant="ghost" onClick={onClose}>
                取消
              </Button>
              <Button
                size="sm"
                variant="default"
                disabled={saving || !canSave}
                onClick={onSave}
              >
                保存触发器
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
