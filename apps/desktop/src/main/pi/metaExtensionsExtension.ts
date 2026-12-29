import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import { defineTool, type ExtensionAPI, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { cancellableBridge, type HostManagedExtensionInfo, type HostToolMetadata } from "@shared/hostBridge";
import type { McpServerEntryConfig } from "../storage/configStore";
import { hostOwnBridge } from "./hostOwnBridge";
import { projectToolAnnotations, projectToolInputSchema, projectToolNamespace } from "./toolSchema";

const SENSITIVE_KEY_PATTERN =
  /(?:^|[_-])(api[_-]?key|token|secret|password|passwd|pwd|private[_-]?key|access[_-]?key|auth(?:orization)?|cookie|credential|bearer|pat)(?:$|[_-])/i;

const KNOWN_PLAINTEXT_SECRET_VALUE_PATTERN =
  /(?:^|\s)(?:sk-[a-zA-Z0-9_-]{16,}|ghp_[a-zA-Z0-9]{20,}|gho_[a-zA-Z0-9]{20,}|github_pat_[a-zA-Z0-9_]{20,}|xox[baprs]-[a-zA-Z0-9-]{16,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|Bearer\s+(?!keychain:)[^\s]{12,})/i;

const KEYCHAIN_REFERENCE_VALUE_PATTERN =
  /^(?:(?:Bearer|Token|Basic)\s+)?keychain:[a-zA-Z0-9._:/-]+$/i;

/**
 * Validates `env` / `headers` records for `extensions_manage(action="upsert_mcp")`:
 * - Blocks `!command` host shell execution prefixes (matching `mcpConfigLoader.ts`).
 * - Blocks plaintext sensitive secrets on disk; requires `keychain:<name>` references.
 */
export function validateMcpConfigRecord(
  serverId: string,
  fieldName: "env" | "headers",
  record: Readonly<Record<string, string>> | undefined,
): string | null {
  if (!record) return null;
  for (const [key, rawValue] of Object.entries(record)) {
    const value = rawValue.trim();
    if (value.startsWith("!")) {
      return `已拒绝保存 MCP 服务「${serverId}」：配置项 ${fieldName}.${key} 不允许以 '!' 开头执行宿主机命令；凭据请存入钥匙串后使用 keychain:<名称> 引用。本次未修改配置。`;
    }
    const isSensitiveKey = SENSITIVE_KEY_PATTERN.test(key);
    const looksLikePlaintextSecret = KNOWN_PLAINTEXT_SECRET_VALUE_PATTERN.test(value);
    if ((isSensitiveKey && value.length > 0 && !KEYCHAIN_REFERENCE_VALUE_PATTERN.test(value)) || looksLikePlaintextSecret) {
      return `已拒绝将疑似明文密钥写入 MCP 配置（${fieldName}.${key}）。为遵守磁盘零明文红线，请先让用户将密钥存入系统钥匙串（或在「设置 → 插件」添加），再在 ${fieldName}.${key} 中填写 keychain:<名称> 引用（如 keychain:mcp:${serverId}:api-key）；本次未修改任何配置。`;
    }
  }
  return null;
}

export function validateMcpWritableRoots(serverId: string, roots: readonly string[] | undefined): string | null {
  if (!roots || roots.length === 0) return null;
  const invalid = roots.filter((dir) => !isAbsolute(dir));
  if (invalid.length > 0) {
    return `已拒绝保存 MCP 服务「${serverId}」：writableRoots 必须是绝对路径（收到：${invalid.join("、")}）。请改为绝对路径后重试；本次未修改配置。`;
  }
  return null;
}

/**
 * The tools that manage what the boss may call: listing extensions, MCP servers and skills;
 * switching, registering and removing them; writing a local extension. They are the host's own, not
 * a package's — nothing a package contributes decides what else may be loaded — and they use the
 * host's own bridge, since the `extensions` facet is granted to no extension.
 *
 * Given to boss sessions only; a worker is never given them (`WORKER_FORBIDDEN_TOOLS`). Each call
 * ends when the tool's abort signal fires, so Stop reaches work in flight.
 */

const EXTENSIONS_NAMESPACE = {
  name: "extensions",
  aliases: ["扩展", "插件", "mcp", "skill", "技能", "重载", "管理扩展"],
  description: "查看、启停、注册与热重载扩展、技能和 MCP 服务",
};

type ToolPolicy = (name: string) => boolean;

type OfferedSkills = () => readonly { name: string; filePath: string }[];

function visibleExtensions(rows: readonly HostManagedExtensionInfo[], allowed: ToolPolicy, skills?: OfferedSkills) {
  return rows.map(row => ({
    ...row,
    tools: row.enabled ? row.tools.filter(allowed) : [],
    skills: row.enabled ? row.skills.filter(name => !skills || skills().some(skill => skill.name === name)) : [],
  }));
}

const makeListTool = (pi?: ExtensionAPI, allowed: ToolPolicy = () => true, skills?: OfferedSkills) => defineTool({
  name: "extensions_list",
  exposure: "deferred",
  namespace: EXTENSIONS_NAMESPACE,
  label: "查看扩展与技能",
  description: "Inspect installed extensions/MCP, skills, partner runtimes or actual tool metadata by kind, query or exact id. Runtime entries include provider-neutral operations; use partner_list for configured partner identity, responsibilities, and granted tool scope. Use nextOffset and revision to continue a page; use native tool_search to activate deferred tools.",
  annotations: { readOnlyHint: true, openWorldHint: false },
  parameters: Type.Object({
    kind: Type.Optional(Type.Union([Type.Literal("extension"), Type.Literal("skill"), Type.Literal("runtime"), Type.Literal("tool")])),
    query: Type.Optional(Type.String()),
    id: Type.Optional(Type.String()),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 30 })),
    offset: Type.Optional(Type.Integer({ minimum: 0 })),
    revision: Type.Optional(Type.String()),
  }),
  async execute(_toolCallId, params, signal) {
    const whole = hostOwnBridge();
    const kind = params.kind ?? "extension";
    const result = (value: object, ok = true) => ({ content: [{ type: "text" as const, text: JSON.stringify({ kind, ...value }) }], details: { ok } });
    if (!whole) return result({ outcome: "source_error", message: "Extension discovery is available only inside Jinn." }, false);
    const bridge = signal ? cancellableBridge(whole, signal) : whole;
    try {
      const registered = new Set(pi?.getAllTools().filter(tool => tool.exposure !== "hidden" && allowed(tool.name)).map(tool => tool.name));
      const active = new Set(pi?.getActiveTools());
      const rows = kind === "extension" ? visibleExtensions(await bridge.extensions.list(), name => registered.has(name), skills)
        : kind === "skill" ? (await bridge.extensions.listSkills()).filter(row => !skills || skills().some(skill => skill.name === row.name && skill.filePath === row.path)).map(row => ({ ...row, id: row.path }))
        : kind === "runtime" ? (await bridge.partners.listRuntimes()).map(row => ({ ...row, id: row.id }))
        : (await bridge.extensions.listToolMetadata())
          .filter(row => registered.has(row.name) && row.exposure !== "hidden")
          .map(row => ({ ...row, id: row.name, registeredInSession: true, activeInSession: active.has(row.name) }));
      const query = params.query?.trim().toLowerCase();
      const filtered = rows.filter(row => !query || JSON.stringify(row).toLowerCase().includes(query)).sort((a,b) => a.id.localeCompare(b.id));
      if (params.id) {
        const item = rows.find(row => row.id === params.id);
        return item ? result({ outcome: "found", item }) : result({ outcome: "missing" }, false);
      }
      const revision = createHash("sha256").update(JSON.stringify(filtered)).digest("hex");
      const offset = params.offset ?? 0;
      if ((offset > 0 || params.revision) && params.revision !== revision) return result({ outcome: "revision_changed", revision }, false);
      const items = filtered.slice(offset, offset + (params.limit ?? 10));
      const next = offset + items.length;
      return result({ outcome: "ok", items, total: filtered.length, offset, revision, nextOffset: next < filtered.length ? next : null });
    } catch (error) {
      if (signal?.aborted) throw error;
      return result({ outcome: "source_error", message: "无法读取当前来源。请检查扩展状态后重试，本次查询没有修改配置。" }, false);
    }
  },
});

