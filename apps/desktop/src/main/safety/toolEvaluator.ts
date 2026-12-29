import {
  browserIntentOf,
  CHECKPOINT_INTENTS,
  missingBrowserIntentText,
  needsBrowserIntent,
  type BrowserIntent,
} from "@jinn/host-sdk";
import type {
  SafetyToolEvaluationInput,
  SafetyToolEvaluationResult,
  ToolRiskClassification,
  ToolRiskClassifier,
} from "@shared/hostBridge";
import type { PermissionPolicy } from "@shared/domain";
import type { ConfigStore } from "../storage/configStore";
import type { JinnRepositories } from "../storage/repositories";
import type { ApprovalService } from "./approvalService";
import {
  canonicalizeToolPath,
  checkReadPathPolicy,
  checkWorkerReadPathPolicy,
  checkWritePathPolicy,
  isPathInsideWorkspaces,
} from "./pathPolicy";
import {
  computeActionIdempotencyKey,
  computeOutwardActionFingerprint,
  isIrreversibleOutwardTool,
} from "./redlines";
import { hasValidApprovedToolGrant, resolveMcpServerTrust } from "./toolGrants";
import { NOT_DONE_LEAD, notDoneReason, stopKindOf } from "./notDone";
import { OUTWARD_HELD_NOTE } from "./approvalNotes";
import { evaluateReversibleAskGate, pageMovedUnderApproval, wordForIrreversibleCall, wordForTheScript } from "./toolEvaluatorHelpers";
import {
  DEFAULT_PERMISSION_POLICY,
  evaluatePermissionDecision,
  loadPermissionPolicy,
  permissionPolicyFilePath,
  refusedByRules,
} from "./permissionPolicy";

/** An approved outward call that has not reported its result yet: what holds the duplicate lock, and whose it is. */
export interface InflightApprovedCall {
  readonly fingerprint: string;
  readonly sessionId: string;
  readonly idempotencyKey?: string;
  /** A delegated approval must still exist when the browser actually leaves its execution queue. */
  readonly verifyDelegation?: () => Promise<boolean>;
}

/**
 * In-flight calls are keyed by session as well: two providers may both number their calls `call_1`,
 * and one session's report must not give back another's duplicate lock.
 */
export function inflightKey(sessionId: string, toolCallId: string): string {
  return `${sessionId}\u0000${toolCallId}`;
}

export interface ToolEvaluatorDeps {
  readonly configStore: ConfigStore;
  readonly repos: JinnRepositories;
  readonly approvalService: ApprovalService;
  readonly resolveThreadId: (sessionIdOrThreadId: string, sessionFile?: string | null) => string;
  readonly getAuthorizedWorkspaces: (rawThreadId: string) => Promise<readonly string[]>;
  readonly permissionPolicyForSession?: (sessionId: string, threadId: string) => PermissionPolicy;
  /** The classifiers of the session that is calling: each session keeps the ones it started with. */
  readonly resolvePartnerId: (sessionId: string) => string | undefined;
  /** True when `sessionId` is a delegated background worker (blocks reading Boss `~/.jinn` data). */
  readonly isDelegatedWorker?: (sessionId: string) => boolean;
  /** The classifiers of the session that is calling, by tool name: it keeps the ones it started with. */
  readonly riskClassifiersFor: (sessionId: string) => ReadonlyMap<string, readonly ToolRiskClassifier[]>;
  /** True only when the active `"browser"` MCP server is Jinn's own builtin Playwright MCP host. */
  readonly isBuiltinBrowserMcpActive?: () => boolean;
  /** Task-level delegations by conversation: sending, logging in and uploading within a delegated task. */
  readonly browserMandates?: {
    has(threadId: string, scope: { readonly profileId: string; readonly site: string; readonly category: string }, scopeId?: string): boolean;
  };
  readonly browserScopeIdOf?: (sessionId: string, threadId: string) => Promise<string | undefined>;
  /**
   * The page the call will actually reach, read again after approval and before dispatch. A card the
   * person answered on page A must not be spent on page B, and not under another browser identity.
   */
  readonly getActiveBrowserPage?: (
    threadId: string,
  ) => Promise<{ readonly url: string; readonly profileId?: string } | null>;
  readonly inflightByCallId: Map<string, InflightApprovedCall>;
}

