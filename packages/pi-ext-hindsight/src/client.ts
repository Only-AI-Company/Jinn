/** Typed HTTP client for Hindsight API using Node's built-in fetch (zero npm dependencies). */

export type HindsightTagsMatch = "any" | "all_strict" | "any_strict" | "all";

export interface HindsightHealthResult {
  readonly ok: boolean;
  readonly status?: string;
  readonly error?: string;
}

export interface HindsightRecallItem {
  readonly id?: string;
  readonly text: string;
  readonly type?: string;
  readonly score?: number;
  readonly documentId?: string;
  readonly tags?: readonly string[];
  readonly occurredStart?: string;
}

export interface HindsightRecallOptions {
  readonly query: string;
  readonly tags?: readonly string[];
  readonly tagsMatch?: HindsightTagsMatch;
  readonly minScore?: number;
  readonly limit?: number;
  readonly preferObservations?: boolean;
}

export interface HindsightRetainItem {
  readonly content: string;
  readonly documentId?: string;
  readonly timestamp?: string;
  readonly tags?: readonly string[];
}

export interface HindsightRetainOptions {
  readonly async?: boolean;
  readonly timeoutMs?: number;
  /** Client-supplied UUID: the service's identity for this async batch, so a retry never enqueues a duplicate. */
  readonly operationId?: string;
}

/** What the retain endpoint actually answered: accepted or not, and every operation id to confirm (not only the first). */
export interface HindsightRetainOutcome {
  readonly accepted: boolean;
  readonly operationIds: readonly string[];
  readonly itemsCount?: number;
  readonly raw: unknown;
}

export type HindsightOperationState =
  | "pending"
  | "processing"
  | "completed"
  | "failed"
  | "cancelled"
  | "not_found"
  | "unknown";

export interface HindsightOperationResult {
  readonly operationId: string;
  readonly status: HindsightOperationState;
  readonly errorMessage?: string;
  readonly raw?: unknown;
}

export interface HindsightReflectOptions {
  readonly query: string;
  readonly tags?: readonly string[];
  readonly tagsMatch?: HindsightTagsMatch;
}

export interface HindsightReflectResult {
  readonly text: string;
}

export interface HindsightMentalModel {
  readonly id: string;
  readonly name: string;
  readonly content: string;
  readonly sourceQuery?: string;
  readonly tags?: readonly string[];
}

export interface HindsightStats {
  readonly totalNodes?: number;
  readonly totalLinks?: number;
  readonly totalDocuments?: number;
  readonly raw: Readonly<Record<string, unknown>>;
}

export interface HindsightMentalModelList {
  readonly items: readonly HindsightMentalModel[];
  /**
   * False when the read stopped at its page limit before the service's list ended. `items` is then
   * only the beginning of the list, which is not the whole of it.
   */
  readonly complete: boolean;
}

export interface HindsightMemoryUnit {
  readonly id: string;
  readonly text: string;
  readonly type?: string;
  readonly documentId?: string;
  readonly tags?: readonly string[];
  readonly occurredStart?: string;
  readonly occurredEnd?: string;
  readonly mentionedAt?: string;
  readonly state?: string;
  readonly raw?: unknown;
}

/**
 * Matches Hindsight 1.3.2 `UpdateMemoryRequest` for `PATCH /memories/{memory_id}`.
 * NOTE: `tags` and `metadata` are intentionally omitted because the endpoint does not support them.
 * To change authority tags, invalidate the old unit and retain a new item instead.
 */
export interface HindsightUpdateMemoryRequest {
  readonly text?: string;
  readonly state?: "invalidated" | "valid";
  readonly reason?: string;
  readonly occurredStart?: string | null;
  readonly occurredEnd?: string | null;
  readonly mentionedAt?: string | null;
  readonly factType?: "world" | "experience";
  readonly entities?: readonly string[];
  readonly resolveEntities?: boolean;
}

/** The outcome of a whole fan-out: the models whose refresh the service accepted, and each refusal with its reason. */
export interface HindsightMentalModelRefreshes {
  readonly refreshed: readonly string[];
  readonly failures: readonly HindsightMentalModelRefreshFailure[];
}

