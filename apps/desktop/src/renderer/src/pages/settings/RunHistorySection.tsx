import { RefreshCw } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type ReactElement } from "react";
import type { RunTelemetryRecord, TelemetryRunFilter } from "@shared/domain";
import { formatResourceRef } from "@shared/resourceRefs";
import { ErrorBanner } from "@/components/domains/ErrorBanner";
import { ResourceChip } from "@/components/domains/ResourceChip";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { formatDateTime } from "@/lib/datetime";
import { formatTelemetryStatus } from "@/lib/labels";
import { getJinnApi } from "@/lib/bridge";
import { formatDuration, formatRunCost, formatTrigger } from "@shared/runFormat";

interface RunPageState {
  readonly runs: readonly RunTelemetryRecord[];
  readonly total: number;
  readonly nextCursor: string | null;
  readonly hasMore: boolean;
  readonly loading: boolean;
  readonly loadingMore: boolean;
  readonly loaded: boolean;
  readonly error: string | null;
  readonly stale: boolean;
}

const INITIAL: RunPageState = {
  runs: [],
  total: 0,
  nextCursor: null,
  hasMore: false,
  loading: true,
  loadingMore: false,
  loaded: false,
  error: null,
  stale: false,
};

const FILTERS: ReadonlyArray<{ readonly value: TelemetryRunFilter; readonly label: string }> = [
  { value: "all", label: "全部" },
  { value: "failed", label: "失败" },
  { value: "blocked", label: "有被阻止的调用" },
];

function emptyText(filter: TelemetryRunFilter): string {
  if (filter === "failed") return "没有失败的运行记录。";
  if (filter === "blocked") return "没有被阻止工具调用的运行记录。";
  return "暂无真实运行记录；发起第一次对话后这里会按真实运行持续统计。";
}

/**
 * The complete run history. It reads on its own: a statistics failure above does not erase it,
 * and this section's failure keeps the last successful page and says it is stale.
 */
