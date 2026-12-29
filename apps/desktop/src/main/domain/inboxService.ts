import type {
  InboxItemRecord,
  InboxItemStatus,
  InboxListQuery,
  InboxStatusCounts,
  ManagedExtensionInfo,
  TaskCompletionActor,
  TaskRecord,
  TaskUpsertInput,
} from "@shared/domain";
import type { CursorPage } from "@shared/pagination";
import { inboxSourceFreshness } from "@shared/hostBridge";
import type {
  HostInboxPart,
  InboxIngestInput,
  InboxSourceConnectResult,
  InboxSourceFreshness,
  InboxSourceStatus,
  InboxSourceSyncResult,
  InboxSourceSyncStatus,
} from "@shared/hostBridge";
import { syncStatusCursorKey } from "@shared/sourceSchedule";
import type { JinnRepositories } from "../storage/repositories";
import type { DomainChanges } from "./domainChanges";
import type { SourceScheduleService } from "./sourceScheduleService";

/** The sources as the registry holds them. */
export interface InboxSources {
  listStatuses(): Promise<readonly InboxSourceStatus[]>;
  /** One source's status, live or remembered; null when no such source was ever declared. */
  getStatus(sourceId: string): Promise<InboxSourceStatus | null>;
  /** Why a source is held from syncing this launch, if it is. */
  heldReason?(sourceId: string): string | null;
  syncSource(sourceId: string, options?: { readonly maxResults?: number }): Promise<InboxSourceSyncResult>;
  connectSource(sourceId: string, options?: Readonly<Record<string, string>>): Promise<InboxSourceConnectResult>;
  disconnectSource(sourceId: string, accountKey?: string): Promise<{ readonly disconnected: boolean; readonly message: string }>;
}

export interface InboxExtensions {
  ensureResolved(): Promise<unknown>;
  listExtensions(): readonly ManagedExtensionInfo[] | Promise<readonly ManagedExtensionInfo[]>;
}

export type InboxSyncOrigin = "manual" | "auto";

export interface InboxSyncOptions {
  readonly maxResults?: number;
  /** Ends the wait only; the source's own `syncNow` has no signal and keeps running. */
  readonly signal?: AbortSignal;
  /** `auto` is the host action: it never joins a sync already running. Default `manual`. */
  readonly origin?: InboxSyncOrigin;
}

/** What the notification wiring hears when a sync attempt settles. */
export interface InboxSyncSettled {
  readonly source: InboxSourceStatus;
  readonly result: InboxSourceSyncResult | null;
  readonly error: string | null;
  readonly skipped: boolean;
  readonly status: InboxSourceSyncStatus;
}

/** The source was not synced on purpose: not connected, package off, held, or already syncing. */
export class InboxSyncSkipped extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = "InboxSyncSkipped";
  }
}

/** The caller stopped waiting (scheduler timeout or a cancelled action); the source may still finish. */
export class InboxSyncTimeout extends Error {
  constructor(
    message = "同步超时：已停止等待，来源可能仍在同步。",
    /** Why the wait ended; a cancelled action is not a failed one. */
    readonly kind: "timeout" | "cancelled" = "timeout",
  ) {
    super(message);
    this.name = "InboxSyncTimeout";
  }
}

export interface InboxConvertToTaskInput {
  readonly itemId: string;
  readonly goalId?: string | null;
  readonly title?: string;
  readonly description?: string;
  readonly nextAction?: string | null;
  readonly priority?: number;
  readonly dueAt?: string | null;
  readonly markProcessed?: boolean;
  readonly threadId?: string | null;
}

export interface InboxConvertToTaskResult {
  readonly task: TaskRecord;
  readonly item: InboxItemRecord;
}