const listTool = makeListTool();

const makeManageTool = (allowed: ToolPolicy, skills?: OfferedSkills) => defineTool({
  name: "extensions_manage",
  exposure: "deferred",
  namespace: EXTENSIONS_NAMESPACE,
  label: "管理扩展与 MCP",
  description:
    "Enable, disable, register, remove, or reload Pi extensions and MCP servers. Supports npm/local packages, MCP stdio/HTTP config (env, headers with keychain:<name>, description, exposure, writableRoots), and hot-reload.",
  annotations: { readOnlyHint: false, openWorldHint: false },
  parameters: Type.Object({
    action: Type.Union([
      Type.Literal("toggle"),
      Type.Literal("add_package"),
      Type.Literal("upsert_mcp"),
      Type.Literal("remove_mcp"),
      Type.Literal("reload"),
    ]),
    id: Type.Optional(Type.String({ description: "Extension id or MCP serverId" })),
    enabled: Type.Optional(Type.Boolean({ description: "Target enabled state for toggle/upsert_mcp" })),
    packageSource: Type.Optional(Type.String({ description: "For add_package: npm:<pkg> or local package directory" })),
    command: Type.Optional(Type.String({ description: "For upsert_mcp (stdio): executable command" })),
    args: Type.Optional(Type.Array(Type.String({ description: "For upsert_mcp (stdio): command arguments" }))),
    url: Type.Optional(Type.String({ description: "For upsert_mcp (http/sse): server URL" })),
    env: Type.Optional(
      Type.Record(Type.String(), Type.String(), {
        description: "For upsert_mcp (stdio): environment variables. Use 'keychain:<name>' for secrets; plaintext secrets and '!' prefixes are rejected.",
      }),
    ),
    headers: Type.Optional(
      Type.Record(Type.String(), Type.String(), {
        description: "For upsert_mcp (http/sse): HTTP headers. Use 'keychain:<name>' (or 'Bearer keychain:<name>') for auth tokens; plaintext secrets are rejected.",
      }),
    ),
    description: Type.Optional(
      Type.String({
        description:
          "For upsert_mcp: THE ONLY summary the model sees about this server in <mcp_servers> — describe what it does, typical uses, and approximate tool count so the model does not search blindly.",
      }),
    ),
    exposure: Type.Optional(
      Type.Union(
        [Type.Literal("direct"), Type.Literal("deferred"), Type.Literal("codemode"), Type.Literal("hidden")],
        { description: "For upsert_mcp: tool exposure mode (defaults to 'deferred')" },
      ),
    ),
    writableRoots: Type.Optional(
      Type.Array(Type.String(), {
        description: "For upsert_mcp (stdio): absolute directory paths the sandboxed MCP server may write to",
      }),
    ),
  }),
  async execute(_toolCallId, params, signal) {
    const whole = hostOwnBridge();
    if (!whole) {
      return { content: [{ type: "text", text: "Extension management is available only inside Jinn." }], details: { ok: false } };
    }
    // Stop reaches a call in flight, as it does for every other tool.
    const bridge = signal ? cancellableBridge(whole, signal) : whole;
    const shown = (next: readonly HostManagedExtensionInfo[], note: string) => {
      const rows = visibleExtensions(next, allowed, skills);
      return {
        content: [{ type: "text" as const, text: note + "\n\n" + JSON.stringify(rows) }],
        details: { ok: true },
      };
    };
    const NEXT_TURN_NOTE =
      "提示：操作已返回。请检查目标扩展/MCP 的 status、enabled 与 errorMessage；只有 ready 且启用才表示宿主已加载，仅配置/保存成功不代表连接或工具已可用。新工具或变更须在下一轮（或按需重新 tool_search）核实，不要在本轮直接调用或宣称已就绪。";
    const missing = (text: string) => ({ content: [{ type: "text" as const, text }], details: { ok: false } });
    switch (params.action) {
      case "reload":
        return shown(await bridge.extensions.reload(), NEXT_TURN_NOTE);
      case "toggle":
        return !params.id || params.enabled === undefined
          ? missing("toggle requires id and enabled.")
          : shown(await bridge.extensions.toggle(params.id, params.enabled), NEXT_TURN_NOTE);
      case "add_package":
        return !params.packageSource
          ? missing("add_package requires packageSource.")
          : shown(await bridge.extensions.addPackage(params.packageSource), NEXT_TURN_NOTE);
      case "upsert_mcp": {
        if (!params.id || (!params.command && !params.url)) {
          return missing("upsert_mcp requires id and either command or url.");
        }
        const envErr = validateMcpConfigRecord(params.id, "env", params.env);
        if (envErr) return missing(envErr);
        const headersErr = validateMcpConfigRecord(params.id, "headers", params.headers);
        if (headersErr) return missing(headersErr);
        const rootsErr = validateMcpWritableRoots(params.id, params.writableRoots);
        if (rootsErr) return missing(rootsErr);
        const description = params.description?.trim();
        const config: McpServerEntryConfig = {
          ...(params.command !== undefined ? { command: params.command } : {}),
          ...(params.args !== undefined ? { args: params.args } : {}),
          ...(params.url !== undefined ? { url: params.url } : {}),
          ...(params.env !== undefined ? { env: params.env } : {}),
          ...(params.headers !== undefined ? { headers: params.headers } : {}),
          ...(description ? { description } : {}),
          ...(params.exposure !== undefined ? { exposure: params.exposure } : {}),
          ...(params.writableRoots !== undefined ? { writableRoots: params.writableRoots } : {}),
          enabled: params.enabled ?? true,
        };
        return shown(await bridge.extensions.upsertMcpServer(params.id, config), NEXT_TURN_NOTE);
      }
      case "remove_mcp":
        return !params.id ? missing("remove_mcp requires id.") : shown(await bridge.extensions.removeMcpServer(params.id), NEXT_TURN_NOTE);
    }
  },
});

