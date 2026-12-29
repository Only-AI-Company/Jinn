import type { ArtifactStatus } from "@shared/domain";
import type { ArtifactListFilter, ResourceResolveContext } from "@shared/resourceIpc";
import type { ResourceResolver } from "../domain/resourceResolver";
import { listWorkspaceDirectory } from "../domain/workspaceFileTree";
import type { TaskService } from "../domain/taskService";
import type { ArtifactRepository } from "../storage/artifactRepository";
import type { TrustedIpcHandle } from "./trustedHandle";

export interface ResourceIpcDeps {
  readonly resolver: ResourceResolver;
  readonly tasks: TaskService;
  readonly artifacts: ArtifactRepository;
  readonly onArtifactsChanged?: () => void;
}

/** The renderer's one door to reference labels, routes and file opening. */
export function registerResourceIpcHandlers(deps: ResourceIpcDeps, handle: TrustedIpcHandle): void {
  handle(
    "jinn:resources:resolve",
    (_event, refs: readonly string[], context?: ResourceResolveContext) =>
      deps.resolver.resolve(refs, context),
  );
  handle("jinn:resources:preview", (_event, ref: string, context?: ResourceResolveContext) =>
    deps.resolver.preview(ref, context),
  );
  handle("jinn:resources:open", (_event, ref: string, context?: ResourceResolveContext) =>
    deps.resolver.open(ref, context),
  );
  handle("jinn:resources:reveal", (_event, ref: string, context?: ResourceResolveContext) =>
    deps.resolver.reveal(ref, context),
  );
  handle("jinn:resources:listTasks", () => deps.tasks.listTasks({ limit: 200 }));
  handle("jinn:resources:listArtifacts", () => deps.artifacts.list({ limit: 200 }));
  handle("jinn:resources:pageArtifacts", (_event, filter?: ArtifactListFilter) => deps.artifacts.listPage(filter));
  handle("jinn:resources:taskDetail", async (_event, taskId: string) => {
    const detail = await deps.resolver.taskDetail(taskId);
    if (!detail) return null;
    // One view, two SSOTs: relations come from the resolver, the collaboration card from the
    // task service. An ordinary Task carries `collaboration: null`.
    return { ...detail, collaboration: await deps.tasks.collaborationDetail(taskId) };
  });
  handle(
    "jinn:resources:artifactDetail",
    (_event, artifactId: string, context?: ResourceResolveContext) => deps.resolver.artifactDetail(artifactId, context),
  );
  handle(
    "jinn:resources:updateArtifactStatus",
    async (_event, artifactId: string, status: ArtifactStatus) => {
      const updated = await deps.artifacts.updateStatus(artifactId, status);
      if (updated) deps.onArtifactsChanged?.();
      return updated;
    },
  );
  handle(
    "jinn:resources:listDir",
    (_event, dirPath: string, options?: { readonly includeHidden?: boolean }) =>
      listWorkspaceDirectory(dirPath, options),
  );
}
