import { existsSync, lstatSync, realpathSync, rmSync } from "node:fs";
import { join, relative } from "node:path";
import type { LightAppAction, LightAppView } from "@shared/hostBridge";
import type { LightAppUninstallResult } from "@shared/lightApps";
import { LIGHT_APP_ID_PATTERN, LightAppRegistry, type LightAppEntry } from "./lightAppRegistry";
import type { LightAppRunner, LightAppRuntime } from "./lightAppRunner";
import type { ConfigStore } from "../storage/configStore";

/** One read/control contract for the UI and Agent. All state lives in the existing registry/runner. */
export class LightAppService {
  constructor(private readonly homeDir: string, private readonly runner: LightAppRunner, private readonly config: ConfigStore) {}
  private registry() { return new LightAppRegistry(join(this.homeDir,"apps")); }
  private view(entry: LightAppEntry, runtime = this.runner.getRuntime(entry.id), preferRuntimeStatus = false): LightAppView {
    const status = preferRuntimeStatus
      ? runtime.status
      : runtime.status === "running" || runtime.status === "starting"
        ? runtime.status
        : entry.errorMessage
          ? "error"
          : runtime.status;
    return {
      id:entry.id,name:entry.name,description:entry.description,icon:entry.icon,kind:entry.kind,dirPath:entry.dirPath,
      manifestValid:!entry.errorMessage,autoStart:this.config.autoStartLightAppIds().includes(entry.id),
      status,url:runtime.status === "running" ? runtime.url : null,
      errorMessage:entry.errorMessage ?? runtime.errorMessage,
    };
  }
  require(id: string): LightAppEntry {
    const entry = this.registry().find(id);
    if (!entry) throw new Error(`没有找到轻应用「${id}」。它可能已被删除或改名；刷新列表后再试。`);
    return entry;
  }
  list(): readonly LightAppView[] { return this.registry().list().map(entry=>this.view(entry)); }
  get(id: string): LightAppView | null {
    const entry=this.registry().find(id);
    return entry ? this.view(entry) : null;
  }
  async control(id: string, action: LightAppAction): Promise<LightAppView> {
    const found = this.registry().find(id);
    if (action === "stop") {
      if (!found) {
        const existingRuntime = this.runner.getRuntime(id);
        if (existingRuntime.status === "stopped") {
          throw new Error(`没有找到轻应用「${id}」。它可能已被删除或改名；刷新列表后再试。`);
        }
        const stopped = await this.runner.stop(id);
        return {
          id,
          name: id,
          description: "目录已移除，孤儿运行实例已停止。",
          icon: null,
          kind: "static",
          dirPath: join(this.homeDir, "apps", id),
          manifestValid: false,
          autoStart: this.config.autoStartLightAppIds().includes(id),
          status: stopped.status,
          url: stopped.url,
          errorMessage: stopped.errorMessage,
        };
      }
      const runtime = await this.runner.stop(id);
      return this.view(found, runtime, true);
    }
    const entry = found ?? this.require(id);
    if (entry.errorMessage) throw new Error(entry.errorMessage);
    let runtime: LightAppRuntime;
    switch(action) {
      case "launch": runtime=await this.runner.launch(entry); break;
      case "restart": runtime=await this.runner.restart(entry); break;
      default: throw new Error("无效的轻应用操作。");
    }
    return this.view(entry,runtime);
  }
  setAutoStart(id:string,enabled:boolean): LightAppView {
    if(typeof enabled!=="boolean")throw new Error("启动策略无效。");
    const entry=this.require(id);
    if(enabled&&entry.errorMessage)throw new Error(entry.errorMessage);
    this.config.setLightAppAutoStart(id,enabled);
    return this.view(entry);
  }
  logs(id:string): readonly string[] { this.require(id); return this.runner.getLogs(id); }

  /**
   * Uninstalls a light app in deterministic order: stop live runtime -> remove app folder under
   * `~/.jinn/apps/<id>` (refusing symlinks or escapes) -> clear `autoStartLightAppIds`.
   */
  async uninstall(id: string, options?: { readonly confirmed?: boolean }): Promise<LightAppUninstallResult> {
    if (!LIGHT_APP_ID_PATTERN.test(id)) {
      throw new Error(`无效的轻应用 id「${id}」；未改动任何文件。`);
    }
    if (options?.confirmed !== true) {
      throw new Error("卸载轻应用前需要明确确认（将停止运行实例、移除应用目录并清理自启配置）；未改动任何文件。");
    }
    const appsDir = join(this.homeDir, "apps");
    const targetDir = join(appsDir, id);
    const runtimeBefore = this.runner.getRuntime(id);
    const hadAutoStart = this.config.autoStartLightAppIds().includes(id);

    let dirExists = false;
    try {
      const stat = lstatSync(targetDir);
      if (stat.isSymbolicLink()) {
        throw new Error("轻应用目录是符号链接，为防误删外部目录已拒绝卸载；请手动处理该链接。");
      }
      if (!stat.isDirectory()) {
        throw new Error("目标路径不是轻应用目录，已拒绝卸载；未改动任何文件。");
      }
      const realAppsDir = realpathSync(appsDir);
      const realTarget = realpathSync(targetDir);
      if (relative(realAppsDir, realTarget) !== id) {
        throw new Error("轻应用实际路径超出 ~/.jinn/apps 目录范围，已拒绝卸载；未改动任何文件。");
      }
      dirExists = true;
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      if (code !== "ENOENT") throw error;
    }

    if (!dirExists && runtimeBefore.status === "stopped" && !hadAutoStart) {
      throw new Error(`没有找到轻应用「${id}」。它可能已被卸载或移除；刷新列表后再试。`);
    }

    let stoppedRuntime = false;
    if (runtimeBefore.status !== "stopped") {
      await this.runner.stop(id);
      stoppedRuntime = true;
    }

    let removedDirectory = false;
    if (dirExists && existsSync(targetDir)) {
      rmSync(targetDir, { recursive: true, force: true });
      removedDirectory = true;
    }

    if (hadAutoStart) {
      this.config.setLightAppAutoStart(id, false);
    }

    return {
      uninstalled: true,
      id,
      dirPath: targetDir,
      stoppedRuntime,
      removedDirectory,
      clearedAutoStart: hadAutoStart,
    };
  }
}
