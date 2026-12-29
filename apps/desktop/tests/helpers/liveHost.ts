import { setHostOwnBridge } from "../../src/main/pi/hostOwnBridge";
import { createServer, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelSelection } from "@shared/domain";
import type { DualProfileBrowserManager } from "../../src/main/browser/browserManager";
import { AttachmentService } from "../../src/main/attachments/attachmentService";import { PartnerManager } from "../../src/main/partners/partnerManager";
import { ExtensionManager } from "../../src/main/pi/extensionManager";
import { registerJinnHostBridge } from "../../src/main/pi/hostBridge";
import { PiSessionHost } from "../../src/main/pi/sessionHost";
import { ProviderManager } from "../../src/main/providers/providerManager";
import { ApprovalService } from "../../src/main/safety/approvalService";
import { AssetService } from "../../../../packages/asset-eidos/src/service";
import { LightAppService } from "../../src/main/apps/lightAppService";
import { LightAppRunner } from "../../src/main/apps/lightAppRunner";
import { MemorySearchIndex } from "../../src/main/memory/memorySearchIndex";
import { scanKnowledge } from "../../src/main/memory/knowledgeLibrary";
import { MemoryService } from "../../src/main/memory/memoryService";
import { TurnTrustRegistry } from "../../src/main/pi/turnTrust";
import { IndependentInferenceService } from "../../src/main/pi/independentInference";
import { domainRig } from "./domainRig";
import { ResourceLeaseCoordinator } from "../../src/main/domain/resourceLeaseCoordinator";
import { TaskService } from "../../src/main/domain/taskService";
import { TaskRepository } from "../../src/main/storage/taskRepository";
import { ArtifactRepository } from "../../src/main/storage/artifactRepository";
import { ArtifactService } from "../../src/main/domain/artifactService";
import { RunLifecycleRepository, createRunLifecycleObserver } from "../../src/main/storage/runLifecycleRepository";
import { PersonaService } from "../../src/main/memory/personaService";
import { coldSessionFile, memoryReceiptToView, selfUpdateSinkFor } from "../../src/main/memory/selfUpdateCards";
import { BlobStore } from "../../src/main/storage/blobStore";
import { ConfigStore } from "../../src/main/storage/configStore";
import { CredentialVault, type VaultKeyProtector } from "../../src/main/storage/credentialVault";
import { openJinnDatabase, type JinnDatabase } from "../../src/main/storage/database";
import { resolveJinnPaths, type JinnPaths } from "../../src/main/storage/paths";
import { JinnRepositories } from "../../src/main/storage/repositories";
import { createCredentialVaultCipher, KeychainVault } from "../../src/main/storage/vault";
import { VaultCredentialStore } from "../../src/main/storage/vaultCredentialStore";
import { UserTerminalManager } from "../../src/main/terminal/userTerminalManager";
import { setJinnHostBridge, type JinnHostBridge } from "../../src/shared/hostBridge";

export type FakeModelResponder = (context: {
  readonly request: Record<string, unknown>;
  readonly res: ServerResponse;
  /** 1-based count of model requests in this rig so far. */
  readonly index: number;
}) => void;

