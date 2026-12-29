import { AssetService } from "../../../../packages/asset-eidos/src/service";
import { LightAppService } from "./apps/lightAppService";
import { releaseStartupGuard } from "./lifecycle/startupGuard";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow, dialog, net, Notification, powerMonitor, safeStorage, shell, type WebContents } from "electron";
import { approvalLine } from "@shared/approvalSubject";
import { startLocalMessageBridge } from "./bridge/localMessageBridge";
import { AttachmentService } from "./attachments/attachmentService";
import { BrowserIdentityStore } from "./browser/browserIdentityStore";
import { DualProfileBrowserManager } from "./browser/browserManager";
import { RoomService } from "./room/service";
import { RoomRunner } from "./room/runner";
import { registerJinnIpcHandlers } from "./ipc/registerIpc";
import { PartnerManager } from "./partners/partnerManager";
import type { PartnerJobRecord } from "@shared/domain";
import type { PartnerRuntimeAdapter } from "./partners/runtimeRegistry";
import { WorkflowCoordinator } from "./workflow";
import { subscribeAndRecoverPartnerJobs } from "./partners/partnerJobCompletion";
import { ExtensionConfigRegistry } from "./pi/extensionConfigRegistry";
import { ExtensionManager } from "./pi/extensionManager";
import { registerJinnHostBridge } from "./pi/hostBridge";
import { ConfiguredMcpBroker } from "./pi/mcpBroker";
import { TurnTrustRegistry } from "./pi/turnTrust";
import { MemoryService } from "./memory/memoryService";
import { PersonaService } from "./memory/personaService";
import { ArtifactService } from "./domain/artifactService";
import { DomainChanges } from "./domain/domainChanges";
import { GoalService } from "./domain/goalService";
import { ResourceLeaseCoordinator } from "./domain/resourceLeaseCoordinator";
import { AcpStartGate, PoolAdmissionGate } from "./domain/admissionGates";
import { SessionOpQueue } from "./domain/sessionOpQueue";
import { ThreadService } from "./domain/threadService";
import { ResourceResolver } from "./domain/resourceResolver";
import { TaskRepository } from "./storage/taskRepository";
import { ArtifactRepository } from "./storage/artifactRepository";
import { short, toolLabelFrom, wireNotificationProducers } from "./notifications/notificationWiring";
import { BackupService } from "./backup/backupService";
import { applyPendingBackupRestore } from "./backup/backupArchive";
import { migrateExtensionOwnership, renamedPackagesIn } from "./pi/extensionOwnership";
import { InboxService } from "./domain/inboxService";
import { createSourceSchedule } from "./domain/sourceScheduleService";
import { coldSessionFile, memoryReceiptToView, selfUpdateSinkFor } from "./memory/selfUpdateCards";
import { FileInboxSourceMemory, InboxSourceRegistry } from "./pi/inboxSourceRegistry";
import { PiSessionHost } from "./pi/sessionHost";
import { resolveBuiltinPiPackagesDir, verifyPiFoundationLoad } from "./pi/smokeLoader";
import { mountProviderIcons } from "./providerIcons";
import { ProviderManager } from "./providers/providerManager";
import { ProviderOAuthService } from "./providers/providerOAuthService";
import { ApprovalService } from "./safety/approvalService";
import { ProposalService } from "./safety/proposalService";
import { runDevCaptureHookIfEnabled } from "./lifecycle/devCaptureHook";
import { RhythmScheduler } from "./scheduler/rhythmScheduler";
import { StageUnlockDrain, createStageUnlockWake } from "./scheduler/stageUnlockDrain";
import { StageUnlockDelivery } from "./scheduler/stageUnlockDelivery";
import { TASK_DISPATCH_TICK_MS, TaskTriggerDrain, executeTaskTickWake, startTaskImmediately } from "./scheduler/taskTriggerDrain";
import { resolveOrCreateTaskThread } from "./scheduler/plainTaskDispatcher";
import { IndependentInferenceService } from "./pi/independentInference";
import { createRhythmSchedulerWiring } from "./scheduler/rhythmWiring";
import { TaskDueReminder } from "./scheduler/taskDueReminder";
import { SkillDraftService } from "./storage/skillDraftService";
import { BlobStore } from "./storage/blobStore";
import { createNotifier, installActivation, installPowerWatch, syncLoginItem } from "./lifecycle/desktopIntegration";
import { AppNoticeBoard } from "./lifecycle/appNotices";
import { IncidentRecorder, detectOrphanPartnerJobs } from "./lifecycle/incidentBundle";
import { createCommercialWiring } from "./lifecycle/commercialWiring";
import { createMainWindowFactory } from "./lifecycle/mainWindow";
import { installQuitSequence } from "./lifecycle/quitSequence";
import { recoveryNotices, settledCheck, whenSettled, type StartupCheck } from "./lifecycle/startupRecovery";
import { exitOnFatalStartup, startOrExit, StartupFailures } from "./lifecycle/startupFailures";
import { watchStartupWarnings } from "./startupWarnings";
import { ConfigStore } from "./storage/configStore";
import { createPlatformVaultKeyProtector, CredentialVault } from "./storage/credentialVault";
import { CANONICAL_TABLE_NAMES, openJinnDatabase } from "./storage/database";
import { OAuthLoopbackService } from "./storage/oauthLoopbackService";
import { resolveJinnPaths } from "./storage/paths";
import { JinnRepositories } from "./storage/repositories";
import { redactLikelySecrets } from "./storage/redaction";
import { createCredentialVaultCipher, KeychainVault } from "./storage/vault";
import { VaultCredentialStore } from "./storage/vaultCredentialStore";
import { UserTerminalManager } from "./terminal/userTerminalManager";

