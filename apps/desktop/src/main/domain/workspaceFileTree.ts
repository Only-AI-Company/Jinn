import { existsSync, readdirSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import type { GitChangedFileSummary, GitWorkspaceDiffResult, WorkspaceDirEntry, WorkspaceDirListing } from "@shared/workspaceFiles";
import { checkReadPathPolicy, resolveNativeRealpathWithTail } from "../safety/pathPolicy";

const DEFAULT_IGNORED_NAMES = new Set([".git", "node_modules", ".DS_Store", ".next", "dist", "out"]);
const MAX_ENTRIES_PER_DIR = 400;
const MAX_PATCH_CHARS_PER_FILE = 120_000;

export function listWorkspaceDirectory(
  dirPath: string,
  options?: { readonly includeHidden?: boolean; readonly homeDir?: string },
): WorkspaceDirListing {
  const canonicalDir = resolveNativeRealpathWithTail(resolve(dirPath.trim()));
  if (!canonicalDir || !existsSync(canonicalDir)) {
    throw new Error(`目录不存在：${dirPath}`);
  }
  const policy = checkReadPathPolicy(canonicalDir, canonicalDir, options?.homeDir);
  if (!policy.allowed) {
    throw new Error(policy.reason ?? `该目录受安全策略限制，无法浏览：${dirPath}`);
  }
  const dirStat = statSync(canonicalDir);
  if (!dirStat.isDirectory()) {
    throw new Error(`目标不是文件夹：${dirPath}`);
  }

  const includeHidden = options?.includeHidden === true;
  const rawNames = readdirSync(canonicalDir);
  const dirs: WorkspaceDirEntry[] = [];
  const files: WorkspaceDirEntry[] = [];

  for (const name of rawNames) {
    if (!includeHidden && (DEFAULT_IGNORED_NAMES.has(name) || name.startsWith("."))) continue;
    const fullPath = join(canonicalDir, name);
    const childPolicy = checkReadPathPolicy(fullPath, canonicalDir, options?.homeDir);
    if (!childPolicy.allowed) continue;
    try {
      const info = statSync(fullPath);
      if (info.isDirectory()) {
        dirs.push({ name, path: childPolicy.canonicalPath, kind: "directory" });
      } else if (info.isFile()) {
        files.push({ name, path: childPolicy.canonicalPath, kind: "file", size: info.size });
      }
    } catch {
      // Skip broken symlinks or unreadable entries
    }
    if (dirs.length + files.length >= MAX_ENTRIES_PER_DIR) break;
  }

  dirs.sort((a, b) => a.name.localeCompare(b.name));
  files.sort((a, b) => a.name.localeCompare(b.name));

  return {
    rootPath: canonicalDir,
    dirPath: canonicalDir,
    entries: [...dirs, ...files],
  };
}

interface PatchAccumulator {
  patchLines: string[];
  additions: number;
  deletions: number;
}

function unquoteGitPath(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed
      .slice(1, -1)
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, "\\");
  }
  return trimmed;
}

/** Resolves Git rename notations (`a => b`, `dir/{old => new}/f.ts`) into the canonical destination path. */
function normalizeGitNumstatPath(raw: string): string {
  const unquoted = unquoteGitPath(raw);
  const braceMatch = /^(.*)\{[^}]*? => ([^}]*)\}(.*)$/u.exec(unquoted);
  if (braceMatch) {
    return `${braceMatch[1]}${braceMatch[2]}${braceMatch[3]}`.replace(/\/+/g, "/");
  }
  if (unquoted.includes(" => ")) {
    return unquoteGitPath(unquoted.split(" => ").at(-1) ?? unquoted);
  }
  return unquoted;
}

