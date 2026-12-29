import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, parse, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

function collectAncestorPackageJson(startDir: string, out: Set<string>): void {
  let current = resolve(startDir);
  const { root } = parse(current);
  while (true) {
    out.add(join(current, "package.json"));
    if (current === root) break;
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
}

/**
 * Discovers host-agnostic `package.json` anchors available to the active Node/Electron runtime:
 * packaged `app.asar`, active package script (`npm_package_json`), runtime entrypoint ancestors
 * (`process.argv[1]`), current working directory ancestors, and this extension's own package tree.
 */
export function discoverRuntimePackageAnchors(moduleUrl: string): readonly string[] {
  const anchors = new Set<string>();

  const resourcesPath =
    typeof process.resourcesPath === "string" && process.resourcesPath.length > 0
      ? process.resourcesPath
      : null;
  if (resourcesPath) {
    anchors.add(join(resourcesPath, "app.asar", "package.json"));
    anchors.add(join(resourcesPath, "package.json"));
  }

  const npmPackageJson = process.env.npm_package_json?.trim();
  if (npmPackageJson && isAbsolute(npmPackageJson)) {
    anchors.add(npmPackageJson);
  }

  const entryArg = process.argv[1]?.trim();
  if (entryArg && isAbsolute(entryArg)) {
    collectAncestorPackageJson(dirname(entryArg), anchors);
  }

  collectAncestorPackageJson(process.cwd(), anchors);
  collectAncestorPackageJson(dirname(fileURLToPath(moduleUrl)), anchors);

  return [...anchors];
}

/** Synchronously requires a runtime dependency from any discovered runtime package anchor. */
export function requireRuntimeModule<T>(
  moduleName: string,
  moduleUrl: string,
  validate: (value: unknown) => value is T,
): T | null {
  for (const anchor of discoverRuntimePackageAnchors(moduleUrl)) {
    if (!existsSync(anchor)) continue;
    try {
      const req = createRequire(anchor);
      const loaded: unknown = req(moduleName);
      if (validate(loaded)) return loaded;
    } catch {
      // Try next runtime anchor.
    }
  }
  return null;
}

/** Dynamically imports an ESM runtime dependency resolved from any discovered runtime package anchor. */
export async function importRuntimeModule<T>(
  moduleName: string,
  moduleUrl: string,
  validate: (value: unknown) => value is T,
): Promise<T | null> {
  try {
    const direct: unknown = await import(moduleName);
    if (validate(direct)) return direct;
  } catch {
    // Fall through to runtime package anchor resolution.
  }

  for (const anchor of discoverRuntimePackageAnchors(moduleUrl)) {
    if (!existsSync(anchor)) continue;
    try {
      const req = createRequire(anchor);
      const resolvedPath = req.resolve(moduleName);
      const loaded: unknown = await import(pathToFileURL(resolvedPath).href);
      if (validate(loaded)) return loaded;
    } catch {
      // Try next runtime anchor.
    }
  }
  return null;
}
