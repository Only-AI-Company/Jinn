import { randomUUID } from "node:crypto";
import type { GoalRecord, GoalRunOutcomeVerdict } from "@shared/domain";
import type { TurnCounters } from "../pi/promptTurn";
import type { GoalService } from "../domain/goalService";
import type { JinnRepositories } from "../storage/repositories";
import type { RhythmRunResult } from "./rhythmScheduler";

export interface GoalRunOutcomeInput {
  readonly goalId: string;
  readonly threadId: string;
  readonly startedAtIso: string;
  readonly counters: Pick<TurnCounters, "deferredToolCalls"> & Partial<Pick<TurnCounters, "writtenDeliverables">>;
  readonly repos: Pick<JinnRepositories, "getGoal" | "hasCommittedActionSince" | "hasOpenProposalSince" | "hasArtifactSince" | "listPartnerJobs">;
  readonly isPartnerWritable: (partnerId: string) => boolean;
}

export interface GoalRunOutcomeClassification {
  readonly verdict: GoalRunOutcomeVerdict;
  readonly reasons: readonly string[];
  readonly hasSubstantiveProgress: boolean;
}

/** Classifies only durable, timestamped effects attributable to this run. */
export async function classifyGoalRunOutcome(input: GoalRunOutcomeInput): Promise<GoalRunOutcomeClassification> {
  const goal: GoalRecord | null = await input.repos.getGoal(input.goalId);
  const reasons: string[] = [];
  const worldChanged = await input.repos.hasCommittedActionSince(input.threadId, input.startedAtIso) ||
    Boolean(goal?.progress && Date.parse(goal.progress.updatedAt) >= Date.parse(input.startedAtIso));
  if (worldChanged) reasons.push("本轮有已提交的外部动作或更新的量化进度。");
  const proposalQueued = input.counters.deferredToolCalls > 0 || await input.repos.hasOpenProposalSince(input.goalId, input.threadId, input.startedAtIso);
  if (proposalQueued) reasons.push("本轮提交了待处理提案。");
  const artifactBuilt = (input.counters.writtenDeliverables ?? 0) > 0 || await input.repos.hasArtifactSince(input.goalId, input.threadId, input.startedAtIso);
  const partnerJobs = await input.repos.listPartnerJobs(input.threadId);
  const writableJob = partnerJobs.some((job) => input.isPartnerWritable(job.partnerId) &&
    (job.status === "completed" || job.status === "running" || job.status === "queued") &&
    (Date.parse(job.createdAt) >= Date.parse(input.startedAtIso) || Boolean(job.finishedAt && Date.parse(job.finishedAt) >= Date.parse(input.startedAtIso))));
  if (artifactBuilt || writableJob) reasons.push(artifactBuilt ? "本轮登记了可交付产物。" : "本轮完成了可写入的伙伴执行。");
  const activeLanes = goal?.workingState?.lanes.filter((lane) => lane.status === "active") ?? [];
  const hasNewHardBlocker = goal?.workingState?.blockers.some((blocker) => blocker.severity === "hard_stop" && Date.parse(blocker.raisedAt) >= Date.parse(input.startedAtIso)) ?? false;
  const hardBlockerEscalated = hasNewHardBlocker && activeLanes.length === 0;
  if (hasNewHardBlocker && activeLanes.length > 0) {
    reasons.push(`本轮虽登记了阻塞项，但目标仍有 ${activeLanes.length} 条未受阻的 active 泳道未产生实质交付物或对外提案。`);
  } else if (hardBlockerEscalated) reasons.push("本轮登记了新的硬阻塞，且没有剩余 active 泳道可自主推进。");

  const verdict: GoalRunOutcomeVerdict = worldChanged ? "world_changed"
    : proposalQueued ? "proposal_queued"
      : artifactBuilt || writableJob ? "deliverable_built"
        : hardBlockerEscalated ? "blocker_escalated" : "no_progress";
  if (reasons.length === 0) reasons.push("本轮没有可核查的持久化推进结果。");
  return { verdict, reasons, hasSubstantiveProgress: verdict !== "no_progress" };
}

/** Collapses whitespace runs to single spaces and clips with an ellipsis; blank stays empty. */
export function compactText(raw: string | null | undefined, maxChars: number): string {
  const singleLine = (raw ?? "").replace(/\s+/gu, " ").trim();
  if (!singleLine) return "";
  return singleLine.length > maxChars ? `${singleLine.slice(0, maxChars - 1)}…` : singleLine;
}

/** The verdict summary written into the goal's working state is a bounded line, not the full log. */
const GOAL_RUN_OUTCOME_SUMMARY_MAX_CHARS = 240;

const NO_PROGRESS_WARNING = "本轮未产生实质推进（仅只读查询或内部调研，无新产物、提案或有效阻塞登记）。";

export type GoalRunOutcomeSettlementInput = GoalRunOutcomeInput & {
  /** Persists the verdict into the goal's working state; omitted where there is no goal store. */
  readonly goalService?: Pick<GoalService, "recordGoalRunOutcome">;
  /** How the run itself ended (warnings, steps waiting on the person); `summary` overrides its own. */
  readonly settled?: Omit<RhythmRunResult, "summary">;
  readonly summary?: string;
};

/**
 * Settles one goal run: classifies its durable effects, records the verdict on the goal, and renders
 * what the rhythm's own record should say — `no_progress` runs say so in their own words instead of
 * passing as quiet successes.
 */
export async function settleGoalRunOutcome(input: GoalRunOutcomeSettlementInput): Promise<RhythmRunResult | undefined> {
  const classified = await classifyGoalRunOutcome(input);
  await input.goalService?.recordGoalRunOutcome(input.goalId, {
    runId: randomUUID(),
    at: new Date().toISOString(),
    verdict: classified.verdict,
    summary: compactText(classified.reasons.join(" "), GOAL_RUN_OUTCOME_SUMMARY_MAX_CHARS),
  });
  if (classified.verdict === "no_progress") {
    return { noProgress: true, warning: NO_PROGRESS_WARNING, ...(input.summary ? { summary: input.summary } : {}) };
  }
  if (!input.settled && !input.summary) return undefined;
  return { ...input.settled, ...(input.summary ? { summary: input.summary } : {}) };
}
