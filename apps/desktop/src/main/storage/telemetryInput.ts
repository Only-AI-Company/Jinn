import type { RunTelemetryRecord } from "@shared/domain";

/**
 * What a run records about itself. Calls the host stopped may be left out: nothing stopped them.
 */
export type RunTelemetryInput = Omit<
  RunTelemetryRecord,
  | "id"
  | "createdAt"
  | "blockedToolCalls"
  | "rejectedToolCalls"
  | "browserJson"
  | "rhythmId"
  | "goalId"
  | "taskId"
  | "turnId"
  | "startedAt"
  | "finishedAt"
  | "lastStepSummary"
  | "costUsd"
> & {
  readonly blockedToolCalls?: number;
  readonly rejectedToolCalls?: number;
  /** Left out when the run did not touch the browser. */
  readonly browserJson?: string;
  readonly rhythmId?: string | null;
  readonly goalId?: string | null;
  readonly taskId?: string | null;
  readonly turnId?: string | null;
  readonly startedAt?: string | null;
  readonly finishedAt?: string | null;
  readonly lastStepSummary?: string | null;
  readonly costUsd?: number;
};
