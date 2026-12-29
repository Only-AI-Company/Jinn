/**
 * Workspaces as a small human-editable file (`~/.jinn/workspaces.json`): named groups of local
 * directories, plus the individual directories the person has used, most recent first.
 *
 * No database table: a workspace is a few paths and a name, and the four-layer storage puts that in
 * `~/.jinn`. The file is read tolerantly — a corrupt file is backed up by the JSON store and the
 * app keeps running on an empty list rather than failing at startup.
 */

import { realpathSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { newId } from "@shared/ids";
import type { WorkspaceList, WorkspaceRecord, WorkspaceSaveInput } from "@shared/workspace";
import { readJsonFileSyncOrDefault, writeJsonFileSync } from "./atomicJsonStore";

const RECENT_LIMIT = 20;
const NAME_LIMIT = 40;

interface WorkspaceFile {
  readonly schemaVersion: 1;
  readonly workspaces: readonly WorkspaceRecord[];
  readonly recent: readonly string[];
}

const EMPTY: WorkspaceFile = { schemaVersion: 1, workspaces: [], recent: [] };

/** One spelling per directory: the real path when it exists, the resolved path when it does not. */
function canonicalDir(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const text = raw.trim();
  if (!text || !isAbsolute(text)) return null;
  const resolved = resolve(text);
  try {
    return realpathSync.native(resolved);
  } catch {
    return resolved;
  }
}

function uniqueDirs(values: readonly unknown[]): readonly string[] {
  const seen = new Set<string>();
  const dirs: string[] = [];
  for (const value of values) {
    const dir = canonicalDir(value);
    if (dir && !seen.has(dir)) {
      seen.add(dir);
      dirs.push(dir);
    }
  }
  return dirs;
}

function parseWorkspace(value: unknown): WorkspaceRecord | null {
  if (typeof value !== "object" || value === null) return null;
  const raw = value as { id?: unknown; name?: unknown; dirs?: unknown; updatedAt?: unknown };
  if (typeof raw.id !== "string" || typeof raw.name !== "string" || !Array.isArray(raw.dirs)) return null;
  const dirs = uniqueDirs(raw.dirs);
  if (dirs.length === 0) return null;
  return {
    id: raw.id,
    name: raw.name.trim().slice(0, NAME_LIMIT) || "未命名工作区",
    dirs,
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : new Date().toISOString(),
  };
}

function parseFile(value: unknown): WorkspaceFile {
  if (typeof value !== "object" || value === null) return EMPTY;
  const raw = value as { workspaces?: unknown; recent?: unknown };
  const workspaces = Array.isArray(raw.workspaces)
    ? raw.workspaces.flatMap((entry) => {
        const parsed = parseWorkspace(entry);
        return parsed ? [parsed] : [];
      })
    : [];
  const recent = Array.isArray(raw.recent) ? uniqueDirs(raw.recent) : [];
  return { schemaVersion: 1, workspaces, recent: recent.slice(0, RECENT_LIMIT) };
}

/** The list with `dirs` first, in their own order, and nothing repeated. */
function touched(list: readonly string[], dirs: readonly string[]): readonly string[] {
  return [...dirs, ...list.filter((entry) => !dirs.includes(entry))].slice(0, RECENT_LIMIT);
}

export class WorkspaceStore {
  constructor(private readonly filePath: string) {}

  list(): WorkspaceList {
    const file = this.read();
    return { workspaces: file.workspaces, recent: file.recent };
  }

  /** Creates a workspace, or replaces the one with the same id. The first directory is the working one. */
  save(input: WorkspaceSaveInput): WorkspaceList {
    const dirs = uniqueDirs(input.dirs);
    if (dirs.length === 0) throw new Error("工作区至少需要一个目录；什么都没有保存。");
    const file = this.read();
    const existing = input.id ? file.workspaces.find((workspace) => workspace.id === input.id) : undefined;
    const record: WorkspaceRecord = {
      id: existing?.id ?? newId("ws"),
      name: input.name.trim().slice(0, NAME_LIMIT) || "未命名工作区",
      dirs,
      updatedAt: new Date().toISOString(),
    };
    const workspaces = existing
      ? file.workspaces.map((workspace) => (workspace.id === record.id ? record : workspace))
      : [...file.workspaces, record];
    return this.write({ schemaVersion: 1, workspaces, recent: touched(file.recent, dirs) });
  }

  remove(id: string): WorkspaceList {
    const file = this.read();
    return this.write({ ...file, workspaces: file.workspaces.filter((workspace) => workspace.id !== id) });
  }

  /** Remembers a directory the person picked, so it can be chosen again without the folder dialog. */
  touchRecent(raw: string): WorkspaceList {
    const dir = canonicalDir(raw);
    if (!dir) return this.list();
    const file = this.read();
    if (file.recent[0] === dir) {
      return { workspaces: file.workspaces, recent: file.recent };
    }
    return this.write({ ...file, recent: touched(file.recent, [dir]) });
  }

  private read(): WorkspaceFile {
    return parseFile(readJsonFileSyncOrDefault<unknown>(this.filePath, null));
  }

  private write(next: WorkspaceFile): WorkspaceList {
    writeJsonFileSync(this.filePath, next);
    return { workspaces: next.workspaces, recent: next.recent };
  }
}
