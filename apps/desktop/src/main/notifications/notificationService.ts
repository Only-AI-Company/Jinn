/**
 * The notification ledger: one small JSON file, one record per thing that needs the person.
 *
 * It never copies what the notification is about. `source` and `target.ref` are canonical
 * references; the renderer resolves their labels through the resource layer. The file is bounded
 * (unread count, total count, age, bytes) so it cannot grow without limit.
 */

import { existsSync } from "node:fs";
import { readJsonFileSyncOrDefault, withFileLockSync, writeJsonFileSync } from "../storage/atomicJsonStore";
import type { NotificationInput, NotificationKind, NotificationPage, NotificationRecord } from "@shared/notifications";
import { formatResourceRef, parseResourceRef } from "@shared/resourceRefs";
import { redactLikelySecrets } from "../storage/redaction";

interface NotificationFile {
  readonly version: 1;
  nextSeq: number;
  records: NotificationRecord[];
}

const MAX_UNREAD = 100;
const MAX_TOTAL = 500;
const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_BYTES = 256 * 1024;
const emptyFile = (): NotificationFile => ({ version: 1, nextSeq: 1, records: [] });

function isBlocking(kind: NotificationKind): boolean {
  return kind === "approval" || kind === "action_unknown" || kind === "needs_user";
}

function validate(value: unknown): NotificationFile {
  if (!value || typeof value !== "object") throw new Error("notifications.json 不是对象");
  const raw = value as Partial<NotificationFile>;
  if (
    raw.version !== 1 ||
    typeof raw.nextSeq !== "number" ||
    !Number.isFinite(raw.nextSeq) ||
    !Array.isArray(raw.records)
  ) {
    throw new Error("notifications.json 结构不正确");
  }
  const records = raw.records.filter((record): record is NotificationRecord => {
    if (!record || typeof record !== "object") return false;
    const item = record as Partial<NotificationRecord>;
    return (
      typeof item.id === "string" &&
      typeof item.groupKey === "string" &&
      typeof item.kind === "string" &&
      typeof item.source === "string" &&
      typeof item.title === "string" &&
      typeof item.count === "number" &&
      typeof item.createdAt === "string" &&
      typeof item.updatedAt === "string" &&
      (item.status === "unread" || item.status === "dismissed") &&
      Boolean(item.target) &&
      typeof item.target?.page === "string"
    );
  });
  return { version: 1, nextSeq: Math.max(1, Math.floor(raw.nextSeq)), records };
}

function unread(records: readonly NotificationRecord[]): readonly NotificationRecord[] {
  return records.filter((record) => record.status === "unread");
}

function order(records: readonly NotificationRecord[]): readonly NotificationRecord[] {
  return [...records].sort((left, right) => {
    const blocking = Number(isBlocking(right.kind)) - Number(isBlocking(left.kind));
    if (blocking !== 0) return blocking;
    const updated = right.updatedAt.localeCompare(left.updatedAt);
    return updated !== 0 ? updated : right.createdAt.localeCompare(left.createdAt);
  });
}

export class NotificationService {
  private data: NotificationFile = emptyFile();
  private loaded = false;
  private readonly listeners = new Set<() => void>();

  constructor(private readonly filePath: string) {}

  goalStalled(goal: { readonly id: string; readonly title: string }, consecutiveRuns: number): void {
    this.publish({
      groupKey: `goal_stalled:${goal.id}`,
      kind: "needs_user",
      source: `goal:${goal.id}`,
      title: `目标连续 ${consecutiveRuns} 次运行未推进：${goal.title}`,
      detail: "请查看目标的工作泳道与未解阻塞，调整路径或完成所列解锁动作。",
      target: { page: "goals", ref: `goal:${goal.id}` },
    });
  }

