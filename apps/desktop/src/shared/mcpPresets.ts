import type { McpExposureMode, McpServerTrust } from "./domain";

/** One MCP server as the settings page edits it. */
export interface McpServerView {
  readonly id: string;
  readonly config: McpServerInput;
}

export interface McpServerInput {
  readonly command?: string;
  readonly args?: readonly string[];
  readonly url?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly headers?: Readonly<Record<string, string>>;
  /** Where a local (stdio) server may write beyond temporary directories; nothing else, unless listed. */
  readonly writableRoots?: readonly string[];
  /** How this server's tools are exposed to the model (defaults to `deferred` when omitted). */
  readonly exposure?: McpExposureMode;
  /** Short service description used by `tool_search` namespace indexing. */
  readonly description?: string;
  /** Optional per-tool exposure overrides keyed by raw MCP tool name. */
  readonly toolExposure?: Readonly<Record<string, McpExposureMode>>;
  /** `standard`: regular calls run unasked; irreversibly outward calls still ask. `strict`: every non-read-only call asks. */
  readonly trust?: McpServerTrust;
  readonly enabled: boolean;
}

/**
 * Well-known services as ready-made MCP configurations — data only: the host starts
 * whatever is configured the standard way and knows nothing about any of these services.
 * The key goes to the Keychain and the configuration keeps only a `keychain:` reference.
 */
export interface McpPreset {
  readonly id: string;
  readonly name: string;
  readonly summary: string;
  readonly transport: "remote" | "local";
  readonly url?: string;
  readonly command?: string;
  readonly args?: readonly string[];
  /** Where the service's key is read from, with the reference to the Keychain entry in place of the key. */
  readonly keyTarget: { readonly kind: "header" | "env"; readonly name: string; readonly template: string };
  /** What the service needs besides the key, if anything. */
  readonly note: string;
}

export const MCP_PRESETS: readonly McpPreset[] = [
  {
    id: "tavily",
    name: "Tavily 搜索",
    summary: "网页搜索与网页读取，需要 API Key",
    transport: "remote",
    url: "https://mcp.tavily.com/mcp/",
    keyTarget: { kind: "header", name: "Authorization", template: "Bearer {key}" },
    note: "在 tavily.com 免费注册获取 API Key。",
  },
  {
    id: "exa",
    name: "Exa 搜索",
    summary: "语义网页搜索，需要 API Key",
    transport: "remote",
    url: "https://mcp.exa.ai/mcp",
    keyTarget: { kind: "header", name: "x-api-key", template: "{key}" },
    note: "在 dashboard.exa.ai 获取 API Key。",
  },
  {
    id: "brave",
    name: "Brave 搜索",
    summary: "Brave 网页搜索，需要订阅 API Key，本机运行",
    transport: "local",
    command: "npx",
    args: ["-y", "@brave/brave-search-mcp-server"],
    keyTarget: { kind: "env", name: "BRAVE_API_KEY", template: "{key}" },
    note: "在 api-dashboard.search.brave.com 获取 API Key；首次启动需要联网下载。",
  },
  {
    id: "firecrawl",
    name: "Firecrawl 网页抓取",
    summary: "网页正文提取与整站抓取，适合竞品与线索调研",
    transport: "local",
    command: "npx",
    args: ["-y", "firecrawl-mcp"],
    keyTarget: { kind: "env", name: "FIRECRAWL_API_KEY", template: "{key}" },
    note: "在 firecrawl.dev 获取 API Key；首次启动需要联网下载。",
  },
  {
    id: "stripe",
    name: "Stripe 支付与订阅",
    summary: "查询收款、订阅状态、客户与退款记录",
    transport: "remote",
    url: "https://mcp.stripe.com",
    keyTarget: { kind: "header", name: "Authorization", template: "Bearer {key}" },
    note: "在 Stripe Dashboard 创建受限业务 API Key（rk_live_… 或 sk_test_…）。",
  },
  {
    id: "notion",
    name: "Notion 知识库与 CRM",
    summary: "读写 Notion 页面与数据库，沉淀客户与运营档案",
    transport: "local",
    command: "npx",
    args: ["-y", "@notionhq/notion-mcp-server"],
    keyTarget: { kind: "env", name: "NOTION_TOKEN", template: "{key}" },
    note: "在 notion.so/my-integrations 创建内部 Integration 并授权目标页面。",
  },
  {
    id: "github",
    name: "GitHub 仓库与 Issue",
    summary: "检索代码仓、Issue 与 PR 动态",
    transport: "remote",
    url: "https://api.githubcopilot.com/mcp/",
    keyTarget: { kind: "header", name: "Authorization", template: "Bearer {key}" },
    note: "在 GitHub Settings → Developer settings 生成 Personal Access Token。",
  },
];

/** The Keychain entry a preset's key is kept under, so two services never share one. */
export function presetSecretName(presetId: string): string {
  return `mcp:${presetId}:key`;
}

/** How an MCP server appears in the one extension list: the plugin id of that server. */
export function mcpExtensionId(serverId: string): string {
  return `mcp:${serverId}`;
}

/**
 * The name of a Keychain entry, as the dialog shows it. Presets use `mcp:<service>:key`, so a colon
 * is part of the normal spelling; the vault keys entries by this exact string.
 */
export const MCP_SECRET_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._:-]*$/u;
