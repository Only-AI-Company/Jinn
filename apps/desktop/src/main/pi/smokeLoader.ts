import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createAgentSession,
  DefaultResourceLoader,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import { loaderSettings } from "./loaderSettings";
import { retireSession } from "./sessionRetire";

export const BUILTIN_PI_PACKAGE_NAMES = [
  "pi-ext-safety",
  "pi-ext-browser",
  "pi-ext-terminal",
  "pi-ext-partners",
  "pi-ext-inbox",
  "pi-ext-memory",
  "pi-ext-assets",
  "pi-ext-apps",
  "pi-ext-web",
  "pi-ext-t3",
] as const;

export function resolveBuiltinPiPackagesDir(baseDir?: string): string {
  const start = baseDir ?? dirname(fileURLToPath(import.meta.url));
  const resourcesDir = typeof process.resourcesPath === "string" ? resolve(process.resourcesPath, "packages") : null;
  const candidates = [
    ...(resourcesDir ? [resourcesDir] : []),
    resolve(start, "../../../../packages"),
    resolve(start, "../../../packages"),
    resolve(start, "../../packages"),
    resolve(process.cwd(), "../../packages"),
    resolve(process.cwd(), "packages"),
  ];
  for (const candidate of candidates) {
    if (existsSync(resolve(candidate, "pi-ext-safety", "package.json"))) {
      return candidate;
    }
  }
  throw new Error(`Unable to locate Jinn built-in Pi packages directory from ${start}`);
}

export interface PiFoundationSmokeResult {
  readonly loadedExtensionCount: number;
  readonly extensionErrors: readonly string[];
  readonly loadedToolNames: readonly string[];
  readonly loadedSkillNames: readonly string[];
  readonly sessionId: string;
}

/**
 * Verifies in-process Pi 1.8.0 SDK loading (`DefaultResourceLoader` + `createAgentSession`)
 * discovering all 5 Jinn standard Pi Packages and their bundled `SKILL.md` assets.
 */
export async function verifyPiFoundationLoad(options: {
  readonly cwd: string;
  readonly agentDir: string;
  readonly packagesDir?: string;
}): Promise<PiFoundationSmokeResult> {
  const packagesDir = options.packagesDir ?? resolveBuiltinPiPackagesDir();
  const packagePaths = BUILTIN_PI_PACKAGE_NAMES.map((name) => resolve(packagesDir, name));

  const settingsManager = loaderSettings(packagePaths);

  const resourceLoader = new DefaultResourceLoader({
    cwd: options.cwd,
    agentDir: options.agentDir,
    settingsManager,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
  });

  await resourceLoader.reload();

  const { session, extensionsResult } = await createAgentSession({
    cwd: options.cwd,
    agentDir: options.agentDir,
    settingsManager,
    resourceLoader,
    sessionManager: SessionManager.inMemory(options.cwd),
    noTools: "builtin",
  });

  try {
    const loadedToolNames = extensionsResult.extensions
      .flatMap((ext) => Array.from(ext.tools.keys()))
      .sort();
    const loadedSkillNames = resourceLoader
      .getSkills()
      .skills.map((skill) => skill.name)
      .sort();
    const extensionErrors = extensionsResult.errors.map((err) => `${err.path}: ${err.error}`);

    return {
      loadedExtensionCount: extensionsResult.extensions.length,
      extensionErrors,
      loadedToolNames,
      loadedSkillNames,
      sessionId: session.sessionId,
    };
  } finally {
    await retireSession(session);
  }
}
