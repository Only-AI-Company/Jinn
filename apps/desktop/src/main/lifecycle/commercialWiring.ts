import { BrowserMandateStore } from "../storage/browserMandateStore";
import type { Client } from "@libsql/client";
import { join } from "node:path";
import type { AssetApi } from "@jinn/host-sdk";
import type { HostChannelsFacet } from "@shared/hostBridge";
import { ChannelRegistry } from "../channels/channelRegistry";
import { FileChannelBindingStore } from "../channels/channelBindingStore";
import { redactLikelySecrets } from "../storage/redaction";
import { LightAppRunner } from "../apps/lightAppRunner";
import { LightAppRegistry } from "../apps/lightAppRegistry";
import type { DomainChanges } from "../domain/domainChanges";
import type { ArtifactService } from "../domain/artifactService";
import type { ResourceLeaseCoordinator } from "../domain/resourceLeaseCoordinator";
import { TaskService } from "../domain/taskService";
import { collectCrossSourceRecords } from "../memory/crossSourceRecords";
import { MemorySearchIndex } from "../memory/memorySearchIndex";
import { scanKnowledge } from "../memory/knowledgeLibrary";
import type { MemoryService } from "../memory/memoryService";
import type { ExtensionManager } from "../pi/extensionManager";
import { enrichRunTelemetry } from "../pi/runTelemetry";
import type { PiSessionHost } from "../pi/sessionHost";
import type { TurnObserver } from "../pi/turnRunner";
import type { ApprovalService } from "../safety/approvalService";
import { createRunCostObserver, type ModelPricing } from "../safety/budgetGuard";
import type { RhythmSchedulerEvents } from "../scheduler/rhythmScheduler";
import type { ConfigStore } from "../storage/configStore";
import type { JinnPaths } from "../storage/paths";
import type { JinnRepositories } from "../storage/repositories";
import { createRunLifecycleObserver, RunLifecycleRepository } from "../storage/runLifecycleRepository";
import { TaskRepository } from "../storage/taskRepository";
import type { SystemNotification } from "./desktopIntegration";
import { INTERRUPTED_RUN_FALLBACK_SUMMARY, type StartupCheck } from "./startupRecovery";

export interface CommercialWiringDeps {
  readonly db: Client;
  readonly paths: Pick<
    JinnPaths,
    "homeDir" | "userDataDir" | "mainMemoryFile" | "memoryDir" | "skillsDir"
  >;
  readonly configStore: ConfigStore;
  readonly repos: Pick<JinnRepositories, "countApprovalsSince"> & {
    readonly listThreads?: JinnRepositories["listThreads"];
  };
  readonly sessionHost: Pick<PiSessionHost, "setTurnObserverFactory"> & {
    readonly createThread?: PiSessionHost["createThread"];
    readonly acceptMessage?: PiSessionHost["acceptMessage"];
    /** Rollout 05b: optional so existing test doubles without the summary hub keep working. */
    readonly contextSummaries?: Pick<PiSessionHost["contextSummaries"], "turnObserver">;
  };
  readonly extensionManager: Partial<Pick<ExtensionManager, "onBeforeReload" | "onReload" | "listSkills">>;
  readonly domainChanges: Pick<DomainChanges, "notify"> & { readonly onChanged?: DomainChanges["onChanged"] };
  /** Told when the memory changed, so the derived search index follows it. */
  readonly memoryService?: Pick<MemoryService, "onChanged">;
  /** Optional artifact registry: records main-agent write deliverables and keeps FTS index fresh. */
  readonly artifactService?: Pick<ArtifactService, "recordTurnDeliverable" | "onRecorded">;
  readonly assetService?: Pick<AssetApi, "search">;
  readonly notify: (notice: SystemNotification) => void;
  readonly onChannelInboundAccepted?: (event: {
    readonly channelId: string;
    readonly threadId: string;
    readonly kind: "started" | "steered";
    readonly createdNewThread: boolean;
  }) => void;
  readonly approvalService?: Pick<ApprovalService, "resolve" | "onApprovalRequested" | "onApprovalFinished">;
  readonly browserAccount?: (threadId: string, since: string) => string;
  /** Consumes pending stage unlocks right after a coordinating task write commits (V2.1 F5). */
  readonly stageUnlockTrigger?: () => void;
  /** Consumes pending scheduled / dependency-relay task triggers right after commit (v21). */
  readonly taskTriggerDrain?: (taskId?: string) => void;
  /** Optional persistent workspace lease coordinator for releasing reconciled collaboration leases. */
  readonly leaseCoordinator?: Pick<ResourceLeaseCoordinator, "listActiveLeases" | "resolveReconciliation">;
}

