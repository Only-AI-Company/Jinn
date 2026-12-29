import type { ManagedExtensionInfo } from "@shared/domain";
import { formatExtensionDisplayName, formatExtensionNameString } from "@/lib/labels";
import { formatSkillSource, type SkillEntry } from "./types";

/**
 * Where a skill comes from, as the skills page groups them.
 *
 * - `extension`: shipped by a package that is switched on. Read-only here; changed where the package is.
 * - `personal`: the person's own, kept in Jinn's skills directory. Editable here.
 * - `global`: kept by another tool on this machine, and offered only while the person allows it.
 */
export type SkillKind = "extension" | "personal" | "external" | "global";

/** The filters of the list: every skill, or one source. */
export type SkillSourceFilter = "all" | SkillKind;

/** The filters in the order they are offered.「其他工具」 is offered only while such skills are listed. */
export const SKILL_SOURCE_FILTERS: readonly { readonly value: SkillSourceFilter; readonly label: string }[] = [
  { value: "all", label: "全部" },
  { value: "extension", label: "扩展提供" },
  { value: "personal", label: "个人创建" },
  { value: "external", label: "外部安装" },
  { value: "global", label: "其他工具" },
];

/** What a row's badge says, by source: whether the skill can be changed here. */
export const SKILL_KIND_BADGES: Readonly<Record<SkillKind, string>> = {
  personal: "可编辑",
  external: "外部安装",
  extension: "随扩展提供",
  global: "其他工具的",
};

/** What the person's own skills are called on the list. */
const PERSONAL_LABEL = "个人创建";

/**
 * What the engine writes as the source of a skill it read from a plain directory — Jinn's own skills
 * directory among them. A skill that came with a package carries the package's address instead.
 */
const DIRECTORY_SOURCE = "local";

/** The package a skill belongs to, even when the caller did not load the extension listing. */
export interface SkillOwnerRef {
  readonly id: string;
  readonly name: string;
}

export interface SkillSource {
  readonly kind: SkillKind;
  /** The package the skill came with, when the extension listing names it. */
  readonly owner: ManagedExtensionInfo | null;
  /** Owner identity from the host's path-bound projection; works without the extension listing. */
  readonly ownerRef: SkillOwnerRef | null;
  /** What the list says about where the skill comes from. */
  readonly label: string;
}

/** One skill as the list shows it: the skill, and where it comes from. */
export interface SkillRow {
  readonly skill: SkillEntry;
  readonly source: SkillSource;
}

/** How many skills each filter holds. */
export type SkillSourceCounts = Readonly<Record<SkillSourceFilter, number>>;

function isPathInside(root: string, target: string): boolean {
  const cleanRoot = root.replace(/\\/gu, "/").replace(/\/$/u, "");
  const cleanTarget = target.replace(/\\/gu, "/");
  return cleanTarget === cleanRoot || cleanTarget.startsWith(`${cleanRoot}/`);
}

/** The package a skill belongs to, bound by its package address or real installed path — never its name. */
export function findSkillOwner(
  skill: SkillEntry,
  extensions: readonly ManagedExtensionInfo[],
): SkillOwnerRef | null {
  if (skill.origin === "global") return null;
  if (skill.ownerExtensionId) {
    const listed = extensions.find(
      (extension) => extension.id === skill.ownerExtensionId || extension.installedPath === skill.ownerExtensionId,
    );
    const name = listed
      ? formatExtensionDisplayName(listed)
      : skill.ownerName
        ? formatExtensionNameString(skill.ownerName)
        : formatExtensionNameString(skill.ownerExtensionId);
    return { id: skill.ownerExtensionId, name };
  }
  const byPath = extensions.find((extension) => {
    if (skill.source !== DIRECTORY_SOURCE && (extension.id === skill.source || extension.installedPath === skill.source)) {
      return true;
    }
    return Boolean(extension.installedPath && isPathInside(extension.installedPath, skill.path));
  });
  return byPath ? { id: byPath.id, name: formatExtensionDisplayName(byPath) } : null;
}

export function findSkillOwnerExtension(
  skill: SkillEntry,
  extensions: readonly ManagedExtensionInfo[],
): ManagedExtensionInfo | null {
  const ref = findSkillOwner(skill, extensions);
  return ref ? (extensions.find((extension) => extension.id === ref.id) ?? null) : null;
}

/** Which of the three sources a skill belongs to. */
export function classifySkillKind(skill: SkillEntry, extensions: readonly ManagedExtensionInfo[]): SkillKind {
  return kindOf(skill, findSkillOwner(skill, extensions));
}

/** A skill of another tool's is that; one a package shipped is the package's; the rest is the person's own. */
function kindOf(skill: SkillEntry, owner: SkillOwnerRef | null): SkillKind {
  if (skill.origin === "global") return "global";
  if (skill.source.startsWith("external:")) return "external";
  return owner || skill.source !== DIRECTORY_SOURCE ? "extension" : "personal";
}

/** What the list says about where the skill comes from: the package's name when known. */
function sourceLabel(skill: SkillEntry, kind: SkillKind, owner: SkillOwnerRef | null): string {
  if (kind === "global") return SKILL_KIND_BADGES.global;
  if (kind === "external") return skill.source.slice("external:".length);
  if (kind === "personal") return PERSONAL_LABEL;
  return owner?.name ?? formatSkillSource(skill.source);
}

/** The skills with their source, in the order they are listed. */
export function listSkillRows(skills: readonly SkillEntry[], extensions: readonly ManagedExtensionInfo[]): readonly SkillRow[] {
  return skills.map((skill) => {
    const ownerRef = findSkillOwner(skill, extensions);
    const owner = ownerRef ? (extensions.find((extension) => extension.id === ownerRef.id) ?? null) : null;
    const kind = kindOf(skill, ownerRef);
    return { skill, source: { kind, owner, ownerRef, label: sourceLabel(skill, kind, ownerRef) } };
  });
}

/** The skills a source filter and a search leave. The search looks at the name and the description. */
export function filterSkillRows(rows: readonly SkillRow[], filter: SkillSourceFilter, query: string): readonly SkillRow[] {
  const needle = query.trim().toLowerCase();
  return rows.filter(({ skill, source }) => {
    if (filter !== "all" && source.kind !== filter) return false;
    return !needle || [skill.name, skill.description].some((text) => text.toLowerCase().includes(needle));
  });
}

/** How many skills each filter holds. */
export function countSkillRows(rows: readonly SkillRow[]): SkillSourceCounts {
  const counts = { all: rows.length, extension: 0, personal: 0, external: 0, global: 0 };
  for (const { source } of rows) counts[source.kind] += 1;
  return counts;
}

/**
 * The filter in force.「其他工具」 disappears with the skills it selects — the person switched them
 * off — so a choice of it falls back to everything instead of leaving an empty list and no filter chosen.
 */
export function resolveSkillFilter(filter: SkillSourceFilter, counts: SkillSourceCounts): SkillSourceFilter {
  return filter === "global" && counts.global === 0 ? "all" : filter;
}
