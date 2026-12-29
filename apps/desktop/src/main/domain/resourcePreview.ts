import { closeSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { basename, extname } from "node:path";
import type { ResourcePreviewData } from "@shared/resourceIpc";

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_TEXT_BYTES = 256 * 1024;
const MAX_TEXT_CHARS = 120_000;

const IMAGE_MIME_BY_EXT: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".bmp": "image/bmp",
  ".ico": "image/x-icon",
};

const BINARY_EXTENSIONS: ReadonlySet<string> = new Set([
  ".pdf", ".zip", ".gz", ".tar", ".tgz", ".7z", ".rar", ".dmg", ".pkg",
  ".docx", ".xlsx", ".pptx", ".doc", ".xls", ".ppt", ".pages", ".numbers", ".key",
  ".mp3", ".wav", ".m4a", ".mp4", ".mov", ".avi", ".mkv", ".webm",
  ".sqlite", ".sqlite3", ".db", ".wasm", ".bin", ".exe", ".dll", ".dylib", ".so", ".a",
  ".woff", ".woff2", ".ttf", ".otf", ".eot",
]);

const LANGUAGE_BY_EXT: Readonly<Record<string, string>> = {
  ".md": "markdown",
  ".mdx": "markdown",
  ".ts": "typescript",
  ".tsx": "tsx",
  ".js": "javascript",
  ".jsx": "jsx",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".py": "python",
  ".json": "json",
  ".jsonl": "json",
  ".sh": "bash",
  ".bash": "bash",
  ".zsh": "bash",
  ".html": "html",
  ".htm": "html",
  ".css": "css",
  ".scss": "scss",
  ".sql": "sql",
  ".yml": "yaml",
  ".yaml": "yaml",
  ".toml": "toml",
  ".xml": "xml",
  ".go": "go",
  ".rs": "rust",
  ".swift": "swift",
  ".php": "php",
  ".rb": "ruby",
  ".java": "java",
  ".c": "c",
  ".cpp": "cpp",
  ".h": "c",
  ".csv": "csv",
  ".txt": "text",
  ".log": "text",
  ".env": "text",
};

function hasNullByte(buf: Buffer): boolean {
  const sample = Math.min(buf.length, 4096);
  for (let i = 0; i < sample; i += 1) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function readHeadBytes(filePath: string, maxBytes: number): Buffer {
  const fd = openSync(filePath, "r");
  try {
    const buffer = Buffer.allocUnsafe(maxBytes);
    const bytesRead = readSync(fd, buffer, 0, maxBytes, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    closeSync(fd);
  }
}

/**
 * Reads a bounded in-app preview for a verified local file path (images as data URLs,
 * text/code as UTF-8 up to 256 KiB / 120k chars, directories and binaries as external-only).
 */
export function readFilePreview(filePath: string): ResourcePreviewData {
  const name = basename(filePath) || filePath;
  const info = statSync(filePath);
  if (info.isDirectory()) {
    return { kind: "external_only", name, path: filePath, reason: "这是一个文件夹，请在 Finder 或外部应用中打开。" };
  }

  const ext = extname(filePath).toLowerCase();
  const imageMime = IMAGE_MIME_BY_EXT[ext];
  if (imageMime) {
    if (info.size > MAX_IMAGE_BYTES) {
      return { kind: "external_only", name, path: filePath, reason: "图片体积超过 10 MB，请用默认应用查看。" };
    }
    const raw = readFileSync(filePath);
    return {
      kind: "image",
      name,
      path: filePath,
      mimeType: imageMime,
      dataUrl: `data:${imageMime};base64,${raw.toString("base64")}`,
    };
  }

  if (BINARY_EXTENSIONS.has(ext)) {
    return { kind: "external_only", name, path: filePath, reason: `暂不支持在应用内直接预览 ${ext} 文件，请用默认应用打开。` };
  }

  const bytesToRead = Math.min(info.size, MAX_TEXT_BYTES + 1);
  const slice = bytesToRead > 0 ? readHeadBytes(filePath, bytesToRead) : Buffer.alloc(0);
  if (hasNullByte(slice)) {
    return { kind: "external_only", name, path: filePath, reason: "这是一个二进制文件，请用默认应用打开。" };
  }

  const truncatedByBytes = info.size > MAX_TEXT_BYTES;
  const fullDecoded = slice.subarray(0, Math.min(slice.length, MAX_TEXT_BYTES)).toString("utf8");
  const truncated = truncatedByBytes || fullDecoded.length > MAX_TEXT_CHARS;
  const text = fullDecoded.length > MAX_TEXT_CHARS ? fullDecoded.slice(0, MAX_TEXT_CHARS) : fullDecoded;

  return {
    kind: "text",
    name,
    path: filePath,
    language: LANGUAGE_BY_EXT[ext] ?? null,
    text,
    truncated,
    totalChars: truncatedByBytes ? Math.max(text.length, info.size) : fullDecoded.length,
  };
}
