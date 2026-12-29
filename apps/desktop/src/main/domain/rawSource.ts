import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { formatResourceRef, parseResourceRefLoose } from "@shared/resourceRefs";
import type { AttachmentService } from "../attachments/attachmentService";
import type { JinnRepositories } from "../storage/repositories";
import { importKnowledgeBytes, type ImportDestination } from "../memory/knowledgeLibrary";
import { findStoredMessage } from "../pi/messageEntries";

/** The largest import the knowledge library accepts; raw input is held to the same limit. */
const MAX_IMPORT_BYTES = 30 * 1024 * 1024;

/**
 * Raw input is what a person or a system actually handed over: a message, an attached file. It is
 * the one thing the model must never produce again — a retyped handbook is a new handbook. So the
 * bytes come from where the system stored them, and the model only says which.
 *
 * Files on disk are raw input too, but they need no reader: a path is already an address the file
 * tools and the knowledge import understand. This is for the two kinds that have none.
 */

export type RawInputKind = "message" | "attachment";

export interface RawSource {
  readonly kind: RawInputKind;
  /** The reference the bytes were read from; the receipt carries it back as provenance. */
  readonly ref: string;
  /** A file name for when no destination is named. */
  readonly name: string;
  readonly bytes: Buffer;
  readonly sha256: string;
  /** Where it came from, in one line, for receipts and records. */
  readonly origin: string;
  /** Lines of the stored text; messages only, so a chosen part can be reported as a range. */
  readonly lines: number | null;
}

export interface RawSourceDeps {
  readonly repos: Pick<JinnRepositories, "getThread">;
  /** Needed for attachments only. */
  readonly attachmentService?: Pick<AttachmentService, "resolveAttachmentById">;
}

