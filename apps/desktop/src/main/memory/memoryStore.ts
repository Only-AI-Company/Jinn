import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { MemoryEntry, MemoryVersion } from "@shared/hostBridge";
import { readJsonFileSync, writeJsonFileSync, writeTextFileAtomic } from "../storage/atomicJsonStore";

/**
 * Where the memory lives, and nothing else: the entry ledger, the kept versions, and the two zones
 * of `MEMORY.md`. Written only through `MemoryService`; read by anyone.
 *
 *   ~/.jinn/MEMORY.md              the person's view: a managed zone rendered from the active
 *                                  entries, and a handwritten zone no write of ours touches
 *   ~/.jinn/memory/entries.json    every entry, whatever its status
 *   ~/.jinn/memory/.history/       one file per kept version, by version id (at most 20)
 */

export const MANAGED_START = "<!-- jinn:managed:start -->";
export const MANAGED_END = "<!-- jinn:managed:end -->";
export const MAX_KEPT_VERSIONS = 20;

/** What a kept version holds: enough to put the memory back exactly as it was. */
export interface MemoryLedger {
  readonly entries: readonly MemoryEntry[];
}

interface KeptVersion extends MemoryVersion {
  readonly ledger: MemoryLedger;
  readonly memoryMd: string;
}

export interface MemoryPaths {
  readonly mainMemoryFile: string;
  readonly memoryDir: string;
}

/**
 * Ensure a private application directory exists with mode 0o700.
 * Creates missing directories recursively and best-effort tightens existing ones.
 */
function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    // best effort (e.g. non-POSIX fs or externally restricted directory)
  }
}

/** The ledger file is `{ version, entries }`; anything else is an unreadable ledger. */
function readEntries(value: unknown): readonly MemoryEntry[] {
  const entries = (value as { entries?: unknown } | null)?.entries;
  const ok =
    Array.isArray(entries) &&
    entries.every((entry) => typeof entry === "object" && entry !== null && typeof (entry as MemoryEntry).id === "string");
  if (!ok) throw new Error("not a memory ledger");
  return entries as readonly MemoryEntry[];
}

export class MemoryStore {
  private readonly entriesFile: string;
  private unreadableLedger = false;
  private readonly historyDir: string;
  private lastVersionMs = 0;

  constructor(private readonly paths: MemoryPaths) {
    this.entriesFile = join(paths.memoryDir, "entries.json");
    this.historyDir = join(paths.memoryDir, ".history");
  }

  /** Set when the ledger could not be read: nothing is written over it until a version is restored. */
  isUnreadable(): boolean {
    return this.unreadableLedger;
  }

  readLedger(): MemoryLedger {
    // A ledger that cannot be read comes back empty and is remembered as unreadable: the damaged
    // file is backed up and reported by the read, and nothing is written over it until a version is.
    try {
      return { entries: readJsonFileSync<readonly MemoryEntry[]>(this.entriesFile, readEntries) ?? [] };
    } catch {
      this.unreadableLedger = true;
      return { entries: [] };
    }
  }

  writeLedger(entries: readonly MemoryEntry[]): void {
    this.unreadableLedger = false;
    ensurePrivateDir(this.paths.memoryDir);
    writeJsonFileSync(this.entriesFile, { version: 1, entries });
  }

  readMemoryMd(): string {
    return existsSync(this.paths.mainMemoryFile) ? readFileSync(this.paths.mainMemoryFile, "utf8") : "";
  }

  writeMemoryMd(content: string): void {
    writeTextFileAtomic(this.paths.mainMemoryFile, content);
  }

  /** The versions still kept, newest first. */
  listVersions(): readonly MemoryVersion[] {
    return this.readKept().map(({ ledger: _ledger, memoryMd: _memoryMd, ...version }) => version);
  }

  getKept(versionId: string): KeptVersion | null {
    return this.readKept().find((version) => version.versionId === versionId) ?? null;
  }

  currentVersionId(): string | null {
    return this.readKept()[0]?.versionId ?? null;
  }

  /**
   * Writes a version and keeps it. Each version points at the one before it; undo goes to that
   * one by id and writes a new version, so restoring never flips between the same two.
   */
  keepVersion(version: Omit<KeptVersion, "versionId">): MemoryVersion {
    ensurePrivateDir(this.paths.memoryDir);
    ensurePrivateDir(this.historyDir);
    // Strictly monotonic timestamp ensures baseline + commit within the same millisecond never tie on sort.
    const parsedMs = Date.parse(version.at);
    const baseMs = Number.isFinite(parsedMs) ? parsedMs : Date.now();
    const monoMs = Math.max(baseMs, this.lastVersionMs + 1);
    this.lastVersionMs = monoMs;
    const at = new Date(monoMs).toISOString();
    const versionId = `mem-${monoMs.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const kept: KeptVersion = { ...version, at, versionId };
    writeJsonFileSync(join(this.historyDir, `${versionId}.json`), kept);
    const all = this.readKept();
    for (const old of all.slice(MAX_KEPT_VERSIONS)) rmSync(join(this.historyDir, `${old.versionId}.json`), { force: true });
    const { ledger: _ledger, memoryMd: _memoryMd, ...summary } = kept;
    return summary;
  }

  /** Puts a kept version back as the current state, and returns what it was. */
  applyVersion(versionId: string): { readonly ledger: MemoryLedger; readonly memoryMd: string; readonly version: MemoryVersion } | null {
    const kept = this.getKept(versionId);
    if (!kept) return null;
    this.writeLedger(kept.ledger.entries);
    this.writeMemoryMd(kept.memoryMd);
    const { ledger: _ledger, memoryMd: _memoryMd, ...version } = kept;
    return { ledger: kept.ledger, memoryMd: kept.memoryMd, version };
  }

  private readKept(): readonly KeptVersion[] {
    if (!existsSync(this.historyDir)) return [];
    const kept: KeptVersion[] = [];
    for (const name of readdirSync(this.historyDir)) {
      if (!name.endsWith(".json")) continue;
      try {
        const parsed = JSON.parse(readFileSync(join(this.historyDir, name), "utf8")) as KeptVersion;
        if (typeof parsed?.versionId === "string" && parsed.ledger) kept.push(parsed);
      } catch {
        // A version file that cannot be read is not one; the others still are.
      }
    }
    return kept.sort((a, b) => b.at.localeCompare(a.at));
  }
}

/** The first managed zone's bounds in `content`, or null when there is none. */
function zoneBounds(content: string): { readonly start: number; readonly end: number } | null {
  const start = content.indexOf(MANAGED_START);
  if (start < 0) return null;
  const end = content.indexOf(MANAGED_END, start);
  return end < 0 ? { start, end: content.length } : { start, end };
}

/** The text of the managed zone, without its markers; empty when there is none. */
export function managedZone(content: string): string {
  const bounds = zoneBounds(content);
  if (!bounds) return "";
  return content.slice(bounds.start + MANAGED_START.length, bounds.end);
}

/** The text outside the managed zone, trimmed: what the person wrote themselves. */
export function handwrittenZone(content: string): string {
  const bounds = zoneBounds(content);
  if (!bounds) return content.replace(MANAGED_END, "").trim();
  const tail = content.slice(bounds.end + MANAGED_END.length);
  // A second end marker left from an older file is not the person's writing.
  return `${content.slice(0, bounds.start)}${tail.replace(MANAGED_END, "")}`.trim();
}