const mainDir = dirname(fileURLToPath(import.meta.url));
const isPiSmokeMode = process.env.JINN_PI_SMOKE === "1";

import { migrateLegacyUserDataIfNeeded, resolveCanonicalUserDataDir } from "./storage/pathMigration";

/**
 * The app's own window, or null before it exists and after it was closed. IPC answers only this one.
 */
const windows = createMainWindowFactory({
  mainDir,
  rendererUrl: process.env.ELECTRON_RENDERER_URL,
});

/** Where a start that cannot go on is told and kept: the same door for a failure while the module loads as for one after. */
const fatalStartup = { app, showErrorBox: (title: string, body: string): void => dialog.showErrorBox(title, body) };

/**
 * True for the one instance that runs. A second launch quits at once; the first one is brought forward
 * through `second-instance`, so opening the app again never starts a second engine on the same profile.
 */
const isPrimaryInstance = isPiSmokeMode || startOrExit(startAsPrimaryInstance, fatalStartup) === true;

function startAsPrimaryInstance(): boolean {
  const canonicalUserData = resolveCanonicalUserDataDir();
  mkdirSync(canonicalUserData, { recursive: true });
  app.setPath("userData", canonicalUserData);

  if (!app.requestSingleInstanceLock()) {
    app.quit();
    return false;
  }
  app.on("second-instance", () => {
    const mainWindow = windows.ensure();
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  });
  return true;
}

function isTrustedSender(sender: WebContents): boolean {
  const mainWindow = windows.current();
  return mainWindow !== null && sender === mainWindow.webContents;
}

async function runPiSmokeAndExit(): Promise<void> {
  const scratchDir = mkdtempSync(join(tmpdir(), "jinn-v2-electron-smoke-"));
  try {
    const db = await openJinnDatabase(join(scratchDir, "jinn-v2.sqlite"));
    const tables = await db.listTables();
    db.close();

    if (tables.length !== CANONICAL_TABLE_NAMES.length) {
      throw new Error(`Expected ${CANONICAL_TABLE_NAMES.length} canonical tables, found ${tables.length}`);
    }

    const piResult = await verifyPiFoundationLoad({
      cwd: scratchDir,
      agentDir: join(scratchDir, "pi-agent"),
    });

    if (piResult.extensionErrors.length > 0) {
      throw new Error(`Pi extension load errors:\n${piResult.extensionErrors.join("\n")}`);
    }

    console.log(
      JSON.stringify(
        {
          ok: true,
          electron: process.versions.electron,
          node: process.versions.node,
          tables,
          pi: piResult,
        },
        null,
        2,
      ),
    );
    app.exit(0);
  } catch (error) {
    console.error("JINN_PI_SMOKE_FAILED:", error);
    app.exit(1);
  } finally {
    rmSync(scratchDir, { recursive: true, force: true });
  }
}

