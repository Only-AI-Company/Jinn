import type { ManagedExtensionInfo } from "@shared/domain";
import type { McpServerInput } from "@shared/mcpPresets";
import { formatExtensionDisplayName } from "@/lib/labels";
import type { PluginFilter } from "./usePluginManagement";

/**
 * Where an extension comes from, as the plugins page groups it.
 *
 * - `optional`: shipped with the app, and installed only when the person asks for it.
 * - `external`: something added from npm, Git or a local file.
 * - `builtin`: part of the app, always installed.
 *
 * MCP servers are configured on their own page and are never listed with these.
 */
export type ExtensionSourceGroup = "optional" | "external" | "builtin";

/** The source filters of the list: every extension, or one source. */
export type ExtensionSourceFilter = "all" | ExtensionSourceGroup;

/** The filters in the order they are offered. */
export const EXTENSION_SOURCE_FILTERS: readonly { readonly value: ExtensionSourceFilter; readonly label: string }[] = [
  { value: "all", label: "全部" },
  { value: "optional", label: "可选扩展" },
  { value: "external", label: "独立扩展" },
  { value: "builtin", label: "内置" },
];

/** What a row's badge says about where an extension comes from. */
export const EXTENSION_SOURCE_BADGES: Readonly<Record<ManagedExtensionInfo["sourceKind"], string>> = {
  "official-optional": "可选扩展",
  "jinn-builtin": "内置",
  "community-package": "社区包",
  "local-extension": "本地扩展",
  "mcp-server": "MCP 服务",
};

/** The groups in the order the list reads: what this build offers, what was added, then the app's own. */
const GROUP_ORDER: readonly ExtensionSourceGroup[] = ["optional", "external", "builtin"];

/** Which source an extension belongs to; null for an MCP server, which is not this list's to show. */
export function extensionSourceGroup(ext: Pick<ManagedExtensionInfo, "sourceKind">): ExtensionSourceGroup | null {
  switch (ext.sourceKind) {
    case "official-optional":
      return "optional";
    case "community-package":
    case "local-extension":
      return "external";
    case "jinn-builtin":
      return "builtin";
    default:
      return null;
  }
}

/**
 * The extensions the plugins page lists, in its order: everything installed, and what this build
 * offers to install. Within a source the listing's own order stands.
 */
export function listPluginRows(extensions: readonly ManagedExtensionInfo[]): readonly ManagedExtensionInfo[] {
  return extensions
    .filter((ext) => extensionSourceGroup(ext) !== null && (ext.configured || ext.sourceKind === "official-optional"))
    .sort((left, right) => groupRank(left) - groupRank(right));
}

function groupRank(ext: Pick<ManagedExtensionInfo, "sourceKind">): number {
  const group = extensionSourceGroup(ext);
  return group === null ? GROUP_ORDER.length : GROUP_ORDER.indexOf(group);
}

/** How many extensions each source filter holds. */
export type ExtensionSourceCounts = Readonly<Record<ExtensionSourceFilter, number>>;

export function countExtensionSources(rows: readonly ManagedExtensionInfo[]): ExtensionSourceCounts {
  const counts = { all: rows.length, optional: 0, external: 0, builtin: 0 };
  for (const ext of rows) {
    const group = extensionSourceGroup(ext);
    if (group) counts[group] += 1;
  }
  return counts;
}

/**
 * The source filter in force.「独立扩展」 disappears with the last of those extensions — the person
 * removed it — so a choice of it falls back to everything instead of leaving an empty list and no
 * filter chosen.
 */
export function resolveExtensionSourceFilter(filter: ExtensionSourceFilter, counts: ExtensionSourceCounts): ExtensionSourceFilter {
  return filter === "external" && counts.external === 0 ? "all" : filter;
}

/**
 * The extensions a source filter, a status filter and a search leave. The two filters narrow
 * independently; the search looks at the name, the package and the description.
 *
 * An extension that is not installed yet is neither enabled, disabled nor broken, so a status
 * filter leaves it out: it is listed under everything only.
 */
export function filterPluginRows(
  rows: readonly ManagedExtensionInfo[],
  source: ExtensionSourceFilter,
  status: PluginFilter,
  query: string,
  hasUpdate: (id: string) => boolean,
): readonly ManagedExtensionInfo[] {
  return rows.filter((ext) => {
    if (source !== "all" && extensionSourceGroup(ext) !== source) return false;
    if (status !== "all" && (!ext.configured || !matchesStatus(ext, status, hasUpdate))) return false;
    return matchesListQuery(query, [formatExtensionDisplayName(ext), ext.name, ext.id, ext.description]);
  });
}

function matchesStatus(ext: ManagedExtensionInfo, status: Exclude<PluginFilter, "all">, hasUpdate: (id: string) => boolean): boolean {
  switch (status) {
    case "enabled":
      return ext.enabled;
    case "disabled":
      return !ext.enabled;
    case "error":
      return ext.status === "error";
    case "update":
      return hasUpdate(ext.id);
  }
}

/** Whether any of `texts` contains what was typed: either letter case, spaces at the ends aside. An empty search matches everything. */
export function matchesListQuery(query: string, texts: readonly (string | null | undefined)[]): boolean {
  const needle = query.trim().toLowerCase();
  return !needle || texts.some((text) => (text ?? "").toLowerCase().includes(needle));
}

/** Where a server runs from, as one line: its address, or its command followed by its arguments. */
export function mcpAddressOf(server: Pick<McpServerInput, "url" | "command" | "args"> | undefined): string {
  if (!server) return "";
  if (server.url) return server.url;
  return [server.command, ...(server.args ?? [])].filter(Boolean).join(" ");
}

/** What the MCP page's search looks at for a configured server: its name, where it runs from, and its description. */
export function mcpServerSearchTexts(id: string, config: McpServerInput | undefined): readonly (string | undefined)[] {
  return [id, mcpAddressOf(config), config?.description];
}
