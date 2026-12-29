import { createHash, randomUUID } from "node:crypto";
import type { JinnHostBridge } from "../../host-sdk/src/index";
import {
  createHindsightClient,
  errorMessageOf,
  parseRetainOutcome,
  type FetchLike,
  type HindsightClient,
  type HindsightDeleteCascadeResult,
  type HindsightOperationResult,
  type HindsightOperationState,
  type HindsightRetainItem,
} from "./client";
import {
  EXTENSION_ID,
  readEffectiveHindsightConfig,
  type HindsightConfig,
  type HindsightRetainScope,
} from "./config";

/**
 * The minimal incremental retain sync kept in the extension's own cursor.
 *
 * No queue engine, no database table and no timers: a finished turn records sanitized items in
 * `pending`, a batch moves to one `inflight` entry with a stable operation UUID persisted before it
 * is sent, and only a terminal completed answer from the service clears it. Everything is bound to
 * endpoint + bank: a changed or disabled destination stops old batches instead of forwarding them.
 * Withdrawal clears matching pending items and tombstones their document ids, and an in-flight
 * batch that completes later deletes and refreshes the withdrawn documents instead of leaving them
 * behind or claiming completion early.
 */

export const RETAIN_SYNC_CURSOR = "retain:sync";

/** Batch thresholds checked at turn end (the only automatic trigger; there is no timer). */
export const SYNC_FLUSH_INTERVAL_MS = 20 * 60_000;
export const SYNC_FLUSH_MAX_ITEMS = 10;
export const SYNC_FLUSH_MAX_BYTES = 32 * 1024;
/** A single request stays bounded; leftovers wait for the next batch. */
export const SYNC_BATCH_MAX_ITEMS = 20;
export const SYNC_BATCH_MAX_BYTES = 32 * 1024;
/** Bounded pending capacity: beyond this auto-accept stops explicitly instead of dropping silently. */
export const SYNC_PENDING_MAX_ITEMS = 100;
export const SYNC_PENDING_MAX_BYTES = 128 * 1024;
export const SYNC_SEEN_MAX = 500;
export const SYNC_WITHDRAWN_MAX = 500;
export const SYNC_HALTED_MAX = 20;
const RETAIN_TIMEOUT_MS = 8_000;
const OPERATION_TIMEOUT_MS = 5_000;
const MAX_FLUSH_STEPS = 10;
const MAX_REMOTE_DOCUMENT_ID_LEN = 240;

/**
 * Derives the deterministic, URL-safe remote `document_id` sent to Hindsight for one stored item.
 * Single-item turns and item `#0` keep the logical `documentId` unchanged; additional parts (`#1`,
 * `#2`, ...) receive a `:p<index>` suffix so an async batch never sends duplicate `document_id`s.
 */
export function remoteDocumentIdOf(item: Pick<StoredRetainItem, "id" | "documentId">): string {
  const prefix = `${item.documentId}#`;
  if (!item.id.startsWith(prefix)) return item.documentId;
  const rawPart = item.id.slice(prefix.length).trim();
  if (!rawPart || rawPart === "0") return item.documentId;
  const safePart = rawPart.replace(/[^A-Za-z0-9._:-]/gu, "-");
  const suffix = `:p${safePart}`;
  const base = item.documentId.slice(0, Math.max(1, MAX_REMOTE_DOCUMENT_ID_LEN - suffix.length));
  return `${base}${suffix}`;
}

function isNonRetryableSubmitError(error: string | undefined): boolean {
  return typeof error === "string" && /\bHindsight HTTP (?:400|422)\b/u.test(error);
}

function isRecoverableDuplicateDocBatch(batch: InflightBatch): boolean {
  if (!batch.error || !/duplicate document_ids/iu.test(batch.error)) return false;
  const rawIds = batch.items.map((item) => item.documentId);
  return rawIds.length !== new Set(rawIds).size;
}

export type RetainItemKind = "user" | "task" | "assistant" | "work_summary";

export interface SyncDestination {
  readonly endpoint: string;
  readonly bankId: string;
}

export interface StoredRetainItem {
  readonly id: string;
  readonly documentId: string;
  readonly sourceId: string;
  readonly digest: string;
  readonly content: string;
  readonly timestamp: string;
  readonly tags: readonly string[];
  readonly kind: RetainItemKind;
  readonly source: string;
  readonly threadId: string;
  readonly destination: SyncDestination;
  readonly enqueuedAt: number;
}

export interface InflightBatch {
  readonly operationId: string;
  readonly destination: SyncDestination;
  readonly items: readonly StoredRetainItem[];
  readonly submittedAt: number;
  readonly status: "submitting" | "submitted" | "failed" | "unknown";
  readonly operationIds: readonly string[];
  readonly operationStatuses?: Readonly<Record<string, HindsightOperationState>>;
  readonly error?: string;
  readonly errorStage?: "submit" | "operation" | "verify";
  readonly withdrawnDocumentIds: readonly string[];
}

export interface HaltedBatch {
  readonly operationId: string;
  readonly destination: SyncDestination;
  readonly items: readonly StoredRetainItem[];
  readonly submittedAt: number;
  readonly operationIds: readonly string[];
  readonly haltReason: string;
  readonly haltedAt: number;
  readonly withdrawnDocumentIds: readonly string[];
}

export interface PendingWithdrawal {
  readonly documentId: string;
  readonly destination: SyncDestination;
  readonly error?: string;
}

export interface SyncCascadeRecord {
  readonly documentId: string;
  readonly destination: SyncDestination;
  readonly result: HindsightDeleteCascadeResult;
}

export interface SyncState {
  readonly version: 1;
  readonly pending: readonly StoredRetainItem[];
  readonly inflight: InflightBatch | null;
  readonly halted: readonly HaltedBatch[];
  readonly seen: Readonly<Record<string, string>>;
  readonly withdrawn: readonly string[];
  readonly rejected: { readonly count: number; readonly at: number } | null;
  readonly lastError: string | null;
  readonly lastCompletedAt: number | null;
  readonly pendingWithdrawals: readonly PendingWithdrawal[];
  readonly lastCascade: SyncCascadeRecord | null;
}

export class SyncStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SyncStateError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isDestination(value: unknown): value is SyncDestination {
  return isRecord(value) && typeof value.endpoint === "string" && typeof value.bankId === "string";
}

function isRetainKind(value: unknown): value is RetainItemKind {
  return value === "user" || value === "task" || value === "assistant" || value === "work_summary";
}

function isStoredItem(value: unknown): value is StoredRetainItem {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    typeof value.documentId === "string" &&
    typeof value.sourceId === "string" &&
    typeof value.digest === "string" &&
    typeof value.content === "string" &&
    typeof value.timestamp === "string" &&
    isStringArray(value.tags) &&
    isRetainKind(value.kind) &&
    typeof value.source === "string" &&
    typeof value.threadId === "string" &&
    isDestination(value.destination) &&
    typeof value.enqueuedAt === "number" &&
    Number.isFinite(value.enqueuedAt)
  );
}

function isInflight(value: unknown): value is InflightBatch {
  return (
    isRecord(value) &&
    typeof value.operationId === "string" &&
    isDestination(value.destination) &&
    Array.isArray(value.items) &&
    value.items.every(isStoredItem) &&
    typeof value.submittedAt === "number" &&
    (value.status === "submitting" || value.status === "submitted" || value.status === "failed" || value.status === "unknown") &&
    isStringArray(value.operationIds) &&
    isStringArray(value.withdrawnDocumentIds)
  );
}

function isHalted(value: unknown): value is HaltedBatch {
  return (
    isRecord(value) &&
    typeof value.operationId === "string" &&
    isDestination(value.destination) &&
    Array.isArray(value.items) &&
    value.items.every(isStoredItem) &&
    typeof value.submittedAt === "number" &&
    isStringArray(value.operationIds) &&
    typeof value.haltReason === "string" &&
    typeof value.haltedAt === "number" &&
    isStringArray(value.withdrawnDocumentIds)
  );
}

function emptyState(): SyncState {
  return {
    version: 1,
    pending: [],
    inflight: null,
    halted: [],
    seen: {},
    withdrawn: [],
    rejected: null,
    lastError: null,
    lastCompletedAt: null,
    pendingWithdrawals: [],
    lastCascade: null,
  };
}

