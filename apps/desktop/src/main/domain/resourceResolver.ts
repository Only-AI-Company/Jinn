/**
 * Resolves `kind:target` references into what a person sees: a label, a status line, a route or an
 * action. Each kind is looked up through the domain that owns it; this file never invents a table,
 * a cache or a second capability registry.
 *
 * The renderer only follows the route/action returned here. That is why a plugin rename, a goal
 * retitle or a moved file cannot break a link: the address stays `kind:target`, the label is read
 * fresh, and the destination is decided by the owning domain.
 */

import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import type {
  ArtifactDetailView,
  DetailArtifactRef,
  DetailJobRef,
  DetailRunRef,
  DetailTaskRef,
  ResourceBadge,
  ResourcePreviewData,
  ResourceView,
  ResourceResolveContext,
  ResourceRoute,
  TaskDetailView,
} from "@shared/resourceIpc";
import { readFilePreview } from "./resourcePreview";
import type { ResourceRef } from "@shared/resourceRefs";
import { findResourceRefs, formatResourceRef, parseResourceRef, replaceResourceRefs, resourceKindLabel } from "@shared/resourceRefs";
import type { AttachmentService } from "../attachments/attachmentService";
import { LightAppRegistry } from "../apps/lightAppRegistry";
import type { MemoryService } from "../memory/memoryService";
import type { PartnerManager } from "../partners/partnerManager";
import type { ExtensionManager } from "../pi/extensionManager";
import { storedUserMessages } from "../pi/messageEntries";
import type { ProviderManager } from "../providers/providerManager";
import type { ApprovalService } from "../safety/approvalService";
import { checkReadPathPolicy } from "../safety/pathPolicy";
import type { ConfigStore } from "../storage/configStore";
import type { JinnPaths } from "../storage/paths";
import type { JinnRepositories } from "../storage/repositories";
import type { PartnerJobStatus, TaskRecord } from "@shared/domain";
import type { TaskRepository } from "../storage/taskRepository";
import type { ArtifactRepository } from "../storage/artifactRepository";
import { ARTIFACT_BADGES, ARTIFACT_KIND_LABELS, PARTNER_JOB_BADGES, TASK_BADGES } from "@shared/resourceLabels";
import { PROPOSAL_STATUS_LABELS } from "@shared/proposalStatus";

export interface ResourceShell {
  openPath(path: string): Promise<string>;
  openExternal(url: string): Promise<void>;
  showItemInFolder(path: string): void;
}

export interface ResourceResolverDeps {
  readonly repos: JinnRepositories;
  readonly tasks: TaskRepository;
  readonly artifacts: ArtifactRepository;
  readonly configStore: ConfigStore;
  readonly memoryService: MemoryService;
  readonly extensionManager: ExtensionManager;
  readonly providerManager: ProviderManager;
  readonly partnerManager: PartnerManager;
  readonly approvalService: ApprovalService;
  readonly attachmentService: AttachmentService;
  readonly paths: JinnPaths;
  readonly assetService?: Pick<import("../../../../../packages/host-sdk/src/assetContract").AssetApi, "getById">;
  /** Injected so the resolver can be exercised without Electron. */
  readonly shell: ResourceShell;
}

const FILE_MISSING = "文件不存在，可能已被移动或删除；引用本身没有改动。";

function route(page: ResourceRoute["page"], extra?: Omit<ResourceRoute, "page">): ResourceRoute {
  return extra ? { page, ...extra } : { page };
}

function short(text: string, max = 90): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length <= max ? clean : `${clean.slice(0, max - 1)}…`;
}

function missing(ref: ResourceRef, detail?: string): ResourceView {
  return {
    ref: formatResourceRef(ref),
    kind: ref.kind,
    target: ref.target,
    label: `[未知${resourceKindLabel(ref.kind)}]`,
    detail: detail ?? ref.target,
    missing: true,
  };
}

function found(
  ref: ResourceRef,
  label: string,
  detail: string | undefined,
  destination: ResourceRoute | undefined,
  action?: ResourceView["action"],
  badge?: ResourceBadge,
): ResourceView {
  return {
    ref: formatResourceRef(ref),
    kind: ref.kind,
    target: ref.target,
    label: label.trim() || ref.target,
    ...(detail ? { detail } : {}),
    missing: false,
    ...(badge ? { badge } : {}),
    ...(destination ? { route: destination } : {}),
    ...(action ? { action } : {}),
  };
}

