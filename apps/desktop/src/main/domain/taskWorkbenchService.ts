/**
 * The task workbench's read model (V2.1 §5.2): one call returns the task, its relations and
 * stages, safe input metadata, aggregated artifacts and the collaboration summary. Reads are
 * batched (never a query per row); ref availability comes from the resolver WITHOUT any content,
 * and previewing/opening still re-authorizes per kind through the resource doors — aggregating a
 * view never moves an access grant between a parent and its children (§4.2).
 */

import type { TaskInputRefEntry } from "@shared/domain";
import { parseResourceRef, resourceKindLabel } from "@shared/resourceRefs";
import type {
  PartnerLiveState,
  TaskWorkbenchArtifactView,
  TaskWorkbenchChildView,
  TaskWorkbenchDetailView,
  TaskWorkbenchInputRefView,
} from "@shared/taskIpc";
import type { ArtifactRepository } from "../storage/artifactRepository";
import type { TaskRepository } from "../storage/taskRepository";
import type { ResourceResolver } from "./resourceResolver";
import type { TaskService } from "./taskService";

export interface TaskWorkbenchServiceDeps {
  /** Task reads plus the collaboration summary + checklist (the same projections lists show). */
  readonly tasks: Pick<TaskService, "getTask" | "collaborationDetail" | "listTasksPage">
    & Partial<Pick<TaskService, "listCollabSummaryMap">>;
  readonly repo: Pick<
    TaskRepository,
    | "listChildrenOfMany"
    | "listChildProgress"
    | "listActiveCollaborationJobs"
    | "get"
    | "listDependenciesOf"
    | "listDependentsOf"
    | "listTaskSchedulesMap"
  > & Partial<Pick<TaskRepository, "findTaskIdsByPartnerJobIds">>;
  // `listActiveCollaborationJobs` here is the recovery scan's occupancy query, extended with the
  // card's executor identity — ONE query serves both consumers (recovery + live states).
  /** All active partner jobs (`queued`/`running`), unifying ordinary delegations with collaboration cards. */
  readonly activePartnerJobs?: () => Promise<readonly { readonly id: string; readonly partnerId: string; readonly status: string }[]>;
  /** Resolves human-readable partner display names for non-collaboration active jobs. */
  readonly resolvePartnerName?: (partnerId: string) => string | null;
  readonly artifacts: Pick<ArtifactRepository, "listByTaskIds">;
  /** Ref status only (label + missing flag + one-line reason) — never file content. */
  readonly resolver: Pick<ResourceResolver, "resolve">;
}

const MAX_VIEW_REFS = 64;
const MAX_VIEW_ARTIFACTS = 50;

export class TaskWorkbenchService {
  constructor(private readonly deps: TaskWorkbenchServiceDeps) {}

