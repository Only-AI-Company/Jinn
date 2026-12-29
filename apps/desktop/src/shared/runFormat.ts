import type { RunTelemetryRecord } from "@shared/domain";

/** Who or what started a run, in the person's words. */
export function formatTrigger(source: RunTelemetryRecord["triggerSource"]): string {
  switch (source) {
    case "user":
      return "你";
    case "rhythm":
      return "定时任务";
    case "inbox":
      return "收件箱";
    case "worker_callback":
      return "伙伴回报";
    case "partner_job":
      return "伙伴任务";
    default:
      return source;
  }
}

export function formatDuration(ms: number): string {
  if (ms < 1_000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1_000).toFixed(1)} 秒`;
  return `${Math.floor(ms / 60_000)} 分 ${Math.round((ms % 60_000) / 1_000)} 秒`;
}

export function formatCostUsd(cost?: number): string {
  if (typeof cost !== "number" || !Number.isFinite(cost) || cost <= 0) return "—";
  return `$${cost.toFixed(4)}`;
}

/** A run with tokens but no price shows that the price is unknown, not that it was free. */
export function formatRunCost(run: RunTelemetryRecord): { readonly text: string; readonly title: string } {
  if (typeof run.costUsd === "number" && Number.isFinite(run.costUsd) && run.costUsd > 0) {
    return { text: formatCostUsd(run.costUsd), title: "按模型配置单价估算" };
  }
  if (run.totalInputTokens + run.totalOutputTokens > 0) {
    return { text: "价格未知", title: "这次运行有 token 消耗，但模型没有配置价格；不是免费。" };
  }
  return { text: "—", title: "没有 token 消耗，或模型没有配置价格。" };
}