export class ResourceResolver {
  constructor(private readonly deps: ResourceResolverDeps) {}

  /** Resolves a batch in the order asked; duplicate and malformed strings are ignored. */
  async resolve(
    refs: readonly string[],
    context: ResourceResolveContext = {},
  ): Promise<readonly ResourceView[]> {
    const parsed: ResourceRef[] = [];
    const seen = new Set<string>();
    for (const raw of refs) {
      const ref = parseResourceRef(raw);
      if (!ref) continue;
      const key = formatResourceRef(ref);
      if (seen.has(key)) continue;
      seen.add(key);
      parsed.push(ref);
    }
    return Promise.all(parsed.map((ref) => this.resolveOne(ref, context)));
  }

  private async resolveOne(ref: ResourceRef, context: ResourceResolveContext): Promise<ResourceView> {
    switch (ref.kind) {
      case "partner": return this.partner(ref);
      case "provider": return this.provider(ref);
      case "file": return this.file(ref, context);
      case "attachment": return this.attachment(ref);
      case "blob": return this.blob(ref);
      case "note": return this.note(ref);
      case "memory": return this.memory(ref);
      case "skill": return this.skill(ref);
      case "goal": return this.goal(ref);
      case "rhythm": return this.rhythm(ref);
      case "inbox": return this.inbox(ref);
      case "thread": return this.thread(ref);
      case "message": return this.message(ref);
      case "model": return this.model(ref);
      case "mcp": return this.mcp(ref);
      case "extension": return this.extension(ref);
      case "approval": return this.approval(ref);
      case "proposal": return this.proposal(ref);
      case "job": return this.job(ref);
      case "task": return this.task(ref);
      case "artifact": return this.artifact(ref, context);
      case "app": return this.lightApp(ref);
      case "asset": return this.asset(ref);
      case "url": return this.url(ref);
    }
  }

  private async asset(ref: ResourceRef): Promise<ResourceView> {
    if (!this.deps.assetService) return missing(ref, "资产服务未接入。");
    try {
      const record = await this.deps.assetService.getById(ref.target);
      if (!record) return missing(ref);
      return found(ref, record.name, `${record.type} · ${short(record.locator, 70)}`, route("assets"));
    } catch {
      return missing(ref, "读取资产详情失败，请稍后重试。");
    }
  }

  private partner(ref: ResourceRef): ResourceView {
    const partner = this.deps.partnerManager.listPartners().find((entry) => entry.id === ref.target);
    if (!partner) return missing(ref);
    return found(
      ref,
      partner.name,
      partner.description || (partner.role === "boss" ? "主 Agent" : "伙伴"),
      route("partners"),
    );
  }

  private async provider(ref: ResourceRef): Promise<ResourceView> {
    const providers = await this.deps.providerManager.listProviders();
    const provider = providers.find((entry) => entry.id === ref.target);
    if (!provider) return missing(ref);
    return found(ref, provider.name, `${provider.api} · ${provider.modelCount} 个模型`, route("settings", { settingsTab: "models" }));
  }

  private file(ref: ResourceRef, context: ResourceResolveContext): ResourceView {
    const target = this.resolveFilePath(ref.target, context);
    if (!target.ok) return missing(ref, target.reason);
    try {
      const info = statSync(target.path);
      return found(
        ref,
        basename(target.path),
        `${info.isDirectory() ? "目录" : "文件"} · ${target.path}`,
        undefined,
        "open",
      );
    } catch {
      return missing(ref, FILE_MISSING);
    }
  }

  private attachment(ref: ResourceRef): ResourceView {
    try {
      const record = this.deps.attachmentService.resolveAttachmentById(ref.target);
      return found(ref, record.name, `${record.mimeType} · ${record.size} B`, undefined, "open");
    } catch {
      return missing(ref, "附件已不存在，可能已被清理；引用本身没有改动。");
    }
  }

  private blob(ref: ResourceRef): ResourceView {
    const target = this.resolveBlobPath(ref.target);
    if (!target.ok) return missing(ref, target.reason);
    return found(ref, basename(target.path), `Blob · ${target.path}`, undefined, "open");
  }