function parseState(raw: unknown): SyncState {
  if (!isRecord(raw) || raw.version !== 1 || !Array.isArray(raw.pending) || !raw.pending.every(isStoredItem)) {
    throw new SyncStateError("待同步状态无法解析（格式无效）。为避免丢失已记录内容，本次没有改动它。");
  }
  if (raw.inflight !== null && raw.inflight !== undefined && !isInflight(raw.inflight)) {
    throw new SyncStateError("待同步状态无法解析（在途批次无效）。为避免重复提交，本次没有改动它。");
  }
  if (raw.halted !== undefined && (!Array.isArray(raw.halted) || !raw.halted.every(isHalted))) {
    throw new SyncStateError("待同步状态无法解析（已停止批次无效）。");
  }
  const seenRaw = isRecord(raw.seen) ? raw.seen : {};
  const seen: Record<string, string> = {};
  for (const [key, value] of Object.entries(seenRaw)) {
    if (typeof value === "string") seen[key] = value;
  }
  const withdrawals: PendingWithdrawal[] = [];
  if (Array.isArray(raw.pendingWithdrawals)) {
    for (const entry of raw.pendingWithdrawals) {
      if (isRecord(entry) && typeof entry.documentId === "string" && isDestination(entry.destination)) {
        withdrawals.push({
          documentId: entry.documentId,
          destination: entry.destination,
          ...(typeof entry.error === "string" ? { error: entry.error } : {}),
        });
      }
    }
  }
  const rejected = isRecord(raw.rejected) && typeof raw.rejected.count === "number" && typeof raw.rejected.at === "number"
    ? { count: raw.rejected.count, at: raw.rejected.at }
    : null;
  const lastCascade = isRecord(raw.lastCascade) && typeof raw.lastCascade.documentId === "string" && isDestination(raw.lastCascade.destination) && isRecord(raw.lastCascade.result)
    ? { documentId: raw.lastCascade.documentId, destination: raw.lastCascade.destination, result: raw.lastCascade.result as unknown as HindsightDeleteCascadeResult }
    : null;
  return {
    version: 1,
    pending: raw.pending as readonly StoredRetainItem[],
    inflight: (raw.inflight ?? null) as InflightBatch | null,
    halted: (raw.halted ?? []) as readonly HaltedBatch[],
    seen,
    withdrawn: isStringArray(raw.withdrawn) ? [...raw.withdrawn] : [],
    rejected,
    lastError: typeof raw.lastError === "string" ? raw.lastError : null,
    lastCompletedAt: typeof raw.lastCompletedAt === "number" ? raw.lastCompletedAt : null,
    pendingWithdrawals: withdrawals,
    lastCascade,
  };
}

export async function readSyncState(bridge: Pick<JinnHostBridge, "cursors">): Promise<SyncState> {
  const record = await bridge.cursors.get(EXTENSION_ID, RETAIN_SYNC_CURSOR);
  if (!record || !record.cursorValue.trim()) return emptyState();
  let parsed: unknown;
  try {
    parsed = JSON.parse(record.cursorValue);
  } catch (error) {
    throw new SyncStateError(`待同步状态无法解析（${errorMessageOf(error)}）。为避免丢失已记录内容，本次没有改动它。`);
  }
  return parseState(parsed);
}

const SYNC_LOCK_KEY = Symbol.for("jinn.pi-ext-hindsight.syncLock");
const FLUSH_LOCK_KEY = Symbol.for("jinn.pi-ext-hindsight.flushLock");

/** One state change at a time across sessions in this process: read, change, write is serialized. */
function withProcessLock<T>(key: symbol, work: () => Promise<T>): Promise<T> {
  const store = globalThis as unknown as Record<PropertyKey, { tail: Promise<unknown> } | undefined>;
  const holder = store[key] ?? { tail: Promise.resolve() };
  store[key] = holder;
  const run = holder.tail.then(work, work);
  holder.tail = run.then(() => undefined, () => undefined);
  return run;
}

async function mutateState(
  bridge: Pick<JinnHostBridge, "cursors">,
  mutate: (state: SyncState) => { readonly state: SyncState; readonly changed: boolean },
): Promise<SyncState> {
  return withProcessLock(SYNC_LOCK_KEY, async () => {
    const current = await readSyncState(bridge);
    const outcome = mutate(current);
    if (!outcome.changed) return current;
    await bridge.cursors.set(EXTENSION_ID, RETAIN_SYNC_CURSOR, JSON.stringify(outcome.state));
    return outcome.state;
  });
}

/** Destination identity: endpoint + bank, bound to every pending item and in-flight batch. */
export function destinationOf(config: Pick<HindsightConfig, "baseUrl" | "bankId">): SyncDestination {
  return { endpoint: config.baseUrl.replace(/\/+$/u, ""), bankId: config.bankId };
}

export function sameDestination(left: SyncDestination, right: SyncDestination): boolean {
  return left.endpoint === right.endpoint && left.bankId === right.bankId;
}

export function destinationLabel(destination: SyncDestination): string {
  return `${destination.endpoint} · bank=${destination.bankId}`;
}

function pendingFor(state: SyncState, destination: SyncDestination): readonly StoredRetainItem[] {
  return state.pending.filter((item) => sameDestination(item.destination, destination));
}

function pendingBytes(items: readonly StoredRetainItem[]): number {
  return items.reduce((total, item) => total + item.content.length, 0);
}

/**
 * Whether a stored item may still be sent under the current learning scope. Work-summary and task
 * items only belong to the explicitly authorized `work_summary` scope; personal mode allows only
 * the person's own words and clean answers.
 */
export function isRetainItemAllowedByScope(
  item: Pick<StoredRetainItem, "kind"> & Partial<Pick<StoredRetainItem, "tags" | "source">>,
  scope: HindsightRetainScope,
): boolean {
  if (scope === "work_summary") return true;
  if (item.kind !== "user" && item.kind !== "assistant") return false;
  const source = item.source?.trim();
  if (source && source !== "user" && source !== "steer" && source !== "assistant") return false;
  const tags = item.tags ?? [];
  return !tags.some(
    (tag) =>
      tag === "source:work_summary" ||
      tag === "origin:task" ||
      tag === "source:rhythm" ||
      tag === "source:partner_job" ||
      tag === "source:worker_callback",
  );
}

function itemsAllowedByScope(items: readonly StoredRetainItem[], scope: HindsightRetainScope): boolean {
  return items.every((item) => isRetainItemAllowedByScope(item, scope));
}

/** A document is sent only when every pending item of that document is allowed by the current scope. */
function allowedPendingByDocument(
  items: readonly StoredRetainItem[],
  scope: HindsightRetainScope,
): { readonly allowed: readonly StoredRetainItem[]; readonly blocked: readonly StoredRetainItem[] } {
  const groups = new Map<string, StoredRetainItem[]>();
  for (const item of items) {
    const group = groups.get(item.documentId) ?? [];
    group.push(item);
    groups.set(item.documentId, group);
  }
  const allowed: StoredRetainItem[] = [];
  const blocked: StoredRetainItem[] = [];
  for (const group of groups.values()) {
    if (itemsAllowedByScope(group, scope)) allowed.push(...group);
    else blocked.push(...group);
  }
  return { allowed, blocked };
}

function shouldAutoFlushItems(items: readonly StoredRetainItem[], now: number): boolean {
  if (items.length === 0) return false;
  if (items.length >= SYNC_FLUSH_MAX_ITEMS || pendingBytes(items) >= SYNC_FLUSH_MAX_BYTES) return true;
  const oldest = items.reduce((earliest, item) => Math.min(earliest, item.enqueuedAt), Number.POSITIVE_INFINITY);
  return now - oldest >= SYNC_FLUSH_INTERVAL_MS;
}

/** Whether a turn-end flush is due for items the current scope allows: age, count or size. */
export function shouldAutoFlush(
  state: SyncState,
  destination: SyncDestination,
  now: number = Date.now(),
  scope?: HindsightRetainScope,
): boolean {
  const pending = pendingFor(state, destination).filter((item) => !scope || isRetainItemAllowedByScope(item, scope));
  return shouldAutoFlushItems(pending, now);
}

function scopeBlockedMessage(count: number): string {
  return `有 ${count} 条待同步内容属于任务/工作摘要范围，因自动学习范围已收窄为「仅本人对话」而暂不提交；切回「含授权工作摘要」后可再同步。`;
}

export interface TurnRetainEntry {
  readonly documentId: string;
  readonly sourceId: string;
  readonly digest: string;
  readonly timestamp: string;
  readonly threadId: string;
  readonly items: readonly {
    readonly content: string;
    readonly tags: readonly string[];
    readonly kind: RetainItemKind;
    readonly source: string;
  }[];
}

export interface EnqueueResult {
  readonly accepted: boolean;
  /** A duplicate or withdrawn item: nothing to report as a skipped turn. */
  readonly quiet?: boolean;
  readonly reason?: string;
  readonly pendingCount: number;
  readonly shouldFlush: boolean;
  readonly shouldCheckInflight: boolean;
}

