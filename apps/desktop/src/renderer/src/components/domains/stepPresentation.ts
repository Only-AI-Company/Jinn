import type { TimelineToolStep } from "@/store/chatSlice";

const UPPERCASE_ACRONYMS = new Set([
  "mcp",
  "api",
  "url",
  "uri",
  "http",
  "https",
  "json",
  "html",
  "css",
  "sql",
  "pdf",
  "csv",
  "tsv",
  "xml",
  "yaml",
  "yml",
  "cli",
  "ui",
  "ux",
  "id",
  "ids",
  "uuid",
  "ssh",
  "cdp",
  "dom",
  "llm",
  "ai",
  "os",
  "db",
  "fs",
  "io",
  "pr",
  "ci",
  "cd",
  "dns",
  "ip",
  "tls",
  "ssl",
  "jwt",
]);

const PRIMARY_ARG_KEYS = [
  "path",
  "file_path",
  "filePath",
  "file",
  "dir",
  "directory",
  "cwd",
  "url",
  "uri",
  "query",
  "q",
  "pattern",
  "command",
  "cmd",
  "name",
  "title",
  "target",
  "id",
] as const;

const PATH_ARG_KEYS = new Set(["path", "file_path", "filePath", "file", "dir", "directory", "cwd"]);

const UNTRUSTED_HEADER_RE = /^\[UNTRUSTED_EXTERNAL_DATA\s+([^\]]+)\]\s*\n?/i;
const UNTRUSTED_SOURCE_RE = /source\s*=\s*"([^"]+)"/i;
const UNTRUSTED_NOTICE_LINE_RE = /^检索片段仅供参考[；;：:].*$/m;

export interface ParsedStepArgs {
  readonly entries: readonly { readonly key: string; readonly value: string; readonly isPath: boolean }[];
  readonly primaryKey: string | null;
  readonly primaryValue: string | null;
  readonly primaryIsPath: boolean;
  readonly paths: readonly string[];
}

export interface ParsedStepOutput {
  readonly untrustedSource: string | null;
  readonly cleanedText: string;
  readonly meta: string | null;
}

export interface IndexedStep {
  readonly step: TimelineToolStep;
  readonly index: number;
}

export type DisplayStepItem =
  | {
      readonly kind: "single";
      readonly key: string;
      readonly item: IndexedStep;
    }
  | {
      readonly kind: "group";
      readonly key: string;
      readonly toolName: string;
      readonly items: readonly IndexedStep[];
    };

function titleCaseToken(token: string): string {
  if (!token) return "";
  const lower = token.toLowerCase();
  if (UPPERCASE_ACRONYMS.has(lower)) {
    return lower.toUpperCase();
  }
  return `${lower.charAt(0).toUpperCase()}${lower.slice(1)}`;
}

function humanizeSegment(raw: string): string {
  const splitCamel = raw.replace(/([a-z0-9])([A-Z])/g, "$1 $2");
  const tokens = splitCamel
    .split(/[\s_\-./:]+/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (tokens.length === 0) return raw;
  return tokens.map(titleCaseToken).join(" ");
}

/**
 * Pure presentation-layer display name for a tool: English Title Case with `-` and `_` removed.
 * Never mutates or replaces the underlying toolName sent to the model or stored in history.
 */
export function formatStepDisplayName(toolName: string): string {
  const trimmed = toolName.trim();
  if (!trimmed) return toolName;
  if (trimmed.startsWith("mcp__")) {
    const rest = trimmed.slice(5);
    const sep = rest.indexOf("__");
    if (sep > 0) {
      const server = humanizeSegment(rest.slice(0, sep));
      const action = humanizeSegment(rest.slice(sep + 2));
      return `${server} · ${action}`;
    }
  }
  return humanizeSegment(trimmed);
}

function isPathLike(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.length < 3 || trimmed.includes("\n")) return false;
  if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) return false;
  if (trimmed.startsWith("/") || trimmed.startsWith("~/")) {
    return trimmed.split("/").filter(Boolean).length >= 2;
  }
  return false;
}

function normalizePath(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length > 1 && trimmed.endsWith("/")) {
    return trimmed.slice(0, -1);
  }
  return trimmed;
}

function parentDirOf(normalizedPath: string): string {
  const lastSlash = normalizedPath.lastIndexOf("/");
  if (lastSlash <= 0) return normalizedPath;
  const tail = normalizedPath.slice(lastSlash + 1);
  // Heuristic: treat a last segment with a file extension (e.g. manifest.json) as a file, else as a directory.
  if (tail.includes(".") && !tail.startsWith(".")) {
    return normalizedPath.slice(0, lastSlash);
  }
  return normalizedPath;
}

