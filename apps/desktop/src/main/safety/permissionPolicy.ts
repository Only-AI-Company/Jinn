import { isAbsolute, join, normalize } from "node:path";
import type { ConversationPermissionPreset, FileWriteAccess, PermissionMode, PermissionPolicy } from "@shared/domain";
import { readJsonFileSyncOrDefault, writeJsonFileSync } from "../storage/atomicJsonStore";

export const DEFAULT_PERMISSION_POLICY: PermissionPolicy = {
  schemaVersion: 1,
  mode: "auto",
  fileWriteAccess: { mode: "context" },
  localExecution: "sandboxed",
  allowSites: [],
  allowTools: [],
  allowCapabilities: [],
  ask: [],
  deny: [],
};

export type PermissionDecision = "allow" | "ask" | "deny";
export type PermissionDecisionReason =
  | "deny_rule"
  | "ask_rule"
  | "read_only"
  | "capability_allowlist"
  | "protected_default"
  | "skip_mode"
  | "site_allowlist"
  | "tool_allowlist"
  | "manual_mode"
  | "auto_default";

export interface PermissionDecisionDetail {
  readonly decision: PermissionDecision;
  readonly reason: PermissionDecisionReason;
}

export interface PermissionEvalContext {
  readonly toolName: string;
  readonly site?: string;
  readonly category?: string;
  readonly isReadOnly: boolean;
  /** True for irreversible outward / checkpoint actions (send, publish, purchase, delete, share, authorize, finance/gov). */
  readonly isProtectedAction: boolean;
  /** True for actions that require confirmation even on an allowlisted site (purchase, delete, finance/gov, alwaysAsk). */
  readonly isCheckpoint?: boolean;
  /** True only where a capability is asked for on its own (a page script), never for an outward action. */
  readonly isCapabilityGate?: boolean;
}

const VALID_MODES = new Set<PermissionMode>(["auto", "manual", "skip"]);

function normalizeStringList(raw: unknown): readonly string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function normalizeSite(site: string): string {
  return site.trim().toLowerCase().replace(/^www\./u, "");
}

function matchesPattern(rule: string, target: string): boolean {
  if (!rule || !target) return false;
  if (rule === "*" || rule === target) return true;
  if (rule.endsWith("*")) return target.startsWith(rule.slice(0, -1));
  return false;
}

function matchesAnyRule(rules: readonly string[], ctx: PermissionEvalContext): boolean {
  const site = ctx.site ? normalizeSite(ctx.site) : "";
  for (const raw of rules) {
    const rule = raw.trim();
    if (!rule) continue;
    if (rule.startsWith("browser_site:")) {
      const targetSite = normalizeSite(rule.slice("browser_site:".length));
      if (site && (site === targetSite || site.endsWith(`.${targetSite}`))) return true;
      continue;
    }
    if (rule.startsWith("browser_action:") && ctx.category) {
      if (rule.slice("browser_action:".length).trim() === ctx.category) return true;
      continue;
    }
    if (matchesPattern(rule, ctx.toolName)) return true;
  }
  return false;
}

export function permissionPolicyFilePath(homeDir: string): string {
  return join(homeDir, "permissions.json");
}

/** No implicit widening on malformed or missing new-format configuration. */
export function normalizeFileWriteAccess(raw: unknown): FileWriteAccess {
  if (raw === undefined) return { mode: "context" };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { mode: "directories", roots: [] };
  const scope = raw as Record<string, unknown>;
  if (scope.mode === "context") return { mode: "context" };
  if (scope.mode === "full") return { mode: "full" };
  if (scope.mode === "directories") return {
    mode: "directories",
    roots: [...new Set(normalizeStringList(scope.roots).filter(p => isAbsolute(p) && !p.includes("\0")).map(p => normalize(p)))],
  };
  return { mode: "directories", roots: [] };
}

