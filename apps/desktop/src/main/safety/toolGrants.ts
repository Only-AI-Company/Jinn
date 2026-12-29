import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import type { ApprovedToolGrant, McpServerTrust } from "@shared/domain";
import type { ConfigStore } from "../storage/configStore";
import { collectConfiguredMcpEntries } from "../pi/mcpConfigLoader";

/**
 * Parses Pi's MCP tool naming (`mcp__<serverName>__<toolName>`) and returns `<serverName>`.
 */
export function extractMcpServerName(toolName: string): string | null {
  if (!toolName.startsWith("mcp__")) return null;
  const rest = toolName.slice("mcp__".length);
  const sepIdx = rest.indexOf("__");
  if (sepIdx <= 0) return null;
  return rest.slice(0, sepIdx);
}

function canonicalStringMap(raw: unknown): Readonly<Record<string, string>> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const entries = Object.entries(raw as Record<string, unknown>)
    .map(([k, v]) => [k, typeof v === "string" ? v : String(v ?? "")] as const)
    .sort(([a], [b]) => a.localeCompare(b));
  return Object.fromEntries(entries);
}

function hashServerDefinition(server: {
  readonly command?: unknown;
  readonly args?: unknown;
  readonly url?: unknown;
  readonly env?: unknown;
  readonly headers?: unknown;
  readonly writableRoots?: unknown;
  readonly cwd?: unknown;
}): string {
  const canonical = JSON.stringify({
    command: typeof server.command === "string" ? server.command : "",
    args: Array.isArray(server.args) ? server.args.map(String) : [],
    url: typeof server.url === "string" ? server.url : "",
    env: canonicalStringMap(server.env),
    headers: canonicalStringMap(server.headers),
    writableRoots: Array.isArray(server.writableRoots) ? server.writableRoots.map(String) : [],
    cwd: typeof server.cwd === "string" ? server.cwd : "",
  });
  return createHash("sha256").update(canonical).digest("hex").slice(0, 16);
}

/**
 * The server segment Pi puts in a tool name: everything except letters, digits and `_` becomes `_`
 * (`e6-crm` → `e6_crm`). A tool id therefore names a configured server only after this mapping.
 */
export function sanitizeMcpServerName(server: string): string {
  return server.replace(/[^A-Za-z0-9_]/g, "_");
}

interface ResolvedMcpServer {
  readonly id: string;
  readonly definition: Record<string, unknown>;
}

/** The configured server a tool's sanitized name points at, with the id the config actually uses. */
function pickServer<T>(
  entries: ReadonlyArray<readonly [string, T]>,
  toolServerName: string,
): { readonly id: string; readonly definition: T } | null {
  // A hand-edited config can hold a null/array entry; that names no server and must not be hashed.
  const usable = entries.filter(([, definition]) => typeof definition === "object" && definition !== null && !Array.isArray(definition));
  const exact = usable.find(([id]) => id === toolServerName);
  if (exact) return { id: exact[0], definition: exact[1] };
  const token = sanitizeMcpServerName(toolServerName);
  const matches = usable.filter(([id]) => sanitizeMcpServerName(id) === token);
  // Two configured servers mapping to one tool namespace is a configuration error; refuse to guess.
  return matches.length === 1 ? { id: matches[0]![0], definition: matches[0]![1] } : null;
}