export interface HindsightMentalModelRefreshFailure {
  readonly model: HindsightMentalModel;
  readonly message: string;
}

export interface HindsightDeleteCascadeResult {
  readonly deleted: boolean;
  /** Set when the models could not be listed — or not listed to the end. What was not listed was not refreshed. */
  readonly listError?: string;
  /** The models whose refresh the service accepted. It runs each one in the background. */
  readonly refreshedMentalModels: readonly string[];
  /** `model: reason`, for each refresh the service refused. */
  readonly refreshErrors: readonly string[];
  /**
   * True only when every model was listed and every refresh was accepted. It says the cascade was
   * carried through, not that the summaries are rewritten: that the service does in its own time.
   */
  readonly complete: boolean;
}

/** What an error says, as one line of text. */
export function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Statuses a health body may report and still mean the service can serve. */
const HEALTHY_STATUSES: ReadonlySet<string> = new Set(["ok", "healthy"]);

const MODELS_PAGE_SIZE = 100;
/** Ten pages is as far as one read goes: the service itself hands out no more than a thousand models at a time. */
const MODELS_MAX_PAGES = 10;
/** Refreshes are independent submits; the fan-out is bounded so a large bank cannot open unbounded sockets. */
const MENTAL_MODEL_REFRESH_CONCURRENCY = 40;

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readString(obj: Record<string, unknown>, ...keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === "string" && val.length > 0) return val;
  }
  return undefined;
}

function readNumber(obj: Record<string, unknown>, ...keys: readonly string[]): number | undefined {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === "number" && Number.isFinite(val)) return val;
  }
  return undefined;
}

function readStringArray(obj: Record<string, unknown>, key: string): readonly string[] | undefined {
  const val = obj[key];
  if (!Array.isArray(val)) return undefined;
  return val.filter((item): item is string => typeof item === "string");
}

/**
 * The service's own ranking score, `scores.final`, which every result it scored carries. The flat
 * names — `score`, `similarity`, `relevance` — are read only when there is none, for a service that
 * reports that way instead. A result with neither is left without a score, for the caller to hold
 * back when it asked for a floor.
 */
function readScore(raw: Record<string, unknown>): number | undefined {
  if (isRecord(raw.scores)) {
    const final = readNumber(raw.scores, "final");
    if (final !== undefined) return final;
  }
  return readNumber(raw, "score", "similarity", "relevance");
}

const OPERATION_STATES: ReadonlySet<string> = new Set([
  "pending",
  "processing",
  "completed",
  "failed",
  "cancelled",
  "not_found",
  "unknown",
]);

/** Reads the service's retain answer. A response that lists several strategy groups is believed in full. */
export function parseRetainOutcome(raw: unknown, fallbackOperationId?: string): HindsightRetainOutcome {
  const accepted = !(isRecord(raw) && raw.success === false);
  const ids: string[] = [];
  const add = (id: string | undefined): void => {
    if (id && !ids.includes(id)) ids.push(id);
  };
  if (isRecord(raw)) {
    for (const id of readStringArray(raw, "operation_ids") ?? []) add(id);
    add(readString(raw, "operation_id"));
  }
  // Only when the service named none do we fall back to the client-supplied operation id.
  if (ids.length === 0 && fallbackOperationId) add(fallbackOperationId);
  const itemsCount = isRecord(raw) ? readNumber(raw, "items_count") : undefined;
  return { accepted, operationIds: ids, ...(itemsCount !== undefined ? { itemsCount } : {}), raw };
}

/** Parses one operation status answer into the states the caller reasons about. */
export function parseOperationResult(operationId: string, raw: unknown): HindsightOperationResult {
  const record = isRecord(raw) ? raw : {};
  const statusRaw = readString(record, "status", "state")?.toLowerCase();
  const status: HindsightOperationState = statusRaw && OPERATION_STATES.has(statusRaw)
    ? (statusRaw as HindsightOperationState)
    : "unknown";
  const errorMessage = readString(record, "error_message", "error", "message");
  return { operationId, status, ...(errorMessage ? { errorMessage } : {}), raw };
}

/** Whether an error is an HTTP answer with `status`, as `requestJson` reports it. */
function isHttpStatus(error: unknown, status: number): boolean {
  return error instanceof Error && error.message.includes(`Hindsight HTTP ${status} `);
}