function summarizeInboxForTask(item: InboxItemRecord): string {
  const lines: string[] = [`来源收件箱：{{inbox:${item.id}}}（来源：${item.sourceExtensionId}）`];
  const snippets: string[] = [];
  for (const part of item.parts) {
    if (part.kind === "text" && part.text.trim()) snippets.push(part.text.trim());
    else if (part.kind === "url" && part.url.trim()) snippets.push(part.title ? `${part.title}：${part.url.trim()}` : part.url.trim());
    else if (part.kind === "file" && part.fileName.trim()) snippets.push(`附件：${part.fileName.trim()}`);
  }
  if (snippets.length === 0 && item.snapshotText?.trim()) {
    snippets.push(item.snapshotText.trim());
  }
  const detail = snippets.join("\n").slice(0, 1600).trim();
  if (detail) lines.push(detail);
  return lines.join("\n\n");
}

function emptyStatus(): InboxSourceSyncStatus {
  return {
    lastAttemptAt: null,
    lastSuccessAt: null,
    lastResult: null,
    ingested: 0,
    deduplicated: 0,
    error: null,
    consecutiveFailures: 0,
  };
}

/** Reads a stored row back defensively: a damaged value reads as no record, never as a fake success. */
function parseStatus(raw: string | undefined): InboxSourceSyncStatus {
  if (!raw) return emptyStatus();
  try {
    const value = JSON.parse(raw) as Record<string, unknown>;
    const result = value.lastResult;
    return {
      lastAttemptAt: typeof value.lastAttemptAt === "string" ? value.lastAttemptAt : null,
      lastSuccessAt: typeof value.lastSuccessAt === "string" ? value.lastSuccessAt : null,
      lastResult:
        result === "ok" || result === "partial" || result === "failed" || result === "skipped" ? result : null,
      ingested: typeof value.ingested === "number" && Number.isFinite(value.ingested) ? value.ingested : 0,
      deduplicated:
        typeof value.deduplicated === "number" && Number.isFinite(value.deduplicated) ? value.deduplicated : 0,
      error: typeof value.error === "string" ? value.error : null,
      consecutiveFailures:
        typeof value.consecutiveFailures === "number" && Number.isFinite(value.consecutiveFailures)
          ? value.consecutiveFailures
          : 0,
    };
  } catch {
    return emptyStatus();
  }
}

function extensionRefOf(extensions: readonly ManagedExtensionInfo[], extensionId: string): string {
  const match = extensions.find((item) => item.id === extensionId || item.name === extensionId);
  return `extension:${match?.id ?? extensionId}`;
}

/**
 * The inbox: the one way in for items and their sources, from the page and from the model's tools
 * alike. Every change to the items is told to the pages, so what the model filed away is off the
 * list before the person looks again.
 *
 * Sync has one underlying pull per source. A manual click may join one already running and see its
 * result; an automatic run never joins — it reports this occurrence as skipped instead, so a user's
 * long sync cannot count as the schedule's failure. The starter alone writes the status and tells
 * the notification wiring.
 */
export class InboxService {
  private readonly inFlight = new Map<string, Promise<InboxSourceSyncResult>>();
  private readonly settledListeners = new Set<(event: InboxSyncSettled) => void>();

  constructor(
    private readonly repos: JinnRepositories,
    private readonly sources: InboxSources,
    /** The sources are the extensions' own: they are there only once the extensions are loaded. */
    private readonly extensions: InboxExtensions,
    private readonly changes: DomainChanges,
    /** The automatic plans, projected onto the source cards; absent in tests that do not schedule. */
    private readonly schedules?: SourceScheduleService,
  ) {}

  list(status?: InboxItemStatus, limit?: number): Promise<readonly InboxItemRecord[]> {
    return this.repos.listInbox(status, limit);
  }

  listPage(query: InboxListQuery = {}): Promise<CursorPage<InboxItemRecord>> {
    return this.repos.listInboxPage(query);
  }

  countByStatus(query: Omit<InboxListQuery, "status" | "cursor" | "limit"> = {}): Promise<InboxStatusCounts> {
    return this.repos.countInbox(query);
  }

