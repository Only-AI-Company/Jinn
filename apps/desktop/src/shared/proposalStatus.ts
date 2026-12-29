import type { ActionProposalRecord, ProposalStatus } from "./domain";

/**
 * How a proposal's status is said to a person. In words they would use themselves: the names the
 * store keeps (`stale`, `executing`) are not shown anywhere. The state is "等你决定", as the rest
 * of the app says it — the person may approve, refuse or send it back; "批准" names only the act.
 */
export const PROPOSAL_STATUS_LABELS: Readonly<Record<ProposalStatus, string>> = {
  pending: "等你决定",
  approved: "已批准，准备执行",
  executing: "正在执行",
  executed: "已执行",
  denied: "已拒绝",
  stale: "没有执行",
  failed: "执行失败",
};

/** The statuses a person can still act on from the card. */
export const PROPOSAL_ACTIONABLE: ReadonlySet<ProposalStatus> = new Set<ProposalStatus>(["pending", "stale", "failed"]);

/** The statuses shown as open in a conversation: the step is not done with either way. */
export const PROPOSAL_OPEN: ReadonlySet<ProposalStatus> = new Set<ProposalStatus>([
  "pending",
  "approved",
  "executing",
  "stale",
  "failed",
]);

/** What the person says to a proposal, from wherever they read about it. */
export type ProposalDecision = "approved" | "denied" | "revise";

export interface ProposalApi {
  /** Every proposal still open, in any conversation: what the person is still owed. */
  listOpen(): Promise<readonly ActionProposalRecord[]>;
  /** The proposals of one conversation, newest first: those still open and those lately settled. */
  listByThread(threadId: string): Promise<readonly ActionProposalRecord[]>;
  /** Says the word on one; what comes back is the proposal as it was written. */
  decide(id: string, decision: ProposalDecision, note?: string): Promise<ActionProposalRecord>;
  /** Fires after any proposal of the app changes. */
  onChanged(listener: () => void): () => void;
}