export interface LiveHostRig {
  readonly paths: JinnPaths;
  /** The rig's real SQLite handle, for tests that need repositories the rig does not expose. */
  readonly db: JinnDatabase;
  readonly configStore: ConfigStore;
  readonly repos: JinnRepositories;
  readonly vault: KeychainVault;
  readonly providerManager: ProviderManager;
  readonly extensionManager: ExtensionManager;
  readonly sessionHost: PiSessionHost;
  /** The bridge as the host registered it, whole. A test drives redlines through it; an extension never gets it whole. */
  readonly bridge: JinnHostBridge;
  /** Approvals as the app holds them; the interface's card events are not produced here. */
  readonly approvalService: ApprovalService;
  readonly memoryService: MemoryService;
  readonly assetService: AssetService;
  readonly artifactService: ArtifactService;
  readonly attachmentService: AttachmentService;
  readonly partnerManager?: PartnerManager;
  readonly taskService: TaskService;
  readonly memorySearch: MemorySearchIndex;
  /** What each run may take for the person's own words. */
  readonly trust: TurnTrustRegistry;
  /** A text-only model; declare it explicitly on every message. */
  readonly model: ModelSelection;
  /** Same endpoint, declares image input. */
  readonly visionModel: ModelSelection;
  /** Every request body the fake model endpoint received, in order. */
  readonly requests: readonly Record<string, unknown>[];
  /** Every request's headers, in the same order as `requests`. */
  readonly requestHeaders: readonly IncomingHttpHeaders[];
  /** The embedded browser as the rig fakes it. Every method refuses until a test replaces it. */
  readonly browser: JinnHostBridge["browser"];
  readonly terminalManager: UserTerminalManager;
  onRespond(responder: FakeModelResponder): void;
  onThreadSteered(handler: (threadId: string) => void): void;
  close(): Promise<void>;
}

const memoryProtector: VaultKeyProtector = {
  async wrap(dek) {
    return Buffer.from(dek);
  },
  async unwrap(wrapped) {
    return Buffer.from(wrapped);
  },
};

/**
 * Boots the real main-process stack without Electron: temp `~/.jinn` + user data, real SQLite,
 * real Pi 1.8.0 sessions and extensions, and a keyless OpenAI-compatible model endpoint that does
 * whatever the test tells it to. Nothing here touches the developer's real profile or network.
 */
