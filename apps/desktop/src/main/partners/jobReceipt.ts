import type { PartnerJobRecord } from "@shared/domain";
import type { PiSessionHost } from "../pi/sessionHost";

/** What a finished job needs from its boss's conversation: told about it, and woken to check it. */
export type JobReceiptHost = Pick<PiSessionHost, "sendMessage">;

const MAX_RECEIPT_SUMMARY_CHARS = 12_000;
const MAX_TRACKED_RECEIPTS = 500;
const notifiedJobIds = new Set<string>();

function rememberNotifiedJob(jobId: string): boolean {
  if (notifiedJobIds.has(jobId)) return false;
  notifiedJobIds.add(jobId);
  if (notifiedJobIds.size > MAX_TRACKED_RECEIPTS) {
    const oldest = notifiedJobIds.values().next().value;
    if (oldest) notifiedJobIds.delete(oldest);
  }
  return true;
}

/** Clears in-process receipt dedup state (unit tests only). */
export function resetNotifiedJobReceiptsForTests(): void {
  notifiedJobIds.clear();
}

/**
 * Strict Boss-Hub: when a partner's job ends, the boss's conversation hears of it and is asked to
 * check the outcome itself. Cancelled jobs never trigger a redo callback, duplicate receipts for the
 * same job ID are suppressed, and overly long summaries preserve partial content with an explicit
 * incomplete marker (16).
 */
export function wakeBossForFinishedJob(sessionHost: JobReceiptHost, job: PartnerJobRecord, partnerName = job.partnerId): void {
  if (job.status === "cancelled") return;
  if (!rememberNotifiedJob(job.id)) return;

  const rawSummary = job.resultSummary ?? "(无摘要)";
  const truncated = rawSummary.length > MAX_RECEIPT_SUMMARY_CHARS;
  const summaryBody = truncated
    ? `${rawSummary.slice(0, MAX_RECEIPT_SUMMARY_CHARS)}\n\n[输出过长已截断，仅展示部分内容；请核查实际产物文件或完整日志，切勿直接判定已完成]`
    : rawSummary;

  const artifactsText = job.artifacts.length > 0 ? `\n改动文件：\n- ${job.artifacts.join("\n- ")}` : "";
  const receipt = [
    `伙伴：${partnerName}（${job.runtime}）`,
    `任务编号：${job.id}`,
    `工作目录：${job.cwd}`,
    `终态：${job.status}${truncated ? "（回执摘要已截断，未完整展示）" : ""}`,
    `执行摘要：\n${summaryBody}${artifactsText}`,
  ].join("\n");
  const promptSuffix = truncated
    ? "注意：伙伴回执摘要已被截断，属于未完整信息，请先核查实际改动文件或日志再向用户交代。"
    : job.status === "needs_user"
      ? "伙伴已暂停并请求用户确认或补充信息，请清晰转达伙伴的问题与当前进度，等待用户拍板，切勿谎称已完成或盲目重派。"
      : "已完成则简明交代结果与证据；若失败或需要用户决策，请说明原因与建议。";
  // Failures are not retried: the conversation still shows the job's state, and the person can ask.
  void sessionHost
    .sendMessage({
      threadId: job.parentThreadId,
      text: `伙伴 ${job.partnerId} 已结束任务（终态：${job.status}）。请作为主 Agent 独立核对产出与终态：${promptSuffix}`,
      authorLabel: `伙伴回执：${job.partnerId}`,
      untrustedBlocks: [{ source: `partner:${job.partnerId}:${job.id}`, content: receipt }],
      triggerSource: "worker_callback",
    })
    .catch(() => undefined);
}