  /** Rollout rework #7: one conversation's items across all statuses, for the session detail. */
  listByThread(threadId: string): Promise<readonly InboxItemRecord[]> {
    return this.repos.listInboxByThread(threadId);
  }

  read(itemId: string): Promise<InboxItemRecord | null> {
    return this.repos.getInboxItem(itemId);
  }

  async ingest(input: InboxIngestInput): Promise<{ readonly item: InboxItemRecord; readonly deduplicated: boolean }> {
    const result = await this.repos.ingestInboxItem(input);
    if (!result.deduplicated) this.changes.notify("inbox");
    return result;
  }

  /** The person files something by hand. */
  capture(input: { readonly title: string; readonly parts: readonly HostInboxPart[] }): Promise<InboxItemRecord> {
    return this.ingest({ sourceExtensionId: "manual", externalId: null, title: input.title, parts: input.parts }).then((result) => result.item);
  }

  async updateStatus(itemId: string, status: InboxItemStatus, threadId?: string,preserveLinkedThread=false): Promise<InboxItemRecord> {
    const previous = await this.repos.getInboxItem(itemId);
    const updated = await this.repos.updateInboxStatus(itemId, status, threadId,preserveLinkedThread);
    this.changes.notify("inbox");
    const linkedThreadId = updated.threadId ?? previous?.threadId ?? null;
    if (linkedThreadId && previous && previous.status === "unread" && status !== "unread") {
      const thread = await this.repos.getThread(linkedThreadId).catch(() => null);
      if (thread?.goalId) this.changes.notify("goals");
    }
    return updated;
  }

  async deleteItem(itemId: string): Promise<boolean> {
    const deleted = await this.repos.deleteInboxItem(itemId);
    if (deleted) this.changes.notify("inbox");
    return deleted;
  }

  /**
   * Converts an Inbox item into a structured Task carrying canonical `{{inbox:<id>}}` provenance,
   * and marks the Inbox item processed (unless `markProcessed: false`), preserving existing thread links.
   */
  async convertToTask(
    input: InboxConvertToTaskInput,
    tasks: { upsertTask(task: TaskUpsertInput, actor?: TaskCompletionActor): Promise<TaskRecord> },
    actor: TaskCompletionActor = "user",
  ): Promise<InboxConvertToTaskResult> {
    const itemId = input.itemId.trim();
    if (!itemId) throw new Error("收件箱条目 id 不能为空，未创建任务。");
    const item = await this.repos.getInboxItem(itemId);
    if (!item) throw new Error(`未找到收件箱条目「${itemId}」，未创建任务。`);

    const provenanceTag = `{{inbox:${item.id}}}`;
    const rawDesc = input.description?.trim();
    const description = rawDesc
      ? rawDesc.includes(provenanceTag)
        ? rawDesc
        : `${rawDesc}\n\n来源收件箱：${provenanceTag}`
      : summarizeInboxForTask(item);

    const threadId = input.threadId !== undefined ? input.threadId : item.threadId;
    const task = await tasks.upsertTask(
      {
        title: input.title?.trim() || item.title.trim() || "处理收件箱条目",
        description,
        goalId: input.goalId !== undefined ? input.goalId : null,
        threadId: threadId ?? null,
        priority: input.priority ?? 2,
        dueAt: input.dueAt !== undefined ? input.dueAt : null,
        nextAction: input.nextAction !== undefined ? input.nextAction : `核对并处理收件箱条目 ${provenanceTag}`,
        status: "pending",
      },
      actor,
    );

    const updatedItem =
      input.markProcessed === false
        ? item
        : await this.updateStatus(item.id, "processed", threadId ?? undefined, true);
    return { task, item: updatedItem };
  }

  /** Hears every settled sync attempt, including the ones skipped on purpose. */
  onSyncSettled(listener: (event: InboxSyncSettled) => void): () => void {
    this.settledListeners.add(listener);
    return () => this.settledListeners.delete(listener);
  }

