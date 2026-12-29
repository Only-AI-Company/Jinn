import { existsSync, openSync, readFileSync, readSync, closeSync, statSync } from "node:fs";
import { decodePromptEnvelope } from "../pi/envelope";

const MAX_TRANSCRIPT_CHARS = 7_000;
const MAX_MESSAGE_SNIPPET_CHARS = 700;
const MAX_SESSION_FILE_BYTES = 16 * 1024 * 1024;
const TAIL_READ_BYTES = 1 * 1024 * 1024;

export function fileMtimeMs(filePath: string): number {
  try {
    return Math.floor(statSync(filePath).mtimeMs);
  } catch {
    return 0;
  }
}

export function stripUntrustedSpans(text: string): string {
  return text
    .replace(/<jinn_untrusted\b[^>]*>[\s\S]*?<\/jinn_untrusted(?:\s[^>]*)?>/gu, "")
    .replace(/<untrusted\b[^>]*>[\s\S]*?<\/untrusted(?:\s[^>]*)?>/gu, "")
    .replace(/\[UNTRUSTED_EXTERNAL_DATA\b[^\]]*\][\s\S]*?\[\/UNTRUSTED_EXTERNAL_DATA\]/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
}

function extractTextContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const raw of content) {
    if (typeof raw !== "object" || raw === null) continue;
    const block = raw as Record<string, unknown>;
    if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
      parts.push(block.text.trim());
    }
  }
  return parts.join(" ").trim();
}

