import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { newId } from "@shared/ids";
import type { GoalRecord, RhythmRecord } from "@shared/domain";
import type { PiSessionHost } from "../pi/sessionHost";
import type { JinnPaths } from "../storage/paths";
import type { JinnRepositories } from "../storage/repositories";
import { RhythmRunError } from "./rhythmScheduler";

/** The slice of wake dependencies thread routing touches; a full `RhythmWakeDeps` satisfies it. */
export interface RhythmThreadRoutingDeps {
  readonly paths: JinnPaths;
  readonly repos: Pick<JinnRepositories, "getThread" | "getThreadByRhythmId" | "upsertThread" | "listRhythms"> &
    Partial<Pick<JinnRepositories, "archiveThreadSessionSegment">>;
  readonly sessionHost: Pick<PiSessionHost, "isTurnRunning"> &
    Partial<Pick<PiSessionHost, "invalidateThreadSession">>;
}

export type RhythmSessionRoutingMode = "dedicated" | "fresh" | "goal";

/**
 * Resolves how a rhythm isolates its session:
 * - Explicit `sessionMode` always wins (`dedicated`, `fresh`, `goal`).
 * - Legacy rhythms with no explicit mode: when a Goal has multiple conversational rhythms (multi-lane
 *   execution), isolate each rhythm into its own dedicated thread so lanes never scramble each other's
 *   context; a single-rhythm Goal keeps legacy goal-thread reuse.
 */
export async function resolveSessionMode(
  deps: RhythmThreadRoutingDeps,
  rhythm: RhythmRecord,
): Promise<RhythmSessionRoutingMode> {
  if (rhythm.sessionMode === "dedicated" || rhythm.sessionMode === "fresh" || rhythm.sessionMode === "goal") {
    return rhythm.sessionMode;
  }
  if (!rhythm.goalId) return "dedicated";
  const siblings = (await deps.repos.listRhythms()).filter(
    (item) => item.goalId === rhythm.goalId && !item.action && !item.actionInvalid,
  );
  return siblings.length > 1 ? "dedicated" : "goal";
}

export interface RhythmThreadRoutingInput {
  readonly rhythm: RhythmRecord;
  readonly partnerId: string;
  readonly goal: GoalRecord | null;
  readonly mode: RhythmSessionRoutingMode;
}

/**
 * Picks the conversation thread a rhythm wake runs in (S1 口径对齐，spec §3.5)：rhythm 的
 * `sessionMode` 是**投递路由**（这轮跑在哪个对话线程），不是 SessionDirective 执行上下文——
 * `goal` 复用 Goal 绑定线程（仅当空闲且归属同一伙伴），`dedicated`/`fresh` 落到节奏自己的
 * 专属泳道线程（fresh 每次开新 Pi 会话）。真正决定执行伙伴在什么上下文里工作（fresh /
 * resume / isolated）的是 `workflow/sessionPolicy.ts` 的 SessionDirective，两者不混用。
 */
export async function resolveRhythmThread(deps: RhythmThreadRoutingDeps, input: RhythmThreadRoutingInput): Promise<string> {
  const { rhythm, partnerId, goal, mode } = input;
  const goalThread = goal?.threadId ? await deps.repos.getThread(goal.threadId) : null;
  const canReuseGoalThread =
    mode === "goal" &&
    Boolean(goalThread) &&
    goalThread!.systemKind == null &&
    goalThread!.partnerId === partnerId &&
    !deps.sessionHost.isTurnRunning(goalThread!.id);
  const reusedThreadId = canReuseGoalThread ? goalThread!.id : null;
  if (!reusedThreadId) {
    const boundPaths = goal ? mergeWorkspacePaths(goal.workspacePath ?? null, goalThread?.workspacePaths ?? []) : [];
    return ensureDedicatedThread(deps, rhythm, partnerId, boundPaths, mode === "fresh");
  }
  if (goalThread && goal?.workspacePath?.trim()) {
    const targetPrimary = goal.workspacePath.trim();
    const nextPaths = mergeWorkspacePaths(targetPrimary, goalThread.workspacePaths);
    const workspaceChanged =
      goalThread.workspacePath !== targetPrimary ||
      !sameStringArray(goalThread.workspacePaths, nextPaths);
    if (workspaceChanged) {
      await deps.repos.upsertThread({
        ...goalThread,
        workspacePath: targetPrimary,
        workspacePaths: nextPaths,
        updatedAt: new Date().toISOString(),
      });
      deps.sessionHost.invalidateThreadSession?.(goalThread.id);
    }
  }
  return reusedThreadId;
}