  /** The whole detail for one task in a bounded number of batched reads; null when it is gone. */
  async detail(taskId: string): Promise<TaskWorkbenchDetailView | null> {
    const task = await this.deps.tasks.getTask(taskId);
    if (!task) return null;
    const [collab, parent, children, dependencies, dependents, scheduleMap] = await Promise.all([
      this.deps.tasks.collaborationDetail(taskId),
      task.parentTaskId ? this.deps.repo.get(task.parentTaskId) : Promise.resolve(null),
      this.deps.repo.listChildrenOfMany([task.id]),
      this.deps.repo.listDependenciesOf(task.id),
      this.deps.repo.listDependentsOf(task.id),
      this.deps.repo.listTaskSchedulesMap([task.id]),
    ]);
    // A parent's 交付产物 group aggregates its children's deliverables in the SAME single IN-list
    // query (labeled with the source child); a child's group shows only its own. These rows are
    // refs with metadata — reading one still re-authorizes through the resource doors (§4.2).
    const childIds = children.map((child) => child.id);
    const artifactScope = task.parentTaskId === null ? [task.id, ...childIds] : [task.id];
    const [artifacts, childProgress, childCollabMap] = await Promise.all([
      this.deps.artifacts.listByTaskIds(artifactScope, MAX_VIEW_ARTIFACTS),
      this.deps.repo.listChildProgress(childIds),
      this.deps.tasks.listCollabSummaryMap ? this.deps.tasks.listCollabSummaryMap(childIds) : Promise.resolve(new Map()),
    ]);
    const progressByChild = new Map(childProgress.map((row) => [row.parentId, row]));
    const stageSiblings = task.parentTaskId !== null && task.stepId
      ? (await this.deps.tasks.listTasksPage({ parentTaskId: task.parentTaskId, stepId: task.stepId, limit: 50 })).items
        .filter((row) => row.id !== task.id)
        .map((row) => ({ id: row.id, title: row.title, status: row.status }))
      : [];
    // 前置/并行/下游 render from the OWNING flow's stages: a parent shows its own list, a child
    // shows its parent's list with its own slot marked.
    const flowOwner = parent ?? task;
    const parentStage = flowOwner.stages?.items.find((stage) => stage.id === task.stepId) ?? null;
    return {
      task,
      collabSummary: collab?.summary ?? null,
      checklist: collab?.checklist ?? [],
      parent: parent ? { id: parent.id, title: parent.title, status: parent.status } : null,
      parentStageId: task.stepId,
      parentStageLabel: parentStage?.label ?? null,
      parentStages: flowOwner.stages ?? null,
      stageSiblings,
      children: children.map((child): TaskWorkbenchChildView => {
        const subtree = progressByChild.get(child.id);
        const ownProgress = { total: 1, done: child.status === "done" ? 1 : 0 };
        return {
          id: child.id,
          title: child.title,
          status: child.status,
          stepId: child.stepId,
          priority: child.priority,
          progress: subtree && subtree.total > 0 ? { total: subtree.total, done: subtree.done } : ownProgress,
          collabSummary: childCollabMap.get(child.id) ?? null,
        };
      }),
      dependencies,
      dependents,
      schedule: scheduleMap.get(task.id) ?? null,
      inputRefs: await this.inputRefViews(task.inputRefs ?? []),
      artifacts: artifacts.map((item): TaskWorkbenchArtifactView => ({
        id: item.id,
        title: item.title,
        kind: item.kind,
        status: item.status,
        taskId: item.taskId ?? null,
        threadId: item.threadId,
        createdAt: item.createdAt,
        fromChildTaskId: item.taskId !== null && item.taskId !== undefined && item.taskId !== task.id ? item.taskId : null,
      })),
    };
  }

  /** Ref rows + availability, resolved once as a bounded batch; never any content. */
  private async inputRefViews(entries: readonly TaskInputRefEntry[]): Promise<readonly TaskWorkbenchInputRefView[]> {
    if (entries.length === 0) return [];
    const bounded = entries.slice(0, MAX_VIEW_REFS);
    const views = await this.deps.resolver.resolve(bounded.map((entry) => entry.ref));
    const byRef = new Map(views.map((view) => [view.ref, view]));
    return bounded.map((entry) => {
      const parsed = parseResourceRef(entry.ref);
      const view = byRef.get(entry.ref);
      return {
        ref: entry.ref,
        kind: parsed?.kind ?? "file",
        target: parsed?.target ?? entry.ref,
        label: entry.label ?? null,
        addedBy: entry.addedBy,
        originThreadId: entry.originThreadId,
        addedAt: entry.addedAt,
        available: view !== undefined && view.missing === false,
        statusDetail: view?.missing === true
          ? (view.detail ?? "引用当前不可用；请确认后移除或更新。")
          : view === undefined
            ? `无法识别的引用（${parsed ? resourceKindLabel(parsed.kind) : entry.ref}）；请移除后重新添加。`
            : null,
      };
    });
  }

