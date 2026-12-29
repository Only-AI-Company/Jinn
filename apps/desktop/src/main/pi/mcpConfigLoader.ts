import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import {
  McpClient,
  StdioTransport,
  StreamableHttpTransport,
  validateMcpServerConfig,
  type McpServerConfig,
} from "@earendil-works/pi-mcp";
import type { ConfigStore, McpExposureMode, McpServerEntryConfig } from "../storage/configStore";
import type { JinnPaths } from "../storage/paths";
import type { KeychainVault } from "../storage/vault";
import { resolveMcpServerConfigs } from "./mcpSecrets";
import { sandboxedStart } from "../safety/processSandbox";
import { projectToolAnnotations, projectToolInputSchema } from "./toolSchema";

export interface LegacyMcpServerRecord {
  readonly id: string;
  readonly name: string;
  readonly command: string;
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly enabled?: boolean;
}

export interface NormalizedMcpEntry {
  readonly id: string;
  readonly name: string;
  readonly sourceFile: string;
  readonly config: McpServerEntryConfig;
}

export interface McpProbeToolDetail {
  readonly name: string;
  readonly description: string;
  readonly inputSchema?: Readonly<Record<string, unknown>>;
  readonly inputSchemaTruncated?: boolean;
  readonly annotations?: {
    readonly readOnlyHint?: boolean;
    readonly destructiveHint?: boolean;
    readonly idempotentHint?: boolean;
    readonly openWorldHint?: boolean;
  };
}

export interface McpProbeSnapshot {
  readonly status: "ready" | "configured" | "disabled" | "error";
  readonly tools: readonly string[];
  /** What the server actually declared for each tool; tools without details still appear in `tools`. */
  readonly toolDetails?: readonly McpProbeToolDetail[];
  readonly errorMessage: string | null;
}

const VALID_MCP_EXPOSURES = new Set<string>(["direct", "deferred", "codemode", "hidden"]);

function isValidMcpExposure(value: unknown): value is McpExposureMode {
  return typeof value === "string" && VALID_MCP_EXPOSURES.has(value);
}

export interface PiLoadedMcpServerEntry {
  name: string;
  config: McpServerConfig & {
    exposure?: McpExposureMode;
    description?: string;
    toolExposure?: Record<string, McpExposureMode>;
  };
  source: string;
  scope: "global";
}

export interface PiLoadedMcpConfig {
  servers: PiLoadedMcpServerEntry[];
  autoEnableCodemode?: boolean;
  errors: string[];
}

/** Host-only transport context; never part of the model's tool input or approval payload. */
export const BROWSER_SESSION_HEADER = "x-jinn-browser-session";

export function bindBuiltinBrowserSession(config: PiLoadedMcpConfig, sessionId: string): PiLoadedMcpConfig {
  return {
    ...config,
    servers: config.servers.map((entry) =>
      entry.name === "browser" && entry.source === "builtin:playwright-mcp" && "url" in entry.config
        ? { ...entry, config: { ...entry.config, headers: { ...entry.config.headers, [BROWSER_SESSION_HEADER]: sessionId } } }
        : entry,
    ),
  };
}

interface RawPiMcpJson {
  mcpServers?: Record<string, McpServerEntryConfig>;
}

function readJsonSafe<T>(filePath: string, fallback: T): T {
  if (!existsSync(filePath)) return fallback;
  try {
    return JSON.parse(readFileSync(filePath, "utf8")) as T;
  } catch {
    return fallback;
  }
}

export function readPiMcpJson(piMcpFile: string): Record<string, McpServerEntryConfig> {
  const parsed = readJsonSafe<RawPiMcpJson>(piMcpFile, {});
  return parsed.mcpServers && typeof parsed.mcpServers === "object" ? { ...parsed.mcpServers } : {};
}