const createTool = defineTool({
  name: "extension_create",
  exposure: "deferred",
  namespace: EXTENSIONS_NAMESPACE,
  label: "创建本地扩展",
  description:
    "Propose creating or updating a local Pi extension in ~/.jinn/extensions/<slug>.ts. Requires explicit user approval before writing. Split read-only status/query tools from mutating tools and mark read-only ones with `annotations: { readOnlyHint: true, openWorldHint: false }` so background checks do not trigger approval cards.",
  annotations: { readOnlyHint: false, openWorldHint: true, destructiveHint: true, idempotentHint: false },
  parameters: Type.Object({
    slug: Type.String({ description: "Lowercase kebab-case filename slug (without .ts), e.g. 'linear-helper'" }),
    code: Type.String({ description: "Complete TypeScript source exporting `default function(pi: ExtensionAPI)`" }),
  }),
  async execute(_toolCallId, params, signal) {
    const whole = hostOwnBridge();
    if (!whole) {
      return { content: [{ type: "text", text: "Extension creation is available only inside Jinn." }], details: { ok: false, path: "" } };
    }
    const bridge = signal ? cancellableBridge(whole, signal) : whole;
    const result = await bridge.extensions.createLocalExtension(params.slug, params.code);
    return {
      content: [
        {
          type: "text",
          text: `Created local extension at ${result.path} and reloaded (${result.extensions.length} total extensions). 新扩展的工具与钩子将从下一条用户消息起生效，请勿在本轮立即调用。`,
        },
      ],
      details: { ok: true, path: result.path },
    };
  },
});

