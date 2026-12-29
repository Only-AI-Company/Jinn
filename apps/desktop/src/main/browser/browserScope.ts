import { randomUUID } from "node:crypto";
import {
  BROWSER_SCOPE_TOOL,
  scopeCardPayload,
  SENSITIVE_SITE_LABEL,
  sensitiveSiteKindOf,
  type BrowserIntent,
  type BrowserScopeDecision,
  type BrowserScopeRequest,
} from "@shared/hostBridge";
import { CHECKPOINT_CATEGORIES, MANDATE_CATEGORIES, SCRIPTS_CATEGORY, type BrowserMandateScope } from "@shared/browserMandate";
import type { ApprovalDecisionResult } from "@shared/hostBridge";
import type { ApprovalService } from "../safety/approvalService";

/**
 * "全权交给你": the boss asks once to handle kinds of action on the task's sites without confirming
 * each, and the person decides on one card.
 *
 * A `run` scope is kept as ordinary session grants. A `task` scope is kept as a mandate for the
 * host-resolved task (or one ordinary run) and browser identity. Money, deletion, public publishing and sharing are never part
 * of a task mandate, and are never offered as a run-wide waiver: each is its own checkpoint.
 * `scripts` is a high-privilege capability granted for this run only, never inside a task mandate.
 */

const CHECKPOINT_NOTE = "钱、删除、公开发布、分享不属于任务授权，仍然每次先问。";

/** How a request that nobody answered came back, apart from what was asked: the kind is kept, not one flag. */
type Unanswered = Pick<BrowserScopeDecision, "undecided" | "parked" | "appNote">;

/**
 * Nobody answered: no decision of the person's was taken. Read from who decided, not from a list of
 * statuses — a request handed back by an unattended run, a card that expired, and one the app held
 * back (the last sitting's outward records not settled, the vault locked) all come back without the
 * person's word. Until 2026-12-13 two statuses were listed, and a request the app held went back to
 * the boss as something the person had said.
 *
 * A request handed back by an unattended run is said apart (`parked`): what it asked for waits for
 * the person, as a step does, and the run's record counts it. A card that expired and a request the
 * app held wait for no one. Until 2026-12-14 all three came back as the one flag, and the run ended
 * as one that went well while a notification said a step was waiting.
 *
 * What the app said of a request it held is passed on apart, for the boss to tell the person, who
 * can undo a lock. A card that expired says only that nobody pressed it, and is not repeated.
 */
function unansweredBy(decision: ApprovalDecisionResult): Unanswered {
  if (decision.status === "approved" || decision.decidedByPerson === true) return {};
  const appHeldIt = decision.status === "held" || decision.status === "denied";
  return {
    undecided: true,
    ...(decision.status === "deferred" ? { parked: true as const } : {}),
    ...(appHeldIt && decision.note ? { appNote: decision.note } : {}),
  };
}

/** The person's words, and only when they are the person's: what the app said is passed on apart. */
function saidNote(decision: ApprovalDecisionResult, unanswered: Unanswered, besides: string | null): string | null {
  return [unanswered.undecided ? null : decision.note, besides].filter(Boolean).join(" ") || null;
}

/** What this needs from the host: where a scope is remembered, and whose card to show. */
export interface ScopeHost {
  readonly approvalService: Pick<ApprovalService, "hasGrant" | "requestApproval">;
  readonly threadIdOf: (sessionId: string) => string;
  /** The browser identity the task runs under. A switch is a new decision. */
  readonly profileIdOf?: (threadId: string) => Promise<string | undefined> | string | undefined;
  /** The partner a session works for, when it is a worker; undefined for the boss. */
  readonly partnerIdOf: (sessionId: string) => string | undefined;
  readonly partnerOfThread: (threadId: string) => Promise<string | undefined>;
  /** Actual task/run identity and the current run, resolved by the host. */
  readonly scopeIdOf?: (sessionId: string, threadId: string) => Promise<string | undefined> | string | undefined;
  readonly runIdOf?: (sessionId: string) => string | undefined;
  /** Where a `task` scope is kept. */
  readonly mandates?: {
    has(threadId: string, scope: BrowserMandateScope, scopeId?: string): boolean;
    grant(input: {
      readonly threadId: string;
      readonly scopeId: string;
      readonly profileId: string;
      readonly sites: readonly string[];
      readonly categories: readonly string[];
    }): unknown;
  };
}

/** Money and legal sites keep a declaration-free backstop: every changing step asks, and no task scope. */
function watchedSite(site: string): string | null {
  const kind = sensitiveSiteKindOf(site);
  return kind === "finance" || kind === "government" ? SENSITIVE_SITE_LABEL[kind] : null;
}