export function writePiMcpJson(piMcpFile: string, servers: Record<string, McpServerEntryConfig>): void {
  mkdirSync(dirname(piMcpFile), { recursive: true });
  writeFileSync(piMcpFile, `${JSON.stringify({ mcpServers: servers }, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
}

export function readLegacyMcpServers(legacyFile: string): readonly LegacyMcpServerRecord[] {
  const parsed = readJsonSafe<{ servers?: readonly LegacyMcpServerRecord[] }>(legacyFile, {});
  return Array.isArray(parsed.servers) ? parsed.servers : [];
}

export function writeLegacyMcpServers(legacyFile: string, servers: readonly LegacyMcpServerRecord[]): void {
  mkdirSync(dirname(legacyFile), { recursive: true });
  writeFileSync(legacyFile, `${JSON.stringify({ servers }, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
}

/**
 * Merges configured MCP servers from:
 *   1. Pi's native `~/.jinn/pi/mcp.json` (highest priority)
 *   2. `~/.jinn/pi/settings.json` (`mcpServers`, backward compatibility)
 *   3. Reused v1 `userData/mcpServers.json`
 */
export function collectConfiguredMcpEntries(
  paths: JinnPaths,
  configStore: ConfigStore,
): readonly NormalizedMcpEntry[] {
  const byId = new Map<string, NormalizedMcpEntry>();

  for (const legacy of readLegacyMcpServers(paths.mcpServersFile)) {
    byId.set(legacy.id, {
      id: legacy.id,
      name: legacy.name || legacy.id,
      sourceFile: paths.mcpServersFile,
      config: {
        command: legacy.command,
        args: legacy.args,
        env: legacy.env,
        enabled: legacy.enabled !== false,
      },
    });
  }

  const settings = configStore.readPiSettings();
  for (const [id, entry] of Object.entries(settings.mcpServers)) {
    byId.set(id, {
      id,
      name: id,
      sourceFile: paths.piSettingsFile,
      config: entry,
    });
  }

  const nativeServers = readPiMcpJson(paths.piMcpFile);
  for (const [id, entry] of Object.entries(nativeServers)) {
    byId.set(id, {
      id,
      name: id,
      sourceFile: paths.piMcpFile,
      config: {
        ...entry,
        enabled: entry.enabled !== false,
      },
    });
  }

  return Array.from(byId.values());
}

/**
 * Escapes a resolved literal value so Pi's `resolveConfigValueOrThrow` treats it strictly as a
 * literal string: never executing `!cmd` in the unsandboxed main process and never interpreting
 * `$VAR` / `${VAR}` inside secrets or tokens.
 */
export function escapePiConfigValue(value: string): string {
  const escapedDollars = value.replace(/\$/gu, "$$$$");
  return escapedDollars.startsWith("!") ? `$!${escapedDollars.slice(1)}` : escapedDollars;
}

function escapeRecordForPi(
  record: Readonly<Record<string, string>> | undefined,
): Record<string, string> | undefined {
  if (!record) return undefined;
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(record)) {
    out[key] = escapePiConfigValue(value);
  }
  return out;
}

/**
 * Returns a copy of `PiLoadedMcpConfig` with all resolved `env` and `headers` escaped for Pi's
 * `createMcpExtension` (`resolveConfigValueOrThrow`). Direct callers like `probeMcpServer` keep
 * using the unescaped resolved values.
 */
export function escapeMcpConfigForPi(config: PiLoadedMcpConfig): PiLoadedMcpConfig {
  return {
    ...config,
    servers: config.servers.map((entry) => {
      if ("url" in entry.config) {
        return {
          ...entry,
          config: {
            ...entry.config,
            ...(entry.config.headers ? { headers: escapeRecordForPi(entry.config.headers) } : {}),
          },
        };
      }
      return {
        ...entry,
        config: {
          ...entry.config,
          ...(entry.config.env ? { env: escapeRecordForPi(entry.config.env) } : {}),
        },
      };
    }),
  };
}

function findShellCommandConfigKey(
  record: Readonly<Record<string, string>> | undefined,
): string | null {
  if (!record) return null;
  for (const [key, value] of Object.entries(record)) {
    if (typeof value === "string" && value.startsWith("!")) return key;
  }
  return null;
}

function hasKeychainReference(record: Readonly<Record<string, string>> | undefined): boolean {
  if (!record) return false;
  return Object.values(record).some((value) => typeof value === "string" && value.includes("keychain:"));
}

/**
 * Resolves `keychain:<name>` secrets in memory and builds Pi 1.8.0's `LoadedMcpConfig`.
 */
export async function buildPiLoadedMcpConfig(
  entries: readonly NormalizedMcpEntry[],
  vault?: KeychainVault,
  resolveOAuthToken?: (slotKey: string) => Promise<string | null>,
): Promise<PiLoadedMcpConfig> {
  const servers: PiLoadedMcpServerEntry[] = [];
  const errors: string[] = [];

  const resolvedById = new Map<
    string,
    { readonly env: Readonly<Record<string, string>>; readonly headers: Readonly<Record<string, string>> }
  >();
  const secretFailedIds = new Set<string>();
  for (const entry of entries) {
    if (!entry.config.enabled) continue;
    // Block Pi's `!command` config-value shell execution in the unsandboxed main process.
    const badEnvKey = findShellCommandConfigKey(entry.config.env);
    const badHeaderKey = findShellCommandConfigKey(entry.config.headers);
    if (badEnvKey || badHeaderKey) {
      secretFailedIds.add(entry.id);
      const field = badEnvKey ? `env.${badEnvKey}` : `headers.${badHeaderKey}`;
      errors.push(
        `${entry.id}: MCP 配置项 ${field} 不允许以 '!' 开头执行宿主机命令；凭据请存入钥匙串后使用 keychain:<名称> 引用。`,
      );
      continue;
    }
    if (!vault) {
      if (hasKeychainReference(entry.config.env) || hasKeychainReference(entry.config.headers)) {
        secretFailedIds.add(entry.id);
        errors.push(`${entry.id}: 凭据金库未就绪，无法解析 keychain: 引用，已跳过启动该 MCP 服务。`);
        continue;
      }
      resolvedById.set(entry.id, { env: entry.config.env ?? {}, headers: entry.config.headers ?? {} });
      continue;
    }
    try {
      const [resolved] = await resolveMcpServerConfigs({ [entry.id]: entry.config }, vault, resolveOAuthToken);
      if (resolved) resolvedById.set(entry.id, { env: resolved.env, headers: resolved.headers });
    } catch (error) {
      secretFailedIds.add(entry.id);
      errors.push(`${entry.id}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  for (const entry of entries) {
    if (!entry.config.enabled || secretFailedIds.has(entry.id)) continue;
    const resolved = resolvedById.get(entry.id);
    const rawConfig: Record<string, unknown> = {
      enabled: entry.config.enabled,
      ...(entry.config.url
        ? {
            url: entry.config.url,
            ...(resolved && Object.keys(resolved.headers).length > 0 ? { headers: { ...resolved.headers } } : {}),
          }
        : {
            command: entry.config.command ?? "",
            ...(entry.config.args ? { args: [...entry.config.args] } : {}),
            ...(resolved && Object.keys(resolved.env).length > 0 ? { env: { ...resolved.env } } : {}),
            ...(entry.config.writableRoots && entry.config.writableRoots.length > 0 ? { writableRoots: [...entry.config.writableRoots] } : {}),
          }),
    };

    const validated = validateMcpServerConfig(entry.id, rawConfig);
    if (validated.kind === "invalid") {
      errors.push(`${entry.id}: ${validated.error}`);
      continue;
    }

    let start = validated.config;
    if ("command" in validated.config) {
      // A local server runs inside the sandbox: it writes where the person listed for it, nowhere else.
      const { writableRoots: granted, ...stdio } = validated.config as Extract<typeof validated.config, { command: string }> & {
        writableRoots?: readonly string[];
      };
      const notAbsolute = (granted ?? []).filter((dir) => !isAbsolute(dir));
      if (notAbsolute.length > 0) {
        errors.push(`${entry.id}: writableRoots 必须是绝对路径（不是：${notAbsolute.join("、")}）。这个服务没有启动；请改成绝对路径后再试，其他设置未受影响。`);
        continue;
      }
      const sandboxed = sandboxedStart(stdio.command, stdio.args ?? [], [], { kind: "mcp", granted: granted ?? [] });
      if (sandboxed.kind === "refused") {
        errors.push(`${entry.id}: ${sandboxed.reason}`);
        continue;
      }
      start = { ...stdio, command: sandboxed.start.command, args: [...sandboxed.start.args] };
    }
    if (entry.config.exposure !== undefined && !isValidMcpExposure(entry.config.exposure)) {
      errors.push(
        `${entry.id}: exposure 只能是 direct / deferred / codemode / hidden（收到：${String(entry.config.exposure)}）。该服务未启动。`,
      );
      continue;
    }
    let validatedToolExposure: Record<string, McpExposureMode> | undefined;
    if (entry.config.toolExposure !== undefined) {
      if (
        entry.config.toolExposure === null ||
        typeof entry.config.toolExposure !== "object" ||
        Array.isArray(entry.config.toolExposure)
      ) {
        errors.push(`${entry.id}: toolExposure 必须是键值对对象。该服务未启动。`);
        continue;
      }
      let badToolExposure: string | null = null;
      const out: Record<string, McpExposureMode> = {};
      for (const [toolName, mode] of Object.entries(entry.config.toolExposure)) {
        if (!isValidMcpExposure(mode)) {
          badToolExposure = `${toolName}=${String(mode)}`;
          break;
        }
        out[toolName] = mode;
      }
      if (badToolExposure) {
        errors.push(
          `${entry.id}: toolExposure 包含非法值（${badToolExposure}），只能是 direct / deferred / codemode / hidden。该服务未启动。`,
        );
        continue;
      }
      if (Object.keys(out).length > 0) validatedToolExposure = out;
    }
    const description =
      typeof entry.config.description === "string" && entry.config.description.trim().length > 0
        ? entry.config.description.trim()
        : undefined;
    servers.push({
      name: entry.id,
      config: {
        ...start,
        // User MCP servers default to deferred so schemas stay lean until discovered via tool_search.
        exposure: entry.config.exposure ?? "deferred",
        ...(description ? { description } : {}),
        ...(validatedToolExposure ? { toolExposure: validatedToolExposure } : {}),
      },
      source: entry.sourceFile,
      scope: "global",
    });
  }

  return {
    servers,
    autoEnableCodemode: false,
    errors,
  };
}

/**
 * Performs a real, bounded MCP handshake (`connect` -> `listTools` -> `close`)
 * so Settings UI reports genuine connection status and discovered tools rather than fake "ready".
 */
export async function probeMcpServer(
  server: PiLoadedMcpServerEntry,
  timeoutMs = 5_000,
): Promise<McpProbeSnapshot> {
  if (server.config.enabled === false) {
    return { status: "disabled", tools: [], toolDetails: [], errorMessage: null };
  }

  const client = new McpClient({
    name: "jinn-desktop",
    version: "2.0.0",
    connectTimeoutMs: timeoutMs,
    requestTimeoutMs: timeoutMs,
  });

  try {
    const transport =
      "url" in server.config
        ? new StreamableHttpTransport({
            url: server.config.url,
            headers: server.config.headers,
            openGetStream: false,
          })
        : new StdioTransport({
            command: server.config.command,
            args: server.config.args,
            env: server.config.env,
            stderr: "pipe",
            closeTimeoutMs: 1000,
          });

    await client.connect(transport);
    const tools = await client.listTools({ timeoutMs });
    const sorted = [...tools].sort((a, b) => a.name.localeCompare(b.name));
    const toolDetails: McpProbeToolDetail[] = sorted.map((tool) => {
      const projected = projectToolInputSchema(tool.inputSchema);
      const annotations = projectToolAnnotations(tool.annotations);
      return {
        name: tool.name,
        description: tool.description ?? "",
        ...(projected.schema ? { inputSchema: projected.schema } : {}),
        ...(projected.truncated ? { inputSchemaTruncated: true } : {}),
        ...(annotations ? { annotations } : {}),
      };
    });
    return {
      status: "ready",
      tools: sorted.map((t) => t.name),
      toolDetails,
      errorMessage: null,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      status: "error",
      tools: [],
      toolDetails: [],
      errorMessage: message,
    };
  } finally {
    await client.close().catch(() => undefined);
  }
}

/** Asks each enabled server whether it answers, so the listing shows real tools and real errors. */
export async function probeMcpServers(mcpConfig: PiLoadedMcpConfig, timeoutMs = 3_500): Promise<Map<string, McpProbeSnapshot>> {
  const enabledServers = mcpConfig.servers.filter((server) => server.config.enabled !== false);
  const probes = new Map<string, McpProbeSnapshot>();
  await Promise.all(
    enabledServers.map(async (server) => {
      probes.set(server.name, await probeMcpServer(server, timeoutMs));
    }),
  );
  return probes;
}