function mergeWorkspacePaths(primary: string | null, extra: readonly string[]): readonly string[] {
  const out: string[] = [];
  if (primary?.trim()) out.push(primary.trim());
  for (const dir of extra) {
    const trimmed = dir.trim();
    if (trimmed && !out.includes(trimmed)) out.push(trimmed);
  }
  return out;
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

/**
 * A rotated-away Pi session file keeps its transcript reachable through `thread_session_segments`
 * even after the thread's `pi_session_path` moves on; a missing repo method (a minimal test mock)
 * skips archiving instead of breaking the wake.
 */
async function archiveRotatedSessionPath(
  deps: RhythmThreadRoutingDeps,
  threadId: string,
  previousSessionPath: string,
  nextSessionPath: string,
): Promise<void> {
  if (!previousSessionPath || previousSessionPath === nextSessionPath || !existsSync(previousSessionPath)) return;
  await deps.repos.archiveThreadSessionSegment?.(threadId, previousSessionPath, new Date().toISOString());
}

async function ensureDedicatedThread(
  deps: RhythmThreadRoutingDeps,
  rhythm: RhythmRecord,
  partnerId: string,
  workspacePaths: readonly string[],
  freshSession = false,
): Promise<string> {
  // The lane is found by the foreign key; the id is a plain generated one. The relation lives in
  // `threads.rhythm_id`, never in id text.
  const existing = await deps.repos.getThreadByRhythmId(rhythm.id);
  const primary = workspacePaths[0] ?? null;
  // The lane's title is derived from its rhythm: a renamed rhythm renames the lane on the next
  // wake, so a stale title can never resurface in the sidebar.
  const desiredTitle = `定时任务：${rhythm.title}`;
  if (existing) {
    if (existing.systemKind != null) {
      throw new RhythmRunError("failed", "定时任务绑定了系统后台对话；请检查绑定后重试。");
    }
    const titleChanged = existing.title !== desiredTitle;
    const bindingChanged =
      existing.goalId !== rhythm.goalId ||
      existing.partnerId !== partnerId ||
      existing.workspacePath !== primary ||
      !sameStringArray(existing.workspacePaths, workspacePaths);
    if (titleChanged && !bindingChanged && !(freshSession && !deps.sessionHost.isTurnRunning(existing.id))) {
      await deps.repos.upsertThread({
        ...existing,
        title: desiredTitle,
        updatedAt: new Date().toISOString(),
      });
      return existing.id;
    }
    if (bindingChanged || (freshSession && !deps.sessionHost.isTurnRunning(existing.id))) {
      // Preserve old history file on disk while isolating the new binding or fresh run in a new Pi session.
      const nextSessionPath = join(deps.paths.sessionsDir, `${existing.id}-${randomUUID().slice(0, 8)}.jsonl`);
      await archiveRotatedSessionPath(deps, existing.id, existing.piSessionPath, nextSessionPath);
      await deps.repos.upsertThread({
        ...existing,
        title: desiredTitle,
        partnerId,
        goalId: rhythm.goalId,
        rhythmId: rhythm.id,
        workspacePath: primary,
        workspacePaths,
        piSessionPath: nextSessionPath,
        updatedAt: new Date().toISOString(),
      });
      deps.sessionHost.invalidateThreadSession?.(existing.id);
    }
    return existing.id;
  }
  const id = newId("thr");
  const created = await deps.repos.upsertThread({
    id,
    title: desiredTitle,
    partnerId,
    goalId: rhythm.goalId,
    rhythmId: rhythm.id,
    workspacePath: primary,
    workspacePaths,
    piSessionPath: join(deps.paths.sessionsDir, `${id}.jsonl`),
    state: "idle",
    pinned: false,
    updatedAt: new Date().toISOString(),
  });
  return created.id;
}
