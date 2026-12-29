import { statSync } from "node:fs";
import { basename, resolve, sep } from "node:path";
import type { Extension } from "@earendil-works/pi-coding-agent";
import type { ManagedExtensionInfo } from "@shared/domain";
import type { HostToolMetadata } from "@shared/hostBridge";
import { mcpExtensionId } from "@shared/mcpPresets";
import { createMcpToolName, mcpNamespace } from "@earendil-works/pi-mcp";
import { projectToolAnnotations, projectToolInputSchema, projectToolNamespace } from "./toolSchema";
import type { PiSettingsFile } from "../storage/configStore";
import {
  listBuiltinPackagePaths,
  listOptionalOfficialPackagePaths,
  LOCKED_EXTENSION_NAME,
  packageSourceId,
  readPackageMeta,
  resolveConfiguredPackagePaths,
  type PackageMeta,
} from "./extensionSources";
import { declaredScopeOf } from "./extensionGrants";
import type { DiscoveredSkillInfo } from "./skillOrigins";
import type { McpProbeSnapshot, McpProbeToolDetail, NormalizedMcpEntry } from "./mcpConfigLoader";

/**
 * Builds the plugin page's listing from what one resolution produced. Pure: the manager resolves and
 * loads, this turns the result into rows. Nothing here decides `ready` on its own — a row is ready
 * only when its package was installed and Pi loaded it without an error.
 */

export interface PackageSourceListing {
  /** The configured source: a directory path, or `npm:<name>` / a git URL. */
  readonly id: string;
  readonly sourceKind: "jinn-builtin" | "official-optional" | "community-package";
  readonly locked: boolean;
  readonly enabled: boolean;
  /** Named in the configuration, as opposed to merely present on disk. */
  readonly configured: boolean;
  /** The installed directory; null when the source was not installed. */
  readonly root: string | null;
}

export interface LocalExtensionListing {
  readonly path: string;
  readonly enabled: boolean;
}

export interface ExtensionListingInput {
  readonly packages: readonly PackageSourceListing[];
  readonly localExtensions: readonly LocalExtensionListing[];
  readonly extensions: readonly Extension[];
  readonly errors: readonly { readonly path: string; readonly error: string }[];
  readonly warnings: readonly { readonly path: string; readonly warning: string }[];
  /** Why a configured package could not be installed, keyed by its configured source. */
  readonly installFailures: ReadonlyMap<string, string>;
  readonly skills: readonly DiscoveredSkillInfo[];
  readonly mcpEntries: readonly NormalizedMcpEntry[];
  /** `"<server id>: <reason>"` for MCP entries whose configuration did not validate. */
  readonly mcpConfigErrors: readonly string[];
  readonly mcpProbes: ReadonlyMap<string, McpProbeSnapshot>;
}

export interface ExtensionListing {
  readonly items: readonly ManagedExtensionInfo[];
  readonly toolMetadata: readonly HostToolMetadata[];
}

/**
 * A package that is on disk but was never configured — an optional official one waiting to be switched
 * on — is its own root, so the listing reads its name and version from it.
 */
function localDirectoryRoot(source: string): string | null {
  try {
    return statSync(source).isDirectory() ? source : null;
  } catch {
    return null;
  }
}

/**
 * Every package the page can show — built in, merely present on disk, or merely configured — with
 * whether it is on. A configured entry that names a built-in or official package by an older path
 * counts as that package.
 */
export function listPackageSources(input: {
  readonly builtinPackagesDir: string;
  readonly settings: PiSettingsFile;
  /** The entries switched off in the configuration. */
  readonly disabled: ReadonlySet<string>;
  /** Each configured package source and the directory it was resolved to. */
  readonly rootBySource: ReadonlyMap<string, string>;
}): readonly PackageSourceListing[] {
  const builtin = new Set(listBuiltinPackagePaths(input.builtinPackagesDir));
  const optionalOfficial = new Set(listOptionalOfficialPackagePaths(input.builtinPackagesDir));
  const disabledBases = new Set(Array.from(input.disabled).map((entry) => basename(entry)));
  const configured = resolveConfiguredPackagePaths(input.builtinPackagesDir, input.settings.packages).map(packageSourceId);
  const discovered = Array.from(new Set([...optionalOfficial, ...builtin, ...configured]));
  return discovered.map((source) => {
    const isBuiltin = builtin.has(source);
    const isSafety = basename(source) === LOCKED_EXTENSION_NAME;
    const isOptional = optionalOfficial.has(source);
    const isConfigured = isBuiltin || configured.includes(source);
    return {
      id: source,
      sourceKind: isBuiltin ? "jinn-builtin" : isOptional ? "official-optional" : "community-package",
      configured: isConfigured,
      locked: isSafety,
      enabled: isSafety || (isConfigured && !input.disabled.has(source) && !disabledBases.has(basename(source))),
      root: input.rootBySource.get(source) ?? localDirectoryRoot(source),
    };
  });
}