  private note(ref: ResourceRef): ResourceView {
    const note = this.deps.configStore.listTopicNotes().find((entry) => entry.topic === ref.target);
    if (!note) return missing(ref);
    return found(ref, note.topic, note.preview ? short(note.preview) : "空笔记", route("memory"));
  }

  private memory(ref: ResourceRef): ResourceView {
    const entry = this.deps.memoryService.activeEntries().find((item) => item.id === ref.target);
    if (!entry) return missing(ref);
    return found(ref, short(entry.content, 100), `${entry.kind} · ${entry.status}`, route("memory"));
  }

  private skill(ref: ResourceRef): ResourceView {
    const skill = this.deps.extensionManager.listSkills().find((entry) => entry.name === ref.target);
    if (!skill) return missing(ref);
    // Rollout 06c: skills now resolve to their settings page (the same facts as the memory tab).
    return found(ref, skill.name, short(skill.description), route("settings", { settingsTab: "skills" }));
  }

  private async goal(ref: ResourceRef): Promise<ResourceView> {
    const goal = await this.deps.repos.getGoal(ref.target);
    if (!goal) return missing(ref);
    return found(ref, goal.title, `${goal.status}${goal.stage ? ` · ${goal.stage}` : ""}`, route("goals"));
  }

  private async rhythm(ref: ResourceRef): Promise<ResourceView> {
    const rhythm = await this.deps.repos.getRhythm(ref.target);
    if (!rhythm) return missing(ref);
    return found(ref, rhythm.title, `${rhythm.cronExpr}${rhythm.enabled ? "" : " · 已暂停"}`, route("goals"));
  }

  private async inbox(ref: ResourceRef): Promise<ResourceView> {
    const item = await this.deps.repos.getInboxItem(ref.target);
    if (!item) return missing(ref);
    return found(ref, item.title, `${item.status} · ${item.sourceExtensionId}`, route("inbox"));
  }

  private async thread(ref: ResourceRef): Promise<ResourceView> {
    const thread = await this.deps.repos.getThread(ref.target);
    if (!thread) return missing(ref);
    const goal = thread.goalId ? await this.deps.repos.getGoal(thread.goalId) : null;
    const detail = [
      thread.state,
      goal ? `目标：${goal.title}（${goal.status}）` : null,
      thread.workspacePath ? `目录：${thread.workspacePath}` : null,
    ]
      .filter(Boolean)
      .join(" · ");
    return found(ref, thread.title, short(detail), route("chat", { threadId: thread.id }));
  }

  /** A message is text, not a file: it is shown by its first line and leads back to its conversation. */
  private async message(ref: ResourceRef): Promise<ResourceView> {
    const separator = ref.target.lastIndexOf("/");
    const thread = await this.deps.repos.getThread(ref.target.slice(0, separator));
    if (!thread) return missing(ref, "对话已不存在，这条消息的原文随之不可读；引用本身没有改动。");
    const match = storedUserMessages(thread).filter((message) => message.ref === formatResourceRef(ref)).at(-1);
    if (!match) return missing(ref, "对话记录里没有与这个地址匹配的消息；它可能已被删除。");
    return found(ref, short(match.text, 60) || "（空消息）", `${thread.title} · ${match.timestamp}`, route("chat", { threadId: thread.id }));
  }

  private async model(ref: ResourceRef): Promise<ResourceView> {
    const separator = ref.target.indexOf("/");
    if (separator <= 0) return missing(ref, "模型引用应为 provider/modelId。");
    const providerId = ref.target.slice(0, separator);
    const modelId = ref.target.slice(separator + 1);
    const detail = await this.deps.providerManager.getProviderDetail(providerId);
    const model = detail?.models.find((entry) => entry.id === modelId);
    if (!detail || !model) return missing(ref);
    return found(
      ref,
      model.name || model.id,
      `${detail.name} · ${model.id}`,
      route("settings", { settingsTab: "models" }),
    );
  }

  private async mcp(ref: ResourceRef): Promise<ResourceView> {
    const entry = this.deps.extensionManager
      .listExtensions()
      .find((item) => item.id === `mcp:${ref.target}` || item.name === ref.target);
    if (!entry) return missing(ref);
    return found(ref, entry.name, entry.status, route("settings", { settingsTab: "mcp" }));
  }

