import type { ConfigStore, McpServerEntryConfig } from "../storage/configStore";
import type { JinnPaths } from "../storage/paths";
import { readLegacyMcpServers, readPiMcpJson, writeLegacyMcpServers, writePiMcpJson } from "./mcpConfigLoader";

/**
 * CRUD over the three MCP config sources, in priority order:
 *   1. Pi's native `~/.jinn/pi/mcp.json`
 *   2. `~/.jinn/pi/settings.json` (`mcpServers`)
 *   3. Reused v1 `userData/mcpServers.json`
 * Only config writing lives here; callers reload the ExtensionManager themselves.
 */

export function setMcpServerEnabled(
  paths: JinnPaths,
  configStore: ConfigStore,
  serverId: string,
  enabled: boolean,
): void {
  const settings = configStore.readPiSettings();
  const nativeMcp = readPiMcpJson(paths.piMcpFile);
  if (nativeMcp[serverId]) {
    nativeMcp[serverId] = { ...nativeMcp[serverId], enabled };
    writePiMcpJson(paths.piMcpFile, nativeMcp);
    return;
  }
  const existing = settings.mcpServers[serverId];
  if (existing) {
    configStore.writePiSettings({
      ...settings,
      mcpServers: {
        ...settings.mcpServers,
        [serverId]: { ...existing, enabled },
      },
    });
    return;
  }
  const legacyServers = readLegacyMcpServers(paths.mcpServersFile);
  if (legacyServers.some((s) => s.id === serverId)) {
    writeLegacyMcpServers(
      paths.mcpServersFile,
      legacyServers.map((s) => (s.id === serverId ? { ...s, enabled } : s)),
    );
    return;
  }
  throw new Error(`未找到 MCP 服务 '${serverId}'。`);
}

export function upsertMcpServerEntry(paths: JinnPaths, serverId: string, config: McpServerEntryConfig): void {
  const id = serverId.trim();
  if (!id) throw new Error("MCP 服务标识不能为空。");
  const nativeMcp = readPiMcpJson(paths.piMcpFile);
  nativeMcp[id] = config;
  writePiMcpJson(paths.piMcpFile, nativeMcp);
}

export function removeMcpServerEntry(paths: JinnPaths, configStore: ConfigStore, rawServerId: string): void {
  const serverId = rawServerId.startsWith("mcp:") ? rawServerId.slice("mcp:".length) : rawServerId;
  const nativeMcp = readPiMcpJson(paths.piMcpFile);
  if (serverId in nativeMcp) {
    delete nativeMcp[serverId];
    writePiMcpJson(paths.piMcpFile, nativeMcp);
  }
  const settings = configStore.readPiSettings();
  if (serverId in settings.mcpServers) {
    const next = { ...settings.mcpServers };
    delete next[serverId];
    configStore.writePiSettings({ ...settings, mcpServers: next });
  }
  const legacy = readLegacyMcpServers(paths.mcpServersFile);
  if (legacy.some((s) => s.id === serverId || s.name === serverId)) {
    writeLegacyMcpServers(
      paths.mcpServersFile,
      legacy.filter((s) => s.id !== serverId && s.name !== serverId),
    );
  }
}