/** `limit` bounds a message that carries the tail of a command's output. */
const REASON_MAX_CHARS = 400;

function isUnder(filePath: string, root: string): boolean {
  const target = resolve(filePath);
  const base = resolve(root);
  return target === base || target.startsWith(base.endsWith(sep) ? base : `${base}${sep}`);
}

/** An install failure's message ends with the command's output; the last lines say what went wrong. */
function installFailureMessage(raw: string): string {
  const lines = raw
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const tail = lines.slice(-2).join(" — ");
  const detail = tail.length > REASON_MAX_CHARS ? `${tail.slice(0, REASON_MAX_CHARS)}…` : tail;
  return `安装失败：${detail || "包管理器没有给出原因"}`;
}

/** What a package that is only named in the configuration, with nothing on disk yet, reads as. */
function defaultPackageMeta(name: string): PackageMeta {
  return {
    name,
    displayName: null,
    version: null,
    isPiPackage: false,
    description: "",
    author: null,
    homepage: null,
    license: null,
    keywords: [],
    hostFacets: [],
    runtimeExtensionPath: null,
  };
}

function underRoot(paths: readonly string[], root: string): string | null {
  const hit = paths.find((filePath) => isUnder(filePath, root));
  return hit ?? null;
}

export function buildExtensionListing(input: ExtensionListingInput): ExtensionListing {
  const errorPaths = input.errors.map((entry) => entry.path);
  const warningPaths = input.warnings.map((entry) => entry.path);
  const errorByPath = new Map(input.errors.map((entry) => [resolve(entry.path), entry.error] as const));
  const warningByPath = new Map(input.warnings.map((entry) => [resolve(entry.path), entry.warning] as const));
  const items: ManagedExtensionInfo[] = [];
  /** Which row a loaded extension file belongs to, by the directory that owns it. */
  const ownerByRoot = new Map<string, string>();

  for (const source of input.packages) {
    const { root } = source;
    const meta = root ? readPackageMeta(root) : defaultPackageMeta(source.id);
    if (root) ownerByRoot.set(resolve(root), meta.name);
    const directTools = root
      ? input.extensions
          .filter((extension) => isUnder(extension.resolvedPath, root))
          .flatMap((extension) => Array.from(extension.tools.keys()))
      : [];
    const builtinBrowserMcpTools =
      source.enabled &&
      meta.name === "@jinn/pi-ext-browser" &&
      !input.mcpEntries.some((e) => e.id === "browser")
        ? (input.mcpProbes.get("browser")?.tools ?? []).map((t) => createMcpToolName("browser", t))
        : [];
    const tools = [...directTools, ...builtinBrowserMcpTools].sort();
    const skills = root ? input.skills.filter((skill) => isUnder(skill.path, root)).map((skill) => skill.name).sort() : [];
    const installFailure = input.installFailures.get(source.id);
    const errorPath = root ? underRoot(errorPaths, root) : null;
    const warningPath = root ? underRoot(warningPaths, root) : null;
    const errorMessage = installFailure
      ? installFailureMessage(installFailure)
      : errorPath
        ? (errorByPath.get(resolve(errorPath)) ?? "扩展加载出错")
        : null;
    items.push({
      id: source.id,
      name: meta.name,
      ...(meta.displayName ? { displayName: meta.displayName } : {}),
      sourceKind: source.sourceKind,
      enabled: source.enabled,
      configured: source.configured,
      locked: source.locked,
      version: meta.version,
      tools,
      skills,
      status: !source.enabled ? "disabled" : errorMessage ? "error" : "ready",
      errorKind: errorMessage ? (installFailure ? "install" : "load") : undefined,
      errorMessage,
      warningMessage: warningPath ? (warningByPath.get(resolve(warningPath)) ?? null) : null,
      description: meta.description,
      author: meta.author,
      homepage: meta.homepage,
      license: meta.license,
      installedPath: root,
      installSource: source.sourceKind === "community-package" ? source.id : null,
      // Only packages the host's boundary covers are granted anything; what a stranger's manifest
      // says about host facets is not shown as if it were true.
      hostFacets:
        source.sourceKind === "jinn-builtin" || source.sourceKind === "official-optional"
          ? (root ? (declaredScopeOf(root)?.facets ?? []) : [])
          : [],
    });
  }

  for (const local of input.localExtensions) {
    const matched = input.extensions.find((extension) => resolve(extension.resolvedPath) === resolve(local.path));
    const errorMessage = errorByPath.get(resolve(local.path)) ?? null;
    const warningPath = warningPaths.find((filePath) => resolve(filePath) === resolve(local.path));
    items.push({
      id: local.path,
      name: basename(local.path),
      sourceKind: "local-extension",
      enabled: local.enabled,
      configured: true,
      locked: false,
      version: null,
      tools: matched ? Array.from(matched.tools.keys()).sort() : [],
      skills: [],
      status: !local.enabled ? "disabled" : errorMessage ? "error" : "ready",
      errorMessage,
      warningMessage: warningPath ? (warningByPath.get(resolve(warningPath)) ?? null) : null,
      description: "本地扩展文件",
      author: null,
      homepage: null,
      license: null,
      installedPath: local.path,
      installSource: null,
      hostFacets: [],
    });
  }

  const configErrorByServer = new Map<string, string>();
  for (const err of input.mcpConfigErrors) {
    const idx = err.indexOf(":");
    if (idx > 0) configErrorByServer.set(err.slice(0, idx).trim(), err.slice(idx + 1).trim());
  }
  for (const entry of input.mcpEntries) {
    const configErr = configErrorByServer.get(entry.id) ?? null;
    const probe = input.mcpProbes.get(entry.id);
    const status: ManagedExtensionInfo["status"] = !entry.config.enabled
      ? "disabled"
      : configErr
        ? "error"
        : probe
          ? probe.status
          : "configured";
    items.push({
      id: mcpExtensionId(entry.id),
      name: entry.name,
      sourceKind: "mcp-server",
      enabled: entry.config.enabled,
      configured: true,
      locked: false,
      version: entry.config.url ? "http" : "stdio",
      tools: probe
        ? (probe.toolDetails?.map((detail) => createMcpToolName(entry.id, detail.name)) ??
            probe.tools.map((name) => createMcpToolName(entry.id, name)))
        : [],
      skills: [],
      status,
      errorMessage: configErr ?? probe?.errorMessage ?? null,
      warningMessage: null,
      description: "",
      author: null,
      homepage: null,
      license: null,
      installedPath: null,
      installSource: null,
      hostFacets: [],
    });
  }

  // Self-described tool metadata (label + description), owned by the row whose directory holds the file.
  const toolMetaMap = new Map<string, HostToolMetadata>();
  for (const extension of input.extensions) {
    const ownerRoot = Array.from(ownerByRoot.keys())
      .filter((root) => isUnder(extension.resolvedPath, root))
      .sort((a, b) => b.length - a.length)[0];
    const extensionId = (ownerRoot && ownerByRoot.get(ownerRoot)) || basename(extension.resolvedPath);
    for (const [toolName, registered] of extension.tools.entries()) {
      const definition = registered.definition;
      const projected = projectToolInputSchema(definition.parameters);
      const namespace = projectToolNamespace(definition.namespace);
      const annotations = projectToolAnnotations(definition.annotations);
      toolMetaMap.set(toolName, {
        name: toolName,
        label: definition.label?.trim() || toolName,
        description: definition.description ?? "",
        extensionId,
        ...(projected.schema ? { inputSchema: projected.schema } : {}),
        ...(projected.truncated ? { inputSchemaTruncated: true } : {}),
        ...(definition.exposure ? { exposure: definition.exposure } : {}),
        ...(namespace ? { namespace } : {}),
        ...(annotations ? { annotations } : {}),
      });
    }
  }
  for (const entry of input.mcpEntries) {
    const probe = input.mcpProbes.get(entry.id);
    if (!probe) continue;
    const details: readonly McpProbeToolDetail[] =
      probe.toolDetails ?? probe.tools.map((name) => ({ name, description: "" }));
    for (const detail of details) {
      const toolName = createMcpToolName(entry.id, detail.name);
      if (!toolMetaMap.has(toolName)) {
        toolMetaMap.set(toolName, {
          name: toolName,
          label: `MCP · ${entry.name} / ${detail.name}`,
          description: detail.description,
          extensionId: mcpExtensionId(entry.id),
          ...(detail.inputSchema ? { inputSchema: detail.inputSchema } : {}),
          ...(detail.inputSchemaTruncated ? { inputSchemaTruncated: true } : {}),
          exposure: entry.config.toolExposure?.[detail.name] ?? entry.config.exposure ?? "deferred",
          namespace: mcpNamespace(entry.id),
          ...(detail.annotations ? { annotations: detail.annotations } : {}),
        });
      }
    }
  }

  return {
    items,
    toolMetadata: Array.from(toolMetaMap.values()).sort((a, b) => a.name.localeCompare(b.name)),
  };
}