  /**
   * Resolves when the current underlying pull for this source settles; immediately when none is
   * running. A caller that stops waiting (timeout or cancel) uses this to keep its slot occupied
   * until the work it started is really over.
   */
  whenSyncSettled(sourceId: string): Promise<void> {
    const run = this.inFlight.get(sourceId);
    return run ? run.then(() => undefined, () => undefined) : Promise.resolve();
  }

  async listSources(): Promise<readonly InboxSourceStatus[]> {
    await this.extensions.ensureResolved();
    const [statuses, schedules, extensions] = await Promise.all([
      this.sources.listStatuses(),
      this.schedules ? this.schedules.list() : Promise.resolve([]),
      Promise.resolve(this.extensions.listExtensions()).catch(() => [] as readonly ManagedExtensionInfo[]),
    ]);
    const scheduleBySource = new Map(schedules.map((schedule) => [schedule.sourceId, schedule]));
    return Promise.all(
      statuses.map(async (status): Promise<InboxSourceStatus> => {
        const schedule = scheduleBySource.get(status.id);
        return {
          ...status,
          extensionRef: extensionRefOf(extensions, status.extensionId),
          syncStatus: await this.readStatus(status),
          ...(schedule ? { schedule } : {}),
        };
      }),
    );
  }
  /**
   * How each source's data stands, for a run about to read the inbox. Nothing is synced here: it
   * says when each source was last brought up to date and what has stopped, so that a short list
   * is not read as "nothing new".
   */
  async freshness(now = new Date()): Promise<{ readonly sources: readonly InboxSourceFreshness[] }> {
    const at = now.getTime();
    const sources = await this.listSources();
    return { sources: sources.map((source) => inboxSourceFreshness(source, at)) };
  }
  async syncSource(sourceId: string, options: InboxSyncOptions = {}): Promise<InboxSourceSyncResult> {
    await this.extensions.ensureResolved();
    const origin = options.origin ?? "manual";
    const source = await this.sources.getStatus(sourceId);
    if (!source) throw new InboxSyncSkipped("来源不存在");
    const held = this.sources.heldReason?.(sourceId) ?? null;
    const blocked = !source.available ? "插件停用" : !source.connected ? "账号未连接" : held;
    if (blocked) {
      const status = await this.writeStatus(source, {
        lastAttemptAt: new Date().toISOString(),
        lastResult: "skipped",
        error: blocked,
      });
      this.emit({ source, result: null, error: null, skipped: true, status });
      throw new InboxSyncSkipped(blocked);
    }

    const existing = this.inFlight.get(sourceId);
    if (existing) {
      // An automatic run never joins: this occurrence did not run, which is not a failure of the plan.
      if (origin === "auto") {
        const status = await this.readStatus(source);
        this.emit({ source, result: null, error: null, skipped: true, status });
        throw new InboxSyncSkipped("正在同步");
      }
      return this.waitFor(existing, options.signal);
    }

    const run = this.runSync(source, sourceId, options.maxResults);
    this.inFlight.set(sourceId, run);
    void run
      .finally(() => {
        if (this.inFlight.get(sourceId) === run) this.inFlight.delete(sourceId);
      })
      .catch(() => undefined);
    try {
      return await this.waitFor(run, options.signal);
    } catch (error) {
      if (error instanceof InboxSyncTimeout) {
        // The wait is over; the pull may still finish and will write its real result when it does.
        const cancelled = error.kind === "cancelled";
        const message = cancelled ? "已手动停止" : "同步超时（等待已结束）";
        const status = await this.writeStatus(source, {
          lastResult: cancelled ? "skipped" : "failed",
          error: message,
        });
        this.emit({ source, result: null, error: cancelled ? null : message, skipped: cancelled, status });
      }
      throw error;
    }
  }

  async connectSource(sourceId: string, options?: Readonly<Record<string, string>>): Promise<InboxSourceConnectResult> {
    await this.extensions.ensureResolved();
    return this.sources.connectSource(sourceId, options);
  }