/** Persists one sanitized turn into pending items, deduplicated by stable document id + digest. */
export async function recordTurnEntries(
  bridge: Pick<JinnHostBridge, "cursors">,
  config: HindsightConfig,
  entry: TurnRetainEntry,
  now: number = Date.now(),
): Promise<EnqueueResult> {
  const destination = destinationOf(config);
  let result: EnqueueResult = { accepted: false, pendingCount: 0, shouldFlush: false, shouldCheckInflight: false };
  await mutateState(bridge, (state) => {
    const pendingCount = state.pending.length;
    if (state.withdrawn.includes(entry.documentId)) {
      result = { accepted: false, quiet: true, reason: "这条内容已被撤回或遗忘，不再写入", pendingCount, shouldFlush: false, shouldCheckInflight: false };
      return { state, changed: false };
    }
    if (state.seen[entry.documentId] === entry.digest) {
      result = { accepted: false, quiet: true, reason: "同一来源已记录过，不重复提交", pendingCount, shouldFlush: false, shouldCheckInflight: false };
      return { state, changed: false };
    }
    if (entry.items.length === 0) {
      result = { accepted: false, quiet: true, reason: "这一轮没有可写入的内容", pendingCount, shouldFlush: false, shouldCheckInflight: false };
      return { state, changed: false };
    }
    const storedAll: StoredRetainItem[] = entry.items.map((item, index) => ({
      id: `${entry.documentId}#${index}`,
      documentId: entry.documentId,
      sourceId: entry.sourceId,
      digest: entry.digest,
      content: item.content,
      timestamp: entry.timestamp,
      tags: item.tags,
      kind: item.kind,
      source: item.source,
      threadId: entry.threadId,
      destination,
      enqueuedAt: now,
    }));
    const stored = storedAll.filter((item) => !state.withdrawn.includes(remoteDocumentIdOf(item)));
    if (stored.length === 0) {
      result = { accepted: false, quiet: true, reason: "这条内容已被撤回或遗忘，不再写入", pendingCount, shouldFlush: false, shouldCheckInflight: false };
      return { state, changed: false };
    }
    const withoutSameDocument = state.pending.filter((item) => item.documentId !== entry.documentId);
    const inflightItems = state.inflight?.items ?? [];
    const totalItems = [...withoutSameDocument, ...inflightItems, ...stored];
    if (totalItems.length > SYNC_PENDING_MAX_ITEMS || pendingBytes(totalItems) > SYNC_PENDING_MAX_BYTES) {
      const rejected = { count: (state.rejected?.count ?? 0) + 1, at: now };
      result = {
        accepted: false,
        reason: `待同步容量已满（上限 ${SYNC_PENDING_MAX_ITEMS} 条 / ${Math.round(SYNC_PENDING_MAX_BYTES / 1024)} KiB），本轮没有接纳；原始对话记录仍在，请先同步或重试。`,
        pendingCount,
        shouldFlush: false,
        shouldCheckInflight: false,
      };
      return { state: { ...state, rejected }, changed: true };
    }
    const nextSeenEntries = Object.entries({ ...state.seen, [entry.documentId]: entry.digest });
    const nextSeen = Object.fromEntries(nextSeenEntries.slice(Math.max(0, nextSeenEntries.length - SYNC_SEEN_MAX)));
    const nextState: SyncState = {
      ...state,
      pending: [...withoutSameDocument, ...stored],
      seen: nextSeen,
    };
    const shouldFlush = shouldAutoFlush(nextState, destination, now, config.autoRetainScope);
    const shouldCheckInflight = nextState.inflight !== null && sameDestination(nextState.inflight.destination, destination);
    result = { accepted: true, pendingCount: nextState.pending.length, shouldFlush, shouldCheckInflight };
    return { state: nextState, changed: true };
  });
  return result;
}

export interface ForgetSyncInput {
  readonly documentIds?: readonly string[];
  readonly threadId?: string;
}

export interface ForgetTarget {
  readonly documentId: string;
  readonly destination: SyncDestination;
  /** Operation ids of a halted batch that may still complete at this original destination. */
  readonly haltOperationIds?: readonly string[];
}

export interface ForgetSyncOutcome {
  readonly removedPending: number;
  readonly inflightAffected: number;
  /** Items belonging to stopped/halted batches that were marked withdrawn. */
  readonly haltedAffected: number;
  readonly documentIds: readonly string[];
  /** Original destinations of affected in-flight/halted content, for targeted deletion. */
  readonly targets: readonly ForgetTarget[];
}

function itemMatchesForget(
  item: StoredRetainItem,
  explicitIds: ReadonlySet<string>,
  threadId: string | undefined,
): boolean {
  if (explicitIds.size > 0) {
    return explicitIds.has(item.documentId) || explicitIds.has(remoteDocumentIdOf(item));
  }
  if (threadId !== undefined && item.threadId === threadId) return true;
  return false;
}

/**
 * Withdrawal/forget before submission: matching pending items are removed and their document ids
 * tombstoned so they cannot be re-enqueued or resurrected. A matching in-flight batch keeps running
 * to a terminal answer, but its withdrawn documents are then deleted and its summaries refreshed.
 * A stopped/halted batch is also marked, and a deletion task bound to its original destination is
 * recorded so the withdrawn document can still be removed from the bank it was submitted to.
 */
export async function forgetInSync(
  bridge: Pick<JinnHostBridge, "cursors">,
  input: ForgetSyncInput,
): Promise<ForgetSyncOutcome> {
  const explicitIds = new Set((input.documentIds ?? []).map((id) => id.trim()).filter(Boolean));
  let outcome: ForgetSyncOutcome = { removedPending: 0, inflightAffected: 0, haltedAffected: 0, documentIds: [], targets: [] };
  await mutateState(bridge, (state) => {
    const pendingAffected = state.pending.filter((item) =>
      itemMatchesForget(item, explicitIds, input.threadId),
    );
    const inflightAffectedItems = (state.inflight?.items ?? []).filter((item) =>
      itemMatchesForget(item, explicitIds, input.threadId),
    );
    const haltedAffectedItems: StoredRetainItem[] = [];
    const haltedOperationIdsByDoc = new Map<string, Set<string>>();
    const halted = state.halted.map((batch) => {
      const affected = batch.items.filter((item) =>
        itemMatchesForget(item, explicitIds, input.threadId),
      );
      if (affected.length === 0) return batch;
      haltedAffectedItems.push(...affected);
      const ids = batch.operationIds.length > 0 ? batch.operationIds : [batch.operationId];
      for (const item of affected) {
        const remoteId = remoteDocumentIdOf(item);
        const key = `${remoteId}\u0000${item.destination.endpoint}\u0000${item.destination.bankId}`;
        const bucket = haltedOperationIdsByDoc.get(key) ?? new Set<string>();
        for (const id of ids) bucket.add(id);
        haltedOperationIdsByDoc.set(key, bucket);
      }
      return {
        ...batch,
        withdrawnDocumentIds: [...new Set([...batch.withdrawnDocumentIds, ...affected.map((item) => remoteDocumentIdOf(item))])],
      };
    });
    const allAffectedItems = [...pendingAffected, ...inflightAffectedItems, ...haltedAffectedItems];
    const affectedIds = new Set<string>([...explicitIds]);
    for (const item of allAffectedItems) {
      affectedIds.add(remoteDocumentIdOf(item));
      if (explicitIds.size === 0 || explicitIds.has(item.documentId)) {
        affectedIds.add(item.documentId);
      }
    }
    if (affectedIds.size === 0) {
      outcome = { removedPending: 0, inflightAffected: 0, haltedAffected: 0, documentIds: [], targets: [] };
      return { state, changed: false };
    }
    const withdrawn = [...state.withdrawn];
    for (const id of affectedIds) if (!withdrawn.includes(id)) withdrawn.push(id);
    const boundedWithdrawn = withdrawn.slice(Math.max(0, withdrawn.length - SYNC_WITHDRAWN_MAX));
    const pending = state.pending.filter((item) => !itemMatchesForget(item, explicitIds, input.threadId));
    const removedPendingCount = state.pending.length - pending.length;
    let inflight = state.inflight;
    if (inflight && inflightAffectedItems.length > 0) {
      const withdrawnDocumentIds = [
        ...new Set([...inflight.withdrawnDocumentIds, ...inflightAffectedItems.map((item) => remoteDocumentIdOf(item))]),
      ];
      inflight = { ...inflight, withdrawnDocumentIds };
    }
    const targets: ForgetTarget[] = [];
    const addTarget = (documentId: string, destination: SyncDestination, haltOperationIds?: readonly string[]): void => {
      const existing = targets.find(
        (target) => target.documentId === documentId && sameDestination(target.destination, destination),
      );
      if (existing) {
        if (haltOperationIds && haltOperationIds.length > 0) {
          const merged = [...new Set([...(existing.haltOperationIds ?? []), ...haltOperationIds])];
          const index = targets.indexOf(existing);
          targets[index] = { ...existing, haltOperationIds: merged };
        }
        return;
      }
      targets.push({ documentId, destination, ...(haltOperationIds && haltOperationIds.length > 0 ? { haltOperationIds } : {}) });
    };
    for (const item of inflightAffectedItems) addTarget(remoteDocumentIdOf(item), item.destination);
    const pendingWithdrawals = [...state.pendingWithdrawals];
    for (const item of haltedAffectedItems) {
      const remoteId = remoteDocumentIdOf(item);
      const key = `${remoteId}\u0000${item.destination.endpoint}\u0000${item.destination.bankId}`;
      const ops = haltedOperationIdsByDoc.get(key);
      addTarget(remoteId, item.destination, ops ? [...ops] : undefined);
      if (!pendingWithdrawals.some((entry) => entry.documentId === remoteId && sameDestination(entry.destination, item.destination))) {
        pendingWithdrawals.push({ documentId: remoteId, destination: item.destination });
      }
    }
    outcome = {
      removedPending: removedPendingCount,
      inflightAffected: inflightAffectedItems.length,
      haltedAffected: haltedAffectedItems.length,
      documentIds: [...affectedIds],
      targets,
    };
    return { state: { ...state, pending, inflight, halted, withdrawn: boundedWithdrawn, pendingWithdrawals }, changed: true };
  });
  return outcome;
}