export async function requestBrowserScope(host: ScopeHost, sessionId: string, request: BrowserScopeRequest): Promise<BrowserScopeDecision> {
  const allowedSites = request.sites.filter((site) => watchedSite(site) === null);
  const refusedSites = request.sites.filter((site) => watchedSite(site) !== null);
  if (allowedSites.length === 0) {
    return {
      granted: [],
      refused: [...request.categories],
      refusedSites,
      ...(request.scripts === true ? { scriptsGranted: false } : {}),
      ...(request.upload === true ? { uploadGranted: false } : {}),
      note: `${refusedSites.map((site) => `${site}（${watchedSite(site)}）`).join("、")}：这里每一步都会先问你，不能一次全交给助手。`,
      // Nobody was shown a card for these kinds: the site is one where each step asks.
      undecided: true,
    };
  }
  const scoped = { ...request, sites: allowedSites };
  const decision = request.duration === "task" ? await requestTaskScope(host, sessionId, scoped) : await requestRunScope(host, sessionId, scoped);
  return refusedSites.length > 0 ? { ...decision, refusedSites: [...(decision.refusedSites ?? []), ...refusedSites] } : decision;
}

async function requestTaskScope(host: ScopeHost, sessionId: string, request: BrowserScopeRequest): Promise<BrowserScopeDecision> {
  const threadId = host.threadIdOf(sessionId);
  const profileId = (await host.profileIdOf?.(threadId)) ?? "";
  const delegable = (MANDATE_CATEGORIES as readonly BrowserIntent[]).filter((category) => request.categories.includes(category));
  const checkpoints = request.categories.filter((category) => CHECKPOINT_CATEGORIES.includes(category));
  const runId = host.runIdOf?.(sessionId);
  const scopeId = await host.scopeIdOf?.(sessionId, threadId);
  if (!scopeId || !profileId || !host.mandates || !runId || runId !== host.runIdOf?.(sessionId)) {
    return { granted: [], refused: [...request.categories], undecided: true,
      ...(request.scripts ? { scriptsGranted: false } : {}),
      ...(request.upload ? { uploadGranted: false } : {}),
      note: null, appNote: "当前运行或浏览器身份无法确认；没有建立任务授权，请逐项确认。" };
  }
  const effectiveDuration = scopeId.startsWith("task:") ? "task" as const : "run" as const;
  const scopeStillCurrent = async (): Promise<boolean> =>
    runId === host.runIdOf?.(sessionId) && scopeId === await host.scopeIdOf?.(sessionId, threadId)
    && profileId === await host.profileIdOf?.(threadId) && runId === host.runIdOf?.(sessionId);
  // What this task already delegated, under this identity, on every site it asks for: no new card.
  const covered = delegable.filter((category) =>
    request.sites.every((site) => host.mandates?.has(threadId, { profileId, site, category }, scopeId) === true),
  );
  const pending = delegable.filter((category) => !covered.includes(category));
  const uploadMissing =
    request.upload === true &&
    !request.sites.every((site) => host.mandates?.has(threadId, { profileId, site, category: "upload" }, scopeId) === true);
  const scopeOfScripts = (site: string) => ({ site, category: SCRIPTS_CATEGORY, ...(profileId ? { profileId } : {}) });
  const scriptsMissing =
    request.scripts === true && !request.sites.every((site) => host.approvalService.hasGrant(sessionId, scopeOfScripts(site)));

  if (pending.length === 0 && !scriptsMissing && !uploadMissing) {
    return {
      granted: covered,
      refused: checkpoints,
      effectiveDuration,
      note: checkpoints.length > 0 ? CHECKPOINT_NOTE : null,
      ...(request.scripts === true ? { scriptsGranted: true } : {}),
      ...(request.upload === true ? { uploadGranted: true } : {}),
    };
  }

  const decision = await ask(
    host,
    sessionId,
    { ...request, duration: effectiveDuration, categories: pending, scripts: scriptsMissing, upload: uploadMissing },
    scriptsMissing ? request.sites.map(scopeOfScripts) : [],
  );
  if (decision.status === "approved") {
    if (!await scopeStillCurrent()) {
      return { granted: [], refused: [...request.categories], undecided: true,
        ...(request.scripts ? { scriptsGranted: false } : {}),
        ...(request.upload ? { uploadGranted: false } : {}),
        note: null, appNote: "等待确认期间，任务、运行或浏览器身份已变化；本次授权未生效。" };
    }
    // Grant strictly what was presented on the card; upload is granted only when explicitly requested.
    const grantedMandateCategories = [...pending, ...(uploadMissing ? ["upload"] : [])];
    if (grantedMandateCategories.length > 0) {
      host.mandates.grant({ threadId, scopeId, profileId, sites: request.sites, categories: grantedMandateCategories });
    }
    return {
      granted: delegable.filter((category) => request.sites.every((site) =>
        host.mandates?.has(threadId, { profileId, site, category }, scopeId) === true) || pending.includes(category)),
      refused: checkpoints,
      effectiveDuration,
      note: [decision.note, checkpoints.length > 0 ? CHECKPOINT_NOTE : null].filter(Boolean).join(" ") || null,
      ...(request.scripts === true ? { scriptsGranted: true } : {}),
      ...(request.upload === true ? { uploadGranted: true } : {}),
    };
  }
  const unanswered = unansweredBy(decision);
  return {
    granted: covered,
    refused: [...pending, ...checkpoints],
    // What the person said, and no more: nothing was handed over, so the sentence about which kinds a
    // task never covers is not theirs to say here (the boss is told that rule on its own line). Until
    // 2026-12-13 it was joined to their words, and read back as "用户的话：<that sentence>".
    note: saidNote(decision, unanswered, null),
    ...(request.scripts === true ? { scriptsGranted: false } : {}),
    ...(request.upload === true ? { uploadGranted: false } : {}),
    ...unanswered,
  };
}

