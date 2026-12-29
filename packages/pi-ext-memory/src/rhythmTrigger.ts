// By relative path, as every built-in extension does: the package name is only known to the type
// checker and the unit tests (both map it); at run time it cannot be resolved from here, and the
// whole extension then fails to load — until 2026-12-13 a value import by package name took
// memory, goal and rhythm tools away from the real app while every gate stayed green.
import { PAUSED_AFTER_FAILURES, endedSentence, type HandTriggerOutcome, type HandTriggerSchedule } from "../../host-sdk/src/index";

/**
 * How a run asked for by hand ended, for the boss. Written for the model: where the pages say
 * "等你决定" to the person, this says the step waits for the user.
 *
 * Until 2026-12-13 it said "completed" whatever happened — a run that failed, or one that handed
 * steps back because nobody was watching, read as done. A run that ended other than well never
 * reached these words at all: it came back as a bare error, the same as a request that could not start.
 */
export function rhythmTriggerOutcome(outcome: HandTriggerOutcome): string {
  const name = `定时任务「${outcome.title}」`;
  if (outcome.kind === "refused") return `${name}这次没有启动：${outcome.reason}`;
  if (outcome.kind === "unrecorded") {
    const said = outcome.said ? endedSentence(outcome.said) : "";
    return `${name}这次没有读到结局，不要当成已经完成。${said}先核对它实际做到哪一步，再向用户如实说明。`;
  }
  // A run nobody watches hands a step that needs approval back instead of waiting for it.
  switch (outcome.status) {
    case "needs_user":
      return `${name}这次有步骤在等用户决定，没有执行；用户还没有表态。要做这一步先问用户，不要当成已经完成。${whereOf(outcome)}`;
    case "no_progress":
      return `${name}已结束，但没有可核查的实质进展。${whereOf(outcome)}请先检查当前工作状态再决定后续动作。`;
    case "failed":
    case "timeout":
      return `${name}这次没有跑成：${endedSentence(outcome.error?.trim() || "原因没有记录")}${whereOf(outcome)}${scheduleOf(outcome.schedule)}`;
    case "cancelled":
      return `${name}这次被手动停止了。${whereOf(outcome)}${scheduleOf(outcome.schedule)}`;
    case "skipped":
      return `${name}这次被跳过了，没有运行：${endedSentence(outcome.error?.trim() || "原因没有记录")}`;
    case "needs_verification":
      return `${name}这次的结果需要核对，不要当成已经完成：${endedSentence(outcome.error?.trim() || "原因没有记录")}${whereOf(outcome)}`;
    case "completed":
      return outcome.error?.trim() ? `${name}跑完了，但中途有情况：${endedSentence(outcome.error.trim())}${whereOf(outcome)}` : `${name}已完成一次执行，${whereOf(outcome)}`;
  }
}

/** Where the result is, for a run that opened a conversation. Until 2026-12-13 every run was said to have one. */
function whereOf(outcome: { readonly conversationId: string | null }): string {
  return outcome.conversationId ? "结果在它所属的对话里。" : "";
}

/**
 * Whether the rhythm runs again on its own. A rhythm that is off stays off by the person's choice
 * or the host's; until 2026-12-13 every rhythm that was off was said to have been switched off by
 * this run.
 */
function scheduleOf(schedule: HandTriggerSchedule): string {
  if (schedule === "continues") return "";
  if (schedule === "paused") return "它是暂停的，不会自动运行；要不要重新打开由用户决定。";
  return `${PAUSED_AFTER_FAILURES}；要不要重新打开由用户决定。`;
}
