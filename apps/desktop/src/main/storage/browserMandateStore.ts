/**
 * Task-level browser mandates, kept in `~/.jinn/browser-mandates.json`: for one actual task or run, conversation and
 * browser identity, the sites a decision covered, which kinds of action may proceed without asking, and
 * until when.
 *
 * One record is one decision. Two decisions are never merged: sites from one and kinds from another
 * would add up to a permission the person never gave.
 *
 * A mandate is not a copy of an action and not a second approval system: it is read by the same
 * safety layer that reads the person's "always ask" rules, and every action it lets through is still
 * audited and idempotent. Finance and government sites are never stored here; the caller filters them.
 */

import { MANDATE_CATEGORIES, type BrowserMandate, type BrowserMandateScope } from "@shared/browserMandate";
import { readJsonFileSyncOrDefault, writeJsonFileSync } from "./atomicJsonStore";

const DEFAULT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const SCHEMA_VERSION = 4;

/** What a task may hand over: the delegated kinds, and the task's own files. Nothing else is stored. */
const DELEGABLE_CATEGORIES: readonly string[] = [...MANDATE_CATEGORIES, "upload"];

interface MandateFile {
  readonly schemaVersion: 4;
  readonly mandates: readonly BrowserMandate[];
}

const EMPTY: MandateFile = { schemaVersion: SCHEMA_VERSION, mandates: [] };

/** A site as the host names it: lower case, no scheme, no `www.`. */
function normalizeSite(raw: string): string {
  const text = raw.trim().toLowerCase();
  const withoutScheme = text.includes("://") ? text.slice(text.indexOf("://") + 3) : text;
  const host = withoutScheme.split("/")[0] ?? "";
  return host.replace(/^www\./u, "");
}

function parseMandate(value: unknown): BrowserMandate | null {
  if (typeof value !== "object" || value === null) return null;
  const raw = value as {
    threadId?: unknown;
    scopeId?: unknown;
    profileId?: unknown;
    sites?: unknown;
    categories?: unknown;
    createdAt?: unknown;
    expiresAt?: unknown;
  };
  if (typeof raw.threadId !== "string" || typeof raw.profileId !== "string" || typeof raw.scopeId !== "string" || !/^(task|run):.+$/u.test(raw.scopeId)) return null;
  const sites = Array.isArray(raw.sites)
    ? [...new Set(raw.sites.filter((site): site is string => typeof site === "string").map(normalizeSite).filter(Boolean))]
    : [];
  const categories = Array.isArray(raw.categories)
    ? [...new Set(raw.categories.filter((category): category is string => typeof category === "string" && DELEGABLE_CATEGORIES.includes(category)))]
    : [];
  if (sites.length === 0 || categories.length === 0) return null;
  if (typeof raw.createdAt !== "string" || !Number.isFinite(Date.parse(raw.createdAt))
    || typeof raw.expiresAt !== "string" || !Number.isFinite(Date.parse(raw.expiresAt))) return null;
  const createdAt = raw.createdAt;
  const expiresAt = raw.expiresAt;
  return { threadId: raw.threadId, scopeId: raw.scopeId, profileId: raw.profileId, sites, categories, createdAt, expiresAt };
}

function alive(mandate: BrowserMandate, now = Date.now()): boolean {
  const end = Date.parse(mandate.expiresAt);
  return Number.isFinite(end) && end > now;
}

function parseFile(value: unknown): MandateFile {
  if (typeof value !== "object" || value === null) return EMPTY;
  const raw = value as { schemaVersion?: unknown; mandates?: unknown };
  // Version 1 kept one record per site without an identity, and version 2 merged every decision of a
  // conversation into one record, which let a later grant widen an earlier one. Version 3 lacks a task/run identity. None is
  // reinterpreted: what was delegated under them is asked for again.
  if (raw.schemaVersion !== SCHEMA_VERSION) return EMPTY;
  const mandates = Array.isArray(raw.mandates)
    ? raw.mandates.flatMap((entry) => {
        const mandate = parseMandate(entry);
        return mandate && alive(mandate) ? [mandate] : [];
      })
    : [];
  return { schemaVersion: SCHEMA_VERSION, mandates };
}

function sameMembers(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((member) => right.includes(member));
}