function sha256Of(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/**
 * Reads a `message:` or `attachment:` reference to its exact bytes. Throws a plain sentence when
 * the reference is of another kind or names nothing; nothing is written either way.
 */
export async function readRawSource(ref: string, deps: RawSourceDeps): Promise<RawSource> {
  // The address is shown to the model as `{{message:…}}`; it is accepted as it was shown.
  const parsed = parseResourceRefLoose(ref);
  if (parsed?.kind !== "message" && parsed?.kind !== "attachment") {
    throw new Error(`「${ref}」不是原始输入的引用：这里只读 message:…（消息原文）和 attachment:…（附件原件）。文件请直接给路径。没有读取或写入任何内容。`);
  }
  if (parsed.kind === "attachment") {
    if (!deps.attachmentService) throw new Error("附件服务当前不可用，读不到附件原件；没有读取或写入任何内容。");
    const record = deps.attachmentService.resolveAttachmentById(parsed.target);
    const bytes = readFileSync(record.blobPath);
    return {
      kind: "attachment",
      ref: formatResourceRef(parsed),
      name: record.name,
      bytes,
      sha256: sha256Of(bytes),
      origin: `附件「${record.name}」（${record.mimeType}，${record.size} 字节）`,
      lines: null,
    };
  }
  const separator = parsed.target.lastIndexOf("/");
  const threadId = parsed.target.slice(0, separator);
  const digest = parsed.target.slice(separator + 1);
  const thread = await deps.repos.getThread(threadId);
  if (!thread) {
    throw new Error(`没有找到对话「${threadId}」，消息 ${digest} 无从读取；它可能已被删除。没有读取或写入任何内容。`);
  }
  const message = findStoredMessage(thread, digest);
  const bytes = Buffer.from(message.text, "utf8");
  return {
    kind: "message",
    ref: formatResourceRef(parsed),
    name: `message-${digest.slice(0, 8)}.md`,
    bytes,
    sha256: sha256Of(bytes),
    origin: `对话「${thread.title}」${message.timestamp} 的消息（${message.authorLabel}）`,
    lines: message.text.split(/\r\n|\n|\r/u).length,
  };
}

export interface MessageSlice {
  readonly text: string;
  readonly firstLine: number;
  readonly lastLine: number;
  readonly totalLines: number;
}

/** Where the kept part of a message begins and ends: each marker is one whole line, and is not kept. */
export interface MessageBounds {
  readonly startAfterLine?: string;
  readonly endBeforeLine?: string;
}

/**
 * A part of a message, kept as it is. A person writes their instructions first and pastes the
 * material under them, sometimes several pieces with a line between each; which line is the model's
 * judgement, the cut is the program's. A marker must be one whole line and must be unambiguous, or
 * nothing is cut. Lines are counted from the start of the whole message.
 */
export function sliceMessage(text: string, bounds: MessageBounds): MessageSlice {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(eol);
  const totalLines = lines.length;
  const paired = Boolean(bounds.startAfterLine?.trim()) && bounds.startAfterLine?.trim() === bounds.endBeforeLine?.trim();
  const locate = (marker: string | undefined, role: "起始行" | "结束行"): number | null => {
    if (marker === undefined) return null;
    const wanted = marker.trim();
    const matches = lines.flatMap((line, index) => (line.trim() === wanted ? [index] : []));
    if (matches.length === 0) {
      throw new Error(`消息里没有找到${role}：「${wanted}」。它需要与原文整行一致；没有写入任何内容。`);
    }
    // Two identical delimiters in the whole message define exactly one ordered interval.
    if (paired && matches.length === 2) return matches[role === "起始行" ? 0 : 1]!;
    if (matches.length > 1) {
      throw new Error(`「${wanted}」在消息里不止一处（第 ${matches.map((index) => index + 1).join("、")} 行），无法确定${role}是哪一行；没有写入任何内容。`);
    }
    return matches[0]!;
  };
  const start = locate(bounds.startAfterLine, "起始行");
  const end = locate(bounds.endBeforeLine, "结束行");
  const first = start === null ? 0 : start + 1;
  const last = end === null ? lines.length : end;
  const kept = lines.slice(first, last);
  if (!kept.some((line) => line.trim() !== "")) {
    throw new Error(`这一段没有内容可保留：${end !== null && start !== null && end <= start ? "结束行不晚于起始行" : "标记行是消息的最后一句，之后没有内容"}；没有写入任何内容。`);
  }
  return { text: kept.join(eol), firstLine: first + 1, lastLine: last, totalLines };
}

export interface RawImport {
  readonly ref: string;
  readonly path: string;
  readonly title: string;
  readonly format: string;
  readonly parseStatus: string;
  readonly sha256: string;
  readonly sizeBytes: number;
  /** What was copied, so a record can point past the copy to the original. */
  readonly sourceRef: string;
  readonly origin: string;
  /** Set when only a part of a message was kept: the lines, counted from the start of the message. */
  readonly lineRange: { readonly firstLine: number; readonly lastLine: number; readonly totalLines: number } | null;
}

/**
 * Copies raw input into a knowledge root through the same verified write as a file import, and
 * hands back what a receipt needs: where it landed, its digest, and what it came from.
 */
export function importRawSource(
  roots: readonly string[] | undefined,
  source: RawSource,
  destination: ImportDestination & MessageBounds,
): RawImport {
  let bytes = source.bytes;
  let lineRange: RawImport["lineRange"] = null;
  if (destination.startAfterLine !== undefined || destination.endBeforeLine !== undefined) {
    if (source.kind !== "message") {
      throw new Error("startAfterLine / endBeforeLine 只用于消息原文；附件和文件按整份导入。没有写入任何内容。");
    }
    for (const [name, marker] of [["startAfterLine", destination.startAfterLine], ["endBeforeLine", destination.endBeforeLine]] as const) {
      if (marker !== undefined && marker.trim() === "") {
        throw new Error(`${name} 不能是空白；请给出原文里整行一致的标记行。没有写入任何内容。`);
      }
    }
    const slice = sliceMessage(source.bytes.toString("utf8"), destination);
    // The receipt reports where the cut was; the text itself is the file that was written.
    lineRange = { firstLine: slice.firstLine, lastLine: slice.lastLine, totalLines: slice.totalLines };
    bytes = Buffer.from(slice.text, "utf8");
  }
  if (bytes.length > MAX_IMPORT_BYTES) {
    throw new Error(`原文过大（${bytes.length} bytes），超出 ${MAX_IMPORT_BYTES} bytes 导入上限。没有写入任何内容。`);
  }
  return { ...importKnowledgeBytes(roots, bytes, source.name, destination), sourceRef: source.ref, origin: source.origin, lineRange };
}
