import { interruptedRhythmsNotice } from "./desktopIntegration";

/** Generic fallback written when an interrupted run had no recorded step; not shown as a "stopped at" hint. */
export const INTERRUPTED_RUN_FALLBACK_SUMMARY = "上次应用在运行未结算时退出，已标记为中断。";

export interface InterruptedRunRef {
  readonly runId: string;
  readonly threadId: string;
  readonly lastStepSummary: string | null;
}

/**
 * One check made as the app starts, on what the last run left behind. `ok: false` means the check
 * could not be finished: then whatever depends on it stays closed, since an unknown state is not
 * the same as a clean one.
 */
export type StartupCheck =
  | { readonly ok: true; readonly count: number; readonly interruptedRuns?: readonly InterruptedRunRef[] }
  | { readonly ok: false; readonly reason: string };

/** A check that cannot throw: its failure is its result, and is in the log with what was being checked. */
export function settledCheck(label: string, work: Promise<number>): Promise<StartupCheck> {
  return work.then(
    (count) => ({ ok: true, count }),
    (err: unknown) => {
      console.warn(`[Jinn Startup] ${label} could not be checked: ${String(err)}`);
      return { ok: false, reason: String(err) };
    },
  );
}

export interface RecoveryNotice {
  readonly title: string;
  readonly body: string;
  readonly action: "open-data-dir" | "continue-thread" | "open-telemetry" | "open-goals" | null;
  readonly actionLabel: string | null;
  readonly threadId?: string | null;
}

/** Interrupted runs left in `running` state when the app exited unexpectedly. */
export function interruptedRunsNotice(
  count: number,
  runs?: readonly InterruptedRunRef[],
): RecoveryNotice {
  const single = count === 1 ? runs?.[0] : undefined;
  if (single?.threadId) {
    const step = single.lastStepSummary?.trim();
    const meaningfulStep = step && step !== INTERRUPTED_RUN_FALLBACK_SUMMARY ? step : null;
    return {
      title: "有 1 次运行上次异常中断",
      body: meaningfulStep ? `停在：${meaningfulStep}` : "",
      action: "continue-thread",
      actionLabel: "继续执行",
      threadId: single.threadId,
    };
  }
  return {
    title: `有 ${count} 次运行上次异常中断`,
    body: "",
    action: "open-telemetry",
    actionLabel: "查看记录",
  };
}

/** What the person is told about what the last run left behind — said once, as cards. */
export function recoveryNotices(
  outward: StartupCheck,
  rhythms: StartupCheck,
  interruptedRuns?: StartupCheck,
): readonly RecoveryNotice[] {
  const notes: RecoveryNotice[] = [];
  if (outward.ok && outward.count > 0) {
    notes.push({
      title: `有 ${outward.count} 条对外动作的结果待核验`,
      body: "请先到目标平台核对结果",
      action: "open-telemetry",
      actionLabel: "查看记录",
    });
  }
  if (!outward.ok) {
    notes.push({
      title: "发送、提交这类对外操作暂时不能用",
      body: "外发记录核对失败，请重启重试；其余功能正常",
      action: null,
      actionLabel: null,
    });
  }
  if (rhythms.ok && rhythms.count > 0) notes.push(interruptedRhythmsNotice(rhythms.count));
  if (!rhythms.ok) {
    notes.push({
      title: "定时任务暂时没有开启",
      body: "启动核对失败，请重启重试；仍可手动触发",
      action: null,
      actionLabel: null,
    });
  }
  if (interruptedRuns?.ok && interruptedRuns.count > 0) {
    notes.push(interruptedRunsNotice(interruptedRuns.count, interruptedRuns.interruptedRuns));
  }
  return notes;
}

/** Resolves when the check says the records are settled; rejects when they could not be. */
export function whenSettled(check: Promise<StartupCheck>): Promise<void> {
  return check.then((result) => {
    if (!result.ok) throw new Error(`not settled: ${result.reason}`);
  });
}