  private async extension(ref: ResourceRef): Promise<ResourceView> {
    // A source remembers the package by its name; the listing may key the same package by its path.
    // Both are stable addresses the domain knows how to map; the page never has to guess.
    const entry = this.deps.extensionManager
      .listExtensions()
      .find((item) => item.id === ref.target || item.name === ref.target);
    if (!entry) return missing(ref);
    return found(
      ref,
      entry.name,
      `${entry.status}${entry.version ? ` · ${entry.version}` : ""}`,
      route("settings", { settingsTab: entry.sourceKind === "mcp-server" ? "mcp" : "plugins" }),
    );
  }

  private async approval(ref: ResourceRef): Promise<ResourceView> {
    const approval = (await this.deps.approvalService.listPending()).find((item) => item.id === ref.target);
    if (!approval) return missing(ref, "审批已处理或已过期。");
    return found(
      ref,
      short(approval.actionSummary, 100),
      `${approval.toolName} · ${approval.status}`,
      route("chat", { threadId: approval.threadId }),
    );
  }

  private async proposal(ref: ResourceRef): Promise<ResourceView> {
    const proposal = await this.deps.repos.proposals.findById(ref.target);
    if (!proposal) return missing(ref, "这一步的提案已不在了。");
    return found(
      ref,
      short(proposal.actionSummary, 100),
      `${proposal.toolName} · ${PROPOSAL_STATUS_LABELS[proposal.status]}`,
      route("chat", { threadId: proposal.threadId }),
    );
  }

  private async job(ref: ResourceRef): Promise<ResourceView> {
    const job = await this.deps.repos.getPartnerJob(ref.target);
    if (!job) return missing(ref);
    const partner = this.deps.partnerManager.listPartners().find((entry) => entry.id === job.partnerId);
    const badge = PARTNER_JOB_BADGES[job.status];
    const partnerLabel = partner?.name ?? job.partnerId;
    return found(
      ref,
      `${partnerLabel} · ${badge.label}`,
      short(job.resultSummary?.trim() || job.prompt, 120),
      route("partners"),
      undefined,
      badge,
    );
  }

  private async task(ref: ResourceRef): Promise<ResourceView> {
    const task = await this.deps.tasks.get(ref.target);
    if (!task) return missing(ref, "任务已不存在；引用本身没有改动。");
    const detail = [task.progressSummary, task.nextAction ? `下一步：${task.nextAction}` : null, task.blockedReason]
      .filter(Boolean)
      .join(" · ");
    // A reference locates the record itself in the library (detail opens there), not just a page.
    return found(ref, task.title, short(detail || task.description || "暂无进展"), route("resources"), undefined, TASK_BADGES[task.status]);
  }

  private async artifact(ref: ResourceRef, context: ResourceResolveContext): Promise<ResourceView> {
    const artifact = await this.deps.artifacts.get(ref.target);
    if (!artifact) return missing(ref, "产物记录已不存在；引用本身没有改动。");
    const thread = await this.deps.repos.getThread(artifact.threadId);
    // Goal comes only from the artifact's own goal_id; a thread's goal is not this artifact's goal.
    const goal = artifact.goalId ? await this.deps.repos.getGoal(artifact.goalId) : null;
    const destination = route("resources");
    if (safeHttpUrl(artifact.location)) {
      const linkDetail = [
        ARTIFACT_KIND_LABELS[artifact.kind],
        goal ? `目标：${goal.title}（${goal.status}）` : null,
        artifact.summary,
      ]
        .filter(Boolean)
        .join(" · ");
      return found(
        ref,
        artifact.title,
        short(linkDetail),
        destination,
        "open",
        ARTIFACT_BADGES[artifact.status],
      );
    }
    const target = this.resolveFilePath(artifact.location, { cwd: thread?.workspacePath ?? context.cwd });
    const available = artifact.status !== "missing" && target.ok;
    const detail = [
      ARTIFACT_KIND_LABELS[artifact.kind],
      goal ? `目标：${goal.title}（${goal.status}）` : null,
      artifact.summary,
      available ? "" : (target.ok ? "文件缺失" : target.reason),
    ]
      .filter(Boolean).join(" · ");
    // The badge follows the file we just checked, not only the recorded status: a verified record
    // whose file is gone must not read as a success.
    const badge: ResourceBadge = available ? ARTIFACT_BADGES[artifact.status] : { label: "文件缺失", tone: "warning" };
    return found(ref, artifact.title, short(detail || artifact.location), destination, available ? "open" : undefined, badge);
  }

