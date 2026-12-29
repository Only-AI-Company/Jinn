import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { newId } from "@shared/ids";
import type { PartnerJobRecord } from "@shared/domain";
import { redactLikelySecrets } from "../storage/redaction";
import type { TurnObserver } from "../pi/turnRunner";

/** Closed set of runtime tripwire classes that warrant an automatic diagnostic bundle. */
export type IncidentKind =
  | "orphan_partner_job"
  | "repeated_stream_retry"
  | "silent_or_uncaught_error"
  | "state_anomaly";

export type IncidentSeverity = "warn" | "error";

export interface IncidentCaptureInput {
  readonly kind: IncidentKind;
  readonly severity: IncidentSeverity;
  readonly source: string;
  readonly summary: string;
  /** Optional stable key to suppress duplicate captures within the cooldown window. */
  readonly dedupeKey?: string;
  readonly goalId?: string | null;
  readonly taskId?: string | null;
  readonly operationId?: string | null;
  readonly threadId?: string | null;
  readonly jobId?: string | null;
  readonly partnerId?: string | null;
  readonly externalSessionId?: string | null;
  readonly error?: unknown;
  readonly details?: Readonly<Record<string, unknown>>;
}

export interface IncidentBundleSummary {
  readonly id: string;
  readonly kind: IncidentKind;
  readonly severity: IncidentSeverity;
  readonly source: string;
  readonly summary: string;
  readonly filePath: string;
  readonly createdAt: string;
}

export type IncidentSink = (input: IncidentCaptureInput) => IncidentBundleSummary | null | void;

export interface IncidentRecorderOptions {
  readonly incidentsDir: string;
  readonly appVersion?: string;
  readonly redact?: (text: string) => string;
  readonly cooldownMs?: number;
  readonly maxBundles?: number;
  readonly now?: () => number;
  readonly onCaptured?: (bundle: IncidentBundleSummary) => void;
}

const DEFAULT_COOLDOWN_MS = 5 * 60_000;
const DEFAULT_MAX_BUNDLES = 50;

function serializeError(error: unknown): { readonly name?: string; readonly message: string; readonly stack?: string } | undefined {
  if (error === undefined || error === null) return undefined;
  if (error instanceof Error) {
    return {
      name: error.name,
      message: error.message,
      ...(error.stack ? { stack: error.stack.slice(0, 4_000) } : {}),
    };
  }
  return { message: String(error).slice(0, 2_000) };
}

const MAX_REDACT_DEPTH = 12;
/** Jinn's own correlation IDs: values still pass through `redact(value)` for token shapes, but skip key-name probing. */
const STRUCTURAL_ID_KEYS = new Set([
  "externalSessionId",
  "sessionId",
  "threadId",
  "jobId",
  "partnerId",
  "turnId",
  "goalId",
  "taskId",
  "operationId",
]);

function redactStringField(
  key: string | null,
  value: string,
  redact: (text: string) => string,
): string {
  const redactedValue = redact(value);
  if (!key || !value.trim() || STRUCTURAL_ID_KEYS.has(key)) return redactedValue;
  // Probe key+value so key-named secrets like `{ apiKey: "BlueMoon" }` are caught even when
  // the value alone has no token prefix, while keeping the final output a valid JSON string.
  const singleLine = value.replace(/[\r\n]+/g, " ").trim();
  const probe = `${key}=${singleLine}`;
  const redactedProbe = redact(probe);
  if (redactedProbe !== probe && redactedProbe.startsWith(`${key}=`)) {
    const masked = redactedProbe.slice(key.length + 1);
    if (masked.includes("[REDACTED")) return masked;
  }
  return redactedValue;
}