export function sanitizePermissionPolicy(raw: unknown): PermissionPolicy {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return DEFAULT_PERMISSION_POLICY;
  const obj = raw as Record<string, unknown>;
  const mode = typeof obj.mode === "string" && VALID_MODES.has(obj.mode as PermissionMode)
    ? (obj.mode as PermissionMode)
    : "auto";
  return {
    schemaVersion: 1,
    mode,
    fileWriteAccess: normalizeFileWriteAccess(obj.fileWriteAccess),
    // S1 松绑（Owner 2026-12-19 权限正交化）：完全本机执行不再依附 skip 模式——它只要求文件写入
    // 授权本身是 full；mode 继续管浏览器/工具的询问节奏，红线 2 外发审批不受影响。
    localExecution: obj.localExecution === "full" && normalizeFileWriteAccess(obj.fileWriteAccess).mode === "full" ? "full" : "sandboxed",
    allowSites: normalizeStringList(obj.allowSites).map(normalizeSite),
    allowTools: normalizeStringList(obj.allowTools),
    allowCapabilities: normalizeStringList(obj.allowCapabilities),
    ask: normalizeStringList(obj.ask),
    deny: normalizeStringList(obj.deny),
  };
}

/** A separate explicit grant, not an alias for full ordinary-file writes. Independent of the ask mode. */
export function hasFullLocalExecution(policy: PermissionPolicy): boolean {
  return policy.localExecution === "full" && policy.fileWriteAccess?.mode === "full";
}

export function loadPermissionPolicy(filePath: string): PermissionPolicy {
  return readJsonFileSyncOrDefault<PermissionPolicy>(filePath, DEFAULT_PERMISSION_POLICY, sanitizePermissionPolicy);
}

// Explicit conversation grants (S1 松绑, Owner 2026-12-19): persisted next to the policy file so a
// preset survives an app restart. The in-memory maps stay the read cache; every write goes to disk.
const conversationPresets = new Map<string, Map<string, { preset: "default" | "full"; revision: number }>>();
const policyRevisions = new Map<string, number>();
const conversationRevisions = new Map<string, number>();
let revisionSequence = 0;
const conversationKey = (path: string, threadId: string): string => JSON.stringify([path, threadId]);
const presetsLoaded = new Set<string>();

/** The persisted conversation-preset file that belongs to one policy file. */
export function conversationPresetsFilePath(policyPath: string): string {
  return `${policyPath}.presets.json`;
}

interface PersistedPresets {
  readonly schemaVersion: 1;
  readonly sequence: number;
  readonly presets: Readonly<Record<string, { readonly preset: "default" | "full"; readonly revision: number }>>;
}

/** Reads the preset file of one policy path into the cache, once. Missing or malformed → nothing preset. */
function loadPresetsOnce(path: string): void {
  if (presetsLoaded.has(path)) return;
  presetsLoaded.add(path);
  const file = conversationPresetsFilePath(path);
  try {
    const raw = readJsonFileSyncOrDefault<Partial<PersistedPresets>>(
      file,
      { schemaVersion: 1, sequence: 0, presets: {} },
      (value: unknown) => (value && typeof value === "object" && !Array.isArray(value) ? value as Partial<PersistedPresets> : {}),
    );
    const sequence = typeof raw.sequence === "number" && Number.isSafeInteger(raw.sequence) ? raw.sequence : 0;
    revisionSequence = Math.max(revisionSequence, sequence);
    const map = conversationPresets.get(path) ?? new Map<string, { preset: "default" | "full"; revision: number }>();
    const entries = Array.isArray(raw.presets) ? {} : raw.presets ?? {};
    for (const [threadId, entry] of Object.entries(entries)) {
      if (!entry || (entry.preset !== "default" && entry.preset !== "full")) continue;
      if (typeof entry.revision !== "number" || !Number.isSafeInteger(entry.revision) || entry.revision <= 0) continue;
      map.set(threadId, { preset: entry.preset, revision: entry.revision });
      const existing = conversationRevisions.get(conversationKey(path, threadId)) ?? 0;
      conversationRevisions.set(conversationKey(path, threadId), Math.max(existing, entry.revision));
    }
    conversationPresets.set(path, map);
  } catch (error) {
    // A malformed preset file degrades to "nothing preset", never to a widened grant — but the
    // failure is not silent (E9): a read error like EACCES rethrown by the reader would otherwise
    // look identical to "no presets".
    console.warn(`[Jinn Permissions] conversation presets unavailable at ${path}`, error);
  }
}