  private async jobRef(jobId: string | null): Promise<DetailJobRef | null> {
    if (!jobId) return null;
    const ref = await this.deps.tasks.findPartnerJobRef(jobId);
    if (!ref) return null;
    return { id: ref.id, status: ref.status as PartnerJobStatus, partnerId: ref.partnerId };
  }

  private async taskRef(taskId: string | null): Promise<DetailTaskRef | null> {
    if (!taskId) return null;
    const task: TaskRecord | null = await this.deps.tasks.get(taskId);
    return task ? { id: task.id, title: task.title, status: task.status } : null;
  }

  private async runRef(runId: string | null): Promise<DetailRunRef | null> {
    if (!runId || typeof this.deps.repos.pageRunTelemetry !== "function") return null;
    const page = await this.deps.repos.pageRunTelemetry({ runId, limit: 1 });
    const run = page.items[0];
    return run
      ? {
          id: run.id,
          status: run.status,
          triggerSource: run.triggerSource,
          modelId: run.modelId,
          createdAt: run.createdAt,
          finishedAt: run.finishedAt ?? null,
          lastStepSummary: run.lastStepSummary ?? null,
        }
      : null;
  }

  async taskDetail(taskId: string): Promise<TaskDetailView | null> {
    const task = await this.deps.tasks.get(taskId);
    if (!task) return null;
    const [goal, thread, parent, partnerJob, children, artifactsPage, runsPage] = await Promise.all([
      task.goalId ? this.deps.repos.getGoal(task.goalId) : Promise.resolve(null),
      task.threadId ? this.deps.repos.getThread(task.threadId) : Promise.resolve(null),
      this.taskRef(task.parentTaskId),
      this.jobRef(task.partnerJobId),
      this.deps.tasks.listPage({ parentTaskId: task.id, limit: 50 }),
      typeof this.deps.artifacts.listPage === "function"
        ? this.deps.artifacts.listPage({ taskId: task.id, limit: 20 })
        : Promise.resolve({ items: [], total: 0 }),
      typeof this.deps.repos.pageRunTelemetry === "function"
        ? this.deps.repos.pageRunTelemetry({ taskId: task.id, limit: 20 })
        : Promise.resolve({ items: [], total: 0 }),
    ]);
    const artifacts: readonly DetailArtifactRef[] = artifactsPage.items.map((item) => ({
      id: item.id,
      title: item.title,
      kind: item.kind,
      status: item.status,
      location: item.location,
      createdAt: item.createdAt,
    }));
    const runs: readonly DetailRunRef[] = runsPage.items.map((run) => ({
      id: run.id,
      status: run.status,
      triggerSource: run.triggerSource,
      modelId: run.modelId,
      createdAt: run.createdAt,
      finishedAt: run.finishedAt ?? null,
      lastStepSummary: run.lastStepSummary ?? null,
    }));
    return {
      task,
      // The collaboration side is composed by the IPC layer (the resolver only owns relations),
      // so the resolver's own view reports "none" here.
      collaboration: null,
      goal: goal ? { id: goal.id, title: goal.title, status: goal.status } : null,
      goalMissing: Boolean(task.goalId && !goal),
      thread: thread ? { id: thread.id, title: thread.title } : null,
      threadMissing: Boolean(task.threadId && !thread),
      parent,
      parentMissing: Boolean(task.parentTaskId && !parent),
      partnerJob,
      partnerJobMissing: Boolean(task.partnerJobId && !partnerJob),
      children: children.items,
      childrenTotal: children.total,
      artifacts,
      artifactsTotal: artifactsPage.total,
      runs,
      runsTotal: runsPage.total,
    };
  }

