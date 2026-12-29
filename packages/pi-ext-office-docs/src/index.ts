import { statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, extname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  getJinnHostBridge,
  headOf,
  overTextBudget,
  TOOL_TEXT_BUDGET_BYTES,
  utf8Bytes,
  wrapUntrustedExternalData,
  type HostAttachmentParser,
} from "../../host-sdk/src/index";
import { extractDocxMarkdown } from "./docxParser";
import { extractPdfText } from "./pdfParser";
import { extractPptxMarkdown } from "./pptxParser";
import { extractXlsxMarkdown } from "./xlsxParser";import { UnsafeArchivePathError } from "./zipReader";

const MAX_OFFICE_FILE_BYTES = 30 * 1024 * 1024;
const DEFAULT_MAX_CHARS = 16_000;
const MAX_CHARS_LIMIT = 20_000;
/** Leave headroom for untrusted-data envelope and pagination footer within the 24KB tool budget. */
const SAFE_PAGE_BUDGET_BYTES = TOOL_TEXT_BUDGET_BYTES - 768;

export const SUPPORTED_OFFICE_EXTENSIONS: ReadonlySet<string> = new Set([".pdf", ".docx", ".xlsx", ".xlsm", ".pptx", ".ppsx"]);
const SUPPORTED_EXTENSIONS = SUPPORTED_OFFICE_EXTENSIONS;

export function isSupportedOfficeExtension(ext: string): boolean {
  return SUPPORTED_OFFICE_EXTENSIONS.has(ext.toLowerCase());
}

const XLSX_MIMES = new Set([
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.ms-excel.sheet.macroenabled.12",
]);

const PPTX_MIMES = new Set([
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  "application/vnd.openxmlformats-officedocument.presentationml.slideshow",
]);

export const officeXlsxParser: HostAttachmentParser = {
  id: "office-xlsx",
  label: "Excel 表格 (.xlsx / .xlsm)",
  supports(fileName, mimeType) {
    const ext = extname(fileName).toLowerCase();
    return ext === ".xlsx" || ext === ".xlsm" || XLSX_MIMES.has(mimeType.toLowerCase());
  },
  async extractText(_filePath, bytes) {
    return extractXlsxMarkdown(bytes);
  },
  isFatalError(error) {
    return error instanceof UnsafeArchivePathError;
  },
};

export const officePptxParser: HostAttachmentParser = {
  id: "office-pptx",
  label: "PowerPoint 演示文稿 (.pptx / .ppsx)",
  supports(fileName, mimeType) {
    const ext = extname(fileName).toLowerCase();
    return ext === ".pptx" || ext === ".ppsx" || PPTX_MIMES.has(mimeType.toLowerCase());
  },
  async extractText(_filePath, bytes) {
    return extractPptxMarkdown(bytes);
  },
  isFatalError(error) {
    return error instanceof UnsafeArchivePathError;
  },
};

function resolveDocumentPath(rawPath: string, cwd: string): string {
  const cleaned = rawPath.trim().replace(/^@(?=\.|\/|~)/u, "");
  if (/^file:\/\//i.test(cleaned)) {
    try {
      return resolve(fileURLToPath(cleaned));
    } catch {
      // Fall through to normal path resolution if URI is malformed.
    }
  }
  if (cleaned === "~" || cleaned.startsWith("~/")) {
    return resolve(homedir(), cleaned.slice(2));
  }
  return isAbsolute(cleaned) ? resolve(cleaned) : resolve(cwd, cleaned);
}

