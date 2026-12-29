import type { RhythmRecord } from "@shared/domain";
import type { InboxSourceScheduleView, InboxSourceStatus } from "@shared/hostBridge";
import { inboxSyncDedupeKey, isRhythmInterval } from "@shared/sourceSchedule";
import type { JinnRepositories } from "../storage/repositories";
import type { GoalService } from "./goalService";

export interface SourceScheduleInput {
  readonly enabled: boolean;
  readonly intervalMinutes: 5 | 15 | 30 | 60 | 180;
}

export interface SourceScheduleDeps {
  readonly repos: JinnRepositories;
  readonly goals: GoalService;
  /** One source's status, to check it exists (dormant counts) and to name its rhythm. */
  readonly sources: { getStatus(sourceId: string): Promise<InboxSourceStatus | null> };
  /** Stops a running action rhythm before its row is removed; absent in environments without a scheduler. */
  readonly cancelRunning?: (rhythmId: string) => Promise<boolean>;
}

/** A view with the source it belongs to; the Goals page lists these across sources. */
export interface SourceScheduleEntry extends InboxSourceScheduleView {
  readonly sourceId: string;
}

export interface SourceScheduleService {
  get(sourceId: string): Promise<InboxSourceScheduleView | undefined>;
  list(): Promise<readonly SourceScheduleEntry[]>;
  /** Creates or updates the one action rhythm for this source. */
  set(sourceId: string, input: SourceScheduleInput): Promise<InboxSourceScheduleView | undefined>;
  /** Removes the action rhythm entirely; the card's switch-off uses `set({ enabled: false })`, not this. */
  clear(sourceId: string): Promise<boolean>;
  /** Clears stale automatic-sync failure state after a manual sync succeeds. */
  recordSyncSuccess?(sourceId: string, nowIso: string): Promise<void>;
}

/** Built before the scheduler exists; the delete path reaches it through the getter once it does. */
export function createSourceSchedule(
  deps: Omit<SourceScheduleDeps, "cancelRunning">,
  scheduler: () => { cancelRhythm(id: string): Promise<boolean> } | null,
): SourceSchedule {
  return new SourceSchedule({
    ...deps,
    cancelRunning: async (rhythmId) => scheduler()?.cancelRhythm(rhythmId) ?? false,
  });
}

function viewOf(rhythm: RhythmRecord): SourceScheduleEntry | null {
  const action = rhythm.action;
  if (!action || action.kind !== "inbox_sync") return null;
  return {
    sourceId: action.sourceId,
    rhythmId: rhythm.id,
    intervalMinutes: action.intervalMinutes,
    nextRunAt: rhythm.nextRunAt,
    enabled: rhythm.enabled,
    lastStatus: rhythm.lastStatus ?? null,
    lastError: rhythm.lastError,
    consecutiveFailures: rhythm.consecutiveFailures,
  };
}

/**
 * The one place an automatic inbox sync is created, changed, stopped or deleted. It owns the
 * mapping from a source to its single action rhythm; the rhythm itself is written by
 * `GoalService.upsertActionRhythm`, so no page or model tool can write one around it.
 */
export class SourceSchedule implements SourceScheduleService {
  constructor(private readonly deps: SourceScheduleDeps) {}

  async get(sourceId: string): Promise<InboxSourceScheduleView | undefined> {
    const rhythm = await this.find(sourceId);
    return rhythm ? (viewOf(rhythm) ?? undefined) : undefined;
  }

  async list(): Promise<readonly SourceScheduleEntry[]> {
    const rhythms = await this.deps.repos.listRhythms();
    return rhythms.flatMap((rhythm): SourceScheduleEntry[] => {
      const view = viewOf(rhythm);
      return view ? [view] : [];
    });
  }

  async set(sourceId: string, input: SourceScheduleInput): Promise<InboxSourceScheduleView | undefined> {
    const id = sourceId.trim();
    if (!id) throw new Error("来源 id 不能为空。");
    if (!isRhythmInterval(input.intervalMinutes)) {
      throw new Error("自动同步间隔只能是 5/15/30/60/180 分钟。");
    }
    const status = await this.deps.sources.getStatus(id);
    if (!status) throw new Error(`未找到收件箱来源「${id}」；自动同步没有创建。`);
    const saved = await this.deps.goals.upsertActionRhythm({
      sourceId: id,
      sourceName: status.name,
      intervalMinutes: input.intervalMinutes,
      enabled: input.enabled,
    });
    return viewOf(saved) ?? undefined;
  }

  async clear(sourceId: string): Promise<boolean> {
    const rhythm = await this.find(sourceId);
    if (!rhythm) return false;
    if (this.deps.cancelRunning) await this.deps.cancelRunning(rhythm.id).catch(() => false);
    return this.deps.goals.deleteRhythm(rhythm.id);
  }

  async recordSyncSuccess(sourceId: string, nowIso: string): Promise<void> {
    const rhythm = await this.find(sourceId);
    if (!rhythm) return;
    if (rhythm.lastError === null && rhythm.lastStatus !== "failed" && rhythm.consecutiveFailures === 0) return;
    await this.deps.repos.updateRhythmRunState(rhythm.id, {
      lastRunAt: nowIso,
      lastStatus: "completed",
      lastError: null,
      consecutiveFailures: 0,
    });
  }

  private async find(sourceId: string): Promise<RhythmRecord | null> {
    const key = inboxSyncDedupeKey(sourceId.trim());
    const rhythms = await this.deps.repos.listRhythms();
    // A damaged action row still belongs to its source: it can be deleted or repaired, never hidden.
    // A conversational rhythm that happens to share the key is not this service's to delete.
    return rhythms.find((rhythm) => rhythm.dedupeKey === key && (rhythm.action !== null || rhythm.actionInvalid === true)) ?? null;
  }
}
