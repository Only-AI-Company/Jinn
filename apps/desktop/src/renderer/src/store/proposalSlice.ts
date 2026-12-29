import type { StateCreator } from "zustand";
import type { ActionProposalRecord } from "@shared/domain";
import type { ProposalDecision } from "@shared/proposalStatus";
import { ipcErrorMessage } from "@/lib/ipcError";
import { getJinnApi } from "@/lib/bridge";
import type { AppState } from "./useAppStore";

export interface ProposalSlice {
  /** Every proposal still open, in any conversation: what the person is still owed. */
  readonly proposals: readonly ActionProposalRecord[];
  /** The open conversation's proposals, newest first: those still open and those lately settled. */
  readonly threadProposals: readonly ActionProposalRecord[];
  readonly proposalsError: string | null;
  loadProposals(): Promise<void>;
  loadThreadProposals(threadId: string | null): Promise<void>;
  /**
   * Says the word on one and returns the proposal as it was written. Rejects with the host's own
   * reason, which says what became of the word and what to do next.
   */
  decideProposal(id: string, decision: ProposalDecision, note?: string): Promise<ActionProposalRecord>;
  handleProposalsChanged(): Promise<void>;
}

export const createProposalSlice: StateCreator<AppState, [], [], ProposalSlice> = (set, get) => {
  // A read for a conversation the person has already left must not put that conversation's cards on screen.
  let threadReadSeq = 0;
  // A window reopened while the host still runs the interface it was started with has no step interface:
  // then there is nothing to read, and nothing to say.
  const stepsOf = () => getJinnApi()?.proposals;

  return {
    proposals: [],
    threadProposals: [],
    proposalsError: null,

    loadProposals: async () => {
      const steps = stepsOf();
      if (!steps) return;
      try {
        const proposals = await steps.listOpen();
        set({ proposals, proposalsError: null });
      } catch (err) {
        set({ proposalsError: ipcErrorMessage(err) });
      }
    },

    loadThreadProposals: async (threadId) => {
      const steps = stepsOf();
      const seq = ++threadReadSeq;
      if (!steps || !threadId) {
        set({ threadProposals: [] });
        return;
      }
      try {
        const threadProposals = await steps.listByThread(threadId);
        if (seq !== threadReadSeq) return;
        set({ threadProposals, proposalsError: null });
      } catch (err) {
        if (seq !== threadReadSeq) return;
        set({ proposalsError: ipcErrorMessage(err) });
      }
    },

    decideProposal: async (id, decision, note) => {
      const steps = stepsOf();
      if (!steps) throw new Error("没有连上应用，这句话没有送达；什么都没有执行，可以重试。");
      const settled = await steps.decide(id, decision, note);
      // The record that comes back is the truth; the host's change notice brings the rest.
      set((state) => ({
        proposals: state.proposals.map((proposal) => (proposal.id === id ? settled : proposal)),
        threadProposals: state.threadProposals.map((proposal) => (proposal.id === id ? settled : proposal)),
      }));
      return settled;
    },

    handleProposalsChanged: async () => {
      await get().loadProposals();
      await get().loadThreadProposals(get().activeThreadId);
    },
  };
};