export class BrowserMandateStore {
  constructor(private readonly filePath: string) {}

  /**
   * Records one decision: these sites and these kinds, for this conversation and identity. A decision
   * given again only renews its own record; a different one gets a record of its own.
   */
  grant(input: {
    readonly threadId: string;
    readonly scopeId: string;
    readonly profileId: string;
    readonly sites: readonly string[];
    readonly categories: readonly string[];
    readonly ttlMs?: number;
  }): readonly BrowserMandate[] {
    const sites = [...new Set(input.sites.map(normalizeSite).filter(Boolean))];
    const categories = [...new Set(input.categories.filter((category) => DELEGABLE_CATEGORIES.includes(category)))];
    if (!/^(task|run):.+$/u.test(input.scopeId) || !input.profileId || sites.length === 0 || categories.length === 0) return this.list(input.threadId);
    const now = Date.now();
    const expiresAt = new Date(now + (input.ttlMs ?? DEFAULT_TTL_MS)).toISOString();
    const current = this.read().mandates;
    const sameDecision = current.find(
      (mandate) =>
        mandate.threadId === input.threadId &&
        mandate.scopeId === input.scopeId &&
        mandate.profileId === input.profileId &&
        sameMembers(mandate.sites, sites) &&
        sameMembers(mandate.categories, categories),
    );
    const mandates = sameDecision
      ? current.map((mandate) => (mandate === sameDecision ? { ...mandate, expiresAt } : mandate))
      : [
          ...current,
          {
            threadId: input.threadId,
            scopeId: input.scopeId,
            profileId: input.profileId,
            sites,
            categories,
            createdAt: new Date(now).toISOString(),
            expiresAt,
          },
        ];
    return this.write(mandates);
  }

  /** Whether this conversation, under this identity, delegated this kind on this site. */
  has(threadId: string, scope: BrowserMandateScope, scopeId?: string): boolean {
    if (!scopeId) return false;
    const site = normalizeSite(scope.site);
    return this.read().mandates.some(
      (mandate) =>
        mandate.threadId === threadId &&
        mandate.scopeId === scopeId &&
        mandate.profileId === scope.profileId &&
        mandate.sites.includes(site) &&
        mandate.categories.includes(scope.category),
    );
  }

  list(threadId?: string): readonly BrowserMandate[] {
    const mandates = this.read().mandates;
    return threadId ? mandates.filter((mandate) => mandate.threadId === threadId) : mandates;
  }

  /** Takes back one site's delegation, or every mandate of a conversation. */
  revoke(threadId: string, site?: string, scopeId?: string, profileId?: string): readonly BrowserMandate[] {
    const normalized = site ? normalizeSite(site) : undefined;
    const kept = this.read().mandates.flatMap((mandate) => {
      if (mandate.threadId !== threadId || (scopeId !== undefined && mandate.scopeId !== scopeId)
        || (profileId !== undefined && mandate.profileId !== profileId)) return [mandate];
      const sites = normalized === undefined ? [] : mandate.sites.filter((entry) => entry !== normalized);
      return sites.length > 0 ? [{ ...mandate, sites }] : [];
    });
    return this.write(kept);
  }

  revokeScope(scopeId: string): void {
    const current = this.read().mandates;
    const kept = current.filter((mandate) => mandate.scopeId !== scopeId);
    if (kept.length !== current.length) this.write(kept);
  }

  discardPriorRunScopes(): void {
    const current = this.read().mandates;
    const kept = current.filter((m) => !m.scopeId.startsWith("run:"));
    if (kept.length !== current.length) this.write(kept);
  }

  revokeTask(taskId: string): void {
    const prefix = "task:" + taskId;
    const current = this.read().mandates;
    const kept = current.filter((m) => m.scopeId !== prefix && !m.scopeId.startsWith(prefix + ":"));
    if (kept.length !== current.length) this.write(kept);
  }

  private read(): MandateFile {
    return parseFile(readJsonFileSyncOrDefault<unknown>(this.filePath, null));
  }

  private write(mandates: readonly BrowserMandate[]): readonly BrowserMandate[] {
    const file: MandateFile = { schemaVersion: SCHEMA_VERSION, mandates };
    writeJsonFileSync(this.filePath, file);
    return mandates;
  }
}
