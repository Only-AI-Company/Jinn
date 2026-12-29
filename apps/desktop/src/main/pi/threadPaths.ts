import { existsSync, lstatSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isPathInsideWorkspaces } from "../safety/pathPolicy";
import { effectivePermissionPolicy, permissionPolicyFilePath } from "../safety/permissionPolicy";
import type { PermissionPolicy, ThreadRecord } from "@shared/domain";
import type { JinnPaths } from "../storage/paths";
import type { JinnRepositories } from "../storage/repositories";

/**
 * Where a thread's session runs and what it may write to: two questions about the thread itself, asked
 * before a session is built. They sit here, apart from the session pool, so the host reads as turns.
 */

/** Every directory a thread may use, its own first; a record with only the single path reads as one. */
export function threadWorkspacePaths(thread: Pick<ThreadRecord, "workspacePath" | "workspacePaths">): readonly string[] {
  const paths = thread.workspacePaths.length > 0 ? thread.workspacePaths : thread.workspacePath ? [thread.workspacePath] : [];
  return [...new Set(paths.filter((path) => path.trim() !== ""))];
}

// Host-created temporary execution directories are not project workspace grants. Keep the same
// directory across turns/reloads of a conversation in this process; never silently bind HOME.
const executionScratch = new Map<string, { path: string; dev: number; ino: number }>();

export function resolveNeutralRuntimeCwd(paths: Pick<JinnPaths, "homeDir">, thread: Pick<ThreadRecord, "id" | "workspacePath" | "workspacePaths">): string {
  const primary = threadWorkspacePaths(thread).find((path) => existsSync(path));
  if (primary) return primary;
  const key = JSON.stringify([paths.homeDir, thread.id]);
  const existing = executionScratch.get(key);
  if (existing) {
    try {
      const current = lstatSync(existing.path);
      if (current.isDirectory() && !current.isSymbolicLink() && current.dev === existing.dev && current.ino === existing.ino) return existing.path;
    } catch { /* A removed/replaced temp directory never grants its replacement. */ }
  }
  const scratch = realpathSync.native(mkdtempSync(join(tmpdir(), "jinn-execution-")));
  const stat = lstatSync(scratch);
  executionScratch.set(key, { path: scratch, dev: stat.dev, ino: stat.ino });
  return scratch;
}

/** Shared by session creation, tool safety, managed terminal and delegation. Scratch grants
 * temporary execution, not access to arbitrary user projects or the Jinn control plane. */
export async function resolveThreadExecution(
  paths: Pick<JinnPaths, "homeDir">,
  repos: Pick<JinnRepositories, "getGoal">,
  thread: Pick<ThreadRecord, "id" | "workspacePath" | "workspacePaths" | "goalId">,
  policy: PermissionPolicy = effectivePermissionPolicy(permissionPolicyFilePath(paths.homeDir), thread.id),
): Promise<{ cwd: string; workspaces: readonly string[]; scratch: boolean }> {
  const scope = policy.fileWriteAccess ?? { mode: "context" };
  const projectRoots = scope.mode === "full" ? ["/"]
    : scope.mode === "directories" ? scope.roots.filter(path => {
      try { return lstatSync(path).isDirectory() && !lstatSync(path).isSymbolicLink(); } catch { return false; }
    }) : await authorizedWorkspaces(repos, thread);
  // Context does not silently grant a directory under explicit selected/full policies.
  const primary = threadWorkspacePaths(thread).find(path => existsSync(path) && isPathInsideWorkspaces(path, projectRoots));
  const cwd = primary ?? resolveNeutralRuntimeCwd(paths, { id: thread.id, workspacePath: null, workspacePaths: [] });
  return { cwd, workspaces: Array.from(new Set([cwd, ...projectRoots])), scratch: !primary };
}

/** The directories a thread's session may write to: its own, and its goal's when it has one. */
export async function authorizedWorkspaces(
  repos: Pick<JinnRepositories, "getGoal">,
  thread: Pick<ThreadRecord, "workspacePath" | "workspacePaths" | "goalId">,
): Promise<readonly string[]> {
  const workspaces: string[] = [];
  for (const path of threadWorkspacePaths(thread)) {
    if (existsSync(path) && !workspaces.includes(path)) workspaces.push(path);
  }
  if (thread.goalId) {
    const goal = await repos.getGoal(thread.goalId);
    if (goal?.workspacePath && existsSync(goal.workspacePath) && !workspaces.includes(goal.workspacePath)) {
      workspaces.push(goal.workspacePath);
    }
  }
  return workspaces;
}
