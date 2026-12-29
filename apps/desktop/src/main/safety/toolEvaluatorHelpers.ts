import { siteOfUrl } from "@jinn/host-sdk";
import type {
  ApprovalDecisionResult,
  ApprovalGrantScope,
  SafetyToolEvaluationInput,
  SafetyToolEvaluationResult,
  ToolRiskClassification,
} from "@shared/hostBridge";
import type { PermissionPolicy } from "@shared/domain";
import { notDoneReason, stopKindOf } from "./notDone";
import { deniedByPolicy, evaluatePermissionRule, refusedByRules } from "./permissionPolicy";
import { computeProposalInputDigest } from "./redlines";
import type { ToolEvaluatorDeps } from "./toolEvaluator";

/** What the evaluator already knows about an irreversible call when its word is to be had. */
export interface IrreversibleCallFacts {
  readonly threadId: string;
  readonly idempotencyKey: string;
  readonly risk: ToolRiskClassification | undefined;
  /** What the person may also allow for the rest of the run. */
  readonly grant: ApprovalGrantScope | undefined;
  readonly allowedForRun: boolean;
  readonly allowedByMandate: boolean;
  /** As a tool the person said is always fine, and not one their rules say to ask about. */
  readonly allowedAsTool: boolean;
}

/**
 * The word that lets an irreversible call go out. Allowed already — for the run by the person, by a
 * task's mandate, or as a tool said to be always fine — the decision is theirs from before, so they
 * are not asked again, and the locks and the audit of an outward action stay as they are. Otherwise
 * a card: nobody approves a click by reading `{"action":"click","ref":"e2"}`, so what it lands on goes
 * with the arguments, and the kind and the site ride along so the surface can offer "the same may go
 * unasked from now on".
 */
export async function wordForIrreversibleCall(
  deps: ToolEvaluatorDeps,
  req: SafetyToolEvaluationInput,
  facts: IrreversibleCallFacts,
): Promise<{ readonly decision: ApprovalDecisionResult; readonly actionSummary: string }> {
  const payloadJson = JSON.stringify(req.input);
  const shownPayload = JSON.stringify({
    ...req.input,
    // What kind of action it is, in words, and when the asking is the person's own rule.
    ...(facts.risk?.labelHint ? { actionKind: facts.risk.labelHint } : {}),
    ...(facts.risk?.alwaysAsk ? { alwaysAsk: true } : {}),
    ...(facts.risk?.targetLabel ? { targetLabel: facts.risk.targetLabel } : {}),
    ...(facts.grant ? { grantSite: facts.grant.site, grantCategory: facts.grant.category } : {}),
  });
  const labelHint = facts.risk?.labelHint ? ` [${facts.risk.labelHint}]` : "";
  const actionSummary = `${req.toolName}${labelHint}: ${payloadJson.slice(0, 180)}`;
  const decision: ApprovalDecisionResult = facts.allowedForRun
    ? { approvalId: "grant:same-site", status: "approved", note: null }
    : facts.allowedByMandate
      ? { approvalId: "mandate:task", status: "approved", note: null }
      : facts.allowedAsTool
        ? { approvalId: "grant:mcp-tool", status: "approved", note: null }
        : await deps.approvalService.requestApproval(
            {
              threadId: facts.threadId,
              // A worker's outward action is its own, whoever's conversation the job came from.
              partnerId: deps.resolvePartnerId(req.sessionId) ?? (await deps.repos.getThread(facts.threadId))?.partnerId ?? "boss",
              toolName: req.toolName,
              actionSummary,
              payloadJson: shownPayload,
              idempotencyKey: facts.idempotencyKey,
              sessionId: req.sessionId,
            },
            {
              // The "always allow" grant must never be offered for a tool that declares itself destructive.
              destructive: req.annotations?.destructiveHint === true,
              grant: facts.grant,
              // The arguments as the model gave them — not the card's, which carry what the surface
              // adds — are what a run that resumes replays, and what it is matched by.
              proposal: { inputDigest: computeProposalInputDigest(req.toolName, req.input), rawInputJson: payloadJson },
            },
          );
  return { decision, actionSummary };
}