/** Extracts full readable text/Markdown from a local `.pdf`, `.docx`, `.xlsx/.xlsm`, or `.pptx/.ppsx` file. */
export async function extractOfficeDocumentText(
  filePath: string,
  preloadedBytes?: Uint8Array,
  signal?: AbortSignal,
): Promise<string> {
  signal?.throwIfAborted();
  const ext = extname(filePath).toLowerCase();
  if (!SUPPORTED_EXTENSIONS.has(ext)) {
    throw new Error(
      `office_read_document 暂不支持「${ext || "无扩展名"}」格式（支持：.pdf、.docx、.xlsx、.xlsm、.pptx、.ppsx）。文本文件请直接用 read 读取。`,
    );
  }
  const bytes = preloadedBytes ?? (await readFile(filePath, { signal }));
  signal?.throwIfAborted();
  if (bytes.byteLength === 0) {
    throw new Error(`文件「${basename(filePath)}」内容为空，无法解析。`);
  }
  switch (ext) {
    case ".xlsx":
    case ".xlsm":
      return extractXlsxMarkdown(bytes, signal);
    case ".pptx":
    case ".ppsx":
      return extractPptxMarkdown(bytes, signal);
    case ".docx":
      return extractDocxMarkdown(bytes, signal);
    case ".pdf":
      return extractPdfText(bytes, signal);
    default:
      throw new Error(`不支持的文档格式：${ext}`);
  }
}

export interface OfficeDocumentReadResult {
  readonly filePath: string;
  readonly fileName: string;
  readonly totalChars: number;
  readonly offsetChars: number;
  readonly returnedChars: number;
  readonly nextOffsetChars: number | null;
  readonly text: string;
}

/** Reads and paginates a local office document within the 24KB tool output budget. */
export async function readOfficeDocument(
  rawPath: string,
  options: {
    readonly cwd?: string;
    readonly offsetChars?: number;
    readonly maxChars?: number;
    readonly signal?: AbortSignal;
  } = {},
): Promise<OfficeDocumentReadResult> {
  options.signal?.throwIfAborted();
  const cwd = options.cwd ?? process.cwd();
  const targetPath = resolveDocumentPath(rawPath, cwd);
  const ext = extname(targetPath).toLowerCase();
  if (!SUPPORTED_EXTENSIONS.has(ext)) {
    throw new Error(
      `office_read_document 仅支持 .pdf / .docx / .xlsx / .xlsm / .pptx / .ppsx 文件（收到：${basename(targetPath)}）。普通文本文件请用 read 读取。`,
    );
  }

  let stat: ReturnType<typeof statSync>;
  try {
    stat = statSync(targetPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "EACCES" || code === "EPERM") {
      throw new Error(`没有权限访问文档文件「${targetPath}」（${code}）。请检查文件权限或目录授权；原文件未受影响。`);
    }
    throw new Error(`找不到文档文件「${targetPath}」。请核对路径是否正确；原文件未受影响。`);
  }
  if (!stat.isFile()) {
    throw new Error(`目标路径「${targetPath}」不是普通文件，无法解析。`);
  }
  if (stat.size > MAX_OFFICE_FILE_BYTES) {
    throw new Error(`文档「${basename(targetPath)}」超过 30MB 解析上限，请拆小或用脚本按需提取。`);
  }

  const fullText = await extractOfficeDocumentText(targetPath, undefined, options.signal);
  const totalChars = fullText.length;
  const offsetChars = Math.max(0, Math.floor(options.offsetChars ?? 0));
  const maxChars = Math.max(500, Math.min(MAX_CHARS_LIMIT, Math.floor(options.maxChars ?? DEFAULT_MAX_CHARS)));

  if (offsetChars >= totalChars) {
    const emptyBody = `文档「${basename(targetPath)}」共 ${totalChars} 字符，当前偏移量 offsetChars=${offsetChars} 已超出末尾。`;
    return {
      filePath: targetPath,
      fileName: basename(targetPath),
      totalChars,
      offsetChars,
      returnedChars: 0,
      nextOffsetChars: null,
      text: wrapUntrustedExternalData(`office_doc:${basename(targetPath)}`, emptyBody),
    };
  }

  const displayName = headOf(basename(targetPath), 120);
  const sourceLabel = `office_doc:${displayName}`;
  const buildWrapped = (candidate: string): { readonly text: string; readonly nextOffsetChars: number | null } => {
    const next = offsetChars + candidate.length < totalChars ? offsetChars + candidate.length : null;
    const header = `文档：${displayName}（字符 ${offsetChars}–${offsetChars + candidate.length} / 共 ${totalChars} 字符）\n\n`;
    const footer =
      next !== null
        ? `\n\n[还有剩余内容：继续阅读请再次调用 office_read_document，传 offsetChars=${next}]`
        : "\n\n[已读完文档末尾]";
    return { text: wrapUntrustedExternalData(sourceLabel, `${header}${candidate}${footer}`), nextOffsetChars: next };
  };

  let slice = fullText.slice(offsetChars, offsetChars + maxChars);
  if (utf8Bytes(slice) > SAFE_PAGE_BUDGET_BYTES) {
    slice = headOf(slice, SAFE_PAGE_BUDGET_BYTES);
  }
  let built = buildWrapped(slice);
  while (overTextBudget(built.text) && slice.length > 1) {
    slice = headOf(slice, Math.max(1, Math.floor(utf8Bytes(slice) * 0.8)));
    built = buildWrapped(slice);
  }
  const returnedChars = slice.length;

  return {
    filePath: targetPath,
    fileName: basename(targetPath),
    totalChars,
    offsetChars,
    returnedChars,
    nextOffsetChars: built.nextOffsetChars,
    text: built.text,
  };
}

