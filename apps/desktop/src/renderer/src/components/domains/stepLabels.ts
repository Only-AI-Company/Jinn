import type { ChatToolStep } from "@shared/chatStream";
import { formatToolLabel } from "@/lib/labels";

/**
 * What a step is called in its row: for one in the browser, what it did there — the boss's own words
 * for it, kept with the step when it ran — and otherwise what its tool is.
 */
export function stepLabel(step: Pick<ChatToolStep, "toolName" | "browserStep">): string {
  return step.browserStep?.what ? `浏览器 · ${step.browserStep.what}` : formatToolLabel(step.toolName);
}

/**
 * How one run's tool steps ended, for the summary row's ring. `held` are the steps the host held
 * back before they ran; `parked` are those of them that wait for the person's decision.
 */
export interface StepOutcome {
  readonly done: number;
  readonly failed: number;
  readonly interrupted: number;
  readonly held: number;
  readonly parked: number;
  readonly running: number;
  readonly total: number;
}

export function stepOutcome(steps: readonly Pick<ChatToolStep, "status" | "held">[]): StepOutcome {
  let done = 0;
  let failed = 0;
  let interrupted = 0;
  let held = 0;
  let parked = 0;
  let running = 0;
  for (const step of steps) {
    if (step.status === "done") done += 1;
    else if (step.status === "error") failed += 1;
    else if (step.status === "interrupted") interrupted += 1;
    else if (step.status === "held") {
      held += 1;
      if (step.held === "parked") parked += 1;
    } else running += 1;
  }
  return { done, failed, interrupted, held, parked, running, total: steps.length };
}
