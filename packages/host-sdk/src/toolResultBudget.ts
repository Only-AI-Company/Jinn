/**
 * What one tool return may put in front of the model, and what the model is told when there was more.
 *
 * One set of numbers for every tool, in one place. Until 2026-12-08 a return over 16KB was replaced by a
 * 3,200-character preview and a file path, while the read tool pages up to 50KB: the model went to read
 * the file, got more than the threshold again, and that was spilled into a second file. The cause was
 * two limits that disagreed, the smaller one pointing at a tool with the larger one. Now the read tool
 * pages within this budget, so reading a spilled file never spills again.
 *
 * This module decides and words; it reads no files and writes none. The caller saves the full text.
 */

/** Text one return may carry. */
export const TOOL_TEXT_BUDGET_BYTES = 24 * 1024;
/** What one return may carry as an image, decoded (1.5 MiB). */
export const TOOL_IMAGE_BUDGET_BYTES = Math.round(1.5 * 1024 * 1024);
/** Kept of a text over the budget: the start, which says what it is, and the end, which says how it ended. */
export const OVERSIZE_HEAD_BYTES = 8 * 1024;
export const OVERSIZE_TAIL_BYTES = 2 * 1024;
/** Lines the read tool shows unless the model asks for another number: about one budget for ordinary text. */
export const READ_PAGE_LINES = 480;

const encoder = new TextEncoder();

export function utf8Bytes(text: string): number {
  return encoder.encode(text).byteLength;
}

export function overTextBudget(text: string): boolean {
  return utf8Bytes(text) > TOOL_TEXT_BUDGET_BYTES;
}

/** The size as a person reads it. */
export function readableSize(bytes: number): string {
  return bytes >= 1024 * 1024 ? `${(bytes / (1024 * 1024)).toFixed(1)}MB` : `${Math.max(1, Math.round(bytes / 1024))}KB`;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/** The first `maxBytes` of `text`, never cutting a UTF-8 character or UTF-16 surrogate pair in two. */
export function headOf(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (utf8Bytes(text) <= maxBytes) return text;
  let end = Math.min(text.length, Math.floor((text.length * maxBytes) / utf8Bytes(text)));
  while (end > 0 && utf8Bytes(text.slice(0, end)) > maxBytes) end -= 1;
  // Avoid leaving an unpaired high surrogate at the slice boundary.
  if (end > 0 && end < text.length && isHighSurrogate(text.charCodeAt(end - 1)) && isLowSurrogate(text.charCodeAt(end))) {
    end -= 1;
  }
  return text.slice(0, end);
}

/** The last `maxBytes` of `text`, never cutting a UTF-8 character or UTF-16 surrogate pair in two. */
export function tailOf(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (utf8Bytes(text) <= maxBytes) return text;
  let start = Math.max(0, text.length - Math.floor((text.length * maxBytes) / utf8Bytes(text)));
  while (start < text.length && utf8Bytes(text.slice(start)) > maxBytes) start += 1;
  // Avoid starting on a lone low surrogate at the slice boundary.
  if (start > 0 && start < text.length && isLowSurrogate(text.charCodeAt(start)) && isHighSurrogate(text.charCodeAt(start - 1))) {
    start += 1;
  }
  return text.slice(start);
}

/** The bytes an inline image takes up once decoded, from its base64 text. */
export function decodedImageBytes(base64: string): number {
  const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((base64.length * 3) / 4) - padding);
}

/** A text too long for one return: what was kept, where all of it is, and how to go on without meeting this again. */
export interface OversizedText {
  readonly totalBytes: number;
  /** The whole text, saved by the caller; null when it could not be saved. */
  readonly filePath: string | null;
  /** What this return is for, in this tool's own terms: how to get a smaller piece of the same thing. */
  readonly howToContinue?: string;
  /** Whether the last lines are worth showing: a command's output ends in its result, a page's structure does not. */
  readonly keepTail?: boolean;
}

export function oversizedTextNote(whole: string, info: OversizedText): string {
  const lines = whole.split("\n").length;
  const advice = [
    info.filePath
      ? `全文保存在：${info.filePath}`
      : "全文没能保存成文件；请缩小范围后重试。",
    // Reading the file must not meet this note again: the read tool pages within the budget. A file of
    // few very long lines cannot be paged by lines, so it is cut by characters instead.
    info.filePath
      ? lines <= 3
        ? `这几行很长：用 bash 按字符切开看，例如 cut -c 1-6000 "${info.filePath}"，再 cut -c 6001-12000。`
        : `继续读：用 read 分段读这个文件（每页不超过一页的量，不会再次溢出）；按内容找：grep -n "关键字" "${info.filePath}"。`
      : undefined,
    info.howToContinue,
  ].filter((line): line is string => Boolean(line));
  const notice = [
    `这次返回共 ${readableSize(info.totalBytes)}、${lines} 行，超过单次返回的上限（${readableSize(TOOL_TEXT_BUDGET_BYTES)}），所以只给了${info.keepTail === false ? "开头" : "开头和结尾"}。`,
    ...advice,
  ].join("\n");
  return [
    headOf(whole, OVERSIZE_HEAD_BYTES),
    "\n\n[… 中间省略 …]\n\n",
    ...(info.keepTail === false ? [] : [tailOf(whole, OVERSIZE_TAIL_BYTES), "\n\n"]),
    `[${notice}]`,
  ].join("");
}

/** An image too large to go inline: why it is not here and how to get one that can be. */
export interface OversizedImage {
  readonly bytes: number;
  /** The file the image was saved to, when it was. */
  readonly filePath: string | null;
  /** How to get a smaller image of the same thing. */
  readonly howToShrink: string;
}

export function oversizedImageNote(info: OversizedImage): string {
  const notice = [
    `这张图片有 ${readableSize(info.bytes)}，超过单次返回的上限（${readableSize(TOOL_IMAGE_BUDGET_BYTES)}），没有内联。`,
    info.filePath ? `文件在：${info.filePath}` : undefined,
    `换一张更小的：${info.howToShrink}`,
  ]
    .filter((line): line is string => line !== undefined)
    .join("\n");
  return `[${notice}]`;
}