/** Persists exact document deletions for later replay when Hindsight is temporarily offline. */
export async function enqueuePendingWithdrawals(
  bridge: Pick<JinnHostBridge, "cursors">,
  documentIds: readonly string[],
  destination: SyncDestination,
): Promise<void> {
  const uniqueIds = [...new Set(documentIds.map((id) => id.trim()).filter(Boolean))];
  if (uniqueIds.length === 0) return;
  await mutateState(bridge, (state) => {
    const pendingWithdrawals = [...state.pendingWithdrawals];
    let changed = false;
    for (const documentId of uniqueIds) {
      if (!pendingWithdrawals.some((entry) => entry.documentId === documentId && sameDestination(entry.destination, destination))) {
        pendingWithdrawals.push({ documentId, destination });
        changed = true;
      }
    }
    return changed ? { state: { ...state, pendingWithdrawals }, changed: true } : { state, changed: false };
  });
}

export interface ReleaseTombstonesOutcome {
  readonly releasedIds: readonly string[];
  readonly removedWithdrawals: number;
  readonly skippedInflightIds: readonly string[];
}

/**
 * W3-B diagnostic recovery: explicitly releases mistakenly tombstoned `documentIds`
 * (and clears matching `pendingWithdrawals`) so those items can be re-enqueued.
 * Refuses to release ids that are still marked withdrawn on an active in-flight batch.
 */
export async function releaseWithdrawnTombstones(
  bridge: Pick<JinnHostBridge, "cursors">,
  documentIds: readonly string[],
): Promise<ReleaseTombstonesOutcome> {
  const targetIds = [...new Set(documentIds.map((id) => id.trim()).filter(Boolean))];
  if (targetIds.length === 0) {
    return { releasedIds: [], removedWithdrawals: 0, skippedInflightIds: [] };
  }
  const targetSet = new Set(targetIds);
  let outcome: ReleaseTombstonesOutcome = { releasedIds: [], removedWithdrawals: 0, skippedInflightIds: [] };
  await mutateState(bridge, (state) => {
    const activeInflightWithdrawn = new Set(state.inflight?.withdrawnDocumentIds ?? []);
    const skippedInflightIds = targetIds.filter((id) => activeInflightWithdrawn.has(id));
    const releasable = new Set(targetIds.filter((id) => !activeInflightWithdrawn.has(id)));
    if (releasable.size === 0) {
      outcome = { releasedIds: [], removedWithdrawals: 0, skippedInflightIds };
      return { state, changed: false };
    }
    const releasedIds = state.withdrawn.filter((id) => releasable.has(id));
    const withdrawn = state.withdrawn.filter((id) => !releasable.has(id));
    const pendingWithdrawals = state.pendingWithdrawals.filter((entry) => !releasable.has(entry.documentId));
    const removedWithdrawals = state.pendingWithdrawals.length - pendingWithdrawals.length;
    const halted = state.halted.map((batch) => {
      const next = batch.withdrawnDocumentIds.filter((id) => !releasable.has(id));
      return next.length === batch.withdrawnDocumentIds.length ? batch : { ...batch, withdrawnDocumentIds: next };
    });
    const changed = releasedIds.length > 0 || removedWithdrawals > 0 || halted.some((b, i) => b !== state.halted[i]);
    outcome = { releasedIds, removedWithdrawals, skippedInflightIds };
    if (!changed) return { state, changed: false };
    return { state: { ...state, withdrawn, pendingWithdrawals, halted }, changed: true };
  });
  return outcome;
}

/** Records the outcome of a direct deletion (e.g. the forget tool) against sync's withdrawal task. */
export async function recordWithdrawalOutcome(
  bridge: Pick<JinnHostBridge, "cursors">,
  documentId: string,
  destination: SyncDestination,
  result: HindsightDeleteCascadeResult,
): Promise<void> {
  await mutateState(bridge, (state) => {
    const pendingWithdrawals = result.complete
      ? state.pendingWithdrawals.filter(
          (entry) => !(entry.documentId === documentId && sameDestination(entry.destination, destination)),
        )
      : state.pendingWithdrawals.map((entry) =>
          entry.documentId === documentId && sameDestination(entry.destination, destination)
            ? {
                ...entry,
                error:
                  [result.listError, ...result.refreshErrors].filter(Boolean).join("；") || "部分心智模型未刷新",
              }
            : entry,
        );
    return {
      state: {
        ...state,
        pendingWithdrawals,
        lastCascade: { documentId, destination, result },
        ...(result.complete ? { lastCompletedAt: Date.now() } : {}),
      },
      changed: true,
    };
  });
}

/**
 * Stops an in-flight batch when the destination changes or auto-retain is disabled/withdrawn.
 * Pending items keep the destination they were collected for and are never forwarded to a new bank.
 */
export async function haltSyncForConfig(
  bridge: Pick<JinnHostBridge, "cursors">,
  config: HindsightConfig,
  now: number = Date.now(),
): Promise<{ readonly halted: number }> {
  const destination = destinationOf(config);
  const active = config.enabled && config.autoRetain;
  let haltedCount = 0;
  await mutateState(bridge, (state) => {
    if (!state.inflight) return { state, changed: false };
    if (active && sameDestination(state.inflight.destination, destination)) return { state, changed: false };
    const reason = active ? "目的地已变更，旧批次已停止提交" : "Hindsight 已关闭或未开启自动写入，旧批次已停止提交";
    const batch: HaltedBatch = {
      operationId: state.inflight.operationId,
      destination: state.inflight.destination,
      items: state.inflight.items,
      submittedAt: state.inflight.submittedAt,
      operationIds: state.inflight.operationIds,
      haltReason: reason,
      haltedAt: now,
      withdrawnDocumentIds: state.inflight.withdrawnDocumentIds,
    };
    const halted = [...state.halted, batch].slice(Math.max(0, state.halted.length + 1 - SYNC_HALTED_MAX));
    haltedCount = 1;
    return { state: { ...state, inflight: null, halted }, changed: true };
  });
  return { halted: haltedCount };
}

function retainItemsOf(items: readonly StoredRetainItem[]): readonly HindsightRetainItem[] {
  const used = new Set<string>();
  return items.map((item) => {
    let documentId = remoteDocumentIdOf(item);
    if (used.has(documentId)) {
      let extra = 1;
      while (used.has(`${documentId}:d${extra}`)) extra += 1;
      const suffix = `:d${extra}`;
      const base = documentId.slice(0, Math.max(1, MAX_REMOTE_DOCUMENT_ID_LEN - suffix.length));
      documentId = `${base}${suffix}`;
    }
    used.add(documentId);
    return {
      content: item.content,
      documentId,
      timestamp: item.timestamp,
      tags: item.tags,
    };
  });
}

function batchStatuses(batch: InflightBatch): Readonly<Record<string, HindsightOperationState>> {
  return batch.operationStatuses ?? {};
}

async function updateInflight(
  bridge: Pick<JinnHostBridge, "cursors">,
  operationId: string,
  updater: (state: SyncState, batch: InflightBatch) => { readonly state: SyncState; readonly changed: boolean },
): Promise<SyncState> {
  return withProcessLock(SYNC_LOCK_KEY, async () => {
    const state = await readSyncState(bridge);
    if (!state.inflight || state.inflight.operationId !== operationId) return state;
    const outcome = updater(state, state.inflight);
    if (outcome.changed) await bridge.cursors.set(EXTENSION_ID, RETAIN_SYNC_CURSOR, JSON.stringify(outcome.state));
    return outcome.state;
  });
}

interface SubmitOutcome {
  readonly accepted: boolean;
  readonly error?: string;
}

async function submitInflight(
  bridge: Pick<JinnHostBridge, "cursors">,
  destination: SyncDestination,
  batch: InflightBatch,
  client: HindsightClient,
): Promise<SubmitOutcome> {
  try {
    const raw = await client.retain(destination.bankId, retainItemsOf(batch.items), {
      async: true,
      timeoutMs: RETAIN_TIMEOUT_MS,
      operationId: batch.operationId,
    });
    const outcome = parseRetainOutcome(raw, batch.operationId);
    if (!outcome.accepted) {
      const error = "服务接收了请求，但没有接受这次写入";
      await updateInflight(bridge, batch.operationId, (state, current) => ({
        state: { ...state, inflight: { ...current, status: "failed", error, errorStage: "submit" } },
        changed: true,
      }));
      return { accepted: false, error };
    }
    await updateInflight(bridge, batch.operationId, (state, current) => ({
      state: {
        ...state,
        inflight: {
          ...current,
          status: "submitted",
          operationIds: outcome.operationIds,
          operationStatuses: {},
          error: undefined,
          errorStage: undefined,
        },
      },
      changed: true,
    }));
    return { accepted: true };
  } catch (error) {
    const message = errorMessageOf(error);
    await updateInflight(bridge, batch.operationId, (state, current) => ({
      state: { ...state, inflight: { ...current, status: "failed", error: message, errorStage: "submit" } },
      changed: true,
    }));
    return { accepted: false, error: message };
  }
}

