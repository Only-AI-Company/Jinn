import type { ApprovalGrantScope } from "@shared/hostBridge";
import { UNATTENDED_NOTE } from "@jinn/host-sdk";

/** Added to an approval's payload when the same action is still unconfirmed from an earlier run. */
const UNCONFIRMED_NOTE_FIELD = "unconfirmedNote";
export const UNCONFIRMED_NOTE =
  "这段对话里上一次同样的操作结果未知：应用在执行中途退出，没法确认有没有做成。先到目标平台核对，再决定要不要再做一次。";
export const CONFIRMED_EXECUTED_PRIOR_NOTE =
  "这段对话里上一次同样的操作已由你核验为确已执行；再做一次可能重复执行。请确认确实需要重复操作。";

export function withUnconfirmedNote(payloadJson: string, note: string = UNCONFIRMED_NOTE): string {
  try {
    const parsed: unknown = JSON.parse(payloadJson);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return JSON.stringify({ ...(parsed as Record<string, unknown>), [UNCONFIRMED_NOTE_FIELD]: note });
    }
  } catch {
    // Not an object of arguments: the note is not added, and nothing else changes.
  }
  return payloadJson;
}

const PRECHECK_NOTE_FIELD = "precheckNote";
const PRECHECK_LEVEL_FIELD = "precheckLevel";

export function withPrecheckNote(
  payloadJson: string,
  precheck: { readonly level: "ok" | "warn"; readonly note: string },
): string {
  try {
    const parsed: unknown = JSON.parse(payloadJson);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return JSON.stringify({
        ...(parsed as Record<string, unknown>),
        [PRECHECK_NOTE_FIELD]: precheck.note,
        [PRECHECK_LEVEL_FIELD]: precheck.level,
      });
    }
  } catch {
    // Not an object of arguments: leave payload untouched.
  }
  return payloadJson;
}

/** Keeps outward actions from being asked for before the last run's records are settled. */
export const OUTWARD_HELD_NOTE =
  "这次对外操作没有发起：应用启动时没能核对上次留下的外发记录，核对之前不放行对外操作。请重启应用再试；没有任何东西发出去。";

export const RUN_ENDED_NOTE = "这一轮已经结束，它请求的权限已自动作废；未执行任何操作。";
export const PARTNER_ENDED_NOTE = "伙伴任务已结束，挂起的权限请求已自动作废。";

/**
 * Told to a run nobody is watching when the step it could not take is put before the person as a
 * proposal instead of only being parked. After the not-done lead, this opening is what the
 * conversation reads a proposed step by, so the rest of the sentence may change and it may not.
 */
export const PROPOSAL_OFFERED_LEAD = "这一步已经交给本人批准（";

export function proposalOfferedNote(proposalId: string, standing: "waiting" | "approved"): string {
  const state = standing === "approved" ? "本人已经批准，它马上会执行一次" : "批准之后它会在本对话里自动执行一次";
  return `${PROPOSAL_OFFERED_LEAD}提案 ${proposalId}）。${state}，不需要你再做任何事。不要再重复发起同样的调用；把其余能自主完成的步骤做完就可以收尾，并在汇报里用一句话说明你交了什么、为什么需要本人批准。`;
}

export function proposalAlreadyExecutedNote(executedAt: string | null): string {
  return `内容完全相同的这一步已经在 ${formatMoment(executedAt)} 经本人批准执行过，这次没有执行，也没有再次提交批准。确实需要再做一次，就改动内容后重新发起，或者等本人在对话里提出。`;
}

export function proposalRefusedNote(decidedAt: string | null, note: string | null): string {
  const said = note ? `：「${note}」` : "";
  return `本人${formatMoment(decidedAt)}拒绝过内容完全相同的这一步${said}，这次没有再次提交。要再做，就按本人的意见改动后重新发起。`;
}

export function proposalApprovedNote(decidedAt: string | null): string {
  return `本人在 ${formatMoment(decidedAt)} 批准了这一步；这次运行只执行它。`;
}

/** The moment in the person's own clock, to the minute; a time that cannot be read says so rather than standing in for one. */
function formatMoment(iso: string | null): string {
  const time = iso === null ? Number.NaN : Date.parse(iso);
  if (Number.isNaN(time)) return "此前";
  return new Intl.DateTimeFormat("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(new Date(time));
}

/**
 * Told to a run nobody is watching. The model is asked to park the step in its final report and
 * carry on; no card is created and nothing is dispatched. Kept in `@jinn/host-sdk`: a package that
 * asks the host for something from inside a tool reports it with the same words.
 */
export { UNATTENDED_NOTE };

/**
 * Stored when the vault is locked and a receipt cannot be redacted. The audit row itself must
 * still land — it carries the idempotency key that blocks replay — so the secret-shaped content
 * is replaced by this safe placeholder instead of failing the whole commit.
 */
export const AUDIT_RECEIPT_UNREDACTABLE_PLACEHOLDER = JSON.stringify({
  preview: "[回执疑似包含密钥，且凭据金库处于锁定状态无法完成脱敏；原文未落盘。]",
});
export const AUDIT_SUMMARY_UNREDACTABLE_PLACEHOLDER = "[回执摘要疑似包含密钥，已省略；原文未落盘]";

export const grantKey = (scope: ApprovalGrantScope): string =>
  `${scope.profileId ?? ""}\u0000${scope.site}\u0000${scope.category}`;