  async disconnectSource(sourceId: string, accountKey?: string): Promise<{ readonly disconnected: boolean; readonly message: string }> {
    await this.extensions.ensureResolved();
    return this.sources.disconnectSource(sourceId, accountKey);
  }

  /** The starter's pull: writes the attempt, the real outcome, and tells whoever listens. */
  private async runSync(
    source: InboxSourceStatus,
    sourceId: string,
    maxResults: number | undefined,
  ): Promise<InboxSourceSyncResult> {
    await this.writeStatus(source, { lastAttemptAt: new Date().toISOString() });
    try {
      const result = await this.sources.syncSource(sourceId, maxResults !== undefined ? { maxResults } : undefined);
      const nowIso = new Date().toISOString();
      const status = await this.writeStatus(source, {
        lastSuccessAt: nowIso,
        lastResult: "ok",
        ingested: result.ingestedCount,
        deduplicated: result.deduplicatedCount,
        error: null,
        consecutiveFailures: 0,
      });
      await this.schedules?.recordSyncSuccess?.(sourceId, nowIso).catch(() => undefined);
      this.changes.notify("inbox");
      this.changes.notify("rhythms");
      this.emit({ source, result, error: null, skipped: false, status });
      return result;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const status = await this.writeStatus(source, (current) => ({
        lastResult: "failed",
        error: message,
        consecutiveFailures: current.consecutiveFailures + 1,
      }));
      this.changes.notify("inbox");
      this.emit({ source, result: null, error: message, skipped: false, status });
      throw error;
    }
  }

  private async readStatus(source: InboxSourceStatus): Promise<InboxSourceSyncStatus> {
    try {
      const row = await this.repos.getCursor(source.sourceExtensionId, syncStatusCursorKey(source.id));
      return parseStatus(row?.cursorValue);
    } catch {
      return emptyStatus();
    }
  }

  /** Writes the status without ever turning a sync result into a failure of the storage. */
  private async writeStatus(
    source: InboxSourceStatus,
    patch: Partial<InboxSourceSyncStatus> | ((current: InboxSourceSyncStatus) => Partial<InboxSourceSyncStatus>),
  ): Promise<InboxSourceSyncStatus> {
    const current = await this.readStatus(source);
    const delta = typeof patch === "function" ? patch(current) : patch;
    const next = { ...current, ...delta };
    try {
      await this.repos.writeInboxSyncStatus(source.sourceExtensionId, syncStatusCursorKey(source.id), next);
    } catch (error) {
      console.warn(`[Jinn Inbox] could not write sync status for ${source.id}: ${error instanceof Error ? error.message : String(error)}`);
    }
    return next;
  }

  private emit(event: InboxSyncSettled): void {
    for (const listener of this.settledListeners) {
      try {
        listener(event);
      } catch (error) {
        console.warn(`[Jinn Inbox] sync listener failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  /** Ends the caller's wait only; the underlying pull keeps running and still writes its result. */
  private waitFor(promise: Promise<InboxSourceSyncResult>, signal?: AbortSignal): Promise<InboxSourceSyncResult> {
    if (!signal) return promise;
    const abortKind = (): "timeout" | "cancelled" => {
      const reason = signal.reason as { readonly kind?: unknown } | undefined;
      return reason && typeof reason === "object" && reason.kind === "cancelled" ? "cancelled" : "timeout";
    };
    if (signal.aborted) return Promise.reject(new InboxSyncTimeout(undefined, abortKind()));
    return new Promise<InboxSourceSyncResult>((resolve, reject) => {
      const onAbort = (): void => {
        signal.removeEventListener("abort", onAbort);
        reject(new InboxSyncTimeout(undefined, abortKind()));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      promise.then(
        (value) => {
          signal.removeEventListener("abort", onAbort);
          resolve(value);
        },
        (error: unknown) => {
          signal.removeEventListener("abort", onAbort);
          reject(error);
        },
      );
    });
  }
}
