import { McpClient, StreamableHttpTransport } from "@earendil-works/pi-mcp";
import type { RuntimeMcpClient, RuntimeMcpTool } from "../../../../../packages/host-sdk/src/runtimeExtension";
import type { ConfigStore } from "../storage/configStore";
import type { JinnPaths } from "../storage/paths";
import type { KeychainVault } from "../storage/vault";
import type { OAuthLoopbackService } from "../storage/oauthLoopbackService";
import { collectConfiguredMcpEntries } from "./mcpConfigLoader";
import { resolveMcpServerConfigs } from "./mcpSecrets";

const CONNECT_TIMEOUT_MS = 10_000;
const REQUEST_TIMEOUT_MS = 20_000;
/** Hard ceiling for any single call, even one that asked for a longer wait window. */
const MAX_REQUEST_TIMEOUT_MS = 120_000;

/**
 * A deliberately stateless broker: each list/call opens one configured HTTP MCP server,
 * performs one bounded operation, and closes it. Extensions supply only the configured id.
 */
export class ConfiguredMcpBroker implements RuntimeMcpClient {
  constructor(
    private readonly paths: JinnPaths,
    private readonly configStore: ConfigStore,
    private readonly vault: KeychainVault,
    private readonly oauth: OAuthLoopbackService,
    private readonly fetchImpl: typeof fetch = globalThis.fetch.bind(globalThis),
  ) {}

  private async withClient<T>(
    serverId: string,
    signal: AbortSignal | undefined,
    operation: (client: McpClient) => Promise<T>,
  ): Promise<T> {
    if (!/^[a-zA-Z0-9._-]{1,100}$/u.test(serverId)) throw new Error("MCP server id 无效。");
    signal?.throwIfAborted();
    const entry = collectConfiguredMcpEntries(this.paths, this.configStore).find((item) => item.id === serverId);
    if (!entry || entry.config.enabled !== true) throw new Error(`MCP server「${serverId}」不存在或未启用。`);
    if (!entry.config.url) throw new Error("Runtime MCP Broker 当前只允许已配置的 HTTP MCP 服务；不会启动任意本地命令。");
    const [resolved] = await resolveMcpServerConfigs(
      { [entry.id]: entry.config },
      this.vault,
      (slotKey) => this.oauth.getValidAccessToken(slotKey),
    );
    if (!resolved) throw new Error("MCP 服务凭据解析失败。");
    const client = new McpClient({
      name: "jinn-runtime-broker",
      version: "2.0.0",
      connectTimeoutMs: CONNECT_TIMEOUT_MS,
      requestTimeoutMs: REQUEST_TIMEOUT_MS,
    });
    try {
      const transport = new StreamableHttpTransport({
        url: entry.config.url,
        headers: { ...resolved.headers },
        fetch: this.fetchImpl,
        openGetStream: false,
      });
      await client.connect(transport);
      signal?.throwIfAborted();
      return await operation(client);
    } finally {
      await client.close().catch(() => undefined);
    }
  }

  async listTools(serverId: string, signal?: AbortSignal): Promise<readonly RuntimeMcpTool[]> {
    return this.withClient(serverId, signal, async (client) => {
      const tools = await client.listTools({ signal, timeoutMs: REQUEST_TIMEOUT_MS });
      return tools.map((tool) => ({
        name: tool.name,
        ...(tool.description ? { description: tool.description } : {}),
        ...(tool.inputSchema ? { inputSchema: tool.inputSchema as Readonly<Record<string, unknown>> } : {}),
      }));
    });
  }

  async callTool(
    serverId: string,
    toolName: string,
    args: Readonly<Record<string, unknown>>,
    signal?: AbortSignal,
    options?: { readonly timeoutMs?: number },
  ): Promise<unknown> {
    if (!toolName.trim() || toolName.length > 160) throw new Error("MCP tool name 无效。");
    // A tool that legitimately holds the connection (a bounded wait) names its own window; the
    // broker keeps a hard ceiling so nothing can pin the client forever.
    const timeoutMs = Math.min(
      Math.max(options?.timeoutMs ?? REQUEST_TIMEOUT_MS, 1_000),
      MAX_REQUEST_TIMEOUT_MS,
    );
    return this.withClient(serverId, signal, async (client) => {
      const result = await client.callTool(toolName, { ...args }, { signal, timeoutMs });
      return result;
    });
  }
}