function readBoundedSessionFile(sessionPath: string): string | null {
  try {
    if (!sessionPath || !existsSync(sessionPath)) return null;
    const stat = statSync(sessionPath);
    if (!stat.isFile() || stat.size === 0) return null;
    if (stat.size <= MAX_SESSION_FILE_BYTES) {
      return readFileSync(sessionPath, "utf8");
    }
    const fd = openSync(sessionPath, "r");
    try {
      const length = Math.min(stat.size, TAIL_READ_BYTES);
      const buffer = Buffer.allocUnsafe(length);
      const read = readSync(fd, buffer, 0, length, stat.size - length);
      const raw = buffer.subarray(0, read).toString("utf8");
      const firstNewline = raw.indexOf("\n");
      return firstNewline >= 0 ? raw.slice(firstNewline + 1) : raw;
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

/**
 * Extracts bounded plain-text user & assistant turns from a Pi JSONL session file.
 * Skips tool outputs, tool calls, thinking blocks, and `<jinn_untrusted>` external blocks so
 * historical conversations are searchable locally without leaking huge payloads or injections.
 */
export function extractSessionTranscriptText(sessionPath: string, maxChars = MAX_TRANSCRIPT_CHARS): string {
  const raw = readBoundedSessionFile(sessionPath);
  if (!raw) return "";

  const turns: string[] = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    // Fast pre-filter: skip non-message lines and toolResult rows before JSON.parse.
    if (!trimmed.includes('"message"') || (!trimmed.includes('"user"') && !trimmed.includes('"assistant"'))) {
      continue;
    }
    let entry: unknown;
    try {
      entry = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (typeof entry !== "object" || entry === null) continue;
    const rec = entry as Record<string, unknown>;
    if (rec.type !== "message" || typeof rec.message !== "object" || rec.message === null) continue;
    const msg = rec.message as Record<string, unknown>;
    const role = msg.role;
    if (role !== "user" && role !== "assistant") continue;

    const extracted = extractTextContent(msg.content);
    if (!extracted) continue;

    if (role === "user") {
      const decoded = decodePromptEnvelope(extracted);
      const clean = stripUntrustedSpans(decoded.text);
      if (!clean) continue;
      const clipped = clean.length > MAX_MESSAGE_SNIPPET_CHARS ? `${clean.slice(0, MAX_MESSAGE_SNIPPET_CHARS)}…` : clean;
      turns.push(`用户：${clipped}`);
    } else {
      const clean = stripUntrustedSpans(extracted);
      if (!clean) continue;
      const clipped = clean.length > MAX_MESSAGE_SNIPPET_CHARS ? `${clean.slice(0, MAX_MESSAGE_SNIPPET_CHARS)}…` : clean;
      turns.push(`助手：${clipped}`);
    }
  }

  if (turns.length === 0) return "";
  const full = turns.join("\n");
  if (full.length <= maxChars) return full;

  // Keep the opening turn(s) for topic framing and high-signal / recent turns within budget.
  const scoreTurn = (turn: string, idx: number): number => {
    const recency = idx / Math.max(1, turns.length);
    const signalBoost = /(决定|拍板|规则|要求|偏好|约定|结论|方案|报错|失败|卡住|原因|下一步|待办|计划|交付|上线|预算|域名|账号|目录|架构|风险|里程碑|验收)/.test(turn) ? 0.42 : 0;
    const isUserTurn = turn.startsWith("用户：") ? 0.08 : 0;
    return recency + signalBoost + isUserTurn;
  };
  const headBudget = Math.min(1_400, Math.floor(maxChars * 0.28));
  const head: string[] = [];
  let headUsed = 0;
  let headCount = 0;
  for (const turn of turns) {
    const nextLen = headUsed + turn.length + (head.length > 0 ? 1 : 0);
    if (head.length > 0 && nextLen > headBudget) break;
    head.push(turn.length > headBudget ? `${turn.slice(0, headBudget)}…` : turn);
    headUsed = nextLen;
    headCount += 1;
    if (headCount >= 2) break;
  }

  const tailBudget = Math.max(600, maxChars - headUsed - 8);
  const candidates = turns
    .slice(headCount)
    .map((turn, offset) => ({ turn, idx: headCount + offset, score: scoreTurn(turn, headCount + offset) }))
    .sort((a, b) => b.score - a.score || b.idx - a.idx);
  const picked: { readonly turn: string; readonly idx: number }[] = [];
  let tailUsed = 0;
  for (const item of candidates) {
    const nextLen = tailUsed + item.turn.length + (picked.length > 0 ? 1 : 0);
    if (picked.length > 0 && nextLen > tailBudget) continue;
    if (picked.length === 0 && item.turn.length > tailBudget) {
      picked.push({ turn: `${item.turn.slice(0, tailBudget)}…`, idx: item.idx });
      tailUsed = tailBudget;
      break;
    }
    picked.push({ turn: item.turn, idx: item.idx });
    tailUsed = nextLen;
  }
  picked.sort((a, b) => a.idx - b.idx);
  const tail = picked.map((item) => item.turn);

  if (tail.length === 0) return head.join("\n").slice(0, maxChars);
  return `${head.join("\n")}\n…\n${tail.join("\n")}`;
}

export interface ExtractThreadTranscriptOptions {
  readonly activeSessionPath: string;
  readonly archivedSegmentPaths?: readonly string[];
  readonly maxChars?: number;
  readonly maxArchivedSegments?: number;
}

export interface ThreadTranscriptResult {
  readonly text: string;
  readonly latestMtimeMs: number;
}

function clipTranscript(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return maxChars > 0 ? text.slice(0, maxChars) : "";
}

export function extractThreadTranscriptWithSegments(
  options: ExtractThreadTranscriptOptions,
): ThreadTranscriptResult {
  const maxChars = options.maxChars ?? MAX_TRANSCRIPT_CHARS;
  const activePath = options.activeSessionPath;
  const activeExists = Boolean(activePath && existsSync(activePath));
  const seen = new Set<string>(activePath ? [activePath] : []);
  const archiveLimit = Math.max(0, options.maxArchivedSegments ?? 3);
  const archivedPaths: string[] = [];
  for (const path of options.archivedSegmentPaths ?? []) {
    if (archivedPaths.length >= archiveLimit) break;
    if (!path || seen.has(path) || !existsSync(path)) continue;
    seen.add(path);
    archivedPaths.push(path);
  }

  if (archivedPaths.length === 0) {
    return {
      text: activeExists ? extractSessionTranscriptText(activePath, maxChars) : "",
      latestMtimeMs: activeExists ? fileMtimeMs(activePath) : 0,
    };
  }

  const paths = [...(activeExists ? [activePath] : []), ...archivedPaths];
  if (paths.length === 0) return { text: "", latestMtimeMs: 0 };
  const latestMtimeMs = paths.reduce((latest, path) => Math.max(latest, fileMtimeMs(path)), 0);
  const activeBudget = activeExists ? Math.floor(maxChars * 0.65) : 0;
  const archiveBudget = Math.max(0, maxChars - activeBudget);
  const perArchiveBudget = Math.floor(archiveBudget / archivedPaths.length);
  const activeText = activeExists ? extractSessionTranscriptText(activePath, activeBudget) : "";
  const archiveText = archivedPaths
    .map((path) => extractSessionTranscriptText(path, perArchiveBudget))
    .filter(Boolean)
    .map((text) => `【历史轮次片段】\n${text}`);
  const text = [activeText, ...archiveText].filter(Boolean).join("\n");
  return { text: clipTranscript(text, maxChars), latestMtimeMs };
}
