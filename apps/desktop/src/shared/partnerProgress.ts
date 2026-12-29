import type { PartnerRuntimeKind } from "./domain";

export type PartnerJobProgressStepStatus = "pending" | "in_progress" | "completed" | "failed";

export type PartnerJobProgressPhase =
  | "queued"
  | "starting"
  | "running"
  | "completed"
  | "failed"
  | "cancelled"
  | "needs_user";

export type PartnerJobPlanPriority = "high" | "medium" | "low";
export type PartnerJobPlanStatus = "pending" | "in_progress" | "completed";

export interface PartnerJobProgressStep {
  readonly id: string;
  readonly title: string;
  readonly kind: string | null;
  readonly status: PartnerJobProgressStepStatus;
  readonly detail: string | null;
  readonly updatedAt: string;
}

export interface PartnerJobPlanItem {
  readonly content: string;
  readonly status: PartnerJobPlanStatus;
  readonly priority: PartnerJobPlanPriority;
}

/**
 * Ephemeral, bounded runtime snapshot for a delegated partner job.
 * Lives strictly in memory (never written chunk-by-chunk to SQLite).
 */
export interface PartnerJobProgressSnapshot {
  readonly jobId: string;
  readonly partnerId: string;
  readonly runtime: PartnerRuntimeKind;
  readonly phase: PartnerJobProgressPhase;
  readonly startedAt: string;
  readonly updatedAt: string;
  readonly finishedAt: string | null;
  readonly steps: readonly PartnerJobProgressStep[];
  readonly plan: readonly PartnerJobPlanItem[];
  readonly outputTail: string;
  readonly outputTruncated: boolean;
  readonly currentActivity: string | null;
}

export type PartnerJobProgressUpdate =
  | { readonly kind: "phase"; readonly phase: PartnerJobProgressPhase; readonly activity?: string | null }
  | {
      readonly kind: "step";
      readonly id: string;
      readonly title?: string | null;
      readonly toolKind?: string | null;
      readonly status?: PartnerJobProgressStepStatus | null;
      readonly detail?: string | null;
    }
  | { readonly kind: "plan"; readonly entries: readonly PartnerJobPlanItem[] }
  | { readonly kind: "output"; readonly text: string }
  | { readonly kind: "activity"; readonly label: string };
