import { Folder } from "lucide-react";
import type { ReactElement } from "react";
import type {
  GoalCurrencyPeriod,
  GoalDurationUnit,
  GoalMetricDirection,
  GoalStatus,
} from "@shared/domain";
import { Button } from "@/components/ui/button";
import { DatePicker } from "@/components/ui/date-picker";
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { FormField, FormRow } from "@/components/ui/form-field";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { getJinnApi } from "@/lib/bridge";
import type { GoalDraft, GoalProgressKind } from "./goalDrafts";

interface GoalDialogProps {
  readonly draft: GoalDraft | null;
  readonly saving: boolean;
  readonly onChange: (next: GoalDraft) => void;
  readonly onClose: () => void;
  readonly onSave: () => void;
}

/** Create / Edit Goal Modal: focused strictly on long-term objective, measurable progress, and boundaries. */
export function GoalDialog({ draft, saving, onChange, onClose, onSave }: GoalDialogProps): ReactElement {
  return (
    <Dialog open={draft !== null} onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="flex max-h-[85vh] flex-col overflow-hidden sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle className="text-[15px] font-semibold">
            {draft?.id ? "编辑长期目标" : "新建长期目标"}
          </DialogTitle>
          <DialogDescription>
            只定义长期方向、量化进度与边界约束；具体分步拆解与协作执行请在关联任务中完成。
          </DialogDescription>
        </DialogHeader>
        {draft && (
          <>
            <DialogBody className="space-y-4">
              <FormRow columns={2}>
                <FormField label="目标标题" required>
                  <Input
                    size="sm"
                    value={draft.title}
                    onChange={(e) => onChange({ ...draft, title: e.target.value })}
                    placeholder="如：2026 年读完 24 本书 / 独立站月营收达标"
                  />
                </FormField>
                <FormField label="目标状态" asDiv>
                  <Select
                    value={draft.status}
                    onValueChange={(v) => onChange({ ...draft, status: v as GoalStatus })}
                  >
                    <SelectTrigger size="sm" aria-label="目标状态" className="w-full text-xs">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="active">推进中</SelectItem>
                      <SelectItem value="paused">已暂停</SelectItem>
                      <SelectItem value="achieved">已达成</SelectItem>
                      <SelectItem value="archived">已归档</SelectItem>
                    </SelectContent>
                  </Select>
                </FormField>
              </FormRow>

              <FormField label="目标与业务说明">
                <Textarea
                  rows={2}
                  value={draft.objective}
                  onChange={(e) => onChange({ ...draft, objective: e.target.value })}
                  placeholder="想达成什么结果、服务哪条业务或生活方向（不写具体执行步骤）"
                />
              </FormField>

              {/* Measurable progress configuration */}
              <div className="space-y-3 rounded-xl bg-surface-recessed/70 p-3.5">
                <FormRow columns={2}>
                  <FormField label="进度衡量方式" asDiv>
                    <Select
                      value={draft.progressKind}
                      onValueChange={(v) => onChange({ ...draft, progressKind: v as GoalProgressKind })}
                    >
                      <SelectTrigger size="sm" aria-label="进度衡量方式" className="w-full text-xs">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="tasks">按关联任务完成数自动汇总</SelectItem>
                        <SelectItem value="number">数量 / 指标（如：读 24 本书、10 个客户、减重到 70kg）</SelectItem>
                        <SelectItem value="currency">金额（如：月营收 ¥30,000、储蓄 $50,000）</SelectItem>
                        <SelectItem value="duration">时长（如：年度运动 200 小时、写作 100 小时）</SelectItem>
                        <SelectItem value="date">日期跨度 / 倒计时（如：90 天挑战、某日期前上线）</SelectItem>
                      </SelectContent>
                    </Select>
                  </FormField>
                  {(draft.progressKind === "currency" || draft.progressKind === "number") && (
                    <FormField label="衡量方向" asDiv>
                      <Select
                        value={draft.progressDirection}
                        onValueChange={(v) => onChange({ ...draft, progressDirection: v as GoalMetricDirection })}
                      >
                        <SelectTrigger size="sm" aria-label="衡量方向" className="w-full text-xs">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="increase">增长达标（当前 → 更高目标）</SelectItem>
                          <SelectItem value="decrease">递减达标（起点 → 更低目标）</SelectItem>
                        </SelectContent>
                      </Select>
                    </FormField>
                  )}
                </FormRow>

                {draft.progressKind === "currency" && (
                  <FormRow columns={3}>
                    <FormField label="币种">
                      <Input
                        size="sm"
                        value={draft.progressCurrency}
                        onChange={(e) => onChange({ ...draft, progressCurrency: e.target.value })}
                        placeholder="CNY / USD"
                      />
                    </FormField>
                    <FormField label="统计周期" asDiv>
                      <Select
                        value={draft.progressPeriod}
                        onValueChange={(v) => onChange({ ...draft, progressPeriod: v as GoalCurrencyPeriod })}
                      >
                        <SelectTrigger size="sm" aria-label="统计周期" className="w-full text-xs">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="total">累计</SelectItem>
                          <SelectItem value="monthly">月度</SelectItem>
                          <SelectItem value="yearly">年度</SelectItem>
                        </SelectContent>
                      </Select>
                    </FormField>
                    <FormField label="当前金额">
                      <Input
                        size="sm"
                        type="number"
                        step="any"
                        value={draft.progressCurrent}
                        onChange={(e) => onChange({ ...draft, progressCurrent: e.target.value })}
                        placeholder="0"
                      />
                    </FormField>
                    <FormField label="目标金额" required>
                      <Input
                        size="sm"
                        type="number"
                        step="any"
                        value={draft.progressTarget}
                        onChange={(e) => onChange({ ...draft, progressTarget: e.target.value })}
                        placeholder="30000"
                      />
                    </FormField>
                  </FormRow>
                )}

                {draft.progressKind === "number" && (
                  <FormRow columns={3}>
                    {draft.progressDirection === "decrease" && (
                      <FormField label="起始值" required>
                        <Input
                          size="sm"
                          type="number"
                          step="any"
                          value={draft.progressStartValue}
                          onChange={(e) => onChange({ ...draft, progressStartValue: e.target.value })}
                          placeholder="80"
                        />
                      </FormField>
                    )}
                    <FormField label="当前值">
                      <Input
                        size="sm"
                        type="number"
                        step="any"
                        value={draft.progressCurrent}
                        onChange={(e) => onChange({ ...draft, progressCurrent: e.target.value })}
                        placeholder="0"
                      />
                    </FormField>
                    <FormField label="目标值" required>
                      <Input
                        size="sm"
                        type="number"
                        step="any"
                        value={draft.progressTarget}
                        onChange={(e) => onChange({ ...draft, progressTarget: e.target.value })}
                        placeholder="24"
                      />
                    </FormField>
                    <FormField label="单位" required>
                      <Input
                        size="sm"
                        value={draft.progressUnit}
                        onChange={(e) => onChange({ ...draft, progressUnit: e.target.value })}
                        placeholder="本 / 个 / kg / 篇"
                      />
                    </FormField>
                  </FormRow>
                )}

                {draft.progressKind === "duration" && (
                  <FormRow columns={3}>
                    <FormField label="当前时长">
                      <Input
                        size="sm"
                        type="number"
                        step="any"
                        value={draft.progressCurrent}
                        onChange={(e) => onChange({ ...draft, progressCurrent: e.target.value })}
                        placeholder="0"
                      />
                    </FormField>
                    <FormField label="目标时长" required>
                      <Input
                        size="sm"
                        type="number"
                        step="any"
                        value={draft.progressTarget}
                        onChange={(e) => onChange({ ...draft, progressTarget: e.target.value })}
                        placeholder="200"
                      />
                    </FormField>
                    <FormField label="显示单位" asDiv>
                      <Select
                        value={draft.progressDurationUnit}
                        onValueChange={(v) => onChange({ ...draft, progressDurationUnit: v as GoalDurationUnit })}
                      >
                        <SelectTrigger size="sm" aria-label="显示单位" className="w-full text-xs">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="hours">小时</SelectItem>
                          <SelectItem value="minutes">分钟</SelectItem>
                          <SelectItem value="days">天</SelectItem>
                        </SelectContent>
                      </Select>
                    </FormField>
                  </FormRow>
                )}

                {draft.progressKind === "date" ? (
                  <FormRow columns={2}>
                    <FormField label="开始日期" required asDiv>
                      <DatePicker
                        size="sm"
                        aria-label="开始日期"
                        value={draft.progressStartDate}
                        onChange={(next) => onChange({ ...draft, progressStartDate: next })}
                      />
                    </FormField>
                    <FormField label="目标日期" required asDiv>
                      <DatePicker
                        size="sm"
                        aria-label="目标日期"
                        value={draft.progressTargetDate}
                        onChange={(next) => onChange({ ...draft, progressTargetDate: next })}
                      />
                    </FormField>
                  </FormRow>
                ) : (
                  <FormRow columns={2}>
                    <FormField label="开始日期（可选，用于节奏刻度）" asDiv>
                      <DatePicker
                        size="sm"
                        aria-label="开始日期"
                        value={draft.progressStartDate}
                        onChange={(next) => onChange({ ...draft, progressStartDate: next })}
                      />
                    </FormField>
                    <FormField label="截止日期（可选，用于倒计时与节奏）" asDiv>
                      <DatePicker
                        size="sm"
                        aria-label="截止日期"
                        value={draft.progressDeadline}
                        onChange={(next) => onChange({ ...draft, progressDeadline: next })}
                      />
                    </FormField>
                  </FormRow>
                )}
              </div>

              <FormRow>
                <FormField label="补充衡量说明（可选）">
                  <Input
                    size="sm"
                    value={draft.successCriteria}
                    onChange={(e) => onChange({ ...draft, successCriteria: e.target.value })}
                    placeholder="如：每本书需沉淀 1 篇读后笔记"
                  />
                </FormField>
                <FormField label="边界与约束">
                  <Input
                    size="sm"
                    value={draft.boundaries}
                    onChange={(e) => onChange({ ...draft, boundaries: e.target.value })}
                    placeholder="如：外发邮件与上线必须审批"
                  />
                </FormField>
              </FormRow>

              <FormField label="关联工作目录（可选）" asDiv>
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="surface"
                    shape="pill"
                    onClick={async () => {
                      const picked = await getJinnApi()?.settings.pickDirectory();
                      if (picked) onChange({ ...draft, workspacePath: picked });
                    }}
                  >
                    <Folder className="size-3.5 text-muted-foreground" />
                    {draft.workspacePath ? `目录：${draft.workspacePath.split("/").pop()}` : "绑定工作目录（可选）"}
                  </Button>
                  {draft.workspacePath && (
                    <Button type="button" size="xs" variant="ghost" onClick={() => onChange({ ...draft, workspacePath: null })}>
                      清除目录
                    </Button>
                  )}
                </div>
              </FormField>
            </DialogBody>
            <DialogFooter>
              <Button size="sm" variant="ghost" onClick={onClose}>
                取消
              </Button>
              <Button size="sm" variant="default" disabled={saving || !draft.title.trim()} onClick={onSave}>
                保存目标
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
