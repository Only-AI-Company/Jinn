import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { newId } from "@shared/ids";
import type { HostAttachmentParser } from "@shared/hostBridge";
import type { ChatFileAttachment, ChatImageAttachment, ChatResourceText } from "@shared/chatResource";
import mammoth from "mammoth";
import { extractText } from "unpdf";
import { canonicalizeToolPath, isPathInsideWorkspaces } from "../safety/pathPolicy";

/** Open copies are disposable; ones older than this are removed the next time a copy is made. */
const OPEN_COPY_MAX_AGE_MS = 24 * 60 * 60 * 1000;

const MAX_ATTACHMENT_BYTES = 15 * 1024 * 1024;
const PREVIEW_MAX_CHARS = 12_000;
const RESOURCE_PREVIEW_MAX_CHARS = 50_000;
// Attachment ids come from the standard generator (`att-<base36 time><rand>`, see @shared/ids);
// dashes are accepted for ids created by the pre-standard uuid-slice generator still on disk.
const ATTACHMENT_ID_PATTERN = /^att-[0-9a-z-]{8,64}$/i;

export interface StagedAttachmentRecord extends ChatFileAttachment {
  readonly blobPath: string;
  readonly extractedTextPath: string;
}

const TEXT_EXTENSIONS = new Set([
  ".txt",
  ".md",
  ".markdown",
  ".json",
  ".csv",
  ".tsv",
  ".yaml",
  ".yml",
  ".toml",
  ".xml",
  ".html",
  ".htm",
  ".css",
  ".js",
  ".mjs",
  ".cjs",
  ".ts",
  ".tsx",
  ".jsx",
  ".py",
  ".go",
  ".rs",
  ".java",
  ".kt",
  ".swift",
  ".c",
  ".cpp",
  ".h",
  ".sh",
  ".zsh",
  ".sql",
  ".log",
]);

function getLowerExt(fileName: string): string {
  return extname(fileName).toLowerCase();
}

/**
 * Normalizes Kangxi Radicals & CJK Radicals Supplement (U+2E80–U+2FD5) commonly emitted by PDF
 * fonts (e.g. `⼯作经历`, `创始⼈`) into standard CJK Unified Ideographs, leaving all other chars untouched.
 */
export function normalizeCjkRadicals(text: string): string {
  return text.replace(/[\u2E80-\u2FD5]/g, (ch) => ch.normalize("NFKC"));
}

const builtinTextParser: HostAttachmentParser = {
  id: "builtin-text",
  label: "UTF-8 文本与代码",
  supports(fileName, mimeType) {
    if (
      mimeType.startsWith("text/") ||
      mimeType === "application/json" ||
      mimeType === "application/xml" ||
      mimeType === "application/javascript"
    ) {
      return true;
    }
    return TEXT_EXTENSIONS.has(getLowerExt(fileName));
  },
  async extractText(_filePath, bytes) {
    return Buffer.from(bytes).toString("utf8");
  },
};

const builtinPdfParser: HostAttachmentParser = {
  id: "builtin-pdf",
  label: "PDF 文档 (unpdf)",
  supports(fileName, mimeType) {
    return mimeType === "application/pdf" || getLowerExt(fileName) === ".pdf";
  },
  async extractText(_filePath, bytes) {
    const result = await extractText(new Uint8Array(bytes), { mergePages: true });
    const text = Array.isArray(result.text) ? result.text.join("\n\n") : String(result.text ?? "");
    return text.trim();
  },
};

const builtinDocxParser: HostAttachmentParser = {
  id: "builtin-docx",
  label: "Word 文档 (mammoth)",
  supports(fileName, mimeType) {
    return (
      mimeType === "application/vnd.openxmlformats-officedocument.wordprocessingml.document" ||
      getLowerExt(fileName) === ".docx"
    );
  },
  async extractText(_filePath, bytes) {
    const res = await mammoth.extractRawText({ buffer: Buffer.from(bytes) });
    return (res.value ?? "").trim();
  },
};

function toPublicHandle(record: StagedAttachmentRecord): ChatFileAttachment {
  return {
    id: record.id,
    name: record.name,
    size: record.size,
    mimeType: record.mimeType,
    extractedChars: record.extractedChars,
    previewText: record.previewText,
  };
}

