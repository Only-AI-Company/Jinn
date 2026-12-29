import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";

/**
 * Where what a browser call saves goes, and for how long it is kept.
 *
 * Screenshots, PDFs and downloaded files used to land in one flat directory that grew forever: after a
 * few weeks nobody could tell which file came from which day, and nothing was ever removed. A file now
 * lands in the directory of the day it was saved (`artifacts/2026-12-08/…`), and a directory older than
 * seven days is removed at startup. The directory this run is writing to is never swept, however old
 * its name: the app may have been open since before the window.
 */

const DAY_DIR_RE = /^\d{4}-\d{2}-\d{2}$/u;
export const ARTIFACT_KEEP_DAYS = 7;

/** The local date a moment belongs to, as `YYYY-MM-DD`. */
export function dayNameOf(when: Date): string {
  const year = when.getFullYear();
  const month = `${when.getMonth() + 1}`.padStart(2, "0");
  const day = `${when.getDate()}`.padStart(2, "0");
  return `${year}-${month}-${day}`;
}

/** A profile owns its own files within the existing day directory. */
export function profileArtifactDir(dayDir: string, profileId: string): string {
  const dir = join(dayDir, `profile-${encodeURIComponent(profileId)}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function startOfDay(when: Date): number {
  return new Date(when.getFullYear(), when.getMonth(), when.getDate()).getTime();
}

/** The file at `path`, or a refusal: only a file under `rootDir` that is still there may be opened. */
export function artifactFileUnder(rootDir: string, path: string): string {
  const resolved = resolve(path);
  const rel = relative(resolve(rootDir), resolved);
  if (!path.trim() || rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error(`没有打开「${path}」：只有内置浏览器保存的产物可以打开。`);
  }
  if (!existsSync(resolved)) {
    throw new Error(`「${resolved.split("/").pop() ?? resolved}」已不在了：产物只保留 7 天，或它已被移走。`);
  }
  return resolved;
}

/** What opening and revealing need from Electron's shell; the app passes the real one, tests a stub. */
export interface ArtifactShell {
  openPath(path: string): Promise<string>;
  showItemInFolder(path: string): void;
}

/** Opens a file the browser saved with the person's own application. */
export async function openSavedArtifact(rootDir: string, path: string, shell: ArtifactShell): Promise<void> {
  const target = artifactFileUnder(rootDir, path);
  const failure = await shell.openPath(target);
  if (failure) {
    throw new Error(
      `无法用默认应用打开「${target.split("/").pop() ?? target}」（${failure}）。可以在 Finder 里打开，或为这种文件换一个默认应用；文件本身未受影响。`,
    );
  }
}

/** Shows a file the browser saved in the Finder. */
export function revealSavedArtifact(rootDir: string, path: string, shell: ArtifactShell): void {
  shell.showItemInFolder(artifactFileUnder(rootDir, path));
}

/** The files the browser saved lately, newest first: what the model is told so it can name them again. */
export class RecentArtifacts {
  private readonly files: { path: string; at: string }[] = [];

  note(path: string, at: string = new Date().toISOString()): void {
    if (!path) return;
    const existing = this.files.findIndex((file) => file.path === path);
    if (existing >= 0) this.files.splice(existing, 1);
    this.files.unshift({ path, at });
    if (this.files.length > 8) this.files.length = 8;
  }

  list(): readonly { readonly path: string; readonly at: string }[] {
    return this.files;
  }
}

export class BrowserArtifacts {
  constructor(
    private readonly rootDir: string,
    private readonly keepDays = ARTIFACT_KEEP_DAYS,
  ) {}

  /** The directory every day directory sits in: what may be opened from the conversation. */
  root(): string {
    return this.rootDir;
  }

  /** The directory of the day `when` falls on, created if it is not there yet. */
  dirFor(when: Date = new Date()): string {
    const dir = join(this.rootDir, dayNameOf(when));
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  /**
   * Removes day directories older than `keepDays`, counting whole days from today. A name that is not a
   * day directory is left alone. `inUse` is never removed, whatever its age.
   */
  sweep(now: Date = new Date(), inUse?: string): number {
    if (!existsSync(this.rootDir)) return 0;
    const oldestKept = startOfDay(now) - (this.keepDays - 1) * 24 * 60 * 60 * 1000;
    let removed = 0;
    for (const name of readdirSync(this.rootDir)) {
      if (!DAY_DIR_RE.test(name)) continue;
      const path = join(this.rootDir, name);
      if (inUse === path) continue;
      try {
        if (!statSync(path).isDirectory()) continue;
      } catch {
        continue;
      }
      if (startOfDay(new Date(`${name}T00:00:00`)) >= oldestKept) continue;
      try {
        rmSync(path, { recursive: true, force: true });
        removed += 1;
      } catch {
        // A file another app holds open: it goes next time.
      }
    }
    return removed;
  }
}
