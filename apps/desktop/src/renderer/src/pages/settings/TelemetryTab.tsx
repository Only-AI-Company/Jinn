import type { ReactElement } from "react";
import type { TelemetryGroupSummary, TelemetrySummary } from "@shared/ipc";
import { ErrorBanner } from "@/components/domains/ErrorBanner";
import { ActionAuditsSection } from "./ActionAuditsSection";
import { BudgetConfigCard } from "./BudgetConfigCard";
import { OperationsHealthSection } from "./OperationsHealthSection";
import { RunHistorySection } from "./RunHistorySection";
import type { InboxSourceStatus } from "@shared/hostBridge";
import type { McpServerView } from "@shared/mcpPresets";
import { formatCostUsd } from "@shared/runFormat";

interface TelemetryTabProps {
  readonly telemetry: TelemetrySummary | null;
  readonly loading?: boolean;
  readonly error?: string | null;
  readonly stale?: boolean;
  readonly onRetry?: () => void;
  readonly inboxSources: readonly InboxSourceStatus[];
  readonly mcpServers: readonly McpServerView[];
}

/** Telemetry tab content: run statistics, estimated costs, budget guardrails, recent runs, and outward audits. */
export function TelemetryTab({ telemetry, loading = false, error = null, stale = false, onRetry, inboxSources, mcpServers }: TelemetryTabProps): ReactElement {
  const weekCost = telemetry?.weekCostUsd ?? 0;
  const todayCost = telemetry?.todayCostUsd ?? 0;
  return (
    <>
      {error && (
        <ErrorBanner
          whatHappened={stale && telemetry ? `刷新运行统计失败，下面仍是上次成功读取的数据：${error}` : `读取运行统计失败：${error}`}
          whatToDo="点击重试；外发记录区域独立读取，不受统计失败影响。"
          whatIsSafe="历史运行数据仍保存在本地数据库，没有被改动；外发核验状态独立保留。"
          onRetry={onRetry}
        />
      )}
      {loading && !telemetry ? (
        <p className="rounded-2xl bg-surface-recessed/65 py-10 text-center text-xs text-muted-foreground">正在读取运行统计…</p>
      ) : telemetry ? (
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
            {[
              { label: "累计执行次数", value: String(telemetry?.totalRuns ?? 0), sub: null },
              {
                label: "本周成本（估算）",
                value: formatCostUsd(weekCost),
                sub: weekCost > 0 ? `今日 ${formatCostUsd(todayCost)}` : "未配置价格或无消耗",
              },
              {
                label: "工具错误率 (目标 ≤5%)",
                value: `${((telemetry?.toolErrorRate ?? 0) * 100).toFixed(1)}%`,
                sub: telemetry
                  ? `被阻止 ${telemetry.totalBlockedToolCalls} 次 · 你拒绝 ${telemetry.totalRejectedToolCalls} 次`
                  : null,
              },
              {
                label: "失败率 (目标 ≤5%)",
                value: `${((telemetry?.runFailureRate ?? 0) * 100).toFixed(1)}%`,
                sub: null,
              },
              {
                label: "上下文中位数",
                value: `${telemetry?.medianStartContextTokens ?? 0} tok`,
                sub: null,
              },
            ].map((stat) => (
              <div key={stat.label} className="rounded-2xl bg-surface-recessed/70 p-4">
                <div className="text-[11px] text-muted-foreground">{stat.label}</div>
                <div className="mt-1 text-[20px] font-semibold tracking-tight tabular-nums">{stat.value}</div>
                {stat.sub && <div className="mt-0.5 text-[11px] text-muted-foreground">{stat.sub}</div>}
              </div>
            ))}
        </div>
      ) : null}

      <OperationsHealthSection inboxSources={inboxSources} mcpServers={mcpServers} />

      {telemetry && (
        <div className="grid gap-3 lg:grid-cols-2">
          <TelemetryGroupTable title="目标执行" rows={telemetry.goalSummaries} />
          <TelemetryGroupTable title="定时任务执行" rows={telemetry.rhythmSummaries} />
        </div>
      )}

      <BudgetConfigCard />

      <RunHistorySection />

      <ActionAuditsSection />
    </>
  );
}

function TelemetryGroupTable({ title, rows }: { readonly title: string; readonly rows: readonly TelemetryGroupSummary[] }): ReactElement {
  return (
    <section className="rounded-2xl bg-surface-recessed/70 p-4">
      <h3 className="text-[13px] font-semibold">{title}</h3>
      <p className="mt-0.5 text-[11px] text-muted-foreground">按真实运行记录聚合，不包含仍在运行的记录。</p>
      {rows.length === 0 ? (
        <p className="py-6 text-center text-xs text-muted-foreground">暂无关联记录。</p>
      ) : (
        <div className="mt-3 space-y-2">
          {rows.map((row) => (
            <div key={row.id} className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-1 text-xs">
              <span className="truncate font-medium">{row.label}</span>
              <span className="tabular-nums">{(row.successRate * 100).toFixed(1)}% 成功</span>
              <span className="text-[11px] text-muted-foreground">{row.runs} 次 · {row.totalTokens.toLocaleString()} tok</span>
              <span className="text-[11px] text-muted-foreground">${row.costUsd.toFixed(4)}</span>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
