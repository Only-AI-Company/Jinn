import { useEffect, useState, type ReactElement } from "react";
import {
  formatGoalReadingDelta,
  type GoalDurationUnit,
  type GoalProgressReadingInput,
  type GoalRecord,
} from "@shared/domain";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { FormField, FormRow } from "@/components/ui/form-field";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { formatDateTime } from "@/lib/datetime";

interface GoalProgressDialogProps {
  readonly goal: GoalRecord | null;
  readonly saving: boolean;
  readonly onClose: () => void;
  readonly onSubmit: (goalId: string, input: GoalProgressReadingInput) => Promise<void>;
}

/** Lightweight modal for logging a measured reading (`delta` or `set`) on a quantifiable Goal. */
export function GoalProgressDialog({ goal, saving, onClose, onSubmit }: GoalProgressDialogProps): ReactElement {
  const spec = goal?.progress?.spec;
  const [mode, setMode] = useState<"delta" | "set">("delta");
  const [amount, setAmount] = useState("");
  const [durationUnit, setDurationUnit] = useState<GoalDurationUnit>("hours");
  const [note, setNote] = useState("");
  const [localError, setLocalError] = useState<string | null>(null);

  useEffect(() => {
    if (!goal || !goal.progress) return;
    setMode("delta");
    setAmount("");
    setNote("");
    setLocalError(null);
    if (goal.progress.spec.kind === "duration") {
      setDurationUnit(goal.progress.spec.displayUnit);
    }
  }, [goal]);

  const unitLabel =
    spec?.kind === "currency"
      ? spec.currency
      : spec?.kind === "number"
        ? spec.unit
        : spec?.kind === "duration"
          ? durationUnit === "minutes"
            ? "分钟"
            : durationUnit === "hours"
              ? "小时"
              : "天"
          : "";

  const handleSave = async (): Promise<void> => {
    if (!goal) return;
    const parsed = Number(amount.trim());
    if (!amount.trim() || !Number.isFinite(parsed)) {
      setLocalError("请输入有效的数字。");
      return;
    }
    setLocalError(null);
    await onSubmit(goal.id, {
      mode,
      amount: parsed,
      ...(spec?.kind === "duration" ? { durationUnit } : {}),
      ...(note.trim() ? { note: note.trim() } : {}),
    });
  };

  const recentHistory = goal?.progress?.history ? [...goal.progress.history].reverse().slice(0, 5) : [];

  return (
    <Dialog open={goal !== null} onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="text-[15px] font-semibold">记录目标进度</DialogTitle>
          <DialogDescription>{goal?.title}</DialogDescription>
        </DialogHeader>
        {goal && spec && (
          <>
            <DialogBody className="space-y-3.5">
              <FormRow columns={spec.kind === "duration" ? 3 : 2}>
                <FormField label="记录方式" asDiv>
                  <Select value={mode} onValueChange={(v) => setMode(v as "delta" | "set")}>
                    <SelectTrigger size="sm" aria-label="记录方式" className="w-full text-xs">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="delta">增减变化量 (+/-)</SelectItem>
                      <SelectItem value="set">直接设为当前值</SelectItem>
                    </SelectContent>
                  </Select>
                </FormField>
                <FormField label={mode === "delta" ? `变化量 (${unitLabel})` : `最新当前值 (${unitLabel})`} required>
                  <Input
                    size="sm"
                    type="number"
                    step="any"
                    value={amount}
                    onChange={(e) => setAmount(e.target.value)}
                    placeholder={mode === "delta" ? "如 1 或 -5" : "如 12"}
                    autoFocus
                  />
                </FormField>
                {spec.kind === "duration" && (
                  <FormField label="时长单位" asDiv>
                    <Select value={durationUnit} onValueChange={(v) => setDurationUnit(v as GoalDurationUnit)}>
                      <SelectTrigger size="sm" aria-label="时长单位" className="w-full text-xs">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="minutes">分钟</SelectItem>
                        <SelectItem value="hours">小时</SelectItem>
                        <SelectItem value="days">天</SelectItem>
                      </SelectContent>
                    </Select>
                  </FormField>
                )}
              </FormRow>

              <FormField label="备注（可选）">
                <Input
                  size="sm"
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                  placeholder="如：读完《系统设计》 / 本周签约回款"
                />
              </FormField>

              {localError && <p className="text-xs text-destructive">{localError}</p>}

              {recentHistory.length > 0 && (
                <div className="space-y-1.5 rounded-xl bg-surface-recessed/70 p-3">
                  <div className="text-[11px] font-medium text-muted-foreground">最近记录</div>
                  <ul className="space-y-1 text-[11px]">
                    {recentHistory.map((entry, idx) => (
                      <li key={`${entry.at}-${idx}`} className="flex items-center justify-between gap-2 text-foreground/85">
                        <span className="min-w-0 truncate">
                          {entry.delta !== undefined ? (
                            <span className="font-medium tabular-nums">
                              {formatGoalReadingDelta(spec, entry.delta)}
                            </span>
                          ) : null}
                          {entry.note ? ` · ${entry.note}` : ""}
                        </span>
                        <span className="shrink-0 tabular-nums text-[10.5px] text-muted-foreground">
                          {formatDateTime(entry.at)}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </DialogBody>
            <DialogFooter>
              <Button size="sm" variant="ghost" onClick={onClose}>
                取消
              </Button>
              <Button size="sm" variant="default" disabled={saving || !amount.trim()} onClick={() => void handleSave()}>
                保存进度
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
