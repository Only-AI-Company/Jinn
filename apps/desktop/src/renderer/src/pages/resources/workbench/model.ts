/**
 * The workbench's client-side presentation decisions (V2.1 §5.1/§5.3): how a scope of filters maps
 * onto the SERVER-side list queries. Every business state here (board bucket, child progress,
 * needs-me, partner busy) already arrives projected from the host on each row — this module only
 * picks which trusted filter to send and which label to render. It never derives a bucket or a
 * busy state itself.
 */

import type { TaskListFilter, TaskBoardBucket, TaskSortBy } from "@shared/taskIpc";
import type { TaskRecord } from "@shared/domain";

/** The task area's two presentations; the rail's toggles (待我处理 / 已取消) force flat lists. */
export type TaskWorkbenchTab = "list" | "board";

/** Default presentation when opening the Tasks workbench: 4-column Kanban board. */
export const DEFAULT_TASK_WORKBENCH_TAB: TaskWorkbenchTab = "board";

/** Everything the workbench can narrow a task query by. */
export interface TaskWorkbenchScope {
  readonly goalId: string | null;
  /** Raw search box content; empty string = no search. */
  readonly search: string;
  readonly needsMe: boolean;
  readonly cancelled: boolean;
  readonly partnerId: string | null;
  /** Optional priority filter (1 = P1 高优, 2 = P2 普通, 3 = P3 低优); null = all. */
  readonly priority?: number | null;
  /** Optional server-side sort order; omitted or "default" uses smart default ordering. */
  readonly sortBy?: TaskSortBy;
}

/** How one tasks query is presented; `flat` includes search results and the two rail toggles. */
export type TaskPresentation = "tree" | "flat" | "board";

/**
 * Tree needs a parent→child walk (rootOnly + per-node recursion), so it only applies when nothing
 * narrows the set: a search hit or priority match buried under an unexpanded parent must not hide,
 * and the two rail toggles are defined as whole-set filters.
 */
export function presentationOf(tab: TaskWorkbenchTab, scope: TaskWorkbenchScope): TaskPresentation {
  if (scope.cancelled || scope.needsMe || scope.search.trim() !== "") return "flat";
  if (tab === "board") return "board";
  if (typeof scope.priority === "number") return "flat";
  return "tree";
}

function scoped(filter: TaskListFilter, scope: TaskWorkbenchScope): TaskListFilter {
  return {
    ...(scope.goalId ? { goalId: scope.goalId } : {}),
    ...(scope.partnerId ? { partnerId: scope.partnerId } : {}),
    ...(typeof scope.priority === "number" ? { priority: scope.priority } : {}),
    ...(scope.sortBy && scope.sortBy !== "default" ? { sortBy: scope.sortBy } : {}),
    ...filter,
  };
}

/** One stable, wholly-JSON key per filter, for effect dependencies and reset detection. */
export function taskFilterKey(filter: TaskListFilter): string {
  return JSON.stringify(filter, Object.keys(filter).sort());
}

/** Top-level tasks only; the tree expands children per node with `parentTaskId` queries. */
export function treeQueryOf(scope: TaskWorkbenchScope): TaskListFilter {
  return scoped({ rootOnly: true }, scope);
}

/** A whole-set narrowed window: rail toggles, priority or search — flat, so no match can hide. */
export function flatQueryOf(scope: TaskWorkbenchScope): TaskListFilter {
  if (scope.cancelled) return scoped({ status: "cancelled" }, scope);
  if (scope.needsMe) return scoped({ needsMe: true }, scope);
  const search = scope.search.trim();
  return scoped(search ? { search } : {}, scope);
}

/** Default Kanban `done` column window: hide tasks completed more than 3 days ago unless expanded or searching. */
export const DEFAULT_BOARD_DONE_DAYS = 3;

/** One board column; the bucket itself is the host's projection (§5.1), never a writable field.
 * Search and priority narrow every presentation, board columns included. */
export function boardQueryOf(
  scope: TaskWorkbenchScope,
  bucket: TaskBoardBucket,
  options?: { readonly showAllDone?: boolean },
): TaskListFilter {
  const search = scope.search.trim();
  const doneWindow = bucket === "done" && !search && !options?.showAllDone
    ? { completedWithinDays: DEFAULT_BOARD_DONE_DAYS }
    : {};
  return scoped(
    search ? { search, boardBucket: bucket } : { boardBucket: bucket, ...doneWindow },
    scope,
  );
}

/** Children of one expanded tree node; same scope as the roots so the tree stays one view. */
export function childrenQueryOf(parentId: string, scope: TaskWorkbenchScope): TaskListFilter {
  return scoped({ parentTaskId: parentId }, scope);
}

/**
 * A child row's stage label, read off its parent's OWN stage list (complete data the tree already
 * holds). Unknown/stale step ids render nothing — never a guessed name.
 */
export function stageLabelFor(
  parent: Pick<TaskRecord, "stages"> | null,
  stepId: string | null,
): string | null {
  if (stepId === null) return null;
  const stages = parent?.stages ?? null;
  if (stages === null) return null;
  return stages.items.find((stage) => stage.id === stepId)?.label ?? null;
}
