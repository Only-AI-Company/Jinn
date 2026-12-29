import { execFile } from "node:child_process";
import { rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { dialog, shell } from "electron";
import type { WebContents } from "electron";
import type { AppConfig, GoalProgressReadingInput, GoalRecord, InboxItemStatus, InboxPart, ModelSelection, PartnerConfig, PartnerRuntimeKind, ConversationPermissionPreset, PermissionPolicy, RhythmRecord, ThreadGravityState } from "@shared/domain";
import type { McpServerInput } from "@shared/ipc";
import { buildExtensionDetail } from "../pi/extensionDetail";
import type { AttachmentService } from "../attachments/attachmentService";
import type { DualProfileBrowserManager } from "../browser/browserManager";
import type { PartnerManager } from "../partners/partnerManager";
import type { ExtensionConfigRegistry } from "../pi/extensionConfigRegistry";
import type { ExtensionManager } from "../pi/extensionManager";
import type { InboxSourceRegistry } from "../pi/inboxSourceRegistry";
import type { PiSessionHost } from "../pi/sessionHost";
import type { ProviderManager } from "../providers/providerManager";
import type { ProviderOAuthService } from "../providers/providerOAuthService";
import type { ApprovalService } from "../safety/approvalService";
import type { ProposalService } from "../safety/proposalService";
import { grantApprovedTool, revokeApprovedTool, validateUiConfigPatch } from "../safety/toolGrants";
import { buildGitWorkspaceDiffResult } from "../domain/workspaceFileTree";
import { clearConversationPermissionPresets, loadPermissionPolicy, permissionPolicyFilePath, revokeToolPermission, setConversationPermissionPreset, updatePermissionPolicy } from "../safety/permissionPolicy";
import type { RhythmScheduler } from "../scheduler/rhythmScheduler";
import type { GoalPatch, GoalService, RhythmPatch } from "../domain/goalService";
import type { InboxService } from "../domain/inboxService";
import type { SourceScheduleInput, SourceScheduleService } from "../domain/sourceScheduleService";
import type { DomainChanges } from "../domain/domainChanges";
import type { ResourceResolver } from "../domain/resourceResolver";
import type { ResourceLeaseCoordinator } from "../domain/resourceLeaseCoordinator";
import type { TaskService } from "../domain/taskService";
import type { ArtifactRepository } from "../storage/artifactRepository";
import type { TaskRepository } from "../storage/taskRepository";
import { TaskWorkbenchService } from "../domain/taskWorkbenchService";
import { partnerSubjectOf } from "../partners/partnerSubjects";
import type { NotificationService } from "../notifications/notificationService";
import type { ConfigStore, PartnerUpsert } from "../storage/configStore";
import type { SkillDraftService } from "../storage/skillDraftService";
import { WorkspaceStore } from "../storage/workspaceStore";
import { BrowserMandateStore } from "../storage/browserMandateStore";
import type { WorkspaceSaveInput } from "@shared/workspace";
import type { HostInboxPart, SelfUpdateView } from "@shared/hostBridge";
import type { MemoryService } from "../memory/memoryService";
import type { MemorySearchIndex } from "../memory/memorySearchIndex";
import { listArchivedKnowledge, restoreArchivedKnowledge, scanKnowledge } from "../memory/knowledgeLibrary";
import { PersonaService } from "../memory/personaService";
import type { SelfUpdateSink } from "../memory/selfUpdateCards";
import { NO_VERSION_LEFT, undoSelfUpdate } from "../memory/selfUpdateUndo";
import type { JinnPaths } from "../storage/paths";
import type { ThreadService } from "../domain/threadService";
import type { BackupService } from "../backup/backupService";
import {
  cancelPendingBackupRestore,
  clearBackupRestoreResult,
  inspectBackupArchive,
  prepareBackupRestore,
  readBackupRestoreStatus,
  removeEmptyDirectory,
  rollbackArchiveTarget,
} from "../backup/backupArchive";
import type { BackupExportSummary } from "@shared/ipc";
import type { ActionAuditListQuery, ActionAuditVerificationInput, InboxListQuery, RunTelemetryListQuery } from "@shared/domain";
import type { KeychainVault } from "../storage/vault";
import type { UserTerminalManager } from "../terminal/userTerminalManager";
import { registerBrowserIpcHandlers } from "./browserIpc";
import { registerChatIpcHandlers } from "./chatIpc";
import { SideChatService } from "../pi/sideChatService";
import type { IndependentInferenceService } from "../pi/independentInference";
import { registerSideChatIpcHandlers } from "./sideChatIpc";
import { registerLightAppsIpcHandlers, type LightAppsIpcDeps } from "./lightAppsIpc";
import { registerNotificationIpcHandlers } from "./notificationIpc";
import { registerProposalIpcHandlers } from "./proposalIpc";
import { registerProviderIpcHandlers } from "./providerIpc";
import { registerResourceIpcHandlers } from "./resourceIpc";
import { registerTaskIpcHandlers } from "./taskIpc";
import { registerTerminalIpcHandlers } from "./terminalIpc";
import { createTrustedIpcHandle } from "./trustedHandle";
import { MCP_SECRET_NAME_PATTERN } from "@shared/mcpPresets";
import type { McpServerView } from "@shared/ipc";
import { collectConfiguredMcpEntries } from "../pi/mcpConfigLoader";
import { installExternalSkill } from "../pi/externalSkillInstaller";
import { parseSkillMarkdown } from "../storage/skillFiles";

const execFileAsync = promisify(execFile);

export interface IpcRuntimeDeps {
  readonly rooms?: import("../room/service").RoomService;
  readonly paths: JinnPaths;
  readonly lightApps?: LightAppsIpcDeps["runner"];
  readonly configStore: ConfigStore;
  readonly skillDrafts?: SkillDraftService;
  readonly memoryService: MemoryService;
  /** The derived memory/skills search index; absent where no page or host assembled one. */
  readonly memorySearch?: Pick<MemorySearchIndex, "search"> & Partial<Pick<MemorySearchIndex, "syncNow">>;
  readonly personaService: PersonaService;
  readonly selfUpdates: SelfUpdateSink;
  readonly goalService: GoalService;
  readonly inboxService: InboxService;
  readonly sourceSchedule: SourceScheduleService;
  readonly resourceResolver: ResourceResolver;
  readonly taskService: TaskService;
  /** The task workbench's batched read model is assembled here, once, over the same repository. */
  readonly taskRepository: TaskRepository;
  /** Immediate execution trigger for tasks (`▶ 立即执行` / `startMode === 'immediate'`, v21). */
  readonly startTaskNow?: (taskId: string) => Promise<import("@shared/taskIpc").TaskStartNowResult>;
  readonly assetService?: import("../../../../../packages/host-sdk/src/assetContract").AssetApi;
  readonly independentInference?: IndependentInferenceService;
  readonly artifactRepository: ArtifactRepository;
  readonly notificationService: NotificationService;
  /** Told whenever something a page shows has changed, from wherever the change came. */
  readonly domainChanges: DomainChanges;
  readonly threadService: ThreadService;
  readonly backup: BackupService;
  readonly vault: KeychainVault;
  readonly providerManager: ProviderManager;
  readonly providerOAuthService: ProviderOAuthService;
  /** The page is up and listening for notices; absent where no page backs the host. */
  readonly onRendererReady?: () => void;
  /** Keeps the system's "start at login" equal to the setting; absent where no desktop session backs the host. */
  readonly syncLoginItem?: (openAtLogin: boolean) => void;
  readonly extensionManager: ExtensionManager;
  readonly inboxSourceRegistry: InboxSourceRegistry;
  readonly extensionConfigRegistry: ExtensionConfigRegistry;
  readonly attachmentService: AttachmentService;
  readonly sessionHost: PiSessionHost;
  readonly browserManager: DualProfileBrowserManager;
  readonly terminalManager: UserTerminalManager;
  readonly partnerManager: PartnerManager;
  readonly leaseCoordinator?: Pick<ResourceLeaseCoordinator, "listActiveLeases" | "resolveReconciliation">;
  readonly approvalService: ApprovalService;
  readonly proposalService: ProposalService;
  readonly rhythmScheduler: RhythmScheduler;
  readonly getChannelBinding?: (threadId: string) => import("@shared/domain").ThreadRecord["channelBinding"];
  /** Whether a renderer is the app's own window. Nothing else is answered. */
  readonly isTrustedSender: (sender: WebContents) => boolean;
}

export function registerJinnIpcHandlers(deps: IpcRuntimeDeps): void {
  const handle = createTrustedIpcHandle(deps.isTrustedSender);
  if(deps.rooms) handle("jinn:room",(_event,id:string,input:unknown)=>deps.rooms!.request(id,input));
  if (deps.assetService) {
    const assets = deps.assetService;
    handle("jinn:assets:types", () => assets.types());
    handle("jinn:assets:listTypeDefinitions", () => assets.listTypeDefinitions());
    handle("jinn:assets:registerType", (_event, input: Parameters<typeof assets.registerType>[0]) => assets.registerType(input));
    handle("jinn:assets:mergeTypes", (_event, input: Parameters<typeof assets.mergeTypes>[0]) => assets.mergeTypes(input));
    handle("jinn:assets:discover", (_event, input: Parameters<typeof assets.discover>[0]) => assets.discover(input));
    handle("jinn:assets:schema", (_event, type: Parameters<typeof assets.schema>[0]) => assets.schema(type));
    handle("jinn:assets:defineField", (_event, input: Parameters<typeof assets.defineField>[0]) => assets.defineField(input));
    handle("jinn:assets:patch", (_event, input: Parameters<typeof assets.patch>[0]) => assets.patch(input));
    handle("jinn:assets:patchCandidate", (_event, input: Parameters<typeof assets.patchCandidate>[0]) => assets.patch(input));
    handle("jinn:assets:search", (_event, input: Parameters<typeof assets.search>[0]) => assets.search(input));
    handle("jinn:assets:get", (_event, typeOrId: string, id?: string) => assets.get(typeOrId, id));
    handle("jinn:assets:getById", (_event, id: string) => assets.getById(id));
    handle("jinn:assets:getByKey", (_event, key: string) => assets.getByKey(key));
    handle("jinn:assets:add", (_event, input: Parameters<typeof assets.add>[0]) => assets.add(input));
    handle("jinn:assets:update", (_event, input: Parameters<typeof assets.update>[0]) => assets.update(input));
    handle("jinn:assets:remove", (_event, input: Parameters<typeof assets.remove>[0]) => assets.remove(input));
    handle("jinn:assets:link", (_event, input: Parameters<typeof assets.link>[0]) => assets.link(input));
    handle("jinn:assets:unlink", (_event, input: Parameters<typeof assets.unlink>[0]) => assets.unlink(input));
    handle("jinn:assets:listLinks", (_event, assetId: string) => assets.listLinks(assetId));
  }
  const browserMandates = new BrowserMandateStore(deps.paths.browserMandatesFile);
  registerChatIpcHandlers(
    {
      threads: deps.threadService,
      attachmentService: deps.attachmentService,
      sessionHost: deps.sessionHost,
      partnerManager: deps.partnerManager,
      resourceResolver: deps.resourceResolver,
      onThreadDeleted: (threadId) => {
        setConversationPermissionPreset(permissionPolicyFilePath(deps.paths.homeDir), threadId, "inherit");
        browserMandates.revoke(threadId);
        void deps.browserManager.releaseConversation(threadId).catch(error => console.warn("[browser] 释放对话页面失败", error));
        deps.terminalManager.stopTerminalsForThread(threadId);
        deps.domainChanges.notify("goals");
        deps.domainChanges.notify("rhythms");
        deps.domainChanges.notify("inbox");
      },
      onThreadCatalogChanged: () => void deps.memorySearch?.syncNow?.().catch(() => undefined),
      rooms: deps.rooms,
      getChannelBinding: deps.getChannelBinding,
    },
    handle,
  );
  registerSideChatIpcHandlers(
    new SideChatService({ paths: deps.paths, threads: deps.threadService, configStore: deps.configStore, sessionHost: deps.sessionHost, inference: deps.independentInference }),
    handle,
  );
  registerResourceIpcHandlers(
    {
      resolver: deps.resourceResolver,
      tasks: deps.taskService,
      artifacts: deps.artifactRepository,
      onArtifactsChanged: () => {
        deps.domainChanges.notify("goals");
        void deps.memorySearch?.syncNow?.().catch(() => undefined);
      },
    },
    handle,
  );
  // The workbench read model + the host-side partner subject resolver (V2.1 §5.2): the identity a
  // card records is derived here from the REAL partner config, never from the renderer.
  const taskWorkbench = new TaskWorkbenchService({
    tasks: deps.taskService,
    repo: deps.taskRepository,
    activePartnerJobs: () => deps.partnerManager.listActiveJobStates(),
    resolvePartnerName: (partnerId) => deps.partnerManager.getPartner(partnerId)?.name ?? null,
    artifacts: deps.artifactRepository,
    resolver: deps.resourceResolver,
  });
  registerTaskIpcHandlers(
    {
      tasks: deps.taskService,
      workbench: taskWorkbench,
      partnerSubject: (partnerId, role) => partnerSubjectOf(partnerId, role, (id) => deps.partnerManager.getPartner(id)),
      startTaskNow: deps.startTaskNow,
      setTaskSchedule: async (taskId, input) => {
        const task = await deps.taskService.getTask(taskId);
        if (!task) throw new Error(`任务 ${taskId} 不存在；未设置定时触发。`);
        const saved = await deps.goalService.upsertTaskScheduleRhythm({
          taskId: task.id,
          taskTitle: task.title,
          goalId: task.goalId,
          enabled: input.enabled ?? true,
          runOnce: input.runOnce,
          runAt: input.runAt ?? null,
          cronExpr: input.cronExpr ?? null,
          timezone: input.timezone ?? null,
        });
        return {
          rhythmId: saved.id,
          enabled: saved.enabled,
          runOnce: saved.runOnce === true,
          runAt: saved.runAt ?? null,
          cronExpr: saved.cronExpr,
          timezone: saved.timezone ?? null,
          nextRunAt: saved.nextRunAt,
          lastRunAt: saved.lastRunAt,
          lastStatus: saved.lastStatus ?? null,
        };
      },
      clearTaskSchedule: async (taskId) => {
        const existing = await deps.goalService.listRhythms();
        const bound = existing.find((r) => r.targetRef === `task:${taskId}`);
        if (bound) await deps.rhythmScheduler.cancelRhythm(bound.id).catch(() => false);
        return deps.goalService.clearTaskScheduleRhythm(taskId);
      },
      ...(deps.leaseCoordinator ? {
        resourceLeases: deps.leaseCoordinator,
        onLeaseResolved: () => {
          deps.domainChanges.notify("goals");
          deps.domainChanges.notify("partners");
        },
      } : {}),
    },
    handle,
  );
  if (deps.lightApps) {
    registerLightAppsIpcHandlers(
      {
        homeDir: deps.paths.homeDir,
        runner: deps.lightApps,
        configStore: deps.configStore,
        openPath: (path) => shell.openPath(path),
        onChanged: () => {
          deps.domainChanges.notify("apps");
          void deps.memorySearch?.syncNow?.().catch(() => undefined);
        },
      },
      handle,
    );
  }
  // 1b. named directory groups, and directories used before
  const workspaceStore = new WorkspaceStore(deps.paths.workspacesFile);
  handle("jinn:workspaces:list", () => workspaceStore.list());
  handle("jinn:workspaces:save", (_event, input: WorkspaceSaveInput) => workspaceStore.save(input));
  handle("jinn:workspaces:remove", (_event, id: string) => workspaceStore.remove(id));
  handle("jinn:workspaces:touchRecent", (_event, path: string) => workspaceStore.touchRecent(path));
  registerNotificationIpcHandlers({ service: deps.notificationService }, handle);
  registerProposalIpcHandlers({ service: deps.proposalService }, handle);
  registerBrowserIpcHandlers({ browserManager: deps.browserManager, mandates: browserMandates }, handle);
  // 2b. interactive PTY terminal
  registerTerminalIpcHandlers(deps.terminalManager, handle);

  // 3. providers, custom providers, enabled models, OAuth & vault
  registerProviderIpcHandlers(
    { providerManager: deps.providerManager, providerOAuthService: deps.providerOAuthService },
    handle,
  );

  // 4. inbox
  // 4. inbox. Thin: the service holds the one way in, and tells the pages.
  handle("jinn:inbox:list", (_event, status?: InboxItemStatus) => deps.inboxService.list(status));
  handle("jinn:inbox:page", (_event, query?: InboxListQuery) => deps.inboxService.listPage(query ?? {}));
  handle("jinn:inbox:countByStatus", (_event, query?: Pick<InboxListQuery, "sourceExtensionId" | "search" | "from" | "to">) =>
    deps.inboxService.countByStatus(query ?? {}),
  );
  handle("jinn:inbox:capture", (_event, input: { title: string; parts: readonly HostInboxPart[] }) => deps.inboxService.capture(input));
  handle("jinn:inbox:updateStatus", (_event, itemId: string, status: InboxItemStatus, threadId?: string) =>
    deps.inboxService.updateStatus(itemId, status, threadId),
  );
  handle(
    "jinn:inbox:convertToTask",
    (_event, input: Parameters<InboxService["convertToTask"]>[0]) =>
      deps.inboxService.convertToTask(input, deps.taskService, "user"),
  );
  handle("jinn:inbox:deleteItem", (_event, itemId: string) => deps.inboxService.deleteItem(itemId));
  handle("jinn:inbox:listSources", () => deps.inboxService.listSources());
  handle("jinn:inbox:setSourceSchedule", (_event, sourceId: string, input: SourceScheduleInput) => deps.sourceSchedule.set(sourceId, input));
  handle("jinn:inbox:clearSourceSchedule", (_event, sourceId: string) => deps.sourceSchedule.clear(sourceId));
  handle("jinn:inbox:syncSource", (_event, sourceId: string, options?: { readonly maxResults?: number }) =>
    deps.inboxService.syncSource(sourceId, options),
  );
  handle("jinn:inbox:connectSource", (_event, sourceId: string, options?: Readonly<Record<string, string>>) =>
    deps.inboxService.connectSource(sourceId, options),
  );
  handle("jinn:inbox:disconnectSource", (_event, sourceId: string, accountKey?: string) =>
    deps.inboxService.disconnectSource(sourceId, accountKey),
  );

  // 5. goals & rhythms. Thin, as the inbox: one service, fields left out keep their values.
  handle("jinn:goals:listGoals", () => deps.goalService.listGoals());
  handle("jinn:goals:listTasks", (_event, goalId: string) => deps.taskService.listTasks({ goalId, limit: 30 }));
  handle("jinn:goals:listArtifacts", (_event, goalId: string) => deps.artifactRepository.list({ goalId, limit: 30 }));
  handle("jinn:goals:upsertGoal", async (_event, goal: GoalPatch) => {
    const prev = goal.id ? await deps.goalService.getGoal(goal.id) : null;
    const saved = await deps.goalService.upsertGoal(goal, "owner");
    if (saved.threadId && prev?.workspacePath !== saved.workspacePath) {
      deps.sessionHost.invalidateThreadSession(saved.threadId);
    }
    return saved;
  });
  handle("jinn:goals:recordGoalProgress", (_event, goalId: string, input: GoalProgressReadingInput) =>
    deps.goalService.recordGoalProgress(goalId, input, "owner"),
  );
  handle("jinn:goals:deleteGoal", (_event, goalId: string) => deps.goalService.deleteGoal(goalId));
  handle("jinn:goals:listRhythms", () => deps.goalService.listRhythms());
  handle("jinn:goals:upsertRhythm", (_event, rhythm: RhythmPatch) => deps.goalService.upsertRhythm(rhythm));
  handle("jinn:goals:deleteRhythm", (_event, rhythmId: string) => deps.goalService.deleteRhythm(rhythmId));
  handle("jinn:goals:toggleRhythm", (_event, rhythmId: string, enabled: boolean) => deps.goalService.toggleRhythm(rhythmId, enabled));
  handle("jinn:goals:startRhythmNow", (_event, rhythmId: string) => deps.rhythmScheduler.startNow(rhythmId));
  handle("jinn:goals:triggerRhythmNow", (_event, rhythmId: string) => deps.goalService.triggerRhythmNow(rhythmId, deps.rhythmScheduler));
  handle("jinn:goals:listRunningRhythms", () => deps.rhythmScheduler.inflightIds());
  handle("jinn:goals:cancelRhythm", (_event, rhythmId: string) => deps.goalService.cancelRhythm(rhythmId, deps.rhythmScheduler));

  // 6. partners
  handle("jinn:partners:list", () => deps.partnerManager.listPartners());
  handle("jinn:partners:listRuntimes", () => deps.partnerManager.listRuntimes());
  handle("jinn:partners:setupRuntime", (_event, runtimeId: PartnerRuntimeKind, values: Readonly<Record<string, string>>) => deps.partnerManager.setupRuntime(runtimeId, values));
  handle("jinn:partners:discoverAgents", () => deps.partnerManager.discoverAgents());
  handle("jinn:partners:readPrompt", (_event, partnerId: string) => {
    const partner = deps.configStore.getPartner(partnerId);
    return partner ? deps.configStore.readPartnerPrompt(partner) : "";
  });
  handle("jinn:partners:upsert", async (_event, upsert: PartnerUpsert, promptMarkdown?: string) => {
    const saved = await deps.partnerManager.upsertPartner(upsert, promptMarkdown);
    deps.domainChanges.notify("partners");
    return saved;
  });
  handle("jinn:partners:decidePersonaProposal", async (_event, input: { threadId: string; changeId: string; apply: boolean }) => {
    const settled = await deps.personaService.decideProposal(input.changeId, input.apply);
    if (!settled) throw new Error("这个待确认的人设修改已经不在了，人设没有因此改动。可能已经在别处处理过；刷新对话后再试。");
    deps.selfUpdates.post(input.threadId, { kind: "settled", changeId: input.changeId, status: settled.status, update: settled });
  });
  handle("jinn:partners:remove", async (_event, partnerId: string) => {
    const removed = await deps.partnerManager.deletePartner(partnerId);
    if (removed) deps.domainChanges.notify("partners");
    return removed;
  });
  handle("jinn:partners:listJobs", (_event, parentThreadId?: string) =>
    deps.partnerManager.listJobs(parentThreadId),
  );
  handle("jinn:partners:listArtifacts", (_event, jobId: string) =>
    deps.artifactRepository.list({ partnerJobId: jobId, limit: 30 }),
  );
  handle("jinn:partners:cancelJob", (_event, jobId: string) => deps.partnerManager.cancelJob(jobId));
  handle("jinn:partners:getJobProgress", (_event, jobId: string) => deps.partnerManager.getJobProgress(jobId));
  handle("jinn:partners:checkHealth", (_event, partnerId: string) =>
    deps.partnerManager.checkHealth(partnerId),
  );
  handle("jinn:partners:probeSessionConfig", (_event, partnerId: Parameters<typeof deps.partnerManager.probePartnerConfig>[0] | string, force?: boolean) =>
    typeof partnerId === "string" ? deps.partnerManager.probeSessionConfig(partnerId, force === true) : deps.partnerManager.probePartnerConfig(partnerId, force === true),
  );
  handle("jinn:partners:getCachedSessionConfig", (_event, partnerId: string) =>
    deps.partnerManager.getCachedSessionConfig(partnerId),
  );

  // 7. memory & skills. Memory changes go through the one service; each leaves a kept version.
  handle("jinn:memory:view", () => deps.memoryService.view());
  // Rollout rework #3: the entries currently in force, so the session detail can name and link them.
  handle("jinn:memory:activeEntries", () => deps.memoryService.activeEntries());
  handle("jinn:inbox:listByThread", (_event, threadId: string) => deps.inboxService.listByThread(threadId));
  handle("jinn:inbox:readItem", (_event, itemId: string) => deps.inboxService.read(itemId));
  handle("jinn:memory:search", (_event, query: string, limit?: number, scope?: "all" | "knowledge") =>
    deps.memorySearch?.search(query, limit, scope === "knowledge" ? "knowledge" : "all") ?? Promise.resolve([]),
  );
  handle("jinn:memory:knowledgeStatus", () => {
    const { documents, revision: _revision, ...status } = scanKnowledge(deps.configStore.getConfig().knowledgeRoots);
    return { ...status, total: documents.length };
  });
  handle("jinn:memory:listArchivedKnowledge", () => {
    const { items, ...status } = listArchivedKnowledge(deps.configStore.getConfig().knowledgeRoots);
    return { items, ...status, total: items.length };
  });
  handle(
    "jinn:memory:restoreArchivedKnowledge",
    (_event, input: { readonly archivePath: string; readonly targetRelativePath?: string; readonly overwrite?: boolean }) => {
      const restored = restoreArchivedKnowledge(deps.configStore.getConfig().knowledgeRoots, input);
      deps.domainChanges.notify("memory");
      void deps.memorySearch?.syncNow?.().catch(() => undefined);
      return restored;
    },
  );
  handle("jinn:memory:saveMain", async (_event, content: string) => {
    await deps.memoryService.saveHuman(content, "在记忆页手动保存");
    deps.domainChanges.notify("memory");
    return deps.memoryService.view();
  });
  handle("jinn:memory:restoreVersion", async (_event, versionId: string) => {
    const before = deps.memoryService.activeEntries();
    if (!(await deps.memoryService.restore(versionId, "在记忆页恢复历史版本"))) throw new Error("这个版本已经不在保留的最近 20 版里，无法恢复；当前记忆没有改动。可以选列表里更近的版本恢复。");
    const afterIds = new Set(deps.memoryService.activeEntries().map((entry) => entry.id));
    const removed = before.filter((entry) => !afterIds.has(entry.id));
    if (removed.length > 0) {
      deps.memoryService.notifyExternalInvalidation({ reason: "在记忆页恢复历史版本", retracted: removed });
    }
    deps.domainChanges.notify("memory");
    return deps.memoryService.view();
  });
  handle("jinn:memory:adoptCandidate", async (_event, input: { entryId: string; supersedesId?: string }) => {
    const receipt = await deps.memoryService.adopt(input.entryId, "", input.supersedesId);
    if (!receipt) throw new Error("这条候选已经不在待确认列表里，没有采纳任何内容；现有记忆没有改动。刷新记忆页后再试。");
    deps.domainChanges.notify("memory");
    return deps.memoryService.view();
  });
  handle("jinn:memory:reviseFromUi", async (_event, input: Parameters<typeof deps.memoryService.reviseFromUi>[0]) => {
    await deps.memoryService.reviseFromUi(input);
    deps.domainChanges.notify("memory");
    return deps.memoryService.view();
  });
  handle("jinn:memory:undoSelfUpdate", async (_event, input: { threadId: string; update: SelfUpdateView }) => {
    const before = input.update.target === "memory" ? deps.memoryService.activeEntries() : [];
    const undone = await undoSelfUpdate(deps.memoryService, deps.personaService, input.update);
    if (!undone) throw new Error(NO_VERSION_LEFT);
    if (input.update.target === "memory" && before.length > 0) {
      const afterIds = new Set(deps.memoryService.activeEntries().map((entry) => entry.id));
      const removed = before.filter((entry) => !afterIds.has(entry.id));
      if (removed.length > 0) {
        deps.memoryService.notifyExternalInvalidation({
          threadId: input.threadId,
          reason: `撤销：${input.update.reason}`,
          retracted: removed,
        });
      }
    }
    deps.domainChanges.notify(input.update.target === "memory" ? "memory" : "partners");
    deps.selfUpdates.post(input.threadId, { kind: "settled", changeId: input.update.changeId, status: "undone", update: undone });
  });
  handle("jinn:memory:consolidate", async () => {
    await deps.memoryService.consolidate();
    return deps.memoryService.view();
  });
  handle("jinn:memory:listTopicNotes", () => deps.configStore.listTopicNotes());
  handle("jinn:memory:readTopicNote", (_event, topic: string) => deps.configStore.readTopicNote(topic));
  handle("jinn:memory:writeTopicNote", (_event, topic: string, content: string) => {
    const result = deps.configStore.writeTopicNote(topic, content);
    // The search index scans the memory directory; a new note file is only findable after a sync.
    void deps.memorySearch?.syncNow?.().catch(() => undefined);
    return result;
  });
  handle("jinn:memory:deleteTopicNote", (_event, topic: string) => {
    const deleted = deps.configStore.deleteTopicNote(topic);
    void deps.memorySearch?.syncNow?.().catch(() => undefined);
    return deleted;
  });
  handle("jinn:memory:listSkills", async () => {
    await deps.extensionManager.ensureResolved();
    return deps.extensionManager.listSkills();
  });
  handle("jinn:memory:listSkillDiagnostics", async () => {
    await deps.extensionManager.ensureResolved();
    return deps.extensionManager.listSkillDiagnostics();
  });
  handle("jinn:memory:globalSkills", async () => {
    await deps.extensionManager.ensureResolved();
    return deps.extensionManager.globalSkills();
  });
  handle("jinn:memory:setGlobalSkills", async (_event, enabled: boolean) => {
    const setting = await deps.extensionManager.setGlobalSkills(enabled === true);
    return { ...setting, skills: deps.extensionManager.listSkills() };
  });
  const requireDiscoveredSkill = async (filePath: string) => {
    await deps.extensionManager.ensureResolved();
    const wanted = resolve(filePath);
    const found = deps.extensionManager.listSkills().find((skill) => resolve(skill.path) === wanted);
    if (!found) throw new Error("未找到这个已发现的技能；它可能已被移动、删除或未加载，请刷新列表。引用本身没有改动。");
    return found;
  };
  handle("jinn:memory:readSkill", async (_event, filePath: string) => {
    const skill = await requireDiscoveredSkill(filePath);
    return deps.configStore.readSkillFile(skill.path, {
      allowedRoots: [deps.paths.skillsDir, dirname(skill.path)],
    });
  });
  handle("jinn:memory:getSkillDetail", async (_event, filePath: string) => {
    const skill = await requireDiscoveredSkill(filePath);
    const skillDir = dirname(resolve(skill.path));
    // Reads are bounded to the discovered skill's own directory, never an arbitrary SKILL.md path.
    const doc = deps.configStore.readSkillFile(skill.path, { allowedRoots: [skillDir] });
    const parsed = parseSkillMarkdown(doc.content);
    const tree = deps.configStore.skillResourceTree(skillDir);
    const impact = deps.configStore.skillDeleteImpact(skill.path);
    const offeredToModel = skill.disableModelInvocation !== true;
    return {
      skill,
      frontmatter: parsed.frontmatter,
      frontmatterError: parsed.error,
      content: doc.content,
      body: parsed.body,
      contentTruncated: false,
      totalChars: doc.content.length,
      revision: doc.revision,
      editable: doc.editable,
      resources: tree.nodes,
      resourceCount: tree.resourceCount,
      resourcesTruncated: tree.truncated,
      impact: {
        ...impact,
        editable: doc.editable,
        offeredToModel,
        disabledModelInvocation: skill.disableModelInvocation === true,
      },
      diagnostics: skill.diagnostics ?? [],
    };
  });
  handle("jinn:memory:readSkillResource", async (_event, filePath: string, relativePath: string) => {
    const skill = await requireDiscoveredSkill(filePath);
    const skillDir = dirname(resolve(skill.path));
    return deps.configStore.readSkillResource(skillDir, relativePath);
  });
  handle("jinn:memory:saveSkill", async (_event, name: string, content: string) => {
    const savedPath = deps.configStore.saveSkill(name, content);
    await deps.extensionManager.reload({ probeMcp: false });
    return {
      path: savedPath,
      skills: deps.extensionManager.listSkills(),
    };
  });
  handle("jinn:memory:installExternalSkill", async (_event, source: string) => {
    const installed = await installExternalSkill(deps.paths.skillsDir, source);
    await deps.extensionManager.reload({ probeMcp: false });
    return { ...installed, skills: deps.extensionManager.listSkills() };
  });
  handle("jinn:memory:listSkillDrafts", () => deps.skillDrafts?.list() ?? []);
  handle("jinn:memory:approveSkillDraft", async (_event, id: string) => {
    if (!deps.skillDrafts) throw new Error("当前宿主未装配 Skill 草案存储。");
    const result = deps.skillDrafts.approve(id);
    try {
      await deps.extensionManager.reload({ probeMcp: false });
      return { path: result.path, skills: deps.extensionManager.listSkills() };
    } catch (error: unknown) {
      const reloadError = error instanceof Error ? error.message : String(error);
      console.warn(`[Jinn Skills] Skill draft saved but extension reload failed: ${reloadError}`);
      return { path: result.path, skills: deps.extensionManager.listSkills(), reloadError };
    }
  });
  handle("jinn:memory:discardSkillDraft", (_event, id: string) => deps.skillDrafts?.discard(id) ?? false);
  handle("jinn:memory:updateSkill", async (_event, filePath: string, content: string, revision?: string) => {
    const skill = await requireDiscoveredSkill(filePath);
    const savedPath = deps.configStore.updateSkillFile(skill.path, content, { revision });
    await deps.extensionManager.reload({ probeMcp: false });
    const updated = deps.configStore.readSkillFile(savedPath, { allowedRoots: [deps.paths.skillsDir] });
    return {
      path: savedPath,
      revision: updated.revision,
      skills: deps.extensionManager.listSkills(),
    };
  });
  handle("jinn:memory:getSkillDeleteImpact", async (_event, filePath: string) => {
    const skill = await requireDiscoveredSkill(filePath);
    const impact = deps.configStore.skillDeleteImpact(skill.path);
    return {
      ...impact,
      offeredToModel: skill.disableModelInvocation !== true && !(skill.origin === "global" && !deps.extensionManager.globalSkills().enabled),
      disabledModelInvocation: skill.disableModelInvocation === true,
    };
  });
  handle("jinn:memory:deleteSkill", async (_event, filePath: string, options?: { readonly confirmed?: boolean }) => {
    if (options?.confirmed !== true) {
      throw new Error("删除技能前需要确认影响范围（目录、资源和不可恢复说明）；没有删除任何文件。");
    }
    const skill = await requireDiscoveredSkill(filePath);
    if (!deps.configStore.isUserOwnedSkillPath(skill.path)) {
      throw new Error("只有个人创建、存放在 ~/.jinn/skills/ 下的技能可以删除；扩展或本机其他工具的技能请在其来源处管理。");
    }
    const outcome = deps.configStore.trashSkill(skill.path);
    await deps.extensionManager.reload({ probeMcp: false });
    return {
      deleted: outcome.trashed,
      trashPath: outcome.trashPath,
      skills: deps.extensionManager.listSkills(),
    };
  });
  handle("jinn:memory:restoreSkill", async (_event, trashPath: string) => {
    const restoredPath = deps.configStore.restoreTrashedSkill(trashPath);
    await deps.extensionManager.reload({ probeMcp: false });
    return { path: restoredPath, skills: deps.extensionManager.listSkills() };
  });
  handle("jinn:memory:openHomeDir", async () => {
    await shell.openPath(deps.paths.homeDir);
  });

  // 8. approvals & scoped tool grants
  handle("jinn:approvals:listPending", () => deps.approvalService.listPending());
  handle(
    "jinn:approvals:resolve",
    async (_event, approvalId: string, decision: "approved" | "denied", note?: string, alwaysAllowTool?: boolean, allowSameSite?: boolean) => {
      const resolved = await deps.approvalService.resolve(approvalId, decision, note, allowSameSite === true);
      const toolGrantApplied =
        decision === "approved" && alwaysAllowTool === true && resolved.toolName.startsWith("mcp__") && !resolved.toolName.startsWith("mcp__browser__")
          ? grantApprovedTool(deps.configStore, deps.paths.piMcpFile, resolved.toolName) !== null
          : false;
      return { approval: resolved, toolGrantApplied };
    },
  );
  handle("jinn:safety:listToolGrants", () => deps.configStore.getConfig().approvedToolGrants ?? []);
  handle("jinn:safety:revokeToolGrant", (_event, toolName: string) => {
    revokeToolPermission(permissionPolicyFilePath(deps.paths.homeDir), toolName);
    return revokeApprovedTool(deps.configStore, toolName);
  });
  handle("jinn:safety:getPermissionPolicy", () => loadPermissionPolicy(permissionPolicyFilePath(deps.paths.homeDir)));
  handle("jinn:safety:getConversationPermission", (_event, threadId: string) => deps.sessionHost.getConversationPermission(threadId));
  handle("jinn:safety:setConversationPermission", async (_event, threadId: string, preset: ConversationPermissionPreset) => {
    const change = () => deps.sessionHost.setConversationPermission(threadId, preset);
    const next = deps.rooms ? await deps.rooms.update(threadId, true, change) : await change();
    // A changed grant retires the previous execution environment, including its persistent PTYs.
    deps.terminalManager.stopFullAccessTerminals(threadId);
    return next;
  });
  handle("jinn:safety:updatePermissionPolicy", async (_event, patch: Partial<Omit<PermissionPolicy, "schemaVersion">>) => {
    const path = permissionPolicyFilePath(deps.paths.homeDir);
    const next = updatePermissionPolicy(path, patch);
    if (patch.mode !== undefined || patch.fileWriteAccess !== undefined || patch.localExecution !== undefined) {
      clearConversationPermissionPresets(path);
      deps.terminalManager.stopFullAccessTerminals();
      await deps.rooms?.drainAll();
    }
    return next;
  });

  // 9. settings, secrets, extensions & telemetry
  handle("jinn:settings:getConfig", () => deps.configStore.getConfig());
  handle("jinn:settings:updateConfig", (_event, patch: Partial<AppConfig>) => {
    validateUiConfigPatch(patch as Readonly<Record<string, unknown>>);
    const next = deps.configStore.updateConfig(patch);
    if (patch.knowledgeRoots !== undefined) {
      deps.domainChanges.notify("memory");
      void deps.memorySearch?.syncNow?.().catch((error: unknown) => console.warn("[Jinn Knowledge] index refresh failed", String(error)));
    }
    // What the system holds about starting at login follows the setting the moment it changes.
    if (patch.openAtLogin !== undefined) deps.syncLoginItem?.(next.openAtLogin === true);
    return next;
  });
  handle("jinn:settings:listModels", () => deps.sessionHost.listAvailableModels());
  handle("jinn:settings:listExtensions", async () => {
    await deps.extensionManager.ensureResolved();
    return deps.extensionManager.listExtensions();
  });
  handle("jinn:settings:listToolMetadata", async () => {
    await deps.extensionManager.ensureResolved();
    return deps.extensionManager.listToolMetadata();
  });
  handle("jinn:settings:listExtensionConfigs", async () => {
    await deps.extensionManager.ensureResolved();
    return deps.extensionConfigRegistry.listSnapshots();
  });
  handle(
    "jinn:settings:saveExtensionConfig",
    async (_event, extensionId: string, values: Readonly<Record<string, string | boolean>>) => {
      await deps.extensionManager.ensureResolved();
      return deps.extensionConfigRegistry.saveValues(extensionId, values);
    },
  );
  handle(
    "jinn:settings:runExtensionAction",
    async (_event, extensionId: string, actionId: string, values?: Readonly<Record<string, string | boolean>>) => {
      await deps.extensionManager.ensureResolved();
      return deps.extensionConfigRegistry.runAction(extensionId, actionId, values);
    },
  );
  handle("jinn:settings:createLocalExtension", (_event, slug: string, code: string) =>
    deps.extensionManager.createLocalExtension(slug, code),
  );
  handle("jinn:settings:reloadExtensions", () =>
    deps.extensionManager.reload({ probeMcp: true }),
  );
  handle("jinn:settings:toggleExtension", (_event, id: string, enabled: boolean) =>
    deps.extensionManager.toggleExtension(id, enabled),
  );
  handle("jinn:settings:addPackage", (_event, source: string) =>
    deps.extensionManager.addPackage(source),
  );
  handle("jinn:settings:removePackage", (_event, id: string) => deps.extensionManager.removePackage(id));
  handle("jinn:settings:getExtensionDetail", async (_event, id: string) => {
    await deps.extensionManager.ensureResolved();
    const info = deps.extensionManager.listExtensions().find((entry) => entry.id === id);
    if (!info) throw new Error("未找到这个插件；列表可能已过期，请刷新后重试。");
    const [inboxSources, configPanels] = await Promise.all([
      deps.inboxSourceRegistry.listStatuses(),
      deps.extensionConfigRegistry.listSnapshots(),
    ]);
    return buildExtensionDetail({
      info,
      tools: deps.extensionManager.listToolMetadata(),
      skills: deps.extensionManager.listSkills(),
      inboxSources,
      configPanels,
    });
  });
  handle("jinn:settings:checkPluginUpdates", () => deps.extensionManager.checkPluginUpdates());
  handle("jinn:settings:updatePlugins", (_event, id?: string) => deps.extensionManager.updatePlugins(id));
  handle("jinn:settings:uninstallPackage", (_event, id: string) => deps.extensionManager.uninstallPackage(id));
  handle("jinn:settings:deleteLocalExtension", (_event, id: string) =>
    deps.extensionManager.deleteLocalExtension(id),
  );
  handle("jinn:settings:openLocalExtension", async (_event, id: string) => {
    const target = deps.extensionManager.localExtensionPath(id);
    const error = await shell.openPath(target);
    if (error) throw new Error(`没能打开文件：${error}`);
  });
  handle("jinn:settings:upsertMcpServer", (_event, serverId: string, config: McpServerInput) =>
    deps.extensionManager.upsertMcpServer(serverId, config),
  );
  handle("jinn:settings:removeMcpServer", (_event, serverId: string) =>
    deps.extensionManager.removeMcpServer(serverId),
  );
  handle("jinn:settings:listMcpServers", (): Promise<readonly McpServerView[]> =>
    Promise.resolve(
      collectConfiguredMcpEntries(deps.paths, deps.configStore).map((entry) => ({ id: entry.id, config: entry.config })),
    ),
  );
  handle("jinn:settings:saveMcpSecret", (_event, name: string, value: string): Promise<void> => {
    // Under the MCP prefix only: a page that saves a key for a service must not reach a model provider's.
    if (!MCP_SECRET_NAME_PATTERN.test(name)) {
      throw new Error("钥匙串条目名称只能包含字母、数字、点、下划线、冒号和连字符。");
    }
    const secretName = `mcp:${name.replace(/^mcp:/u, "")}`;
    return value ? deps.vault.setSecret(secretName, value) : deps.vault.deleteSecret(secretName).then(() => undefined);
  });
  handle("jinn:settings:getTelemetrySummary", () => deps.threadService.telemetrySummary());
  handle("jinn:settings:pageRunTelemetry", (_event, query?: RunTelemetryListQuery) =>
    deps.threadService.telemetryRuns(query ?? {}),
  );
  handle("jinn:settings:listActionAudits", (_event, limit?: number) =>
    deps.approvalService.listActionAudits(Math.max(1, Math.min(200, limit ?? 50))),
  );
  handle("jinn:settings:pageActionAudits", (_event, query?: ActionAuditListQuery) =>
    deps.approvalService.listActionAuditsPage(query ?? {}),
  );
  handle("jinn:settings:countUnresolvedActionAudits", () => deps.approvalService.countUnresolvedActionAudits());
  handle("jinn:settings:verifyActionAudit", (_event, input: ActionAuditVerificationInput) =>
    deps.approvalService.verifyActionAudit(input),
  );
  handle("jinn:settings:chooseBackupArchivePath", async (_event, kind: "export" | "restore") => {
    if (kind === "restore") {
      const chosen = await dialog.showOpenDialog({
        title: "选择可恢复备份目录",
        properties: ["openDirectory"],
      });
      return chosen.canceled ? null : (chosen.filePaths[0] ?? null);
    }
    const chosen = await dialog.showSaveDialog({
      title: "导出可恢复备份",
      defaultPath: `jinn-backup-${new Date().toISOString().slice(0, 10)}.jinnbackup`,
      filters: [{ name: "Jinn 可恢复备份", extensions: ["jinnbackup"] }],
    });
    return chosen.canceled || !chosen.filePath ? null : chosen.filePath;
  });
  handle("jinn:settings:exportBackupArchive", async (_event, targetDir?: string) => {
    let target = targetDir?.trim();
    if (!target) {
      const chosen = await dialog.showSaveDialog({
        title: "导出可恢复备份",
        defaultPath: `jinn-backup-${new Date().toISOString().slice(0, 10)}.jinnbackup`,
        filters: [{ name: "Jinn 可恢复备份", extensions: ["jinnbackup"] }],
      });
      if (chosen.canceled || !chosen.filePath) return null;
      target = chosen.filePath;
    }
    return deps.backup.exportArchive(target);
  });
  handle("jinn:settings:inspectBackupArchive", (_event, archiveDir: string) => inspectBackupArchive(archiveDir));
  handle("jinn:settings:prepareBackupRestore", async (_event, archiveDir: string) => {
    const rollbackPath = rollbackArchiveTarget(deps.paths.userDataDir);
    let createdRollback = false;
    try {
      await deps.backup.exportArchive(rollbackPath);
      createdRollback = true;
      return await prepareBackupRestore({
        archiveDir,
        stagingRootDir: deps.paths.userDataDir,
        userDataDir: deps.paths.userDataDir,
        rollbackArchivePath: rollbackPath,
      });
    } catch (error) {
      if (!createdRollback) removeEmptyDirectory(rollbackPath);
      throw error;
    }
  });
  handle("jinn:settings:getBackupRestoreStatus", () => readBackupRestoreStatus(deps.paths.userDataDir));
  handle("jinn:settings:cancelPendingBackupRestore", () => cancelPendingBackupRestore(deps.paths.userDataDir));
  handle("jinn:settings:clearBackupRestoreResult", () => {
    clearBackupRestoreResult(deps.paths.userDataDir);
  });
  handle("jinn:app:rendererReady", () => deps.onRendererReady?.());
  handle("jinn:settings:pickDirectory", async () => {
    const result = await dialog.showOpenDialog({
      properties: ["openDirectory", "createDirectory"],
    });
    return result.canceled ? null : (result.filePaths[0] ?? null);
  });
  handle("jinn:settings:exportBackup", async (): Promise<BackupExportSummary | null> => {
    const chosen = await dialog.showSaveDialog({
      title: "导出备份",
      defaultPath: `jinn-backup-${new Date().toISOString().slice(0, 10)}.json`,
      filters: [{ name: "JSON", extensions: ["json"] }],
    });
    if (chosen.canceled || !chosen.filePath) return null;
    try {
      const result = await deps.backup.write(await deps.backup.collect(), chosen.filePath);
      return result.kind === "written" ? result : { kind: "failed", reason: "没有写入。" };
    } catch (error) {
      return {
        kind: "failed",
        reason:
          `备份没有写成（${error instanceof Error ? error.message : String(error)}）。请换一个有写入权限的位置再试。你的设置和数据都原样未动，只是没有备份文件。`,
      };
    }
  });
  handle("jinn:settings:openDataDir", async () => {
    await shell.openPath(deps.paths.userDataDir);
  });
  handle("jinn:settings:getGitDiff", async (_event, cwd: string) => {
    try {
      const [{ stdout: statusShortBranch }, { stdout: numstatText }, { stdout: diffText }] = await Promise.all([
        execFileAsync("git", ["-c", "core.quotepath=false", "status", "--short", "-b", "--untracked-files=all"], { cwd, timeout: 5000, maxBuffer: 2 * 1024 * 1024 }),
        execFileAsync("git", ["-c", "core.quotepath=false", "diff", "HEAD", "--numstat"], { cwd, timeout: 5000, maxBuffer: 2 * 1024 * 1024 }).catch(() => ({ stdout: "" })),
        execFileAsync("git", ["-c", "core.quotepath=false", "diff", "HEAD", "-U3"], { cwd, timeout: 5000, maxBuffer: 4 * 1024 * 1024 }).catch(() => ({ stdout: "" })),
      ]);
      return buildGitWorkspaceDiffResult({ statusShortBranch, numstatText, diffText });
    } catch (error) {
      return { ok: false, branchLine: "", summaryText: "", files: [], error: error instanceof Error ? error.message : "当前目录不是 Git 仓库。" };
    }
  });
}
