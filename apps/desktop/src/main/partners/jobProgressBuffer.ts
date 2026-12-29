import type { PartnerRuntimeKind, PartnerTerminalStatus } from "@shared/domain";
import type {
  PartnerJobPlanItem,
  PartnerJobProgressSnapshot,
  PartnerJobProgressStep,
  PartnerJobProgressUpdate,
} from "@shared/partnerProgress";
import { redactLikelySecrets } from "../storage/redaction";

export const JOB_PROGRESS_LIMITS = {
  maxSteps: 40,
  maxPlanItems: 30,
  maxOutputChars: 16_000,
  maxTitleChars: 160,
  maxDetailChars: 240,
  maxRetainedFinished: 50,
  throttleMs: 250,
} as const;

interface MutableJobProgress {
  readonly jobId: string;
  readonly partnerId: string;
  readonly runtime: PartnerRuntimeKind;
  phase: PartnerJobProgressSnapshot["phase"];
  readonly startedAt: string;
  updatedAt: string;
  finishedAt: string | null;
  steps: PartnerJobProgressStep[];
  plan: PartnerJobPlanItem[];
  rawOutputTail: string;
  cachedOutputTail: string;
  outputDirty: boolean;
  outputTruncated: boolean;
  currentActivity: string | null;
  lastEmittedAt: number;
  timer: ReturnType<typeof setTimeout> | null;
}

export interface JobProgressBufferOptions {
  readonly throttleMs?: number;
  readonly maxRetainedFinished?: number;
  readonly redact?: (text: string) => string;
  readonly now?: () => number;
}

function clamp(text: string, maxChars: number): string {
  const compact = text.replace(/\s+/gu, " ").trim();
  if (compact.length <= maxChars) return compact;
  return `${compact.slice(0, maxChars - 1)}…`;
}

function isTerminalPhase(phase: PartnerJobProgressSnapshot["phase"]): boolean {
  return phase === "completed" || phase === "failed" || phase === "cancelled" || phase === "needs_user";
}

/**
 * Bounded, throttled in-memory progress buffer for active and recently finished partner jobs.
 * Keeps streaming updates off SQLite while giving UI drawers immediate, redacted live state.
 */
export class PartnerJobProgressBuffer {
  private readonly entries = new Map<string, MutableJobProgress>();
  private readonly finishedOrder: string[] = [];
  private readonly listeners = new Set<(snapshot: PartnerJobProgressSnapshot) => void>();
  private readonly throttleMs: number;
  private readonly maxRetainedFinished: number;
  private readonly redact: (text: string) => string;
  private readonly now: () => number;
  private disposed = false;

  constructor(options: JobProgressBufferOptions = {}) {
    this.throttleMs = options.throttleMs ?? JOB_PROGRESS_LIMITS.throttleMs;
    this.maxRetainedFinished = options.maxRetainedFinished ?? JOB_PROGRESS_LIMITS.maxRetainedFinished;
    this.redact = options.redact ?? redactLikelySecrets;
    this.now = options.now ?? (() => Date.now());
  }

  start(jobId: string, partnerId: string, runtime: PartnerRuntimeKind): PartnerJobProgressSnapshot {
    const existing = this.entries.get(jobId);
    if (existing?.timer) {
      clearTimeout(existing.timer);
      existing.timer = null;
    }
    const iso = new Date(this.now()).toISOString();
    const entry: MutableJobProgress = {
      jobId,
      partnerId,
      runtime,
      phase: "starting",
      startedAt: iso,
      updatedAt: iso,
      finishedAt: null,
      steps: [],
      plan: [],
      rawOutputTail: "",
      cachedOutputTail: "",
      outputDirty: false,
      outputTruncated: false,
      currentActivity: "正在启动伙伴进程…",
      lastEmittedAt: 0,
      timer: null,
    };
    this.entries.set(jobId, entry);
    return this.emit(entry, true);
  }