function formatArgScalar(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (value === null) return "null";
  if (Array.isArray(value)) {
    const compact = value.map((v) => (typeof v === "string" ? v : JSON.stringify(v))).join(", ");
    return compact.length > 120 ? `${compact.slice(0, 117)}…` : compact;
  }
  try {
    const serialized = JSON.stringify(value);
    return serialized.length > 120 ? `${serialized.slice(0, 117)}…` : serialized;
  } catch {
    return String(value);
  }
}

export function parseStepArgs(argsPreview: string | undefined): ParsedStepArgs {
  if (!argsPreview || !argsPreview.trim()) {
    return { entries: [], primaryKey: null, primaryValue: null, primaryIsPath: false, paths: [] };
  }
  const trimmed = argsPreview.trim();
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      const entries: { readonly key: string; readonly value: string; readonly isPath: boolean }[] = [];
      const paths: string[] = [];
      for (const [key, rawVal] of Object.entries(record)) {
        if (rawVal === undefined) continue;
        const value = formatArgScalar(rawVal);
        const pathFlag = typeof rawVal === "string" && (PATH_ARG_KEYS.has(key) || isPathLike(rawVal)) && isPathLike(rawVal);
        if (pathFlag) {
          paths.push(normalizePath(rawVal));
        }
        entries.push({ key, value, isPath: pathFlag });
      }
      let primaryKey: string | null = null;
      let primaryValue: string | null = null;
      let primaryIsPath = false;
      for (const candidate of PRIMARY_ARG_KEYS) {
        const hit = entries.find((entry) => entry.key === candidate && entry.value.trim().length > 0);
        if (hit) {
          primaryKey = hit.key;
          primaryValue = hit.value;
          primaryIsPath = hit.isPath;
          break;
        }
      }
      if (!primaryValue && entries.length > 0) {
        const first = entries[0];
        if (first) {
          primaryKey = first.key;
          primaryValue = first.value;
          primaryIsPath = first.isPath;
        }
      }
      return { entries, primaryKey, primaryValue, primaryIsPath, paths };
    }
  } catch {
    // Non-JSON args preview: fall through to plain text summary.
  }
  const firstLine = trimmed.split("\n")[0]?.trim() ?? "";
  const pathFlag = isPathLike(firstLine);
  return {
    entries: firstLine ? [{ key: "input", value: firstLine, isPath: pathFlag }] : [],
    primaryKey: firstLine ? "input" : null,
    primaryValue: firstLine || null,
    primaryIsPath: pathFlag,
    paths: pathFlag ? [normalizePath(firstLine)] : [],
  };
}

/**
 * Finds the longest shared directory prefix across path arguments in a trace.
 * Returns null if fewer than 2 path arguments share a meaningful directory (depth >= 2).
 */
export function findCommonPathPrefix(steps: readonly TimelineToolStep[]): string | null {
  const dirs: string[] = [];
  for (const step of steps) {
    const parsed = parseStepArgs(step.argsPreview);
    for (const p of parsed.paths) {
      dirs.push(parentDirOf(p));
    }
  }
  if (dirs.length < 2) return null;

  const splitDirs = dirs.map((dir) => {
    const leadingSlash = dir.startsWith("/");
    const parts = dir.split("/").filter(Boolean);
    return { leadingSlash, parts };
  });

  const first = splitDirs[0];
  if (!first) return null;
  if (!splitDirs.every((d) => d.leadingSlash === first.leadingSlash)) return null;

  const common: string[] = [];
  const minLen = Math.min(...splitDirs.map((d) => d.parts.length));
  for (let i = 0; i < minLen; i += 1) {
    const segment = first.parts[i];
    if (segment !== undefined && splitDirs.every((d) => d.parts[i] === segment)) {
      common.push(segment);
    } else {
      break;
    }
  }

  if (common.length < 2) return null;
  return first.leadingSlash ? `/${common.join("/")}` : common.join("/");
}

export function stripPathPrefix(rawPath: string, commonPrefix: string | null): string {
  if (!commonPrefix) return rawPath;
  const normalized = normalizePath(rawPath);
  if (normalized === commonPrefix) {
    const base = commonPrefix.split("/").filter(Boolean).pop();
    return base ? `${base}/` : ".";
  }
  if (normalized.startsWith(`${commonPrefix}/`)) {
    return normalized.slice(commonPrefix.length + 1);
  }
  return rawPath;
}

