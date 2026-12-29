import type { ChatThreadPatch, TelemetrySummary } from "@shared/ipc";
import type { RunTelemetryListQuery, RunTelemetryRecord, ThreadRecord } from "@shared/domain";
import type { CursorPage } from "@shared/pagination";
import type { JinnRepositories } from "../storage/repositories";

/**
 * The way in to what a conversation is called, pinned and bound to — for the page and for anything
 * else that would write it. Archiving and deleting stay with the session host: they end work.
 */
export class ThreadService {
  constructor(private readonly repos: JinnRepositories) {}

  list(): Promise<readonly ThreadRecord[]> {
    return this.repos.listThreads();
  }

  get(threadId: string): Promise<ThreadRecord | null> {
    return this.repos.getThread(threadId);
  }

  /** Only what a conversation is called, pinned, bound to, and (before first send) its partner can be written here. */
  patch(threadId: string, patch: ChatThreadPatch): Promise<ThreadRecord> {
    return this.repos.updateThread(threadId, {
      title: patch.title,
      partnerId: patch.partnerId,
      pinned: patch.pinned,
      workspacePath: patch.workspacePath,
      workspacePaths: patch.workspacePaths,
    });
  }

  telemetrySummary(): Promise<TelemetrySummary> {
    return this.repos.getTelemetrySummary();
  }

  telemetryRuns(query: RunTelemetryListQuery = {}): Promise<CursorPage<RunTelemetryRecord>> {
    return this.repos.pageRunTelemetry(query);
  }
}