interface StatusQuery {
  readonly ok: true;
  readonly results: readonly HindsightOperationResult[];
  readonly byId: Readonly<Record<string, HindsightOperationState>>;
  readonly errorsById: Readonly<Record<string, string>>;
}
interface StatusQueryFailure {
  readonly ok: false;
  readonly error: string;
}

async function queryOperationStatuses(
  client: HindsightClient,
  destination: SyncDestination,
  ids: readonly string[],
): Promise<StatusQuery | StatusQueryFailure> {
  const results: HindsightOperationResult[] = [];
  const byId: Record<string, HindsightOperationState> = {};
  const errorsById: Record<string, string> = {};
  try {
    for (const id of ids) {
      const result = await client.operationStatus(destination.bankId, id, OPERATION_TIMEOUT_MS);
      results.push(result);
      byId[id] = result.status;
      if (result.errorMessage) errorsById[id] = result.errorMessage;
    }
  } catch (error) {
    return { ok: false, error: errorMessageOf(error) };
  }
  return { ok: true, results, byId, errorsById };
}

function operationFailureText(byId: Readonly<Record<string, HindsightOperationState>>, errorsById: Readonly<Record<string, string>>): string {
  const parts: string[] = [];
  for (const [id, status] of Object.entries(byId)) {
    if (status === "failed" || status === "cancelled") {
      parts.push(`${id}: ${status}${errorsById[id] ? `（${errorsById[id]}）` : ""}`);
    }
  }
  return parts.join("；") || "服务报告操作未成功";
}

function allCompleted(byId: Readonly<Record<string, HindsightOperationState>>): boolean {
  const values = Object.values(byId);
  return values.length > 0 && values.every((status) => status === "completed");
}

function allNotFound(byId: Readonly<Record<string, HindsightOperationState>>): boolean {
  const values = Object.values(byId);
  return values.length > 0 && values.every((status) => status === "not_found");
}

function withoutWithdrawn(batch: InflightBatch): { readonly items: readonly StoredRetainItem[]; readonly changed: boolean } {
  const withdrawn = new Set(batch.withdrawnDocumentIds);
  if (withdrawn.size === 0) return { items: batch.items, changed: false };
  const items = batch.items.filter(
    (item) => !withdrawn.has(item.documentId) && !withdrawn.has(remoteDocumentIdOf(item)),
  );
  return { items, changed: items.length !== batch.items.length };
}

async function processPendingWithdrawals(
  bridge: Pick<JinnHostBridge, "cursors">,
  clientFor: (destination: SyncDestination) => HindsightClient,
  now: () => number,
  only?: SyncDestination,
): Promise<{ readonly cascadeIncomplete: boolean; readonly messages: readonly string[] }> {
  const current = await readSyncState(bridge);
  const relevant = current.pendingWithdrawals.filter((entry) => !only || sameDestination(entry.destination, only));
  if (relevant.length === 0) return { cascadeIncomplete: false, messages: [] };
  const messages: string[] = [];
  let cascadeIncomplete = false;
  for (const withdrawal of relevant) {
    const destination = withdrawal.destination;
    const currentState = await readSyncState(bridge);
    const haltedOps = new Set<string>();
    for (const batch of currentState.halted) {
      if (!sameDestination(batch.destination, destination)) continue;
      if (!batch.items.some((item) => item.documentId === withdrawal.documentId || remoteDocumentIdOf(item) === withdrawal.documentId)) continue;
      for (const id of batch.operationIds.length > 0 ? batch.operationIds : [batch.operationId]) haltedOps.add(id);
    }
    if (haltedOps.size > 0) {
      const states: HindsightOperationState[] = [];
      let pendingVerification = false;
      try {
        for (const id of haltedOps) {
          const status = await clientFor(destination).operationStatus(destination.bankId, id, OPERATION_TIMEOUT_MS);
          states.push(status.status);
        }
      } catch (error) {
        pendingVerification = true;
        cascadeIncomplete = true;
        messages.push(
          `撤回 ${withdrawal.documentId}（${destinationLabel(destination)}）前无法确认旧批次终态，未宣称删除完成：${errorMessageOf(error)}`,
        );
      }
      if (pendingVerification) continue;
      if (states.some((status) => status === "pending" || status === "processing" || status === "unknown")) {
        cascadeIncomplete = true;
        messages.push(
          `撤回 ${withdrawal.documentId}（${destinationLabel(destination)}）的原目的地批次尚未确认终态，稍后再确认并删除。`,
        );
        continue;
      }
    }
    try {
      const result = await clientFor(destination).deleteDocumentAndRefresh(destination.bankId, withdrawal.documentId);
      await mutateState(bridge, (state) => {
        if (result.complete) {
          const pendingWithdrawals = state.pendingWithdrawals.filter(
            (entry) => !(entry.documentId === withdrawal.documentId && sameDestination(entry.destination, destination)),
          );
          return { state: { ...state, pendingWithdrawals, lastCascade: { documentId: withdrawal.documentId, destination, result } }, changed: true };
        }
        cascadeIncomplete = true;
        const detail = [
          result.listError ? `未能读全心智模型列表（${result.listError}）` : "",
          ...result.refreshErrors.map((item) => `刷新出错（${item}）`),
        ].filter(Boolean).join("；");
        const message = `撤回 ${withdrawal.documentId} 后心智模型刷新未全量完成（${destinationLabel(destination)}）：${detail || "部分模型未刷新"}`;
        messages.push(message);
        const pendingWithdrawals = state.pendingWithdrawals.map((entry) =>
          entry.documentId === withdrawal.documentId && sameDestination(entry.destination, destination)
            ? { ...entry, error: detail || "部分心智模型未刷新" }
            : entry,
        );
        return { state: { ...state, pendingWithdrawals, lastCascade: { documentId: withdrawal.documentId, destination, result }, lastError: message }, changed: true };
      });
    } catch (error) {
      const message = errorMessageOf(error);
      // If a prior attempt already deleted the remote document, Hindsight returns HTTP 404 on retry.
      // Treat strict HTTP 404 as already deleted and clear the entry instead of looping forever.
      if (/^Hindsight HTTP 404\b/iu.test(message)) {
        await mutateState(bridge, (state) => ({
          state: {
            ...state,
            pendingWithdrawals: state.pendingWithdrawals.filter(
              (entry) => !(entry.documentId === withdrawal.documentId && sameDestination(entry.destination, destination)),
            ),
          },
          changed: true,
        }));
        continue;
      }
      cascadeIncomplete = true;
      messages.push(`撤回 ${withdrawal.documentId}（${destinationLabel(destination)}）的删除失败：${message}`);
      await mutateState(bridge, (state) => ({
        state: {
          ...state,
          pendingWithdrawals: state.pendingWithdrawals.map((entry) =>
            entry.documentId === withdrawal.documentId && sameDestination(entry.destination, destination)
              ? { ...entry, error: message }
              : entry,
          ),
          lastError: `撤回后删除失败：${message}`,
        },
        changed: true,
      }));
    }
  }
  if (!cascadeIncomplete) {
    await mutateState(bridge, (state) => ({ state: { ...state, lastCompletedAt: now() }, changed: true }));
  }
  return { cascadeIncomplete, messages };
}

interface AdvanceOutcome {
  readonly status: SyncFlushResultStatus;
  readonly message: string;
  readonly completed: number;
  readonly cascadeIncomplete: boolean;
}

async function completeInflight(
  bridge: Pick<JinnHostBridge, "cursors">,
  destination: SyncDestination,
  operationId: string,
  clientFor: (target: SyncDestination) => HindsightClient,
  now: () => number,
): Promise<{ readonly completed: boolean; readonly cascadeIncomplete: boolean; readonly messages: readonly string[] }> {
  let matched = false;
  await mutateState(bridge, (state) => {
    if (!state.inflight || state.inflight.operationId !== operationId) return { state, changed: false };
    matched = true;
    const batch = state.inflight;
    const pendingWithdrawals = [...state.pendingWithdrawals];
    for (const documentId of batch.withdrawnDocumentIds) {
      if (!pendingWithdrawals.some((entry) => entry.documentId === documentId && sameDestination(entry.destination, destination))) {
        pendingWithdrawals.push({ documentId, destination });
      }
    }
    return {
      state: {
        ...state,
        inflight: null,
        pendingWithdrawals,
        lastCompletedAt: now(),
        lastError: null,
      },
      changed: true,
    };
  });
  if (!matched) return { completed: false, cascadeIncomplete: false, messages: [] };
  const withdrawals = await processPendingWithdrawals(bridge, clientFor, now, destination);
  return { completed: true, cascadeIncomplete: withdrawals.cascadeIncomplete, messages: withdrawals.messages };
}

