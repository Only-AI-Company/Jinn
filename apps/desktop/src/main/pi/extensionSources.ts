import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import type { PiSettingsFile } from "../storage/configStore";
import { methodSectionText, WORK_QUALITY_SECTION } from "./methodSection";
import { BUILTIN_PI_PACKAGE_NAMES } from "./smokeLoader";

export type { DiscoveredSkillInfo } from "./skillOrigins";

export const LOCKED_EXTENSION_NAME = "pi-ext-safety";

export interface PackageMeta {
  readonly name: string;
  readonly displayName: string | null;
  readonly version: string | null;
  readonly isPiPackage: boolean;
  readonly description: string;
  readonly author: string | null;
  readonly homepage: string | null;
  readonly license: string | null;
  readonly keywords: readonly string[];
  readonly hostFacets: readonly string[];
  /** Package-relative path of a declared Partner runtime extension (`jinn.runtimeExtension`). */
  readonly runtimeExtensionPath: string | null;
}

function textOf(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function authorOf(value: unknown): string | null {
  if (typeof value === "string") return textOf(value);
  if (value && typeof value === "object") return textOf((value as { name?: unknown }).name);
  return null;
}

function homepageOf(parsed: { homepage?: unknown; repository?: unknown }): string | null {
  const homepage = textOf(parsed.homepage);
  if (homepage) return homepage;
  const repository = parsed.repository;
  if (typeof repository === "string") return textOf(repository);
  if (repository && typeof repository === "object") return textOf((repository as { url?: unknown }).url);
  return null;
}

function keywordsOf(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    const keyword = textOf(entry);
    return keyword ? [keyword] : [];
  });
}

function hostFacetsOf(value: unknown): readonly string[] {
  const declared = (value as { hostFacets?: unknown } | null)?.hostFacets;
  if (!Array.isArray(declared)) return [];
  return declared.flatMap((facet) => {
    const name = textOf(facet);
    return name ? [name] : [];
  });
}

function runtimeExtensionPathOf(value: unknown): string | null {
  const declared = (value as { runtimeExtension?: unknown } | null)?.runtimeExtension;
  return typeof declared === "string" && declared.trim() ? declared.trim() : null;
}