function resolveMcpServer(
  mcpConfigPath: string,
  toolServerName: string,
  configStore?: ConfigStore,
): ResolvedMcpServer | null {
  if (mcpConfigPath && existsSync(mcpConfigPath)) {
    try {
      const raw = JSON.parse(readFileSync(mcpConfigPath, "utf8")) as {
        mcpServers?: Record<string, Record<string, unknown>>;
      };
      const found = pickServer(Object.entries(raw.mcpServers ?? {}), toolServerName);
      if (found) return found;
    } catch {
      return null;
    }
  }
  if (configStore) {
    try {
      const merged = collectConfiguredMcpEntries(configStore.getPaths(), configStore);
      const found = pickServer(
        merged.map((entry) => [entry.id, entry.config as unknown as Record<string, unknown>] as const),
        toolServerName,
      );
      if (found) return { id: found.id, definition: found.definition };
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Computes a deterministic signature of an MCP server's executable & credential-binding definition
 * (`command`, `args`, `url`, `env`, `headers`, `writableRoots`, `cwd`). Checks `mcpConfigPath`
 * first and falls back to all merged MCP config sources (`pi/settings.json`, `mcpServers.json`)
 * when `configStore` is supplied. Any change automatically invalidates prior "always allow" grants.
 */
export function computeMcpServerSignature(
  mcpConfigPath: string,
  serverName: string,
  configStore?: ConfigStore,
): string | null {
  const resolved = resolveMcpServer(mcpConfigPath, serverName, configStore);
  return resolved ? hashServerDefinition(resolved.definition) : null;
}

/**
 * The policy configured for the server a tool belongs to. A server that cannot be resolved — its
 * configuration is unreadable, or it was just removed — is `strict`: the host cannot treat as
 * trusted a service it cannot name. An absent or unrecognized value is `standard`, the product
 * default for a server the person added.
 */
export function resolveMcpServerTrust(
  mcpConfigPath: string,
  toolName: string,
  configStore?: ConfigStore,
): McpServerTrust {
  const serverToken = extractMcpServerName(toolName);
  if (!serverToken) return "strict";
  const resolved = resolveMcpServer(mcpConfigPath, serverToken, configStore);
  if (!resolved) return "strict";
  return resolved.definition.trust === "strict" ? "strict" : "standard";
}

/**
 * Tools observed to be destructive (an approval recorded `destructiveHint === true`). The
 * "always allow" grant path in `registerIpc.ts` calls `grantApprovedTool` with only the tool
 * name, so the destructive signal travels through this session-scoped registry (written by
 * `ApprovalService` from the approvals table) instead of changing that fixed IPC contract.
 */
const destructiveTools = new Set<string>();

export function markDestructiveTool(toolName: string): void {
  destructiveTools.add(toolName);
}

export function isMarkedDestructiveTool(toolName: string): boolean {
  return destructiveTools.has(toolName);
}

export function hasValidApprovedToolGrant(
  configStore: ConfigStore,
  mcpConfigPath: string,
  toolName: string,
): boolean {
  if (toolName.startsWith("mcp__browser__")) return false;
  const serverToken = extractMcpServerName(toolName);
  if (!serverToken) return false;
  const resolved = resolveMcpServer(mcpConfigPath, serverToken, configStore);
  if (!resolved) return false;
  const currentSig = hashServerDefinition(resolved.definition);
  const grants = configStore.getConfig().approvedToolGrants ?? [];
  return grants.some(
    (g) =>
      g.toolName === toolName &&
      g.serverSignature === currentSig &&
      // New grants name the configured id; grants written before that used the tool's own token.
      (g.serverName === resolved.id || g.serverName === serverToken),
  );
}

export function grantApprovedTool(
  configStore: ConfigStore,
  mcpConfigPath: string,
  toolName: string,
): ApprovedToolGrant | null {
  // Built-in browser actions use per-session site-category scope, never a persistent tool-level allowlist.
  if (toolName.startsWith("mcp__browser__")) return null;
  // A destructive tool never earns an "always allow" grant, no matter who asks.
  if (isMarkedDestructiveTool(toolName)) return null;
  const serverToken = extractMcpServerName(toolName);
  if (!serverToken) return null;
  const resolved = resolveMcpServer(mcpConfigPath, serverToken, configStore);
  if (!resolved) return null;

  const grant: ApprovedToolGrant = {
    toolName,
    serverName: resolved.id,
    serverSignature: hashServerDefinition(resolved.definition),
    grantedAt: new Date().toISOString(),
  };
  const existing = (configStore.getConfig().approvedToolGrants ?? []).filter(
    (g) => g.toolName !== toolName,
  );
  configStore.updateConfig({ approvedToolGrants: [...existing, grant] });
  return grant;
}

export function revokeApprovedTool(
  configStore: ConfigStore,
  toolName: string,
): readonly ApprovedToolGrant[] {
  const next = (configStore.getConfig().approvedToolGrants ?? []).filter(
    (g) => g.toolName !== toolName,
  );
  configStore.updateConfig({ approvedToolGrants: next });
  return next;
}

const ALLOWED_UI_CONFIG_KEYS = new Set<string>([
  "theme",
  "locale",
  "knowledgeRoots",
  "defaultWorkspacePath",
  "activeModel",
  "modelPolicy",
  "rhythmsEnabled",
  "maxConcurrentRhythms",
  "openAtLogin",
  "memoryTokenBudgetWarning",
  "budget",
  "mcpLoadoutNoticeAcknowledgedAt",
]);

/**
 * Whitelists renderer-editable `AppConfig` fields so `jinn:settings:updateConfig`
 * can never be used to tamper with security grants or internal schema fields.
 */
export function validateUiConfigPatch(patch: Readonly<Record<string, unknown>>): void {
  if ("knowledgeRoots" in patch && (!Array.isArray(patch.knowledgeRoots) || patch.knowledgeRoots.length > 16 || patch.knowledgeRoots.some(root => typeof root !== "string" || !root.startsWith("/") || /[\u0000-\u001f]/u.test(root)))) throw new Error("知识目录必须是最多 16 个绝对目录路径。");
  for (const key of Object.keys(patch)) {
    if (!ALLOWED_UI_CONFIG_KEYS.has(key)) {
      throw new Error(
        `已拒绝修改受保护的配置字段（${key}）。安全授权等敏感项请通过专用开关或设置入口操作；原配置未受影响。`,
      );
    }
  }
}