export async function bootLiveHost(options: {workReview?: boolean; workLifecycle?: boolean; workPartners?:boolean} = {}): Promise<LiveHostRig> {
  const requests: Record<string, unknown>[] = [];
  const requestHeaders: IncomingHttpHeaders[] = [];
  let responder: FakeModelResponder = ({ res }) => {
    res.writeHead(500);
    res.end();
  };

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    requestHeaders.push(req.headers);
    let body = "";
    // Decode across HTTP chunk boundaries: Chinese and emoji can span two buffers.
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      body += chunk;
    });
    req.on("end", () => {
      const request = JSON.parse(body) as Record<string, unknown>;
      requests.push(request);
      responder({ request, res, index: requests.length });
    });
  });
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Failed to bind the fake model endpoint");

  const home = mkdtempSync(join(tmpdir(), "jinn-live-home-"));
  const userData = mkdtempSync(join(tmpdir(), "jinn-live-ud-"));
  const paths = resolveJinnPaths({ homeDir: home, userDataDir: userData });
  const configStore = new ConfigStore(paths);
  const extensionManager = new ExtensionManager(paths, configStore);
  configStore.ensureInitialized(extensionManager.getBuiltinPackagePaths());

  const credentialVault = new CredentialVault(userData, memoryProtector);
  await credentialVault.initialize({ createIfMissing: true });
  const providerCreds = new VaultCredentialStore(userData, credentialVault);
  const providerManager = new ProviderManager(userData, credentialVault, providerCreds);
  // Keyless, with no declared window: the host must not invent one.
  await providerManager.createCustomProvider({
    id: "live-local",
    name: "Live Local",
    api: "openai-completions",
    baseUrl: `http://127.0.0.1:${addr.port}/v1`,
    authMode: "none",
  });
  await providerManager.addModel("live-local", { id: "live-model", name: "Live Model" });
  await providerManager.addModel("live-local", { id: "live-model-vision", name: "Live Vision", input: ["text", "image"] });

  const browser: JinnHostBridge["browser"] = {
    describeState: async () => ({ activeTabId: null, tabs: [] }),
    getIdentityPrompt: async () => "",
    getActivePage: async () => ({ profileId: "default", url: "", title: "" }),
    switchIdentity: () => Promise.reject(new Error("这个测试没有配置独立浏览器。")),
    listSiteBindings: () => Promise.resolve([]),
    unbindSite: () => Promise.resolve(),
    bindSite: () => Promise.reject(new Error("这个测试没有配置独立浏览器。")),
    alwaysAskMatches: async () => false,
    requestScope: () => Promise.reject(new Error("这个测试没有配置独立浏览器。")),
    beginAgentTool: async () => 1,
    endAgentTool: async () => undefined,
    endAgentRun: async () => undefined,
    requestHandoff: () => Promise.reject(new Error("这个测试没有配置独立浏览器。")),
  };

  const db = await openJinnDatabase(paths.databaseFile);
  const repos = new JinnRepositories(db.client);
  const vault = new KeychainVault(paths.secretsFile, createCredentialVaultCipher(credentialVault), providerCreds);
  extensionManager.setVault(vault);
  const blobStore = new BlobStore(paths.blobsDir);
  const attachmentService = new AttachmentService(paths.blobsDir, join(paths.userDataDir, "open-copies"));
  const artifactRepository = new ArtifactRepository(db.client);
  const approvalService = new ApprovalService(repos);
  const turnTrust = new TurnTrustRegistry();
  const memoryService = new MemoryService({ mainMemoryFile: paths.mainMemoryFile, memoryDir: paths.memoryDir }, turnTrust);
  let steerHandler: ((threadId: string) => void) | null = null;
  const assetService = new AssetService(join(paths.homeDir, "assets"));
  const sessionHost = new PiSessionHost(
    paths,
    configStore,
    repos,
    providerManager,
    extensionManager,
    undefined,
    turnTrust,
    (threadId) => steerHandler?.(threadId),
    options.workReview ? new IndependentInferenceService({record:row=>repos.recordRunTelemetry(row)}) : undefined,
    () => assetService.promptCounts(),
    {
      createRestorer: (threadId) => vault.createStreamingRestorer(threadId),
      redactPreview: (text, threadId) => vault.redactSync(text, threadId),
      clearScope: (threadId) => vault.clearRedactionScope(threadId),
    },
  );
  // Loopback gateway tracing: Pi session ids map to Jinn threads (and the active tier) for Magpie headers.
  providerManager.setModelTracingResolver((sessionId) => sessionHost.resolveModelTracing(sessionId));
  const personaService = new PersonaService(configStore, turnTrust);
  const selfUpdates = selfUpdateSinkFor(
    {
      sessionOf: (id) => sessionHost.builtSession(id),
      coldSessionOf: coldSessionFile(async (id) => (await repos.getThread(id))?.piSessionPath, paths.sessionsDir),
    },
    (event) => sessionHost.emitEvent(event),
  );
  memoryService.onChanged((receipt) => {
    if (receipt.threadId) selfUpdates.post(receipt.threadId, { kind: "change", update: memoryReceiptToView(receipt), threadId: receipt.threadId });
  });

  const terminalManager = new UserTerminalManager();
  const domain = domainRig(repos, extensionManager);
  const runLifecycle=options.workLifecycle?new RunLifecycleRepository(db.client,()=>domain.domainChanges.notify("goals")):undefined;
  const taskService = new TaskService(new TaskRepository(db.client), domain.domainChanges, runLifecycle);
  const artifactService=new ArtifactService(artifactRepository);
  if(runLifecycle) sessionHost.setTurnObserverFactory((_active,turnId,input)=>[createRunLifecycleObserver(runLifecycle,{
    threadId:input.thread.id,partnerId:input.thread.partnerId,triggerSource:input.triggerSource,
    modelId:input.modelId,startContextTokens:input.startContextTokens,turnId,goalId:input.goalId??input.thread.goalId??null,
  })]);
  const memorySearch = new MemorySearchIndex({
    databaseFile: join(paths.userDataDir, "memory-index.sqlite"),
    mainMemoryFile: paths.mainMemoryFile,
    memoryDir: paths.memoryDir,
    skillsDir: paths.skillsDir,
    collectKnowledge: () => scanKnowledge(configStore.getConfig().knowledgeRoots).documents,
  });
  const appRunner = new LightAppRunner(() => domain.domainChanges.notify("apps"));
  const partnerManager=options.workPartners?new PartnerManager(paths,configStore,repos,sessionHost,approvalService,"test",(text)=>vault.redactSecrets(text),turnTrust,attachmentService,artifactRepository):undefined;
  if(partnerManager)partnerManager.setLeaseCoordinator(new ResourceLeaseCoordinator(db.client));
  const bridge = registerJinnHostBridge({
    lightApps: new LightAppService(paths.homeDir,appRunner,configStore),
    artifactService,
    assetService,
    memorySearch,
    configStore,
    repos,
    vault,
    blobStore,
    approvalService,
    memoryService,
    turnTrust,
    personaService,
    selfUpdates,
    ...domain,
    taskService,
    terminalManager,
    browserManager: {
      describeState: () => browser.describeState(),
      getIdentityPrompt: (threadId?: string) => browser.getIdentityPrompt(threadId),
      getActivePage: () => browser.getActivePage(),
      // The real handler asks through this that the page's site be noted; there is no page here.
      noteScopeRequest: () => undefined,
      switchIdentity: (profileId?: string, url?: string, threadId?: string) =>
        browser.switchIdentity(profileId, url, threadId),
      bindSite: (input: Parameters<JinnHostBridge["browser"]["bindSite"]>[0]) => browser.bindSite(input),
      beginAgentTool: (
        toolName: string,
        actionLabel: string,
        navigateUrl?: string,
        signal?: AbortSignal,
        threadId?: string,
      ) => browser.beginAgentTool(toolName, actionLabel, navigateUrl, signal, threadId),
      endAgentTool: (token: number) => browser.endAgentTool(token),
      endAgentRun: (threadId?: string) => browser.endAgentRun(threadId),
      requestHandoff: (target: string | undefined, threadId: string, reason: string, signal?: AbortSignal) =>
        browser.requestHandoff(target, threadId, reason, signal),
    } as unknown as DualProfileBrowserManager,
    partnerManager: partnerManager ?? {
      listPartners: () => configStore.listPartners(),
      upsertPartner: (upsert: Parameters<ConfigStore["upsertPartner"]>[0], promptMarkdown?: string) =>
        Promise.resolve(configStore.upsertPartner(upsert, promptMarkdown)),
      getJobStatus: async () => null,
      cancelJob: async () => false,
    } as unknown as PartnerManager,
    sessionHost,
    extensionManager,
  });
  await extensionManager.reload();

  return {
    bridge,
    db,
    paths,
    configStore,
    repos,
    vault,
    providerManager,
    extensionManager,
    sessionHost,
    approvalService,
    memoryService,
    assetService,
    artifactService,
    attachmentService,
    partnerManager,
    taskService,
    memorySearch,
    trust: turnTrust,
    model: { provider: "live-local", modelId: "live-model" },
    visionModel: { provider: "live-local", modelId: "live-model-vision" },
    requests,
    requestHeaders,
    browser,
    terminalManager,
    onRespond: (next) => {
      responder = next;
    },
    onThreadSteered: (handler) => {
      steerHandler = handler;
    },
    close: async () => {
      await appRunner.stopAll();
      if(partnerManager)await partnerManager.shutdownGracefully();
      terminalManager.dispose();
      setJinnHostBridge(null);
      setHostOwnBridge(null);
      approvalService.dispose();
      await sessionHost.dispose();
      memorySearch.close();
      db.close();
      // A response a test never released would keep `close` waiting until the hook timeout and hide
      // the assertion that failed first; dropping the sockets lets `close` return at once.
      server.closeAllConnections();
      await new Promise<void>((resolveClosed) => server.close(() => resolveClosed()));
      rmSync(home, { recursive: true, force: true });
      rmSync(userData, { recursive: true, force: true });
    },
  };
}
