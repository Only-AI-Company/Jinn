import { inflateRawSync } from "node:zlib";

const EOCD_SIGNATURE = 0x06054b50;
const CD_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;
const MAX_ENTRY_UNCOMPRESSED_BYTES = 16 * 1024 * 1024;
const MAX_TOTAL_UNCOMPRESSED_BYTES = 48 * 1024 * 1024;

export class UnsafeArchivePathError extends Error {
  constructor(entryName: string) {
    super(`检测到不安全的归档条目路径（${entryName.slice(0, 60)}），已拒绝解析。`);
    this.name = "UnsafeArchivePathError";
  }
}

function isSafeArchivePath(entryName: string): boolean {
  if (!entryName || entryName.startsWith("/") || entryName.includes("\\") || entryName.includes("\0")) {
    return false;
  }
  const segments = entryName.split("/");
  return !segments.some((seg) => seg === "..");
}

function findEocdOffset(buf: Buffer): number {
  const minOffset = Math.max(0, buf.length - 65_557);
  for (let i = buf.length - 22; i >= minOffset; i -= 1) {
    if (buf.readUInt32LE(i) !== EOCD_SIGNATURE) continue;
    const commentLen = buf.readUInt16LE(i + 20);
    if (i + 22 + commentLen === buf.length) return i;
  }
  return -1;
}

export interface OoxmlZipLimits {
  readonly maxEntryBytes?: number;
  readonly maxTotalBytes?: number;
  readonly signal?: AbortSignal;
}

/**
 * Bounded, zero-dependency OOXML ZIP reader using Node's built-in `node:zlib`.
 * Enforces entry path safety, rejects encrypted archives, honors AbortSignal, and caps ACTUAL
 * inflated bytes (never trusting archive-declared uncompressedSize) against ZIP bombs.
 */
export function readOoxmlZipEntries(
  bytes: Uint8Array,
  limits: OoxmlZipLimits = {},
): ReadonlyMap<string, Buffer> {
  limits.signal?.throwIfAborted();
  const maxEntryBytes = limits.maxEntryBytes ?? MAX_ENTRY_UNCOMPRESSED_BYTES;
  const maxTotalBytes = limits.maxTotalBytes ?? MAX_TOTAL_UNCOMPRESSED_BYTES;
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (buf.length < 22 || buf.readUInt32LE(0) !== LOCAL_SIGNATURE) {
    throw new Error("文件不是有效的 Office Open XML (ZIP) 压缩归档。");
  }
  const eocdOffset = findEocdOffset(buf);
  if (eocdOffset < 0) {
    throw new Error("Office 文档目录结构损坏（缺少 EOCD 记录）。");
  }

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const centralDirSize = buf.readUInt32LE(eocdOffset + 12);
  const centralDirOffset = buf.readUInt32LE(eocdOffset + 16);
  if (centralDirOffset + centralDirSize > buf.length) {
    throw new Error("Office 文档中央目录越界或已截断。");
  }

  const entries = new Map<string, Buffer>();
  let cursor = centralDirOffset;
  let totalInflated = 0;

  for (let i = 0; i < totalEntries; i += 1) {
    limits.signal?.throwIfAborted();
    if (cursor + 46 > buf.length || buf.readUInt32LE(cursor) !== CD_SIGNATURE) {
      throw new Error("Office 文档中央目录条目损坏。");
    }
    const flags = buf.readUInt16LE(cursor + 8);
    if ((flags & 0x1) !== 0) {
      throw new Error("暂不支持解析已加密的 Office 文档，请先解除密码保护后重试。");
    }
    const method = buf.readUInt16LE(cursor + 10);
    const compressedSize = buf.readUInt32LE(cursor + 20);
    const uncompressedSize = buf.readUInt32LE(cursor + 24);
    const fileNameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const localHeaderOffset = buf.readUInt32LE(cursor + 42);

    const headerEnd = cursor + 46 + fileNameLen + extraLen + commentLen;
    if (headerEnd > buf.length) {
      throw new Error("Office 文档条目头越界。");
    }
    const name = buf.subarray(cursor + 46, cursor + 46 + fileNameLen).toString("utf8");
    cursor = headerEnd;

    if (name.endsWith("/")) continue;
    if (!isSafeArchivePath(name)) {
      throw new UnsafeArchivePathError(name);
    }
    if (uncompressedSize > maxEntryBytes) {
      throw new Error(`Office 内部条目「${name}」解压后超过 ${Math.round(maxEntryBytes / (1024 * 1024))}MB 安全上限。`);
    }

    if (localHeaderOffset + 30 > buf.length || buf.readUInt32LE(localHeaderOffset) !== LOCAL_SIGNATURE) {
      throw new Error(`Office 文档本地文件头损坏（${name}）。`);
    }
    const localNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > buf.length) {
      throw new Error(`Office 文档条目数据截断（${name}）。`);
    }

    const remainingTotal = maxTotalBytes - totalInflated;
    const entryBudget = Math.min(maxEntryBytes, remainingTotal);
    const compressed = buf.subarray(dataStart, dataEnd);
    let inflated: Buffer;
    if (method === 0) {
      if (compressed.length > entryBudget) {
        throw new Error("Office 文档实际解压大小超过安全上限，已中止解析。");
      }
      inflated = Buffer.from(compressed);
    } else if (method === 8) {
      try {
        inflated = inflateRawSync(compressed, { maxOutputLength: Math.max(0, entryBudget) });
      } catch (error) {
        const code = (error as { code?: unknown } | null)?.code;
        if (code === "ERR_BUFFER_TOO_LARGE" || error instanceof RangeError) {
          throw new Error(`Office 文档实际解压大小超过安全上限（条目：${name}），已中止解析。`);
        }
        throw error;
      }
    } else {
      throw new Error(`不支持的 Office 归档压缩算法（method=${method}）。`);
    }

    totalInflated += inflated.length;
    if (totalInflated > maxTotalBytes) {
      throw new Error("Office 文档实际解压总大小超过安全上限，已中止解析。");
    }
    entries.set(name, inflated);
  }

  return entries;
}

const NAMED_XML_ENTITIES: Readonly<Record<string, string>> = {
  quot: "\"",
  apos: "'",
  lt: "<",
  gt: ">",
  amp: "&",
};

/** Single-pass XML entity decoder safe against double-unescaping and out-of-range code points. */
export function decodeXmlEntities(text: string): string {
  return text.replace(/&(?:#x([0-9a-fA-F]+)|#(\d+)|(quot|apos|lt|gt|amp));/g, (match, hex?: string, dec?: string, named?: string) => {
    if (named !== undefined) return NAMED_XML_ENTITIES[named] ?? match;
    const code = hex !== undefined ? Number.parseInt(hex, 16) : Number.parseInt(dec ?? "", 10);
    if (!Number.isInteger(code) || code < 0 || code > 0x10ffff) return "";
    return String.fromCodePoint(code);
  });
}