export function readPackageMeta(pkgDir: string): PackageMeta {
  const pkgJson = join(pkgDir, "package.json");
  if (!existsSync(pkgJson)) {
    return {
      name: basename(pkgDir),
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
  try {
    const parsed = JSON.parse(readFileSync(pkgJson, "utf8")) as {
      name?: unknown;
      displayName?: unknown;
      version?: unknown;
      description?: unknown;
      author?: unknown;
      homepage?: unknown;
      repository?: unknown;
      license?: unknown;
      keywords?: unknown;
      pi?: unknown;
      jinn?: unknown;
    };
    const jinnMeta = parsed.jinn && typeof parsed.jinn === "object" ? (parsed.jinn as { displayName?: unknown; runtimeExtension?: unknown }) : null;
    return {
      name: textOf(parsed.name) ?? basename(pkgDir),
      displayName: textOf(jinnMeta?.displayName) ?? textOf(parsed.displayName),
      version: textOf(parsed.version),
      isPiPackage: Boolean(parsed.pi && typeof parsed.pi === "object"),
      description: textOf(parsed.description) ?? "",
      author: authorOf(parsed.author),
      homepage: homepageOf(parsed),
      license: textOf(parsed.license),
      keywords: keywordsOf(parsed.keywords),
      hostFacets: hostFacetsOf(parsed.jinn),
      runtimeExtensionPath: runtimeExtensionPathOf(parsed.jinn),
    };
  } catch {
    return {
      name: basename(pkgDir),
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
}

/**
 * Puts the host's prompt where Pi builds the system prompt from: its preamble.
 *
 * Pi's own preamble describes a coding assistant and points at the engine's docs; a session here speaks
 * with its partner's persona instead. Setting the preamble is Pi's supported way to say so, and the
 * sections Pi puts around it — the skills, the working directory, what packages contribute — stay. It is
 * read again before every run, so a persona the person just changed is in force from the next message.
 *
 * Returning a whole `systemPrompt` from this hook would instead freeze one rendering of the prompt and
 * leave every package appending to whatever happened to come first.
 */
export interface SystemPromptExtensionOptions {
  /** Whether to inject the host's `<method>` section (omitted for background delegated workers). */
  readonly includeMethod?: boolean;
  /** F-35: whether this session may page through run history — the Thread line points only then. */
  readonly threadHistoryAllowed?: () => boolean;
}

export function createSystemPromptExtension(
  getPrompt: () => string,
  options?: SystemPromptExtensionOptions,
): ExtensionFactory {
  const includeMethod = options?.includeMethod ?? true;
  return (pi) => {
    pi.on("before_agent_start", (event) => {
      const prompt = getPrompt().trim();
      if (prompt) event.systemPromptOptions.customPrompt = prompt;
      // Shared work contract, including delegated workers; owner-only method/context stays separate.
      event.systemPromptOptions.sections.work_quality = WORK_QUALITY_SECTION;
      if (includeMethod) {
        // F-35: the Thread line's pointing follows the session's own capability, not a fixed text.
        event.systemPromptOptions.sections.method = methodSectionText(options?.threadHistoryAllowed?.() ?? false);
      } else {
        delete event.systemPromptOptions.sections.method;
      }
      return undefined;
    });
  };
}

export function listBuiltinPackagePaths(builtinPackagesDir: string): readonly string[] {
  return BUILTIN_PI_PACKAGE_NAMES.map((name) => resolve(builtinPackagesDir, name));
}

/**
 * Discovers independent optional Pi Packages located alongside built-ins (any valid Pi package
 * directory not in `BUILTIN_PI_PACKAGE_NAMES`, regardless of directory prefix). Host Core stays
 * 100% vendor-agnostic: any valid Pi package dropped here is automatically surfaced as an opt-in
 * independent plugin.
 */
export function listOptionalOfficialPackagePaths(builtinPackagesDir: string): readonly string[] {
  if (!existsSync(builtinPackagesDir)) return [];
  const builtinNames = new Set<string>(BUILTIN_PI_PACKAGE_NAMES);
  return readdirSync(builtinPackagesDir)
    .filter((name) => !name.startsWith(".") && !builtinNames.has(name))
    .map((name) => resolve(builtinPackagesDir, name))
    .filter((dir) => readPackageMeta(dir).isPiPackage)
    .sort();
}

/** Maps each configured package path to its active canonical path, deduplicated by official basename. */
export function resolveConfiguredPackagePaths(
  builtinPackagesDir: string,
  rawPackages: readonly string[],
): readonly string[] {
  const activeByBasename = new Map<string, string>();
  for (const p of [...listBuiltinPackagePaths(builtinPackagesDir), ...listOptionalOfficialPackagePaths(builtinPackagesDir)]) {
    activeByBasename.set(basename(p), p);
  }
  const seenBasenames = new Set<string>();
  const resolved: string[] = [];
  for (const raw of rawPackages) {
    const base = basename(raw);
    const canonical = activeByBasename.get(base) ?? raw;
    const dedupeKey = activeByBasename.has(base) ? `official:${base}` : canonical;
    if (seenBasenames.has(dedupeKey)) continue;
    seenBasenames.add(dedupeKey);
    resolved.push(canonical);
  }
  return resolved;
}

export function listLocalExtensionPaths(extensionsDir: string): readonly string[] {
  if (!existsSync(extensionsDir)) return [];
  return readdirSync(extensionsDir)
    .filter((name) => name.endsWith(".ts") || name.endsWith(".js") || name.endsWith(".mjs"))
    .map((name) => join(extensionsDir, name));
}

/** The safety extension is locked on: it can never appear in the disabled set. */
export function enabledPackagePaths(builtinPackagesDir: string, settings: PiSettingsFile): readonly string[] {
  const disabled = new Set(settings.disabledPackages ?? []);
  const disabledBases = new Set(Array.from(disabled).map((d) => basename(d)));
  const canonicalConfigured = resolveConfiguredPackagePaths(builtinPackagesDir, settings.packages);
  const all = new Set<string>([...listBuiltinPackagePaths(builtinPackagesDir), ...canonicalConfigured]);
  const safetyPath = resolve(builtinPackagesDir, LOCKED_EXTENSION_NAME);
  disabled.delete(safetyPath);
  disabled.delete(LOCKED_EXTENSION_NAME);
  disabled.delete("@jinn/pi-ext-safety");
  disabledBases.delete(LOCKED_EXTENSION_NAME);
  return Array.from(all).filter((pkgPath) => !disabled.has(pkgPath) && !disabledBases.has(basename(pkgPath)));
}

/** Writes a local `~/.jinn/extensions/<slug>.ts` extension file and returns its absolute path. */
export function writeLocalExtensionFile(extensionsDir: string, rawSlug: string, code: string): string {
  const slug = rawSlug
    .trim()
    .toLowerCase()
    .replace(/\.ts$/, "")
    .replace(/[^a-z0-9-_]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!slug) {
    throw new Error("本地扩展文件名不能为空，请使用字母、数字或连字符（如 linear-helper）。");
  }
  if (!code.trim()) {
    throw new Error("本地扩展代码内容不能为空。");
  }
  mkdirSync(extensionsDir, { recursive: true });
  const targetPath = join(extensionsDir, `${slug}.ts`);
  writeFileSync(targetPath, `${code.trimEnd()}\n`, "utf8");
  return targetPath;
}

/** The configured package entries, each by the id it is listed and switched by. */
export function configuredIds(settings: PiSettingsFile): readonly string[] {
  return settings.packages.map(packageSourceId);
}

/**
 * The id a package entry is listed and switched by: an absolute path for a local package, the source
 * string itself for `npm:<name>` and git URLs (those must never be turned into a path).
 */
export function packageSourceId(entry: string): string {
  return entry.startsWith("npm:") || /^(?:git:|[a-z][a-z0-9+.-]*:\/\/|git@)/i.test(entry) ? entry : resolve(entry);
}
