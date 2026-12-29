export interface QuickReplyOption {
  /** Short button text shown to the user. */
  readonly label: string;
  /** Exact reply sent when the user clicks the button (defaults to `label`). */
  readonly value: string;
}

export interface QuickReplyExtraction {
  readonly body: string;
  readonly options: readonly QuickReplyOption[];
}

const MAX_OPTIONS = 5;
const MAX_LABEL_CHARS = 60;
const TRAILING_CLOSED_BLOCK = /\n?```jinn-actions[ \t]*\r?\n([\s\S]*?)```[ \t]*$/u;
const TRAILING_OPEN_BLOCK = /\n?```jinn-actions[ \t]*(?:\r?\n[\s\S]*)?$/u;
const LEADING_LIST_MARKER = /^(?:[-*•]\s+|\d+[.)、]\s+)/u;
const RAW_FENCE_LINE = /^(?:```+[a-zA-Z0-9_-]*|~~~+[a-zA-Z0-9_-]*)$/u;
const RESOURCE_TOKEN_PAIR = /\[\s*([a-z][a-z-]*):([^\]\n|｜]+)[|｜]([^\]\n]*)\s*\]/gu;
const RESOURCE_TOKEN_RAW = /\{\{\s*([a-z][a-z-]*):([^{}\n]+?)\s*\}\}/gu;
const PARTNER_TOKEN_RAW = /\{\{\s*partner:([^{}\n]+?)\s*\}\}/gu;

function humanizeToken(kind: string, rawTarget: string): string {
  const target = rawTarget.trim();
  const base = target.split(/[|｜]/)[0]?.trim() ?? target;
  if (kind === "file") {
    const seg = base.split("/").filter(Boolean).pop() ?? base;
    return seg || "文件";
  }
  if (kind === "url") {
    try {
      return new URL(base).hostname.replace(/^www\./u, "") || "链接";
    } catch {
      return "链接";
    }
  }
  if (kind === "inbox") return "收件箱条目";
  if (kind === "app") return base || "轻应用";
  if (kind === "goal") return "目标";
  if (kind === "note" || kind === "memory") return "笔记";
  return base || kind;
}

function cleanQuickReplyLabel(raw: string): string {
  const trimmed = raw.trim().replace(LEADING_LIST_MARKER, "").trim();
  if (!trimmed || RAW_FENCE_LINE.test(trimmed)) return "";
  const cleaned = trimmed
    .replace(RESOURCE_TOKEN_PAIR, (_m, kind: string, target: string, label: string) =>
      label.trim() ? label.trim() : humanizeToken(kind, target),
    )
    .replace(PARTNER_TOKEN_RAW, (_m, target: string) => {
      const name = target.split(/[|｜]/).pop()?.trim();
      return name ? `@${name}` : "";
    })
    .replace(RESOURCE_TOKEN_RAW, (_m, kind: string, target: string) => humanizeToken(kind, target))
    .replace(/\{\{[^}\n]*$/u, "")
    .replace(/\*\*+/gu, "")
    .replace(/`+/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
  if (!cleaned || RAW_FENCE_LINE.test(cleaned) || /^[\p{P}\p{S}]+$/u.test(cleaned)) return "";
  return cleaned.length > MAX_LABEL_CHARS ? `${cleaned.slice(0, MAX_LABEL_CHARS - 1)}…` : cleaned;
}

function parseOptions(rawBlock: string): readonly QuickReplyOption[] {
  const options: QuickReplyOption[] = [];
  const seen = new Set<string>();
  for (const rawLine of rawBlock.split(/\r?\n/u)) {
    const lineNoFence = rawLine.trim();
    if (!lineNoFence || RAW_FENCE_LINE.test(lineNoFence)) continue;
    const pipeIndex = lineNoFence.indexOf("|");
    const rawLabel = (pipeIndex >= 0 ? lineNoFence.slice(0, pipeIndex) : lineNoFence).trim();
    const rawValue = (pipeIndex >= 0 ? lineNoFence.slice(pipeIndex + 1) : lineNoFence).trim();
    const label = cleanQuickReplyLabel(rawLabel);
    const value = rawValue.replace(LEADING_LIST_MARKER, "").trim();
    if (!label || !value || RAW_FENCE_LINE.test(value)) continue;
    if (seen.has(label)) continue;
    seen.add(label);
    options.push({ label, value });
    if (options.length >= MAX_OPTIONS) break;
  }
  return options;
}

/**
 * Extracts a trailing ` ```jinn-actions ` fenced block from an assistant message into clickable
 * quick-reply chips. Mid-message blocks are left untouched; an unclosed trailing block while
 * streaming is hidden cleanly until the fence closes.
 */
export function extractQuickReplies(text: string): QuickReplyExtraction {
  if (!text.includes("```jinn-actions")) return { body: text, options: [] };

  const closed = text.match(TRAILING_CLOSED_BLOCK);
  if (closed) {
    const options = parseOptions(closed[1] ?? "");
    const body = text.slice(0, closed.index).trimEnd();
    return { body, options };
  }

  const open = text.match(TRAILING_OPEN_BLOCK);
  if (open && !/\r?\n```[ \t]*(?:\r?\n|$)/u.test(open[0])) {
    return { body: text.slice(0, open.index).trimEnd(), options: [] };
  }

  return { body: text, options: [] };
}
