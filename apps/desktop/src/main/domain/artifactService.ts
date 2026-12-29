import { existsSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, resolve, sep } from "node:path";
import type { ArtifactCreateInput, ArtifactRecord, ArtifactStatus, PartnerJobRecord } from "@shared/domain";
import type { ArtifactListFilter, ArtifactRepository } from "../storage/artifactRepository";
import type { CursorPage } from "@shared/pagination";

const SKIPPED_PATH_SEGMENTS: ReadonlySet<string> = new Set([
  ".git",
  "node_modules",
  ".jinn",
  ".cache",
  "__pycache__",
  ".venv",
]);

const SKIPPED_EXTENSIONS: readonly string[] = [
  ".tmp",
  ".temp",
  ".bak",
  ".swp",
  ".swo",
  ".log",
  ".lock",
  ".pyc",
  ".pid",
];

function isUnderDir(filePath: string, dirPath: string): boolean {
  const normalizedDir = dirPath.endsWith(sep) ? dirPath : `${dirPath}${sep}`;
  return filePath === dirPath || filePath.startsWith(normalizedDir);
}

function isSystemTempPath(filePath: string): boolean {
  const sysTmp = resolve(tmpdir());
  return (
    isUnderDir(filePath, sysTmp) ||
    isUnderDir(filePath, "/tmp") ||
    isUnderDir(filePath, "/private/tmp") ||
    isUnderDir(filePath, "/var/folders") ||
    isUnderDir(filePath, "/private/var/folders")
  );
}

/** Whether a written file path represents a real deliverable worth registering in `artifacts`. */
export function isDeliverableFilePath(filePath: string, cwd?: string): boolean {
  const normalized = resolve(filePath);
  const name = basename(normalized);
  if (!name || name.startsWith(".")) return false;
  const lowerName = name.toLocaleLowerCase();
  if (SKIPPED_EXTENSIONS.some((ext) => lowerName.endsWith(ext))) return false;

  const segments = normalized.split(sep).filter(Boolean);
  if (segments.some((seg) => SKIPPED_PATH_SEGMENTS.has(seg) || seg.startsWith("jinn-execution-"))) {
    return false;
  }

  if (isSystemTempPath(normalized)) {
    const resolvedCwd = cwd ? resolve(cwd) : "";
    const sysTmp = resolve(tmpdir());
    const cwdIsExplicitSubdir =
      Boolean(resolvedCwd) &&
      resolvedCwd !== sysTmp &&
      resolvedCwd !== "/tmp" &&
      resolvedCwd !== "/private/tmp" &&
      isUnderDir(normalized, resolvedCwd);
    if (!cwdIsExplicitSubdir) return false;
  }

  if (!existsSync(normalized)) return false;
  try {
    return statSync(normalized).isFile();
  } catch {
    return false;
  }
}

export interface TurnDeliverableInput {
  readonly threadId: string;
  readonly goalId: string | null;
  readonly taskId?: string | null;
  readonly runId?: string | null;
  readonly producer: string;
  readonly filePath: string;
  readonly cwd?: string;
  readonly summary?: string;
}

/**
 * Decoupled domain service for recording and querying deliverables across browsers, partner jobs,
 * attachments, and boss turns. Producers call `record()` one-way with zero cross-module coupling.
 */
export class ArtifactService {
  private readonly listeners = new Set<(artifact: ArtifactRecord) => void>();
  /** Suppresses concurrent repeated notification; the indexed write is also transactionally deduplicated. */
  private readonly inflightTurnKeys = new Set<string>();

  constructor(private readonly repo: ArtifactRepository) {}