type SubmitGate =
  | { readonly ok: true; readonly config: HindsightConfig; readonly destination: SyncDestination }
  | {
      readonly ok: false;
      readonly config: HindsightConfig;
      readonly destination: SyncDestination;
      readonly reason: "disabled" | "destination_changed";
      readonly message: string;
    };
type AuthorizeSubmit = () => Promise<SubmitGate>;

async function deniedSubmit(
  bridge: Pick<JinnHostBridge, "cursors">,
  gate: Extract<SubmitGate, { readonly ok: false }>,
  now: () => number,
): Promise<AdvanceOutcome> {
  await haltSyncForConfig(bridge, gate.config, now());
  return {
    status: gate.reason === "destination_changed" ? "destination_changed" : "disabled",
    message: gate.message,
    completed: 0,
    cascadeIncomplete: false,
  };
}

async function advanceInflight(
  bridge: Pick<JinnHostBridge, "cursors">,
  destination: SyncDestination,
  initialBatch: InflightBatch,
  options: {
    readonly manual: boolean;
    readonly client: HindsightClient;
    readonly clientFor: (target: SyncDestination) => HindsightClient;
    readonly now: () => number;
    readonly authorize: AuthorizeSubmit;
  },
): Promise<AdvanceOutcome> {
  const { manual, client, clientFor, now, authorize } = options;
  let batch = initialBatch;

  // A withdrawn document inside a failed batch must not be retried: keep only the remaining items
  // as a new request and delete/refresh the withdrawn document id as well, in case it left a trace.
  if (batch.status === "failed" && batch.errorStage === "operation" && manual && batch.withdrawnDocumentIds.length > 0) {
    const gate = await authorize();
    if (!gate.ok) return deniedSubmit(bridge, gate, now);
    const filtered = withoutWithdrawn(batch);
    if (filtered.items.length > 0 && !itemsAllowedByScope(filtered.items, gate.config.autoRetainScope)) {
      return { status: "scope_blocked", message: scopeBlockedMessage(filtered.items.length), completed: 0, cascadeIncomplete: false };
    }
    let replacement: InflightBatch | null = null;
    await updateInflight(bridge, batch.operationId, (state, current) => {
      const pendingWithdrawals = [...state.pendingWithdrawals];
      for (const documentId of current.withdrawnDocumentIds) {
        if (!pendingWithdrawals.some((entry) => entry.documentId === documentId && sameDestination(entry.destination, destination))) {
          pendingWithdrawals.push({ documentId, destination });
        }
      }
      if (filtered.items.length === 0) {
        return { state: { ...state, inflight: null, pendingWithdrawals, lastCompletedAt: now(), lastError: null }, changed: true };
      }
      replacement = {
        ...current,
        operationId: randomUUID(),
        items: filtered.items,
        status: "submitting",
        operationIds: [],
        operationStatuses: {},
        error: undefined,
        errorStage: undefined,
        submittedAt: now(),
        withdrawnDocumentIds: [],
      };
      return { state: { ...state, inflight: replacement, pendingWithdrawals }, changed: true };
    });
    if (!replacement) {
      const withdrawals = await processPendingWithdrawals(bridge, clientFor, now, destination);
      return {
        status: withdrawals.cascadeIncomplete ? "cascade_incomplete" : "completed",
        message: withdrawals.cascadeIncomplete ? withdrawals.messages.join("；") : "撤回后的批次已清除，没有剩余内容需要提交。",
        completed: 1,
        cascadeIncomplete: withdrawals.cascadeIncomplete,
      };
    }
    const submitted = await submitInflight(bridge, destination, replacement, client);
    if (!submitted.accepted) {
      return { status: "failed", message: submitted.error ?? "提交未成功，已保留待重试", completed: 0, cascadeIncomplete: false };
    }
    return { status: "submitted", message: "已过滤撤回内容并重新提交剩余条目，等待服务处理。", completed: 0, cascadeIncomplete: false };
  }

  // A non-retryable client validation rejection (HTTP 400/422) must not spin on background auto-flushes,
  // unless it is a legacy duplicate-document_id batch now fixed by `retainItemsOf` or items were withdrawn.
  if (
    batch.status === "failed" &&
    batch.errorStage === "submit" &&
    !manual &&
    isNonRetryableSubmitError(batch.error) &&
    !isRecoverableDuplicateDocBatch(batch) &&
    !withoutWithdrawn(batch).changed
  ) {
    return {
      status: "failed",
      message: `上一批次提交被服务端拒绝，已暂停自动重试：${batch.error ?? "原因未知"}。排查后可点击「立即同步」重试或撤回相关条目。`,
      completed: 0,
      cascadeIncomplete: false,
    };
  }

  // A server-side operation failure is retried only when the person asked for a sync now, and
  // through the service's own retry endpoint with the same operation ids.
  if (batch.status === "failed" && batch.errorStage === "operation") {
    if (!manual) {
      return {
        status: "failed",
        message: `上一批次失败，已保留待重试：${batch.error ?? "原因未知"}。点击「立即同步」会用原批次重试。`,
        completed: 0,
        cascadeIncomplete: false,
      };
    }
    const operationIds = batch.operationIds.length > 0 ? batch.operationIds : [batch.operationId];
    const retryIds = operationIds.filter((id) => {
      const status = batchStatuses(batch)[id];
      return status === "failed" || status === "cancelled";
    });
    const toRetry = retryIds.length > 0 ? retryIds : operationIds;
    for (const id of toRetry) {
      const gate = await authorize();
      if (!gate.ok) return deniedSubmit(bridge, gate, now);
      if (!itemsAllowedByScope(batch.items, gate.config.autoRetainScope)) {
        return { status: "scope_blocked", message: scopeBlockedMessage(batch.items.length), completed: 0, cascadeIncomplete: false };
      }
      try {
        const retried = await client.retryOperation(destination.bankId, id);
        if (!retried.accepted) {
          const error = `服务拒绝了操作 ${id} 的重试`;
          await updateInflight(bridge, batch.operationId, (state, current) => ({
            state: { ...state, inflight: { ...current, status: "failed", error, errorStage: "operation" } },
            changed: true,
          }));
          return { status: "failed", message: error, completed: 0, cascadeIncomplete: false };
        }
      } catch (error) {
        const message = `重试操作 ${id} 失败：${errorMessageOf(error)}`;
        await updateInflight(bridge, batch.operationId, (state, current) => ({
          state: { ...state, inflight: { ...current, status: "failed", error: message, errorStage: "operation" } },
          changed: true,
        }));
        return { status: "failed", message, completed: 0, cascadeIncomplete: false };
      }
    }
    const statuses: Record<string, HindsightOperationState> = { ...batchStatuses(batch) };
    for (const id of toRetry) statuses[id] = "pending";
    const refreshed = await updateInflight(bridge, batch.operationId, (state, current) => ({
      state: {
        ...state,
        inflight: {
          ...current,
          status: "submitted",
          operationStatuses: statuses,
          error: undefined,
          errorStage: undefined,
        },
      },
      changed: true,
    }));
    batch = refreshed.inflight ?? batch;
  }

  const ids = batch.operationIds.length > 0 ? batch.operationIds : [batch.operationId];
  const query = await queryOperationStatuses(client, destination, ids);
  if (!query.ok) {
    const message = `无法确认上一批次状态，已保留待核验（不会另起新批次重发）：${query.error}`;
    await updateInflight(bridge, batch.operationId, (state, current) => ({
      state: { ...state, inflight: { ...current, status: "unknown", error: query.error, errorStage: "verify" } },
      changed: true,
    }));
    return { status: "unknown", message, completed: 0, cascadeIncomplete: false };
  }

  // Nothing was accepted under this operation id. Re-submitting the identical batch with the same
  // operation id is the only safe retry; if withdrawal changed its items first, it becomes a new request.
  if (allNotFound(query.byId) && (batch.status === "submitting" || batch.status === "failed" || batch.status === "unknown")) {
    const filtered = withoutWithdrawn(batch);
    if (filtered.changed && filtered.items.length === 0) {
      const cleared = await mutateState(bridge, (state) => {
        if (!state.inflight || state.inflight.operationId !== batch.operationId) return { state, changed: false };
        return { state: { ...state, inflight: null, lastCompletedAt: now(), lastError: null }, changed: true };
      });
      if (!cleared.inflight) {
        const withdrawals = await processPendingWithdrawals(bridge, clientFor, now, destination);
        return {
          status: withdrawals.cascadeIncomplete ? "cascade_incomplete" : "completed",
          message: withdrawals.cascadeIncomplete ? withdrawals.messages.join("；") : "已撤回的在途批次没有剩余内容需要提交。",
          completed: 1,
          cascadeIncomplete: withdrawals.cascadeIncomplete,
        };
      }
      return { status: "submitted", message: "批次状态已变化，等待下一次确认。", completed: 0, cascadeIncomplete: false };
    }
    const resubmitGate = await authorize();
    if (!resubmitGate.ok) return deniedSubmit(bridge, resubmitGate, now);
    if (!itemsAllowedByScope(filtered.items, resubmitGate.config.autoRetainScope)) {
      return { status: "scope_blocked", message: scopeBlockedMessage(filtered.items.length), completed: 0, cascadeIncomplete: false };
    }
    const operationId = filtered.changed ? randomUUID() : batch.operationId;
    let resubmitted: InflightBatch | null = null;
    await updateInflight(bridge, batch.operationId, (state, current) => {
      resubmitted = {
        ...current,
        operationId,
        items: filtered.items,
        status: "submitting",
        operationIds: [],
        operationStatuses: {},
        error: undefined,
        errorStage: undefined,
        submittedAt: now(),
        withdrawnDocumentIds: [],
      };
      return { state: { ...state, inflight: resubmitted }, changed: true };
    });
    if (!resubmitted) return { status: "submitted", message: "批次状态已变化，等待下一次确认。", completed: 0, cascadeIncomplete: false };
    const submitOutcome = await submitInflight(bridge, destination, resubmitted, client);
    if (!submitOutcome.accepted) {
      return { status: "failed", message: submitOutcome.error ?? "提交未成功，已保留待重试", completed: 0, cascadeIncomplete: false };
    }
    return { status: "submitted", message: "已用同一批次重试提交，等待服务处理。", completed: 0, cascadeIncomplete: false };
  }

  const byId = { ...batchStatuses(batch), ...query.byId };
  if (allCompleted(byId)) {
    const done = await completeInflight(bridge, destination, batch.operationId, clientFor, now);
    if (!done.completed) {
      return { status: "destination_changed", message: "批次已停止（配置或目的地已变更），没有宣称完成。", completed: 0, cascadeIncomplete: false };
    }
    return {
      status: done.cascadeIncomplete ? "cascade_incomplete" : "completed",
      message: done.cascadeIncomplete
        ? `批次已完成，但${done.messages.join("；")}`
        : "批次已完成（服务确认全部操作终态成功）。",
      completed: 1,
      cascadeIncomplete: done.cascadeIncomplete,
    };
  }

  if (Object.values(query.byId).some((status) => status === "failed" || status === "cancelled")) {
    const error = operationFailureText(query.byId, query.errorsById);
    await updateInflight(bridge, batch.operationId, (state, current) => ({
      state: { ...state, inflight: { ...current, status: "failed", operationStatuses: byId, error, errorStage: "operation" } },
      changed: true,
    }));
    return { status: "failed", message: `服务报告批次失败，已保留待重试：${error}`, completed: 0, cascadeIncomplete: false };
  }

  if (Object.values(query.byId).some((status) => status === "not_found" || status === "unknown")) {
    const error = "部分操作状态无法确认（未找到或未知），没有盲目重发";
    await updateInflight(bridge, batch.operationId, (state, current) => ({
      state: { ...state, inflight: { ...current, status: "unknown", operationStatuses: byId, error, errorStage: "verify" } },
      changed: true,
    }));
    return { status: "unknown", message: error, completed: 0, cascadeIncomplete: false };
  }

  await updateInflight(bridge, batch.operationId, (state, current) => ({
    state: { ...state, inflight: { ...current, status: "submitted", operationStatuses: byId } },
    changed: true,
  }));
  return {
    status: "submitted",
    message: "批次已提交，等待服务处理（尚未确认完成）。",
    completed: 0,
    cascadeIncomplete: false,
  };
}