  async artifactDetail(artifactId: string, context: ResourceResolveContext = {}): Promise<ArtifactDetailView | null> {
    const artifact = await this.deps.artifacts.get(artifactId);
    if (!artifact) return null;
    const [goal, thread, task, run, partnerJob] = await Promise.all([
      artifact.goalId ? this.deps.repos.getGoal(artifact.goalId) : Promise.resolve(null),
      artifact.threadId ? this.deps.repos.getThread(artifact.threadId) : Promise.resolve(null),
      this.taskRef(artifact.taskId ?? null),
      this.runRef(artifact.runId ?? null),
      this.jobRef(artifact.partnerJobId),
    ]);
    const url = safeHttpUrl(artifact.location);
    let location: ArtifactDetailView["location"];
    if (url) {
      location = {
        kind: "url",
        available: artifact.status !== "missing",
        detail: url,
        resolvedPath: null,
        reason: artifact.status === "missing" ? "产物记录已标记为缺失。" : null,
      };
    } else {
      const target = this.resolveFilePath(artifact.location, { cwd: thread?.workspacePath ?? context.cwd });
      const statusMissing = artifact.status === "missing";
      location = {
        kind: "file",
        available: !statusMissing && target.ok,
        detail: artifact.location,
        resolvedPath: target.ok ? target.path : null,
        reason: statusMissing ? "产物记录已标记为缺失。" : target.ok ? null : target.reason,
      };
    }
    return {
      artifact,
      goal: goal ? { id: goal.id, title: goal.title, status: goal.status } : null,
      goalMissing: Boolean(artifact.goalId && !goal),
      thread: thread ? { id: thread.id, title: thread.title } : null,
      threadMissing: Boolean(artifact.threadId && !thread),
      task,
      taskMissing: Boolean(artifact.taskId && !task),
      run,
      runMissing: Boolean(artifact.runId && !run),
      partnerJob,
      partnerJobMissing: Boolean(artifact.partnerJobId && !partnerJob),
      location,
    };
  }

  private lightApp(ref: ResourceRef): ResourceView {
    const entry = new LightAppRegistry(join(this.deps.paths.homeDir, "apps")).find(ref.target);
    if (!entry) return missing(ref, "轻应用不存在或缺少 app.json。");
    const detail = entry.errorMessage ?? (entry.description || (entry.kind === "service" ? "服务型轻应用" : "静态轻应用"));
    return found(ref, entry.name, short(detail), route("apps"));
  }

  private url(ref: ResourceRef): ResourceView {
    const url = safeHttpUrl(ref.target);
    if (!url) return missing(ref, "只支持 http(s) 网址。");
    return found(ref, url, "外部网址", undefined, "external");
  }

  /**
   * Replaces `{{kind:target}}` with `[kind:target｜label]` for a model prompt. The stable id stays
   * in the text, so the model can still use the owning domain's tool; the label is only context.
   *
   * `inbox` and `url` are left as written: their labels are external data (a mail subject, a page
   * title) and must not be promoted into trusted text. The inbox blocks carry the title as
   * untrusted data, and the UI resolves the label for the person.
   */
  async renderText(text: string, context: ResourceResolveContext = {}): Promise<string> {
    const refs = findResourceRefs(text);
    // External-data kinds keep their address only; there is no label to look up for the prompt.
    const labelled = refs.filter((ref) => ref.kind !== "inbox" && ref.kind !== "url");
    if (labelled.length === 0) return text;
    const views = await this.resolve(labelled.map(formatResourceRef), context);
    const byRef = new Map(views.map((view) => [view.ref, view]));
    return replaceResourceRefs(text, (ref, raw) => {
      if (ref.kind === "inbox" || ref.kind === "url") return raw;
      const view = byRef.get(formatResourceRef(ref));
      return view && !view.missing ? `[${formatResourceRef(ref)}｜${view.label}]` : raw;
    });
  }

  async preview(raw: string, context: ResourceResolveContext = {}): Promise<ResourcePreviewData> {
    const resolved = await this.resolveOpenableTarget(raw, context);
    if (resolved.kind === "url") {
      return { kind: "external_only", name: resolved.url, path: resolved.url, reason: "外部网址，请用浏览器打开。" };
    }
    return readFilePreview(resolved.path);
  }

  async open(raw: string, context: ResourceResolveContext = {}): Promise<void> {
    const resolved = await this.resolveOpenableTarget(raw, context);
    if (resolved.kind === "url") {
      await this.deps.shell.openExternal(resolved.url);
      return;
    }
    const failure = await this.deps.shell.openPath(resolved.path);
    if (failure) {
      throw new Error(
        `无法用默认应用打开「${basename(resolved.path)}」（${failure}）。可以在 Finder 里手动打开，或为这种文件换一个默认应用；原文件未受影响。`,
      );
    }
  }