function redactJsonValue(
  value: unknown,
  redact: (text: string) => string,
  seen = new WeakSet<object>(),
  depth = 0,
  key: string | null = null,
): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return redactStringField(key, value, redact);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "bigint") return redactStringField(key, value.toString(), redact);
  if (typeof value === "symbol" || typeof value === "function") return undefined;
  if (depth >= MAX_REDACT_DEPTH) return "[Truncated]";
  if (typeof value === "object") {
    if (seen.has(value)) return "[Circular]";
    seen.add(value);
    if (value instanceof Error) {
      return redactJsonValue(serializeError(value), redact, seen, depth + 1, null);
    }
    if (Array.isArray(value)) {
      return value.map((item) => redactJsonValue(item, redact, seen, depth + 1, null));
    }
    const out: Record<string, unknown> = {};
    for (const [entryKey, entryVal] of Object.entries(value as Record<string, unknown>)) {
      if (entryVal === undefined) continue;
      out[entryKey] = redactJsonValue(entryVal, redact, seen, depth + 1, entryKey);
    }
    return out;
  }
  return redactStringField(key, String(value), redact);
}

function safeJsonStringify(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return JSON.stringify({ fallback: String(value) }, null, 2);
  }
}

/**
 * Lightweight runtime tripwire recorder that writes redacted, bounded, agent-ready JSON
 * incident bundles under `~/.jinn/blobs/incidents/`.
 *
 * Invariants:
 * - Every byte written to disk passes through `redact` (0o600 permissions, zero plaintext secrets).
 * - Deduplicates repeated firings of the same `dedupeKey` within `cooldownMs`.
 * - Bounds retained files to `maxBundles` (pruning oldest first).
 * - Never throws back into callers; a diagnostic failure must never disrupt runtime execution.
 */
export class IncidentRecorder {
  private readonly redact: (text: string) => string;
  private readonly cooldownMs: number;
  private readonly maxBundles: number;
  private readonly now: () => number;
  private readonly lastSeenByKey = new Map<string, number>();

  constructor(private readonly options: IncidentRecorderOptions) {
    this.redact = options.redact ?? ((text) => redactLikelySecrets(text));
    this.cooldownMs = options.cooldownMs ?? DEFAULT_COOLDOWN_MS;
    this.maxBundles = Math.max(1, options.maxBundles ?? DEFAULT_MAX_BUNDLES);
    this.now = options.now ?? (() => Date.now());
  }

  capture(input: IncidentCaptureInput): IncidentBundleSummary | null {
    const nowMs = this.now();
    const dedupeKey = input.dedupeKey ?? `${input.kind}:${input.source}:${input.jobId ?? input.threadId ?? ""}`;
    const prev = this.lastSeenByKey.get(dedupeKey);
    if (prev !== undefined && nowMs - prev < this.cooldownMs) {
      return null;
    }
    this.lastSeenByKey.set(dedupeKey, nowMs);
    if (this.lastSeenByKey.size > 500) {
      const oldest = this.lastSeenByKey.keys().next().value;
      if (oldest !== undefined) this.lastSeenByKey.delete(oldest);
    }

    const id = newId("inc");
    const createdAt = new Date(nowMs).toISOString();
    const stamp = createdAt.replace(/[:.]/g, "-");
    const fileName = `${stamp}-${input.kind}-${id}.json`;
    const filePath = join(this.options.incidentsDir, fileName);

    const payload = {
      schemaVersion: 1,
      id,
      createdAt,
      kind: input.kind,
      severity: input.severity,
      source: input.source,
      summary: input.summary,
      environment: {
        appVersion: this.options.appVersion ?? "unknown",
        platform: process.platform,
        arch: process.arch,
        nodeVersion: process.version,
        pid: process.pid,
      },
      identifiers: {
        goalId: input.goalId ?? null,
        taskId: input.taskId ?? null,
        operationId: input.operationId ?? null,
        threadId: input.threadId ?? null,
        jobId: input.jobId ?? null,
        partnerId: input.partnerId ?? null,
        externalSessionId: input.externalSessionId ?? null,
      },
      error: serializeError(input.error),
      details: input.details ?? {},
      agentHandoff:
        "This redacted incident bundle was captured automatically by a Jinn runtime tripwire. " +
        "Inspect `kind`, `identifiers`, `error`, and `details` to reproduce and fix the root cause without asking the user to re-run manual steps.",
    };

    try {
      mkdirSync(this.options.incidentsDir, { recursive: true });
      const redactedPayload = redactJsonValue(payload, this.redact);
      const serialized = safeJsonStringify(redactedPayload);
      writeFileSync(filePath, `${serialized}\n`, { mode: 0o600 });
      this.pruneOldBundles();
    } catch (fsError) {
      console.error(`[Jinn Tripwire] Failed to persist incident bundle ${id}:`, fsError);
      return null;
    }

    const summary: IncidentBundleSummary = {
      id,
      kind: input.kind,
      severity: input.severity,
      source: input.source,
      summary: this.redact(input.summary),
      filePath,
      createdAt,
    };
    try {
      this.options.onCaptured?.(summary);
    } catch (notifyError) {
      console.error(`[Jinn Tripwire] onCaptured callback failed for ${id}:`, notifyError);
    }
    return summary;
  }