  /**
   * Live busy states for the collaborator sidebar (F4): only REAL dispatched jobs still
   * queued/running count — a stage's unlock state and a finished job awaiting receipt never do.
   */
  async listPartnerLiveStates(): Promise<readonly PartnerLiveState[]> {
    const [collabRows, allActiveJobs] = await Promise.all([
      this.deps.repo.listActiveCollaborationJobs(),
      this.deps.activePartnerJobs ? this.deps.activePartnerJobs() : Promise.resolve([]),
    ]);
    const collabJobIds = new Set(collabRows.map((row) => row.jobId));
    const byPartner = new Map<string, { displayName: string; taskIds: Set<string>; runningJobs: number }>();

    const record = (partnerId: string, displayName: string, taskIds: readonly string[], isActive: boolean): void => {
      const entry = byPartner.get(partnerId) ?? { displayName, taskIds: new Set<string>(), runningJobs: 0 };
      for (const taskId of taskIds) entry.taskIds.add(taskId);
      if (isActive) entry.runningJobs += 1;
      byPartner.set(partnerId, entry);
    };

    for (const row of collabRows) {
      // Attribute busy state to the ACTUAL partner running this job (executor OR reviewer!), never
      // miscrediting a blind-review job to the executor. Orphan dispatches (card snapshot gone)
      // stay invisible here while remaining in recovery occupancy.
      if (!row.executorJson) continue;
      const actualPartnerId = "partnerId" in row && typeof row.partnerId === "string" && row.partnerId.trim()
        ? row.partnerId.trim()
        : null;
      const roleSubject = actualPartnerId
        ? partnerRoleById(row.executorJson, actualPartnerId)
        : executorOf(row.executorJson);
      const partnerId = roleSubject?.id ?? actualPartnerId;
      if (!partnerId) continue;
      const displayName = roleSubject?.displayName ?? this.deps.resolvePartnerName?.(partnerId) ?? partnerId;
      record(partnerId, displayName, [row.taskId], row.status === "queued" || row.status === "running");
    }

    const nonCollabActive = allActiveJobs.filter((job) => !collabJobIds.has(job.id) && (job.status === "queued" || job.status === "running"));
    if (nonCollabActive.length > 0) {
      const taskIdsByJob = this.deps.repo.findTaskIdsByPartnerJobIds
        ? await this.deps.repo.findTaskIdsByPartnerJobIds(nonCollabActive.map((job) => job.id))
        : new Map<string, readonly string[]>();
      for (const job of nonCollabActive) {
        const displayName = this.deps.resolvePartnerName?.(job.partnerId) ?? job.partnerId;
        record(job.partnerId, displayName, taskIdsByJob.get(job.id) ?? [], true);
      }
    }

    return [...byPartner.entries()].map(([partnerId, entry]) => ({
      partnerId,
      displayName: entry.displayName,
      runningJobs: entry.runningJobs,
      taskIds: [...entry.taskIds],
    }));
  }
}

function partnerRoleById(
  rolesJson: string | null,
  partnerId: string,
): { readonly kind: string; readonly id: string; readonly displayName: string } | null {
  if (!rolesJson) return null;
  try {
    const parsed = JSON.parse(rolesJson) as {
      executor?: { kind?: unknown; id?: unknown; displayName?: unknown } | null;
      reviewer?: { kind?: unknown; id?: unknown; displayName?: unknown } | null;
      planner?: { kind?: unknown; id?: unknown; displayName?: unknown } | null;
    };
    for (const candidate of [parsed.executor, parsed.reviewer, parsed.planner]) {
      if (candidate && candidate.kind === "partner" && candidate.id === partnerId) {
        return {
          kind: "partner",
          id: partnerId,
          displayName: typeof candidate.displayName === "string" && candidate.displayName.trim() ? candidate.displayName : partnerId,
        };
      }
    }
    return null;
  } catch {
    return null;
  }
}

function executorOf(rolesJson: string | null): { readonly kind: string; readonly id: string; readonly displayName: string } | null {
  if (!rolesJson) return null;
  try {
    const parsed = JSON.parse(rolesJson) as { executor?: { kind?: unknown; id?: unknown; displayName?: unknown } | null };
    const executor = parsed.executor;
    if (!executor || typeof executor.id !== "string" || typeof executor.kind !== "string") return null;
    return { kind: executor.kind, id: executor.id, displayName: typeof executor.displayName === "string" ? executor.displayName : executor.id };
  } catch {
    return null;
  }
}