export function RunHistorySection(): ReactElement {
  const [filter, setFilter] = useState<TelemetryRunFilter>("all");
  const [state, setState] = useState<RunPageState>(INITIAL);
  const reading = useRef(0);

  const load = useCallback(async (options: { readonly reset: boolean; readonly filter: TelemetryRunFilter; readonly cursor?: string | null }): Promise<void> => {
    const api = getJinnApi();
    if (!api) {
      setState((prev) => ({ ...prev, loading: false, error: "桌面服务暂不可用。", stale: prev.loaded }));
      return;
    }
    const mine = ++reading.current;
    const activeFilter = options.filter;
    if (options.reset) setState((prev) => ({ ...prev, loading: true }));
    else setState((prev) => ({ ...prev, loadingMore: true }));
    try {
      const page = await api.settings.pageRunTelemetry({
        filter: activeFilter,
        limit: 20,
        cursor: options.reset ? null : (options.cursor ?? null),
      });
      if (mine !== reading.current) return;
      setState((prev) => ({
        runs: options.reset ? page.items : [...prev.runs, ...page.items.filter((run) => !prev.runs.some((existing) => existing.id === run.id))],
        total: page.total,
        nextCursor: page.nextCursor,
        hasMore: page.hasMore,
        loading: false,
        loadingMore: false,
        loaded: true,
        error: null,
        stale: false,
      }));
    } catch (error) {
      if (mine !== reading.current) return;
      setState((prev) => ({
        ...prev,
        loading: false,
        loadingMore: false,
        error: error instanceof Error ? error.message : String(error),
        stale: prev.loaded,
      }));
    }
  }, []);

  useEffect(() => {
    void load({ reset: true, filter });
  }, [filter, load]);

  return (
    <section className="space-y-2">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h3 className="text-[13px] font-semibold">最近的运行</h3>
          <p className="text-[11px] text-muted-foreground">按真实运行记录分页；筛选在服务端完成，计数是符合条件的全量。</p>
        </div>
        <div role="group" aria-label="按结果筛选运行记录" className="inline-flex flex-wrap items-center gap-0.5 rounded-full bg-surface-recessed p-1">
          {FILTERS.map((option) => (
            <Button
              key={option.value}
              size="xs"
              variant="ghost"
              aria-pressed={filter === option.value}
              onClick={() => setFilter(option.value)}
              className={
                filter === option.value
                  ? "h-6.5 rounded-full bg-background px-2.5 text-[11.5px] font-medium text-foreground shadow-2xs hover:bg-background"
                  : "h-6.5 rounded-full px-2.5 text-[11.5px] text-muted-foreground hover:text-foreground"
              }
            >
              {option.label}
            </Button>
          ))}
        </div>
      </div>

      {state.error && (
        <ErrorBanner
          whatHappened={state.stale ? `刷新运行记录失败，下面是上次成功读取的记录：${state.error}` : `读取运行记录失败：${state.error}`}
          whatToDo="点击重试重新读取；运行统计卡片与外发记录各有自己的读取，不受这次失败影响。"
          whatIsSafe="历史运行记录仍保存在本地数据库，没有被改动；筛选与已加载内容仍在。"
          onRetry={() => void load({ reset: true, filter })}
        />
      )}

      {state.loading && !state.loaded ? (
        <p className="rounded-2xl bg-surface-recessed/65 py-10 text-center text-xs text-muted-foreground">正在读取运行记录…</p>
      ) : state.loaded && state.runs.length === 0 && !state.error ? (
        <p className="rounded-2xl bg-surface-recessed/65 py-10 text-center text-xs text-muted-foreground">{emptyText(filter)}</p>
      ) : state.loaded ? (
        <>
          <div data-horizontal-scroll="run-history" className="overflow-x-auto rounded-2xl bg-surface-recessed/70 p-2">
            <table className="w-full text-left text-xs">
              <thead className="text-[11px] text-muted-foreground">
                <tr>
                  <th className="px-3 py-2">时间</th>
                  <th className="px-3 py-2">来源</th>
                  <th className="px-3 py-2">模型</th>
                  <th className="px-3 py-2 whitespace-nowrap">上下文</th>
                  <th className="px-3 py-2 whitespace-nowrap">工具（错/总）</th>
                  <th className="px-3 py-2 whitespace-nowrap">估算成本</th>
                  <th className="px-3 py-2">耗时</th>
                  <th className="px-3 py-2">结果</th>
                </tr>
              </thead>
              <tbody>
                {state.runs.map((run) => {
                  const cost = formatRunCost(run);
                  return (
                    <tr key={run.id} data-telemetry-run={run.id} className="border-b border-border last:border-0 hover:bg-list-row-hover">
                      <td className="px-3 py-2 whitespace-nowrap text-muted-foreground">{formatDateTime(run.createdAt)}</td>
                      <td className="px-3 py-2">
                        <div className="flex w-40 min-w-0 flex-wrap items-center gap-1">
                          <span>{formatTrigger(run.triggerSource)}</span>
                          {run.threadId && <ResourceChip ref={formatResourceRef({ kind: "thread", target: run.threadId })} />}
                          {run.rhythmId && <ResourceChip ref={formatResourceRef({ kind: "rhythm", target: run.rhythmId })} />}
                          {run.goalId && <ResourceChip ref={formatResourceRef({ kind: "goal", target: run.goalId })} />}
                        </div>
                      </td>
                      <td className="max-w-[130px] px-3 py-2 font-mono text-[11px] break-words">{run.modelId}</td>
                      <td className="px-3 py-2 whitespace-nowrap">{run.startContextTokens}</td>
                      <td className="px-3 py-2 whitespace-nowrap">
                        {run.toolErrors} / {run.toolCalls}
                        <div className="text-[10px] text-muted-foreground">阻止 {run.blockedToolCalls} · 拒绝 {run.rejectedToolCalls}</div>
                      </td>
                      <td className="px-3 py-2 whitespace-nowrap tabular-nums text-muted-foreground" title={cost.title}>{cost.text}</td>
                      <td className="px-3 py-2 whitespace-nowrap tabular-nums">{formatDuration(run.durationMs)}</td>
                      <td className="px-3 py-2">
                        <Badge variant={run.status === "completed" ? "success" : run.status === "failed" ? "danger" : "warning"} className="whitespace-nowrap">
                          {formatTelemetryStatus(run.status)}
                        </Badge>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground">
            <span>
              已加载 {state.runs.length} / 共 {state.total} 次运行
              <span className="ml-2 lg:hidden">窄窗口可左右滚动表格查看全部列。</span>
            </span>
            {state.hasMore && (
              <Button size="xs" variant="secondary" disabled={state.loadingMore} onClick={() => void load({ reset: false, filter, cursor: state.nextCursor })}>
                <RefreshCw className={state.loadingMore ? "size-3 animate-spin" : "size-3"} />
                {state.loadingMore ? "正在读取…" : "加载更早的运行"}
              </Button>
            )}
          </div>
        </>
      ) : null}
    </section>
  );
}
