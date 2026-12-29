import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { isRefusingFacet, type JinnHostBridge } from "../../host-sdk/src/index";
import {
  errorMessageOf,
  type HindsightMentalModel,
  type HindsightRecallItem,
  type HindsightTagsMatch,
} from "./client";

/**
 * Where a session's ordinary memories live. Every memory carries exactly one authoritative scope:
 *
 * - `goal:<id>` when the session is bound to a goal;
 * - `project:<canonical-root-hash>` when it is plainly bound to a project and has no goal;
 * - `global` otherwise.
 *
 * A goal's conversation may read its own goal, the project the goal belongs to and the global
 * scope. A project's conversation reads its own project and global, never another goal. Any other
 * side label (thread, partner, run, source, origin) is provenance only and never authorises a read.
 *
 * The scope is read before anything is sent, and when it cannot be read nothing is read or written.
 * Falling back to the whole bank would be the one outcome that cannot be undone — a summary of goal B
 * said into goal A stays in that conversation's context for the rest of its run.
 */

export type MemoryScope =
  | { readonly kind: "goal"; readonly goalId: string }
  | { readonly kind: "project"; readonly projectRoot: string; readonly projectHash: string }
  | { readonly kind: "global" };

/**
 * M-2 single-source authority check: tags are the ONLY authority query face.
 * Derives authority level from existing `source:*` tags so legacy bank entries without explicit
 * `authority:*` tags are still protected. Do NOT read `metadata.authority` as a second source.
 *
 * NOTE: `autoRetain.ts` also tags conversation turns with `source:user` / `source:steer`, so
 * `deriveAuthorityFromTags` intentionally treats them as `"user"`-level for overwrite protection,
 * while `isLocalOriginMemory` (in `tools.ts`) matches only the D4 invalidation-marker convention: document IDs starting `local-memory-sync-` (Jinn writes tombstones, not mirrors).
 */
export type DerivedAuthority = "user" | "inferred" | "unknown";

export function deriveAuthorityFromTags(tags: readonly string[] | undefined): DerivedAuthority {
  if (!tags || tags.length === 0) return "unknown";
  const set = new Set(tags);
  if (set.has("authority:explicit_user") || set.has("authority:user") || set.has("source:user") || set.has("source:steer")) {
    return "user";
  }
  if (
    set.has("authority:agent_inferred") ||
    set.has("origin:model_inference") ||
    set.has("source:assistant") ||
    set.has("source:work_summary")
  ) {
    return "inferred";
  }
  return "unknown";
}

export type ScopeResolution =
  | {
      readonly ok: true;
      readonly scope: MemoryScope;
      /** What a read may reach, e.g. `goal:<id>`, `project:<hash>` and `global`. */
      readonly tags: readonly string[];
      readonly match: HindsightTagsMatch;
    }
  | { readonly ok: false; readonly reason: string };

const GLOBAL_SCOPE_TAG = "global";
const GOAL_SCOPE_PREFIX = "goal:";
const PROJECT_SCOPE_PREFIX = "project:";

/** A canonical absolute project root, without a trailing slash; root and empty are never projects. */
function normalizeProjectRoot(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed || !trimmed.startsWith("/") || trimmed === "/") return null;
  const withoutTrailing = trimmed.replace(/\/+$/u, "");
  if (!withoutTrailing || withoutTrailing === "/") return null;
  return withoutTrailing;
}

/** Stable hash of a canonical project root, used only as a scope tag, never as a path or content copy. */
export function projectRootHash(projectRoot: string): string {
  const normalized = normalizeProjectRoot(projectRoot) ?? projectRoot.trim();
  return createHash("sha256").update(normalized, "utf8").digest("hex");
}

export function projectScopeTag(projectRoot: string): string {
  return `${PROJECT_SCOPE_PREFIX}${projectRootHash(projectRoot)}`;
}

/** The one authoritative tag a memory written in `scope` receives. */
export function scopeTagOf(scope: MemoryScope): string {
  if (scope.kind === "goal") return `${GOAL_SCOPE_PREFIX}${scope.goalId}`;
  if (scope.kind === "project") return `${PROJECT_SCOPE_PREFIX}${scope.projectHash}`;
  return GLOBAL_SCOPE_TAG;
}

/** Whether a tag is a scope tag (not a provenance tag such as `thread:`, `source:` or `origin:`). */
export function isAuthoritativeScopeTag(tag: string): boolean {
  return (
    tag === GLOBAL_SCOPE_TAG ||
    (tag.startsWith(GOAL_SCOPE_PREFIX) && tag.length > GOAL_SCOPE_PREFIX.length) ||
    (tag.startsWith(PROJECT_SCOPE_PREFIX) && tag.length > PROJECT_SCOPE_PREFIX.length)
  );
}

export function authoritativeScopeTagsOf(tags: readonly string[] | undefined): readonly string[] {
  return (tags ?? []).filter(isAuthoritativeScopeTag);
}

/**
 * A memory is readable only when it has exactly one authoritative scope tag and that tag is allowed.
 * Untagged legacy content, content with no scope, and content carrying several scopes are all left out.
 */
export function isInAuthoritativeScope(tags: readonly string[] | undefined, allowedTags: readonly string[]): boolean {
  const authoritative = authoritativeScopeTagsOf(tags);
  if (authoritative.length !== 1) return false;
  return allowedTags.includes(authoritative[0]!);
}

/** The host's own scratch directory is not a project. */
function isScratchPath(path: string): boolean {
  return path.includes("/jinn-execution-");
}

function isUsableProjectRoot(root: string): boolean {
  if (root === "/" || root === homedir() || isScratchPath(root)) return false;
  return true;
}