function parseRecallItem(raw: unknown): HindsightRecallItem | null {
  if (!isRecord(raw)) return null;
  const text = readString(raw, "text", "content", "fact", "summary");
  if (!text) return null;
  return {
    id: readString(raw, "id", "fact_id"),
    text,
    type: readString(raw, "type", "fact_type"),
    score: readScore(raw),
    documentId: readString(raw, "document_id", "documentId"),
    tags: readStringArray(raw, "tags"),
    occurredStart: readString(raw, "occurred_start", "occurredStart", "timestamp"),
  };
}

function parseMentalModel(raw: unknown): HindsightMentalModel | null {
  if (!isRecord(raw)) return null;
  const id = readString(raw, "id", "mental_model_id");
  if (!id) return null;
  return {
    id,
    name: readString(raw, "name", "title") ?? id,
    content: readString(raw, "content", "summary", "text") ?? "",
    sourceQuery: readString(raw, "source_query", "sourceQuery"),
    tags: readStringArray(raw, "tags"),
  };
}

function combineSignal(timeoutMs: number, externalSignal?: AbortSignal): { readonly signal: AbortSignal; readonly cleanup: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`Hindsight request timed out after ${timeoutMs}ms`)), timeoutMs);
  const onAbort = (): void => controller.abort(externalSignal?.reason);
  if (externalSignal) {
    if (externalSignal.aborted) {
      clearTimeout(timer);
      controller.abort(externalSignal.reason);
    } else {
      externalSignal.addEventListener("abort", onAbort, { once: true });
    }
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      externalSignal?.removeEventListener("abort", onAbort);
    },
  };
}

