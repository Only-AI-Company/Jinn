import type { ProposalDecision } from "@shared/proposalStatus";
import type { ProposalService } from "../safety/proposalService";
import type { TrustedIpcHandle } from "./trustedHandle";

export interface ProposalIpcDeps {
  readonly service: ProposalService;
}

export function registerProposalIpcHandlers(deps: ProposalIpcDeps, handle: TrustedIpcHandle): void {
  handle("jinn:proposals:list", (_event, threadId: string) => deps.service.listByThread(threadId));
  handle("jinn:proposals:list-open", () => deps.service.listOpen());
  handle("jinn:proposals:decide", (_event, id: string, decision: ProposalDecision, note?: string) => {
    if (decision === "approved") return deps.service.approve(id);
    return deps.service.deny(id, { revise: decision === "revise", note });
  });
}
