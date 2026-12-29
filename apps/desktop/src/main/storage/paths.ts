import { homedir } from "node:os";
import { join } from "node:path";

export interface JinnPaths {
  readonly homeDir: string;
  readonly cacheDir: string;
  readonly configFile: string;
  readonly partnersFile: string;
  readonly partnersDir: string;
  readonly piAgentDir: string;
  readonly piSettingsFile: string;
  readonly piMcpFile: string;
  /** Channels the inbox page keeps knowing about after their package is switched off. */
  readonly inboxSourcesFile: string;
  readonly mainMemoryFile: string;
  readonly memoryDir: string;
  readonly skillsDir: string;
  readonly appsDir: string;
  readonly extensionsDir: string;
  readonly sessionsDir: string;
  readonly blobsDir: string;
  readonly userDataDir: string;
  readonly databaseFile: string;
  readonly secretsFile: string;
  /** Reused Jinn v1 canonical paths under userData (zero re-entry, zero legacy DB mutation). */
  readonly vaultDir: string;
  readonly wrappedDekFile: string;
  readonly providerStoreFile: string;
  readonly providersFile: string;
  readonly enabledModelsFile: string;
  readonly modelCatalogFile: string;
  readonly browserIdentitiesFile: string;
  readonly mcpServersFile: string;
  readonly recentDirsFile: string;
  /** Named groups of local directories a conversation can be bound to. */
  readonly workspacesFile: string;
  /** Task-level browser delegations, by conversation and site. */
  readonly browserMandatesFile: string;
}

export function resolveJinnPaths(options?: {
  readonly homeDir?: string;
  readonly userDataDir?: string;
  readonly cacheDir?: string;
  readonly platform?: NodeJS.Platform;
}): JinnPaths {
  const homeDir = options?.homeDir ?? join(homedir(), ".jinn");
  const userDataDir = options?.userDataDir ?? join(homeDir, "runtime-data");
  const platform = options?.platform ?? process.platform;
  const cacheDir =
    options?.cacheDir ??
    (platform === "darwin"
      ? join(homedir(), "Library", "Caches", "Jinn")
      : join(userDataDir, "cache"));
  const vaultDir = join(userDataDir, "jinn", "vault");

  return {
    homeDir,
    cacheDir,
    configFile: join(homeDir, "config.json"),
    partnersFile: join(homeDir, "partners.json"),
    partnersDir: join(homeDir, "partners"),
    piAgentDir: join(homeDir, "pi"),
    piSettingsFile: join(homeDir, "pi", "settings.json"),
    piMcpFile: join(homeDir, "pi", "mcp.json"),
    inboxSourcesFile: join(homeDir, "inbox-sources.json"),
    mainMemoryFile: join(homeDir, "MEMORY.md"),
    memoryDir: join(homeDir, "memory"),
    skillsDir: join(homeDir, "skills"),
    appsDir: join(homeDir, "apps"),
    extensionsDir: join(homeDir, "extensions"),
    sessionsDir: join(homeDir, "sessions"),
    blobsDir: join(homeDir, "blobs"),
    userDataDir,
    databaseFile: join(userDataDir, "jinn-v2.sqlite"),
    secretsFile: join(vaultDir, "secrets.enc"),
    vaultDir,
    wrappedDekFile: join(vaultDir, "dek.wrapped"),
    providerStoreFile: join(vaultDir, "provider-store.enc"),
    providersFile: join(userDataDir, "providers.json"),
    enabledModelsFile: join(userDataDir, "enabled-models.json"),
    modelCatalogFile: join(userDataDir, "provider-model-catalog.json"),
    browserIdentitiesFile: join(userDataDir, "jinn", "browser-identities.json"),
    mcpServersFile: join(userDataDir, "mcpServers.json"),
    recentDirsFile: join(userDataDir, "recent-dirs.json"),
    workspacesFile: join(homeDir, "workspaces.json"),
    browserMandatesFile: join(homeDir, "browser-mandates.json"),
  };
}

/**
 * Single source of truth for runtime files owned under `userDataDir` that must travel together
 * during one-time legacy directory migration. Vault files are migrated as one indivisible group
 * so `dek.wrapped` and encrypted stores can never be mixed across directories.
 */
export const USER_DATA_MIGRATION_MANIFEST = {
  databaseFile: "jinn-v2.sqlite",
  databaseSidecars: ["-wal", "-shm"] as const,
  vaultDir: join("jinn", "vault"),
  configFiles: [
    "providers.json",
    "enabled-models.json",
    "provider-model-catalog.json",
    "mcpServers.json",
    "recent-dirs.json",
    join("jinn", "browser-identities.json"),
  ] as const,
} as const;
