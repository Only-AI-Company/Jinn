/**
 * Resolved resource references: the renderer's view of a `kind:target` address.
 *
 * The owning domain decides the label, whether the target still exists, where a click goes, and
 * whether the reference opens something outside the app. The renderer never guesses a route from
 * a name or a string prefix.
 */

import type { ArtifactRecord, PartnerJobStatus, RunTelemetryRecord, TaskRecord } from "./domain";
import type { TaskCollaborationDetailView } from "./taskIpc";
import type { CursorPage } from "./pagination";
import type { ResourceKind } from "./resourceRefs";

export type ResourcePage = "chat" | "inbox" | "goals" | "partners" | "memory" | "assets" | "apps" | "resources" | "settings";
export type ResourceSettingsTab =
  | "models"
  | "plugins"
  | "skills"
  | "mcp"
  | "browser"
  | "appearance"
  | "telemetry"
  | "backup";

/** Where a reference goes inside the app. A domain supplies this; the chip only follows it. */
export interface ResourceRoute {
  readonly page: ResourcePage;
  readonly settingsTab?: ResourceSettingsTab;
  /** A conversation to open before focusing the reference. */
  readonly threadId?: string;
}

/** What a click does when the reference is not an in-app page. */
export type ResourceAction = "open" | "reveal" | "external";

export interface ResourceView {
  /** The canonical spelling, `kind:target`. */
  readonly ref: string;
  readonly kind: ResourceKind;
  readonly target: string;
  /** Human-readable name; `[未知 技能]` when the target no longer exists. */
  readonly label: string;
  /** One line of context: a status, a title, a path. Never the resource's body. */
  readonly detail?: string;
  readonly missing: boolean;
  /** The domain's own status chip. The renderer shows it as given instead of parsing `detail`. */
  readonly badge?: ResourceBadge;
  readonly route?: ResourceRoute;
  readonly action?: ResourceAction;
}

export interface ResourceBadge {
  readonly label: string;
  readonly tone: "success" | "warning" | "neutral" | "accent" | "danger";
}

export interface ResourceResolveContext {
  /** A conversation workspace, for relative `file:` targets. */
  readonly cwd?: string | null;
}

export type ResourcePreviewData =
  | {
      readonly kind: "text";
      readonly name: string;
      readonly path: string;
      readonly language: string | null;
      readonly text: string;
      readonly truncated: boolean;
      readonly totalChars: number;
    }
  | {
      readonly kind: "image";
      readonly name: string;
      readonly path: string;
      readonly mimeType: string;
      readonly dataUrl: string;
    }
  | {
      readonly kind: "external_only";
      readonly name: string;
      readonly path: string;
      readonly reason: string;
    };

/** A related record as the Task/Artifact detail shows it; missing relations stay visible, never invented. */
export interface DetailGoalRef {
  readonly id: string;
  readonly title: string;
  readonly status: "active" | "paused" | "achieved" | "archived";
}

export interface DetailThreadRef {
  readonly id: string;
  readonly title: string;
}

export interface DetailJobRef {
  readonly id: string;
  readonly status: PartnerJobStatus;
  readonly partnerId: string;
}

export interface DetailTaskRef {
  readonly id: string;
  readonly title: string;
  readonly status: TaskRecord["status"];
}

export interface DetailRunRef {
  readonly id: string;
  readonly status: RunTelemetryRecord["status"];
  readonly triggerSource: RunTelemetryRecord["triggerSource"];
  readonly modelId: string;
  readonly createdAt: string;
  readonly finishedAt: string | null;
  readonly lastStepSummary: string | null;
}

export interface DetailArtifactRef {
  readonly id: string;
  readonly title: string;
  readonly kind: ArtifactRecord["kind"];
  readonly status: ArtifactRecord["status"];
  readonly location: string;
  readonly createdAt: string;
}

export interface TaskDetailView {
  readonly task: TaskRecord;
  /** The card, current checklist and first history page; null for ordinary Tasks. */
  readonly collaboration: TaskCollaborationDetailView | null;
  readonly goal: DetailGoalRef | null;
  readonly goalMissing: boolean;
  readonly thread: DetailThreadRef | null;
  readonly threadMissing: boolean;
  readonly parent: DetailTaskRef | null;
  readonly parentMissing: boolean;
  readonly partnerJob: DetailJobRef | null;
  readonly partnerJobMissing: boolean;
  readonly children: readonly TaskRecord[];
  readonly childrenTotal: number;
  readonly artifacts: readonly DetailArtifactRef[];
  readonly artifactsTotal: number;
  readonly runs: readonly DetailRunRef[];
  readonly runsTotal: number;
}

export interface ArtifactLocationState {
  readonly kind: "url" | "file";
  readonly available: boolean;
  readonly detail: string;
  readonly resolvedPath: string | null;
  readonly reason: string | null;
}

export interface ArtifactDetailView {
  readonly artifact: ArtifactRecord;
  readonly goal: DetailGoalRef | null;
  readonly goalMissing: boolean;
  readonly thread: DetailThreadRef | null;
  readonly threadMissing: boolean;
  readonly task: DetailTaskRef | null;
  readonly taskMissing: boolean;
  readonly run: DetailRunRef | null;
  readonly runMissing: boolean;
  readonly partnerJob: DetailJobRef | null;
  readonly partnerJobMissing: boolean;
  readonly location: ArtifactLocationState;
}

export interface ArtifactListFilter {
  readonly threadId?: string;
  readonly goalId?: string;
  readonly taskId?: string;
  readonly runId?: string;
  readonly partnerJobId?: string;
  readonly status?: ArtifactRecord["status"];
  readonly search?: string;
  readonly limit?: number;
  readonly cursor?: string | null;
}

export interface ResourceApi {
  resolve(
    refs: readonly string[],
    context?: ResourceResolveContext,
  ): Promise<readonly ResourceView[]>;
  /** Reads a bounded in-app preview (text, code, or image) without launching an external app. */
  preview(ref: string, context?: ResourceResolveContext): Promise<ResourcePreviewData>;
  /** Opens a file, blob, attachment or http(s) URL with the system's default application. */
  open(ref: string, context?: ResourceResolveContext): Promise<void>;
  /** Shows a file, blob or attachment in Finder. */
  reveal(ref: string, context?: ResourceResolveContext): Promise<void>;
  listTasks(): Promise<readonly TaskRecord[]>;
  listArtifacts(): Promise<readonly ArtifactRecord[]>;
  pageArtifacts(filter?: ArtifactListFilter): Promise<CursorPage<ArtifactRecord>>;
  /** Unified Task detail with real goal/thread/parent/job/children/artifacts/runs relations (null when gone). */
  taskDetail(taskId: string): Promise<TaskDetailView | null>;
  /** Unified Artifact metadata detail with real relations and location reachability. */
  artifactDetail(artifactId: string, context?: ResourceResolveContext): Promise<ArtifactDetailView | null>;
  /** Updates an artifact's lifecycle status (e.g. verified, missing, archived). */
  updateArtifactStatus(artifactId: string, status: ArtifactRecord["status"]): Promise<ArtifactRecord | null>;
}
