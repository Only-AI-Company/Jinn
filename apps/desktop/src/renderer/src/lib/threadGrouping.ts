import type { GoalRecord, ThreadRecord } from "@shared/domain";

export interface ChannelThreadGroup {
  /** Internal registry identity; never render this value in the sidebar. */
  readonly channelId: string;
  readonly channelName: string;
  readonly threads: readonly ThreadRecord[];
  readonly hasAttention: boolean;
}

export interface GoalThreadGroup {
  readonly goalId: string;
  readonly goalTitle: string;
  readonly threads: readonly ThreadRecord[];
  readonly latestUpdatedAt: string;
  readonly hasAttention: boolean;
}

/** A date group of the 对话 tab: pinned, the last three days (open), and everything older (folded). */
export interface DailyDateGroup {
  readonly key: "pinned" | "recent3" | "older";
  readonly label: string;
  readonly threads: readonly ThreadRecord[];
  readonly hasAttention: boolean;
}

export interface RhythmSessionBucket {
  readonly bucketKey: string;
  readonly label: string;
  /** Latest session for this rhythm or run group (shown first). */
  readonly latest: ThreadRecord;
  /** Earlier sessions for the same rhythm/group (collapsed by default so lists stay clean while preserving full sessions). */
  readonly earlier: readonly ThreadRecord[];
  readonly totalCount: number;
  readonly latestUpdatedAt: string;
  readonly hasAttention: boolean;
}

export interface GroupedSidebarThreads {
  /** Urgent items needing human decision or actively running, regardless of category. */
  readonly attention: readonly ThreadRecord[];
  /** Standalone / everyday conversations (no goalId, not rhythm-triggered, not bound to an external channel). */
  readonly daily: readonly ThreadRecord[];
  /** External channel conversations bound via ChannelRegistry (e.g. Slack, Telegram). */
  readonly channels: readonly ThreadRecord[];
  readonly channelHasAttention: boolean;
  /** Conversations grouped by bound Goal. */
  readonly goals: readonly GoalThreadGroup[];
  /** Daily conversations grouped by pin state and date (置顶 / 今天 / 昨天 / 本周 / 更早). */
  readonly dailyDateGroups: readonly DailyDateGroup[];
  /** Rhythm-triggered sessions, grouped by rhythm/run source with earlier sessions folded. */
  readonly rhythms: readonly RhythmSessionBucket[];
  readonly totalRhythmSessions: number;
  readonly rhythmHasAttention: boolean;
  /** Archived threads kept separate so active lists stay uncluttered. */
  readonly archived: readonly ThreadRecord[];
}

function compareTimestampDesc(a: string, b: string): number {
  const ta = Date.parse(a);
  const tb = Date.parse(b);
  if (Number.isFinite(ta) && Number.isFinite(tb) && tb !== ta) return tb - ta;
  if (b !== a) return b < a ? -1 : 1;
  return 0;
}

/** Threads whose turn is streaming right now, derived once by the caller from the live store. */
export type RunningIds = ReadonlySet<string>;

export function isAttentionThread(thread: ThreadRecord, runningIds?: RunningIds): boolean {
  // Streaming is the renderer's live "执行中" fact: it arrives at turn start, before the persisted
  // `threads.state` catches up, so a running conversation must count as attention on that alone.
  return thread.state === "waiting" || thread.state === "active" || (runningIds?.has(thread.id) ?? false);
}

/**
 * Attention order: a conversation running right now leads, then ones waiting on the person, then
 * the rest — each tier recency-ordered. Recency alone puts a just-finished thread above one still
 * streaming, because streaming does not bump `updatedAt`.
 */
function compareAttention(a: ThreadRecord, b: ThreadRecord, runningIds: RunningIds): number {
  const tier = (t: ThreadRecord): number =>
    runningIds.has(t.id) ? 0 : t.state === "waiting" ? 1 : t.state === "active" ? 2 : 3;
  const tierCmp = tier(a) - tier(b);
  if (tierCmp !== 0) return tierCmp;
  const tsCmp = compareTimestampDesc(a.updatedAt, b.updatedAt);
  if (tsCmp !== 0) return tsCmp;
  return a.id.localeCompare(b.id);
}

export function isRhythmThread(thread: ThreadRecord): boolean {
  // The relation is the column (`threads.rhythm_id`); the id is a plain generated one. Legacy ids
  // that still embed `thr-rhy-` carry the backfilled column, so the field alone decides.
  return thread.rhythmId != null;
}