const officeNamespace = {
  name: "office",
  aliases: ["办公文档", "文档", "pdf", "docx", "xlsx", "pptx", "excel", "word"],
  description: "读取与解析本地办公文档（PDF / Word DOCX / Excel XLSX / PowerPoint PPTX）",
};

const officeReadDocumentTool = defineTool({
  name: "office_read_document",
  exposure: "deferred",
  namespace: officeNamespace,
  label: "读取办公文档",
  description:
    "Extract paginated text or Markdown tables from local PDF, Word, Excel, and PowerPoint files. Supports .pdf, .docx, .xlsx, .xlsm, .pptx, and .ppsx; parsing limits: xlsx stops at 400 rows per sheet, pptx at 120 slides, docx at 2000 blocks (larger files return a truncated preview and original counts). " +
    "Read-only; use this instead of text `read` whenever opening binary office files from disk, downloads, or email attachments.",
  annotations: { readOnlyHint: true, openWorldHint: false },
  parameters: Type.Object({
    path: Type.String({ description: "Absolute or relative path to a local .pdf, .docx, .xlsx, .xlsm, .pptx, or .ppsx file" }),
    offsetChars: Type.Optional(Type.Number({ minimum: 0, description: "Character offset to continue reading from (default 0)" })),
    maxChars: Type.Optional(
      Type.Number({ minimum: 500, maximum: MAX_CHARS_LIMIT, description: "Max characters per page (default 8000, max 10000)" }),
    ),
  }),
  async execute(_toolCallId, params, signal, _onUpdate, ctx) {
    try {
      const result = await readOfficeDocument(params.path, {
        cwd: ctx.cwd,
        offsetChars: params.offsetChars,
        maxChars: params.maxChars,
        signal,
      });
      return {
        content: [{ type: "text", text: result.text }],
        details: {
          ok: true,
          fileName: result.fileName,
          totalChars: result.totalChars,
          offsetChars: result.offsetChars,
          returnedChars: result.returnedChars,
          nextOffsetChars: result.nextOffsetChars,
        },
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        content: [{ type: "text", text: message }],
        isError: true,
        details: { ok: false },
      };
    }
  },
});

/**
 * Official Pi 1.8.0 plugin (`@jinn/pi-ext-office-docs`):
 * registers OOXML attachment parsers via HostBridge, provides the `office_read_document`
 * read-only model tool for PDF/DOCX/XLSX/PPTX files, and contributes commercial PDF/XLSX skills.
 */
export default function jinnOfficeDocsExtension(pi?: ExtensionAPI): void {
  const bridge = getJinnHostBridge();
  if (bridge) {
    bridge.attachments.registerParser(officeXlsxParser);
    bridge.attachments.registerParser(officePptxParser);
  }
  if (!pi) return;
  pi.registerTool(officeReadDocumentTool);
}
