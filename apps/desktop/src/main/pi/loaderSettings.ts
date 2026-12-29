import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { mcpNamespace } from "@earendil-works/pi-mcp";
import { META_EXTENSION_TOOL_METADATA } from "./metaExtensionsExtension";
import { PI_DEFAULT_TOOLS, TOOL_SEARCH_NAME } from "./toolPolicy";
import { SettingsManager, type Extension, type LoadExtensionsResult, type RegisteredTool } from "@earendil-works/pi-coding-agent";

/**
 * The Pi settings of a loader Jinn builds itself: the packages named, and nothing else.
 *
 * `projectTrusted` is off on purpose. Pi takes the working directory for a project the person
 * trusts unless told otherwise, and loads what that directory says: `.pi/extensions/*.ts` as code
 * running in this process, `.pi/SYSTEM.md` and `.pi/APPEND_SYSTEM.md` into every system prompt,
 * `.pi/skills` into the skill list. A workspace here is whichever folder the person bound — often
 * one just cloned, or one the model itself writes to — so until trusting a project is a decision
 * the person makes for a directory (milestone M3), none of that is loaded. What belongs to Jinn
 * comes from `~/.jinn` alone.
 */
export const DEFAULT_PI_TOOLS: readonly string[] = ["+tool_search", "+find", "+grep", "+ls"];

export function loaderSettings(
  packages: readonly string[],
  defaultTools: readonly string[] = DEFAULT_PI_TOOLS,
): SettingsManager {
  return SettingsManager.inMemory(
    {
      packages: [...packages],
      defaultTools: [...defaultTools],
      // Jinn's host performs model-tier failover itself on 429/stream cuts. Pi's same-model
      // automatic retry would sleep 2s/4s/8s before the host can switch to a backup model.
      retry: { enabled: false },
    },
    { projectTrusted: false },
  );
}

// Pi 1.8 registerTool writes extension.tools and immediately refreshes the session.
// Keep that native refresh path, including same-owner updates when MCP reconnects.
class ExtensionTools extends Map<string, RegisteredTool> {
  constructor(private readonly accepts: (name: string) => boolean) {
    super();
  }

  override set(name: string, tool: RegisteredTool): this {
    if (!this.accepts(name)) return this;
    // Pi enumerates definition.name but looks up by map key. A reused definition
    // must not rename an earlier registration or replace its implementation.
    const definition = { ...tool.definition, name };
    // Class-based tools may depend on private fields of the original instance.
    const prototype = Object.getPrototypeOf(tool.definition);
    const receiver = prototype === Object.prototype || prototype === null ? definition : tool.definition;
    const execute = tool.definition.execute.bind(receiver);
    definition.execute = async (...args) => {
      // A call prepared before the refresh may still hold the old definition.
      if (this.get(name)?.definition !== definition || receiver.name !== name) {
        throw new Error(`工具 ${name} 名称冲突或已变更，本次未执行。请修正名称并重新加载扩展。`);
      }
      return execute(...args);
    };
    return super.set(name, { ...tool, definition });
  }
}

export const resourceTools = new Set(["list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"]);

export function fileSource(path: string): string {
  return createHash("sha256").update(realpathSync(path)).digest("hex");
}

export function serverSource(name: string, source: string, config: object): string {
  // A managed browser endpoint uses a different loopback port after a restart.
  const identity = source === "builtin:playwright-mcp" ? [name, source] : [name, source, config];
  return createHash("sha256").update(JSON.stringify(identity)).digest("hex");
}

export function serverGrant(tool: string, server: string): string | undefined {
  const namespace = mcpNamespace(server);
  if (resourceTools.has(tool)) return tool + ":" + namespace;
  return tool.startsWith(namespace + "__") ? tool : undefined;
}

const hostTools = new Set([
  TOOL_SEARCH_NAME, "codemode", "work_review",
  ...resourceTools,
  ...META_EXTENSION_TOOL_METADATA.map(tool => tool.name),
]);

/** Conflicts belong to one loader generation. A refresh must not reassign an ambiguous grant. */
export function isolateToolConflicts(
  result: LoadExtensionsResult,
  acceptsSource?: (name: string, path: string) => boolean,
): LoadExtensionsResult {
  const conflicts = new Set<string>();
  let loading = true;

  function report(extension: Extension, name: string): void {
    const warning = `工具名 ${name} 冲突，已停用此入口。请更改冲突名称并重新加载，其他工具不受影响。`;
    const warnings = result.warnings ??= [];
    if (warnings.some(item => item.path === extension.path && item.warning === warning)) return;
    warnings.push({ path: extension.path, warning });
    if (!loading) result.runtime.reportError({ extensionPath: extension.path, event: "registerTool", error: warning });
  }

  function accepts(extension: Extension, name: string): boolean {
    const reserved = hostTools.has(name) || name.startsWith("mcp__");
    if (PI_DEFAULT_TOOLS.includes(name) || (reserved && !extension.path.startsWith("<inline:"))) {
      report(extension, name);
      return false;
    }
    if (!conflicts.has(name)) {
      const other = result.extensions.find(candidate => candidate !== extension && candidate.tools.has(name));
      if (!other && (!acceptsSource || acceptsSource(name, extension.path.startsWith("<inline:") ? extension.path : extension.resolvedPath))) return true;
      if (!other) {
        conflicts.add(name);
        const warning = `工具 ${name} 来源未授权。请核实来源后移除并重新授予该工具，其他工具不受影响。`;
        (result.warnings ??= []).push({ path: extension.path, warning });
        if (!loading) result.runtime.reportError({ extensionPath: extension.path, event: "registerTool", error: warning });
        return false;
      }
      conflicts.add(name);
      other.tools.delete(name);
      report(other, name);
    }
    report(extension, name);
    return false;
  }

  // Replay the load-time definitions through the same gate before Pi builds its first loadout.
  const initial = result.extensions.map(extension => {
    const tools = extension.tools;
    extension.tools = new ExtensionTools(name => accepts(extension, name));
    return { extension, tools };
  });
  for (const { extension, tools } of initial) {
    for (const [name, tool] of tools) extension.tools.set(name, tool);
  }
  loading = false;
  return result;
}