export function conversationPermissionPreset(path: string, threadId: string): ConversationPermissionPreset {
  loadPresetsOnce(path);
  return conversationPresets.get(path)?.get(threadId)?.preset ?? "inherit";
}

export function permissionExecutionRevision(path: string, threadId: string): string {
  loadPresetsOnce(path);
  return JSON.stringify([policyRevisions.get(path) ?? 0, conversationRevisions.get(conversationKey(path, threadId)) ?? 0]);
}

export function setConversationPermissionPreset(path: string, threadId: string, preset: ConversationPermissionPreset): void {
  if (!["inherit", "default", "full"].includes(preset)) throw new Error("未知权限预设");
  loadPresetsOnce(path);
  let map = conversationPresets.get(path);
  if (!map) { map = new Map(); conversationPresets.set(path, map); }
  // Persist FIRST, then commit the in-memory cache: a failed write must not leave live
  // authorization moved while the disk (and the next restart) still holds the old grant (E9/I-2).
  const revision = revisionSequence + 1;
  const pending = new Map(map);
  if (preset === "inherit") pending.delete(threadId);
  else pending.set(threadId, { preset, revision });
  writeJsonFileSync(conversationPresetsFilePath(path), { schemaVersion: 1, sequence: revision, presets: Object.fromEntries(pending) } satisfies PersistedPresets);
  revisionSequence = revision;
  conversationRevisions.set(conversationKey(path, threadId), revision);
  conversationPresets.set(path, pending);
}

export function clearConversationPermissionPresets(path: string): void {
  loadPresetsOnce(path);
  // Fail-closed (I-2): if the empty-preset file cannot be written, the old (possibly "full") grants
  // would resurrect on the next restart. Refuse loudly instead of silently keeping them.
  const revision = revisionSequence + 1;
  writeJsonFileSync(conversationPresetsFilePath(path), { schemaVersion: 1, sequence: revision, presets: {} } satisfies PersistedPresets);
  conversationPresets.delete(path);
  revisionSequence = revision;
  policyRevisions.set(path, revision);
}

export function effectivePermissionPolicy(path: string, threadId: string): PermissionPolicy {
  const base = loadPermissionPolicy(path);
  const preset = conversationPermissionPreset(path, threadId);
  if (preset === "inherit") return base;
  return sanitizePermissionPolicy({
    ...base,
    mode: preset === "full" ? "skip" : "auto",
    fileWriteAccess: { mode: "full" },
    localExecution: preset === "full" ? "full" : "sandboxed",
  });
}

export function updatePermissionPolicy(
  filePath: string,
  patch: Partial<Omit<PermissionPolicy, "schemaVersion">>,
): PermissionPolicy {
  const current = loadPermissionPolicy(filePath);
  const next = sanitizePermissionPolicy({ ...current, ...patch, schemaVersion: 1 });
  writeJsonFileSync(filePath, next);
  return next;
}

export function grantSitePermission(filePath: string, site: string): PermissionPolicy {
  const clean = normalizeSite(site);
  if (!clean) return loadPermissionPolicy(filePath);
  const current = loadPermissionPolicy(filePath);
  if (current.allowSites.includes(clean)) return current;
  return updatePermissionPolicy(filePath, { allowSites: [...current.allowSites, clean] });
}

export function grantToolPermission(filePath: string, toolName: string): PermissionPolicy {
  const clean = toolName.trim();
  if (!clean) return loadPermissionPolicy(filePath);
  const current = loadPermissionPolicy(filePath);
  if (current.allowTools.includes(clean)) return current;
  return updatePermissionPolicy(filePath, { allowTools: [...current.allowTools, clean] });
}