export interface CommercialWiringHandle {
  readonly runLifecycle: RunLifecycleRepository;
  readonly interruptedRunsRecovery: Promise<StartupCheck>;
  readonly channelRegistry: ChannelRegistry;
  readonly channelBridge: HostChannelsFacet;
  readonly taskService: TaskService;
  /** The derived memory/skills search index; closing it loses nothing the files do not hold. */
  readonly memorySearch: MemorySearchIndex;
  readonly disposeMemorySearch: () => void;
  /** Local light apps: servers and sandboxed services started from the apps page. */
  readonly lightAppRunner: LightAppRunner;
}

/**
 * Thin, removable host assembly for two independent commercial-readiness capabilities:
 *   1. Live run lifecycle (`running -> step -> settled` + crash recovery);
 *   2. Per-run & daily budget guardrails (off unless configured).
 * Artifact indexing is deliberately not wired here until a real domain consumer demands it.
 *
 * Restoring a backup was the third until 2026-12-13 and is gone: its rollback could delete files and
 * still report that nothing was affected. Exporting a backup stays. A restore comes back only when it
 * is built on a faithful copy of what is on this machine.
 */
export function createCommercialWiring(deps: CommercialWiringDeps): CommercialWiringHandle {
  const taskRepo = new TaskRepository(deps.db);
  const runLifecycle = new RunLifecycleRepository(deps.db, () => deps.domainChanges.notify("goals"),
    async (taskId) => {
      // An autonomous claim starts its task outside the ordinary upsert door; a staged flow's first
      // eligible stage still opens here (V2.1 §3.3). The stageUnlockTrigger drains right after.
      const result = await taskRepo.evaluateStageUnlockEligibility(taskId);
      if (result !== null && result.wokeStages.length > 0) deps.stageUnlockTrigger?.();
    });
  const taskService = new TaskService(taskRepo, deps.domainChanges, runLifecycle,
    (taskId) => new BrowserMandateStore(deps.configStore.getPaths().browserMandatesFile).revokeTask(taskId),
    undefined, undefined, deps.stageUnlockTrigger, deps.taskTriggerDrain, deps.leaseCoordinator);
  // Light apps run beside the host: static servers and sandboxed service processes, all loopback.
  const lightAppRunner = new LightAppRunner(() => deps.domainChanges.notify("apps"));
  const selected = new Set(deps.configStore.autoStartLightAppIds());
  if (selected.size) void lightAppRunner.startSelected(new LightAppRegistry(join(deps.paths.homeDir, "apps")).list()
    .filter(entry => selected.has(entry.id) && entry.manifest && !entry.errorMessage)).catch(() => {
      console.warn("[Jinn Apps] 自动启动失败，请查看轻应用状态。");
    });
  // Derived, disposable, and kept apart from `jinn-v2.sqlite`: the files are the truth, this only
  // makes them findable. Startup does not wait on it, and a memory change re-syncs it in the background.
  const memorySearch = new MemorySearchIndex({
    databaseFile: join(deps.paths.userDataDir, "memory-index.sqlite"),
    mainMemoryFile: deps.paths.mainMemoryFile,
    memoryDir: deps.paths.memoryDir,
    skillsDir: deps.paths.skillsDir,
    collectSkills: deps.extensionManager.listSkills ? () => deps.extensionManager.listSkills!() : undefined,
    collectKnowledge: () => scanKnowledge(deps.configStore.getConfig().knowledgeRoots).documents,
    collectRecords: () =>
      collectCrossSourceRecords(deps.db, join(deps.paths.homeDir, "apps"), {
        listPartners: () => deps.configStore.listPartners(),
        ...(deps.assetService ? { listAssets: () => deps.assetService!.search({ limit: 200 }) } : {}),
      }),
  });
  void memorySearch.syncNow().catch((error: unknown) => {
    console.warn(`[Jinn Memory] search index could not be built at startup: ${String(error)}`);
  });
  // The first native skill listing is populated after commercial wiring is assembled.
  const stopSkillSearch = deps.extensionManager.onReload?.(() => {
    void memorySearch.syncNow().catch((error: unknown) => {
      console.warn(`[Jinn Memory] search index could not follow a skill reload: ${String(error)}`);
    });
  });
  const stopMemorySearch = deps.memoryService?.onChanged(() => {
    void memorySearch.syncNow().catch((error: unknown) => {
      console.warn(`[Jinn Memory] search index could not follow a memory change: ${String(error)}`);
    });
  });
  // Keep derived cross-source FTS index fresh when memory, inbox, goals/tasks/artifacts, rhythms, partners, apps, or skills change.
  const stopMemoryDomain = deps.domainChanges.onChanged?.((domain) => {
    if (domain !== "memory" && domain !== "inbox" && domain !== "goals" && domain !== "rhythms" && domain !== "partners" && domain !== "apps" && domain !== "extensions") return;
    void memorySearch.syncNow().catch((error: unknown) => {
      console.warn(`[Jinn Memory] search index could not follow a ${domain} change: ${String(error)}`);
    });
  });
  const stopArtifactSearch = deps.artifactService?.onRecorded(() => {
    void memorySearch.syncNow().catch((error: unknown) => {
      console.warn(`[Jinn Memory] search index could not follow an artifact change: ${String(error)}`);
    });
  });
  const disposeMemorySearch = (): void => {
    stopSkillSearch?.();
    stopMemorySearch?.();
    stopMemoryDomain?.();
    stopArtifactSearch?.();
    memorySearch.close();
  };
  const interruptedRunsRecovery: Promise<StartupCheck> = runLifecycle
    .reconcileInterruptedRuns(INTERRUPTED_RUN_FALLBACK_SUMMARY)
    .then(
      (rows): StartupCheck => ({
        ok: true,
        count: rows.length,
        ...(rows.length > 0
          ? {
              interruptedRuns: rows.map((row) => ({
                runId: row.id,
                threadId: row.threadId,
                lastStepSummary: row.lastStepSummary ?? null,
              })),
            }
          : {}),
      }),
      (err: unknown): StartupCheck => {
        console.warn(`[Jinn Startup] interrupted runs could not be checked: ${String(err)}`);
        return { ok: false, reason: String(err) };
      },
    );

  const channelRegistry = new ChannelRegistry({
    bindingStore: new FileChannelBindingStore(join(deps.paths.userDataDir, "channel-bindings.json")),
    ...(deps.approvalService ? { approvalService: deps.approvalService } : {}),
    ...(deps.repos.listThreads && deps.sessionHost.createThread && deps.sessionHost.acceptMessage
      ? {
          inbound: {
            listThreads: () => deps.repos.listThreads!(),
            createThread: (input) => deps.sessionHost.createThread!(input),
            acceptMessage: (input) => deps.sessionHost.acceptMessage!(input),
          },
        }
      : {}),
    onInboundAccepted: (event) => {
      deps.domainChanges.notify("goals");
      deps.onChannelInboundAccepted?.(event);
    },
  });

  deps.sessionHost.setTurnObserverFactory((active, turnId, input): readonly TurnObserver[] => {
    const pricing = (active.session.model as { readonly cost?: ModelPricing } | undefined)?.cost ?? null;

    const enrichObserver: TurnObserver = {
      async onFinish(telemetry) {
        const enriched = await enrichRunTelemetry(
          {
            approvalsSince: (id, since) => deps.repos.countApprovalsSince(id, since),
            ...(deps.browserAccount ? { browserAccount: deps.browserAccount } : {}),
          },
          input.thread.id,
          telemetry,
        );
        return { patch: { browserJson: enriched.browserJson } };
      },
    };

    const pendingWritePaths = new Map<string, { readonly path: string; readonly toolName: "write" | "edit" }>();
    const writtenDeliverablePaths = new Map<string, "write" | "edit">();
    let actualRunId: string | null = null;
    const deliverableAndIndexObserver: TurnObserver = {
      onEvent(event) {
        if (event.type === "tool_execution_start" && (event.toolName === "write" || event.toolName === "edit")) {
          const args = event.args as { readonly path?: unknown; readonly file_path?: unknown; readonly filePath?: unknown } | null | undefined;
          const rawPath =
            typeof args?.path === "string"
              ? args.path
              : typeof args?.file_path === "string"
                ? args.file_path
                : typeof args?.filePath === "string"
                  ? args.filePath
                  : "";
          if (rawPath.trim()) pendingWritePaths.set(event.toolCallId, { path: rawPath.trim(), toolName: event.toolName });
        } else if (event.type === "tool_execution_end" && (event.toolName === "write" || event.toolName === "edit")) {
          const pending = pendingWritePaths.get(event.toolCallId);
          pendingWritePaths.delete(event.toolCallId);
          if (!event.isError && pending) {
            // Preserve "write" over "edit" if the same file was created then edited in one turn.
            const prev = writtenDeliverablePaths.get(pending.path);
            if (prev !== "write") writtenDeliverablePaths.set(pending.path, pending.toolName);
          }
        }
      },
      async onFinish() {
        let recordedCount = 0;
        if (deps.artifactService && writtenDeliverablePaths.size > 0) {
          const goalId = input.goalId ?? input.thread.goalId ?? null;
          let taskId: string | null = null;
          if (actualRunId) {
            taskId = (await runLifecycle.getRun(actualRunId).catch(() => null))?.taskId ?? null;
          }
          const producer = input.thread.partnerId || "boss";
          for (const [filePath, toolName] of writtenDeliverablePaths) {
            const saved = await deps.artifactService
              .recordTurnDeliverable({
                threadId: input.thread.id,
                goalId,
                taskId,
                runId: actualRunId,
                producer,
                filePath,
                cwd: active.cwd,
                ...(toolName === "edit" ? { summary: "会话编辑文件" } : {}),
              })
              .catch((error:unknown) => { console.warn("[Jinn Artifact] 自动登记失败:",String(error)); return null; });
            if (saved) recordedCount += 1;
          }
          if (recordedCount > 0) deps.domainChanges.notify("goals");
        }
        // Keep historical conversation transcripts and any newly created light apps searchable after turns settle.
        void memorySearch.syncNow().catch(() => undefined);
      },
    };

    const replyChunks: string[] = [];
    const channelReplyObserver: TurnObserver = {
      onEvent(event) {
        if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta" && event.assistantMessageEvent.delta) {
          replyChunks.push(event.assistantMessageEvent.delta);
        }
      },
      async onFinish(_telemetry, outcome) {
        if (!channelRegistry.hasReplyTargets(input.thread.id)) return;
        const text = redactLikelySecrets(replyChunks.join("").trim());
        const error = outcome.error ? redactLikelySecrets(outcome.error) : undefined;
        await channelRegistry.dispatchThreadReply({
          threadId: input.thread.id,
          status: outcome.status,
          text,
          ...(error ? { error } : {}),
        });
      },
    };

    return [
      // Cost accounting only (S1 松绑): no per-run dollar cap and no autonomy token ceiling —
      // nothing here asks the runner to stop.
      createRunCostObserver({ pricing }),
      enrichObserver,
      deliverableAndIndexObserver,
      channelReplyObserver,
      // Rollout 05b: Pi's native compaction lands in the thread's current context summary.
      ...(deps.sessionHost.contextSummaries ? [deps.sessionHost.contextSummaries.turnObserver(input.thread.id)] : []),
      createRunLifecycleObserver(runLifecycle, {
        threadId: input.thread.id,
        partnerId: input.thread.partnerId,
        triggerSource: input.triggerSource,
        modelId: input.modelId,
        startContextTokens: input.startContextTokens,
        turnId,
        rhythmId: input.rhythmId ?? null,
        goalId: input.goalId ?? input.thread.goalId ?? null,
      },(record)=>{actualRunId=record.id;}),
    ];
  });

  deps.approvalService?.onApprovalRequested((approval) => {
    void channelRegistry.dispatchApprovalRequested(approval);
  });
  deps.approvalService?.onApprovalFinished((event) => {
    void channelRegistry.dispatchApprovalFinished(event);
  });
  deps.extensionManager.onBeforeReload?.(() => {
    void channelRegistry.clear();
  });

  // S1 松绑（Owner 2026-12-19）：无日预算门——rhythm 领取不再被美元额度拦截，花费只进遥测统计。

  return {
    runLifecycle,
    interruptedRunsRecovery,
    channelRegistry,
    channelBridge: channelRegistry.toHostBridgeFacet(),
    taskService,
    memorySearch,
    disposeMemorySearch,
    lightAppRunner,
  };
}