  private pruneOldBundles(): void {
    try {
      const files = readdirSync(this.options.incidentsDir)
        .filter((name) => name.endsWith(".json"))
        .sort();
      const overflow = files.length - this.maxBundles;
      for (let i = 0; i < overflow; i += 1) {
        const name = files[i];
        if (name) rmSync(join(this.options.incidentsDir, name), { force: true });
      }
    } catch {
      // Best-effort retention pruning.
    }
  }
}

/**
 * TurnObserver that trips automatically when a conversation turn hits repeated stream retries
 * (`model_retry >= 2`) or had to be force-ended (`forced_stop`).
 */
export function createTurnIncidentObserver(
  sink: IncidentSink,
  context: { readonly threadId: string; readonly partnerId: string },
): TurnObserver {
  return {
    onFinish(telemetry, outcome) {
      let breakdown: Record<string, number> = {};
      try {
        breakdown = JSON.parse(telemetry.errorBreakdownJson) as Record<string, number>;
      } catch {
        breakdown = {};
      }
      const retries = breakdown.model_retry ?? 0;
      const forcedStop = breakdown.forced_stop ?? 0;

      if (retries >= 2) {
        sink({
          kind: "repeated_stream_retry",
          severity: outcome.status === "failed" ? "error" : "warn",
          source: "turnRunner",
          summary: `单轮对话触发 ${retries} 次流式重连（模型 ${telemetry.modelId}，终态 ${outcome.status}）`,
          dedupeKey: `retry:${context.threadId}:${telemetry.modelId}`,
          threadId: context.threadId,
          partnerId: context.partnerId,
          details: {
            turnId: telemetry.turnId ?? null,
            modelId: telemetry.modelId,
            startContextTokens: telemetry.startContextTokens,
            durationMs: telemetry.durationMs,
            outcomeStatus: outcome.status,
            outcomeError: outcome.error ?? null,
            errorBreakdown: breakdown,
          },
        });
      }

      if (forcedStop > 0) {
        sink({
          kind: "state_anomaly",
          severity: "error",
          source: "turnRunner",
          summary: `对话轮次停止时工具未及时退出，宿主触发了强制结束（模型 ${telemetry.modelId}）`,
          dedupeKey: `forced_stop:${context.threadId}`,
          threadId: context.threadId,
          partnerId: context.partnerId,
          details: {
            turnId: telemetry.turnId ?? null,
            modelId: telemetry.modelId,
            durationMs: telemetry.durationMs,
            toolCalls: telemetry.toolCalls,
            toolErrors: telemetry.toolErrors,
            errorBreakdown: breakdown,
          },
        });
      }
    },
  };
}

/**
 * Read-only tripwire check for orphan partner jobs: flags any DB `running` row whose host
 * process holds no live execution handle. Does not mutate DB state.
 */
export function detectOrphanPartnerJobs(
  activeJobs: readonly Pick<PartnerJobRecord, "id" | "partnerId" | "status">[],
  isMonitored: (jobId: string) => boolean,
  sink: IncidentSink,
): readonly string[] {
  const orphans: string[] = [];
  for (const job of activeJobs) {
    if (job.status !== "running") continue;
    if (isMonitored(job.id)) continue;
    orphans.push(job.id);
    sink({
      kind: "orphan_partner_job",
      severity: "error",
      source: "partnerManager.orphanCheck",
      summary: `检测到孤儿伙伴任务 ${job.id}（伙伴 ${job.partnerId}）：数据库状态为 running，但宿主内存中无活跃句柄。`,
      dedupeKey: `orphan_job:${job.id}`,
      jobId: job.id,
      partnerId: job.partnerId,
      details: { status: job.status },
    });
  }
  return orphans;
}