export function compactTargetText(value: string, maxLen = 56): string {
  const oneLine = value.replace(/\s+/g, " ").trim();
  if (oneLine.length <= maxLen) return oneLine;
  return `${oneLine.slice(0, maxLen - 1)}…`;
}

/**
 * Extracts deterministic metadata and cleans boilerplate external-data banners from tool output
 * for the summary view, while leaving the raw output untouched for the Raw tab.
 */
export function parseStepOutput(outputPreview: string | undefined, toolName: string): ParsedStepOutput {
  if (!outputPreview || !outputPreview.trim()) {
    return { untrustedSource: null, cleanedText: "", meta: null };
  }

  let text = outputPreview.trim();
  let untrustedSource: string | null = null;

  const headerMatch = text.match(UNTRUSTED_HEADER_RE);
  if (headerMatch) {
    const attrs = headerMatch[1] ?? "";
    const sourceMatch = attrs.match(UNTRUSTED_SOURCE_RE);
    untrustedSource = sourceMatch?.[1] ?? "external";
    text = text.slice(headerMatch[0].length).trimStart();
    text = text.replace(UNTRUSTED_NOTICE_LINE_RE, "").trimStart();
  }

  const lines = text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  if (lines.length === 0) {
    return { untrustedSource, cleanedText: text, meta: null };
  }

  const bulletLines = lines.filter((line) => /^[-*•]\s+/.test(line));
  if (bulletLines.length >= 2) {
    return { untrustedSource, cleanedText: text, meta: `${bulletLines.length} 条` };
  }

  const lowerTool = toolName.toLowerCase();
  if (lowerTool === "ls" || lowerTool === "list_dir" || lowerTool === "find") {
    return { untrustedSource, cleanedText: text, meta: `${lines.length} 项` };
  }

  if (text.startsWith("{") && text.endsWith("}")) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const record = parsed as Record<string, unknown>;
        const name = typeof record.name === "string" ? record.name : null;
        const version = typeof record.version === "string" ? record.version : null;
        if (name && version) {
          return { untrustedSource, cleanedText: text, meta: `${name} v${version}` };
        }
        return { untrustedSource, cleanedText: text, meta: `${lines.length} 行 JSON` };
      }
    } catch {
      // Truncated JSON preview: fall through to line count.
    }
  }

  if (lines.length > 1) {
    return { untrustedSource, cleanedText: text, meta: `${lines.length} 行` };
  }

  const single = lines[0] ?? "";
  return {
    untrustedSource,
    cleanedText: text,
    meta: single.length <= 28 ? single : `${single.slice(0, 27)}…`,
  };
}

function isMergeableStep(step: TimelineToolStep): boolean {
  return step.status === "done" && !step.browserStep?.savedFile;
}

/**
 * Groups adjacent completed steps that share the same toolName.
 * Running, failed, interrupted, and held steps are never merged so they remain immediately visible.
 */
export function groupStepsForDisplay(
  indexed: readonly IndexedStep[],
  mergeAdjacent: boolean,
): readonly DisplayStepItem[] {
  if (!mergeAdjacent) {
    return indexed.map((item) => ({
      kind: "single",
      key: `${item.step.id}-${item.index}`,
      item,
    }));
  }

  const result: DisplayStepItem[] = [];
  let cursor = 0;
  while (cursor < indexed.length) {
    const current = indexed[cursor];
    if (!current) break;

    if (!isMergeableStep(current.step)) {
      result.push({
        kind: "single",
        key: `${current.step.id}-${current.index}`,
        item: current,
      });
      cursor += 1;
      continue;
    }

    const bucket: IndexedStep[] = [current];
    let nextIdx = cursor + 1;
    while (nextIdx < indexed.length) {
      const candidate = indexed[nextIdx];
      if (!candidate || !isMergeableStep(candidate.step) || candidate.step.toolName !== current.step.toolName) {
        break;
      }
      bucket.push(candidate);
      nextIdx += 1;
    }

    if (bucket.length >= 2) {
      const first = bucket[0]!;
      const last = bucket[bucket.length - 1]!;
      result.push({
        kind: "group",
        key: `group-${first.step.id}-${first.index}-${last.index}`,
        toolName: current.step.toolName,
        items: bucket,
      });
    } else {
      result.push({
        kind: "single",
        key: `${current.step.id}-${current.index}`,
        item: current,
      });
    }
    cursor = nextIdx;
  }

  return result;
}

export function hasMergeableGroups(indexed: readonly IndexedStep[]): boolean {
  return groupStepsForDisplay(indexed, true).some((entry) => entry.kind === "group");
}