/**
 * Host attachment storage primitive + pluggable document parser registry.
 *
 * - Writes real uploaded files to `~/.jinn/blobs/attachments/`
 * - Exposes ONLY opaque handle metadata (`ChatFileAttachment`, zero paths) to the renderer
 * - Resolves `attachmentIds` strictly inside `getAttachmentsDir()` on the main process
 * - Rejects extension parsers attempting to claim reserved `builtin-` IDs
 */
export class AttachmentService {
  private readonly attachmentsDir: string;
  /**
   * Where "open outside Jinn" copies go. It must be a root the Seatbelt profile denies writes to (the
   * app's user-data dir is): a sandboxed command must not be able to prepare or replace what another
   * app is later handed.
   */
  private readonly openCopiesDir: string;
  private readonly builtinParsers: readonly HostAttachmentParser[] = [
    builtinPdfParser,
    builtinDocxParser,
    builtinTextParser,
  ];
  private readonly extensionParsers = new Map<string, HostAttachmentParser>();
  private readonly parserOwners = new Map<string, string>();

  constructor(blobsDir: string, openCopiesDir: string) {
    this.attachmentsDir = join(blobsDir, "attachments");
    this.openCopiesDir = openCopiesDir;
  }

  getAttachmentsDir(): string {
    return this.attachmentsDir;
  }

  registerParser(parser: HostAttachmentParser, ownerExtensionId?: string): void {
    const id = parser.id.trim();
    if (!id) throw new Error("Attachment parser requires a non-empty id.");
    if (id.startsWith("builtin-")) {
      throw new Error(`扩展解析器不能使用保留前缀 "builtin-"（收到：${id}）。`);
    }
    const owner = ownerExtensionId?.trim();
    const priorOwner = this.parserOwners.get(id);
    if (this.extensionParsers.has(id) && priorOwner && owner && priorOwner !== owner) {
      throw new Error(`附件解析器「${id}」已由扩展「${priorOwner}」注册，扩展「${owner}」不能覆盖它。`);
    }
    this.extensionParsers.set(id, parser);
    if (owner) this.parserOwners.set(id, owner);
  }

  unregisterParser(parserId: string, ownerExtensionId?: string): void {
    const owner = ownerExtensionId?.trim();
    const priorOwner = this.parserOwners.get(parserId);
    if (owner && priorOwner && priorOwner !== owner) {
      throw new Error(`附件解析器「${parserId}」属于扩展「${priorOwner}」，扩展「${owner}」不能注销它。`);
    }
    this.extensionParsers.delete(parserId);
    this.parserOwners.delete(parserId);
  }

  clearExtensionParsers(): void {
    this.extensionParsers.clear();
    this.parserOwners.clear();
  }

  private findParser(fileName: string, mimeType: string): HostAttachmentParser | null {
    for (const parser of this.extensionParsers.values()) {
      if (parser.supports(fileName, mimeType)) return parser;
    }
    for (const parser of this.builtinParsers) {
      if (parser.supports(fileName, mimeType)) return parser;
    }
    return null;
  }

  private getMetaPath(id: string): string {
    return join(this.attachmentsDir, `${id}.meta.json`);
  }

  async stageAttachment(input: {
    readonly fileName: string;
    readonly mimeType: string;
    readonly dataBase64: string;
  }): Promise<ChatFileAttachment> {
    const rawName = basename(input.fileName.trim() || "document");
    const safeName = rawName.replace(/[^a-zA-Z0-9._\u4e00-\u9fa5-]/g, "_") || "document";
    const bytes = Buffer.from(input.dataBase64, "base64");

    if (bytes.length === 0) {
      throw new Error(`文件「${rawName}」内容为空，未上传；请检查原文件后重试。`);
    }
    if (bytes.length > MAX_ATTACHMENT_BYTES) {
      throw new Error(
        `文件「${rawName}」超过 15MB 上限，暂不支持直接上传；请压缩或绑定所在目录后按需读取，原文件未受影响。`,
      );
    }

    const parser = this.findParser(rawName, input.mimeType || "");

    mkdirSync(this.attachmentsDir, { recursive: true });
    const id = newId("att");
    const blobPath = join(this.attachmentsDir, `${id}-${safeName}`);
    const extractedTextPath = `${blobPath}.txt`;
    writeFileSync(blobPath, bytes, { flag: "wx", mode: 0o600 });

    // Storage is independent from parsing: unknown, image and binary formats remain valid attachments.
    // Extraction is a derived convenience; a parser failure must never discard the user's original bytes.
    let extracted = "";
    if (parser) {
      try {
        extracted = normalizeCjkRadicals((await parser.extractText(blobPath, bytes)).trim());
      } catch (error) {
        if (parser.isFatalError?.(error)) {
          try { unlinkSync(blobPath); } catch { /* best-effort cleanup of a rejected staged upload */ }
          throw error;
        }
        extracted = "";
      }
    }
    if (extracted) writeFileSync(extractedTextPath, extracted, { encoding: "utf8", mode: 0o600 });
    const record: StagedAttachmentRecord = {
      id,
      name: rawName,
      size: bytes.length,
      mimeType: input.mimeType || "application/octet-stream",
      blobPath,
      extractedTextPath,
      extractedChars: extracted.length,
      previewText: extracted.slice(0, PREVIEW_MAX_CHARS),
    };
    writeFileSync(this.getMetaPath(id), JSON.stringify(record), "utf8");
    return toPublicHandle(record);
  }