export class HindsightClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: FetchLike;

  constructor(baseUrl: string, fetchImpl: FetchLike = globalThis.fetch.bind(globalThis)) {
    this.baseUrl = baseUrl.replace(/\/+$/u, "");
    this.fetchImpl = fetchImpl;
  }

  private async requestJson(
    path: string,
    init: { readonly method: string; readonly body?: unknown; readonly timeoutMs?: number; readonly signal?: AbortSignal },
  ): Promise<unknown> {
    const { signal, cleanup } = combineSignal(init.timeoutMs ?? 15_000, init.signal);
    try {
      const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method: init.method,
        headers: init.body !== undefined ? { "Content-Type": "application/json" } : undefined,
        body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
        signal,
      });
      if (!response.ok) {
        const text = await response.text().catch(() => "");
        throw new Error(`Hindsight HTTP ${response.status} on ${init.method} ${path}: ${text.slice(0, 240)}`);
      }
      const text = await response.text();
      if (!text.trim()) return {};
      return JSON.parse(text) as unknown;
    } finally {
      cleanup();
    }
  }

  async health(timeoutMs = 1500, signal?: AbortSignal): Promise<HindsightHealthResult> {
    let data: unknown;
    try {
      data = await this.requestJson("/health", { method: "GET", timeoutMs, signal });
    } catch (error) {
      return { ok: false, error: errorMessageOf(error) };
    }
    // A status code of 200 says the process answered. A body that says how the service is doing is
    // believed over the code: until 2026-12-15 an answer of `{"status":"unhealthy"}` counted as healthy.
    const status = isRecord(data) ? readString(data, "status") : undefined;
    if (status !== undefined && !HEALTHY_STATUSES.has(status.toLowerCase())) {
      const detail = isRecord(data) ? readString(data, "reason", "error", "detail") : undefined;
      return { ok: false, status, error: `服务应答了，但报告自身状态为「${status}」${detail ? `：${detail}` : ""}` };
    }
    return { ok: true, status: status ?? "ok" };
  }

  async ensureBank(bankId: string, signal?: AbortSignal): Promise<void> {
    await this.requestJson(`/v1/default/banks/${encodeURIComponent(bankId)}`, {
      method: "PUT",
      body: { name: bankId },
      timeoutMs: 8_000,
      signal,
    });
  }

  async stats(bankId: string, signal?: AbortSignal): Promise<HindsightStats> {
    const data = await this.requestJson(`/v1/default/banks/${encodeURIComponent(bankId)}/stats`, {
      method: "GET",
      timeoutMs: 5_000,
      signal,
    });
    const record = isRecord(data) ? data : {};
    return {
      totalNodes: readNumber(record, "total_nodes", "node_count"),
      totalLinks: readNumber(record, "total_links", "link_count"),
      totalDocuments: readNumber(record, "total_documents", "document_count"),
      raw: record,
    };
  }

  async browseDocuments(bankId: string, options: {query?:string;offset?:number;limit?:number} = {}, signal?: AbortSignal): Promise<unknown> {
    const query = new URLSearchParams({limit:String(Math.max(1,Math.min(20,options.limit??10))),offset:String(Math.max(0,options.offset??0)),time_field:"created_at"});
    if(options.query?.trim())query.set("q",options.query.trim().slice(0,200));
    return this.requestJson(`/v1/default/banks/${encodeURIComponent(bankId)}/documents?${query}`,{method:"GET",timeoutMs:5000,signal});
  }

  async browseMemories(bankId:string, options:{query?:string;offset?:number;limit?:number}={},signal?:AbortSignal):Promise<unknown>{
    const query=new URLSearchParams({limit:String(Math.max(1,Math.min(20,options.limit??10))),offset:String(Math.max(0,options.offset??0))});
    if(options.query?.trim())query.set("q",options.query.trim().slice(0,200));
    return this.requestJson(`/v1/default/banks/${encodeURIComponent(bankId)}/memories/list?${query}`,{method:"GET",timeoutMs:5000,signal});
  }

  async readDocument(bankId:string, documentId:string, signal?:AbortSignal):Promise<unknown>{
    if(!documentId.trim() || documentId.length>240)throw new Error("无效记忆来源标识");
    return this.requestJson(`/v1/default/banks/${encodeURIComponent(bankId)}/documents/${encodeURIComponent(documentId)}`,{method:"GET",timeoutMs:5000,signal});
  }

  async recall(
    bankId: string,
    options: HindsightRecallOptions,
    timeoutMs = 5_000,
    signal?: AbortSignal,
  ): Promise<readonly HindsightRecallItem[]> {
    const body: Record<string, unknown> = {
      query: options.query,
      prefer_observations: options.preferObservations ?? true,
    };
    if (options.tags && options.tags.length > 0) {
      body.tags = [...options.tags];
      body.tags_match = options.tagsMatch ?? "all_strict";
    }
    const data = await this.requestJson(`/v1/default/banks/${encodeURIComponent(bankId)}/memories/recall`, {
      method: "POST",
      body,
      timeoutMs,
      signal,
    });

    const rawList = isRecord(data)
      ? Array.isArray(data.results)
        ? data.results
        : Array.isArray(data.memories)
          ? data.memories
          : []
      : Array.isArray(data)
        ? data
        : [];

    const parsed = rawList.map(parseRecallItem).filter((item): item is HindsightRecallItem => item !== null);
    const minScore = options.minScore ?? 0;
    // With a floor, a result the service did not score is held back. Until 2026-12-15 such a result
    // went through, and so did every result: the service reports its score as `scores.final`, which
    // was not being read.
    const filtered =
      minScore > 0 ? parsed.filter((item) => item.score !== undefined && item.score >= minScore) : parsed;
    const limit = options.limit && options.limit > 0 ? options.limit : 10;
    return filtered.slice(0, limit);
  }

  async retain(
    bankId: string,
    items: readonly HindsightRetainItem[],
    options: HindsightRetainOptions = {},
    signal?: AbortSignal,
  ): Promise<unknown> {
    const payload = {
      items: items.map((item) => ({
        content: item.content,
        ...(item.documentId ? { document_id: item.documentId } : {}),
        ...(item.timestamp ? { timestamp: item.timestamp } : {}),
        ...(item.tags && item.tags.length > 0 ? { tags: [...item.tags] } : {}),
      })),
      async: options.async ?? true,
      ...(options.operationId ? { operation_id: options.operationId } : {}),
    };
    return this.requestJson(`/v1/default/banks/${encodeURIComponent(bankId)}/memories`, {
      method: "POST",
      body: payload,
      timeoutMs: options.timeoutMs ?? 20_000,
      signal,
    });
  }

  /**
   * The status of one async operation. A 404 answer is the service's own `not_found`; any other
   * failure throws, so the caller can keep an unknown state unknown instead of guessing.
   */
  async operationStatus(
    bankId: string,
    operationId: string,
    timeoutMs = 5_000,
    signal?: AbortSignal,
  ): Promise<HindsightOperationResult> {
    try {
      const data = await this.requestJson(
        `/v1/default/banks/${encodeURIComponent(bankId)}/operations/${encodeURIComponent(operationId)}`,
        { method: "GET", timeoutMs, signal },
      );
      return parseOperationResult(operationId, data);
    } catch (error) {
      if (isHttpStatus(error, 404)) return { operationId, status: "not_found" };
      throw error;
    }
  }

  /** Asks the service to retry a failed or cancelled operation. The operation id stays the same. */
  async retryOperation(
    bankId: string,
    operationId: string,
    timeoutMs = 10_000,
    signal?: AbortSignal,
  ): Promise<{ readonly accepted: boolean; readonly raw: unknown }> {
    const data = await this.requestJson(
      `/v1/default/banks/${encodeURIComponent(bankId)}/operations/${encodeURIComponent(operationId)}/retry`,
      { method: "POST", timeoutMs, signal },
    );
    const accepted = !(isRecord(data) && data.success === false);
    return { accepted, raw: data };
  }

  async reflect(
    bankId: string,
    options: HindsightReflectOptions,
    timeoutMs = 45_000,
    signal?: AbortSignal,
  ): Promise<HindsightReflectResult> {
    const body: Record<string, unknown> = { query: options.query };
    if (options.tags && options.tags.length > 0) {
      body.tags = [...options.tags];
      body.tags_match = options.tagsMatch ?? "all_strict";
    }
    const data = await this.requestJson(`/v1/default/banks/${encodeURIComponent(bankId)}/reflect`, {
      method: "POST",
      body,
      timeoutMs,
      signal,
    });
    const text = isRecord(data) ? readString(data, "text", "answer", "response") ?? JSON.stringify(data) : String(data);
    return { text };
  }

  /**
   * Every mental model of the bank, one page at a time. `timeoutMs` bounds each page; `signal` bounds
   * the whole read. Content comes only when asked for: the service leaves it out by default.
   */
  async listMentalModels(
    bankId: string,
    timeoutMs = 4_000,
    signal?: AbortSignal,
    options: { readonly detail?: "metadata" | "content" } = {},
  ): Promise<HindsightMentalModelList> {
    const items: HindsightMentalModel[] = [];
    const seen = new Set<string>();
    for (let page = 0; page < MODELS_MAX_PAGES; page += 1) {
      const offset = page * MODELS_PAGE_SIZE;
      const query = new URLSearchParams({
        detail: options.detail ?? "metadata",
        limit: String(MODELS_PAGE_SIZE),
        offset: String(offset),
      });
      const data = await this.requestJson(`/v1/default/banks/${encodeURIComponent(bankId)}/mental-models?${query.toString()}`, {
        method: "GET",
        timeoutMs,
        signal,
      });
      const listed = parseMentalModelPage(data);
      let added = 0;
      for (const raw of listed.items) {
        const model = parseMentalModel(raw);
        if (!model || seen.has(model.id)) continue;
        seen.add(model.id);
        items.push(model);
        added += 1;
      }
      // A short page is the last one, and so is reaching the total the service reports.
      if (listed.items.length < MODELS_PAGE_SIZE || (listed.total !== undefined && offset + listed.items.length >= listed.total)) {
        return { items, complete: true };
      }
      // A full page with nothing new is a service that ignores the offset. Reading on would never end.
      if (added === 0) break;
    }
    return { items, complete: false };
  }

  async createMentalModel(
    bankId: string,
    input: { readonly id?: string; readonly name: string; readonly sourceQuery: string; readonly tags?: readonly string[] },
    signal?: AbortSignal,
  ): Promise<HindsightMentalModel | null> {
    const data = await this.requestJson(`/v1/default/banks/${encodeURIComponent(bankId)}/mental-models`, {
      method: "POST",
      body: {
        ...(input.id ? { id: input.id } : {}),
        name: input.name,
        source_query: input.sourceQuery,
        ...(input.tags && input.tags.length > 0 ? { tags: [...input.tags] } : {}),
      },
      timeoutMs: 45_000,
      signal,
    });
    return parseMentalModel(data);
  }

  async refreshMentalModel(bankId: string, modelId: string, signal?: AbortSignal): Promise<void> {
    const data = await this.requestJson(
      `/v1/default/banks/${encodeURIComponent(bankId)}/mental-models/${encodeURIComponent(modelId)}/refresh`,
      { method: "POST", timeoutMs: 45_000, signal },
    );
    if (isRecord(data) && data.success === false) {
      throw new Error(`Hindsight 拒绝了心智模型 ${modelId} 的刷新`);
    }
  }

  /**
   * Refreshes every listed model with a bounded fan-out instead of one serial request per model.
   * Each refresh is still its own 45s request; one model that fails is collected with its reason
   * and never fails the batch. Results keep the list's order.
   */
  async refreshMentalModelsAll(
    bankId: string,
    models: readonly HindsightMentalModel[],
    signal?: AbortSignal,
  ): Promise<HindsightMentalModelRefreshes> {
    const remaining = [...models.entries()];
    const failuresByIndex = new Map<number, string>();
    const worker = async (): Promise<void> => {
      for (let entry = remaining.shift(); entry; entry = remaining.shift()) {
        const [index, model] = entry;
        try {
          await this.refreshMentalModel(bankId, model.id, signal);
        } catch (error) {
          failuresByIndex.set(index, errorMessageOf(error));
        }
      }
    };
    // allSettled: however a worker ends, the others' results are still awaited and collected.
    await Promise.allSettled(Array.from({ length: Math.min(MENTAL_MODEL_REFRESH_CONCURRENCY, remaining.length) }, worker));
    const refreshed: string[] = [];
    const failures: HindsightMentalModelRefreshFailure[] = [];
    for (const [index, model] of models.entries()) {
      const message = failuresByIndex.get(index);
      if (message === undefined) refreshed.push(model.id);
      else failures.push({ model, message });
    }
    return { refreshed, failures };
  }

  async getMemory(
    bankId: string,
    memoryId: string,
    timeoutMs = 10_000,
    signal?: AbortSignal,
  ): Promise<HindsightMemoryUnit | null> {
    const data = await this.requestJson(
      `/v1/default/banks/${encodeURIComponent(bankId)}/memories/${encodeURIComponent(memoryId)}`,
      { method: "GET", timeoutMs, signal },
    );
    if (!isRecord(data)) return null;
    const id = readString(data, "id") ?? memoryId;
    const text = readString(data, "text") ?? "";
    const documentId = readString(data, "document_id", "documentId");
    const tags = Array.isArray(data.tags) ? data.tags.filter((t): t is string => typeof t === "string") : undefined;
    return {
      id,
      text,
      type: readString(data, "type", "fact_type"),
      documentId,
      tags,
      occurredStart: readString(data, "occurred_start", "date"),
      occurredEnd: readString(data, "occurred_end"),
      mentionedAt: readString(data, "mentioned_at"),
      state: readString(data, "state"),
      raw: data,
    };
  }

  /**
   * Curates a single memory unit (`world` or `experience`) via `PATCH /memories/{memory_id}`.
   * Explicitly excludes `tags` / `metadata` per Hindsight 1.3.2 OpenAPI contract.
   */
  async patchMemory(
    bankId: string,
    memoryId: string,
    patch: HindsightUpdateMemoryRequest,
    timeoutMs = 15_000,
    signal?: AbortSignal,
  ): Promise<HindsightMemoryUnit> {
    const body: Record<string, unknown> = {};
    if (patch.text !== undefined) body.text = patch.text;
    if (patch.state !== undefined) body.state = patch.state;
    if (patch.reason !== undefined) body.reason = patch.reason;
    if (patch.occurredStart !== undefined) body.occurred_start = patch.occurredStart;
    if (patch.occurredEnd !== undefined) body.occurred_end = patch.occurredEnd;
    if (patch.mentionedAt !== undefined) body.mentioned_at = patch.mentionedAt;
    if (patch.factType !== undefined) body.fact_type = patch.factType;
    if (patch.entities !== undefined) body.entities = [...patch.entities];
    if (patch.resolveEntities !== undefined) body.resolve_entities = patch.resolveEntities;
    if (
      body.text === undefined &&
      body.state === undefined &&
      body.occurred_start === undefined &&
      body.occurred_end === undefined &&
      body.mentioned_at === undefined &&
      body.fact_type === undefined &&
      body.entities === undefined
    ) {
      throw new Error("PATCH /memories/{id} 至少需要提供一个可变更字段（text / state / 日期 / fact_type / entities）。");
    }
    const data = await this.requestJson(
      `/v1/default/banks/${encodeURIComponent(bankId)}/memories/${encodeURIComponent(memoryId)}`,
      { method: "PATCH", body, timeoutMs, signal },
    );
    if (!isRecord(data)) {
      throw new Error(`Hindsight PATCH /memories/${memoryId} 返回了非对象响应。`);
    }
    const tags = Array.isArray(data.tags) ? data.tags.filter((t): t is string => typeof t === "string") : undefined;
    return {
      id: readString(data, "id") ?? memoryId,
      text: readString(data, "text") ?? patch.text ?? "",
      type: readString(data, "type", "fact_type"),
      documentId: readString(data, "document_id", "documentId"),
      tags,
      occurredStart: readString(data, "occurred_start", "date"),
      occurredEnd: readString(data, "occurred_end"),
      mentionedAt: readString(data, "mentioned_at"),
      state: readString(data, "state") ?? patch.state,
      raw: data,
    };
  }

  async deleteDocument(bankId: string, documentId: string, signal?: AbortSignal): Promise<void> {
    const data = await this.requestJson(
      `/v1/default/banks/${encodeURIComponent(bankId)}/documents/${encodeURIComponent(documentId)}`,
      { method: "DELETE", timeoutMs: 15_000, signal },
    );
    // A 200 that says the document was not deleted is a failure, not a success.
    if (isRecord(data) && (data.success === false || data.deleted === false)) {
      throw new Error(`Hindsight 报告文档 ${documentId} 没有删除：${readString(data, "message", "detail") ?? "服务未说明原因"}`);
    }
  }

  /**
   * Deletes a source document, then asks every mental model of the bank to refresh, so a summary
   * does not keep saying what was just removed. The service runs each refresh in the background.
   *
   * The outcome says how far the cascade got. A list that failed is reported as one: until
   * 2026-12-15 it read as an empty bank and the caller was told there was nothing to refresh.
   */
  async deleteDocumentAndRefresh(
    bankId: string,
    documentId: string,
    signal?: AbortSignal,
  ): Promise<HindsightDeleteCascadeResult> {
    await this.deleteDocument(bankId, documentId, signal);

    let listed: HindsightMentalModelList;
    try {
      listed = await this.listMentalModels(bankId, 5_000, signal);
    } catch (error) {
      return { deleted: true, listError: errorMessageOf(error), refreshedMentalModels: [], refreshErrors: [], complete: false };
    }
    const listError = listed.complete ? undefined : `列表没有读完，只读到前 ${listed.items.length} 个`;

    const { refreshed, failures } = await this.refreshMentalModelsAll(bankId, listed.items, signal);
    const errors = failures.map((failure) => `${failure.model.id}: ${failure.message}`);
    return {
      deleted: true,
      ...(listError ? { listError } : {}),
      refreshedMentalModels: refreshed,
      refreshErrors: errors,
      complete: listError === undefined && errors.length === 0,
    };
  }
}

/** One page as the service lists it: `items`, a `total` it may report, or a bare array. */
function parseMentalModelPage(data: unknown): { readonly items: readonly unknown[]; readonly total?: number } {
  if (Array.isArray(data)) return { items: data };
  if (!isRecord(data)) return { items: [] };
  const items = Array.isArray(data.items) ? data.items : Array.isArray(data.mental_models) ? data.mental_models : [];
  const total = readNumber(data, "total");
  return total !== undefined ? { items, total } : { items };
}

export function createHindsightClient(baseUrl: string, fetchImpl?: FetchLike): HindsightClient {
  return new HindsightClient(baseUrl, fetchImpl);
}
