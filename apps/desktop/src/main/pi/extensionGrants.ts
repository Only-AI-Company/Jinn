import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { HOST_FACETS, type HostFacet, type HostScope, type HostScopeResolver } from "@shared/hostBridge";

/**
 * What the host lets each caller of the bridge use.
 *
 * A caller is known by where its code lives — read from the call stack, which the runtime writes
 * and a package does not forge by accident — never by what it says it is. Code in the same process
 * can still reach around this; it keeps an extension to its own, it is not a sandbox. Only a package inside the built-in
 * packages directory is granted anything, and then only the facets it declares in its own
 * `package.json` (`jinn.hostFacets`): the host holds the rule, the package says what it needs, and
 * the repository reviews both. Code anywhere else — a package from the community, a local
 * extension under `~/.jinn/extensions` — gets nothing.
 */

/** The directory the built-in packages are read from; anything outside it is a stranger. */
export type GrantsBoundary = (packageRoot: string) => boolean;

export function extensionScopeResolver(withinBuiltins: GrantsBoundary): HostScopeResolver {
  return (callerFile) => {
    const root = callerFile ? packageRootOf(callerFile) : null;
    if (!root || !withinBuiltins(root)) return null;
    return declaredScopeOf(root);
  };
}

/** What the package at `packageRoot` declares it needs; `null` when it declares nothing usable. */
export function declaredScopeOf(packageRoot: string): HostScope | null {
  let manifest: unknown;
  try {
    manifest = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8"));
  } catch {
    return null;
  }
  const name = (manifest as { name?: unknown }).name;
  const declared = (manifest as { jinn?: { hostFacets?: unknown } }).jinn?.hostFacets;
  if (typeof name !== "string" || !Array.isArray(declared)) return null;
  // A name that is not a facet is not a facet: it is dropped, and a package left with none gets nothing.
  const facets = declared.filter((facet): facet is HostFacet => typeof facet === "string" && HOST_FACET_NAMES.has(facet));
  if (facets.length === 0) return null;
  // The package's short name is its id — the prefix of everything it keeps.
  return { extensionId: extensionIdOf(name), facets };
}

/** Every facet the host has, in one list. The stand-in grant of the tests holds the same list, so the two cannot drift apart. */
export { HOST_FACETS };
const HOST_FACET_NAMES: ReadonlySet<string> = new Set<string>(HOST_FACETS);

/** A package's short name, as everything of its own is kept under. */
export function extensionIdOf(packageName: string): string {
  return packageName.replace(/^@jinn\//, "");
}

/** What an extension's own records are kept under, from the package it names itself by. */
export function storageIdOf(extensionId: string): string {
  return `ext:${extensionIdOf(extensionId)}`;
}

/** Names a package kept things under before the host named them: what an older install still has. */
export interface LegacyNames {
  readonly extensionId: string;
  readonly legacyExtensionId: string;
  readonly legacySecretPrefix: string;
}

/** What the package at `packageRoot` says it used to be called; `null` when it was never renamed. */
export function legacyNamesOf(packageRoot: string): LegacyNames | null {
  let manifest: unknown;
  try {
    manifest = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8"));
  } catch {
    return null;
  }
  const name = (manifest as { name?: unknown }).name;
  const legacy = (manifest as { jinn?: { legacyNames?: { extensionId?: unknown; secretPrefix?: unknown } } }).jinn?.legacyNames;
  if (typeof name !== "string" || typeof legacy?.extensionId !== "string" || typeof legacy.secretPrefix !== "string") return null;
  return { extensionId: extensionIdOf(name), legacyExtensionId: legacy.extensionId, legacySecretPrefix: legacy.secretPrefix };
}

/** The directory of the built-in packages, as the app resolves it; nothing is granted when there is none. */
export function builtinPackageBoundary(builtinPackagesDir: string | null): GrantsBoundary {
  if (!builtinPackagesDir || !existsSync(builtinPackagesDir)) return () => false;
  const real = realpathSync(builtinPackagesDir);
  const prefix = real.endsWith(sep) ? real : `${real}${sep}`;
  return (packageRoot) => {
    try {
      return realpathSync(packageRoot).startsWith(prefix);
    } catch {
      return false;
    }
  };
}

/** The nearest directory above `file` that has a package.json. */
function packageRootOf(file: string): string | null {
  let dir = dirname(file);
  while (!existsSync(join(dir, "package.json"))) {
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
  return dir;
}
