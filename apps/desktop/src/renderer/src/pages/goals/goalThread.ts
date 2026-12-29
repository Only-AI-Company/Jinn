import type { GoalRecord, ThreadRecord } from "@shared/domain";

/**
 * Resolves which conversation 「进入推进对话」 opens. The threads bound to a goal (`thread.goalId`,
 * including its rhythm lanes) are the real record of where the goal is being advanced;
 * `goal.threadId` is only a denormalized pointer and may name a hollow shell a previous entry
 * created. Preference order:
 *
 * 1. Among candidates with real content (`hasMessages`), the most recently active one — that is the
 *    conversation actually advancing the goal, even when the pointer names an emptier thread.
 * 2. Otherwise the most recent candidate: the goal's own, still empty conversation is a fine place
 *    to start talking.
 * 3. `null` when nothing is bound anywhere — the caller may then create the goal's first conversation.
 *
 * Navigation never moves the goal: rebinding happens only at birth (the caller's create path) or by
 * explicit edit, never as a side effect of entering.
 */
export function resolveGoalEntryThread(goal: GoalRecord, threads: readonly ThreadRecord[]): ThreadRecord | null {
  const candidates: ThreadRecord[] = threads.filter((t) => t.goalId === goal.id && t.state !== "archived");
  const pointed = goal.threadId
    ? threads.find((t) => t.id === goal.threadId && t.state !== "archived")
    : undefined;
  if (pointed && !candidates.some((t) => t.id === pointed.id)) candidates.push(pointed);
  const recency = (a: ThreadRecord, b: ThreadRecord): number => Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
  const used = candidates.filter((t) => t.hasMessages === true).sort(recency);
  if (used.length > 0) return used[0]!;
  return [...candidates].sort(recency)[0] ?? null;
}