  async reveal(raw: string, context: ResourceResolveContext = {}): Promise<void> {
    const resolved = await this.resolveOpenableTarget(raw, context);
    if (resolved.kind === "url") throw new Error("网址没有 Finder 位置；请直接打开。");
    this.deps.shell.showItemInFolder(resolved.path);
  }

  private async resolveOpenableTarget(
    raw: string,
    context: ResourceResolveContext,
  ): Promise<{ readonly kind: "url"; readonly url: string } | { readonly kind: "path"; readonly path: string }> {
    const ref = parseResourceRef(raw);
    if (!ref) throw new Error("无法识别的引用；没有打开任何内容。");
    if (ref.kind === "url") {
      const url = safeHttpUrl(ref.target);
      if (!url) throw new Error("只支持 http(s) 网址；没有打开任何内容。");
      return { kind: "url", url };
    }
    if (ref.kind === "artifact") {
      const artifact = await this.deps.artifacts.get(ref.target);
      if (!artifact) throw new Error("产物记录已不存在；没有打开任何内容。");
      const url = safeHttpUrl(artifact.location);
      if (url) return { kind: "url", url };
      const thread = await this.deps.repos.getThread(artifact.threadId);
      const target = this.resolveFilePath(artifact.location, { cwd: thread?.workspacePath ?? context.cwd });
      if (!target.ok) throw new Error(target.reason);
      return { kind: "path", path: target.path };
    }
    return { kind: "path", path: this.openTarget(ref, context).path };
  }

  private openTarget(ref: ResourceRef, context: ResourceResolveContext): { readonly path: string } {
    if (ref.kind === "file") {
      const target = this.resolveFilePath(ref.target, context);
      if (!target.ok) throw new Error(target.reason);
      return { path: target.path };
    }
    if (ref.kind === "blob") {
      const target = this.resolveBlobPath(ref.target);
      if (!target.ok) throw new Error(target.reason);
      return { path: target.path };
    }
    if (ref.kind === "attachment") {
      return { path: this.deps.attachmentService.materializeOpenableCopy(ref.target) };
    }
    throw new Error("这个引用没有可打开的文件；请在应用内点击。");
  }

  private resolveFilePath(
    raw: string,
    context: ResourceResolveContext,
  ): { readonly ok: true; readonly path: string } | { readonly ok: false; readonly reason: string } {
    // A file address may carry a line anchor (`path#L12`, `path#L12-L30`) the way a model naturally
    // writes one; the anchor names a position inside the file, never part of its name. Strip it
    // before the policy check and existence test — a defined grammar, not a per-message special case.
    const path = raw.replace(/#L\d+(?:-L?\d+)*$/u, "");
    const relativeTarget = !path.startsWith("~/") && !path.startsWith("/") && !path.startsWith("file://");
    if (relativeTarget && !context.cwd) {
      return { ok: false, reason: "相对路径需要先绑定对话工作目录；引用本身没有改动。" };
    }
    const check = checkReadPathPolicy(path, context.cwd ?? homedir(), homedir());
    if (!check.allowed) return { ok: false, reason: check.reason ?? "这个路径不允许打开。" };
    if (!existsSync(check.canonicalPath)) return { ok: false, reason: FILE_MISSING };
    return { ok: true, path: check.canonicalPath };
  }

  private resolveBlobPath(
    raw: string,
  ): { readonly ok: true; readonly path: string } | { readonly ok: false; readonly reason: string } {
    const expanded = raw.startsWith("~/") ? join(homedir(), raw.slice(2)) : raw;
    const path = resolve(expanded);
    const rel = relative(this.deps.paths.blobsDir, path);
    if (rel.startsWith("..") || isAbsolute(rel)) {
      return { ok: false, reason: "Blob 引用只能指向 Jinn 的 blob 目录。" };
    }
    if (!existsSync(path)) return { ok: false, reason: FILE_MISSING };
    return { ok: true, path };
  }
}

function safeHttpUrl(raw: string): string | null {
  try {
    const url = new URL(raw);
    return url.protocol === "http:" || url.protocol === "https:" ? url.toString() : null;
  } catch {
    return null;
  }
}