export function revokeToolPermission(filePath: string, toolName: string): PermissionPolicy {
  const clean = toolName.trim();
  const current = loadPermissionPolicy(filePath);
  if (!clean || !current.allowTools.includes(clean)) return current;
  return updatePermissionPolicy(filePath, {
    allowTools: current.allowTools.filter((item) => item !== clean),
  });
}

export function extractGrantSiteFromPayload(payloadJson: string): string | null {
  try {
    const parsed = JSON.parse(payloadJson) as Record<string, unknown>;
    const site = typeof parsed.grantSite === "string" ? parsed.grantSite : typeof parsed.actionSite === "string" ? parsed.actionSite : "";
    return site.trim() ? normalizeSite(site) : null;
  } catch {
    return null;
  }
}

/**
 * Unified permission decision engine with explicit reason reporting.
 * Strict priority: deny > ask > readOnly > capability allowance > protected/checkpoint safeguard >
 * skip/allowlist > mode default.
 *
 * Irreversible outward actions (`isProtectedAction`) and hard checkpoints (`isCheckpoint`) are NEVER
 * auto-allowed by `skip` mode or coarse site/tool allowlists; they must reach the outward guardrail
 * (locks, idempotency, scoped approval/mandate, and audit). A capability the person allowed for good
 * (`allowCapabilities`) is the one exception, and only at that capability's own gate.
 */
export function evaluatePermissionDecision(
  policy: PermissionPolicy,
  ctx: PermissionEvalContext,
): PermissionDecisionDetail {
  if (matchesAnyRule(policy.deny, ctx)) return { decision: "deny", reason: "deny_rule" };
  if (matchesAnyRule(policy.ask, ctx)) return { decision: "ask", reason: "ask_rule" };
  if (ctx.isReadOnly) return { decision: "allow", reason: "read_only" };
  if (
    ctx.isCapabilityGate === true &&
    ctx.category !== undefined &&
    ctx.isCheckpoint !== true &&
    policy.allowCapabilities.includes(ctx.category)
  ) {
    return { decision: "allow", reason: "capability_allowlist" };
  }
  if (ctx.isCheckpoint || ctx.isProtectedAction) {
    return { decision: "ask", reason: "protected_default" };
  }
  if (policy.mode === "skip") return { decision: "allow", reason: "skip_mode" };

  const site = ctx.site ? normalizeSite(ctx.site) : "";
  const siteAllowed =
    site !== "" &&
    policy.allowSites.some((allowed) => site === allowed || site.endsWith(`.${allowed}`));
  if (siteAllowed) return { decision: "allow", reason: "site_allowlist" };

  const toolAllowed = policy.allowTools.some((allowed) => matchesPattern(allowed, ctx.toolName));
  if (toolAllowed) return { decision: "allow", reason: "tool_allowlist" };

  if (policy.mode === "manual") return { decision: "ask", reason: "manual_mode" };
  return { decision: "allow", reason: "auto_default" };
}

export function evaluatePermissionRule(
  policy: PermissionPolicy,
  ctx: PermissionEvalContext,
): PermissionDecision {
  return evaluatePermissionDecision(policy, ctx).decision;
}

/**
 * Whether the person's rules refuse this outright, whichever gate is about to ask. Refusing comes
 * before every other rule, so the answer is the same whatever else is true of the call.
 */
export function deniedByPolicy(
  policy: PermissionPolicy,
  ctx: Pick<PermissionEvalContext, "toolName" | "site" | "category">,
): boolean {
  return matchesAnyRule(policy.deny, { ...ctx, isReadOnly: false, isProtectedAction: true });
}

/** What the model is told when the person's rules refused a call. */
export function refusedByRules(toolName: string): string {
  return `权限策略已禁止此操作（${toolName}）；可在 ~/.jinn/permissions.json 中调整。`;
}