  onChanged(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  page(limit = 20, offset = 0): NotificationPage {
    this.load();
    const items = order(unread(this.data.records));
    const boundedLimit = Math.max(1, Math.min(100, Math.floor(limit)));
    const boundedOffset = Math.max(0, Math.floor(offset));
    return {
      items: items.slice(boundedOffset, boundedOffset + boundedLimit),
      total: items.length,
      unreadCount: items.length,
    };
  }

  /**
   * Whether ANY record — unread, dismissed or settled — carries this group key (V2.1 §3.3.3 冲突 8):
   * the persistent wake mark for stage unlocks. The existing unread-only merge in `publish` is
   * untouched; this cross-status read is what makes "wake accepted, crash before the unlock CAS"
   * recover without waking twice.
   */
  hasGroupKey(groupKey: string): boolean {
    this.load();
    return this.data.records.some((record) => record.groupKey === groupKey);
  }

  publish(input: NotificationInput): NotificationRecord | null {
    // A producer with a malformed reference is a bug, not something to show; it is skipped.
    if (!parseResourceRef(input.source)) return null;
    if (input.target.ref && !parseResourceRef(input.target.ref)) return null;
    this.load();
    const now = new Date().toISOString();
    // The file is plain text anyone with the folder can read: whatever a summary carried, a secret
    // is not written into it.
    const title = redactLikelySecrets(input.title);
    const detail = input.detail !== undefined ? redactLikelySecrets(input.detail) : undefined;
    const count = Math.max(1, Math.floor(input.count ?? 1));
    const existing = this.data.records.find(
      (record) => record.status === "unread" && record.groupKey === input.groupKey,
    );
    let record: NotificationRecord;
    if (existing) {
      record = {
        ...existing,
        source: input.source,
        title,
        ...(detail !== undefined ? { detail } : {}),
        count: existing.count + count,
        target: input.target,
        updatedAt: now,
      };
    } else {
      record = {
        id: `ntf-${String(this.data.nextSeq).padStart(6, "0")}`,
        groupKey: input.groupKey,
        kind: input.kind,
        source: input.source,
        title,
        ...(detail !== undefined ? { detail } : {}),
        count,
        target: input.target,
        createdAt: now,
        updatedAt: now,
        status: "unread",
      };
      this.data.nextSeq += 1;
    }
    this.data.records = [...this.data.records.filter((item) => item.id !== record.id), record];
    this.persist();
    return record;
  }

  /** Writes one reminder for one task deadline; dismissed rows suppress the same deadline. */
  taskDue(task: { readonly id: string; readonly title: string; readonly dueAt: string }): NotificationRecord | null {
    const groupKey = `task_due:${task.id}:${task.dueAt}`;
    this.load();
    if (this.data.records.some((record) => record.groupKey === groupKey)) return null;
    const ref = formatResourceRef({ kind: "task", target: task.id });
    return this.publish({
      groupKey,
      kind: "task_due",
      source: ref,
      title: `任务已到期：${task.title}`,
      detail: `到期时间：${task.dueAt}`,
      target: { page: "goals", ref },
    });
  }

  dismiss(id: string): void {
    this.load();
    const current = this.data.records.find((record) => record.id === id);
    if (!current || current.status === "dismissed") return;
    // `updatedAt` stays the event time: restore must put the row back where it was.
    this.data.records = this.data.records.map((record) =>
      record.id === id
        ? { ...record, status: "dismissed", dismissedAt: new Date().toISOString() }
        : record,
    );
    this.persist();
  }

  /**
   * The person has already dealt with these elsewhere and does not want the rows back one by one.
   * Every unread row goes, including blocking kinds: this hides reminders, never resolves the
   * underlying approval or verification. The ids come back so the sweep can be undone.
   */
  dismissAll(): readonly string[] {
    this.load();
    const now = new Date().toISOString();
    const ids: string[] = [];
    this.data.records = this.data.records.map((record) => {
      if (record.status !== "unread") return record;
      ids.push(record.id);
      return { ...record, status: "dismissed", dismissedAt: now };
    });
    if (ids.length > 0) this.persist();
    return ids;
  }

  /**
   * Undo for a dismissal. `updatedAt` is never changed by a dismissal, so a row returns to the
   * place it had. A row whose underlying event settled while it was dismissed is not revived, and
   * neither is one whose group already has a newer unread row.
   */
  restore(ids: readonly string[]): void {
    this.load();
    const wanted = new Set(ids);
    if (wanted.size === 0) return;
    const unreadKeys = new Set(
      this.data.records.filter((record) => record.status === "unread").map((record) => record.groupKey),
    );
    let changed = false;
    this.data.records = this.data.records.map((record) => {
      if (record.status !== "dismissed" || record.settled || !wanted.has(record.id)) return record;
      if (unreadKeys.has(record.groupKey)) return record;
      unreadKeys.add(record.groupKey);
      changed = true;
      return { ...record, status: "unread", dismissedAt: undefined };
    });
    if (changed) this.persist();
  }

  /**
   * Removes every record for one underlying event, once that event is settled. A row the person
   * had already dismissed is marked settled too, so an undo cannot revive a finished approval.
   */
  resolve(groupKey: string): void {
    this.load();
    const now = new Date().toISOString();
    let changed = false;
    this.data.records = this.data.records.map((record) => {
      if (record.groupKey !== groupKey) return record;
      if (record.status === "unread") {
        changed = true;
        return { ...record, status: "dismissed", dismissedAt: now, settled: true };
      }
      if (!record.settled) {
        changed = true;
        return { ...record, settled: true };
      }
      return record;
    });
    if (changed) this.persist();
  }

  /** Removes records that point at a reference that is no longer pending. */
  resolveRef(ref: string): void {
    this.load();
    const now = new Date().toISOString();
    let changed = false;
    this.data.records = this.data.records.map((record) => {
      if (record.source !== ref && record.target.ref !== ref) return record;
      if (record.status === "unread") {
        changed = true;
        return { ...record, status: "dismissed", dismissedAt: now, settled: true };
      }
      if (!record.settled) {
        changed = true;
        return { ...record, settled: true };
      }
      return record;
    });
    if (changed) this.persist();
  }

  /**
   * A rhythm that failed is worth a row; one that was stopped is not. One that reached its end
   * with a step parked is neither: the run went well, and the step has a row of its own. One that
   * ran through to its end is news with what it says about itself — until 2026-12-26 the person
   * was told only when it failed. A skipped occurrence is no outcome at all: until 2026-12-26 it
   * was written up as a failure.
   */
  rhythmSettled(
    rhythm: { readonly id?: string; readonly title: string },
    outcome: { readonly status: string; readonly threadId?: string; readonly error?: string; readonly summary?: string },
  ): void {
    if (!rhythm.id) return;
    const groupKey = `rhythm_failed:${rhythm.id}`;
    if (outcome.status === "skipped") return;
    if (outcome.status === "completed" || outcome.status === "cancelled" || outcome.status === "needs_user" || outcome.status === "no_progress") {
      this.resolve(groupKey);
      if (outcome.status === "completed") this.runResult({ id: rhythm.id, title: rhythm.title }, outcome.threadId, outcome.summary);
      return;
    }
    this.publish({
      groupKey,
      kind: "rhythm_failed",
      source: `rhythm:${rhythm.id}`,
      title: `定时任务失败：${rhythm.title}`,
      detail: outcome.error ?? "这次运行没有完成。",
      target: { page: "goals", ref: `rhythm:${rhythm.id}` },
    });
  }

  /** A conversational rhythm ran through to its end: one row per rhythm, the newest result standing for it. */
  private runResult(rhythm: { readonly id: string; readonly title: string }, threadId: string | undefined, summary: string | undefined): void {
    this.publish({
      groupKey: `result_ready:${rhythm.id}`,
      kind: "result_ready",
      source: `rhythm:${rhythm.id}`,
      title: `「${rhythm.title}」跑完了`,
      detail: summary ?? "结果在它的对话里。",
      target: {
        page: "chat",
        // The conversation it ran in when there is one; otherwise its own card.
        ref: threadId ? `thread:${threadId}` : `rhythm:${rhythm.id}`,
      },
    });
  }

  /**
   * A rhythm switched itself off after failing again and again. It takes the place of its failure
   * row: what was "failing" is now "stopped", and that is the news.
   */
  rhythmPaused(rhythm: { readonly id: string; readonly title: string }, error: string): void {
    this.publish({
      groupKey: `rhythm_failed:${rhythm.id}`,
      kind: "rhythm_failed",
      source: `rhythm:${rhythm.id}`,
      title: `定时任务已暂停：${rhythm.title}`,
      detail: `连续失败 3 次，已自动暂停，不会再自己跑。${error} 处理好后到「目标与定时任务」里重新开启。`,
      target: { page: "goals", ref: `rhythm:${rhythm.id}` },
    });
  }

  /** The unread row standing for one group of events, if any. */
  unreadByGroupKey(groupKey: string): NotificationRecord | null {
    this.load();
    return this.data.records.find((record) => record.status === "unread" && record.groupKey === groupKey) ?? null;
  }

  /** The conversations that have unread rows of these kinds: where something waits to be looked at. */
  unreadThreadRefs(kinds: readonly NotificationKind[]): readonly string[] {
    this.load();
    const wanted = new Set(kinds);
    const threads = new Set<string>();
    for (const record of this.data.records) {
      if (record.status === "unread" && wanted.has(record.kind) && record.target.ref?.startsWith("thread:")) {
        threads.add(record.target.ref.slice("thread:".length));
      }
    }
    return [...threads];
  }

  /**
   * The person opened the conversation, which is what rows of these kinds asked for: they are seen.
   * A row that waits for a decision is left alone — opening a conversation is not deciding.
   */
  dismissSeen(threadId: string, kinds: readonly NotificationKind[]): void {
    this.load();
    const ref = `thread:${threadId}`;
    const now = new Date().toISOString();
    let changed = false;
    this.data.records = this.data.records.map((record) => {
      if (record.status !== "unread" || record.target.ref !== ref || !kinds.includes(record.kind)) return record;
      changed = true;
      return { ...record, status: "dismissed", dismissedAt: now };
    });
    if (changed) this.persist();
  }

  /** A source that failed to sync; the same problem merges instead of stacking rows. */
  sourceFailed(sourceId: string, sourceRef: string, error: string): void {
    this.publish({
      groupKey: `source_failed:${sourceId}`,
      kind: "source_failed",
      source: sourceRef,
      title: "来源同步失败",
      detail: error,
      target: { page: "inbox", ref: sourceRef },
    });
  }

  /** A source that synced again resolves its failure row. */
  sourceRecovered(sourceId: string): void {
    this.resolve(`source_failed:${sourceId}`);
  }

  /** The circuit breaker paused a source's plan; the row says how to resume. */
  sourcePaused(sourceId: string, error: string): void {
    this.load();
    const existing = this.data.records.find((record) => record.groupKey === `source_failed:${sourceId}`);
    const sourceRef = existing?.source ?? `extension:${sourceId}`;
    this.publish({
      groupKey: `source_failed:${sourceId}`,
      kind: "source_failed",
      source: sourceRef,
      title: "来源同步已暂停",
      detail: `连续失败 3 次，已自动暂停。${error} 去收件箱的来源卡片恢复。`,
      target: { page: "inbox", ref: sourceRef },
    });
  }

  /** A plugin or MCP server that failed to load; the same extension merges. */
  extensionFailed(extensionId: string, error: string): void {
    this.publish({
      groupKey: `extension_failed:${extensionId}`,
      kind: "extension_failed",
      source: `extension:${extensionId}`,
      title: "插件加载失败",
      detail: error,
      target: { page: "settings", ref: `extension:${extensionId}` },
    });
  }

  /** Trims retention/caps once at boot; producers resolve the rest as their events settle. */
  reconcile(): void {
    this.load();
    const before = JSON.stringify(this.data.records);
    this.enforceCaps();
    if (JSON.stringify(this.data.records) !== before) this.persist();
  }

  private load(): void {
    if (this.loaded) return;
    this.loaded = true;
    if (!existsSync(this.filePath)) return;
    this.data = readJsonFileSyncOrDefault(this.filePath, emptyFile(), validate);
    // A hand-edited file may carry a sequence behind its newest id; never mint a duplicate.
    const highest = this.data.records.reduce((max, record) => {
      const value = Number(record.id.replace(/^ntf-/u, ""));
      return Number.isFinite(value) ? Math.max(max, value) : max;
    }, 0);
    if (this.data.nextSeq <= highest) this.data.nextSeq = highest + 1;
  }

  private persist(): void {
    this.enforceCaps();
    withFileLockSync(this.filePath, () => {
      writeJsonFileSync(this.filePath, this.data, { mode: 0o600 });
    });
    for (const listener of this.listeners) listener();
  }

  private enforceCaps(): void {
    const now = Date.now();
    this.data.records = this.data.records.filter((record) => {
      if (record.status !== "dismissed") return true;
      const dismissed = Date.parse(record.dismissedAt ?? record.updatedAt);
      return !Number.isFinite(dismissed) || now - dismissed <= RETENTION_MS;
    });

    const trim = (predicate: (record: NotificationRecord) => boolean): boolean => {
      const candidates = this.data.records
        .filter(predicate)
        .sort((left, right) => left.updatedAt.localeCompare(right.updatedAt));
      const victim = candidates[0];
      if (!victim) return false;
      this.data.records = this.data.records.filter((record) => record.id !== victim.id);
      return true;
    };

    while (this.data.records.length > MAX_TOTAL) {
      if (trim((record) => record.status === "dismissed")) continue;
      if (trim((record) => record.status === "unread" && !isBlocking(record.kind))) continue;
      if (trim(() => true)) continue;
      break;
    }

    while (unread(this.data.records).length > MAX_UNREAD) {
      if (trim((record) => record.status === "unread" && !isBlocking(record.kind))) continue;
      if (trim((record) => record.status === "unread")) continue;
      break;
    }

    while (this.data.records.length > 0 && Buffer.byteLength(JSON.stringify(this.data), "utf8") > MAX_BYTES) {
      if (trim((record) => record.status === "dismissed")) continue;
      if (trim((record) => record.status === "unread" && !isBlocking(record.kind))) continue;
      if (trim(() => true)) continue;
      break;
    }
  }
}
