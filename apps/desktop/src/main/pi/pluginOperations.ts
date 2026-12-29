import { existsSync, rmSync } from "node:fs";
import { basename, resolve, sep } from "node:path";
import { DefaultPackageManager } from "@earendil-works/pi-coding-agent";
import type { ManagedExtensionInfo } from "@shared/domain";
import type { PluginOperationResult, PluginUpdateCheck } from "@shared/pluginManagement";
import type { ConfigStore } from "../storage/configStore";
import type { JinnPaths } from "../storage/paths";
import { packageSourceId, resolveConfiguredPackagePaths } from "./extensionSources";
import { loaderSettings } from "./loaderSettings";

/**
 * The plugin lifecycle that needs the package manager: adding, removing, updating, uninstalling,
 * and the local extension files. Kept apart from ExtensionManager so both stay readable; the
 * manager delegates and supplies what only it knows (its cached listing and reload).
 */
export interface PluginOperationDeps {
  readonly paths: JinnPaths;
  readonly configStore: ConfigStore;
  readonly builtinPackagesDir: string;
  readonly cachedExtensions: readonly ManagedExtensionInfo[];
  reload(options?: { readonly probeMcp?: boolean }): Promise<readonly ManagedExtensionInfo[]>;
}

export function createPackageManager(paths: JinnPaths, sources: readonly string[]): DefaultPackageManager {
  return new DefaultPackageManager({
    cwd: paths.homeDir,
    agentDir: paths.piAgentDir,
    settingsManager: loaderSettings(sources),
    // npm and git never prompt; their output goes into the failure message, not the app's log.
    commandOutput: "capture",
  });
}

function configuredSources(deps: PluginOperationDeps): readonly string[] {
  return resolveConfiguredPackagePaths(deps.builtinPackagesDir, deps.configStore.readPiSettings().packages);
}

export async function addPackage(
  deps: PluginOperationDeps,
  packageSource: string,
): Promise<readonly ManagedExtensionInfo[]> {
  const trimmed = packageSource.trim();
  if (!trimmed) throw new Error("扩展包路径或名称不能为空。");
  const settings = deps.configStore.readPiSettings();
  const packages = settings.packages.some((entry) => packageSourceId(entry) === packageSourceId(trimmed))
    ? settings.packages
    : [...settings.packages, trimmed];
  deps.configStore.writePiSettings({ ...settings, packages });
  return deps.reload();
}

/** Takes a package out of the configuration; the files on disk are not touched. */
export async function removePackage(
  deps: PluginOperationDeps,
  id: string,
): Promise<readonly ManagedExtensionInfo[]> {
  const item = deps.cachedExtensions.find((entry) => entry.id === id);
  if (!item) throw new Error(`未找到扩展「${id}」。列表可能已过期，请刷新插件页后重试；现有配置未改动。`);
  if (item.locked || item.sourceKind === "jinn-builtin") {
    throw new Error("内置扩展是应用的一部分，不能移除；不需要它的工具时可以停用。");
  }
  if (item.sourceKind === "local-extension") {
    throw new Error("本地扩展是 `~/.jinn/extensions` 里的一个文件，停用它即可不再加载；文件本身保留。");
  }
  const base = basename(id);
  const settings = deps.configStore.readPiSettings();
  deps.configStore.writePiSettings({
    ...settings,
    packages: settings.packages.filter((entry) => packageSourceId(entry) !== packageSourceId(id)),
    disabledPackages: (settings.disabledPackages ?? []).filter((entry) => entry !== id && basename(entry) !== base),
  });
  return deps.reload();
}

/** Which configured npm/Git packages the package manager says have a newer version. */
export async function checkPluginUpdates(deps: PluginOperationDeps): Promise<PluginUpdateCheck> {
  const checkedAt = new Date().toISOString();
  if (isOfflineMode()) return { offline: true, checkedAt, updates: [] };
  const manager = createPackageManager(deps.paths, configuredSources(deps));
  const updates = await manager.checkForAvailableUpdates();
  return {
    offline: false,
    checkedAt,
    updates: updates.map((update) => ({
      id: packageSourceId(update.source),
      source: update.source,
      displayName: update.displayName,
      type: update.type,
    })),
  };
}