/**
 * A page script is a capability, not a message: it runs as the page but does not, by itself, send
 * anything out. It is asked on its own, may be allowed for the rest of one run, and never rides on a
 * task mandate. Because nothing leaves at approval time it takes none of an outward action's
 * barriers — no duplicate lock and no `action_audit` row — so reading the same page twice is not a
 * replay of an outward call.
 */
export async function evaluateCapabilityGate(
  deps: ToolEvaluatorDeps,
  req: SafetyToolEvaluationInput,
  threadId: string,
  rewrittenPath: string | undefined,
  risk: ToolRiskClassification,
): Promise<SafetyToolEvaluationResult> {
  const category = risk.capability ?? "";
  const site = risk.capabilitySite ?? "";
  const scope = site && category
    ? { site, category, ...(risk.capabilityProfile ? { profileId: risk.capabilityProfile } : {}) }
    : undefined;
  const offered = scope && !risk.alwaysAsk ? scope : undefined;
  if (offered && deps.approvalService.hasGrant(req.sessionId, offered)) {
    return { allow: true, threadId, rewrittenPath };
  }

  const payloadJson = JSON.stringify({
    ...req.input,
    ...(risk.labelHint ? { actionKind: risk.labelHint } : {}),
    ...(risk.targetLabel ? { targetLabel: risk.targetLabel } : {}),
    // Said on the card only when it can really be had: a step the person is always asked about, or a
    // site where every step is, offers no way to go unasked.
    ...(offered ? { grantSite: offered.site, grantCategory: offered.category } : {}),
  });
  const thread = await deps.repos.getThread(threadId);
  const decision = await deps.approvalService.requestApproval(
    {
      threadId,
      partnerId: deps.resolvePartnerId(req.sessionId) ?? thread?.partnerId ?? "boss",
      toolName: req.toolName,
      actionSummary: `${req.toolName}${risk.labelHint ? ` [${risk.labelHint}]` : ""}: ${JSON.stringify(req.input).slice(0, 180)}`,
      payloadJson,
      idempotencyKey: `browser-scripts:${req.sessionId}:${req.toolCallId}`,
      sessionId: req.sessionId,
    },
    offered ? { grant: offered } : {},
  );
  if (decision.status !== "approved") {
    return {
      allow: false,
      stopped: stopKindOf(decision),
      threadId,
      rewrittenPath,
      reason: notDoneReason(decision),
    };
  }
  return { allow: true, threadId, rewrittenPath, approvalId: decision.approvalId };
}

/** The script on its own, apart from the action it names: what its own card and grant are about. */
function scriptAlone(risk: ToolRiskClassification): ToolRiskClassification {
  return {
    irreversibleOutward: true,
    capability: risk.capability,
    capabilitySite: risk.capabilitySite,
    ...(risk.capabilityProfile ? { capabilityProfile: risk.capabilityProfile } : {}),
    ...(risk.alwaysAsk ? { alwaysAsk: true } : {}),
    ...(risk.actionSite ? { actionSite: risk.actionSite } : {}),
    ...(risk.actionProfile ? { actionProfile: risk.actionProfile } : {}),
    labelHint: risk.capabilityLabel ?? risk.labelHint,
    ...(risk.targetLabel ? { targetLabel: risk.targetLabel } : {}),
  };
}

/**
 * A page script is two permissions, and both must hold: the script itself — it runs as the page, is
 * asked about on its own and may be allowed for one run, never by a task — and the outward action it
 * says it will do, which goes on to its own card, grant, mandate, lock and record. Whichever is
 * refused stops the call before anyone is asked; the script is asked about first, and only then is
 * the action decided. A script that names no action is the capability alone: it sends nothing, so it
 * takes no duplicate lock and leaves no outward `action_audit` row. Until 2026-12-14 one permission
 * stood for both, each way round: a script allowed for good let a purchase through unasked, and a
 * delegated sending let the script run without a word about the script.
 *
 * Returns what ends the call — refused, parked, or a script that needed no action — and `undefined`
 * when the call goes on to be decided as the action it names.
 */
