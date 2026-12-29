/**
 * Turns the app's own events into notification rows. Producers pass canonical references; this
 * file never formats a page path or a display name, and it never copies the event's content.
 */

import { approvalLine } from "@shared/approvalSubject";
import type { ActionProposalRecord } from "@shared/domain";
import type { HostToolMetadata } from "@shared/hostBridge";
import { PROPOSAL_STATUS_LABELS } from "@shared/proposalStatus";
import { formatResourceRef } from "@shared/resourceRefs";
import { staticToolLabel } from "@shared/toolLabels";
import type { InboxService } from "../domain/inboxService";
import type { SystemNotification } from "../lifecycle/desktopIntegration";
import type { PartnerManager } from "../partners/partnerManager";
import type { ApprovalService } from "../safety/approvalService";
import type { ProposalService } from "../safety/proposalService";
import { NotificationService } from "./notificationService";

export function short(text: string, max = 90): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length <= max ? clean : `${clean.slice(0, max - 1)}…`;
}

export interface NotificationProducerDeps {
  readonly filePath: string;
  readonly approvalService: ApprovalService;
  readonly partnerManager: PartnerManager;
  /** Present where runs nobody watched hand their steps to the person as proposals. */
  readonly proposalService?: ProposalService;
  /** Present when inbox sources can sync; its settled attempts become source notifications. */
  readonly inboxService?: InboxService;
  /** Says a row out of the app too; present where system notifications can be shown. */
  readonly notify?: (notification: SystemNotification) => void;
  /** What a tool is called for the person: the name it gave itself, otherwise the app's own words for it. */
  readonly toolLabel?: (toolName: string) => string;
}

/**
 * How the app names a tool, for what it says outside a page: by the name an extension gave itself
 * where it has one, otherwise by the app's own words for it. A notification is written in the main
 * process, which is why this is not the page's own `formatToolLabel`; the words for a tool without
 * a name of its own are the same file for both.
 */
export function toolLabelFrom(listMetadata: () => readonly HostToolMetadata[]): (toolName: string) => string {
  return (toolName) => listMetadata().find((tool) => tool.name === toolName)?.label ?? staticToolLabel(toolName);
}