  /**
   * Resolves a renderer-provided attachment ID strictly within `getAttachmentsDir()`.
   * Rejects malformed IDs, missing metadata, or any path escaping the attachments directory.
   */
  resolveAttachmentById(id: string): StagedAttachmentRecord {
    if (typeof id !== "string" || !ATTACHMENT_ID_PATTERN.test(id)) {
      throw new Error(`无效的附件标识（${String(id).slice(0, 40)}）。请重新选择文件上传；本机文件未受影响。`);
    }
    const metaPath = this.getMetaPath(id);
    if (!existsSync(metaPath)) {
      throw new Error(`附件 ${id} 已过期或不存在。请重新上传该文件；本机文件未受影响。`);
    }
    const parsed = JSON.parse(readFileSync(metaPath, "utf8")) as Partial<StagedAttachmentRecord>;
    if (
      typeof parsed.blobPath !== "string" ||
      typeof parsed.extractedTextPath !== "string" ||
      typeof parsed.name !== "string"
    ) {
      throw new Error(`附件 ${id} 元数据损坏。请重新上传该文件；本机文件未受影响。`);
    }

    const attDir = canonicalizeToolPath(this.attachmentsDir);
    const canonicalBlob = canonicalizeToolPath(parsed.blobPath);
    const canonicalText = canonicalizeToolPath(parsed.extractedTextPath);
    if (
      !isPathInsideWorkspaces(canonicalBlob, [attDir]) ||
      !isPathInsideWorkspaces(canonicalText, [attDir])
    ) {
      throw new Error(`已阻止越界附件路径（${id}）。请重新上传文件；本机文件未受影响。`);
    }

    return {
      id,
      name: parsed.name,
      size: typeof parsed.size === "number" ? parsed.size : 0,
      mimeType: typeof parsed.mimeType === "string" ? parsed.mimeType : "application/octet-stream",
      blobPath: canonicalBlob,
      extractedTextPath: canonicalText,
      extractedChars: typeof parsed.extractedChars === "number" ? parsed.extractedChars : 0,
      previewText: typeof parsed.previewText === "string" ? parsed.previewText : "",
    };
  }

  resolveAttachmentIds(ids: readonly string[] | undefined): readonly StagedAttachmentRecord[] {
    if (!ids || ids.length === 0) return [];
    return ids.map((id) => this.resolveAttachmentById(id));
  }

  /**
   * What the user can read in-app: the file itself for text/code, the extraction for PDF / DOCX.
   * Returns the head only — the full text stays on disk.
   */
  readAttachmentText(id: string, maxChars: number = RESOURCE_PREVIEW_MAX_CHARS): ChatResourceText {
    const record = this.resolveAttachmentById(id);
    const fromOriginal = builtinTextParser.supports(record.name, record.mimeType);
    let full: string;
    try {
      if (!fromOriginal && record.extractedChars === 0) {
        throw new Error("该附件尚无可读取的文本解析结果。");
      }
      full = readFileSync(fromOriginal ? record.blobPath : record.extractedTextPath, "utf8");
    } catch {
      throw new Error(`附件「${record.name}」没有可读取的文本内容或解析结果已丢失。原始附件仍然保留。`);
    }
    return {
      name: record.name,
      mimeType: record.mimeType,
      source: fromOriginal ? "original" : "extracted",
      text: full.slice(0, maxChars),
      totalChars: full.length,
      truncated: full.length > maxChars,
    };
  }

