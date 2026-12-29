/** The stage trigger shares the workflow decision path with task ticks and job receipts. */
export class StageUnlockDrain {
  constructor(private readonly deps: { readonly reconcileWorkflow: () => Promise<void> }) {}

  drainNow(): Promise<void> {
    return this.deps.reconcileWorkflow();
  }
}

export { createStageUnlockWake } from "./stageUnlockDelivery";
export type { StageUnlockWakeRequest } from "./stageUnlockDelivery";
