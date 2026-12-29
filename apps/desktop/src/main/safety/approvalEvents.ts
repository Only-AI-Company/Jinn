import type { ApprovalRecord } from "@shared/domain";

/** What an approval finally ended as, delivered to `onApprovalFinished` listeners. */
export interface ApprovalFinishedEvent {
  readonly approval: ApprovalRecord;
  readonly note: string | null;
  readonly decidedByPerson?: boolean;
}

/**
 * A step a run nobody was watching handed back for the person. No card exists for it and nothing
 * ran; this is what is left so that it is not forgotten.
 */
export interface ApprovalParkedEvent {
  readonly threadId: string;
  readonly toolName: string;
  /** The step in words, as a card would show it — secrets already taken out. */
  readonly actionSummary: string;
  /** The call's arguments as a card shows them — secrets already taken out; what a card reads its heading from. */
  readonly payloadJson: string;
}
