import { useEffect, useState, type ReactElement } from "react";
import { toast } from "sonner";
import type { ActionProposalRecord } from "@shared/domain";
import type { ProposalDecision } from "@shared/proposalStatus";
import { PROPOSAL_ACTIONABLE } from "@shared/proposalStatus";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

export const PROPOSAL_SAFETY_LINE = "你批准之前不会执行；批准后它只做这一步，并照常留下记录。";
export const PROPOSAL_REVISE_PLACEHOLDER = "要怎么改？写一句，交回给助手";

export interface ProposalActionsProps {
  readonly proposal: ActionProposalRecord;
  readonly onDecide: (decision: ProposalDecision, note?: string) => Promise<ActionProposalRecord>;
  readonly onEditingChange?: (editing: boolean) => void;
}

/**
 * The person's word on a proposal, where they read about it. Approving is not executing: it queues
 * the run that takes the step, so nothing here waits on the step itself. Turning a step down with a
 * note sends it back to be changed and offered again at once.
 */
export function ProposalActions({ proposal, onDecide, onEditingChange }: ProposalActionsProps): ReactElement | null {
  const [busy, setBusy] = useState(false);
  const [revising, setRevising] = useState(false);
  const [note, setNote] = useState("");

  useEffect(() => {
    onEditingChange?.(revising);
    return () => onEditingChange?.(false);
  }, [revising, onEditingChange]);

  if (!PROPOSAL_ACTIONABLE.has(proposal.status)) return null;

  const say = async (decision: ProposalDecision, withNote?: string): Promise<void> => {
    setBusy(true);
    try {
      const settled = await onDecide(decision, withNote);
      if (settled.status === "denied") setRevising(false);
      setNote("");
    } catch (err) {
      // The host's reason already says what became of the word and what to do next.
      toast.error(err instanceof Error ? err.message : "这句话没有生效，这一步还在；可以再试一次。");
    } finally {
      setBusy(false);
    }
  };

  // A step that was turned down for a change: the note is the change, so it is asked for first.
  if (revising) {
    const written = note.trim();
    return (
      <div className="flex flex-wrap items-center gap-2">
        <Input
          value={note}
          onChange={(e) => setNote(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && written && !busy) void say("revise", written);
            if (e.key === "Escape") setRevising(false);
          }}
          aria-label="修改意见（随「交回修改」一起交给助手）"
          placeholder={PROPOSAL_REVISE_PLACEHOLDER}
          autoFocus
          className="min-w-[220px] flex-1"
        />
        <Button size="sm" disabled={busy || !written} onClick={() => void say("revise", written)}>
          交回修改
        </Button>
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => setRevising(false)}>
          取消
        </Button>
      </div>
    );
  }

  const again = proposal.status !== "pending";
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button size="sm" variant="outline" disabled={busy} onClick={() => void say("denied")}>
        拒绝
      </Button>
      {proposal.status === "pending" && (
        <Button size="sm" variant="outline" disabled={busy} onClick={() => setRevising(true)}>
          打回修改
        </Button>
      )}
      <Button size="sm" variant="default" disabled={busy} onClick={() => void say("approved")}>
        {again ? "重新批准" : "批准"}
      </Button>
    </div>
  );
}
