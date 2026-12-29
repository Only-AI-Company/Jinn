/**
 * Holds every outward action until the last sitting's records are known to be settled: the app does
 * not let one go out before it knows what became of the ones it was doing when it last quit. A check
 * that fails keeps them held — each is then refused with why, and nothing is sent.
 *
 * Kept apart from the approvals so the evaluator can ask the same question for an action that takes
 * no card: one the person allowed beforehand (a task's mandate, a tool said to be always fine).
 */
export class OutwardHold {
  private ready: Promise<void> = Promise.resolve();

  /** Holds until `ready` resolves; one that rejects holds for good. */
  until(ready: Promise<void>): void {
    this.ready = ready;
  }

  /** Whether an outward action may go out now. */
  async held(): Promise<boolean> {
    return !(await this.ready.then(() => true, () => false));
  }
}