  /** Internal host-only byte access for an explicitly Owner-selected Partner dispatch reference. */
  readAttachmentBytes(id: string): { readonly name: string; readonly mimeType: string; readonly size: number; readonly bytes: Buffer } {
    const record = this.resolveAttachmentById(id);
    const bytes = readFileSync(record.blobPath);
    if (bytes.length !== record.size) throw new Error(`附件「${record.name}」的存储大小与元数据不一致。`);
    return { name: record.name, mimeType: record.mimeType, size: record.size, bytes };
  }

  /** Reads image bytes only at an explicit model/preview boundary; the public handle never contains bytes or paths. */
  readImageAttachment(id: string): ChatImageAttachment {
    const record = this.resolveAttachmentById(id);
    const bytes = readFileSync(record.blobPath);
    const mimeType = record.mimeType.toLowerCase();
    const validSignature =
      (mimeType === "image/png" && bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) ||
      (mimeType === "image/jpeg" && bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) ||
      (mimeType === "image/gif" && (bytes.subarray(0, 6).toString("ascii") === "GIF87a" || bytes.subarray(0, 6).toString("ascii") === "GIF89a")) ||
      (mimeType === "image/webp" && bytes.length >= 12 && bytes.subarray(0, 4).toString("ascii") === "RIFF" && bytes.subarray(8, 12).toString("ascii") === "WEBP");
    if (!validSignature) throw new Error(`附件「${record.name}」不是受支持的有效图片格式。`);
    return { dataBase64: bytes.toString("base64"), mimeType, name: record.name };
  }

  /** Controlled preview payload. Call only for a visible image preview, never during history loading. */
  readImagePreview(id: string): string {
    const image = this.readImageAttachment(id);
    return `data:${image.mimeType};base64,${image.dataBase64}`;
  }

  /**
   * A fresh disposable copy that keeps the original file name, for opening outside Jinn. The stored
   * blob is never handed to another app: edits in that app cannot change what a conversation refers to.
   *
   * Each copy gets a new private directory under `openCopiesDir` and is written with `wx`, so nothing
   * prepared earlier — a symlink at the expected path, say — is ever followed or overwritten.
   */
  materializeOpenableCopy(id: string): string {
    const record = this.resolveAttachmentById(id);
    this.pruneOpenCopies();
    try {
      mkdirSync(this.openCopiesDir, { recursive: true, mode: 0o700 });
      const dir = mkdtempSync(join(this.openCopiesDir, "open-"));
      const file = join(dir, safeCopyName(record.name));
      writeFileSync(file, readFileSync(record.blobPath), { flag: "wx", mode: 0o600 });
      return file;
    } catch {
      throw new Error(`无法为「${record.name}」准备打开副本。请重新上传后再试；原文件未受影响。`);
    }
  }

  /**
   * Called right before a copy leaves Jinn. It must still be a regular file inside `openCopiesDir`:
   * anything else (a symlink swapped in meanwhile) is not opened.
   */
  assertOpenCopyIsRegularFile(path: string): void {
    const name = basename(path);
    const unsafe = (): Error =>
      new Error(`「${name}」的打开副本已不在原位或被替换，这次没有打开它。请重新点一次打开；原文件未受影响。`);
    const canonical = canonicalizeToolPath(path);
    if (!isPathInsideWorkspaces(canonical, [canonicalizeToolPath(this.openCopiesDir)])) throw unsafe();
    let stats: ReturnType<typeof lstatSync>;
    try {
      stats = lstatSync(path);
    } catch {
      throw unsafe();
    }
    if (!stats.isFile()) throw unsafe();
  }

  private pruneOpenCopies(): void {
    const cutoff = Date.now() - OPEN_COPY_MAX_AGE_MS;
    let entries: string[];
    try {
      entries = readdirSync(this.openCopiesDir);
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.startsWith("open-")) continue;
      const dir = join(this.openCopiesDir, entry);
      try {
        // `lstat`: a planted link is removed as a link, never followed into its target.
        if (lstatSync(dir).mtimeMs < cutoff) rmSync(dir, { recursive: true, force: true });
      } catch {
        // A copy in use right now is simply left for the next prune.
      }
    }
  }
}

function safeCopyName(name: string): string {
  const base = basename(name).replace(/[\\/]/g, "_").trim();
  return base && base !== "." && base !== ".." ? base : "document";
}
