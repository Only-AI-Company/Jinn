/**
 * The persistent cache of ACP probe answers, kept in `~/.jinn/partners/acp-probe-cache.json`
 * (the `browser-mandates.json` file pattern: atomic tmp→rename writes, corrupt files never
 * silently reset). The main process is the single source of truth: the renderer reads it through
 * `partners.getCachedSessionConfig`, which never spawns an agent process.
 *
 * A probe answer never expires — an agent's model list changes rarely, and re-asking costs one
 * process spawn. Only a successful probe writes an entry; a failed probe never touches the file,
 * so the last good answer always survives.
 */

import { join } from "node:path";
import type { AcpProbeCacheSnapshot } from "@shared/acpSessionConfig";
import { modifyJsonFileSync, readJsonFileSyncOrDefault } from "../storage/atomicJsonStore";
import type { JinnPaths } from "../storage/paths";

const SCHEMA_VERSION = 1;

interface AcpProbeCacheFile {
  readonly version: 1;
  readonly entries: Readonly<Record<string, AcpProbeCacheSnapshot>>;
}

const EMPTY_FILE: AcpProbeCacheFile = { version: SCHEMA_VERSION, entries: {} };

/** Drops malformed entries instead of trusting them; the file itself is never rewritten here. */
function parseEntry(value: unknown): AcpProbeCacheSnapshot | null {
  if (typeof value !== "object" || value === null) return null;
  const raw = value as { probe?: AcpProbeCacheSnapshot["probe"]; probedAt?: unknown; autoCaptured?: unknown };
  if (!raw.probe || !Array.isArray(raw.probe.options)) return null;
  if (typeof raw.probedAt !== "string" || !Number.isFinite(Date.parse(raw.probedAt))) return null;
  return {
    probe: raw.probe,
    probedAt: raw.probedAt,
    ...(raw.autoCaptured === true ? { autoCaptured: true } : {}),
  };
}

function parseFile(value: unknown): AcpProbeCacheFile {
  if (typeof value !== "object" || value === null) return EMPTY_FILE;
  const raw = value as { version?: unknown; entries?: unknown };
  // A foreign version is not reinterpreted: its entries read as absent.
  if (raw.version !== SCHEMA_VERSION || typeof raw.entries !== "object" || raw.entries === null) return EMPTY_FILE;
  const entries: Record<string, AcpProbeCacheSnapshot> = {};
  for (const [key, entry] of Object.entries(raw.entries)) {
    const parsed = parseEntry(entry);
    if (parsed) entries[key] = parsed;
  }
  return { version: SCHEMA_VERSION, entries };
}

/** The cache file for these paths: alongside the partner config under `~/.jinn/partners/`. */
export function acpProbeCacheFileOf(paths: JinnPaths): string {
  return join(paths.homeDir, "partners", "acp-probe-cache.json");
}

export class AcpProbeCacheStore {
  constructor(private readonly filePath: string) {}

  /** Every entry as the file holds it; a corrupt or foreign-version file reads as empty. */
  all(): Readonly<Record<string, AcpProbeCacheSnapshot>> {
    return readJsonFileSyncOrDefault(this.filePath, EMPTY_FILE, parseFile).entries;
  }

  read(cacheKey: string): AcpProbeCacheSnapshot | null {
    return this.all()[cacheKey] ?? null;
  }

  /**
   * Merges one entry in under the file lock, leaving its neighbours untouched. A corrupt file
   * makes this throw (after being backed up) so garbage is never persisted; the caller decides
   * whether that matters — for a cache it usually does not.
   */
  write(cacheKey: string, snapshot: AcpProbeCacheSnapshot): void {
    modifyJsonFileSync<AcpProbeCacheFile>(
      this.filePath,
      (current) => {
        const entries = { ...(current?.entries ?? {}) };
        entries[cacheKey] = snapshot;
        return { version: SCHEMA_VERSION, entries };
      },
      parseFile,
    );
  }
}