export function isChannelBoundThread(thread: ThreadRecord): boolean {
  return Boolean(thread.channelBinding);
}

/**
 * Sorts threads consistently: pinned first (within non-archived), then most recently updated first,
 * with deterministic id tie-break.
 */
export function sortThreadsForDisplay(threads: readonly ThreadRecord[]): readonly ThreadRecord[] {
  return [...threads].sort((a, b) => {
    if (a.state !== "archived" && b.state !== "archived" && a.pinned !== b.pinned) {
      return a.pinned ? -1 : 1;
    }
    const tsCmp = compareTimestampDesc(a.updatedAt, b.updatedAt);
    if (tsCmp !== 0) return tsCmp;
    return a.id.localeCompare(b.id);
  });
}

const DAILY_GROUP_LABELS: Readonly<Record<DailyDateGroup["key"], string>> = {
  pinned: "置顶",
  recent3: "最近 3 天",
  older: "更早",
};

/**
 * Groups daily conversations into three at most: pinned ones, the last three calendar days (the
 * working set, open by default), and everything older (one folded 一级标题 that loads on demand).
 * Empty groups never exist; the order inside each group stays the recency sort the list came in with.
 */
export function groupDailyThreads(
  threads: readonly ThreadRecord[],
  now: Date = new Date(),
  runningIds: RunningIds = new Set<string>(),
): readonly DailyDateGroup[] {
  const recentStart = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 2);
  const buckets: Record<DailyDateGroup["key"], ThreadRecord[]> = { pinned: [], recent3: [], older: [] };
  for (const t of threads) {
    if (t.pinned) {
      buckets.pinned.push(t);
      continue;
    }
    if (new Date(t.updatedAt) >= recentStart) buckets.recent3.push(t);
    else buckets.older.push(t);
  }
  return (Object.keys(buckets) as DailyDateGroup["key"][])
    .filter((key) => buckets[key].length > 0)
    .map((key) => ({
      key,
      label: DAILY_GROUP_LABELS[key],
      threads: buckets[key],
      hasAttention: buckets[key].some((t) => isAttentionThread(t, runningIds)),
    }));
}

function extractRhythmBucketKey(thread: ThreadRecord): string {
  // Every lane of a rhythm groups under the rhythm's own id, read from the foreign key — the id
  // text is never parsed. (Legacy rows carry the same value backfilled into `rhythm_id`.)
  return thread.rhythmId || thread.id;
}

function formatRhythmBucketLabel(thread: ThreadRecord): string {
  const raw = thread.title.replace(/^定时任务[：:]\s*/u, "").trim();
  return raw || thread.id;
}

/** Groups channel-bound conversations under their extension-provided display name. */
export function groupChannelThreads(threads: readonly ThreadRecord[], runningIds: RunningIds = new Set<string>()): readonly ChannelThreadGroup[] {
  const groups = new Map<string, ThreadRecord[]>();
  for (const thread of sortThreadsForDisplay(threads)) {
    const binding = thread.channelBinding;
    if (!binding) continue;
    const items = groups.get(binding.channelId) ?? [];
    items.push(thread);
    groups.set(binding.channelId, items);
  }

  return Array.from(groups, ([channelId, items]) => ({
    channelId,
    channelName: items[0]?.channelBinding?.channelName?.trim() || "外部通道",
    threads: items,
    hasAttention: items.some((t) => isAttentionThread(t, runningIds)),
  }));
}

/**
 * Pure grouping & ordering function combining:
 * 1) Daily free-form threads (`!goalId && !isRhythmThread`)
 * 2) Goal-aggregated threads (`goalId` non-null)
 * 3) Rhythm session buckets (each keeping its full session history, defaulting to latest + folded earlier runs)
 *
 * All underlying `ThreadRecord`s (and their backing `.jsonl` session files) remain intact and selectable.
 */