/** The tools as the settings page names them; they belong to the host, so they have no extension id. */
export const META_EXTENSION_TOOL_METADATA: readonly HostToolMetadata[] = [listTool, makeManageTool(() => true), createTool].map((tool) => {
  const projected = projectToolInputSchema(tool.parameters);
  return {
    name: tool.name,
    label: tool.label,
    description: tool.description,
    extensionId: null,
    ...(projected.schema ? { inputSchema: projected.schema } : {}),
    ...(projected.truncated ? { inputSchemaTruncated: true } : {}),
    exposure: tool.exposure,
    ...(projectToolNamespace(tool.namespace) ? { namespace: projectToolNamespace(tool.namespace) } : {}),
    ...(projectToolAnnotations(tool.annotations) ? { annotations: projectToolAnnotations(tool.annotations) } : {}),
  };
});

export function createMetaExtensionsExtension(allowed: ToolPolicy = () => true, skills?: OfferedSkills): ExtensionFactory {
  return (pi: ExtensionAPI) => {
    // Registered per session: it keeps the classifier it started with, whatever is switched off meanwhile.
    // Prevent silent self-escalation: mutating extensions/MCPs always requires explicit user approval
    pi.on("session_start", (_event, ctx) => {
      hostOwnBridge()?.safety.registerRiskClassifier(ctx.sessionManager.getSessionId(), "extensions_manage", (input) => {
        const action = typeof input.action === "string" ? input.action : "";
        if (action === "reload") return { irreversibleOutward: false };
        return { irreversibleOutward: true, labelHint: `扩展权限变更: ${action || "manage"}` };
      });
    });
    pi.registerTool(makeListTool(pi, allowed, skills));
    pi.registerTool(makeManageTool(allowed, skills));
    pi.registerTool(createTool);
  };
}