/**
 * Authoritative Redline 1, 2 & 3 evaluator.
 *
 * For in-process file tools (`read`, `write`, `edit`), every `input.path` is canonicalized
 * via `pathPolicy.ts` (Pi-parity lexical normalization + `realpathSync.native`) and returned
 * as `rewrittenPath` so `pi-ext-safety` rewrites `event.input.path` in-place: the exact path
 * checked here is the exact path executed by the tool.
 */
function formatWritableRootsHint(workspaces: readonly string[]): string {
  const unique = Array.from(new Set(workspaces.map((dir) => dir.trim()).filter(Boolean)));
  if (unique.length === 0) {
    return "当前会话未授权项目目录，仅允许写入系统临时目录。";
  }
  const shown = unique.slice(0, 6).join("、");
  const suffix = unique.length > 6 ? ` 等共 ${unique.length} 个目录` : "";
  return `当前允许写入的目录：${shown}${suffix}。`;
}

export async function evaluateSafetyToolCall(
  deps: ToolEvaluatorDeps,
  req: SafetyToolEvaluationInput,
): Promise<SafetyToolEvaluationResult> {
  const threadId = deps.resolveThreadId(req.sessionId, req.sessionFile);
  const workspaces = await deps.getAuthorizedWorkspaces(threadId);
  let rewrittenPath: string | undefined;

  // Redline 3: Never allow reading or uploading sensitive credential file contents (SSH/AWS/GPG/Keychain/Vault).
  // Delegated workers are additionally blocked from reading Boss `~/.jinn` private data (MEMORY.md,
  // sessions, SQLite DB, blobs) except an explicitly authorized light-app directory.
  const isDelegatedWorker = deps.isDelegatedWorker?.(req.sessionId) === true;
  const checkReadPath = (rawTargetPath: string) =>
    isDelegatedWorker
      ? checkWorkerReadPathPolicy(rawTargetPath, req.cwd, workspaces)
      : checkReadPathPolicy(rawTargetPath, req.cwd);

  if (
    req.toolName === "read" ||
    req.toolName === "grep" ||
    req.toolName === "find" ||
    req.toolName === "ls" ||
    req.toolName === "office_read_document"
  ) {
    const rawTarget = typeof req.input.path === "string" ? req.input.path : "";
    const targetPath =
      rawTarget || (req.toolName === "read" || req.toolName === "office_read_document" ? "" : req.cwd);
    if (targetPath) {
      const readCheck = checkReadPath(targetPath);
      if (rawTarget) rewrittenPath = readCheck.canonicalPath;
      if (!readCheck.allowed) {
        return {
          allow: false,
          stopped: "blocked",
          threadId,
          rewrittenPath,
          reason: readCheck.reason,
        };
      }
    }
  } else if (
    req.toolName === "mcp__browser__browser_file_upload" ||
    req.toolName === "mcp__browser__browser_drop"
  ) {
    const rawPaths = Array.isArray(req.input.paths)
      ? req.input.paths.filter((p): p is string => typeof p === "string" && p.trim().length > 0)
      : typeof req.input.path === "string" && req.input.path.trim().length > 0
        ? [req.input.path]
        : [];
    for (const rawPath of rawPaths) {
      const readCheck = checkReadPath(rawPath);
      if (!readCheck.allowed) {
        return {
          allow: false,
          stopped: "blocked",
          threadId,
          reason: readCheck.reason,
        };
      }
    }
  }

  // Redline 1: Workspace boundary + 4-category protected path policy for write / edit / bash
  if (req.toolName === "write" || req.toolName === "edit") {
    const targetPath = typeof req.input.path === "string" ? req.input.path : "";
    const canonical = targetPath ? canonicalizeToolPath(targetPath, req.cwd) : undefined;
    rewrittenPath = canonical;

    if (workspaces.length === 0) {
      return {
        allow: false,
        stopped: "blocked",
        threadId,
        rewrittenPath,
        reason:
          "当前执行没有有效写入授权，或授权已变更。请核对文件授权并在下一轮重试；原文件未受影响。",
      };
    }

    if (targetPath && canonical) {
      const writeCheck = checkWritePathPolicy(targetPath, req.cwd);
      if (!writeCheck.allowed) {
        return {
          allow: false,
          stopped: "blocked",
          threadId,
          rewrittenPath: writeCheck.canonicalPath,
          reason: writeCheck.reason,
        };
      }
      if (!isPathInsideWorkspaces(writeCheck.canonicalPath, workspaces, req.cwd)) {
        const allowedHint = formatWritableRootsHint(workspaces);
        return {
          allow: false,
          stopped: "blocked",
          threadId,
          rewrittenPath: writeCheck.canonicalPath,
          reason: `已阻止写入授权工作目录之外的路径（${writeCheck.canonicalPath}）。${allowedHint}请改写到上述允许目录内，或核对文件写入授权后再重试；原文件未受影响。`,
        };
      }
    }
  } else if (req.toolName === "bash" || req.toolName === "powershell") {
    if (workspaces.length === 0) {
      return {
        allow: false,
        stopped: "blocked",
        threadId,
        reason:
          "当前执行授权失效或不存在，未运行命令。请核对权限并在下一轮重试；本机文件未受影响。",
      };
    }
    if (!isPathInsideWorkspaces(req.cwd, workspaces, req.cwd)) {
      const allowedHint = formatWritableRootsHint(workspaces);
      return {
        allow: false,
        stopped: "blocked",
        threadId,
        reason: `已阻止执行本地命令：当前执行目录（${req.cwd}）不在已授权工作目录内。${allowedHint}请核对实际文件授权并在下一轮重试；本机文件未受影响。`,
      };
    }
    // Filesystem writes & credential reads inside bash are enforced at OS kernel level by Seatbelt
    // generated from the same `pathPolicy.ts` rules.
  }

  // Redline 2: Explicit user approval + scoped idempotency lock for irreversible outward actions
  // Dynamic risk classifiers are evaluated as a monotonic union (can only tighten, never relax).
  const sessionClassifiers = deps.riskClassifiersFor(req.sessionId);
  const classifiers = sessionClassifiers.get(req.toolName) ?? [];
  const browserExtensionActive =
    sessionClassifiers.has("mcp__browser__browser_click") &&
    (deps.isBuiltinBrowserMcpActive ? deps.isBuiltinBrowserMcpActive() : true);

  // A browser call that can change something says what it is going to do. One that says nothing is
  // handed back before anything is asked: nobody approves a call that will not run. The tool's own
  // definition refuses such a call first (the field is required there); this is the same rule held by
  // the host, so a call nobody can judge never runs because some other layer let it through.
  if (browserExtensionActive && needsBrowserIntent(req.toolName) && browserIntentOf(req.input) === null) {
    return {
      allow: false,
      stopped: "blocked",
      threadId,
      rewrittenPath,
      reason: missingBrowserIntentText(req.toolName),
    };
  }
  let dynamicRisk: ToolRiskClassification | undefined;
  for (const fn of classifiers) {
    const res = await fn(req.input);
    if (res.irreversibleOutward) {
      dynamicRisk = {
        irreversibleOutward: true,
        labelHint: res.labelHint ?? dynamicRisk?.labelHint,
        targetLabel: res.targetLabel ?? dynamicRisk?.targetLabel,
        category: res.category ?? dynamicRisk?.category,
        grantSite: res.grantSite ?? dynamicRisk?.grantSite,
        grantProfile: res.grantProfile ?? dynamicRisk?.grantProfile,
        mandateSite: res.mandateSite ?? dynamicRisk?.mandateSite,
        mandateCategory: res.mandateCategory ?? dynamicRisk?.mandateCategory,
        mandateProfile: res.mandateProfile ?? dynamicRisk?.mandateProfile,
        alwaysAsk: res.alwaysAsk ?? dynamicRisk?.alwaysAsk,
        capability: res.capability ?? dynamicRisk?.capability,
        capabilitySite: res.capabilitySite ?? dynamicRisk?.capabilitySite,
        capabilityProfile: res.capabilityProfile ?? dynamicRisk?.capabilityProfile,
        capabilityLabel: res.capabilityLabel ?? dynamicRisk?.capabilityLabel,
        actionSite: res.actionSite ?? dynamicRisk?.actionSite,
        actionProfile: res.actionProfile ?? dynamicRisk?.actionProfile,
      };
    }
  }

  const homeDir = deps.configStore.getPaths?.()?.homeDir;
  const permissionPolicy = deps.permissionPolicyForSession?.(req.sessionId, threadId) ?? (homeDir
    ? loadPermissionPolicy(permissionPolicyFilePath(homeDir))
    : DEFAULT_PERMISSION_POLICY);

  // A page script is two permissions — the script itself and the action it names — and both must hold.
  const script = dynamicRisk?.capability
    ? await wordForTheScript(deps, req, threadId, rewrittenPath, dynamicRisk, permissionPolicy)
    : undefined;
  if (script) return script;

  // Checkpoints — money, deletion, public publishing, sharing — are never covered by a word given
  // earlier in this conversation or this run. The classifier already withholds the grant for them;
  // this is the same rule held here, so a classifier mistake cannot create a standing permission.
  const checkpoint = dynamicRisk?.category !== undefined && CHECKPOINT_INTENTS.includes(dynamicRisk.category as BrowserIntent);

  // The person's word for this run: this kind of action on this site goes unasked. Never for
  // anything without both a kind and a site — an upload names files, not a kind of action to repeat —
  // and never for a step they said to always be asked about.
  const grantScope =
    dynamicRisk?.irreversibleOutward && dynamicRisk.category && dynamicRisk.grantSite && !dynamicRisk.alwaysAsk && !checkpoint
      ? {
          site: dynamicRisk.grantSite,
          category: dynamicRisk.category,
          ...(dynamicRisk.grantProfile ? { profileId: dynamicRisk.grantProfile } : {}),
        }
      : undefined;
  const allowedForThisRun = grantScope !== undefined && deps.approvalService.hasGrant(req.sessionId, grantScope);

  // What the person delegated for the whole task: sending, logging in and handing over a task file
  // on this site go unasked while the mandate lasts. Money, deletion, public publishing and sharing
  // never carry a mandate, so they still reach the card below.
  const mandateScope =
    dynamicRisk?.irreversibleOutward && dynamicRisk.mandateSite && dynamicRisk.mandateCategory && !dynamicRisk.alwaysAsk && !checkpoint
      ? {
          profileId: dynamicRisk.mandateProfile ?? "",
          site: dynamicRisk.mandateSite,
          category: dynamicRisk.mandateCategory,
        }
      : undefined;
  const mandateScopeId = mandateScope ? await deps.browserScopeIdOf?.(req.sessionId, threadId) : undefined;
  const allowedByMandate = mandateScope !== undefined && deps.browserMandates?.has(threadId, mandateScope, mandateScopeId) === true;
  const mandateStillValid = async (): Promise<boolean> =>
    mandateScope !== undefined
      && mandateScopeId === await deps.browserScopeIdOf?.(req.sessionId, threadId)
      && deps.browserMandates?.has(threadId, mandateScope, mandateScopeId) === true;

  // A configured MCP server's policy decides the default; the builtin browser keeps its own
  // intent-based model, and a tool whose server cannot be resolved stays strict.
  const mcpTrust =
    req.toolName.startsWith("mcp__") && !req.toolName.startsWith("mcp__browser__")
      ? resolveMcpServerTrust(deps.configStore.getPaths().piMcpFile, req.toolName, deps.configStore)
      : undefined;

  const irreversible = isIrreversibleOutwardTool(req.toolName, req.input, {
    annotations: req.annotations,
    dynamicRisk,
    browserExtensionActive,
    mcpTrust,
  });

  // Server-signature-bound user-approved non-destructive MCP tool allowlist ("always allow this tool")
  const isUserPreApprovedMcp =
    irreversible &&
    req.toolName.startsWith("mcp__") &&
    req.annotations?.destructiveHint !== true &&
    !dynamicRisk?.irreversibleOutward &&
    hasValidApprovedToolGrant(deps.configStore, deps.configStore.getPaths().piMcpFile, req.toolName);

  const isTrustedReadOnlyHint =
    !irreversible &&
    req.annotations?.readOnlyHint === true &&
    (!req.toolName.startsWith("mcp__") || mcpTrust === "standard");
  const isReadOnlyCall =
    isTrustedReadOnlyHint ||
    (!irreversible &&
      (req.toolName === "read" ||
        req.toolName === "mcp__browser__browser_navigate" ||
        browserIntentOf(req.input) === "read" ||
        /(?:^|_)(read|list|search|find|snapshot|get|describe|status)(?:$|_)/i.test(req.toolName)));
  const policyDetail = evaluatePermissionDecision(permissionPolicy, {
    toolName: req.toolName,
    site: dynamicRisk?.actionSite ?? dynamicRisk?.grantSite,
    category: dynamicRisk?.category,
    isReadOnly: isReadOnlyCall,
    isProtectedAction: irreversible,
    // Managed browser tools may carry MCP-level `destructiveHint: true` even when `pi-ext-browser`
    // classified an edit/read intent as safe (`irreversible === false`); only treat `destructiveHint`
    // as a checkpoint when the call is actually classified as irreversible.
    isCheckpoint: checkpoint || dynamicRisk?.alwaysAsk === true || (irreversible && req.annotations?.destructiveHint === true),
  });
  const policyDecision = policyDetail.decision;
  if (policyDecision === "deny") {
    return {
      allow: false,
      stopped: "blocked",
      threadId,
      rewrittenPath,
      reason: refusedByRules(req.toolName),
    };
  }

  // Reversible / non-outward tool that the person asked to confirm (e.g. manual mode or explicit ask rule).
  if (!irreversible && policyDecision === "ask") {
    return evaluateReversibleAskGate(deps, req, threadId, rewrittenPath);
  }

  // Every irreversible outward action passes through the unified guardrail (locks, idempotency,
  // scoped approval/pre-approval check, page-drift check, and persistent pre-dispatch audit).
  if (irreversible) {
    // Held for an action allowed beforehand as much as for one about to be asked for: a mandate or
    // an always-allowed tool outlives the app, and this gate opens once the app knows what became
    // of the outward actions it was doing when it last quit.
    if (await deps.approvalService.outwardHeld()) {
      return { allow: false, stopped: "blocked", threadId, rewrittenPath, reason: OUTWARD_HELD_NOTE };
    }
    const fingerprint = computeOutwardActionFingerprint(threadId, req.toolName, req.input);
    if (!deps.approvalService.acquireInflightLock(fingerprint)) {
      return {
        allow: false,
        stopped: "blocked",
        threadId,
        rewrittenPath,
        reason: `并发去重锁已阻止重复的不可逆外发调用（${req.toolName}）；同类操作正在审批或执行中。`,
      };
    }

    const idempotencyKey = computeActionIdempotencyKey(threadId, req.toolName, req.input, req.runKey);

    try {
      const prior = await deps.approvalService.checkIdempotency(idempotencyKey);
      if (prior && prior.status === "committed") {
        deps.approvalService.releaseInflightLock(fingerprint);
        return {
          allow: false,
          stopped: "blocked",
          threadId,
          rewrittenPath,
          reason: `幂等锁已阻止重复执行（${req.toolName}）；内容相同的该操作已于 ${prior.createdAt} 提交成功，未被再次执行。`,
        };
      }
      if (prior && (prior.status === "pending" || prior.status === "unknown")) {
        deps.approvalService.releaseInflightLock(fingerprint);
        return {
          allow: false,
          stopped: "blocked",
          threadId,
          rewrittenPath,
          reason: `幂等锁已阻止盲目重发（${req.toolName}，当前审计状态：${prior.status === "pending" ? "执行中" : "结果未知"}）；该操作已于 ${prior.createdAt} 发出但结果未确认，请先核验目标平台状态（如已发送列表或目标回执）后再决定是否在新一轮发起。`,
        };
      }

      // Allowed already — for the run, by a task, or as a tool said to be always fine — or a card.
      const { decision, actionSummary } = await wordForIrreversibleCall(deps, req, {
        threadId,
        idempotencyKey,
        risk: dynamicRisk,
        grant: grantScope,
        allowedForRun: allowedForThisRun,
        allowedByMandate,
        allowedAsTool: isUserPreApprovedMcp && policyDetail.reason !== "ask_rule",
      });

      if (decision.status !== "approved") {
        deps.approvalService.releaseInflightLock(fingerprint);
        return {
          allow: false,
          // Nobody refused: an unattended run parks the step and carries on, and a held action waits.
          stopped: stopKindOf(decision),
          threadId,
          rewrittenPath,
          reason: notDoneReason(decision),
        };
      }

      // The card was answered while the browser may have moved on. A decision about page A, or about
      // the person's account there, is not a decision about page B: nothing is dispatched, and no
      // outward audit row is left behind, because nothing left.
      if (await pageMovedUnderApproval(deps, threadId, req, dynamicRisk)) {
        deps.approvalService.releaseInflightLock(fingerprint);
        return {
          allow: false,
          stopped: "blocked",
          threadId,
          rewrittenPath,
          // The same lead as every other call that was held back: the timeline and the run's record read it as not done, not failed.
          reason: `${NOT_DONE_LEAD}等待确认期间，浏览器页面或身份已经变了，你批准的不是当前页面。请在当前页面核对后重新发起；没有任何外部改动。`,
        };
      }

      if (decision.approvalId === "mandate:task" && !await mandateStillValid()) {
        deps.approvalService.releaseInflightLock(fingerprint);
        return { allow: false, stopped: "blocked", threadId, rewrittenPath,
          reason: `${NOT_DONE_LEAD}任务授权已变更、撤回或过期，本次没有执行。请重新确认。` };
      }

      // Persist pre-dispatch intent BEFORE releasing control to `tool.execute()` so a crash,
      // forced stop, or network timeout leaves an auditable `pending` -> `unknown` barrier instead
      // of zero record.
      await deps.approvalService.recordActionAudit({
        idempotencyKey,
        approvalId: decision.approvalId,
        threadId,
        toolName: req.toolName,
        targetSummary: actionSummary,
        status: "pending",
        externalReceiptJson: JSON.stringify({ phase: "dispatched" }),
      });

      deps.inflightByCallId.set(inflightKey(req.sessionId, req.toolCallId), {
        fingerprint,
        sessionId: req.sessionId,
        idempotencyKey,
        ...(decision.approvalId === "mandate:task"
          ? { verifyDelegation: async () => await mandateStillValid() && !await pageMovedUnderApproval(deps, threadId, req, dynamicRisk) }
          : decision.approvalId === "grant:same-site" && grantScope
            ? { verifyDelegation: async () => deps.approvalService.hasGrant(req.sessionId, grantScope)
                && !await pageMovedUnderApproval(deps, threadId, req, dynamicRisk) }
            : {}),
      });
      return {
        allow: true,
        threadId,
        rewrittenPath,
        approvalId: decision.approvalId,
        idempotencyKey,
        actionSummary,
      };
    } catch (error) {
      deps.approvalService.releaseInflightLock(fingerprint);
      throw error;
    }
  }

  return { allow: true, threadId, rewrittenPath };
}