export type SyncFlushResultStatus =
  | "disabled"
  | "idle"
  | "queued"
  | "submitted"
  | "in_progress"
  | "completed"
  | "failed"
  | "unknown"
  | "destination_changed"
  | "scope_blocked"
  | "cascade_incomplete";

export interface SyncFlushResult {
  readonly status: SyncFlushResultStatus;
  readonly message: string;
  readonly pendingCount: number;
  readonly inflight: boolean;
  readonly completedBatches: number;
  readonly cascadeIncomplete: boolean;
}

export interface FlushRequest {
  readonly bridge: Pick<JinnHostBridge, "cursors">;
  readonly config: HindsightConfig;
  /** Manual "sync now": drains pending, retries a failed operation through the service's retry API, confirms in-flight batches. */
  readonly manual?: boolean;
  /** Idle-timer or shutdown flush: drains pending below batch threshold without auto-retrying failed operations. */
  readonly forcePending?: boolean;
  readonly now?: () => number;
  readonly fetchImpl?: FetchLike;
  /** Reads the current authorization/destination fresh before each request; defaults to persisted config when present. */
  readonly resolveConfig?: () => Promise<HindsightConfig>;
}

function selectBatch(items: readonly StoredRetainItem[]): readonly StoredRetainItem[] {
  const groups = new Map<string, StoredRetainItem[]>();
  for (const item of items) {
    const group = groups.get(item.documentId) ?? [];
    group.push(item);
    groups.set(item.documentId, group);
  }
  const selected: StoredRetainItem[] = [];
  let bytes = 0;
  for (const group of groups.values()) {
    const groupBytes = pendingBytes(group);
    if (selected.length > 0 && (selected.length + group.length > SYNC_BATCH_MAX_ITEMS || bytes + groupBytes > SYNC_BATCH_MAX_BYTES)) break;
    selected.push(...group);
    bytes += groupBytes;
    if (selected.length >= SYNC_BATCH_MAX_ITEMS || bytes >= SYNC_BATCH_MAX_BYTES) break;
  }
  return selected;
}

/** Runs the sync loop; serialized across sessions in this process so one batch is never submitted twice. */
export function flushRetainSync(request: FlushRequest): Promise<SyncFlushResult> {
  return withProcessLock(FLUSH_LOCK_KEY, () => flushRetainSyncLocked(request));
}

