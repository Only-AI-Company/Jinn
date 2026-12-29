import { mcpNamespace } from "@earendil-works/pi-mcp";
import { basename, dirname, relative, resolve } from "node:path";
import {
  DefaultResourceLoader,
  type Extension,
  type LoadExtensionsResult,
  type ResolvedPaths,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { ManagedExtensionInfo } from "@shared/domain";
import type { RuntimeExtensionHostServices, RuntimeMcpClient } from "@jinn/host-sdk";
import type { HostToolMetadata, ExtensionLifecycle, ExtensionLifecycleAction, ExtensionConfigActionResult } from "@shared/hostBridge";
import { LifecycleQueue } from "../lifecycle/lifecycleQueue";
import type { PartnerRuntimeAdapter } from "../partners/runtimeRegistry";
import { loadDeclaredRuntimeExtensions } from "./runtimeExtensionLoader";
import { builtinPackageBoundary } from "./extensionGrants";
import type { PluginOperationResult, PluginUpdateCheck } from "@shared/pluginManagement";
import type { ConfigStore, McpServerEntryConfig } from "../storage/configStore";
import type { JinnPaths } from "../storage/paths";
import type { KeychainVault } from "../storage/vault";
import type { OAuthLoopbackService } from "../storage/oauthLoopbackService";
import { buildExtensionListing, listPackageSources, type ExtensionListingInput } from "./extensionListing";
import type { ExtensionSnapshot } from "./extensionSnapshot";
import { fileSource, isolateToolConflicts, loaderSettings, serverGrant, serverSource } from "./loaderSettings";
import {
  configuredIds,
  enabledPackagePaths,
  listBuiltinPackagePaths,
  listLocalExtensionPaths,
  listOptionalOfficialPackagePaths,
  LOCKED_EXTENSION_NAME,
  writeLocalExtensionFile,
} from "./extensionSources";
import {
  buildPiLoadedMcpConfig,
  collectConfiguredMcpEntries,
  probeMcpServers,
  type McpProbeSnapshot,
  type PiLoadedMcpConfig,
  type PiLoadedMcpServerEntry,
} from "./mcpConfigLoader";
import {
  removeMcpServerEntry,
  setMcpServerEnabled,
  upsertMcpServerEntry,
} from "./mcpServerConfig";
import {
  describeOfferedSkills,
  distinguishSkills,
  includeGlobalSkills,
  jinnSkillRoots,
  projectSkillDiagnostics,
  type DiscoveredSkillInfo,
  type GlobalSkillsSetting,
  withSkillCollisions,
} from "./skillOrigins";
import type { SkillDiagnosticView } from "@shared/skills";
import { resolveBuiltinPiPackagesDir } from "./smokeLoader";
import { externalSkillSource } from "./externalSkillInstaller";

import { META_EXTENSION_TOOL_METADATA } from "./metaExtensionsExtension";
import {
  addPackage as addPackageToConfig,
  checkPluginUpdates as checkUpdates,
  createPackageManager,
  deleteLocalExtension as deleteLocalFile,
  localExtensionPath as localPathOf,
  removePackage as removePackageFromConfig,
  uninstallPackage as uninstallPackageFromDisk,
  updatePlugins as updateConfiguredPlugins,
  type PluginOperationDeps,
} from "./pluginOperations";

export interface ReloadOptions {
  /** Ask each enabled MCP server whether it answers, so the listing shows real tools and errors. */
  readonly probeMcp?: boolean;
}

/**
 * Resolves the extension configuration once per change, for the whole App.
 *
 * One `reload()` installs whatever package is missing — the only step that may touch the network —
 * and ends with `ExtensionSnapshot`: enabled packages as local directories, enabled extension files,
 * and the MCP servers with their secrets resolved. Sessions are built from that snapshot
 * (`SessionFactory`), never from this class's loader, so nothing a session does can invalidate
 * another one.
 *
 * The loader kept here exists for the listing and for what extensions register into the host when
 * their code runs (inbox sources, settings panels, attachment parsers).
 */
export class ExtensionManager {
  private readonly builtinPackagesDir: string;

  /** Where the built-in packages are read from; what lives there is what the host grants a scope. */
  get builtinDir(): string {
    return this.builtinPackagesDir;
  }
  private liveResources: () => readonly Pick<DefaultResourceLoader, "getExtensions" | "getSkills">[] = () => [];

  setLiveResources(read: typeof this.liveResources): void {
    this.liveResources = read;
  }

  private listingLoader: DefaultResourceLoader | null = null;
  private snapshot: ExtensionSnapshot | null = null;
  private cachedExtensions: readonly ManagedExtensionInfo[] = [];
  private cachedSkills: readonly DiscoveredSkillInfo[] = [];
  private cachedSkillDiagnostics: readonly SkillDiagnosticView[] = [];
  /** Skills on this machine that belong to other tools, offered or not. */
  private cachedGlobalSkillCount = 0;
  private cachedToolMetadata: readonly HostToolMetadata[] = [];
  /** The last answer each MCP server gave; kept across reloads that did not ask again when config is unchanged. */
  private mcpProbes: ReadonlyMap<string, McpProbeSnapshot> = new Map();
  private mcpProbeSignatures: ReadonlyMap<string, string> = new Map();
  private readonly beforeReloadListeners = new Set<() => void>();
  private readonly reloadListeners = new Set<() => void>();
  private readonly reloadFailedListeners = new Set<() => void>();
  private inflight: Promise<unknown> | null = null;
  private services = new Map<string, ExtensionLifecycle>();
  private loadingServices: Map<string, ExtensionLifecycle> | null = null;
  private readonly serviceQueue = new LifecycleQueue<ExtensionConfigActionResult>();
  private readonly retiringServices = new Map<string, ExtensionLifecycle>();
  private closingServices = false;

  /** True only while application-level extension loading (`loadForListing`) is running; session loaders cannot mutate global registries. */
  isAppListingLoad(): boolean {
    return this.loadingServices !== null;
  }

  /** Only application-level package loading contributes services; session reloads cannot replace them. */
  registerLifecycle(owner: string, service: ExtensionLifecycle): void {
    if (!this.loadingServices || this.closingServices) return;
    if (!owner.trim()) throw Error("Missing lifecycle owner");
    this.loadingServices.set(owner, service);
  }

  private queueService(owner: string, work: (signal: AbortSignal) => Promise<ExtensionConfigActionResult>, start = false): Promise<ExtensionConfigActionResult> {
    return this.serviceQueue.run(owner, work, start).catch(() => ({
      ok: false, message: "服务生命周期操作失败，请检查插件配置与服务日志。",
    }));
  }

  controlLifecycle(owner: string, action: ExtensionLifecycleAction): Promise<ExtensionConfigActionResult> {
    const service = this.services.get(owner);
    if (!service || this.closingServices) return Promise.resolve({ok:false,message:"插件服务未注册或 APP 正在退出。"});
    if (action === "status") return service.status().catch(() => ({ok:false,message:"服务状态不可读取。"}));
    if (action === "stop") this.serviceQueue.cancel(owner);
    return this.queueService(owner, async signal => {
      if (this.services.get(owner) !== service || this.closingServices || signal.aborted) return {ok:false,message:"插件服务操作已取消。"};
      if (action === "stop" || !await service.isEnabled()) return service.stop();
      if (signal.aborted) return {ok:false,message:"插件服务启动已取消。"};
      return service.start(signal);
    }, action !== "stop");
  }

  private applyLifecycleRegistrations(next: Map<string, ExtensionLifecycle>): void {
    if (this.closingServices) return;
    const prior = this.services;
    this.services = next;
    for (const [owner, service] of new Map([...this.retiringServices, ...prior])) {
      if (next.has(owner)) continue;
      this.serviceQueue.cancel(owner);
      this.retiringServices.set(owner, service);
      void this.queueService(owner, async () => {
        // A quick re-enable is serialized behind this retirement, so it cannot launch a duplicate.
        const result = await service.stop();
        if (result.ok && this.retiringServices.get(owner) === service) this.retiringServices.delete(owner);
        return result;
      });
    }
    for (const owner of next.keys()) void this.controlLifecycle(owner, "reconcile");
  }

  async shutdownServices(): Promise<void> {
    this.closingServices = true;
    this.serviceQueue.close();
    const all = new Map([...this.retiringServices, ...this.services]);
    await Promise.all([...all].map(([owner, service]) => this.queueService(owner, () => service.stop())));
  }
  private vault: KeychainVault | undefined;
  private oauthService: OAuthLoopbackService | undefined;
  private builtinMcpProvider:
    | ((ctx: { readonly enabledPackages: ReadonlySet<string> }) => readonly PiLoadedMcpServerEntry[])
    | null = null;

  setMcpOAuthService(service: OAuthLoopbackService): void {
    this.oauthService = service;
  }

  private runtimeExtensionSink: ((adapters: readonly PartnerRuntimeAdapter[]) => void) | null = null;
  private runtimeMcpClient: (() => RuntimeMcpClient | null) | null = null;

  /**
   * Supplies where loaded Partner runtime extensions go (the PartnerManager registry) and how to
   * reach the shared MCP broker. Called once at bootstrap, before the first reload.
   */
  setRuntimeExtensionSink(
    sink: (adapters: readonly PartnerRuntimeAdapter[]) => void,
    mcpClient: () => RuntimeMcpClient | null,
  ): void {
    this.runtimeExtensionSink = sink;
    this.runtimeMcpClient = mcpClient;
  }

  /** Re-reads every enabled package's declared runtime extension and hands the full set to the sink. */
  private async refreshRuntimeExtensions(enabledPackageDirs: readonly string[]): Promise<void> {
    const sink = this.runtimeExtensionSink;
    if (!sink) return;
    const mcp = this.runtimeMcpClient?.() ?? {
      listTools: async () => { throw new Error("Host MCP 服务当前不可用。"); },
      callTool: async () => { throw new Error("Host MCP 服务当前不可用。"); },
    } satisfies RuntimeMcpClient;
    const vault = this.vault;
    const oauthService = this.oauthService;
    const services: RuntimeExtensionHostServices = {
      oauth: {
        startLogin: (spec) => {
          if (!oauthService) throw new Error("Host OAuth 服务当前不可用。");
          return oauthService.startLogin(spec);
        },
        getValidAccessToken: (slotKey) => {
          if (!oauthService) throw new Error("Host OAuth 服务当前不可用。");
          return oauthService.getValidAccessToken(slotKey);
        },
        listAccounts: (prefix) => {
          if (!oauthService) throw new Error("Host OAuth 服务当前不可用。");
          return oauthService.listAccounts(prefix);
        },
        logout: (slotKey) => {
          if (!oauthService) throw new Error("Host OAuth 服务当前不可用。");
          return oauthService.logout(slotKey);
        },
      },
      secrets: {
        get: (name) => {
          if (!vault) throw new Error("Host 密钥库当前不可用。");
          return vault.getSecret(name);
        },
        set: (name, value) => {
          if (!vault) throw new Error("Host 密钥库当前不可用。");
          return vault.setSecret(name, value);
        },
        delete: (name) => {
          if (!vault) throw new Error("Host 密钥库当前不可用。");
          return vault.deleteSecret(name);
        },
      },
    };
    try {
      const isHostAuthorizedPackage = builtinPackageBoundary(this.builtinPackagesDir);
      const adapters = await loadDeclaredRuntimeExtensions(enabledPackageDirs, mcp, services, isHostAuthorizedPackage);
      sink(adapters);
    } catch (error) {
      // A failed discovery must not replace the last working registry with a partial set.
      console.warn("[Jinn Extensions] 伙伴运行时扩展刷新失败（既有注册保持不变）：", error);
    }
  }

  constructor(
    private readonly paths: JinnPaths,
    private readonly configStore: ConfigStore,
    builtinPackagesDir?: string,
    vault?: KeychainVault,
  ) {
    this.builtinPackagesDir = builtinPackagesDir ?? resolveBuiltinPiPackagesDir();
    this.vault = vault;
    this.configStore.setPartnerSourceResolver(partner => {
      const grants: Record<string, string> = Object.create(null);
      const tools = partner.allowedTools ?? [];
      const bind = (key: string, source: string) => {
        if (grants[key] && grants[key] !== source) {
          throw new Error(`能力 ${key} 有多个来源，请解决重名后再授权。伙伴配置未修改。`);
        }
        grants[key] = source;
      };
      const bindServer = (name: string, source: string, config: object) => {
        for (const tool of tools) {
          const key = serverGrant(tool, name);
          if (key) bind(key, serverSource(name, source, config));
        }
      };
      const configured = this.snapshot?.mcpConfig.servers ?? [];
      for (const server of configured) bindServer(server.name, server.source, server.config);
      for (const loader of [this.listingLoader, ...this.liveResources()]) {
        if (!loader) continue;
        const result = loader.getExtensions();
        for (const extension of result.extensions) {
          if (extension.path.startsWith("<inline:")) continue;
          for (const name of tools) {
            if (extension.tools.has(name)) bind(name, fileSource(extension.resolvedPath));
          }
        }
        for (const skill of loader.getSkills().skills) {
          if (!skill.disableModelInvocation && partner.defaultSkills.includes(skill.name)) {
            bind("skill:" + skill.name, fileSource(skill.filePath));
          }
        }
        for (const server of result.runtime.mcpServers.list()) {
          if (!configured.some(item => mcpNamespace(item.name) === mcpNamespace(server.name))) {
            bindServer(server.name, fileSource(server.extensionPath), server.config);
          }
        }
      }
      return grants;
    });
  }

  setVault(vault: KeychainVault): void {
    this.vault = vault;
  }

  /**
   * Supplies host-managed MCP servers (e.g. built-in `@playwright/mcp` gated by `pi-ext-browser`);
   * user entries of the same name take precedence.
   */
  setBuiltinMcpProvider(
    provider: (ctx: { readonly enabledPackages: ReadonlySet<string> }) => readonly PiLoadedMcpServerEntry[],
  ): void {
    this.builtinMcpProvider = provider;
  }

  onBeforeReload(listener: () => void): () => void {
    this.beforeReloadListeners.add(listener);
    return () => {
      this.beforeReloadListeners.delete(listener);
    };
  }

  /** Called once a reload ended well: the snapshot, the listing and the registries are the new ones. */
  onReload(listener: () => void): () => void {
    this.reloadListeners.add(listener);
    return () => {
      this.reloadListeners.delete(listener);
    };
  }

  /** Called when a reload that had begun ended in an error: nothing was replaced, the old stands. */
  onReloadFailed(listener: () => void): () => void {
    this.reloadFailedListeners.add(listener);
    return () => {
      this.reloadFailedListeners.delete(listener);
    };
  }

  getBuiltinPackagePaths(): readonly string[] {
    return listBuiltinPackagePaths(this.builtinPackagesDir);
  }

  getOptionalOfficialPackagePaths(): readonly string[] {
    return listOptionalOfficialPackagePaths(this.builtinPackagesDir);
  }

  /**
   * Resolves the configuration again. Reloads queue one behind the other: each reads the
   * configuration as it starts, so a change made while one runs is picked up by the one behind it.
   */
  reload(options: ReloadOptions = {}): Promise<readonly ManagedExtensionInfo[]> {
    const run = (this.inflight ?? Promise.resolve()).then(() => this.resolveAll(options));
    this.inflight = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /** The snapshot every session is built from; resolves once if nothing was resolved yet. */
  async ensureResolved(): Promise<ExtensionSnapshot> {
    if (!this.snapshot) await this.reload();
    return this.snapshot!;
  }

  /**
   * A loaded extension's tool definition, by tool name. Undefined before the first reload. Read by tests
   * to see what the listing loaded; nothing in the app reads it. Removed when the listing carries it.
   */
  findToolDefinition(toolName: string): ToolDefinition | undefined {
    if (!this.listingLoader) return undefined;
    for (const extension of this.listingLoader.getExtensions().extensions) {
      const registered = extension.tools.get(toolName);
      if (registered) return registered.definition;
    }
    return undefined;
  }

  isBuiltinBrowserMcpActive(): boolean {
    return Boolean(
      this.snapshot?.mcpConfig.servers.some((s) => s.name === "browser" && s.source === "builtin:playwright-mcp"),
    );
  }

  private async resolveAll(options: ReloadOptions): Promise<readonly ManagedExtensionInfo[]> {
    const settings = this.configStore.readPiSettings();
    const disabled = new Set(settings.disabledPackages ?? []);
    const enabledSources = enabledPackagePaths(this.builtinPackagesDir, settings);
    const localExtensionPaths = Array.from(
      new Set([...settings.extensions, ...listLocalExtensionPaths(this.paths.extensionsDir)]),
    );
    const enabledLocalPaths = localExtensionPaths.filter((path) => !disabled.has(path));

    const mcpEntries = collectConfiguredMcpEntries(this.paths, this.configStore);
    const mcpConfig = await buildPiLoadedMcpConfig(
      mcpEntries,
      this.vault,
      this.oauthService ? (slotKey) => this.oauthService!.getValidAccessToken(slotKey) : undefined,
    );
    if (this.builtinMcpProvider) {
      const enabledPackages = new Set(enabledSources.map((src) => basename(src)));
      const configuredNames = new Set(mcpConfig.servers.map((server) => server.name));
      for (const builtin of this.builtinMcpProvider({ enabledPackages })) {
        if (!configuredNames.has(builtin.name)) {
          mcpConfig.servers.push(builtin);
        }
      }
    }
    // Asked for after a change, and once at startup: a status from an earlier configuration must not
    // stand in for a reconfigured/disabled server, while unchanged enabled servers keep their last probe
    // across non-MCP reloads (such as saving or deleting a skill with `probeMcp: false`).
    const currentSignatures = new Map<string, string>();
    for (const server of mcpConfig.servers) {
      if (server.config.enabled === false) continue;
      currentSignatures.set(server.name, JSON.stringify({ source: server.source, config: server.config }));
    }
    const firstLoad = this.mcpProbes.size === 0 && !this.snapshot;
    if (options.probeMcp === true || firstLoad) {
      this.mcpProbes = await probeMcpServers(mcpConfig, options.probeMcp === true ? 3_500 : 2_000);
      this.mcpProbeSignatures = currentSignatures;
    } else {
      const retainedProbes = new Map<string, McpProbeSnapshot>();
      const retainedSignatures = new Map<string, string>();
      for (const [name, signature] of currentSignatures) {
        if (this.mcpProbeSignatures.get(name) === signature) {
          const prior = this.mcpProbes.get(name);
          if (prior) {
            retainedProbes.set(name, prior);
            retainedSignatures.set(name, signature);
          }
        }
      }
      this.mcpProbes = retainedProbes;
      this.mcpProbeSignatures = retainedSignatures;
    }
    // Let Pi use the configured description or the server's own instructions. A global
    // probe can include hidden tools and is not a session-specific capability summary.
    const resolved = await this.resolvePackages(enabledSources);
    const { packageRoots, fileSources, rootBySource } = collectPackageLocations(resolved);
    this.notifyBeforeReload();
    let result: LoadExtensionsResult;
    try {
      result = await this.loadForListing(packageRoots, [...fileSources, ...enabledLocalPaths]);
    } catch (error) {
      this.notifyReloadFailed();
      // The registries were cleared for the reload; with it failed, what was running is loaded back
      // so its sources and panels are not missing until someone reloads successfully.
      const previous = this.snapshot;
      if (previous) {
        try {
          await this.loadForListing(previous.packageRoots, previous.localExtensionPaths);
        } catch (restoreError) {
          console.warn(`[Jinn Extensions] could not load back the previous extensions: ${String(restoreError)}`);
        }
      }
      throw error;
    }
    // Runtime providers are discovered from successfully resolved enabled package roots.
    // Await discovery so the reload result cannot race the Partner registry update.
    await this.refreshRuntimeExtensions(packageRoots);
    // What the page lists is what a session is offered: Jinn's own skills, plus those of other tools
    // on this machine when the person switched that on.
    const loaderDiagnostics = this.listingLoader!.getSkills().diagnostics;
    this.cachedSkillDiagnostics = projectSkillDiagnostics(loaderDiagnostics);
    const offered = describeOfferedSkills(
      this.listingLoader!.getSkills().skills,
      {
        jinnRoots: jinnSkillRoots(this.paths.homeDir, packageRoots),
        includeGlobal: includeGlobalSkills(this.configStore.readPiSettings()),
      },
      loaderDiagnostics,
    );
    const skills = withSkillCollisions(
      [...offered.skills].sort((a, b) => a.name.localeCompare(b.name)),
      this.listingLoader!.getSkills().diagnostics,
    );
    this.cachedGlobalSkillCount = offered.ofOtherTools;

    this.snapshot = {
      packageRoots,
      localExtensionPaths: [...fileSources, ...enabledLocalPaths],
      skillDirs: [this.paths.skillsDir],
      safetyRoot: resolve(this.builtinPackagesDir, LOCKED_EXTENSION_NAME),
      mcpConfig,
    };
    const listing = buildExtensionListing({
      packages: listPackageSources({ builtinPackagesDir: this.builtinPackagesDir, settings, disabled, rootBySource }),
      localExtensions: localExtensionPaths.map((path) => ({ path, enabled: !disabled.has(path) })),
      extensions: result.extensions,
      errors: result.errors,
      warnings: result.warnings ?? [],
      installFailures: new Map((resolved.installFailures ?? []).map((failure) => [failure.source, failure.message])),
      skills,
      mcpEntries,
      mcpConfigErrors: mcpConfig.errors,
      mcpProbes: this.mcpProbes,
    });

    this.cachedExtensions = listing.items;
    this.cachedToolMetadata = listing.toolMetadata;
    // Bind each skill's owning package by its real baseDir path, never by a shared display name.
    const packageItems = listing.items.filter((item) => (item.sourceKind === "jinn-builtin" || item.sourceKind === "official-optional" || item.sourceKind === "community-package") && item.installedPath);
    this.cachedSkills = skills.map((skill) => {
      const baseDir = skill.baseDir ?? dirname(skill.path);
      const owner = packageItems
        .filter((item) => {
          const root = resolve(item.installedPath!);
          const rel = relative(root, resolve(baseDir));
          return rel === "" || (!rel.startsWith("..") && !rel.startsWith("/"));
        })
        .sort((a, b) => (b.installedPath?.length ?? 0) - (a.installedPath?.length ?? 0))[0];
      const externalSource = externalSkillSource(skill.path);
      const projected = externalSource ? { ...skill, source: `external:${externalSource}` } : skill;
      return owner ? { ...projected, ownerExtensionId: owner.id, ownerName: owner.displayName ?? owner.name } : { ...projected, ownerExtensionId: null, ownerName: null };
    });
    try {
      this.notifyReloaded();
    } catch (error) {
      // The configuration did change; a listener that could not take it is reported, not hidden behind a
      // reload that looks failed.
      console.warn(`[Jinn Extensions] a reload listener failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    return listing.items;
  }

  /**
   * The one place a package is installed. Sources that are already installed resolve from the disk;
   * a source that is missing is installed, and one whose install fails is reported, not thrown: the
   * rest of the configuration still loads.
   */
  private resolvePackages(enabledSources: readonly string[]): Promise<ResolvedPaths> {
    return createPackageManager(this.paths, enabledSources).resolve();
  }

  private async loadForListing(
    packageRoots: readonly string[],
    extensionPaths: readonly string[],
  ): Promise<LoadExtensionsResult> {
    const loader = new DefaultResourceLoader({
      extensionsOverride: isolateToolConflicts,
      skillsOverride: distinguishSkills,
      cwd: this.paths.homeDir,
      agentDir: this.paths.piAgentDir,
      settingsManager: loaderSettings(packageRoots),
      additionalExtensionPaths: [...extensionPaths],
      additionalSkillPaths: [this.paths.skillsDir],
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
    });
    const registrations = new Map<string, ExtensionLifecycle>();
    this.loadingServices = registrations;
    try {
      await loader.reload();
      this.listingLoader = loader;
      const result = loader.getExtensions();
      this.applyLifecycleRegistrations(registrations);
      return result;
    } finally {
      this.loadingServices = null;
    }
  }

  private notifyBeforeReload(): void {
    for (const listener of this.beforeReloadListeners) listener();
  }

  private notifyReloaded(): void {
    for (const listener of this.reloadListeners) listener();
  }

  private notifyReloadFailed(): void {
    for (const listener of this.reloadFailedListeners) listener();
  }

  listExtensions(): readonly ManagedExtensionInfo[] {
    return this.cachedExtensions;
  }

  listSkills(): readonly DiscoveredSkillInfo[] {
    return this.cachedSkills;
  }

  /** Every diagnostic Pi's loader reported, including skills that failed to parse and are not listed. */
  listSkillDiagnostics(): readonly SkillDiagnosticView[] {
    return this.cachedSkillDiagnostics;
  }

  globalSkills(): GlobalSkillsSetting {
    return {
      enabled: includeGlobalSkills(this.configStore.readPiSettings()),
      available: this.cachedGlobalSkillCount,
    };
  }

  /** Offers, or stops offering, the skills other tools on this machine keep. In force from the next message. */
  async setGlobalSkills(enabled: boolean): Promise<GlobalSkillsSetting> {
    this.configStore.writePiSettings({ ...this.configStore.readPiSettings(), includeGlobalSkills: enabled });
    await this.reload({ probeMcp: false });
    return this.globalSkills();
  }

  /** Every tool the boss can be shown the name of: the packages' and the host's own. */
  listToolMetadata(): readonly HostToolMetadata[] {
    return [...this.cachedToolMetadata, ...META_EXTENSION_TOOL_METADATA];
  }

  async createLocalExtension(
    rawSlug: string,
    code: string,
  ): Promise<{ readonly path: string; readonly extensions: readonly ManagedExtensionInfo[] }> {
    const targetPath = writeLocalExtensionFile(this.paths.extensionsDir, rawSlug, code);
    const extensions = await this.reload({ probeMcp: false });
    return { path: targetPath, extensions };
  }

  async toggleExtension(id: string, enabled: boolean): Promise<readonly ManagedExtensionInfo[]> {
    if (id.startsWith("mcp:")) {
      setMcpServerEnabled(this.paths, this.configStore, id.slice(4), enabled);
      return this.reload();
    }
    if (basename(id) === LOCKED_EXTENSION_NAME) {
      throw new Error("核心安全边界扩展不可停用。");
    }
    const settings = this.configStore.readPiSettings();
    const disabled = new Set(settings.disabledPackages ?? []);
    // An extension file under `~/.jinn/extensions` is switched by its own entry; it is never a package.
    const isLocalFile = settings.extensions.includes(id) || id.startsWith(`${this.paths.extensionsDir}/`);
    const packages = new Set(settings.packages);
    if (enabled) {
      disabled.delete(id);
      disabled.delete(basename(id));
      if (!isLocalFile && !this.getBuiltinPackagePaths().includes(id) && !configuredIds(settings).includes(id)) {
        packages.add(id);
      }
    } else {
      disabled.add(id);
    }
    this.configStore.writePiSettings({
      ...settings,
      packages: Array.from(packages),
      disabledPackages: Array.from(disabled),
    });
    return this.reload();
  }

  addPackage(packageSource: string): Promise<readonly ManagedExtensionInfo[]> {
    return addPackageToConfig(this.operationDeps(), packageSource);
  }

  /**
   * Takes a package out of the configuration — the way to drop an entry whose install keeps failing.
   * The files on disk are not touched, so re-adding the same source brings it back.
   */
  removePackage(id: string): Promise<readonly ManagedExtensionInfo[]> {
    if (id.startsWith("mcp:")) return this.removeMcpServer(id.slice(4));
    return removePackageFromConfig(this.operationDeps(), id);
  }

  async upsertMcpServer(serverId: string, config: McpServerEntryConfig): Promise<readonly ManagedExtensionInfo[]> {
    upsertMcpServerEntry(this.paths, serverId, config);
    // Asked right away whether it answers: a service that was just added should not sit as "待检测".
    return this.reload({ probeMcp: true });
  }

  async removeMcpServer(rawServerId: string): Promise<readonly ManagedExtensionInfo[]> {
    removeMcpServerEntry(this.paths, this.configStore, rawServerId);
    return this.reload();
  }

  /** Which configured npm/Git packages the package manager says have a newer version. */
  checkPluginUpdates(): Promise<PluginUpdateCheck> {
    return checkUpdates(this.operationDeps());
  }

  /** Updates one package, or every configured one, then reloads so the new code is what runs. */
  updatePlugins(id?: string): Promise<PluginOperationResult> {
    return updateConfiguredPlugins(this.operationDeps(), id);
  }

  /** Uninstalls an npm/Git package: its files go, then its configuration entry. */
  uninstallPackage(id: string): Promise<PluginOperationResult> {
    return uninstallPackageFromDisk(this.operationDeps(), id);
  }

  /** Deletes one local extension file, then reloads so its tools are gone. */
  deleteLocalExtension(id: string): Promise<PluginOperationResult> {
    return deleteLocalFile(this.operationDeps(), id);
  }

  /** The file a local extension lives in, checked to be inside `~/.jinn/extensions`. */
  localExtensionPath(id: string): string {
    return localPathOf(this.operationDeps(), id);
  }

  /** What the plugin operations need from the manager: where things live, what is loaded, how to reload. */
  private operationDeps(): PluginOperationDeps {
    return {
      paths: this.paths,
      configStore: this.configStore,
      builtinPackagesDir: this.builtinPackagesDir,
      cachedExtensions: this.cachedExtensions,
      reload: (options) => this.reload(options),
    };
  }
}

/**
 * Where the resolved packages live on disk. A package directory becomes a session's package source
 * (a local path, which needs no install); a single configured file is handed over as an extension file.
 * `rootBySource` maps each configured source to its directory, or to the file's directory, so the
 * listing can tell which loaded code belongs to which entry.
 */
function collectPackageLocations(resolved: ResolvedPaths): {
  readonly packageRoots: readonly string[];
  readonly fileSources: readonly string[];
  readonly rootBySource: ReadonlyMap<string, string>;
} {
  const packageRoots = new Set<string>();
  const fileSources = new Set<string>();
  const rootBySource = new Map<string, string>();
  const recordResource = (
    resource: ResolvedPaths["extensions"][number],
    allowFileSource: boolean,
  ): void => {
    const root = resource.metadata.packageRoot;
    if (resource.enabled && resource.metadata.origin === "package") {
      if (root) packageRoots.add(root);
      else if (allowFileSource) fileSources.add(resource.path);
    }
    if (resource.metadata.origin === "package" && resource.metadata.source) {
      rootBySource.set(resource.metadata.source, root ?? dirname(resource.path));
    }
  };
  for (const resource of resolved.extensions) recordResource(resource, true);
  for (const resource of resolved.skills ?? []) recordResource(resource, false);
  return { packageRoots: Array.from(packageRoots), fileSources: Array.from(fileSources), rootBySource };
}

/** `Extension` is re-exported for callers that describe loaded extensions without importing Pi's types. */
export type { Extension };
