import type { McpServerEntryConfig } from "../storage/configStore";
import type { KeychainVault } from "../storage/vault";

export interface ResolvedMcpServerConfig {
  readonly id: string;
  readonly command?: string;
  readonly args?: readonly string[];
  readonly url?: string;
  readonly env: Readonly<Record<string, string>>;
  readonly headers: Readonly<Record<string, string>>;
}

/**
 * Resolves `keychain:<name>` placeholders in MCP server env/headers at runtime in memory.
 * Plaintext secrets are never persisted back into `~/.jinn/pi/settings.json` or `mcp.json`.
 */
export async function resolveMcpServerConfigs(
  servers: Readonly<Record<string, McpServerEntryConfig>>,
  vault: KeychainVault,
  resolveOAuthToken?: (slotKey: string) => Promise<string | null>,
): Promise<readonly ResolvedMcpServerConfig[]> {
  const resolved: ResolvedMcpServerConfig[] = [];
  for (const [id, entry] of Object.entries(servers)) {
    if (!entry.enabled) continue;
    const env = await vault.resolveSecretRecord(entry.env);
    const resolvedHeaders = await vault.resolveSecretRecord(entry.headers);
    const headers: Record<string, string> = { ...resolvedHeaders };
    for (const [name, value] of Object.entries(headers)) {
      const match = /^Bearer\s+oauth:([a-zA-Z0-9._:-]{1,160})$/u.exec(value);
      if (!match) continue;
      if (!resolveOAuthToken) throw new Error(`MCP OAuth 凭据解析器未就绪：${id}.${name}`);
      const token = await resolveOAuthToken(match[1]!);
      if (!token) throw new Error(`MCP OAuth 凭据不存在：${id}.${name}`);
      headers[name] = `Bearer ${token}`;
    }
    resolved.push({
      id,
      command: entry.command,
      args: entry.args,
      url: entry.url,
      env,
      headers,
    });
  }
  return resolved;
}