app.whenReady().then(async () => {
  releaseStartupGuard();
  if (!isPrimaryInstance) return;
  if (isPiSmokeMode) {
    await runPiSmokeAndExit();
    return;
  }

  const isolatedUserDataOverride = Boolean(process.env.JINN_USER_DATA_DIR?.trim());
  const paths = resolveJinnPaths({
    homeDir: process.env.JINN_HOME_DIR,
    userDataDir: app.getPath("userData"),
  });
  const migratedData = migrateLegacyUserDataIfNeeded({
    targetUserDataDir: paths.userDataDir,
    copyFileSync,
  });
  if (migratedData.migratedFrom) {
    console.info(
      `[Jinn Storage] migrated legacy userData from ${migratedData.migratedFrom} to ${paths.userDataDir} (db=${migratedData.copiedDatabase}, vault=${migratedData.copiedVault}, configs=${migratedData.copiedConfigs.length})`,
    );
  }

  // A prepared restore switches files and the database before anything opens either; a failure
  // puts the previous state back and is recorded for the backup page.
  await applyPendingBackupRestore({ homeDir: paths.homeDir, databaseFile: paths.databaseFile, userDataDir: paths.userDataDir }).catch((error: unknown) => {
    console.warn(`[Jinn Backup] pending restore could not be applied: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  });
  const configStore = new ConfigStore(paths);
  const extensionManager = new ExtensionManager(paths, configStore);
  configStore.ensureInitialized(extensionManager.getBuiltinPackagePaths());

  // Unlock canonical macOS Keychain CredentialVault (`userData/jinn/vault/dek.wrapped` + `provider-store.enc`)
  const protector = createPlatformVaultKeyProtector({
    isPackaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
    appPath: app.getAppPath(),
    safeStorage,
    isolatedUserDataOverride,
  });
  const credentialVault = new CredentialVault(paths.userDataDir, protector);
  // The vault itself refuses to mint a master key while any encrypted data file exists.
  await credentialVault.initialize({ createIfMissing: true, allowUserInteraction: false });
  const providerCredentialStore = new VaultCredentialStore(paths.userDataDir, credentialVault);
  const providerManager = new ProviderManager(paths.userDataDir, credentialVault, providerCredentialStore);
  /** Defense-in-depth host wrapper: only open `https:` or loopback `http:` URLs externally. */
  const openSafeExternalHttpUrl = async (rawUrl: string): Promise<void> => {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw new Error("外部链接格式无效，已阻止打开。");
    }
    const isLoopback = parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "[::1]";
    if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopback)) {
      throw new Error(`已阻止打开不安全的外部链接协议：${parsed.protocol}`);
    }
    await shell.openExternal(parsed.toString());
  };

  const providerOAuthService = new ProviderOAuthService({
    providerManager,
    userDataDir: paths.userDataDir,
    openExternalUrl: openSafeExternalHttpUrl,
    agentName: "Jinn",
  });
  // A step the app can open without is not allowed to keep it from opening; what it cost is told below.
  const startupFailures = new StartupFailures();
  await startupFailures.run("model-runtime", providerManager.ensureRuntime(), undefined);

  if (!configStore.getConfig().activeModel) {
    const runtime = await providerManager.ensureRuntime().catch(() => null);
    const enabled = await providerManager.listEnabledModels().catch(() => []);
    if (runtime) {
      const ready = enabled.find(
        (ref) => Boolean(runtime.getModel(ref.providerId, ref.modelId)) && runtime.hasConfiguredAuth(ref.providerId),
      );
      if (ready) {
        configStore.updateConfig({
          activeModel: { provider: ready.providerId, modelId: ready.modelId },
        });
      }
    }
  }

  const db = await openJinnDatabase(paths.databaseFile);
  const repos = new JinnRepositories(db.client);
  const vault = new KeychainVault(
    paths.secretsFile,
    createCredentialVaultCipher(credentialVault),
    providerCredentialStore,
  );
  extensionManager.setVault(vault);
  // Before anything reads a name an extension keeps: what older installs kept under the old names moves first.
  // A move that fails (a locked keychain, most often) must not keep the app from opening. It runs
  // again next launch; until then the package's sources do not sync, so nothing comes in twice.
  const renameDir = extensionManager.builtinDir ?? resolveBuiltinPiPackagesDir();
  const notMoved = await migrateExtensionOwnership(vault, db.client, renamedPackagesIn(renameDir)).catch(() =>
    renamedPackagesIn(renameDir).map((names) => names.extensionId),
  );

  // Built before PartnerManager so the collaboration store can back its reconcile-hold directory
  // lock and its atomic dispatch registration.
  const taskRepository = new TaskRepository(db.client);
  const blobStore = new BlobStore(paths.blobsDir, (text, scope) => vault.redactForStorageSync(text, scope));
  let noticesRef: AppNoticeBoard | null = null;
  const incidentRecorder = new IncidentRecorder({
    incidentsDir: join(paths.blobsDir, "incidents"),
    appVersion: app.getVersion(),
    redact: (text) => vault.redactSync(text),
    onCaptured: (bundle) => {
      if (bundle.severity !== "error") return;
      noticesRef?.post({
        title: "已自动保存异常现场包",
        body: `${bundle.summary}（已脱敏，数据未受影响）`,
        action: "open-data-dir",
        actionLabel: "打开数据目录",
      });
    },
  });
  process.on("unhandledRejection", (reason) => {
    incidentRecorder.capture({
      kind: "silent_or_uncaught_error",
      severity: "error",
      source: "process.unhandledRejection",
      summary: `主进程出现未捕获的异步拒绝：${reason instanceof Error ? reason.message : String(reason)}`,
      error: reason,
    });
  });
  process.on("uncaughtExceptionMonitor", (error, origin) => {
    incidentRecorder.capture({
      kind: "silent_or_uncaught_error",
      severity: "error",
      source: `process.${origin}`,
      summary: `主进程出现未捕获异常：${error.message}`,
      error,
      details: { origin },
    });
  });
  const attachmentService = new AttachmentService(paths.blobsDir, join(paths.userDataDir, "open-copies"));
  const approvalService = new ApprovalService(repos);
  await startupFailures.run("stale-approvals", approvalService.reconcileStaleApprovalsOnStartup(), 0);
  // Outward actions wait until the last run's records are settled; await here so startup DB
  // reconciliations run serially and never race into SQLITE_BUSY (07).
  const outwardRecovery = settledCheck("outward action records", approvalService.reconcilePendingActionAuditsOnStartup());
  approvalService.holdOutwardUntil(whenSettled(outwardRecovery));
  await outwardRecovery;

  const browserIdentityStore = new BrowserIdentityStore(paths.userDataDir);
  const configuredBrowserRuntime = configStore.getConfig().browserRuntime ?? "electron-legacy";
  const envBrowserRuntime = process.env.JINN_BROWSER_RUNTIME?.trim();
  const browserRuntime =
    envBrowserRuntime === "chrome-profile" || envBrowserRuntime === "electron-legacy"
      ? envBrowserRuntime
      : configuredBrowserRuntime;
  const browserManager = new DualProfileBrowserManager(
    browserIdentityStore,
    join(paths.userDataDir, "jinn"),
    blobStore.spillText.bind(blobStore),
    { runtime: browserRuntime },
  );
  await startupFailures.run("browser-recovery", browserManager.reconcileOnStartup(), undefined);
  await startupFailures.run("browser-bridge", browserManager.startMcpBridge(), undefined);
  extensionManager.setBuiltinMcpProvider(({ enabledPackages }) => {
    if (!enabledPackages.has("pi-ext-browser")) {
      void browserManager.stopAllProfiles().catch((error: unknown) => {
        console.warn("[browser] 停用浏览器扩展时停止 Chrome 运行时没有完全成功：", error);
      });
      return [];
    }
    const entry = browserManager.getBuiltinMcpEntry();
    return entry ? [entry] : [];
  });
  const terminalManager = new UserTerminalManager();
  const inboxSourceRegistry = new InboxSourceRegistry(new FileInboxSourceMemory(paths.inboxSourcesFile));
  inboxSourceRegistry.holdSync(
    notMoved.map((id) => `@jinn/${id}`),
    "它在旧版本保存的连接与进度这次启动没能搬过来，下次启动会再试。",
  );
  const extensionConfigRegistry = new ExtensionConfigRegistry(() => extensionManager.reload({ probeMcp: false }));
  const proxyAwareFetch: typeof fetch = (input, init) =>
    net.fetch(input as string | Request, init as Parameters<typeof net.fetch>[1]);
  (globalThis as Record<PropertyKey, unknown>)[Symbol.for("jinn.host.proxyFetch")] = proxyAwareFetch;
  const oauthService = new OAuthLoopbackService(providerCredentialStore, {
    openExternalUrl: openSafeExternalHttpUrl,
    fetchImpl: proxyAwareFetch,
  });
  extensionManager.setMcpOAuthService(oauthService);
  const mcpBroker = new ConfiguredMcpBroker(paths, configStore, vault, oauthService, proxyAwareFetch);
  // Runtime extensions declared by enabled Pi Packages become Partner runtimes through the
  // provider-neutral bridge; every reload re-syncs the whole set, so disabling a package
  // retires its runtime the same way enabling one adds it. PartnerManager is constructed a
  // little further down; the sink binds it through this late-resolving reference.
  const partnerManagerRef: { syncRuntimeExtensions(adapters: readonly PartnerRuntimeAdapter[]): void } = {
    syncRuntimeExtensions: (adapters) => partnerManager.syncRuntimeExtensions(adapters),
  };
  extensionManager.setRuntimeExtensionSink(
    (adapters) => partnerManagerRef.syncRuntimeExtensions(adapters),
    () => mcpBroker,
  );
  extensionManager.onBeforeReload(() => {
    inboxSourceRegistry.clear();
    extensionConfigRegistry.clear();
    attachmentService.clearExtensionParsers();
  });

  const turnTrust = new TurnTrustRegistry();
  // A run nobody is watching never waits for an approval card: the policy lives with the approvals.
  approvalService.useRunSource((sessionId) => turnTrust.source(sessionId));
  const memoryService = new MemoryService({ mainMemoryFile: paths.mainMemoryFile, memoryDir: paths.memoryDir }, turnTrust);
  const independentInference = new IndependentInferenceService({
    record: (row) => repos.recordRunTelemetry(row),
  });
  const assetService = new AssetService(join(paths.homeDir, "assets"));
  // S3（F-36）: boot recovery fills this once commercial wiring resolved; the hint reads it lazily.
  let interruptedRunsStartupCheck: StartupCheck = { ok: true, count: 0 };
  // F-36 的宿主级注入台账：跨会话重建共享，重启即清（boot recovery 行每次启动重算）。
  const interruptedRunIds = new Set<string>();
  const sessionHost = new PiSessionHost(
    paths, configStore, repos, providerManager, extensionManager, (threadId) => browserManager.takeRunMetrics(threadId), turnTrust,
    (threadId) => { browserManager.interruptHandoffForSteer(threadId); },
    independentInference,
    () => assetService.promptCounts(),
    {
      createRestorer: (threadId) => vault.createStreamingRestorer(threadId),
      redactPreview: (text, threadId) => vault.redactSync(text, threadId),
      clearScope: (threadId) => vault.clearRedactionScope(threadId),
    },
    // S3（F-03/F-36）: boot recovery rows and authoritative counters feed the prompt side.
    {
      interruptedRunHint: (threadId) => {
        const check = interruptedRunsStartupCheck;
        if (!check.ok) return null;
        const row = check.interruptedRuns?.find((ref) => ref.threadId === threadId);
        return row ? { runId: row.runId, lastStepSummary: row.lastStepSummary } : null;
      },
      injectedInterruptedRunIds: interruptedRunIds,
      runtimeOverviewCounts: (excludeThreadId: string) => repos.runtimeOverviewCounts(excludeThreadId),
    },
  );
  sessionHost.setIncidentSink((incident) => incidentRecorder.capture(incident));
  providerManager.setIncidentSink((incident) => incidentRecorder.capture(incident));
  // Loopback gateway tracing: Pi session ids map to Jinn threads (and the active tier) for Magpie headers.
  providerManager.setModelTracingResolver((sessionId) => sessionHost.resolveModelTracing(sessionId));
  const personaService = new PersonaService(configStore, turnTrust);
  // Every applied change to the memory is a card in the conversation it was made in, with undo.
  // One way in for what the pages show; every write through it is told to the pages.
  const domainChanges = new DomainChanges();
  const goalService = new GoalService(repos, domainChanges);
  // Steps a run nobody watched could not take are kept for the person's word. Bound both ways: the
  // approvals hand steps over and take approved ones back, and every audit row settles its proposal.
  const proposalService = new ProposalService(repos, sessionHost, undefined, domainChanges, async (proposal) => {
    if (proposal.status === "executed" && proposal.goalId) {
      await goalService.recordGoalRunOutcome(proposal.goalId, {
        runId: proposal.id,
        at: proposal.executedAt ?? new Date().toISOString(),
        verdict: "world_changed",
        summary: "已批准的提案已执行。",
      });
    } else if (proposal.status === "denied" && proposal.goalId && proposal.note?.trim()) {
      const goal = await goalService.getGoal(proposal.goalId);
      if (goal) {
        await goalService.updateGoalWorkingState(goal.id, {
          lastRunOutcome: {
            runId: proposal.id,
            at: proposal.decidedAt ?? new Date().toISOString(),
            verdict: "no_progress",
            summary: `提案被拒绝：${proposal.note.trim().slice(0, 180)}`,
          },
        });
      }
    }
  });
  approvalService.useProposalSink(proposalService);
  approvalService.onActionAudit((audit) => {
    proposalService.onAudit(audit).catch((error: unknown) => {
      console.warn(`[Jinn Proposals] could not follow audit ${audit.id}: ${String(error)}`);
    });
  });
  await startupFailures.run("open-proposals", proposalService.reconcileOnStartup(), 0);
  const leaseCoordinator = new ResourceLeaseCoordinator(db.client);
  const poolAdmissionGate = new PoolAdmissionGate(4);
  const acpStartGate = new AcpStartGate(2);
  const sessionOpQueue = new SessionOpQueue();
  // The source card's schedule service is built before the scheduler; the delete path reaches the
  // scheduler through this slot once it exists.
  let rhythmSchedulerRef: RhythmScheduler | null = null;
  const sourceSchedule = createSourceSchedule({ repos, goals: goalService, sources: inboxSourceRegistry }, () => rhythmSchedulerRef);
  const inboxService = new InboxService(repos, inboxSourceRegistry, extensionManager, domainChanges, sourceSchedule);
  const selfUpdates = selfUpdateSinkFor(
    {
      sessionOf: (id) => sessionHost.builtSession(id),
      coldSessionOf: coldSessionFile(async (id) => (await repos.getThread(id))?.piSessionPath, paths.sessionsDir),
    },
    (event) => sessionHost.emitEvent(event),
  );
  memoryService.onChanged((receipt) => {
    domainChanges.notify("memory");
    if (receipt.threadId) selfUpdates.post(receipt.threadId, { kind: "change", update: memoryReceiptToView(receipt), threadId: receipt.threadId });
  });
  const artifactRepository = new ArtifactRepository(db.client);
  const partnerManager = new PartnerManager(
    paths,
    configStore,
    repos,
    sessionHost,
    approvalService,
    app.getVersion(),
    (text) => vault.redactSecrets(text),
    turnTrust,
    attachmentService,
    artifactRepository,
    taskRepository,
    // J03: the full final answer of every partner job is archived to the blob store — without it
    // `apply_verdict` has nothing to read and real acceptance can never run (C06c E2E found this).
    blobStore,
    () => domainChanges.notify("partners"),
  );
  partnerManager.setLeaseCoordinator(leaseCoordinator);
  partnerManager.setAdmissionGates(poolAdmissionGate, acpStartGate);
  partnerManager.setSessionOpQueue(sessionOpQueue);
  partnerManager.setIncidentSink((incident) => incidentRecorder.capture(incident));
  const stalePartnerJobsCount = await startupFailures.run("stale-partner-jobs", partnerManager.reconcileStaleJobsOnStartup(), 0);
  if (stalePartnerJobsCount > 0) {
    incidentRecorder.capture({
      kind: "orphan_partner_job",
      severity: "warn",
      source: "startup.reconcileStaleJobsOnStartup",
      summary: `启动对账清理了 ${stalePartnerJobsCount} 个上次异常退出遗留的未结束伙伴任务。`,
      dedupeKey: `startup_stale_jobs:${stalePartnerJobsCount}`,
      details: { reconciledCount: stalePartnerJobsCount },
    });
  }
  const notify = createNotifier({ Notification }, { mainWindow: () => windows.current() });
  const toolLabel = toolLabelFrom(() => extensionManager.listToolMetadata());
  const notificationService = wireNotificationProducers({ filePath: join(paths.homeDir, "notifications.json"), approvalService, proposalService, partnerManager, inboxService, notify, toolLabel });
  let workflow: WorkflowCoordinator | undefined;
  const reconcileWorkflow = (): Promise<void> => workflow?.reconcile() ?? Promise.resolve();
  // Stage unlocks (V2.1 §3.3.3, F5): after a coordinating commit the drain wakes or notifies once,
  // marks the persistent wake key, and CASes the stage to unlocked; startup and the rhythm tick
  // call the same drain, so a crash between commit and wake is repaired on the next boot.
  const stageUnlockDelivery = new StageUnlockDelivery({
    reconcileWorkflow,
    tasks: taskRepository,
    notifications: notificationService,
    wake: createStageUnlockWake(sessionHost),
    roomBlocked: id => sessionHost.roomBlocked?.(id) ?? false,
    changes: domainChanges,
  });
  const stageUnlockDrain = new StageUnlockDrain({ reconcileWorkflow });
  const taskTriggerDeps = {
    reconcileWorkflow,
    requestWorkflowStart: (taskId: string) => taskRepository.requestWorkflowStart(taskId),
    tasks: taskRepository,
    repos,
    artifacts: artifactRepository,
    notifications: notificationService,
    sessionHost,
    defaultWorkspacePath: paths.homeDir,
    changes: domainChanges,
    leaseCoordinator,
  };
  const taskTriggerDrain = new TaskTriggerDrain(taskTriggerDeps);
  const artifactService = new ArtifactService(artifactRepository);
  const skillDrafts = new SkillDraftService(join(paths.homeDir, "skill-drafts"), (name, content) => configStore.saveSkill(name, content));
  const taskDueReminder = new TaskDueReminder(taskRepository, notificationService);
  const resourceResolver = new ResourceResolver({ repos, tasks: taskRepository, artifacts: artifactRepository, configStore, memoryService, extensionManager, providerManager, partnerManager, approvalService, attachmentService, paths, assetService, shell });
  // A quit or a crash while a turn ran leaves its thread "active"; nothing is running at boot.
  await startupFailures.run("interrupted-threads", sessionHost.recoverInterruptedThreads(), undefined);
  const sendToRenderer = (channel: string, payload: unknown): void => {
    windows.current()?.webContents.send(channel, payload);
  };
  // What waits for the person, or finished while they were elsewhere: one system notification each,
  // and only when the app is not in front.
  const commercial = createCommercialWiring({
    db: db.client, paths, configStore, repos, sessionHost, extensionManager, domainChanges, memoryService, artifactService, assetService, notify, approvalService,
    stageUnlockTrigger: () => { void stageUnlockDrain.drainNow().catch((error: unknown) => {
      console.warn(`[Jinn StageUnlock] drain failed: ${error instanceof Error ? error.message : String(error)}`);
    }); },
    taskTriggerDrain: (taskId) => {
      if (taskId) void workflow?.reconcile({ taskId }).catch(error => console.warn("[Jinn Workflow] task reconciliation failed", error));
      void taskTriggerDrain.drainNow().catch((error: unknown) => {
      console.warn(`[Jinn TaskTrigger] drain failed: ${error instanceof Error ? error.message : String(error)}`);
    }); },
    leaseCoordinator,
    onChannelInboundAccepted: (event) => {
      sendToRenderer("jinn:bridge:messageAccepted", event.threadId);
    },
    browserAccount: (threadId, since) => browserManager.takeRunMetrics(threadId, since),
  });
  // Install the room guard before startup reconciliation can route any task.
  const rooms = new RoomService(
    new RoomRunner(partnerManager.runtimeContext(), poolAdmissionGate, leaseCoordinator),
    sessionHost, partnerManager, goalService,
    id => !!commercial.channelRegistry.getChannelBindingForThread(id),
    (id, seq) => sendToRenderer("jinn:room:changed", { id, seq }),
  );
  sessionHost.roomBlocked = id => rooms.blocked(id);
  await rooms.recover();
  workflow = new WorkflowCoordinator({
    repo: taskRepository, service: commercial.taskService, partners: partnerManager, leases: leaseCoordinator,
    threads: repos, sessionHost, paths, bossPartnerId: "boss", ownerNotifications: notificationService,
    deliverPendingStages: parentId => stageUnlockDelivery.deliverPending(parentId).then(() => undefined),
    dispatchPlainTask: taskId => taskTriggerDrain.dispatchPlainTask(taskId),
    resolveTaskThread: task => resolveOrCreateTaskThread(taskTriggerDeps, task),
  });
  interruptedRunsStartupCheck = await commercial.interruptedRunsRecovery;
  // Terminal collaboration jobs whose receipt never landed (shutdown-suppressed callbacks,
  // timeout-written cancellations) go through the unified reconciler; the wake fires only after
  // the receipt is durable and is deduped per job like every other callback.
  const collaborationReceipts = await subscribeAndRecoverPartnerJobs(
    listener => partnerManager.onJobFinished(listener),
    {
      sessionHost,
      resolvePartnerName: (partnerId) => configStore.getPartner(partnerId)?.name ?? null,
      emitJobFinishedEvent: (job) =>
        sendToRenderer("jinn:chat:event", {
          type: "partner_job_finished",
          threadId: job.parentThreadId,
          job,
        }),
      reconcileCollaborationJobFinished: (job) => commercial.taskService.reconcileCollaborationJobFinished(job),
      reconcileWorkflow: scope => workflow!.reconcile(scope),
      reconcilePartnerJobFinished: (job) => commercial.taskService.reconcilePartnerJobFinished(job),
      getThread: (threadId) => repos.getThread(threadId),
      findTasksByPartnerJobId: (jobId) => taskRepository.findByPartnerJobId(jobId),
      recordPartnerDeliverables: (job, goalId, linkedTaskId) =>
        artifactService.recordPartnerDeliverables(job, goalId, linkedTaskId),
      notifyGoalsChanged: () => domainChanges.notify("goals"),
      incidentSink: (input) => incidentRecorder.capture(input),
    },
    () => startupFailures.run("stale-partner-jobs", commercial.taskService.recoverCollaborationReceipts(),
      [] as readonly { readonly job: PartnerJobRecord; readonly shouldWake: boolean }[]),
  );
  for (const entry of collaborationReceipts) {
    const dispatch = await taskRepository.findDispatchEventByJob(entry.job.id);
    if (dispatch) void workflow.reconcile({ taskId: dispatch.taskId })
      .catch(error => console.warn("[Jinn Workflow] receipt recovery failed", error));
  }
  // A crash between a stage-unlock commit and its wake is repaired here: every pending_wake stage
  // left by the previous process is drained once at boot (V2.1 §3.3.3). It runs in the background
  // on purpose — a wake settles only after the woken turn ends, and boot must not wait on turns;
  // the pending_wake rows are durable, so the rhythm tick retries whatever this pass misses.
  stageUnlockDrain.drainNow().catch((error: unknown) => {
    console.warn(`[Jinn StageUnlock] startup drain failed: ${error instanceof Error ? error.message : String(error)}`);
  });
  taskTriggerDrain.drainNow().catch((error: unknown) => {
    console.warn(`[Jinn TaskTrigger] startup drain failed: ${error instanceof Error ? error.message : String(error)}`);
  });
  const rhythmScheduler = createRhythmSchedulerWiring({
    configStore, changes: domainChanges, repos, paths, sessionHost, inboxService, notify, notifications: notificationService,
    goalService, partnerManager, extensionManager,
    leaseCoordinator,
    runTaskTick: (taskId, rhythm, ctx) => executeTaskTickWake(taskTriggerDeps, taskId, rhythm, ctx),
    onTick: (now) => Promise.all([
      Promise.resolve(taskDueReminder.checkNow(now)),
      stageUnlockDrain.drainNow().then(() => undefined).catch((error: unknown) => {
        console.warn(`[Jinn StageUnlock] tick drain failed: ${error instanceof Error ? error.message : String(error)}`);
      }),
      taskTriggerDrain.drainNow(now).then(() => undefined).catch((error: unknown) => {
        console.warn(`[Jinn TaskTrigger] tick drain failed: ${error instanceof Error ? error.message : String(error)}`);
      }),
      partnerManager.listActiveJobStates().then((activeJobs) => {
        detectOrphanPartnerJobs(activeJobs, (jobId) => partnerManager.isJobMonitored(jobId), (incident) => incidentRecorder.capture(incident));
      }).catch((error: unknown) => {
        console.warn(`[Jinn Tripwire] orphan job sweep failed: ${error instanceof Error ? error.message : String(error)}`);
      }),
      leaseCoordinator.sweepExpiredLeases().then((expiredCount) => {
        if (expiredCount > 0) {
          console.warn(`[Jinn Lease] transitioned ${expiredCount} expired held lease(s) to reconcile_required.`);
          domainChanges.notify("goals");
          domainChanges.notify("partners");
        }
      }).catch((error: unknown) => {
        console.warn(`[Jinn Lease] expired lease sweep failed: ${error instanceof Error ? error.message : String(error)}`);
      }),
    ]).then(() => undefined),
  });
  rhythmSchedulerRef = rhythmScheduler;
  const rhythmRecovery = await settledCheck("interrupted rhythms", rhythmScheduler.reconcileOnStartup().then((left) => left.length));
  await taskDueReminder.checkNow().catch((error: unknown) => {
    console.warn(`[Jinn Task Due] startup check failed: ${error instanceof Error ? error.message : String(error)}`);
  });

  registerJinnHostBridge({
    workflow,
    notificationService,
    skillDrafts,
    assetService,
    lightApps: new LightAppService(paths.homeDir,commercial.lightAppRunner,configStore),
    configStore, repos, vault, blobStore, approvalService, browserManager, terminalManager, partnerManager,
    sessionHost, extensionManager, memoryService, turnTrust, personaService, selfUpdates, goalService,
    inboxService, domainChanges, rhythmScheduler, inboxSourceRegistry, extensionConfigRegistry, attachmentService, oauthService, mcpBroker,
    channelBridge: commercial.channelBridge,
    taskService: commercial.taskService,
    startTaskNow: (taskId) => startTaskImmediately(taskTriggerDeps, taskId),
    artifactService,
    runLifecycle: commercial.runLifecycle,
    memorySearch: commercial.memorySearch,
  });

  await startupFailures.run("extensions", extensionManager.reload(), []);

  // Every change to the extensions ends in a reload; that is the one moment to hear of it.
  extensionManager.onReload(() => {
    // A bare reload drops every loaded extension until a session starts again; an engine that is
    // still configured reports itself again at the next turn (before_agent_start).
    memoryService.setOrdinaryLearningDelegated(false);
    domainChanges.notify("extensions");
  });

  registerJinnIpcHandlers({
    rooms,
    assetService,
    paths,
    independentInference,
    lightApps: commercial.lightAppRunner,
    configStore,
    skillDrafts,
    memoryService,
    memorySearch: commercial.memorySearch,
    personaService,
    selfUpdates,
    goalService,
    inboxService,
    sourceSchedule,
    resourceResolver,
    taskService: commercial.taskService,
    taskRepository,
    startTaskNow: (taskId) => startTaskImmediately(taskTriggerDeps, taskId),
    artifactRepository,
    notificationService,
    domainChanges,
    threadService: new ThreadService(repos),
    backup: new BackupService(paths, db.client, app.getVersion()),
    vault,
    providerManager,
    providerOAuthService,
    extensionManager,
    inboxSourceRegistry,
    extensionConfigRegistry,
    attachmentService,
    sessionHost,
    browserManager,
    terminalManager,
    partnerManager,
    leaseCoordinator,
    approvalService,
    proposalService,
    rhythmScheduler,
    getChannelBinding: (threadId) => commercial.channelRegistry.getChannelBindingForThread(threadId),
    isTrustedSender,
    syncLoginItem: (openAtLogin) => syncLoginItem(app, openAtLogin),
    onRendererReady: () => notices.markPageListening(),
  });
  // Optional features mount here, each self-contained; nothing in the app depends on them.
  mountProviderIcons(paths.userDataDir, isTrustedSender);

  // Every window gets the browser's panes, whichever path made it: first launch, Dock, second launch.
  windows.onCreated((window) => browserManager.attachMainWindow(window));
  windows.ensure();
  windows.onGone(() => notices.markPageGone());

  notificationService.onChanged(() => sendToRenderer("jinn:notifications:changed", null));
  proposalService.onChange(() => sendToRenderer("jinn:proposals:changed", null));
  // A page shows what changed the moment it changes, whoever changed it: the person elsewhere in the
  // app, or the model in a run.
  domainChanges.onChanged((domain) => sendToRenderer("jinn:domain:changed", domain));
  // What the host has to tell between conversations: a card in the app, kept until the page listens.
  const notices = new AppNoticeBoard((notice) => sendToRenderer("jinn:app:notice", notice));
  noticesRef = notices;
  watchStartupWarnings(notices);
  for (const note of [...recoveryNotices(await outwardRecovery, rhythmRecovery, await commercial.interruptedRunsRecovery), ...startupFailures.notices()]) notices.post(note);

  sessionHost.onChatEvent((event) => sendToRenderer("jinn:chat:event", event));
  const localMessageBridge = await startLocalMessageBridge(paths.homeDir, {
    listAgents: () => partnerManager.listPartners(),
    // v26: 侧栏普通对话列表不曝光后台系统线程；按 ID 读取审计走 getThread。
    listThreads: () => repos.listThreads(),
    getThread: (id) => repos.getThread(id),
    createThread: (input) => sessionHost.createThread(input),
    acceptMessage: (input) => sessionHost.acceptMessage(input),
    onAccepted: (threadId) => sendToRenderer("jinn:bridge:messageAccepted", threadId),
  }).catch((error: unknown) => {
    console.warn("[LocalMessageBridge]", redactLikelySecrets(String(error)));
    return null;
  });
  approvalService.onThreadStateMaybeChanged((threadId) => {
    void sessionHost.reconcileThreadState(threadId).catch(() => undefined);
  });
  approvalService.onApprovalRequested((approval) =>
    sendToRenderer("jinn:chat:event", {
      type: "approval_requested",
      threadId: approval.threadId,
      approval,
    }),
  );
  // An approval that ended without the person acting on it here — it expired with its run or was
  // settled
  // elsewhere — leaves the card on whatever page it is on.
  approvalService.onApprovalFinished(({ approval, note }) =>
    sendToRenderer("jinn:chat:event", {
      type: "approval_finished",
      threadId: approval.threadId,
      approvalId: approval.id,
      status: approval.status,
      note,
    }),
  );
  browserManager.onHandoffRequested((payload) =>
    sendToRenderer("jinn:chat:event", {
      type: "handoff_requested",
      ...payload,
    }),
  );
  browserManager.onHandoffExpired((payload) =>
    sendToRenderer("jinn:chat:event", {
      type: "handoff_expired",
      ...payload,
    }),
  );
  browserManager.onStateChanged((state) => sendToRenderer("jinn:browser:state", state));
  terminalManager.onEvent((event) => sendToRenderer("jinn:terminal:event", event));
  providerOAuthService.onStateChanged((state) => sendToRenderer("jinn:providers:oauthState", state));

  // Strict Boss-Hub callback: notify UI, reconcile linked Tasks, record deliverables, and wake Boss.
  // Collaboration jobs split off FIRST — the unified reconciler runs before the plain cancel
  // early-return and before linkedTasks[0]; plain independent delegation keeps its exact logic.
  const notifiedNeedsUserJobs = new Set<string>();
  partnerManager.onJobProgress((snapshot) => {
    sendToRenderer("jinn:partners:jobProgress", snapshot);
    if (snapshot.phase === "needs_user") {
      domainChanges.notify("partners");
      if (!notifiedNeedsUserJobs.has(snapshot.jobId)) {
        notifiedNeedsUserJobs.add(snapshot.jobId);
        notify({
          title: "伙伴任务需要你确认",
          body: redactLikelySecrets(snapshot.currentActivity || `${snapshot.partnerId} 已暂停等待处理`),
        });
      }
    } else {
      notifiedNeedsUserJobs.delete(snapshot.jobId);
    }
  });


  // Also said out of the app, as its card says the step — not as the tool spelled its arguments (until 2026-12-14 the banner alone still said `bash: {"command":…}`).
  approvalService.onApprovalRequested((approval) => notify({ title: "有一件事等你确认", body: redactLikelySecrets(short(approvalLine(approval, toolLabel(approval.toolName)))) }));
  browserManager.onHandoffRequested((payload) => notify({ title: "网页需要你接手", body: payload.reason }));

  if (rhythmRecovery.ok) rhythmScheduler.start();
  // Resident locked 10-second system Task Dispatch Tick: always-on, hidden, non-deletable.
  taskTriggerDrain.start(TASK_DISPATCH_TICK_MS);

  await runDevCaptureHookIfEnabled({
    app,
    mainDir,
    ensureWindow: () => windows.ensure(),
    ensureInitialThread: async () => {
      if (process.env.JINN_HOME_DIR && (await repos.listThreads()).length === 0) {
        await sessionHost.createThread({ partnerId: "boss", title: "新对话", workspacePath: paths.homeDir });
      }
    },
  });

  installActivation(app, {
    mainWindow: () => windows.current(),
    createMainWindow: () => windows.ensure(),
    attach: (window) => browserManager.attachMainWindow(window),
  });
  installPowerWatch(powerMonitor, () => {
    if (rhythmRecovery.ok) void rhythmScheduler.tick().catch(() => undefined);
    void taskDueReminder.checkNow().catch((error: unknown) => {
      console.warn(`[Jinn Task Due] wake check failed: ${error instanceof Error ? error.message : String(error)}`);
    });
    void taskTriggerDrain.drainNow().catch((error: unknown) => {
      console.warn(`[Jinn TaskTrigger] power-resume drain failed: ${error instanceof Error ? error.message : String(error)}`);
    });
  });
  syncLoginItem(app, configStore.getConfig().openAtLogin === true);
  installQuitSequence(app, {
    stopScheduler: () => { localMessageBridge?.close(); taskTriggerDrain.stop(); rhythmScheduler.stop(); workflow?.dispose(); },
    cancelRhythms: async () => { await rhythmScheduler.cancelAll(); },
    whenRhythmsIdle: () => rhythmScheduler.whenIdle(),
    whenTaskTriggersIdle: async () => {
      await Promise.all([taskTriggerDrain.whenIdle(), stageUnlockDelivery.whenWakesSettled()]);
    },
    shutdownPartners: () => partnerManager.shutdownGracefully(2500),
    disposeTerminals: () => terminalManager.dispose(),
    disposeLightApps: () => commercial.lightAppRunner.stopAll(),
    disposeBrowser: () => browserManager.dispose(),
    disposeApprovals: () => approvalService.dispose(),
    disposeSessions: async () => { await rooms.drainAll(); await sessionHost.dispose(); },
    disposeExtensionServices: () => extensionManager.shutdownServices(),
    disposeProviders: async () => {
      providerOAuthService.dispose();
      await providerManager.settleCredentialWrites();
    },
    lockVault: () => credentialVault.lock(),
    closeDatabase: () => {
      commercial.disposeMemorySearch();
      db.close();
    },
  });
}).catch((error: unknown) => exitOnFatalStartup(error, fatalStartup));

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});
