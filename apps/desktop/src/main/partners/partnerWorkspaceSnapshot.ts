import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { lstatSync, readFileSync, readlinkSync, readdirSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const DEFAULT_MAX_FILES = 500;
const MAX_FINGERPRINT_BYTES = 8 * 1024 * 1024;
const MAX_TOTAL_FINGERPRINT_BYTES = 32 * 1024 * 1024;
const SKIPPED_DIRS = new Set([".git", "node_modules", "dist", "out", ".next"]);

export interface PartnerWorkspaceSnapshotOptions {
  readonly maxFiles?: number;
}

export interface PartnerWorkspaceSnapshot {
  readonly kind: "git" | "filesystem";
  readonly workspaceRoot: string;
  readonly gitRoot: string | null;
  readonly baselineHead: string | null;
  readonly fingerprints: ReadonlyMap<string, string | null>;
  readonly complete: boolean;
  readonly note: string | null;
  readonly maxFiles: number;
}

export interface PartnerWorkspaceSnapshotDiff {
  readonly paths: readonly string[];
  readonly incomplete: boolean;
  readonly note: string | null;
}

interface ScanResult {
  readonly fingerprints: ReadonlyMap<string, string | null>;
  readonly complete: boolean;
  readonly notes: readonly string[];
}

function isWithin(path: string, root: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

function normalizeRelative(path: string): string | null {
  if (!path || path === "." || path.startsWith("../") || path === ".." || path.startsWith("/")) return null;
  if (path.split(sep).includes("..")) return null;
  return path;
}

function safeWorkspacePath(root: string, rel: string): string | null {
  const normalized = normalizeRelative(rel);
  if (!normalized) return null;
  const parts = normalized.split(sep);
  let parent = root;
  for (const part of parts.slice(0, -1)) {
    parent = join(parent, part);
    try {
      const stat = lstatSync(parent);
      if (!stat.isDirectory() || stat.isSymbolicLink()) return null;
    } catch {
      return null;
    }
  }
  const candidate = join(root, normalized);
  return isWithin(resolve(candidate), root) ? candidate : null;
}

function fileFingerprint(root: string, rel: string, notes: string[], budget: { remaining: number }): string | null {
  const path = safeWorkspacePath(root, rel);
  if (!path) {
    notes.push("跳过包含符号链接或越出工作区的路径");
    return null;
  }
  try {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) return `symlink:${readlinkSync(path)}`;
    if (!stat.isFile()) return null;
    if (stat.size > MAX_FINGERPRINT_BYTES || stat.size > budget.remaining) {
      notes.push("部分文件超过指纹读取预算，使用元信息指纹");
      return `large:${stat.size}:${stat.mtimeMs}:${stat.ino}`;
    }
    budget.remaining -= stat.size;
    return createHash("sha256").update(readFileSync(path)).digest("hex");
  } catch (error) {
    if (isMissing(error)) return null;
    notes.push("读取文件指纹失败");
    return null;
  }
}

function isMissing(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR"));
}

async function gitOutput(cwd: string, args: readonly string[]): Promise<string> {
  const result = await execFileAsync("git", [...args], { cwd, encoding: "utf8", timeout: 5_000, maxBuffer: 16 * 1024 * 1024 });
  return result.stdout;
}

async function gitLocation(cwd: string): Promise<{ root: string; head: string }> {
  const [rootText, headText] = await Promise.all([
    gitOutput(cwd, ["rev-parse", "--show-toplevel"]),
    gitOutput(cwd, ["rev-parse", "HEAD"]),
  ]);
  return { root: realpathSync.native(rootText.trim()), head: headText.trim() };
}

function cwdPrefix(gitRoot: string, workspaceRoot: string): string | null {
  const prefix = relative(gitRoot, workspaceRoot);
  if (prefix === "") return "";
  if (prefix === ".." || prefix.startsWith("../") || isAbsolute(prefix)) return null;
  return `${prefix}/`;
}

function inWorkspace(repoPath: string, prefix: string | null): string | null {
  if (prefix === null) return null;
  const normalized = normalizeRelative(repoPath);
  if (!normalized) return null;
  if (!prefix) return normalized;
  return normalized.startsWith(prefix) ? normalized.slice(prefix.length) : null;
}

function parseGitNames(output: string, prefix: string | null, status: boolean, limit: number): { readonly paths: readonly string[]; readonly truncated: boolean } {
  const fields = output.split("\0").filter(Boolean);
  const paths: string[] = [];
  let truncated = false;
  for (const field of fields) {
    const repoPath = status ? field.slice(3) : field;
    const local = inWorkspace(repoPath, prefix);
    if (local) {
      if (paths.length >= limit) {
        truncated = true;
        break;
      }
      paths.push(local);
    }
  }
  return { paths, truncated };
}

function scanFilesystem(root: string, maxFiles: number): ScanResult {
  const fingerprints = new Map<string, string | null>();
  const notes: string[] = [];
  const budget = { remaining: MAX_TOTAL_FINGERPRINT_BYTES };
  let complete = true;
  const walk = (directory: string): void => {
    if (fingerprints.size >= maxFiles) {
      complete = false;
      notes.push(`超过 ${maxFiles} 个文件的扫描上限`);
      return;
    }
    let entries;
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch {
      complete = false;
      notes.push("无法读取工作区内的目录");
      return;
    }
    for (const entry of entries) {
      if (fingerprints.size >= maxFiles) {
        complete = false;
        notes.push(`超过 ${maxFiles} 个文件的扫描上限`);
        return;
      }
      if (SKIPPED_DIRS.has(entry.name)) continue;
      const fullPath = join(directory, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile() || entry.isSymbolicLink()) {
        const rel = normalizeRelative(relative(root, fullPath));
        if (!rel) continue;
        const beforeNotes = notes.length;
        fingerprints.set(rel, fileFingerprint(root, rel, notes, budget));
        if (notes.length > beforeNotes) complete = false;
      }
    }
  };
  walk(root);
  return { fingerprints, complete, notes: [...new Set(notes)] };
}

function combineNotes(notes: readonly string[]): string | null {
  const unique = [...new Set(notes.filter(Boolean).map((note) => note.replace(/^产物快照不完整：/u, "")))];
  return unique.length > 0 ? `产物快照不完整：${unique.join("；")}` : null;
}

export async function takePartnerWorkspaceSnapshot(
  cwd: string,
  options: PartnerWorkspaceSnapshotOptions = {},
): Promise<PartnerWorkspaceSnapshot> {
  const maxFiles = Math.max(1, options.maxFiles ?? DEFAULT_MAX_FILES);
  let workspaceRoot: string;
  try {
    workspaceRoot = realpathSync.native(cwd);
    if (!lstatSync(workspaceRoot).isDirectory()) throw new Error("not a directory");
  } catch {
    return {
      kind: "filesystem", workspaceRoot: resolve(cwd), gitRoot: null, baselineHead: null,
      fingerprints: new Map(), complete: false, note: "产物快照不完整：无法读取工作区目录", maxFiles,
    };
  }

  try {
    const { root: gitRoot, head } = await gitLocation(workspaceRoot);
    const prefix = cwdPrefix(gitRoot, workspaceRoot);
    if (prefix === null) throw new Error("Git 根目录无法覆盖任务工作区");
    const dirtyOutput = await gitOutput(gitRoot, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames"]);
    const dirtyNames = parseGitNames(dirtyOutput, prefix, true, maxFiles);
    const dirtyPaths = dirtyNames.paths;
    const fingerprints = new Map<string, string | null>();
    const notes: string[] = [];
    if (dirtyNames.truncated) notes.push(`Git 变更文件超过 ${maxFiles} 项扫描上限`);
    const budget = { remaining: MAX_TOTAL_FINGERPRINT_BYTES };
    for (const path of dirtyPaths.slice(0, maxFiles)) fingerprints.set(path, fileFingerprint(workspaceRoot, path, notes, budget));
    return {
      kind: "git", workspaceRoot, gitRoot, baselineHead: head,
      fingerprints, complete: notes.length === 0, note: combineNotes(notes), maxFiles,
    };
  } catch (error) {
    // A non-Git folder uses the bounded scanner. If a Git command failed after locating a repo,
    // carry the failure visibly rather than misrepresenting a partial Git view as complete.
    const scan = scanFilesystem(workspaceRoot, maxFiles);
    const said = error instanceof Error ? error.message : String(error);
    const gitUnavailable = /not a git repository|unknown revision|ambiguous argument 'HEAD'/iu.test(said);
    if (gitUnavailable) {
      return {
        kind: "filesystem", workspaceRoot, gitRoot: null, baselineHead: null,
        fingerprints: scan.fingerprints, complete: scan.complete, note: combineNotes(scan.notes), maxFiles,
      };
    }
    return {
      kind: "filesystem", workspaceRoot, gitRoot: null, baselineHead: null,
      fingerprints: scan.fingerprints, complete: false,
      note: combineNotes(["Git 快照命令失败", ...scan.notes]) ?? "产物快照不完整：Git 快照命令失败",
      maxFiles,
    };
  }
}

export async function diffPartnerWorkspaceSnapshot(
  before: PartnerWorkspaceSnapshot,
  cwd: string,
  options: PartnerWorkspaceSnapshotOptions = {},
): Promise<PartnerWorkspaceSnapshotDiff> {
  const maxFiles = Math.max(1, options.maxFiles ?? before.maxFiles);
  try {
    if (realpathSync.native(cwd) !== before.workspaceRoot) {
      return { paths: [], incomplete: true, note: "产物快照不完整：任务工作区在执行期间发生变化" };
    }
  } catch {
    return { paths: [], incomplete: true, note: "产物快照不完整：无法读取任务工作区" };
  }
  if (before.kind === "filesystem") {
    const after = scanFilesystem(before.workspaceRoot, maxFiles);
    const paths = new Set<string>();
    if (before.complete && after.complete) {
      for (const [path, fingerprint] of after.fingerprints) {
        if (before.fingerprints.get(path) !== fingerprint) paths.add(path);
      }
      for (const path of before.fingerprints.keys()) if (!after.fingerprints.has(path)) paths.add(path);
    } else {
      for (const [path, fingerprint] of after.fingerprints) {
        if (before.fingerprints.has(path) && before.fingerprints.get(path) !== fingerprint) paths.add(path);
      }
    }
    return {
      paths: [...paths].sort(),
      incomplete: !before.complete || !after.complete,
      note: combineNotes([before.note ?? "", ...after.notes.map((note) => `产物快照不完整：${note}`)]),
    };
  }

  const notes: string[] = [];
  let candidates = new Set(before.fingerprints.keys());
  try {
    const { root: gitRoot } = await gitLocation(before.workspaceRoot);
    if (gitRoot !== before.gitRoot || !before.baselineHead) throw new Error("Git 根目录或基准 HEAD 已变化");
    const prefix = cwdPrefix(gitRoot, before.workspaceRoot);
    if (prefix === null) throw new Error("Git 根目录无法覆盖任务工作区");
    const [dirtyOutput, diffOutput] = await Promise.all([
      gitOutput(gitRoot, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames"]),
      gitOutput(gitRoot, ["diff", "--name-only", "-z", "--no-renames", before.baselineHead, "--"]),
    ]);
    const dirtyNames = parseGitNames(dirtyOutput, prefix, true, maxFiles);
    const diffNames = parseGitNames(diffOutput, prefix, false, maxFiles);
    if (dirtyNames.truncated || diffNames.truncated) notes.push(`Git 变更文件超过 ${maxFiles} 项扫描上限`);
    const allCandidates = new Set([
      ...candidates,
      ...dirtyNames.paths,
      ...diffNames.paths,
    ]);
    if (allCandidates.size > maxFiles) notes.push(`Git 变更文件超过 ${maxFiles} 项扫描上限`);
    candidates = new Set([...allCandidates].slice(0, maxFiles));
    const budget = { remaining: MAX_TOTAL_FINGERPRINT_BYTES };
    const changed: string[] = [];
    for (const path of candidates) {
      const beforeFingerprint = before.fingerprints.get(path);
      if (before.fingerprints.has(path)) {
        const currentFingerprint = fileFingerprint(before.workspaceRoot, path, notes, budget);
        if (beforeFingerprint !== currentFingerprint) changed.push(path);
      } else if (before.complete) {
        changed.push(path);
      }
    }
    return {
      paths: changed.sort(),
      incomplete: !before.complete || notes.length > 0,
      note: combineNotes([before.note ?? "", ...notes]),
    };
  } catch {
    return {
      paths: [],
      incomplete: true,
      note: combineNotes([before.note ?? "", "Git 快照结束检查失败"]),
    };
  }
}
