import type { PartnerJobStatus } from "@shared/domain";

/**
 * S1 的会话调度参数契约（spec §3.1）。它只决定执行伙伴在什么上下文里工作
 * （fresh / resume / isolated）；结果投递到哪个用户可见对话线程（threadId）是独立的投递路由问题，
 * 不混进这个枚举。以参数随派发传递给执行适配器，不设独立的 SessionProvider RPC 服务。
 */
export type SessionDirective =
  | { readonly mode: "fresh" }
  | {
      readonly mode: "resume";
      /** The previous run's session reference, as the runtime persists it (`partner_jobs.external_session_id`). */
      readonly sessionRef: string;
      readonly fallback: "fresh";
      /** 续接失败退回 fresh 时自动改发的全量上下文（完整任务目标 + 交接 + 本轮任务）。 */
      readonly freshFallbackPrompt: string;
    }
  | { readonly mode: "isolated" };

/** A terminal `partner_jobs` status: only such a job may seed an explicit `continueJobId` resume. */
const TERMINAL_JOB_STATUSES: ReadonlySet<PartnerJobStatus> = new Set([
  "completed",
  "failed",
  "cancelled",
  "needs_user",
]);

export function isTerminalJobStatus(status: PartnerJobStatus): boolean {
  return TERMINAL_JOB_STATUSES.has(status);
}

import type { NodeExecutionSnapshot } from "../storage/taskRepository";

/** The same persisted stage and dependency facts govern every dispatch. */
export function isNodeDispatchReady(snap: NodeExecutionSnapshot): boolean {
  if (snap.task.status !== "pending" || !snap.stageUnlocked || !snap.allDependenciesDone) return false;
  if (snap.task.startMode === "manual" && snap.task.triggerState !== "pending_wake") return false;
  if (!snap.card) return true;
  return snap.card.hold === "none" && snap.card.activeJobId === null &&
    (snap.card.phase === "plan" || snap.card.phase === "execute");
}