async function flushRetainSyncLocked(request: FlushRequest): Promise<SyncFlushResult> {
  const { bridge, config } = request;
  const manual = request.manual === true;
  const now = request.now ?? Date.now;
  const destination = destinationOf(config);
  const clientFor = (target: SyncDestination): HindsightClient => createHindsightClient(target.endpoint, request.fetchImpl);

  const authorize = async (): Promise<SubmitGate> => {
    let effective: HindsightConfig;
    try {
      effective = request.resolveConfig
        ? await request.resolveConfig()
        : await readEffectiveHindsightConfig(request.bridge, request.config);
    } catch (error) {
      return {
        ok: false,
        config: request.config,
        destination,
        reason: "disabled",
        message: `无法确认当前同步授权，停止提交：${errorMessageOf(error)}`,
      };
    }
    const currentDestination = destinationOf(effective);
    if (!effective.enabled || !effective.autoRetain) {
      return {
        ok: false,
        config: effective,
        destination: currentDestination,
        reason: "disabled",
        message: "Hindsight 自动学习已关闭或未授权，停止提交新批次。",
      };
    }
    if (!sameDestination(currentDestination, destination)) {
      return {
        ok: false,
        config: effective,
        destination: currentDestination,
        reason: "destination_changed",
        message: "配置目的地已变更，旧批次已停止提交，不会转发到新库。",
      };
    }
    return { ok: true, config: effective, destination: currentDestination };
  };

  const stoppedResult = async (
    gate: Extract<SubmitGate, { readonly ok: false }>,
    completedBatches: number,
    cascadeIncomplete: boolean,
  ): Promise<SyncFlushResult> => {
    await haltSyncForConfig(bridge, gate.config, now());
    const state = await readSyncState(bridge);
    return {
      status: gate.reason === "destination_changed" ? "destination_changed" : "disabled",
      message: gate.message,
      pendingCount: state.pending.length,
      inflight: state.inflight !== null && sameDestination(state.inflight.destination, destination),
      completedBatches,
      cascadeIncomplete,
    };
  };

  if (!config.enabled || !config.autoRetain) {
    await haltSyncForConfig(bridge, config, now());
    const state = await readSyncState(bridge);
    return {
      status: "disabled",
      message: "Hindsight 语义记忆未启用或未开启自动写入，没有同步。",
      pendingCount: state.pending.length,
      inflight: state.inflight !== null,
      completedBatches: 0,
      cascadeIncomplete: false,
    };
  }

  let completedBatches = 0;
  let cascadeIncomplete = false;
  let lastMessage = "";
  for (let step = 0; step < MAX_FLUSH_STEPS; step += 1) {
    // Re-check current authorization and destination before touching the service for anything.
    const gate = await authorize();
    if (!gate.ok) return stoppedResult(gate, completedBatches, cascadeIncomplete);

    let state = await readSyncState(bridge);
    if (state.inflight && sameDestination(state.inflight.destination, destination)) {
      const advanced = await advanceInflight(bridge, destination, state.inflight, {
        manual,
        client: clientFor(destination),
        clientFor,
        now,
        authorize,
      });
      completedBatches += advanced.completed;
      if (advanced.cascadeIncomplete) cascadeIncomplete = true;
      lastMessage = advanced.message;
      if (advanced.status !== "completed") {
        const after = await readSyncState(bridge);
        return {
          status: advanced.status,
          message: advanced.message,
          pendingCount: after.pending.length,
          inflight: after.inflight !== null,
          completedBatches,
          cascadeIncomplete,
        };
      }
      continue;
    }

    state = await readSyncState(bridge);
    // A prior withdrawal whose delete failed is retried against its original destination, without
    // ever claiming completion while it stays unfinished.
    const withdrawals = await processPendingWithdrawals(bridge, clientFor, now);
    if (withdrawals.cascadeIncomplete) cascadeIncomplete = true;
    if (withdrawals.messages.length > 0) lastMessage = withdrawals.messages.join("；");
    if (state.pendingWithdrawals.length > 0 || withdrawals.cascadeIncomplete) {
      state = await readSyncState(bridge);
    }
    const scope = gate.config.autoRetainScope;
    const allPending = pendingFor(state, destination);
    const { allowed: pending, blocked: blockedPending } = allowedPendingByDocument(allPending, scope);
    const due = manual || request.forcePending === true || shouldAutoFlushItems(pending, now());
    const blockedNote = blockedPending.length > 0
      ? `另有 ${blockedPending.length} 条待同步内容因学习范围收窄为「仅本人对话」暂不提交。`
      : "";
    const otherPending = state.pending.filter((item) => !sameDestination(item.destination, destination)).length;
    if (pending.length === 0) {
      if (completedBatches > 0) {
        return {
          status: cascadeIncomplete ? "cascade_incomplete" : "completed",
          message: cascadeIncomplete
            ? lastMessage
            : `同步完成（服务确认全部操作终态成功）。${blockedNote}`,
          pendingCount: state.pending.length,
          inflight: false,
          completedBatches,
          cascadeIncomplete,
        };
      }
      if (cascadeIncomplete) {
        return {
          status: "cascade_incomplete",
          message: lastMessage || "撤回后删除或刷新未完成。",
          pendingCount: state.pending.length,
          inflight: false,
          completedBatches,
          cascadeIncomplete: true,
        };
      }
      if (blockedPending.length > 0) {
        return {
          status: "scope_blocked",
          message: scopeBlockedMessage(blockedPending.length),
          pendingCount: state.pending.length,
          inflight: false,
          completedBatches,
          cascadeIncomplete,
        };
      }
      if (otherPending > 0) {
        return {
          status: "destination_changed",
          message: `${otherPending} 条待同步项属于之前的目的地，不会转发到当前记忆库；请切回原配置后再同步。`,
          pendingCount: otherPending,
          inflight: false,
          completedBatches,
          cascadeIncomplete,
        };
      }
      if (state.halted.length > 0 && manual) {
        return {
          status: "destination_changed",
          message: `有 ${state.halted.length} 个旧批次因目的地变更或关闭已停止提交，不会自动转发。`,
          pendingCount: 0,
          inflight: false,
          completedBatches,
          cascadeIncomplete,
        };
      }
      return {
        status: "idle",
        message: state.pendingWithdrawals.length > 0 ? "没有新的待同步项；仍有撤回删除待完成。" : "没有待同步项。",
        pendingCount: 0,
        inflight: false,
        completedBatches,
        cascadeIncomplete,
      };
    }
    if (!due) {
      if (completedBatches > 0 || cascadeIncomplete) {
        return {
          status: cascadeIncomplete ? "cascade_incomplete" : "completed",
          message: cascadeIncomplete
            ? lastMessage
            : `同步完成（服务确认全部操作终态成功）；另有 ${pending.length} 条待同步项未达到批量阈值。${blockedNote}`,
          pendingCount: state.pending.length,
          inflight: false,
          completedBatches,
          cascadeIncomplete,
        };
      }
      return {
        status: "queued",
        message: `已暂存待同步 ${pending.length} 条，未达到批量阈值。${blockedNote}`,
        pendingCount: state.pending.length,
        inflight: false,
        completedBatches,
        cascadeIncomplete,
      };
    }

    const selected = selectBatch(pending);
    if (selected.length === 0) continue;
    const selectedIds = new Set(selected.map((item) => item.id));
    let batch: InflightBatch | null = null;
    await mutateState(bridge, (current) => {
      if (current.inflight) return { state: current, changed: false };
      const stillPending = current.pending.filter((item) => !selectedIds.has(item.id));
      batch = {
        operationId: randomUUID(),
        destination,
        items: selected,
        submittedAt: now(),
        status: "submitting",
        operationIds: [],
        operationStatuses: {},
        withdrawnDocumentIds: [],
      };
      return { state: { ...current, pending: stillPending, inflight: batch }, changed: true };
    });
    if (!batch) continue;
    const created: InflightBatch = batch;
    // The authorization could change while the state was being written; re-check right before POST.
    const beforeSubmit = await authorize();
    if (!beforeSubmit.ok) return stoppedResult(beforeSubmit, completedBatches, cascadeIncomplete);
    if (!itemsAllowedByScope(created.items, beforeSubmit.config.autoRetainScope)) {
      await mutateState(bridge, (current) => {
        if (!current.inflight || current.inflight.operationId !== created.operationId) return { state: current, changed: false };
        const pendingIds = new Set(current.pending.map((item) => item.id));
        const restored = [...created.items.filter((item) => !pendingIds.has(item.id)), ...current.pending];
        return { state: { ...current, pending: restored, inflight: null }, changed: true };
      });
      const after = await readSyncState(bridge);
      return {
        status: "scope_blocked",
        message: scopeBlockedMessage(created.items.length),
        pendingCount: after.pending.length,
        inflight: false,
        completedBatches,
        cascadeIncomplete,
      };
    }
    const submitted = await submitInflight(bridge, destination, created, clientFor(destination));
    if (!submitted.accepted) {
      const after = await readSyncState(bridge);
      return {
        status: "failed",
        message: `提交失败，已保留待重试：${submitted.error ?? "原因未知"}`,
        pendingCount: after.pending.length,
        inflight: after.inflight !== null,
        completedBatches,
        cascadeIncomplete,
      };
    }
    const afterSubmit = await readSyncState(bridge);
    if (!afterSubmit.inflight || afterSubmit.inflight.operationId !== created.operationId) {
      const halted = afterSubmit.halted.find((entry) => entry.operationId === created.operationId);
      if (halted) {
        return {
          status: halted.haltReason.includes("目的地") ? "destination_changed" : "disabled",
          message: halted.haltReason,
          pendingCount: afterSubmit.pending.length,
          inflight: false,
          completedBatches,
          cascadeIncomplete,
        };
      }
      return {
        status: "unknown",
        message: "批次在提交过程中状态已变化，没有发起新批次；请核验后再同步。",
        pendingCount: afterSubmit.pending.length,
        inflight: afterSubmit.inflight !== null,
        completedBatches,
        cascadeIncomplete,
      };
    }
    // The next loop pass asks the service for the operation status; 'submitted' is never treated as completed.
  }

  const finalState = await readSyncState(bridge);
  return {
    status: "submitted",
    message: lastMessage || "同步仍在进行中，已提交批次尚未确认完成。",
    pendingCount: finalState.pending.length,
    inflight: finalState.inflight !== null,
    completedBatches,
    cascadeIncomplete,
  };
}

/** A compact status line for the settings panel: pending, in-flight, stopped and rejected facts. */
export function describeSyncState(state: SyncState, scope?: HindsightRetainScope): string {
  const parts: string[] = [];
  if (state.pending.length > 0) parts.push(`待同步 ${state.pending.length} 条`);
  if (scope) {
    const blockedDocuments = new Set(
      state.pending
        .filter((item) => !isRetainItemAllowedByScope(item, scope))
        .map((item) => item.documentId),
    );
    const blocked = state.pending.filter((item) => blockedDocuments.has(item.documentId)).length;
    if (blocked > 0) parts.push(`其中 ${blocked} 条因学习范围收窄（仅本人对话）暂不提交`);
  }
  if (state.inflight) {
    if (state.inflight.status === "submitted") parts.push("批次已提交待确认");
    else if (state.inflight.status === "submitting") parts.push("批次提交待核验");
    else if (state.inflight.status === "failed") parts.push(`批次失败待重试（${state.inflight.error ?? "原因未知"}）`);
    else parts.push("批次状态未知待核验");
  }
  if (state.halted.length > 0) parts.push(`已停止旧批次 ${state.halted.length} 个（不转发）`);
  if (state.pendingWithdrawals.length > 0) parts.push(`撤回后待删除 ${state.pendingWithdrawals.length} 条`);
  if (state.rejected) parts.push(`有 ${state.rejected.count} 轮因待同步容量已满未自动接纳`);
  if (state.lastCascade && !state.lastCascade.result.complete) {
    const reason = state.lastCascade.result.listError ?? state.lastCascade.result.refreshErrors[0] ?? "部分模型未刷新";
    parts.push(`撤回后心智模型刷新未全量完成（${state.lastCascade.documentId}: ${reason}）`);
  }
  if (parts.length === 0) return "没有待同步项";
  return parts.join(" · ");
}