/** Updates one package, or every configured one, then reloads so the new code is what runs. */
export async function updatePlugins(
  deps: PluginOperationDeps,
  id?: string,
): Promise<PluginOperationResult> {
  const settings = deps.configStore.readPiSettings();
  const manager = createPackageManager(
    deps.paths,
    resolveConfiguredPackagePaths(deps.builtinPackagesDir, settings.packages),
  );
  const messages: string[] = [];
  manager.setProgressCallback((event) => {
    if (event.message) messages.push(event.message);
  });
  try {
    if (id) {
      const item = deps.cachedExtensions.find((entry) => entry.id === id);
      if (!item) throw new Error("未找到这个插件；列表可能已过期，请刷新后重试。");
      if (item.sourceKind !== "community-package") {
        throw new Error("只有从 npm 或 Git 安装的插件可以更新；内置和随应用提供的插件随应用更新。");
      }
      const source = settings.packages.find((entry) => packageSourceId(entry) === id);
      if (!source) throw new Error("这个插件不在配置里，无法更新。");
      await manager.update(source);
    } else {
      await manager.update();
    }
    const extensions = await deps.reload({ probeMcp: false });
    return { ok: true, messages, extensions };
  } catch (error) {
    return {
      ok: false,
      messages: [...messages, error instanceof Error ? error.message : String(error)],
      extensions: deps.cachedExtensions,
    };
  }
}

/**
 * Uninstalls a package that came from npm or Git: its files go, then its configuration entry.
 * A local directory is never deleted — only the entry goes, and the message says so.
 */
export async function uninstallPackage(
  deps: PluginOperationDeps,
  id: string,
): Promise<PluginOperationResult> {
  const item = deps.cachedExtensions.find((entry) => entry.id === id);
  if (!item) throw new Error("未找到这个插件；列表可能已过期，请刷新后重试。");
  if (item.sourceKind !== "community-package") {
    throw new Error("只有从 npm 或 Git 安装的插件可以卸载；内置和随应用提供的插件请停用。");
  }
  const settings = deps.configStore.readPiSettings();
  const source = settings.packages.find((entry) => packageSourceId(entry) === id);
  if (!source) throw new Error("这个插件不在配置里，无法卸载。");
  const messages: string[] = [];
  const remote = source.startsWith("npm:") || /^[a-z][a-z0-9+.-]*:\/\/|^git@/iu.test(source);
  if (remote) {
    const manager = createPackageManager(deps.paths, configuredSources(deps));
    manager.setProgressCallback((event) => {
      if (event.message) messages.push(event.message);
    });
    try {
      await manager.remove(source);
      messages.push(`已删除 ${item.name} 的安装文件`);
    } catch (error) {
      messages.push(
        `安装文件未能删除：${error instanceof Error ? error.message : String(error)}；已从列表移除，磁盘上的文件可以手动清理。`,
      );
    }
  } else {
    messages.push("这是本地目录；只从插件列表移除，磁盘文件保留。");
  }
  const extensions = await removePackage(deps, id);
  return { ok: true, messages, extensions };
}

/** Deletes one local extension file, then reloads so its tools are gone. */
export async function deleteLocalExtension(
  deps: PluginOperationDeps,
  id: string,
): Promise<PluginOperationResult> {
  const target = localExtensionPath(deps, id);
  if (!existsSync(target)) throw new Error("文件已经不在了；刷新列表后会更新。");
  rmSync(target);
  const settings = deps.configStore.readPiSettings();
  deps.configStore.writePiSettings({
    ...settings,
    disabledPackages: (settings.disabledPackages ?? []).filter(
      (entry) => resolve(entry) !== target && basename(entry) !== basename(target),
    ),
  });
  const extensions = await deps.reload({ probeMcp: false });
  return { ok: true, messages: [`已删除 ${basename(target)}`], extensions };
}

/** The file a local extension lives in, checked to be inside `~/.jinn/extensions`. */
export function localExtensionPath(deps: PluginOperationDeps, id: string): string {
  const item = deps.cachedExtensions.find((entry) => entry.id === id);
  if (!item || item.sourceKind !== "local-extension") {
    throw new Error("只有本地扩展文件可以打开或删除。");
  }
  const target = resolve(id);
  const dir = resolve(deps.paths.extensionsDir);
  if (target !== dir && !target.startsWith(`${dir}${sep}`)) {
    throw new Error("这个文件不在本地扩展目录里，未做任何改动。");
  }
  return target;
}

/** Pi's own offline switch: no install, update or update check touches the network then. */
function isOfflineMode(): boolean {
  const value = process.env.PI_OFFLINE?.trim().toLowerCase() ?? "";
  return value === "1" || value === "true" || value === "yes";
}
