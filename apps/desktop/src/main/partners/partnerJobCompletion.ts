import type { PartnerJobRecord } from "@shared/domain";
import type { IncidentSink } from "../lifecycle/incidentBundle";
import { wakeBossForFinishedJob, type JobReceiptHost } from "./jobReceipt";

export interface PartnerJobCompletionDeps {
  readonly sessionHost: JobReceiptHost & {
    reconcileThreadState(threadId: string): Promise<unknown>;
  };
  readonly emitJobFinishedEvent: (job: PartnerJobRecord) => void;
  readonly reconcileCollaborationJobFinished: (
    job: PartnerJobRecord,
  ) => Promise<{ readonly taskId: string } | null>;
  readonly reconcileWorkflow: (scope: { readonly taskId: string }) => Promise<void>;
  readonly reconcilePartnerJobFinished: (
    job: PartnerJobRecord,
  ) => Promise<readonly { readonly id: string }[]>;
  readonly getThread: (threadId: string) => Promise<{ readonly goalId?: string | null } | null>;
  readonly findTasksByPartnerJobId: (jobId: string) => Promise<readonly { readonly id: string }[]>;
  readonly recordPartnerDeliverables: (
    job: PartnerJobRecord,
    goalId: string | null,
    linkedTaskId: string | null,
  ) => Promise<readonly unknown[]>;
  readonly notifyGoalsChanged: () => void;
  readonly incidentSink?: IncidentSink;
  readonly wakeBoss?: (sessionHost: JobReceiptHost, job: PartnerJobRecord, partnerName?: string) => void;
  readonly resolvePartnerName?: (partnerId: string) => string | null;
  readonly warn?: (message: string) => void;
}

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Strict Boss-Hub terminal handler for finished partner jobs:
 * notifies the renderer, reconciles thread & linked task/collaboration state,
 * archives workspace deliverables, and wakes the boss conversation once receipts are durable.
 *
 * Collaboration jobs branch first and fail closed: if collaboration reconciliation throws,
 * the job never falls through to the ordinary reconciler (which could mutate unrelated task
 * projections or wake Boss before the collaboration receipt is durable).
 */
export async function handlePartnerJobFinished(
  job: PartnerJobRecord,
  deps: PartnerJobCompletionDeps,
): Promise<void> {
  const warn = deps.warn ?? ((message: string) => console.warn(message));
  const wakeBoss = deps.wakeBoss ?? wakeBossForFinishedJob;

  const threadReconcile = Promise.resolve()
    .then(() => deps.sessionHost.reconcileThreadState(job.parentThreadId))
    .catch((error: unknown) => {
      warn(`[Jinn Partner] reconcileThreadState failed for ${job.parentThreadId} (${job.id}): ${errorMessageOf(error)}`);
    });

  deps.emitJobFinishedEvent(job);

  let collaboration: { readonly taskId: string } | null;
  try {
    collaboration = await deps.reconcileCollaborationJobFinished(job);
  } catch (error: unknown) {
    warn(`[Jinn Collaboration] finished-job reconciliation failed for ${job.id}: ${errorMessageOf(error)}`);
    deps.incidentSink?.({
      kind: "state_anomaly",
      severity: "error",
      source: "partnerJobCompletion.collaboration",
      summary: `协作伙伴任务 ${job.id} 终态对账失败，已保留原状态待核对。`,
      dedupeKey: `collab_reconcile_fail:${job.id}`,
      threadId: job.parentThreadId,
      jobId: job.id,
      partnerId: job.partnerId,
      externalSessionId: job.externalSessionId,
      error,
    });
    await threadReconcile;
    return;
  }

  if (collaboration !== null) {
    await deps.reconcileWorkflow({ taskId: collaboration.taskId });
    await threadReconcile;
    return;
  }

  const taskSync = Promise.resolve()
    .then(() => deps.reconcilePartnerJobFinished(job))
    .catch((error: unknown) => {
      warn(`[Jinn Partner] reconcilePartnerJobFinished failed for ${job.id}: ${errorMessageOf(error)}`);
      return [] as readonly { readonly id: string }[];
    });

  if (job.status === "cancelled") {
    await Promise.all([taskSync, threadReconcile]);
    return;
  }

  const [, thread, linkedTasks] = await Promise.all([
    taskSync,
    Promise.resolve()
      .then(() => deps.getThread(job.parentThreadId))
      .catch((error: unknown) => {
        warn(`[Jinn Partner] getThread failed for ${job.parentThreadId} (${job.id}): ${errorMessageOf(error)}`);
        return null;
      }),
    Promise.resolve()
      .then(() => deps.findTasksByPartnerJobId(job.id))
      .catch((error: unknown) => {
        warn(`[Jinn Partner] findTasksByPartnerJobId failed for ${job.id}: ${errorMessageOf(error)}`);
        return [] as readonly { readonly id: string }[];
      }),
  ]);

  const linkedTaskId = linkedTasks[0]?.id ?? null;
  if (job.artifacts.length > 0) {
    const saved = await Promise.resolve()
      .then(() => deps.recordPartnerDeliverables(job, thread?.goalId ?? null, linkedTaskId))
      .catch((error: unknown) => {
        warn(`[Jinn Partner] recordPartnerDeliverables failed for ${job.id}: ${errorMessageOf(error)}`);
        return [] as readonly unknown[];
      });
    if (saved.length > 0) {
      deps.notifyGoalsChanged();
    }
  }

  const partnerName = deps.resolvePartnerName?.(job.partnerId) ?? job.partnerId;
  wakeBoss(deps.sessionHost, job, partnerName);
  await threadReconcile;
}

/** Creates the synchronous listener wired to `partnerManager.onJobFinished`. */
export function createPartnerJobFinishedHandler(
  deps: PartnerJobCompletionDeps,
): (job: PartnerJobRecord) => void {
  const warn = deps.warn ?? ((message: string) => console.warn(message));
  return (job: PartnerJobRecord): void => {
    void handlePartnerJobFinished(job, deps).catch((error: unknown) => {
      warn(`[Jinn Partner] unexpected onJobFinished error for ${job.id}: ${errorMessageOf(error)}`);
      deps.incidentSink?.({
        kind: "silent_or_uncaught_error",
        severity: "error",
        source: "partnerJobCompletion",
        summary: `伙伴任务 ${job.id} 终态回调发生未捕获异常。`,
        dedupeKey: `partner_job_finished_uncaught:${job.id}`,
        threadId: job.parentThreadId,
        jobId: job.id,
        partnerId: job.partnerId,
        externalSessionId: job.externalSessionId,
        error,
      });
    });
  };
}

/** Subscribe before taking the backlog snapshot. Overlap is safe because receipts are keyed by job. */
export async function subscribeAndRecoverPartnerJobs(
  subscribe: (listener: (job: PartnerJobRecord) => void) => void,
  deps: PartnerJobCompletionDeps,
  recover: () => Promise<readonly { readonly job: PartnerJobRecord }[]>,
): Promise<readonly { readonly job: PartnerJobRecord }[]> {
  subscribe(createPartnerJobFinishedHandler(deps));
  return recover();
}
