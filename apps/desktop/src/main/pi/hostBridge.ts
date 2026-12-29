import type { NotificationInput, NotificationPage, NotificationRecord } from "@shared/notifications";
import { redactLikelySecrets } from "../storage/redaction";
import { existsSync, statSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { newId } from "@shared/ids";
import type { RunLifecycleRepository } from "../storage/runLifecycleRepository";
import {
  type JinnHostBridge,
  setJinnHostBridge,
  type ToolRiskClassifier,
  withCallDeadlines,
} from "@shared/hostBridge";
import type { AttachmentService } from "../attachments/attachmentService";
import { goalsBridge } from "./goalsBridge";
import { rhythmBridge } from "./rhythmBridge";
import type { DualProfileBrowserManager } from "../browser/browserManager";
import { requestBrowserScope } from "../browser/browserScope";
import type { PartnerManager } from "../partners/partnerManager";
import type { UserTerminalManager } from "../terminal/userTerminalManager";
import { ApprovalService } from "../safety/approvalService";
import { canonicalizeToolPath, isPathInsideWorkspaces } from "../safety/pathPolicy";
import { classifyAuditFailureStatus, isOutwardShellCommand } from "../safety/redlines";
import { evaluateSafetyToolCall, inflightKey, type InflightApprovedCall } from "../safety/toolEvaluator";
import { noteToolCallStopped } from "../safety/toolStops";
import type { RhythmTrigger } from "../domain/goalService";
import type { ArtifactService } from "../domain/artifactService";
import type { GoalService } from "../domain/goalService";
import type { TaskService } from "../domain/taskService";
import type { InboxService } from "../domain/inboxService";
import type { DomainChanges } from "../domain/domainChanges";
import type { BlobStore } from "../storage/blobStore";
import type { SkillDraftService } from "../storage/skillDraftService";
import type { ConfigStore } from "../storage/configStore";
import { BrowserMandateStore } from "../storage/browserMandateStore";
import type { OAuthLoopbackService } from "../storage/oauthLoopbackService";
import type { JinnRepositories } from "../storage/repositories";
import type { KeychainVault } from "../storage/vault";
import type { ExtensionManager } from "./extensionManager";
import { ExtensionConfigRegistry } from "./extensionConfigRegistry";
import { InboxSourceRegistry } from "./inboxSourceRegistry";
import { assertCollaborationDelegateGrants } from "./toolPolicy";
import type { PiSessionHost } from "./sessionHost";
import { onSessionRetired } from "./sessionRetire";
import { resolveThreadExecution, threadWorkspacePaths } from "./threadPaths";
import type { TurnTrustRegistry } from "./turnTrust";
import type { MemoryService } from "../memory/memoryService";
import type { MemorySearchIndex } from "../memory/memorySearchIndex";
import { parseResourceRef } from "@shared/resourceRefs";
import {
  archiveKnowledge,
  importKnowledge,
  listArchivedKnowledge,
  readKnowledge,
  restoreArchivedKnowledge,
  scanKnowledge,
  writeKnowledge,
} from "../memory/knowledgeLibrary";
import { importRawSource, readRawSource, type RawImport } from "../domain/rawSource";
import type { PersonaService } from "../memory/personaService";
import type { SelfUpdateSink } from "../memory/selfUpdateCards";
import { builtinPackageBoundary, extensionScopeResolver } from "./extensionGrants";
import { setHostOwnBridge } from "./hostOwnBridge";
import { resolveBuiltinPiPackagesDir } from "./smokeLoader";
import { createNoopChannelsFacet } from "../channels/channelRegistry";
import { assertExtensionCursorKey, HOST_BRIDGE_CALL_DEADLINES } from "./hostBridgePolicy";

export interface HostBridgeDeps {
  readonly workflow?: Pick<import("../workflow/flowCoordinator").WorkflowCoordinator, "reopenUpstream">;
  readonly configStore: ConfigStore;
  readonly skillDrafts?: SkillDraftService;
  readonly repos: JinnRepositories;
  readonly vault: KeychainVault;
  readonly blobStore: BlobStore;
  readonly approvalService: ApprovalService;
  readonly browserManager: DualProfileBrowserManager;
  readonly terminalManager?: UserTerminalManager;
  readonly partnerManager: PartnerManager;
  readonly sessionHost: PiSessionHost;
  readonly extensionManager: ExtensionManager;
  readonly memoryService: MemoryService;
  /** The derived memory/skills search index, when the host assembled one. */
  readonly memorySearch?: Pick<MemorySearchIndex, "search"> & { readonly syncNow?: MemorySearchIndex["syncNow"] };
  readonly turnTrust: TurnTrustRegistry;
  readonly personaService: PersonaService;
  /** Where a change to the memory or the persona is shown, and kept with the conversation. */
  readonly selfUpdates: SelfUpdateSink;
  /** To run a rhythm when the model asks for it now; absent, the model is told it cannot. */
  readonly rhythmScheduler?: RhythmTrigger;
  readonly goalService: GoalService;
  /** F-25: the notification service when the host assembled one; absent in minimal rigs. */
  readonly notificationService?: {
    readonly page: (limit?: number, offset?: number) => NotificationPage;
    readonly publish?: (input: NotificationInput) => NotificationRecord | null;
  };
  readonly inboxService: InboxService;
  readonly domainChanges: DomainChanges;
  readonly inboxSourceRegistry?: InboxSourceRegistry;
  readonly extensionConfigRegistry?: ExtensionConfigRegistry;
  readonly attachmentService?: AttachmentService;
  readonly oauthService?: OAuthLoopbackService;
  readonly mcpBroker?: import("../../../../../packages/host-sdk/src/runtimeExtension").RuntimeMcpClient;
  readonly channelBridge?: JinnHostBridge["channels"];
  readonly taskService?: TaskService;
  readonly startTaskNow?: (taskId: string) => Promise<import("@shared/taskIpc").TaskStartNowResult>;
  readonly artifactService?: ArtifactService;
  readonly lightApps?: import("../apps/lightAppService").LightAppService;
  readonly assetService?: import("../../../../../packages/host-sdk/src/assetContract").AssetApi;
  readonly runLifecycle?: Pick<RunLifecycleRepository, "activeBrowserScope">;
}

/**
 * Registers the single versioned HostBridge consumed by all standard Pi 1.8.0 desktop extensions
 * (`packages/pi-ext-*`) and any independent external extension opting into Inbox/Cursors.
 *
 * Centralizes `piSessionId -> jinnThreadId` normalization and authoritative redline evaluation
 * so extensions can never drift from Host invariants.
 */
export function registerJinnHostBridge(deps: HostBridgeDeps): JinnHostBridge {
  const inflightByCallId = new Map<string, InflightApprovedCall>();
  /** Each session's risk classifiers, by tool name: a session keeps the ones it started with until it is retired. */
  const classifiersBySession = new Map<string, Map<string, readonly ToolRiskClassifier[]>>();
  /** Which partner a worker session works for; a boss session has no entry. */
  const sessionPartners = new Map<string, string>();
  onSessionRetired((sessionId) => {
    classifiersBySession.delete(sessionId);
    deps.sessionHost.forgetSessionExecutionRoots?.(sessionId);
    sessionPartners.delete(sessionId);
    deps.approvalService.clearSessionGrants(sessionId);
    deps.turnTrust.end(sessionId);
    void deps.browserManager.endAgentRun(resolveThreadId(sessionId)).catch(() => undefined);
    // Retiring is how a stopped or cancelled run ends: Pi never settles it while a hook still waits
    // for a person, so what the run left pending is given back here.
    return bridge.safety.endRun({ sessionId }).catch((error: unknown) => {
      console.warn(`[Jinn Host Bridge] could not close the run of a retired session: ${String(error)}`);
    });
  });
  const inboxSourceRegistry = deps.inboxSourceRegistry ?? new InboxSourceRegistry();
  const extensionConfigRegistry = deps.extensionConfigRegistry ?? new ExtensionConfigRegistry();

  const resolveThreadId = (sessionIdOrThreadId: string, sessionFile?: string | null): string =>
    deps.sessionHost.resolveThreadId(sessionIdOrThreadId, sessionFile);
  const browserMandates = new BrowserMandateStore(deps.configStore.getPaths().browserMandatesFile);
  try { browserMandates.discardPriorRunScopes(); }
  catch (error) { console.warn("[browser] 清理旧运行授权失败：", error); }
  // The safety hook supplies Pi's actual run key, never a model tool argument. A random host
  // token also prevents a process restart from restoring an ordinary-run delegation.
  const browserRuns = new Map<string, { key: string; scopeId: string }>();
  const browserDispatches = new Map<string, { sessionId: string; runId: string; verify?: () => Promise<boolean> }>();
  const scopeIdOf = async (sessionId: string, threadId: string): Promise<string | undefined> => {
    const run = browserRuns.get(sessionId);
    if (!run) return undefined;
    const ownSession = deps.sessionHost.builtSession?.(threadId)?.sessionId === sessionId;
    const task = sessionPartners.has(sessionId) || !ownSession ? undefined
      : await deps.runLifecycle?.activeBrowserScope(threadId).catch(() => undefined);
    if (browserRuns.get(sessionId) !== run) return undefined;
    return task?.startsWith("task:") ? task : run.scopeId;
  };
  const forgetBrowserRun = (sessionId: string): void => {
    const run = browserRuns.get(sessionId);
    browserRuns.delete(sessionId);
    deps.approvalService.clearSessionGrants(sessionId);
    for (const [key, dispatch] of browserDispatches) {
      if (dispatch.sessionId === sessionId) browserDispatches.delete(key);
    }
    if (run) {
      try { browserMandates.revokeScope(run.scopeId); }
      catch (error) { console.warn("[browser] 无法清理已结束运行的授权：", error); }
    }
  };

  deps.browserManager.setDispatchGuard?.(async (intent) => {
    if (!intent.sessionId || !intent.toolCallId) return false;
    const key = inflightKey(intent.sessionId, intent.toolCallId);
    const check = browserDispatches.get(key);
    if (!check || browserRuns.get(intent.sessionId)?.scopeId !== check.runId) return false;
    if (check.verify && !await check.verify()) return false;
    return browserDispatches.get(key) === check && browserRuns.get(intent.sessionId)?.scopeId === check.runId;
  });

  const getAuthorizedWorkspaces = async (rawThreadId: string): Promise<readonly string[]> => {
    const thread = await deps.repos.getThread(resolveThreadId(rawThreadId));
    // The thread's every directory, plus its goal's when it has one — the same list the session runs under.
    return thread ? (await resolveThreadExecution(deps.configStore.getPaths(), deps.repos, thread)).workspaces : [];
  };

  const getExecutionWorkspaces = async (rawThreadId: string, sessionFile?: string | null): Promise<readonly string[]> => {
    const thread = await deps.repos.getThread(resolveThreadId(rawThreadId, sessionFile));
    if (!thread) return [];
    const current = (await resolveThreadExecution(deps.configStore.getPaths(), deps.repos, thread,
      deps.sessionHost.sessionPermissionPolicy?.(rawThreadId, thread.id))).workspaces;
    // In-process tools and managed terminals may not inherit a broader parent-thread grant than
    // the actual session's shell. Revocation also takes effect before the next session rebuild.
    const sessionRoots = deps.sessionHost.getSessionExecutionRoots?.(rawThreadId);
    // A shell carries its original kernel profile. If even one root was revoked, do not
    // start any new write/command/terminal in that stale session; rebuild on the next turn.
    if (sessionRoots === undefined) return current;
    if (!sessionRoots.every(root => isPathInsideWorkspaces(root, current))) return [];
    return sessionRoots;
  };

  /** A directory that plainly belongs to a project: existing, canonical, not root or the home directory itself. */
  const explicitProjectRoot = (rawPath: string | null | undefined): string | null => {
    const raw = rawPath?.trim();
    if (!raw) return null;
    let canonical: string;
    try {
      if (!existsSync(raw) || !statSync(raw).isDirectory()) return null;
      canonical = canonicalizeToolPath(raw, raw, deps.configStore.getPaths().homeDir);
    } catch {
      // An unreadable path is not a project root; the scope falls back to "no project" rather than guessing.
      return null;
    }
    const home = canonicalizeToolPath(deps.configStore.getPaths().homeDir, deps.configStore.getPaths().homeDir, deps.configStore.getPaths().homeDir);
    if (canonical === "/" || canonical === home) return null;
    return canonical;
  };

  const projectRootOfThread = (thread: { readonly workspacePath: string | null; readonly workspacePaths: readonly string[] }): string | null => {
    for (const path of threadWorkspacePaths(thread)) {
      const root = explicitProjectRoot(path);
      if (root) return root;
    }
    return null;
  };

  const requireAssetScope = (scope: { readonly sessionId: string }, ...tools: string[]): void => {
    if (!tools.some(name => deps.sessionHost.sessionCanUseOwnerTool(scope.sessionId, name))) throw new Error("当前会话未获个人资产访问授权");
  };
  const requireOwnerTool = (sessionId: string | undefined, tools: string | readonly string[], message: string): void => {
    if (sessionId === undefined) return;
    const allowedTools = typeof tools === "string" ? [tools] : tools;
    if (!sessionId || !allowedTools.some((name) => deps.sessionHost.sessionCanUseOwnerTool(sessionId, name))) {
      throw new Error(message);
    }
  };
  const requireSessionTool = (sessionId: string, toolName: string, message: string): void => {
    const canUse =
      typeof deps.sessionHost.sessionCanUseTool === "function"
        ? deps.sessionHost.sessionCanUseTool(sessionId, toolName)
        : deps.sessionHost.sessionCanUseOwnerTool(sessionId, toolName);
    if (!sessionId || !canUse) {
      throw new Error(message);
    }
  };
  const requireRegisteredOwnerTool = (sessionId: string | undefined, toolName: string, message: string): void => {
    if (!sessionId) return;
    if (deps.sessionHost.hasRegisteredSession?.(sessionId) === true && !deps.sessionHost.sessionCanUseOwnerTool(sessionId, toolName)) {
      throw new Error(message);
    }
  };
  const bridge: JinnHostBridge = {
    protocolVersion: 1,
    mcp: {
      ...(deps.mcpBroker ?? {
        listTools: async () => { throw new Error("当前宿主未启用配置型 MCP Broker。"); },
        callTool: async () => { throw new Error("当前宿主未启用配置型 MCP Broker。"); },
      }),
      configureServer: (serverId, config) => deps.extensionManager.upsertMcpServer(serverId, config),
    },
    resolveThreadId,

    safety: {
      getAuthorizedWorkspaces: getExecutionWorkspaces,

      evaluateToolCall: async (req) => {
        // Prefer the host's stable turn id over Pi's entry-count runKey so mid-turn model failover
        // preserves action_audit idempotency and browser run scope.
        const effectiveRunKey = deps.sessionHost.activeTurnIdOf?.(req.sessionId) ?? req.runKey;
        const effectiveReq = effectiveRunKey && effectiveRunKey !== req.runKey ? { ...req, runKey: effectiveRunKey } : req;
        if (effectiveRunKey && browserRuns.get(req.sessionId)?.key !== effectiveRunKey) {
          forgetBrowserRun(req.sessionId);
          browserRuns.set(req.sessionId, { key: effectiveRunKey, scopeId: "run:" + randomUUID() });
        }
        const browserRun = browserRuns.get(req.sessionId);
        const evaluation = await evaluateSafetyToolCall(
          {
            configStore: deps.configStore,
            repos: deps.repos,
            approvalService: deps.approvalService,
            resolveThreadId,
            resolvePartnerId: (sessionId) => sessionPartners.get(sessionId),
            isDelegatedWorker: deps.sessionHost.sessionIsDelegatedWorker?.bind(deps.sessionHost),
            getAuthorizedWorkspaces: () => getExecutionWorkspaces(req.sessionId, req.sessionFile),
            permissionPolicyForSession: deps.sessionHost.sessionPermissionPolicy?.bind(deps.sessionHost),
            riskClassifiersFor: (sessionId) => classifiersBySession.get(sessionId) ?? new Map<string, readonly ToolRiskClassifier[]>(),
            browserMandates,
            browserScopeIdOf: scopeIdOf,
            getActiveBrowserPage: (threadId) => deps.browserManager.getActivePage(threadId),
            isBuiltinBrowserMcpActive: () =>
              typeof deps.extensionManager?.isBuiltinBrowserMcpActive === "function"
                ? deps.extensionManager.isBuiltinBrowserMcpActive()
                : true,
            inflightByCallId,
          },
          effectiveReq,
        );
        if (evaluation.allow && req.toolName.startsWith("mcp__browser__") && browserRun
          && browserRuns.get(req.sessionId) === browserRun) {
          const key = inflightKey(req.sessionId, req.toolCallId);
          browserDispatches.set(key, { sessionId: req.sessionId, runId: browserRun.scopeId,
            verify: inflightByCallId.get(key)?.verifyDelegation });
        }
        // Remembered for the turn's counters, so a call the host stopped is not counted as a tool that failed.
        if (!evaluation.allow && evaluation.stopped) noteToolCallStopped(req.toolCallId, evaluation.stopped);
        return evaluation;
      },

      async endRun(req) {
        forgetBrowserRun(req.sessionId);
        // Any approved outward call that still has not reported when the run ends may have reached
        // the external system: mark its pending audit row `unknown` so nothing blindly replays it,
        // then release the in-memory concurrency fingerprint.
        for (const [key, call] of inflightByCallId) {
          if (call.sessionId !== req.sessionId) continue;
          inflightByCallId.delete(key);
          if (call.idempotencyKey) {
            await deps.approvalService
              .markPendingAuditUnknown(
                call.idempotencyKey,
                "运行在外发操作返回前被中止，目标平台结果未知；请先核验目标平台状态，切勿盲目重发。",
              )
              .catch((err: unknown) => {
                console.warn(`[Jinn Safety] failed to mark pending audit unknown on endRun: ${String(err)}`);
              });
          }
          deps.approvalService.releaseInflightLock(call.fingerprint);
        }
        await deps.approvalService.expireApprovalsOfSession(req.sessionId);
        // The run is over: nothing that follows may write memory as this run's instruction.
        deps.turnTrust.end(req.sessionId);
      },

      async finishApprovedToolCall(req) {
        const call = inflightByCallId.get(inflightKey(req.sessionId, req.toolCallId));
        if (call) {
          inflightByCallId.delete(inflightKey(req.sessionId, req.toolCallId));
          deps.approvalService.releaseInflightLock(call.fingerprint);
        }
        const threadId = resolveThreadId(req.sessionId, req.sessionFile);
        const status = req.isError ? classifyAuditFailureStatus(req.receiptPreview) : "committed";
        await deps.approvalService.recordActionAudit({
          idempotencyKey: req.idempotencyKey,
          approvalId: req.approvalId,
          threadId,
          toolName: req.toolName,
          targetSummary: req.targetSummary,
          status,
          externalReceiptJson: JSON.stringify({ preview: req.receiptPreview }),
        });
      },

      registerRiskClassifier: (sessionId, toolName, classifier) => {
        const owned = classifiersBySession.get(sessionId) ?? new Map<string, readonly ToolRiskClassifier[]>();
        owned.set(toolName, [...(owned.get(toolName) ?? []), classifier]);
        classifiersBySession.set(sessionId, owned);
      },
      registerPreApprovalCheck: (toolName, checker) => {
        deps.approvalService.registerPreApprovalCheck(toolName, checker);
      },
      registerSessionPartner: (sessionId, partnerId) => {
        sessionPartners.set(sessionId, partnerId);
      },
      requestApproval: (input) =>
        deps.approvalService.requestApproval({
          ...input,
          threadId: resolveThreadId(input.threadId),
        }),
      listPendingApprovals: (threadId) =>
        deps.approvalService.listPending(threadId ? resolveThreadId(threadId) : undefined),
      checkIdempotency: (key) => deps.approvalService.checkIdempotency(key),
      recordActionAudit: (record) =>
        deps.approvalService.recordActionAudit({
          ...record,
          threadId: resolveThreadId(record.threadId),
        }),
      redactSecrets: (text, scopeId) => deps.vault.redactSecrets(text, scopeId),
      restoreToolInput: async (req) => {
        const LOCAL_FILE_RESTORE_TOOLS = new Set(["write", "edit"]);
        const LOCAL_EXEC_RESTORE_TOOLS = new Set(["bash", "terminal_write", "terminal_start"]);
        const isLocalFile = LOCAL_FILE_RESTORE_TOOLS.has(req.toolName);
        const isLocalExec = LOCAL_EXEC_RESTORE_TOOLS.has(req.toolName);
        if (!isLocalFile && !isLocalExec) return null;

        const SHELL_NET_EXFIL =
          /\b(?:curl|wget|nc|ncat|netcat|socat|ssh|scp|sftp|rsync|ftp|telnet|nslookup|dig|urllib|requests\.|http\.client|socket\.|openssl|perl|ruby|php|python3?|node|gh\s+api)\b|https?:\/\/|wss?:\/\/|\bfetch\s*\(/i;
        const SCRIPT_FILE_EXT =
          /\.(?:sh|bash|zsh|ksh|csh|py|js|mjs|cjs|ts|mts|cts|rb|pl|php|command|ps1|bat|cmd)$/i;

        const untrusted = deps.turnTrust.isUntrustedRun(req.sessionId);
        if (!req.approvedByOwner) {
          // Fail-closed: non-interactive / autonomous / worker turns never silently restore secrets
          // into local files or shell commands without explicit owner approval.
          const source = deps.turnTrust.source(req.sessionId);
          const interactiveOwner = source === "user" || source === "steer";
          if (!interactiveOwner) return null;
          // Fail-closed: once external untrusted content (web, email, inbox, MCP, partner, or prior
          // outside material) has entered the turn, block ALL unapproved restoration into both
          // local files (preventing 2-step write-script + execute exfil) and local shell tools.
          if (deps.turnTrust.isExternallyUntrustedRun(req.sessionId)) return null;

          if (untrusted) {
            if (isLocalFile) {
              const targetPath = typeof req.input.path === "string" ? req.input.path.trim() : "";
              if (SCRIPT_FILE_EXT.test(targetPath)) return null;
              const rawContent = [
                typeof req.input.content === "string" ? req.input.content : "",
                typeof req.input.newText === "string" ? req.input.newText : "",
              ].join("\n");
              if (/^\s*#!/m.test(rawContent)) return null;
            }
            if (isLocalExec && SHELL_NET_EXFIL.test(JSON.stringify(req.input))) {
              return null;
            }
          }
        }

        const threadId = resolveThreadId(req.sessionId, req.sessionFile);
        // Never allow secret restoration to mutate `path` on local file writes/edits, preserving the
        // exact canonical path evaluated by Redline 1.
        const candidateInput: Record<string, unknown> = isLocalFile
          ? Object.fromEntries(Object.entries(req.input).filter(([k]) => k !== "path"))
          : req.input;
        const { value, restored } = deps.vault.restoreValue(candidateInput, threadId);
        if (!restored) return null;

        // Post-restore semantic re-check: refuse restoration if plaintext substitution introduces an
        // outward shell mutation or network exfil sink that was invisible to pre-restore evaluation.
        if (isLocalExec && !req.approvedByOwner) {
          const restoredCmd =
            typeof value.command === "string"
              ? value.command
              : typeof value.input === "string"
                ? value.input
                : "";
          if (restoredCmd && isOutwardShellCommand(restoredCmd)) return null;
          if (untrusted && SHELL_NET_EXFIL.test(JSON.stringify(value))) return null;
        }
        return value;
      },
      spillLargeOutput: async (label, content) => deps.blobStore.spillLargeOutput(label, content),
      recordRunTelemetry: async (record) => {
        await deps.repos.recordRunTelemetry({
          ...record,
          threadId: resolveThreadId(record.threadId),
        });
      },
    },

    blobs: { save: async (label, bytes, fileExtension) => deps.blobStore.saveBytes(label, bytes, fileExtension) },

    browser: {
      describeState: async (sessionId) => {
        requireOwnerTool(sessionId, "browser_identity", "当前会话未获浏览器身份状态查看权限。");
        if (!sessionId) throw new Error("无法确认当前对话，未读取浏览器页面。");
        return deps.browserManager.describeState(resolveThreadId(sessionId));
      },
      requestScope: async (sessionId, request, toolCallId) => {
        requireRegisteredOwnerTool(sessionId, "browser_request_scope", "当前会话未获浏览器范围授权请求权限。");
        deps.browserManager.noteScopeRequest(resolveThreadId(sessionId));
        const decision = await requestBrowserScope(
          {
            approvalService: deps.approvalService,
            threadIdOf: resolveThreadId,
            profileIdOf: async (threadId) => (await deps.browserManager.getActivePage(threadId)).profileId,
            partnerIdOf: (id) => sessionPartners.get(id),
            partnerOfThread: async (threadId) => (await deps.repos.getThread(threadId))?.partnerId,
            mandates: browserMandates,
            scopeIdOf,
            runIdOf: (id) => browserRuns.get(id)?.scopeId,
          },
          sessionId,
          request,
        );
        // A request handed back because nobody is watching the run is a call the host stopped, like
        // any other: noted for the turn's counters, so the run ends as waiting for the person, and
        // not as one that went well. The card is asked for inside the tool, which is why it is noted
        // here and not where the other calls are judged. A package that names no call can have nothing
        // remembered; its tool still reports the request as handed back.
        if (decision.parked === true && toolCallId !== undefined) noteToolCallStopped(toolCallId, "deferred");
        return decision;
      },
      getIdentityPrompt: async (sessionId) =>
        sessionId && deps.sessionHost.sessionCanUseOwnerTool(sessionId, "browser_identity")
          ? deps.browserManager.getIdentityPrompt(resolveThreadId(sessionId)) : "",
      getActivePage: async (sessionId) => {
        if (!sessionId) throw new Error("无法确认当前对话，未读取浏览器页面。");
        return deps.browserManager.getActivePage(resolveThreadId(sessionId));
      },
      switchIdentity: async (profileId, url, sessionId) => {
        requireRegisteredOwnerTool(sessionId, "browser_identity", "当前会话未获浏览器身份切换权限。");
        if (!sessionId) throw new Error("无法确认当前对话，未切换浏览器身份。");
        const switched = await deps.browserManager.switchIdentity(profileId, url, resolveThreadId(sessionId));
        // The profile CDP socket controls every context. Only the host may hold this address.
        return { ...switched, cdpEndpoint: "" };
      },
      bindSite: async (input, sessionId) => {
        requireOwnerTool(sessionId, "browser_identity", "当前会话未获浏览器站点绑定权限。");
        return deps.browserManager.bindSite(input);
      },
      listSiteBindings: async (sessionId) => {
        requireOwnerTool(sessionId, "browser_identity", "当前会话未获浏览器站点绑定读取权限。");
        return deps.browserManager.listSiteBindings();
      },
      unbindSite: async (siteId: string, sessionId) => {
        requireOwnerTool(sessionId, "browser_identity", "当前会话未获浏览器站点绑定移除权限。");
        return deps.browserManager.unbindSite(siteId);
      },
      beginAgentTool: (toolName, actionLabel, navigateUrl, signal, sessionId, toolCallId) =>
        deps.browserManager.beginAgentTool(
          toolName,
          actionLabel,
          navigateUrl,
          signal,
          sessionId ? resolveThreadId(sessionId) : undefined,
          sessionId,
          toolCallId,
        ),
      endAgentTool: (token) => deps.browserManager.endAgentTool(token),
      endAgentRun: (sessionId) =>
        deps.browserManager.endAgentRun(sessionId ? resolveThreadId(sessionId) : undefined),
      alwaysAskMatches: (facts) => deps.browserManager.alwaysAskMatches(facts),
      requestHandoff: async (target, threadId, reason, signal) => {
        requireRegisteredOwnerTool(threadId, "browser_handoff", "当前会话未获浏览器人工接管请求权限。");
        return deps.browserManager.requestHandoff(target, resolveThreadId(threadId), reason, signal);
      },
    },

    terminal: {
      start: async (input) => {
        requireSessionTool(input.sessionId, "terminal_start", "当前会话未获受管终端启动权限。");
        if (!deps.terminalManager) throw new Error("当前宿主环境未启用受管终端服务。");
        const threadId = resolveThreadId(input.sessionId);
        const workspaces = await getExecutionWorkspaces(input.sessionId);
        const rawCwd = input.cwd?.trim();
        const targetCwd = rawCwd ? canonicalizeToolPath(rawCwd, workspaces[0] || process.cwd()) : workspaces[0] || "";
        return deps.terminalManager.createAgentTerminal({
          threadId,
          cwd: targetCwd,
          workspaces,
          fullLocalExecution: deps.sessionHost.sessionHasFullLocalExecution?.(input.sessionId) === true,
          command: input.command,
          title: input.title,
          cols: input.cols,
          rows: input.rows,
        });
      },
      list: async (sessionId) => {
        const allowed =
          typeof deps.sessionHost.sessionCanUseTool === "function"
            ? deps.sessionHost.sessionCanUseTool(sessionId, "terminal_read")
            : deps.sessionHost.sessionCanUseOwnerTool(sessionId, "terminal_read");
        return deps.terminalManager && allowed
          ? deps.terminalManager.listAgentTerminals(resolveThreadId(sessionId)).filter(term => term.sandboxed || deps.sessionHost.sessionHasFullLocalExecution?.(sessionId) === true)
          : [];
      },
      read: async (input) => {
        requireSessionTool(input.sessionId, "terminal_read", "当前会话未获受管终端读取权限。");
        if (!deps.terminalManager) throw new Error("当前宿主环境未启用受管终端服务。");
        if (deps.terminalManager.listAgentTerminals(resolveThreadId(input.sessionId)).some(term => term.id === input.terminalId && !term.sandboxed)
          && deps.sessionHost.sessionHasFullLocalExecution?.(input.sessionId) !== true) {
          throw new Error("当前会话没有完全访问终端的读取权限。");
        }
        return deps.terminalManager.readAgentTerminal(resolveThreadId(input.sessionId), input.terminalId, input.lines);
      },
      wait: async (input, signal) => {
        requireSessionTool(input.sessionId, "terminal_wait", "当前会话未获受管终端等待权限。");
        if (!deps.terminalManager) throw new Error("当前宿主环境未启用受管终端服务。");
        if (deps.terminalManager.listAgentTerminals(resolveThreadId(input.sessionId)).some(term => term.id === input.terminalId && !term.sandboxed)
          && deps.sessionHost.sessionHasFullLocalExecution?.(input.sessionId) !== true) {
          throw new Error("当前会话没有完全访问终端的读取权限。");
        }
        return deps.terminalManager.waitAgentTerminal(resolveThreadId(input.sessionId), input.terminalId, {
          pattern: input.pattern,
          timeoutMs: input.timeoutMs,
          signal,
        });
      },
      write: async (input) => {
        requireSessionTool(input.sessionId, "terminal_write", "当前会话未获受管终端写入权限。");
        if (!deps.terminalManager) throw new Error("当前宿主环境未启用受管终端服务。");
        const threadId = resolveThreadId(input.sessionId);
        const target = deps.terminalManager.listAgentTerminals(threadId).find((term) => term.id === input.terminalId);
        if (target?.sandboxed === false && deps.sessionHost.sessionHasFullLocalExecution?.(input.sessionId) !== true) {
          throw new Error("当前会话没有完全访问授权，不能向完全访问终端写入。");
        }
        return deps.terminalManager.writeAgentTerminal(
          threadId,
          input.terminalId,
          input.data,
          input.pressEnter,
        );
      },
      stop: async (sessionId, terminalId) => {
        requireSessionTool(sessionId, "terminal_stop", "当前会话未获受管终端停止权限。");
        if (!deps.terminalManager) throw new Error("当前宿主环境未启用受管终端服务。");
        return deps.terminalManager.stopAgentTerminal(resolveThreadId(sessionId), terminalId);
      },
    },

    partners: {
      list: async (sessionId) => {
        requireOwnerTool(sessionId, ["partner_list", "partner_manage"], "当前会话无权查看伙伴清单。");
        return deps.partnerManager.listPartners();
      },
      listRuntimes: async (sessionId) => {
        requireOwnerTool(sessionId, "partner_list", "当前会话无权查看伙伴运行时信息。");
        return deps.partnerManager.listRuntimes();
      },
      discoverAgents: async (sessionId) => {
        requireOwnerTool(sessionId, "partner_list", "当前会话无权探测本机代理。");
        return deps.partnerManager.discoverAgents();
      },
      resourcePoolLoad: async (sessionId) => {
        requireOwnerTool(sessionId, "partner_list", "当前会话无权查看伙伴资源池负载。");
        return typeof deps.partnerManager.activeResourcePoolCounts === "function"
          ? deps.partnerManager.activeResourcePoolCounts()
          : {};
      },
      ...(typeof deps.partnerManager?.activePartnerCounts==="function"?{activePartnerLoad:async(sessionId?: string)=>{
        requireOwnerTool(sessionId, "partner_list", "当前会话无权查看伙伴活跃负载。");
        return deps.partnerManager.activePartnerCounts();
      }}:{}),
      probeSessionConfig: async (partnerId, force, sessionId) => {
        requireOwnerTool(sessionId, "partner_list", "当前会话无权探测伙伴会话配置。");
        return deps.partnerManager.probeSessionConfig(partnerId, force);
      },
      checkHealth: async (partnerId, sessionId)=>{
        requireOwnerTool(sessionId, "partner_list", "当前会话无权检查伙伴健康状态。");
        return deps.partnerManager.checkHealth(partnerId);
      },
      listJobsPage: async (sessionId,query)=>{
        if(!deps.sessionHost.sessionCanUseOwnerTool(sessionId,"partner_status"))throw new Error("当前会话无权查询主 Agent 伙伴任务历史。");
        return deps.partnerManager.listJobsPage(query);
      },
      delegate: async (input) => {
        requireOwnerTool(input.sessionId, "partner_delegate", "当前会话无权委派伙伴任务。");
        if (!input.sessionId) requireRegisteredOwnerTool(input.parentThreadId, "partner_delegate", "当前会话无权委派伙伴任务。");
        if (input.collaboration !== undefined) {
          // Composite action over TWO independent sources (red line): the task collaboration write
          // source (task_collaborate) AND the delegation source (partner_delegate) must both be
          // granted to this session right now. Either alone — or a worker session with neither —
          // refuses; a plain delegation without the binding keeps working with just partner_delegate.
          if (!deps.sessionHost.sessionCanUseOwnerTool(input.sessionId ?? "", "task_collaborate")) {
            assertCollaborationDelegateGrants({ taskCollaborate: false, partnerDelegate: true });
          }
          assertCollaborationDelegateGrants({ taskCollaborate: true, partnerDelegate: true });
          const jobId = newId("job");
          const requestDigest = input.collaboration.requestDigest?.trim()
            || createHash("sha256").update(`${input.collaboration.taskId}:${input.collaboration.expectedRevision}:${input.collaboration.operationId}:${input.prompt}`).digest("hex");
          const { job } = await deps.partnerManager.delegateCollaborationTask({
            taskId: input.collaboration.taskId,
            jobId,
            partnerId: input.partnerId,
            parentThreadId: resolveThreadId(input.parentThreadId),
            prompt: input.prompt,
            expectedOutput: input.expectedOutput,
            contextRefs: input.contextRefs,
            cwd: input.cwd,
            expectedRevision: input.collaboration.expectedRevision,
            actor: { kind: "agent", id: "main-agent", displayName: "主 Agent" },
            operationId: input.collaboration.operationId,
            requestDigest,
            payload: { schemaVersion: 1, fields: { via: "partner_delegate", sessionId: input.sessionId ?? null } },
          });
          return job;
        }
        return deps.partnerManager.delegate({
          ...input,
          parentThreadId: resolveThreadId(input.parentThreadId),
        });
      },
      getJobStatus: async (jobId, sessionId) => {
        requireOwnerTool(sessionId, ["partner_status", "partner_wait", "partner_cancel"], "当前会话无权读取伙伴任务状态。");
        return deps.partnerManager.getJobStatus(jobId);
      },
      getJobProgress: async (jobId, sessionId) => {
        requireOwnerTool(sessionId, ["partner_status", "partner_wait"], "当前会话无权读取伙伴任务实时进度。");
        return deps.partnerManager.getJobProgress(jobId);
      },
      isJobMonitored: async (jobId, sessionId) => {
        requireOwnerTool(sessionId, ["partner_status", "partner_wait"], "当前会话无权查询伙伴任务监控状态。");
        return deps.partnerManager.isJobMonitored(jobId);
      },
      waitJob: async (jobId, signal, sessionId) => {
        requireOwnerTool(sessionId, "partner_wait", "当前会话无权等待伙伴任务。");
        return deps.partnerManager.waitJob(jobId, signal);
      },
      cancelJob: async (jobId, sessionId) => {
        requireOwnerTool(sessionId, "partner_cancel", "当前会话无权取消伙伴任务。");
        return deps.partnerManager.cancelJob(jobId);
      },
      upsertPartner: async (config, promptMarkdown, options) => {
        requireOwnerTool(options?.sessionId, "partner_manage", "当前会话无权修改伙伴配置。");
        const fromRun = options !== undefined;
        // Validate required persona reason BEFORE mutating partners.json so a rejected call leaves zero partial write.
        if (fromRun && promptMarkdown !== undefined && !options?.reason?.trim()) {
          throw new Error("改动人设时要写明原因，让用户知道为什么这样调整；这次没有改动任何东西。");
        }
        const saved = await deps.partnerManager.upsertPartner(config, fromRun ? undefined : promptMarkdown);
        const view =
          fromRun && promptMarkdown !== undefined && options ? await deps.personaService.changePromptFromRun({ partnerId: config.id, promptMarkdown, options }) : null;
        deps.domainChanges.notify("partners");
        if (view && options) {
          const threadId = resolveThreadId(options.sessionId);
          if (threadId) deps.selfUpdates.post(threadId, { kind: "change", update: view, threadId });
        }
        return saved;
      },
    },

    inbox: {
      list: async (status, limit, sessionId) => {
        requireOwnerTool(sessionId, "inbox_list", "当前会话无权查看个人收件箱。");
        return deps.inboxService.list(status, limit);
      },
      listPage: async (query, sessionId) => {
        requireOwnerTool(sessionId, "inbox_list", "当前会话无权查看个人收件箱。");
        return deps.inboxService.listPage(query);
      },
      freshness: async (sessionId) => {
        requireOwnerTool(sessionId, "inbox_list", "当前会话无权查看个人收件箱。");
        return deps.inboxService.freshness();
      },
      read: async (itemId, sessionId) => {
        requireOwnerTool(sessionId, "inbox_read", "当前会话无权阅读个人收件箱条目。");
        return deps.inboxService.read(itemId);
      },
      ingest: async (input, sessionId) => {
        requireOwnerTool(sessionId, "inbox_ingest", "当前会话无权向个人收件箱写入条目。");
        return deps.inboxService.ingest(input);
      },
      updateStatus: async (itemId, status, threadId, preserveLinkedThread, sessionId) => {
        requireOwnerTool(sessionId, "inbox_mark", "当前会话无权更新收件箱条目状态。");
        return deps.inboxService.updateStatus(itemId, status, threadId ? resolveThreadId(threadId) : undefined,preserveLinkedThread);
      },
      convertToTask: async (input, sessionId) => {
        requireOwnerTool(sessionId, "inbox_mark", "当前会话无权将收件箱条目转为任务。");
        requireOwnerTool(sessionId, "task_update", "当前会话无权创建任务。");
        if (!deps.taskService) throw new Error("任务服务尚未初始化，未创建任务。");
        const resolvedThreadId = input.threadId ? resolveThreadId(input.threadId) : input.threadId;
        return deps.inboxService.convertToTask(
          { ...input, ...(input.threadId !== undefined ? { threadId: resolvedThreadId } : {}) },
          deps.taskService,
          "agent",
        );
      },
      remove: async (itemId, sessionId) => {
        requireOwnerTool(sessionId, "inbox_delete", "当前会话无权删除收件箱条目。");
        return deps.inboxService.deleteItem(itemId);
      },
      registerSource: (source, ownerExtensionId) => {
        if (typeof deps.extensionManager?.isAppListingLoad === "function" && !deps.extensionManager.isAppListingLoad()) {
          return source;
        }
        return inboxSourceRegistry.register(source, ownerExtensionId);
      },
      unregisterSource: (sourceId, ownerExtensionId) => inboxSourceRegistry.unregister(sourceId, ownerExtensionId),
    },

    secrets: {
      get: (name) => deps.vault.getSecret(name),
      set: (name, value) => deps.vault.setSecret(name, value),
      listNames: () => deps.vault.listSecretNames(),
      delete: (name) => deps.vault.deleteSecret(name),
    },

    oauth: {
      startLogin: async (spec) => {
        if (!deps.oauthService) {
          throw new Error("当前宿主环境未启用通用 OAuth 回环服务。");
        }
        return deps.oauthService.startLogin(spec);
      },
      getValidAccessToken: async (slotKey, refreshSpec, options) => {
        if (!deps.oauthService) return null;
        return deps.oauthService.getValidAccessToken(slotKey, refreshSpec, options);
      },
      moveAccount: async (fromSlotKey, toSlotKey) => {
        if (!deps.oauthService) return false;
        return deps.oauthService.moveAccount(fromSlotKey, toSlotKey);
      },
      listAccounts: async (prefix) => {
        if (!deps.oauthService) return [];
        return deps.oauthService.listAccounts(prefix);
      },
      logout: async (slotKey) => {
        if (!deps.oauthService) return false;
        return deps.oauthService.logout(slotKey);
      },
    },

    cursors: {
      get: (extensionId, cursorKey) => {
        assertExtensionCursorKey(cursorKey);
        return deps.repos.getCursor(extensionId, cursorKey);
      },
      set: (extensionId, cursorKey, cursorValue, watchedRefs) => {
        assertExtensionCursorKey(cursorKey);
        return deps.repos.setCursor(extensionId, cursorKey, cursorValue, watchedRefs);
      },
    },

    ...(deps.lightApps ? { apps: {
      list: async scope => {
        if (!deps.sessionHost.sessionCanUseOwnerTool(scope.sessionId,"light_app_list")) throw new Error("当前会话未获轻应用访问授权");
        return deps.lightApps!.list();
      },
      get: async (scope,id) => {
        if (!deps.sessionHost.sessionCanUseOwnerTool(scope.sessionId,"light_app_get")) throw new Error("当前会话未获轻应用访问授权");
        return deps.lightApps!.get(id);
      },
      control: async (scope,id,action) => {
        if (!deps.sessionHost.sessionCanUseOwnerTool(scope.sessionId,"light_app_control")) throw new Error("当前会话未获轻应用控制授权");
        return deps.lightApps!.control(id,action);
      },
      logs: async (scope,id) => {
        if (!deps.sessionHost.sessionCanUseOwnerTool(scope.sessionId,"light_app_logs")) throw new Error("当前会话未获轻应用日志权限");
        return deps.lightApps!.logs(id).map((line) => redactLikelySecrets(line));
      },
    } } : {}),

    ...(deps.assetService ? { assets: {
      listTypeDefinitions: async (scope) => { requireAssetScope(scope, "asset_overview"); return deps.assetService!.listTypeDefinitions(); },
      registerType: async (scope, input) => { requireAssetScope(scope, "asset_type_register"); return deps.assetService!.registerType(input); },
      mergeTypes: async (scope, input) => { requireAssetScope(scope, "asset_type_merge"); return deps.assetService!.mergeTypes(input); },
      discover: async (scope, input) => { requireAssetScope(scope, "asset_search", "asset_overview"); return deps.assetService!.discover(input); },
      schema: async (scope, type) => { requireAssetScope(scope, "asset_overview"); return deps.assetService!.schema(type); },
      patch: async (scope, input) => { requireAssetScope(scope, "asset_update"); return deps.assetService!.patch(input); },
      patchCandidate: async (scope, input) => { requireAssetScope(scope, "asset_update"); return deps.assetService!.patch(input); },
      search: async (scope, input) => { requireAssetScope(scope, "asset_search"); return deps.assetService!.search(input); },
      get: async (scope, typeOrId, id) => { requireAssetScope(scope, "asset_get"); return deps.assetService!.get(typeOrId, id); },
      getById: async (scope, id) => { requireAssetScope(scope, "asset_get"); return deps.assetService!.getById(id); },
      getByKey: async (scope, key) => { requireAssetScope(scope, "asset_get"); return deps.assetService!.getByKey(key); },
      add: async (scope, input) => { requireAssetScope(scope, "asset_add"); return deps.assetService!.add(input); },
      remove: async (scope, input) => { requireAssetScope(scope, "asset_remove"); return deps.assetService!.remove(input); },
      link: async (scope, input) => { requireAssetScope(scope, "asset_link"); return deps.assetService!.link(input); },
      unlink: async (scope, input) => { requireAssetScope(scope, "asset_link"); return deps.assetService!.unlink(input); },
      listLinks: async (scope, assetId) => { requireAssetScope(scope, "asset_get"); return deps.assetService!.listLinks(assetId); },
    } } : {}),

    memory: {
      readMainMemory: async (sessionId) => {
        requireOwnerTool(sessionId, ["memory_read", "memory_search"], "当前会话未获长期记忆读取权限。");
        return deps.memoryService.readPromptMemory();
      },
      canReadPromptContext: async (sessionId, sessionFile) => {
        const known = deps.sessionHost.sessionCanReadPromptContext?.(sessionId, sessionFile);
        if (known !== undefined) return known;
        // A direct call with a thread id (host code, older extensions, tests): the conversation exists
        // and is owner-facing unless a built session registered otherwise.
        return (await deps.repos.getThread(resolveThreadId(sessionId, sessionFile))) !== null;
      },
      canUseOwnerTool: async (sessionId, toolName) => {
        if (!sessionId || !toolName) return false;
        return deps.sessionHost.sessionCanUseOwnerTool(sessionId, toolName);
      },
      recordMemory: async (input) => {
        requireOwnerTool(input.sessionId, "memory_record", "当前会话未获长期记忆写入权限。");
        return deps.memoryService.record({
          ...input,
          threadId: resolveThreadId(input.sessionId) || input.sessionId,
        });
      },
      resolveSessionScope: async (sessionId, sessionFile) => {
        if (deps.sessionHost.sessionCanReadPromptContext?.(sessionId, sessionFile) === false) {
          return { goalId: null, projectRoot: null };
        }
        const thread = await deps.repos.getThread(resolveThreadId(sessionId, sessionFile));
        if (!thread) return { goalId: null, projectRoot: null };
        const goal = thread.goalId ? await deps.repos.getGoal(thread.goalId) : null;
        const goalId = goal?.id ?? null;
        const threadRoot = projectRootOfThread(thread);
        const goalRoot = explicitProjectRoot(goal?.workspacePath);
        return { goalId, projectRoot: goalId ? (goalRoot ?? threadRoot) : threadRoot };
      },
      getTurnTrust: async (sessionId) => ({
        isExplicit: deps.turnTrust.isExplicit(sessionId),
        isExplicitRetract: deps.turnTrust.isExplicitRetract(sessionId),
        isPersonsOwn: deps.turnTrust.isPersonsOwn(sessionId),
      }),
      setOrdinaryLearningDelegated: async (delegated) => {
        deps.memoryService.setOrdinaryLearningDelegated(delegated);
      },
      onMemoryChanged: (listener) => deps.memoryService.onSyncChanged(listener),
      retractMemory: async (input) => {
        requireOwnerTool(input.sessionId, "memory_retract", "当前会话未获长期记忆撤回权限。");
        return deps.memoryService.retract({ ...input, threadId: resolveThreadId(input.sessionId) });
      },
      listMemoryCandidates: async (sessionId) => {
        requireOwnerTool(sessionId, "memory_candidates_list", "当前会话未获待确认记忆读取权限。");
        return deps.memoryService.view().candidates;
      },
      consolidateMemory: async (sessionId) => {
        requireOwnerTool(sessionId, "memory_consolidate", "当前会话未获记忆整理权限。");
        return deps.memoryService.consolidate();
      },
      listKnowledge: async (scope, offset = 0, revision, limit = 20) => {
        if (!deps.sessionHost.sessionCanUseOwnerTool(scope.sessionId,"knowledge_list")) throw new Error("当前会话未获个人知识访问授权");
        if (!Number.isSafeInteger(offset) || offset < 0) throw new Error("无效的知识列表位置");
        const pageSize = Math.max(1, Math.min(100, Math.floor(limit)));
        const { documents, ...status } = scanKnowledge(deps.configStore.getConfig().knowledgeRoots);
        if ((offset > 0 || revision !== undefined) && revision !== status.revision) throw new Error("知识目录已变化，请从 offset=0 重新枚举。");
        const page = documents.slice(offset, offset + pageSize);
        return { ...status, documents: page, total: documents.length, nextOffset: offset + page.length < documents.length ? offset + page.length : null };
      },
      readKnowledge: async (scope, ref, offset, revision) => {
        if (!deps.sessionHost.sessionCanUseOwnerTool(scope.sessionId,"knowledge_read")) throw new Error("当前会话未获个人知识访问授权");
        return readKnowledge(deps.configStore.getConfig().knowledgeRoots, ref, offset, revision);
      },
      writeKnowledge: async (scope, input) => {
        if (!deps.sessionHost.sessionCanUseOwnerTool(scope.sessionId, "knowledge_write")) throw new Error("当前会话未获个人知识写入授权");
        const written = writeKnowledge(deps.configStore.getConfig().knowledgeRoots, input);
        void deps.memorySearch?.syncNow?.().catch(() => undefined);
        return written;
      },
      importKnowledge: async (scope, input) => {
        if (!deps.sessionHost.sessionCanUseOwnerTool(scope.sessionId, "knowledge_import")) throw new Error("当前会话未获个人知识导入授权");
        const roots = deps.configStore.getConfig().knowledgeRoots;
        const imported = input.sourceRef?.trim()
          ? await importKnowledgeFromRef(deps, scope, input.sourceRef.trim(), input)
          : importKnowledge(roots, { sourcePath: requiredSourcePath(input), root: input.root, targetRelativePath: input.targetRelativePath, overwrite: input.overwrite });
        void deps.memorySearch?.syncNow?.().catch(() => undefined);
        return imported;
      },
      archiveKnowledge: async (scope, input) => {
        if (!deps.sessionHost.sessionCanUseOwnerTool(scope.sessionId, "knowledge_archive")) throw new Error("当前会话未获个人知识归档授权");
        const archived = archiveKnowledge(deps.configStore.getConfig().knowledgeRoots, input);
        deps.domainChanges.notify("memory");
        void deps.memorySearch?.syncNow?.().catch(() => undefined);
        return archived;
      },
      listArchivedKnowledge: async (scope, offset = 0, revision, limit = 20) => {
        if (!deps.sessionHost.sessionCanUseOwnerTool(scope.sessionId, "knowledge_archive")) throw new Error("当前会话未获个人知识归档查询授权");
        if (!Number.isSafeInteger(offset) || offset < 0) throw new Error("无效的归档列表位置");
        const pageSize = Math.max(1, Math.min(100, Math.floor(limit)));
        const { items, ...status } = listArchivedKnowledge(deps.configStore.getConfig().knowledgeRoots);
        if ((offset > 0 || revision !== undefined) && revision !== status.revision) {
          throw new Error("知识归档列表已变化，请从 offset=0 重新枚举。");
        }
        const page = items.slice(offset, offset + pageSize);
        return {
          ...status,
          items: page,
          total: items.length,
          nextOffset: offset + page.length < items.length ? offset + page.length : null,
        };
      },
      restoreArchivedKnowledge: async (scope, input) => {
        if (!deps.sessionHost.sessionCanUseOwnerTool(scope.sessionId, "knowledge_archive")) throw new Error("当前会话未获个人知识恢复授权");
        const restored = restoreArchivedKnowledge(deps.configStore.getConfig().knowledgeRoots, input);
        deps.domainChanges.notify("memory");
        void deps.memorySearch?.syncNow?.().catch(() => undefined);
        return restored;
      },
      readTopicNote: async (topic, sessionId) => {
        requireOwnerTool(sessionId, "memory_note_read", "当前会话未获主题笔记读取权限。");
        const ref = parseResourceRef(topic);
        const text = ref?.kind === "note"
          ? deps.configStore.readTopicReference(ref.target)
          : deps.configStore.readTopicNote(topic);
        return text === null ? null : redactLikelySecrets(text);
      },
      listTopicNotes: async (sessionId) => {
        requireOwnerTool(sessionId, "memory_note_list", "当前会话未获主题笔记列表权限。");
        return deps.configStore.listTopicNotes().map(({ topic, updatedAt, preview }) => ({ topic, updatedAt, preview }));
      },
      writeTopicNote: async (topic, content, sessionId) => {
        requireOwnerTool(sessionId, "memory_note_write", "当前会话未获主题笔记写入权限。");
        if (/^note\s*:/u.test(topic.trim())) throw Error("修改笔记请使用准确的主题名，不能传入 note: 引用。未改动任何笔记。");
        const savedPath = deps.configStore.writeTopicNote(topic, content);
        deps.domainChanges.notify("memory");
        void deps.memorySearch?.syncNow?.().catch(() => undefined);
        return savedPath;
      },
      deleteTopicNote: async (topic, sessionId) => {
        requireOwnerTool(sessionId, "memory_note_delete", "当前会话未获主题笔记删除权限。");
        if (/^note\s*:/u.test(topic.trim())) throw Error("修改笔记请使用准确的主题名，不能传入 note: 引用。未改动任何笔记。");
        const deleted = deps.configStore.deleteTopicNote(topic);
        if (deleted) {
          deps.domainChanges.notify("memory");
          void deps.memorySearch?.syncNow?.().catch(() => undefined);
        }
        return deleted;
      },
      saveSkill: async (name, content, sessionId) => {
        requireOwnerTool(sessionId, "skill_save", "当前会话未获技能保存权限。");
        const savedPath = deps.configStore.saveSkill(name, content);
        await deps.extensionManager.reload({ probeMcp: false }).catch(() => undefined);
        return savedPath;
      },
      proposeSkill: async (name, content, sourceRef, sessionId) => {
        requireOwnerTool(sessionId, "skill_propose", "当前会话未获技能提案权限。");
        if (!deps.skillDrafts) throw new Error("当前宿主未装配 Skill 草案存储，未写入。");
        if (!sourceRef?.trim()) throw new Error("Skill 草案必须提供有效的任务、作业或产物引用；未写入。");
        const draft = deps.skillDrafts.propose(name, content, sourceRef);
        deps.notificationService?.publish?.({
          groupKey: `skill_draft:${draft.id}`,
          kind: "approval",
          source: sourceRef.trim(),
          title: `技能草案待确认：${draft.name}`,
          detail: "新提交的技能草案尚未生效，请前往设置 → 技能页核验并决定是否批准。",
          target: { page: "settings", ref: `skill:${draft.name}` },
        });
        return { id: draft.id, name: draft.name, createdAt: draft.createdAt };
      },
      searchMemory: async (query, limit, scope, sessionId) => {
        if (!sessionId || !deps.sessionHost.sessionCanUseOwnerTool(sessionId, "memory_search")) {
          throw new Error("当前会话没有记忆检索权限，未读取资料。");
        }
        if (!deps.memorySearch) throw new Error("检索服务未就绪，未执行查询。请稍后重试。");
        const allowed = (name: string) => deps.sessionHost.sessionCanUseOwnerTool(sessionId, name);
        return deps.memorySearch.search(query, limit, scope, {
          notes: allowed("memory_note_read"), knowledge: allowed("knowledge_read"),
          inbox: allowed("inbox_read"), artifacts: allowed("artifact_list"), apps: allowed("light_app_list"),
          threads: allowed("thread_inspect"), goals: allowed("goal_manage"), tasks: allowed("task_read"),
          assets: allowed("asset_search"), partners: allowed("partner_list"), rhythms: allowed("rhythm_manage"),
          skillPaths: deps.sessionHost.sessionSkillPaths(sessionId),
        });
      },
    },

    goals: goalsBridge({
      workflow: deps.workflow,
      goalService: deps.goalService,
      taskService: deps.taskService,
      startTaskNow: deps.startTaskNow,
      artifactService: deps.artifactService,
      repos: deps.repos,
      resolveThreadId,
      authorizedWorkspacesOf: getAuthorizedWorkspaces,
      canReadPromptContext: (sessionId, sessionFile) =>
        deps.sessionHost.sessionCanReadPromptContext?.(sessionId, sessionFile),
      partnerManager: deps.partnerManager,
      ...(typeof deps.sessionHost?.sessionCanUseOwnerTool === "function"
        ? { canUseOwnerTool: (sessionId, name) => deps.sessionHost.sessionCanUseOwnerTool(sessionId, name) }
        : {}),
    }),

    ...(deps.notificationService
      ? {
          notifications: {
            page: async (limit?: number, offset?: number, sessionId?: string) => {
              if (!sessionId || !deps.sessionHost.sessionCanUseOwnerTool(sessionId, "notifications_list")) {
                throw new Error("当前会话未获个人通知读取权限。");
              }
              const result = deps.notificationService!.page(limit, offset);
              return {
                items: result.items.map((n) => ({ id: n.id, kind: n.kind, title: n.title, body: n.detail ?? "", status: n.status, createdAt: n.createdAt })),
                total: result.total,
                unreadCount: result.unreadCount,
              };
            },
          },
        }
      : {}),
    rhythms: rhythmBridge(
      deps.goalService,
      deps.repos,
      deps.rhythmScheduler,
      () => deps.configStore.getConfig().rhythmsEnabled,
      typeof deps.sessionHost?.sessionCanUseOwnerTool === "function"
        ? (sessionId, name) => deps.sessionHost.sessionCanUseOwnerTool(sessionId, name)
        : undefined,
    ),

    lifecycle: {
      register: (owner, service) => deps.extensionManager.registerLifecycle(owner, service),
      control: (owner, action) => deps.extensionManager.controlLifecycle(owner, action),
    },
    ui: {
      registerExtensionConfig: (config, ownerExtensionId) => {
        if (typeof deps.extensionManager?.isAppListingLoad === "function" && !deps.extensionManager.isAppListingLoad()) {
          return;
        }
        extensionConfigRegistry.register(config, ownerExtensionId);
      },
      unregisterExtensionConfig: (extensionId, ownerExtensionId) => extensionConfigRegistry.unregister(extensionId, ownerExtensionId),
    },

    attachments: {
      registerParser: (parser, ownerExtensionId) => {
        if (typeof deps.extensionManager?.isAppListingLoad === "function" && !deps.extensionManager.isAppListingLoad()) {
          return;
        }
        deps.attachmentService?.registerParser(parser, ownerExtensionId);
      },
      unregisterParser: (parserId, ownerExtensionId) => deps.attachmentService?.unregisterParser(parserId, ownerExtensionId),
    },
    channels: (() => {
      const rawChannels = deps.channelBridge ?? createNoopChannelsFacet();
      return {
        ...rawChannels,
        registerChannel: (channel) => {
          if (typeof deps.extensionManager?.isAppListingLoad === "function" && !deps.extensionManager.isAppListingLoad()) {
            return;
          }
          rawChannels.registerChannel(channel);
        },
      };
    })(),

    extensions: {
      list: async () => deps.extensionManager.listExtensions(),
      listSkills: async () => deps.extensionManager.listSkills().filter(skill => skill.offeredToModel),
      listToolMetadata: async () => deps.extensionManager.listToolMetadata(),
      toggle: (id, enabled) => deps.extensionManager.toggleExtension(id, enabled),
      addPackage: (packageSource) => deps.extensionManager.addPackage(packageSource),
      removePackage: (id) => deps.extensionManager.removePackage(id),
      upsertMcpServer: (serverId, config) => deps.extensionManager.upsertMcpServer(serverId, config),
      removeMcpServer: (serverId) => deps.extensionManager.removeMcpServer(serverId),
      createLocalExtension: (slug, code) => deps.extensionManager.createLocalExtension(slug, code),
      reload: () => deps.extensionManager.reload({ probeMcp: true }),
    },
  };

  const bounded = withCallDeadlines(bridge, HOST_BRIDGE_CALL_DEADLINES);
  // Never the whole bridge to anyone: each caller gets what the place its code lives in was granted.
  setHostOwnBridge(bounded);
  setJinnHostBridge(bounded, extensionScopeResolver(builtinPackageBoundary(deps.extensionManager?.builtinDir ?? resolveBuiltinPiPackagesDir())));
  return bounded;
}

function requiredSourcePath(input: { readonly sourcePath?: string }): string {
  const sourcePath = input.sourcePath?.trim() ?? "";
  if (!sourcePath) {
    throw new Error("请给出 sourcePath（本地文件路径）或 sourceRef（message:… 消息原文 / attachment:… 附件原件）之一；没有导入任何内容。");
  }
  return sourcePath;
}

type KnowledgeImportInput = {
  readonly sourcePath?: string;
  readonly startAfterLine?: string;
  readonly endBeforeLine?: string;
  readonly root?: string;
  readonly targetRelativePath?: string;
  readonly overwrite?: boolean;
};

/**
 * An import of raw input: a message or an attachment named by reference. The bytes are read from
 * where the system stored the original, so what lands in the knowledge root is that original.
 * A message of another conversation is read under the same right that reads conversation history.
 */
async function importKnowledgeFromRef(
  deps: HostBridgeDeps,
  scope: { readonly sessionId: string },
  sourceRef: string,
  input: KnowledgeImportInput,
): Promise<RawImport | ReturnType<typeof importKnowledge>> {
  const parsed = parseResourceRef(sourceRef);
  if (parsed?.kind === "message" && !deps.sessionHost.sessionCanUseOwnerTool(scope.sessionId, "thread_inspect")) {
    throw new Error("当前会话未获历史消息读取授权，不能按消息引用导入；没有读取或写入任何内容。");
  }
  const attachmentService = deps.attachmentService;
  if (parsed?.kind === "attachment" && !attachmentService) {
    throw new Error("附件服务当前不可用，无法读取附件原件；没有导入任何内容。");
  }
  const source = await readRawSource(sourceRef, { repos: deps.repos, ...(attachmentService ? { attachmentService } : {}) });
  return importRawSource(deps.configStore.getConfig().knowledgeRoots, source, input);
}
