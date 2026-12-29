import type { ReactElement } from "react";
import type { RhythmRecord } from "@shared/domain";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { formatDateTime } from "@/lib/datetime";

const LAST_STATUS_TEXT: Record<string, string> = {
  completed: "成功",
  failed: "失败",
  timeout: "超时",
  skipped: "跳过",
  cancelled: "已停止",
  needs_verification: "待核验",
  needs_user: "等你决定",
  no_progress: "无实质进展",
};

interface SystemTasksSectionProps {
  readonly rhythms: readonly RhythmRecord[];
  readonly runningIds: readonly string[];
  readonly onOpenSource: (sourceId: string) => void;
  readonly onToggle: (rhythm: RhythmRecord, enabled: boolean) => void;
  readonly onDelete: (rhythm: RhythmRecord) => void;
  /** Re-creates a damaged plan from its source's key, in the off state. */
  readonly onRepair: (rhythm: RhythmRecord) => void;
}

/**
 * The host's own action rhythms. They are read-only here: the interval is edited on the inbox
 * source card, and a row whose action could not be parsed is shown, not run.
 */
export function SystemTasksSection({
  rhythms,
  runningIds,
  onOpenSource,
  onToggle,
  onDelete,
  onRepair,
}: SystemTasksSectionProps): ReactElement {
  return (
    <section className="space-y-3">
      <div>
        <h2 className="text-[13px] font-semibold">系统任务 ({rhythms.length})</h2>
        <p className="text-[11px] text-muted-foreground">
          自动同步由宿主直接执行，不创建对话、不调用模型。间隔在收件箱的来源卡片上修改。
        </p>
      </div>
      {rhythms.length === 0 ? (
        <p className="rounded-2xl bg-surface-recessed/65 py-8 text-center text-xs text-muted-foreground">
          还没有系统任务。到收件箱的来源卡片开启自动同步。
        </p>
      ) : (
        <div className="space-y-2.5">
          {rhythms.map((rhythm) => {
            const invalid = !rhythm.action;
            const intervalLabel = rhythm.action ? `每 ${rhythm.action.intervalMinutes} 分钟` : "配置无法识别";
            return (
              <div
                key={rhythm.id}
                data-resource-ref={`rhythm:${rhythm.id}`}
                className="flex flex-wrap items-center justify-between gap-2 rounded-2xl bg-surface-recessed/70 px-4 py-3.5"
              >
                <div className="min-w-0 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-[13px] font-medium">{rhythm.title}</span>
                    <span className="text-[11px] text-muted-foreground">{intervalLabel}</span>
                    {!rhythm.enabled && (
                      <span className="text-[11px] text-muted-foreground">
                        {rhythm.consecutiveFailures >= 3 ? "已暂停" : "已关闭"}
                      </span>
                    )}
                    {runningIds.includes(rhythm.id) && (
                      <span className="text-[11px] text-muted-foreground">运行中</span>
                    )}
                  </div>
                  <div className="text-[11px] text-muted-foreground">
                    {rhythm.enabled && rhythm.nextRunAt ? `下次 ${formatDateTime(rhythm.nextRunAt)}` : "不自动运行"}
                    {rhythm.lastStatus ? ` · 上次${LAST_STATUS_TEXT[rhythm.lastStatus] ?? rhythm.lastStatus}` : ""}
                    {rhythm.consecutiveFailures > 0 ? ` · 连续失败 ${rhythm.consecutiveFailures} 次` : ""}
                  </div>
                  {rhythm.lastError && <div className="text-[11px] text-destructive">{rhythm.lastError}</div>}
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  {rhythm.action && (
                    <Button
                      size="xs"
                      variant="ghost"
                      className="rounded-full text-muted-foreground hover:bg-background/80 hover:text-foreground"
                      onClick={() => onOpenSource(rhythm.action!.sourceId)}
                    >
                      查看来源
                    </Button>
                  )}
                  {!invalid && (
                    <Switch
                      checked={rhythm.enabled}
                      aria-label={`启停系统任务 ${rhythm.title}`}
                      onCheckedChange={(checked) => onToggle(rhythm, checked)}
                    />
                  )}
                  {invalid && (
                    <Button
                      size="xs"
                      variant="secondary"
                      className="rounded-full"
                      aria-label={`修复系统任务 ${rhythm.title}`}
                      onClick={() => onRepair(rhythm)}
                    >
                      修复
                    </Button>
                  )}
                  <Button
                    size="xs"
                    variant="ghost"
                    className="rounded-full text-muted-foreground hover:bg-destructive/15 hover:text-destructive"
                    aria-label={`删除系统任务 ${rhythm.title}`}
                    onClick={() => onDelete(rhythm)}
                  >
                    删除
                  </Button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