export async function wordForTheScript(
  deps: ToolEvaluatorDeps,
  req: SafetyToolEvaluationInput,
  threadId: string,
  rewrittenPath: string | undefined,
  risk: ToolRiskClassification,
  policy: PermissionPolicy,
): Promise<SafetyToolEvaluationResult | undefined> {
  const capability = risk.capability;
  if (capability === undefined) return undefined;
  const said = evaluatePermissionRule(policy, {
    toolName: req.toolName,
    site: risk.capabilitySite ?? risk.actionSite,
    category: capability,
    isReadOnly: false,
    isProtectedAction: true,
    isCheckpoint: risk.alwaysAsk === true,
    isCapabilityGate: true,
  });
  const actionRefused =
    risk.category !== undefined &&
    deniedByPolicy(policy, { toolName: req.toolName, site: risk.actionSite ?? risk.grantSite, category: risk.category });
  if (said === "deny" || actionRefused) {
    return { allow: false, stopped: "blocked", threadId, rewrittenPath, reason: refusedByRules(req.toolName) };
  }
  if (risk.category === undefined) {
    if (said === "allow") return { allow: true, threadId, rewrittenPath };
    return evaluateCapabilityGate(deps, req, threadId, rewrittenPath, risk);
  }
  if (said === "allow") return undefined;
  const script = await evaluateCapabilityGate(deps, req, threadId, rewrittenPath, scriptAlone(risk));
  return script.allow ? undefined : script;
}

/**
 * Reversible / non-outward tool that the person asked to confirm (e.g. manual mode or explicit ask rule):
 * asks once without taking an outward duplicate lock or writing an irreversible `action_audit` row.
 */
export async function evaluateReversibleAskGate(
  deps: ToolEvaluatorDeps,
  req: SafetyToolEvaluationInput,
  threadId: string,
  rewrittenPath: string | undefined,
): Promise<SafetyToolEvaluationResult> {
  const thread = await deps.repos.getThread(threadId);
  const payloadJson = JSON.stringify(req.input);
  const decision = await deps.approvalService.requestApproval(
    {
      threadId,
      partnerId: deps.resolvePartnerId(req.sessionId) ?? thread?.partnerId ?? "boss",
      toolName: req.toolName,
      actionSummary: `${req.toolName}: ${payloadJson.slice(0, 180)}`,
      payloadJson,
      idempotencyKey: `ask:${req.sessionId}:${req.toolCallId}`,
      sessionId: req.sessionId,
    },
    { destructive: false },
  );
  if (decision.status !== "approved") {
    return {
      allow: false,
      stopped: stopKindOf(decision),
      threadId,
      rewrittenPath,
      reason: notDoneReason(decision),
    };
  }
  return { allow: true, threadId, rewrittenPath, approvalId: decision.approvalId };
}

/**
 * Whether the page (or the identity it is open as) is no longer the one the person answered about.
 * A navigation is judged by where it is going, so the page it is leaving says nothing about it.
 */
export async function pageMovedUnderApproval(
  deps: ToolEvaluatorDeps,
  threadId: string,
  req: SafetyToolEvaluationInput,
  risk: ToolRiskClassification | undefined,
): Promise<boolean> {
  if (!deps.getActiveBrowserPage || !risk?.actionSite) return false;
  if (req.toolName === "mcp__browser__browser_navigate") return false;
  const page = await deps.getActiveBrowserPage(threadId).catch(() => null);
  // Unreadable is not a mismatch: the call itself will find out, and blocking on a transient read
  // failure would turn a harmless retry into a dead end.
  if (!page) return false;
  if (siteOfUrl(page.url) !== risk.actionSite) return true;
  return risk.actionProfile !== undefined && risk.actionProfile !== (page.profileId ?? "");
}
