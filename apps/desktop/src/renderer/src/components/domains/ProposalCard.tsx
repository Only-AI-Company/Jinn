import { CheckCircle2, Send, XCircle } from "lucide-react";
import { useEffect, type ReactElement } from "react";
import type { ActionProposalRecord } from "@shared/domain";
import type { ProposalDecision } from "@shared/proposalStatus";
import { PROPOSAL_ACTIONABLE, PROPOSAL_OPEN, PROPOSAL_STATUS_LABELS } from "@shared/proposalStatus";
import { approvalLine } from "@shared/approvalSubject";
import { approvalTitle } from "@shared/approvalSurface";
import { formatResourceRef } from "@shared/resourceRefs";
import { ApprovalSubjectBlock } from "@/components/domains/ApprovalSubject";
import { PROPOSAL_SAFETY_LINE, ProposalActions } from "@/components/domains/ProposalActions";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/cn";
import { formatToolLabel } from "@/lib/labels";
import { useAppStore } from "@/store/useAppStore";

/** How many lately settled steps a conversation keeps saying; older ones are in the record, not on screen. */
const SETTLED_SHOWN = 5;

export interface ProposalCardProps {
  readonly proposal: ActionProposalRecord;
  readonly onDecide: (decision: ProposalDecision, note?: string) => Promise<ActionProposalRecord>;
  readonly compact?: boolean;
  readonly onEditingChange?: (editing: boolean) => void;
  readonly className?: string;
}

/**
 * A step a run nobody watched handed back, as the conversation shows it: what it is, the word the
 * person may say on it, and — once it is said — what became of the step.
 */
export function ProposalCard({
  proposal,
  onDecide,
  compact = false,
  onEditingChange,
  className,
}: ProposalCardProps): ReactElement {
  const status = PROPOSAL_STATUS_LABELS[proposal.status];
  const awaiting = PROPOSAL_ACTIONABLE.has(proposal.status);
  const going = proposal.status === "approved" || proposal.status === "executing";
  // The reason a step is back before the person: why it was not taken, or how the call failed.
  const reason = awaiting && proposal.status !== "pending" ? proposal.note : null;
  return (
    <div
      role="region"
      aria-label="等你决定的操作"
      data-resource-ref={formatResourceRef({ kind: "proposal", target: proposal.id })}
      className={cn(
        "flex flex-col gap-2.5 rounded-xl border border-warning/40 bg-card shadow-raised",
        compact ? "p-3.5" : "my-2 p-4",
        className,
      )}
    >
      <div className="flex items-start gap-2">
        <Send className="mt-0.5 size-4 shrink-0 text-warning" />
        <div className="min-w-0 flex-1 space-y-0.5">
          <div className="flex flex-wrap items-center gap-2 text-[13px] font-semibold">
            <span>{approvalTitle(proposal, formatToolLabel(proposal.toolName))}</span>
            {(!compact || proposal.status !== "pending") && (
              <span className="rounded-full bg-warning/10 px-2 py-0.5 text-[11px] font-medium text-warning">{status}</span>
            )}
          </div>
          {!compact && <p className="text-[11px] text-muted-foreground">{PROPOSAL_SAFETY_LINE}</p>}
        </div>
      </div>

      <ApprovalSubjectBlock payloadJson={proposal.payloadJson} compact={compact} hideHeading={compact} />

      {reason && (
        <p className="rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-xs leading-relaxed text-warning">{reason}</p>
      )}
      {going && proposal.note && <p className="text-xs text-muted-foreground">{proposal.note}</p>}

      {awaiting && <ProposalActions proposal={proposal} onDecide={onDecide} onEditingChange={onEditingChange} />}
    </div>
  );
}

/** A step that is done with, either way: one line, no action. */
function SettledRow({ proposal }: { readonly proposal: ActionProposalRecord }): ReactElement {
  const sent = proposal.status === "executed";
  const Icon = sent ? CheckCircle2 : XCircle;
  const line = approvalLine(proposal, formatToolLabel(proposal.toolName));
  return (
    <div
      className="flex items-start gap-2 rounded-lg px-2 py-1.5 text-xs"
      data-resource-ref={formatResourceRef({ kind: "proposal", target: proposal.id })}
    >
      <Icon className={`mt-0.5 size-3.5 shrink-0 ${sent ? "text-success" : "text-muted-foreground"}`} />
      <span className="min-w-0 flex-1 truncate text-muted-foreground">
        {sent ? "已执行" : proposal.reviseRequested ? "已打回修改" : "已拒绝"} · {line}
        {proposal.reviseRequested && proposal.note ? `（${proposal.note}）` : ""}
      </span>
    </div>
  );
}

/**
 * Quiet historical one-liners for the last few settled proposals in this conversation.
 * Open proposals are handled in the bottom DecisionDeck so they never flood the timeline.
 */
export function SettledProposalList(): ReactElement | null {
  const threadProposals = useAppStore((s) => s.threadProposals);
  const settled = threadProposals.filter((proposal) => !PROPOSAL_OPEN.has(proposal.status)).slice(0, SETTLED_SHOWN);
  if (settled.length === 0) return null;
  return (
    <div className="space-y-1">
      {settled.map((proposal) => (
        <SettledRow key={proposal.id} proposal={proposal} />
      ))}
    </div>
  );
}

/**
 * The conversation's proposals: those still open as cards, and the last few settled as lines.
 * Nothing is rendered when there is nothing — an empty state here would only be narration.
 */
export function ProposalDock({ threadId }: { readonly threadId: string }): ReactElement | null {
  const threadProposals = useAppStore((s) => s.threadProposals);
  const proposalsError = useAppStore((s) => s.proposalsError);
  const loadThreadProposals = useAppStore((s) => s.loadThreadProposals);
  const decideProposal = useAppStore((s) => s.decideProposal);

  useEffect(() => {
    void loadThreadProposals(threadId);
  }, [threadId, loadThreadProposals]);

  const open = threadProposals.filter((proposal) => PROPOSAL_OPEN.has(proposal.status));
  const settled = threadProposals.filter((proposal) => !PROPOSAL_OPEN.has(proposal.status)).slice(0, SETTLED_SHOWN);
  if (open.length === 0 && settled.length === 0) {
    if (!proposalsError) return null;
    return (
      <div className="my-2 space-y-2 rounded-xl border border-destructive/40 bg-destructive/10 p-3 text-xs text-destructive">
        <p>等你决定的操作这次没能读出来：{proposalsError}</p>
        <p className="text-muted-foreground">点「重试」再读一次；你的批准和拒绝都还在，没有任何操作被发出。</p>
        <Button size="sm" variant="outline" onClick={() => void loadThreadProposals(threadId)}>
          重试
        </Button>
      </div>
    );
  }
  return (
    <div className="space-y-1">
      {open.map((proposal) => (
        <ProposalCard
          key={proposal.id}
          proposal={proposal}
          onDecide={(decision, note) => decideProposal(proposal.id, decision, note)}
        />
      ))}
      {settled.map((proposal) => (
        <SettledRow key={proposal.id} proposal={proposal} />
      ))}
    </div>
  );
}