export function wireNotificationProducers(deps: NotificationProducerDeps): NotificationService {
  const service = new NotificationService(deps.filePath);
  service.reconcile();
  const toolLabel = (toolName: string): string => deps.toolLabel?.(toolName) ?? staticToolLabel(toolName);

  // A step is named as its card names it — what it is and what it lands on — never as the tool its
  // call spelled it with its arguments as JSON (`bash: {"command":"git push origin main"}`), which
  // is what every row here said until 2026-12-14.
  deps.approvalService.onApprovalRequested((approval) => {
    const ref = formatResourceRef({ kind: "approval", target: approval.id });
    service.publish({
      groupKey: `approval:${approval.id}`,
      kind: "approval",
      source: ref,
      title: short(approvalLine(approval, toolLabel(approval.toolName))),
      detail: toolLabel(approval.toolName),
      target: { page: "chat", ref },
    });
  });

  deps.approvalService.onApprovalFinished(({ approval }) => {
    service.resolve(`approval:${approval.id}`);
  });

  // One row per conversation: a schedule that meets the same step again adds to it instead of
  // stacking rows that all lead to the same place.
  deps.approvalService.onApprovalDeferred(({ threadId, toolName, actionSummary, payloadJson }) => {
    const ref = formatResourceRef({ kind: "thread", target: threadId });
    // A step of a partner agent has no tool the app has words for (`acp:…:permission`): what that
    // agent asked to do is said instead. Until 2026-12-14 the row and the banner said only that name.
    const label = toolLabel(toolName);
    const line = short(label === toolName && actionSummary ? actionSummary : approvalLine({ toolName, payloadJson }, label));
    const row = service.publish({
      groupKey: `needs_user:${threadId}`,
      kind: "needs_user",
      source: ref,
      title: "有步骤在等你决定",
      detail: line,
      target: { page: "chat", ref },
    });
    // Said out of the app once per row: a step that joins a row already there is not news again
    // (until 2026-12-13 every parked step was said). Named as the row is, since more may join it,
    // and with what to do about it — the body alone is only what the step is.
    if (row?.count === 1) {
      deps.notify?.({ title: row.title, body: `${row.detail ?? row.title}；要它做，到这个对话里回复一句` });
    }
  });

  deps.approvalService.onActionAudit((audit) => {
    if (audit.status !== "unknown") return;
    if (audit.verification && audit.verification.outcome !== "still_unknown") {
      service.resolve(`action_unknown:${audit.id}`);
      return;
    }
    const ref = formatResourceRef({ kind: "thread", target: audit.threadId });
    service.publish({
      groupKey: `action_unknown:${audit.id}`,
      kind: "action_unknown",
      source: ref,
      title: `外发结果待核验：${toolLabel(audit.toolName)}`,
      detail: short(audit.targetSummary),
      target: { page: "chat", ref },
    });
  });

  deps.partnerManager.onJobFinished((job) => {
    if (job.status !== "failed") return;
    const ref = formatResourceRef({ kind: "job", target: job.id });
    service.publish({
      groupKey: `partner_failed:${job.id}`,
      kind: "partner_failed",
      source: ref,
      title: "伙伴任务失败",
      detail: short(job.prompt),
      target: { page: "partners", ref },
    });
  });

  deps.inboxService?.onSyncSettled((event) => {
    const ref = event.source.extensionRef ?? formatResourceRef({ kind: "extension", target: event.source.extensionId });
    if (event.skipped) return;
    if (event.error) {
      service.sourceFailed(event.source.id, ref, event.error);
      return;
    }
    if (event.result && event.result.ingestedCount > 0) {
      service.publish({
        groupKey: `source_batch:${event.source.id}`,
        kind: "source_batch",
        source: ref,
        title: `${event.source.name} 有新内容`,
        detail: `新增 ${event.result.ingestedCount} 条，去重 ${event.result.deduplicatedCount} 条`,
        count: event.result.ingestedCount,
        target: { page: "inbox", ref },
      });
    }
    service.sourceRecovered(event.source.id);
  });

  // A proposal is a step the person can let through from where they read about it. One row per
  // proposal, in the words its card uses; it goes when the step is decided, not when it is looked at.
  const proposalService = deps.proposalService;
  if (proposalService) {
    const rowOf = (proposal: ActionProposalRecord): Parameters<NotificationService["publish"]>[0] => {
      const ref = formatResourceRef({ kind: "proposal", target: proposal.id });
      const label = toolLabel(proposal.toolName);
      const line = short(approvalLine({ toolName: proposal.toolName, payloadJson: proposal.payloadJson }, label));
      return {
        groupKey: `proposal:${proposal.id}`,
        kind: "approval",
        source: ref,
        title: `${PROPOSAL_STATUS_LABELS[proposal.status]}：${line}`,
        detail: proposal.status === "pending" ? label : proposal.note ?? label,
        target: { page: "chat", ref },
      };
    };
    proposalService.onChange((proposal) => {
      const groupKey = `proposal:${proposal.id}`;
      if (proposal.status !== "pending" && proposal.status !== "stale" && proposal.status !== "failed") {
        service.resolve(groupKey);
        return;
      }
      const row = service.publish(rowOf(proposal));
      // Said out of the app once per row: a step that is told of again is not news again.
      if (row?.count === 1) {
        const waiting = proposal.status === "pending";
        deps.notify?.({
          title: waiting ? "有一步等你决定" : row.title,
          body: waiting ? `${row.title}；到通知里点一下就行` : `${row.title}${row.detail ? `；${row.detail}` : ""}`,
          threadId: proposal.threadId,
        });
      }
    });
    // What the last session left is still owed: said once, where it was left off.
    proposalService
      .listOpen()
      .then((open) => {
        for (const proposal of open) {
          if (proposal.status !== "pending" && proposal.status !== "stale" && proposal.status !== "failed") continue;
          const groupKey = `proposal:${proposal.id}`;
          const row = rowOf(proposal);
          const standing = service.unreadByGroupKey(groupKey);
          if (standing?.title === row.title && standing.detail === row.detail) continue;
          service.resolve(groupKey);
          service.publish(row);
        }
      })
      .catch((error: unknown) => {
        console.warn(`[Jinn Notifications] could not say what proposals are still open: ${String(error)}`);
      });
  }

  return service;
}