function usableProjectRoot(raw: string | null | undefined): string | null {
  const root = normalizeProjectRoot(raw);
  return root && isUsableProjectRoot(root) ? root : null;
}

/**
 * Older hosts only have `safety.getAuthorizedWorkspaces`: accept a lone, real, non-root directory as
 * a project root for compatibility. The current host resolves the explicit workspace binding itself
 * in `memory.resolveSessionScope`, so this fallback is never reached there.
 */
async function projectRootFromAuthorizedWorkspaces(
  bridge: Pick<JinnHostBridge, "goals"> & Partial<Pick<JinnHostBridge, "safety" | "resolveThreadId">>,
  sessionId: string,
  sessionFile: string | null | undefined,
): Promise<string | null> {
  const read = bridge.safety?.getAuthorizedWorkspaces;
  if (typeof read !== "function") return null;
  const threadId = typeof bridge.resolveThreadId === "function" ? bridge.resolveThreadId(sessionId, sessionFile) : sessionId;
  const roots = await read.call(bridge.safety, threadId);
  const candidates = new Set<string>();
  for (const raw of roots) {
    const root = normalizeProjectRoot(raw);
    if (root && isUsableProjectRoot(root)) candidates.add(root);
  }
  return candidates.size === 1 ? Array.from(candidates)[0]! : null;
}

/**
 * The authoritative scope of the session `sessionId` belongs to. A host that cannot say which goal
 * or project a conversation is in cannot vouch for the scope either, so that is a failure too.
 */
export async function resolveScopeTags(
  bridge: Pick<JinnHostBridge, "goals"> & Partial<Pick<JinnHostBridge, "memory" | "safety" | "resolveThreadId">>,
  sessionId: string,
  sessionFile: string | null | undefined,
): Promise<ScopeResolution> {
  try {
    let goalId: string | null = null;
    let projectRoot: string | null = null;
    const memory = bridge.memory;
    const readScope = memory && !isRefusingFacet(memory) ? memory.resolveSessionScope : undefined;
    if (typeof readScope === "function") {
      const resolved: unknown = await readScope.call(bridge.memory, sessionId, sessionFile);
      if (typeof resolved !== "object" || resolved === null) {
        return { ok: false, reason: "宿主不能说明这段对话属于哪个目标" };
      }
      const scopeRecord = resolved as { readonly goalId?: unknown; readonly projectRoot?: unknown };
      goalId = typeof scopeRecord.goalId === "string" && scopeRecord.goalId.trim() ? scopeRecord.goalId : null;
      projectRoot = usableProjectRoot(typeof scopeRecord.projectRoot === "string" ? scopeRecord.projectRoot : null);
    } else {
      const readContext = bridge.goals?.getActiveContext;
      if (!readContext) return { ok: false, reason: "宿主不能说明这段对话属于哪个目标" };
      const context = await readContext.call(bridge.goals, sessionId, sessionFile);
      const id = context?.goal?.id;
      if (typeof id === "string" && id.trim()) {
        goalId = id;
        projectRoot = usableProjectRoot(context?.goal?.workspacePath);
      }
      if (!goalId && !projectRoot) {
        projectRoot = await projectRootFromAuthorizedWorkspaces(bridge, sessionId, sessionFile);
      }
    }

    if (goalId) {
      const tags = [
        `${GOAL_SCOPE_PREFIX}${goalId}`,
        ...(projectRoot ? [projectScopeTag(projectRoot)] : []),
        GLOBAL_SCOPE_TAG,
      ];
      // Either allowed tag is enough (`any_strict`), and anything outside is left out; the second
      // check below rejects multi-scope or unscoped content the service might still return.
      return { ok: true, scope: { kind: "goal", goalId }, tags, match: "any_strict" };
    }
    if (projectRoot) {
      const projectHash = projectRootHash(projectRoot);
      return {
        ok: true,
        scope: { kind: "project", projectRoot, projectHash },
        tags: [`${PROJECT_SCOPE_PREFIX}${projectHash}`, GLOBAL_SCOPE_TAG],
        match: "any_strict",
      };
    }
    // Only the global ones: `all_strict` with the one tag leaves out every other goal's and the unscoped.
    return { ok: true, scope: { kind: "global" }, tags: [GLOBAL_SCOPE_TAG], match: "all_strict" };
  } catch (error) {
    return { ok: false, reason: `读取当前目标失败：${errorMessageOf(error)}` };
  }
}

/**
 * The tags a write gets: exactly one authoritative scope tag, plus provenance (source and thread).
 * A goal's facts stay that goal's — writing one does not make it global or attach project authority.
 */
export function retainTagsOf(scope: MemoryScope, threadId: string, source?: string): readonly string[] {
  return [scopeTagOf(scope), ...(source ? [`source:${source}`] : []), `thread:${threadId}`];
}

/** The models a read may use: in scope, and with something to say. */
export function modelsInScope(
  models: readonly HindsightMentalModel[],
  allowedTags: readonly string[],
): readonly HindsightMentalModel[] {
  return models.filter((model) => model.content.trim().length > 0 && isInAuthoritativeScope(model.tags, allowedTags));
}

/**
 * The recalled memories a read may use, by the same rule. The question is already asked strictly
 * (`tagsMatch`), so this only matters if the service answers outside it — and a memory of another
 * scope, or with several authoritative scopes, is then kept out of this conversation.
 */
export function hitsInScope(hits: readonly HindsightRecallItem[], allowedTags: readonly string[]): readonly HindsightRecallItem[] {
  return hits.filter((hit) => isInAuthoritativeScope(hit.tags, allowedTags));
}