export function groupSidebarThreads(
  threads: readonly ThreadRecord[],
  goals: readonly GoalRecord[] = [],
  runningIds: RunningIds = new Set<string>(),
): GroupedSidebarThreads {
  const goalTitleById = new Map<string, string>();
  for (const g of goals) goalTitleById.set(g.id, g.title);

  const archived: ThreadRecord[] = [];
  const attention: ThreadRecord[] = [];
  const daily: ThreadRecord[] = [];
  const channels: ThreadRecord[] = [];
  const byGoal = new Map<string, ThreadRecord[]>();
  const byRhythmBucket = new Map<string, ThreadRecord[]>();

  for (const t of threads) {
    if (t.state === "archived") {
      archived.push(t);
      continue;
    }
    if (isAttentionThread(t, runningIds)) {
      attention.push(t);
    }
    if (isRhythmThread(t)) {
      const key = extractRhythmBucketKey(t);
      const list = byRhythmBucket.get(key) ?? [];
      list.push(t);
      byRhythmBucket.set(key, list);
      // A rhythm lane in service of a goal is also that goal's session: the goals tab answers
      // "这个目标有什么会话" in one place; the rhythms tab stays the rhythm-centric view.
      if (t.goalId) {
        const goalList = byGoal.get(t.goalId) ?? [];
        goalList.push(t);
        byGoal.set(t.goalId, goalList);
      }
    } else if (t.goalId) {
      const list = byGoal.get(t.goalId) ?? [];
      list.push(t);
      byGoal.set(t.goalId, list);
    } else if (isChannelBoundThread(t)) {
      channels.push(t);
    } else {
      daily.push(t);
    }
  }

  const goalGroups: GoalThreadGroup[] = Array.from(byGoal.entries())
    .map(([goalId, list]) => {
      // Inside one goal: the goal's own conversation(s) first, its rhythm lanes after — each
      // recency-ordered, so the hierarchy reads top-down instead of floating by last touch.
      const own = sortThreadsForDisplay(list.filter((t) => !isRhythmThread(t)));
      const lanes = sortThreadsForDisplay(list.filter((t) => isRhythmThread(t)));
      const sorted = [...own, ...lanes];
      const latestUpdatedAt = sorted.reduce(
        (best, item) => (compareTimestampDesc(best, item.updatedAt) > 0 ? item.updatedAt : best),
        sorted[0]?.updatedAt ?? "",
      );
      return {
        goalId,
        goalTitle: goalTitleById.get(goalId) ?? `目标 · ${goalId}`,
        threads: sorted,
        latestUpdatedAt,
        hasAttention: sorted.some((t) => isAttentionThread(t, runningIds)),
      };
    })
    .sort((a, b) => {
      if (a.hasAttention !== b.hasAttention) return a.hasAttention ? -1 : 1;
      const tsCmp = compareTimestampDesc(a.latestUpdatedAt, b.latestUpdatedAt);
      if (tsCmp !== 0) return tsCmp;
      return a.goalId.localeCompare(b.goalId);
    });

  const rhythmBuckets: RhythmSessionBucket[] = Array.from(byRhythmBucket.entries())
    .map(([bucketKey, list]) => {
      // Within a rhythm bucket, most recently updated session is `latest`; earlier sessions stay preserved in `earlier`.
      const chronologicalDesc = [...list].sort((a, b) => {
        const tsCmp = compareTimestampDesc(a.updatedAt, b.updatedAt);
        if (tsCmp !== 0) return tsCmp;
        return a.id.localeCompare(b.id);
      });
      const latest = chronologicalDesc[0]!;
      const earlier = chronologicalDesc.slice(1);
      return {
        bucketKey,
        label: formatRhythmBucketLabel(latest),
        latest,
        earlier,
        totalCount: chronologicalDesc.length,
        latestUpdatedAt: latest.updatedAt,
        hasAttention: chronologicalDesc.some((t) => isAttentionThread(t, runningIds)),
      };
    })
    .sort((a, b) => {
      if (a.hasAttention !== b.hasAttention) return a.hasAttention ? -1 : 1;
      const tsCmp = compareTimestampDesc(a.latestUpdatedAt, b.latestUpdatedAt);
      if (tsCmp !== 0) return tsCmp;
      return a.bucketKey.localeCompare(b.bucketKey);
    });

  const sortedChannels = sortThreadsForDisplay(channels);

  return {
    attention: [...attention].sort((a, b) => compareAttention(a, b, runningIds)),
    daily: sortThreadsForDisplay(daily),
    channels: sortedChannels,
    channelHasAttention: sortedChannels.some((t) => isAttentionThread(t, runningIds)),
    goals: goalGroups,
    dailyDateGroups: groupDailyThreads(daily, new Date(), runningIds),
    rhythms: rhythmBuckets,
    totalRhythmSessions: rhythmBuckets.reduce((acc, b) => acc + b.totalCount, 0),
    rhythmHasAttention: rhythmBuckets.some((b) => b.hasAttention),
    archived: sortThreadsForDisplay(archived),
  };
}