  onRecorded(listener: (artifact: ArtifactRecord) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async record(input: ArtifactCreateInput): Promise<ArtifactRecord> {
    const saved = await this.repo.record(input);
    this.notifyRecorded(saved);
    return saved;
  }

  private notifyRecorded(saved:ArtifactRecord):void {
    for (const listener of this.listeners) {
      try {
        listener(saved);
      } catch (error) {
        console.warn(`[Jinn Artifact] listener failed: ${String(error)}`);
      }
    }
  }

  get(id: string): Promise<ArtifactRecord | null> {
    return this.repo.get(id);
  }

  list(filter?: ArtifactListFilter): Promise<readonly ArtifactRecord[]> {
    return this.repo.list(filter);
  }

  listPage(filter?: ArtifactListFilter):Promise<CursorPage<ArtifactRecord>> { return this.repo.listPage(filter); }

  markStatus(id: string, status: ArtifactStatus): Promise<ArtifactRecord | null> {
    return this.repo.updateStatus(id, status);
  }

  /**
   * Registers files delivered by a finished partner job as `produced` artifacts linked to the
   * parent thread and goal (separate from goal acceptance / `verified` status). Deduplicates per
   * `(partnerJobId, location)` so repeated callbacks never create duplicate index rows (18).
   */
  async recordPartnerDeliverables(
    job: PartnerJobRecord,
    goalId: string | null,
    taskId: string | null = null,
  ): Promise<readonly ArtifactRecord[]> {
    if (job.status === "cancelled" || job.artifacts.length === 0) return [];
    // Full-history dedupe: every location this job has EVER recorded, not a 200-row window —
    // replay #2 of a 201-file delivery must add nothing, exactly like a three-file one.
    const seenLocations = new Set(await this.repo.listLocationsByPartnerJob(job.id));
    const recorded: ArtifactRecord[] = [];
    for (const relPath of job.artifacts) {
      const trimmed = relPath.trim();
      if (!trimmed) continue;
      const fullPath = isAbsolute(trimmed) ? trimmed : join(job.cwd, trimmed);
      if (seenLocations.has(fullPath)) continue;
      seenLocations.add(fullPath);

      let sizeBytes: number | null = null;
      let existsNote = "文件已登记（待主 Agent 验收）";
      if (existsSync(fullPath)) {
        try {
          sizeBytes = statSync(fullPath).size;
          if (sizeBytes === 0) existsNote = "文件为空（0 字节，待核查）";
        } catch {
          existsNote = "文件状态不可读（待核查）";
        }
      } else {
        existsNote = "文件当前不存在或已被移除（待核查）";
      }

      const saved = await this.record({
        threadId: job.parentThreadId,
        goalId,
        taskId,
        partnerJobId: job.id,
        kind: "file",
        title: basename(trimmed) || trimmed,
        location: fullPath,
        sizeBytes,
        producer: job.partnerId,
        status: "produced",
        summary: `伙伴 ${job.partnerId}（${job.status}）交付：${existsNote}`,
      });
      recorded.push(saved);
    }
    return recorded;
  }

  /**
   * Automatically registers a non-temporary deliverable file written by the main Agent during a
   * conversation turn, deduplicated by actual execution and location. Later writes to the same
   * mutable location have a new receipt; old metadata is marked superseded, not a saved file version.
   */
  async recordTurnDeliverable(input: TurnDeliverableInput): Promise<ArtifactRecord | null> {
    const trimmed = input.filePath.trim();
    if (!trimmed) return null;
    const fullPath = isAbsolute(trimmed)
      ? resolve(trimmed)
      : input.cwd?.trim()
        ? resolve(input.cwd.trim(), trimmed)
        : "";
    if (!fullPath || !isDeliverableFilePath(fullPath, input.cwd)) return null;

    const dedupeKey = `${input.threadId}\u0000${input.runId??""}\u0000${fullPath}`;
    if (this.inflightTurnKeys.has(dedupeKey)) return null;
    this.inflightTurnKeys.add(dedupeKey);
    try {
      let sizeBytes: number | null = null;
      try {
        sizeBytes = statSync(fullPath).size;
      } catch {
        return null;
      }
      const title = basename(fullPath) || fullPath;
      const producer = input.producer.trim() || "boss";
      const summary =
        input.summary?.trim() ||
        (sizeBytes === 0 ? "会话写入文件（0 字节）" : `会话写入文件（${sizeBytes} 字节）`);
      const saved=await this.repo.recordTurnFile({
        runId: input.runId ?? null,
        threadId: input.threadId,
        goalId: input.goalId,
        taskId: input.taskId ?? null,
        kind: "file",
        title,
        location: fullPath,
        sizeBytes,
        producer,
        status: "produced",
        summary,
      });
      if(saved)this.notifyRecorded(saved);
      return saved;
    } finally {
      this.inflightTurnKeys.delete(dedupeKey);
    }
  }
}