async function requestRunScope(host: ScopeHost, sessionId: string, request: BrowserScopeRequest): Promise<BrowserScopeDecision> {
  const threadId = host.threadIdOf(sessionId);
  const profileId = (await host.profileIdOf?.(threadId)) ?? "";
  const delegable = request.categories.filter((category) => !CHECKPOINT_CATEGORIES.includes(category));
  const checkpoints = request.categories.filter((category) => CHECKPOINT_CATEGORIES.includes(category));
  const scopeOf = (site: string, category: BrowserIntent) => ({ site, category, ...(profileId ? { profileId } : {}) });
  const scriptsScopeOf = (site: string) => ({ site, category: SCRIPTS_CATEGORY, ...(profileId ? { profileId } : {}) });

  const granted: BrowserIntent[] = [];
  const missing: Array<{ site: string; category: BrowserIntent }> = [];
  for (const site of request.sites) {
    for (const category of delegable) {
      if (host.approvalService.hasGrant(sessionId, scopeOf(site, category))) {
        if (!granted.includes(category)) granted.push(category);
      } else {
        missing.push({ site, category });
      }
    }
  }
  const scriptsMissing =
    request.scripts === true && !request.sites.every((site) => host.approvalService.hasGrant(sessionId, scriptsScopeOf(site)));
  if (missing.length === 0 && !scriptsMissing) {
    return {
      granted,
      refused: checkpoints,
      note: null,
      ...(request.scripts === true ? { scriptsGranted: true } : {}),
    };
  }

  const decision = await ask(
    host,
    sessionId,
    {
      ...request,
      categories: [...new Set(missing.map((entry) => entry.category))],
      duration: "run",
      scripts: scriptsMissing,
    },
    [...missing.map((entry) => scopeOf(entry.site, entry.category)), ...(scriptsMissing ? request.sites.map(scriptsScopeOf) : [])],
  );
  const unanswered = unansweredBy(decision);
  return decision.status === "approved"
    ? {
        granted: [...new Set([...granted, ...missing.map((entry) => entry.category)])],
        refused: checkpoints,
        note: decision.note ?? null,
        ...(request.scripts === true ? { scriptsGranted: true } : {}),
      }
    : {
        granted,
        refused: [...new Set([...missing.map((entry) => entry.category), ...checkpoints])],
        note: saidNote(decision, unanswered, null),
        ...(request.scripts === true ? { scriptsGranted: false } : {}),
        ...unanswered,
      };
}

async function ask(
  host: ScopeHost,
  sessionId: string,
  request: BrowserScopeRequest,
  grantsOnApprove: readonly { readonly site: string; readonly category: string; readonly profileId?: string }[],
) {
  const threadId = host.threadIdOf(sessionId);
  const kinds = [...request.categories, ...(request.upload ? ["upload"] : []), ...(request.scripts ? ["scripts"] : [])].join("、");
  return host.approvalService.requestApproval(
    {
      threadId,
      // A worker's request is its own, whoever's conversation the job came from.
      partnerId: host.partnerIdOf(sessionId) ?? (await host.partnerOfThread(threadId)) ?? "boss",
      toolName: BROWSER_SCOPE_TOOL,
      actionSummary: `${BROWSER_SCOPE_TOOL}: ${request.sites.join("、")}${kinds ? ` · ${kinds}` : ""}`,
      payloadJson: JSON.stringify(scopeCardPayload(request)),
      // One request, one card: a second request for the same scope is a new decision, not a replay of this one.
      idempotencyKey: `browser-scope:${randomUUID()}`,
      sessionId,
    },
    grantsOnApprove.length > 0 ? { grantsOnApprove } : {},
  );
}