  apply(jobId: string, update: PartnerJobProgressUpdate): void {
    if (this.disposed) return;
    const entry = this.entries.get(jobId);
    if (!entry || isTerminalPhase(entry.phase)) return;
    const nowMs = this.now();
    const iso = new Date(nowMs).toISOString();
    if (entry.phase === "starting" || entry.phase === "queued") {
      entry.phase = "running";
    }
    entry.updatedAt = iso;

    switch (update.kind) {
      case "phase":
        entry.phase = update.phase;
        if (update.activity !== undefined) {
          entry.currentActivity = update.activity ? clamp(this.redact(update.activity), JOB_PROGRESS_LIMITS.maxTitleChars) : null;
        }
        this.emit(entry, true);
        return;
      case "activity": {
        const label = clamp(this.redact(update.label), JOB_PROGRESS_LIMITS.maxTitleChars);
        if (label) {
          entry.currentActivity = label;
          this.emit(entry, true);
        }
        return;
      }
      case "step": {
        const id = update.id.trim();
        if (!id) return;
        const idx = entry.steps.findIndex((step) => step.id === id);
        const cleanTitle = update.title ? clamp(this.redact(update.title), JOB_PROGRESS_LIMITS.maxTitleChars) : null;
        const cleanDetail = update.detail ? clamp(this.redact(update.detail), JOB_PROGRESS_LIMITS.maxDetailChars) : null;
        if (idx >= 0) {
          const prev = entry.steps[idx]!;
          const next: PartnerJobProgressStep = {
            id: prev.id,
            title: cleanTitle ?? prev.title,
            kind: update.toolKind ?? prev.kind,
            status: update.status ?? prev.status,
            detail: cleanDetail ?? prev.detail,
            updatedAt: iso,
          };
          entry.steps[idx] = next;
          if (next.status === "in_progress") {
            entry.currentActivity = next.title;
          }
        } else {
          const next: PartnerJobProgressStep = {
            id,
            title: cleanTitle ?? id,
            kind: update.toolKind ?? null,
            status: update.status ?? "in_progress",
            detail: cleanDetail,
            updatedAt: iso,
          };
          entry.steps.push(next);
          if (entry.steps.length > JOB_PROGRESS_LIMITS.maxSteps) {
            entry.steps.splice(0, entry.steps.length - JOB_PROGRESS_LIMITS.maxSteps);
          }
          if (next.status === "in_progress") {
            entry.currentActivity = next.title;
          }
        }
        break;
      }
      case "plan": {
        entry.plan = update.entries.slice(0, JOB_PROGRESS_LIMITS.maxPlanItems).map((item) => ({
          content: clamp(this.redact(item.content), JOB_PROGRESS_LIMITS.maxTitleChars),
          status: item.status,
          priority: item.priority,
        }));
        const active = entry.plan.find((item) => item.status === "in_progress");
        if (active) entry.currentActivity = active.content;
        break;
      }
      case "output": {
        if (!update.text) return;
        entry.rawOutputTail += update.text;
        const maxKeep = JOB_PROGRESS_LIMITS.maxOutputChars;
        if (entry.rawOutputTail.length > maxKeep) {
          entry.rawOutputTail = entry.rawOutputTail.slice(-maxKeep);
          entry.outputTruncated = true;
        }
        entry.outputDirty = true;
        break;
      }
    }
    this.emit(entry, false);
  }

  finish(jobId: string, status: PartnerTerminalStatus, activity?: string | null): PartnerJobProgressSnapshot | null {
    const entry = this.entries.get(jobId);
    if (!entry) return null;
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    const iso = new Date(this.now()).toISOString();
    entry.phase = status;
    entry.updatedAt = iso;
    entry.finishedAt = iso;
    if (activity !== undefined) {
      entry.currentActivity = activity ? clamp(this.redact(activity), JOB_PROGRESS_LIMITS.maxTitleChars) : null;
    }
    if (!this.finishedOrder.includes(jobId)) {
      this.finishedOrder.push(jobId);
      while (this.finishedOrder.length > this.maxRetainedFinished) {
        const oldest = this.finishedOrder.shift();
        if (oldest) {
          const evicted = this.entries.get(oldest);
          if (evicted?.timer) clearTimeout(evicted.timer);
          this.entries.delete(oldest);
        }
      }
    }
    return this.emit(entry, true);
  }

  get(jobId: string): PartnerJobProgressSnapshot | null {
    const entry = this.entries.get(jobId);
    return entry ? this.toSnapshot(entry) : null;
  }

  subscribe(listener: (snapshot: PartnerJobProgressSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  dispose(): void {
    this.disposed = true;
    for (const entry of this.entries.values()) {
      if (entry.timer) {
        clearTimeout(entry.timer);
        entry.timer = null;
      }
    }
    this.listeners.clear();
  }

  private toSnapshot(entry: MutableJobProgress): PartnerJobProgressSnapshot {
    if (entry.outputDirty) {
      entry.cachedOutputTail = entry.rawOutputTail ? this.redact(entry.rawOutputTail) : "";
      entry.outputDirty = false;
    }
    return {
      jobId: entry.jobId,
      partnerId: entry.partnerId,
      runtime: entry.runtime,
      phase: entry.phase,
      startedAt: entry.startedAt,
      updatedAt: entry.updatedAt,
      finishedAt: entry.finishedAt,
      steps: entry.steps.map((step) => ({ ...step })),
      plan: entry.plan.map((item) => ({ ...item })),
      outputTail: entry.cachedOutputTail,
      outputTruncated: entry.outputTruncated,
      currentActivity: entry.currentActivity,
    };
  }

  private emit(entry: MutableJobProgress, immediate: boolean): PartnerJobProgressSnapshot {
    const nowMs = this.now();
    if (!immediate && this.throttleMs > 0 && nowMs - entry.lastEmittedAt < this.throttleMs) {
      if (!entry.timer) {
        const waitMs = Math.max(10, this.throttleMs - (nowMs - entry.lastEmittedAt));
        entry.timer = setTimeout(() => {
          entry.timer = null;
          if (!this.disposed) this.emit(entry, true);
        }, waitMs);
        entry.timer.unref?.();
      }
      return this.toSnapshot(entry);
    }
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    entry.lastEmittedAt = nowMs;
    const snapshot = this.toSnapshot(entry);
    for (const listener of this.listeners) {
      try {
        listener(snapshot);
      } catch {
        // Listener failures must never disrupt partner job execution.
      }
    }
    return snapshot;
  }
}
