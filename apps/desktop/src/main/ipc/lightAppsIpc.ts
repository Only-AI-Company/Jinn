import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { LightAppService } from "../apps/lightAppService";
import type { LightAppRunner } from "../apps/lightAppRunner";
import type { ConfigStore } from "../storage/configStore";
import type { TrustedIpcHandle } from "./trustedHandle";

export interface LightAppsIpcDeps {
  readonly homeDir: string;
  readonly runner: LightAppRunner;
  readonly configStore: ConfigStore;
  /** Opens a folder in the system file manager; resolves the error text, if any. */
  readonly openPath: (path: string) => Promise<string>;
  readonly onChanged?: () => void;
}

export function registerLightAppsIpcHandlers(deps: LightAppsIpcDeps, handle: TrustedIpcHandle): void {
  const appsDir = join(deps.homeDir,"apps");
  const service = new LightAppService(deps.homeDir,deps.runner,deps.configStore);
  handle("jinn:apps:setAutoStart", (_event,id:string,enabled:boolean) => service.setAutoStart(id,enabled));
  handle("jinn:apps:list", () => service.list());
  handle("jinn:apps:launch", (_event,id:string) => service.control(id,"launch"));
  handle("jinn:apps:stop", (_event,id:string) => service.control(id,"stop"));
  handle("jinn:apps:restart", (_event,id:string) => service.control(id,"restart"));
  handle("jinn:apps:uninstall", async (_event, id: string, options?: { readonly confirmed?: boolean }) => {
    const result = await service.uninstall(id, options);
    deps.onChanged?.();
    return result;
  });
  handle("jinn:apps:getLogs", (_event,id:string) => service.logs(id));
  handle("jinn:apps:openAppsDir", async () => {
    mkdirSync(appsDir, { recursive: true });
    const error = await deps.openPath(appsDir);
    if (error) throw new Error(`没能打开应用目录：${error}`);
  });
  handle("jinn:apps:openAppDir", async (_event, id: string) => {
    const error = await deps.openPath(service.require(id).dirPath);
    if (error) throw new Error(`没能打开应用目录：${error}`);
  });
}
