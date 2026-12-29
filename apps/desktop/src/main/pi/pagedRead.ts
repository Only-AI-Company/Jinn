import { closeSync, openSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, extname, isAbsolute, resolve } from "node:path";
import { createReadToolDefinition, defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { headOf, READ_PAGE_LINES, TOOL_TEXT_BUDGET_BYTES, utf8Bytes } from "@jinn/host-sdk";

const IMAGE_EXTENSIONS = new Set([".jpg", ".jpeg", ".png", ".gif", ".webp", ".bmp"]);
const OFFICE_EXTENSIONS = new Set([".pdf", ".docx", ".xlsx", ".xlsm", ".pptx", ".ppsx"]);
const BINARY_EXTENSIONS = new Set([
  ".db", ".sqlite", ".sqlite3", ".sqlite-wal", ".sqlite-shm",
  ".pdf", ".docx", ".xlsx", ".xlsm", ".pptx", ".ppsx", ".doc", ".xls", ".ppt", ".pages", ".numbers", ".key",
  ".zip", ".gz", ".tar", ".tgz", ".7z", ".rar", ".dmg", ".pkg",
  ".mp3", ".wav", ".m4a", ".mp4", ".mov", ".avi", ".mkv", ".webm",
  ".wasm", ".bin", ".exe", ".dll", ".dylib", ".so", ".a",
  ".woff", ".woff2", ".ttf", ".otf", ".eot",
]);

function resolveReadTarget(rawPath: string, cwd: string): string {
  const cleaned = rawPath.trim().replace(/^@(?=\.|\/|~)/u, "");
  if (cleaned === "~" || cleaned.startsWith("~/")) return resolve(homedir(), cleaned.slice(2));
  return isAbsolute(cleaned) ? resolve(cleaned) : resolve(cwd, cleaned);
}

/** Detects binary or database files before Pi's text reader dumps NUL-filled pages into model context. */
export function detectBinaryReadRefusal(rawPath: string, cwd: string): string | null {
  const target = resolveReadTarget(rawPath, cwd);
  let info;
  try {
    info = statSync(target);
  } catch {
    return null;
  }
  if (!info.isFile()) return null;

  const ext = extname(target).toLowerCase();
  if (IMAGE_EXTENSIONS.has(ext)) return null;

  const name = basename(target);
  const isDb = ext === ".db" || ext === ".sqlite" || ext === ".sqlite3" || ext === ".sqlite-wal" || ext === ".sqlite-shm";
  if (isDb) {
    return `无法用 read 按文本读取 SQLite 数据库文件「${name}」（二进制格式）。不要分页强读乱码；请使用当前可用的 bash（sqlite3 / python3）执行只读查询。`;
  }
  if (OFFICE_EXTENSIONS.has(ext)) {
    return `无法用 read 按文本读取办公文档「${name}」（${ext}）。请改用 office_read_document 工具直接解析内容（若未启用办公文档扩展，可在「设置 → 插件」中启用办公文档扩展，或使用当前可用的脚本工具提取）。`;
  }
  if (BINARY_EXTENSIONS.has(ext)) {
    return `无法用 read 按文本读取二进制文件「${name}」（${ext}）。请改用对应解析工具，或使用当前可用的脚本工具提取所需信息。`;
  }

  if (info.size > 0) {
    let fd: number | null = null;
    try {
      fd = openSync(target, "r");
      const sampleLen = Math.min(info.size, 4096);
      const buf = Buffer.allocUnsafe(sampleLen);
      const bytesRead = readSync(fd, buf, 0, sampleLen, 0);
      for (let i = 0; i < bytesRead; i += 1) {
        if (buf[i] === 0) {
          return `无法用 read 按文本读取二进制文件「${name}」（检测到 NUL 二进制字节）。不要分页强读乱码，请改用合适的查询或解析工具。`;
        }
      }
    } catch {
      return null;
    } finally {
      if (fd !== null) closeSync(fd);
    }
  }
  return null;
}

/**
 * The session's read tool: Pi's read, paged within what one tool return may carry
 * (`TOOL_TEXT_BUDGET_BYTES`). Pi pages a file at 2,000 lines or 50KB; a page that large is over the
 * budget, so reading a file the host had just saved for being too large spilled it a second time.
 * A page here is 240 lines unless the model asks for another number, and smaller still when the
 * lines are long — a page is counted in lines, but what the model can take is counted in bytes.
 *
 * The definition is spread, not re-declared, so Pi's way of reading — line numbers, images, binary
 * files, the notice that says where the next page starts — is kept as it is. Pi's own numbers in
 * its description are replaced by these, so the model is told what the tool does.
 */
export function createPagedReadTool(cwd: string): ToolDefinition {
  const read = createReadToolDefinition(cwd);
  const textOf = (result: Awaited<ReturnType<typeof read.execute>>): string =>
    result.content
      .map((part) => (part.type === "text" ? part.text : ""))
      .join("\n");

  return defineTool({
    ...read,
    description: `读取文件内容（文本按页返回，每页不超过 ${Math.floor(TOOL_TEXT_BUDGET_BYTES / 1024)}KB，默认 ${READ_PAGE_LINES} 行；页尾会写明下一页从哪一行开始：用 offset 继续）。支持图片（jpg、png、gif、webp、bmp），图片作为附件返回。路径可以是相对或绝对路径。`,
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      const binaryRefusal = typeof params.path === "string" ? detectBinaryReadRefusal(params.path, cwd) : null;
      if (binaryRefusal) {
        throw new Error(binaryRefusal);
      }
      // The model's own number is kept when it is smaller; a larger page would only be cut back.
      let limit = params.limit === undefined ? READ_PAGE_LINES : Math.min(Math.max(1, Math.floor(params.limit)), READ_PAGE_LINES * 4);
      let result = await read.execute(toolCallId, { ...params, limit }, signal, onUpdate, ctx);
      // Leave room for Pi's continuation notice at the end of the page, and allow a couple of shrinks
      // when the earliest lines are longer than the average of the first attempt.
      const targetBytes = TOOL_TEXT_BUDGET_BYTES - 512;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const bytes = utf8Bytes(textOf(result));
        if (bytes <= TOOL_TEXT_BUDGET_BYTES || limit <= 1) break;
        const fewer = Math.min(limit - 1, Math.floor((limit * targetBytes) / bytes));
        if (fewer < 1) break;
        limit = fewer;
        result = await read.execute(toolCallId, { ...params, limit }, signal, onUpdate, ctx);
      }
      // Guarantee single-page output never exceeds TOOL_TEXT_BUDGET_BYTES (e.g. a single minified
      // JSON/CSV line > 24KB), preventing `pi-ext-safety` from spilling a `read` output into a blob.
      const finalText = textOf(result);
      if (utf8Bytes(finalText) > TOOL_TEXT_BUDGET_BYTES) {
        const notice = "\n\n[单行内容超过单页预算，已按字节截断以避免二次溢写；如需提取字段请改用 bash 搭配 jq/python3/cut 按需切分。]";
        const maxBodyBytes = Math.max(512, TOOL_TEXT_BUDGET_BYTES - utf8Bytes(notice) - 32);
        const clipped = `${headOf(finalText, maxBodyBytes)}${notice}`;
        const nonTextParts = result.content.filter((part) => part.type !== "text");
        return { ...result, content: [{ type: "text" as const, text: clipped }, ...nonTextParts] };
      }
      return result;
    },
  });
}