function parseDiffGitPath(headerLine: string): string | null {
  const body = headerLine.slice("diff --git ".length).trim();
  const quoted = /^"a\/(?:\\.|[^"])*"\s+"b\/((?:\\.|[^"])*)"$/u.exec(body);
  if (quoted?.[1]) return unquoteGitPath(`"${quoted[1]}"`);
  const splitIdx = body.lastIndexOf(" b/");
  if (splitIdx !== -1) return unquoteGitPath(body.slice(splitIdx + 3));
  const match = /^a\/(.+?)\s+b\/(.+)$/u.exec(body);
  return match?.[2] ? unquoteGitPath(match[2]) : null;
}

function parseUnifiedDiff(unifiedDiff: string): Map<string, PatchAccumulator> {
  const map = new Map<string, PatchAccumulator>();
  let currentPath: string | null = null;
  let current: PatchAccumulator | null = null;

  const ensureFile = (filePath: string): PatchAccumulator => {
    const clean = unquoteGitPath(filePath).replace(/^[ab]\//u, "");
    let entry = map.get(clean);
    if (!entry) {
      entry = { patchLines: [], additions: 0, deletions: 0 };
      map.set(clean, entry);
    }
    return entry;
  };

  for (const line of unifiedDiff.split("\n")) {
    if (line.startsWith("diff --git ")) {
      currentPath = parseDiffGitPath(line);
      current = currentPath ? ensureFile(currentPath) : null;
      if (current && current.patchLines.join("\n").length < MAX_PATCH_CHARS_PER_FILE) {
        current.patchLines.push(line);
      }
      continue;
    }
    if (!current) continue;
    if (line.startsWith("rename to ")) {
      const renamedTo = unquoteGitPath(line.slice("rename to ".length));
      if (renamedTo && currentPath && renamedTo !== currentPath) {
        map.delete(currentPath);
        currentPath = renamedTo;
        map.set(currentPath, current);
      }
    }
    if (line.startsWith("+") && !line.startsWith("+++")) current.additions += 1;
    else if (line.startsWith("-") && !line.startsWith("---")) current.deletions += 1;
    if (current.patchLines.join("\n").length < MAX_PATCH_CHARS_PER_FILE) {
      current.patchLines.push(line);
    }
  }
  return map;
}

export function buildGitWorkspaceDiffResult(opts: {
  readonly statusShortBranch: string;
  readonly numstatText: string;
  readonly diffText: string;
}): GitWorkspaceDiffResult {
  const lines = opts.statusShortBranch.split("\n").map((l) => l.trimEnd()).filter(Boolean);
  const branchLine = lines[0]?.startsWith("## ") ? lines[0].slice(3).trim() : "";
  const statusByPath = new Map<string, string>();
  for (const raw of lines) {
    if (raw.startsWith("## ")) continue;
    const code = raw.slice(0, 2).trim() || "M";
    const filePart = raw.slice(3).trim();
    const finalPath = filePart.includes(" -> ")
      ? unquoteGitPath(filePart.split(" -> ").at(-1)!)
      : unquoteGitPath(filePart);
    if (finalPath) statusByPath.set(finalPath, code);
  }

  const patches = parseUnifiedDiff(opts.diffText);
  const numstatByPath = new Map<string, { readonly add: number; readonly del: number }>();
  for (const row of opts.numstatText.split("\n")) {
    const parts = row.split("\t");
    if (parts.length < 3) continue;
    const add = /^\d+$/u.test(parts[0]!.trim()) ? Number(parts[0]!.trim()) : 0;
    const del = /^\d+$/u.test(parts[1]!.trim()) ? Number(parts[1]!.trim()) : 0;
    const p = normalizeGitNumstatPath(parts.slice(2).join("\t"));
    if (p) numstatByPath.set(p, { add, del });
  }

  const allPaths = new Set<string>([...statusByPath.keys(), ...numstatByPath.keys(), ...patches.keys()]);
  const files: GitChangedFileSummary[] = [];
  for (const filePath of allPaths) {
    const patchEntry = patches.get(filePath);
    const numEntry = numstatByPath.get(filePath);
    const patch = patchEntry ? patchEntry.patchLines.join("\n") : "";
    const status = statusByPath.get(filePath) ?? (patch ? "M" : "?");
    const additions = numEntry ? numEntry.add : (patchEntry?.additions ?? 0);
    const deletions = numEntry ? numEntry.del : (patchEntry?.deletions ?? 0);
    files.push({ path: filePath, status, additions, deletions, patch });
  }

  const totalAdd = files.reduce((acc, f) => acc + f.additions, 0);
  const totalDel = files.reduce((acc, f) => acc + f.deletions, 0);
  const summaryText =
    files.length === 0
      ? "工作区干净，暂无未提交改动。"
      : `${files.length} 个文件变更 · +${totalAdd} / -${totalDel}`;

  return { ok: true, branchLine, summaryText, files };
}

export function formatWorkspacePathLabel(fullPath: string): string {
  return basename(fullPath) || fullPath;
}
