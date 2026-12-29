import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { homedir } from "node:os";
import { createHash } from "node:crypto";
import { parseDocument } from "yaml";
import { checkReadPathPolicy, checkWritePathPolicy } from "../safety/pathPolicy";
import { REDACTED_PLACEHOLDER_PATTERN, redactLikelySecrets } from "../storage/redaction";
import { writeTextFileAtomic } from "../storage/atomicJsonStore";
import {
  extractOfficeDocumentText,
  isSupportedOfficeExtension,
} from "../../../../../packages/pi-ext-office-docs/src/index";

const MAX_FILES = 2000;
const MAX_ENTRIES = 20000;
const MAX_TEXT_BYTES = 512 * 1024;
const MAX_OFFICE_BYTES = 30 * 1024 * 1024;
const MAX_IMPORT_BYTES = 30 * 1024 * 1024;
const SNIFF_BYTES = 2048;

export type KnowledgeFormat = "markdown" | "text" | "config" | "code" | "office" | "pdf" | "binary";
export type KnowledgeParseStatus = "indexed" | "on_demand" | "unsupported";

export interface KnowledgeDocument {
  readonly path: string;
  readonly title: string;
  readonly ref: string;
  readonly sizeBytes: number;
  readonly mtimeMs: number;
  readonly format: KnowledgeFormat;
  readonly parseStatus: KnowledgeParseStatus;
}

const MARKDOWN_EXTS = new Set([".md", ".markdown", ".mdx"]);
const TEXT_EXTS = new Set([".txt", ".log", ".csv", ".tsv", ".rst", ".adoc", ".org"]);
const CONFIG_EXTS = new Set([
  ".json",
  ".jsonc",
  ".yaml",
  ".yml",
  ".toml",
  ".ini",
  ".conf",
  ".cfg",
  ".stoverride",
  ".xml",
  ".plist",
  ".properties",
  ".rules",
  ".list",
]);
const CODE_EXTS = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".py",
  ".go",
  ".rs",
  ".sh",
  ".zsh",
  ".bash",
  ".sql",
  ".html",
  ".htm",
  ".css",
  ".scss",
  ".swift",
  ".java",
  ".kt",
  ".c",
  ".h",
  ".cpp",
  ".rb",
  ".php",
]);
const KNOWN_BINARY_EXTS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".ico",
  ".icns",
  ".bmp",
  ".tiff",
  ".mp3",
  ".mp4",
  ".mov",
  ".avi",
  ".mkv",
  ".wav",
  ".flac",
  ".zip",
  ".tar",
  ".gz",
  ".tgz",
  ".bz2",
  ".xz",
  ".7z",
  ".rar",
  ".dmg",
  ".pkg",
  ".exe",
  ".dll",
  ".so",
  ".dylib",
  ".wasm",
  ".sqlite",
  ".db",
  ".eidos",
  ".ttf",
  ".otf",
  ".woff",
  ".woff2",
]);

function sniffLooksUtf8Text(filePath: string, sizeBytes: number): boolean {
  if (sizeBytes === 0) return true;
  let fd: number | null = null;
  try {
    fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const len = Math.min(sizeBytes, SNIFF_BYTES);
    const buf = Buffer.alloc(len);
    const read = readSync(fd, buf, 0, len, 0);
    const slice = buf.subarray(0, read);
    if (slice.includes(0)) return false;
    // Trim up to 3 trailing bytes if we sliced mid-codepoint on a multi-byte UTF-8 sequence.
    let end = slice.length;
    if (sizeBytes > SNIFF_BYTES) {
      while (end > 0 && end > slice.length - 4 && (slice[end - 1]! & 0xc0) === 0x80) end -= 1;
      if (end > 0 && end > slice.length - 4 && (slice[end - 1]! & 0x80) !== 0) end -= 1;
    }
    new TextDecoder("utf-8", { fatal: true }).decode(slice.subarray(0, end));
    return true;
  } catch {
    return false;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

/** Stage 2: Format detection & parse capability classification. */
export function detectKnowledgeFormat(
  filePath: string,
  sizeBytes: number,
): { readonly format: KnowledgeFormat; readonly parseStatus: KnowledgeParseStatus } {
  const ext = extname(filePath).toLowerCase();
  if (MARKDOWN_EXTS.has(ext)) {
    return { format: "markdown", parseStatus: sizeBytes <= MAX_TEXT_BYTES ? "indexed" : "on_demand" };
  }
  if (TEXT_EXTS.has(ext)) {
    return { format: "text", parseStatus: sizeBytes <= MAX_TEXT_BYTES ? "indexed" : "on_demand" };
  }
  if (CONFIG_EXTS.has(ext)) {
    return { format: "config", parseStatus: sizeBytes <= MAX_TEXT_BYTES ? "indexed" : "on_demand" };
  }
  if (CODE_EXTS.has(ext)) {
    return { format: "code", parseStatus: sizeBytes <= MAX_TEXT_BYTES ? "indexed" : "on_demand" };
  }
  if (ext === ".pdf") {
    return { format: "pdf", parseStatus: sizeBytes <= MAX_OFFICE_BYTES ? "indexed" : "unsupported" };
  }
  if (isSupportedOfficeExtension(ext)) {
    return { format: "office", parseStatus: sizeBytes <= MAX_OFFICE_BYTES ? "indexed" : "unsupported" };
  }
  if (KNOWN_BINARY_EXTS.has(ext)) {
    return { format: "binary", parseStatus: "unsupported" };
  }
  if (sniffLooksUtf8Text(filePath, sizeBytes)) {
    return { format: "text", parseStatus: sizeBytes <= MAX_TEXT_BYTES ? "indexed" : "on_demand" };
  }
  return { format: "binary", parseStatus: "unsupported" };
}

export function configuredKnowledgeRoots(roots: readonly string[] | undefined): readonly string[] {
  return Array.isArray(roots)
    ? [...new Set(roots.filter((root): root is string => typeof root === "string" && isAbsolute(root) && !/[\u0000-\u001f]/u.test(root)))].slice(0, 16)
    : [];
}

function resolveValidRoots(roots: readonly string[] | undefined): {
  readonly valid: readonly { readonly raw: string; readonly abs: string; readonly canonical: string }[];
  readonly unavailable: readonly string[];
} {
  const configured = configuredKnowledgeRoots(roots);
  const valid: { readonly raw: string; readonly abs: string; readonly canonical: string }[] = [];
  const unavailable: string[] = [];
  let homeReal: string | null = null;
  try {
    homeReal = realpathSync(homedir());
  } catch {
    homeReal = null;
  }
  for (const root of configured) {
    try {
      const abs = resolve(root);
      const canonical = realpathSync(abs);
      if (homeReal) {
        const towardHome = relative(canonical, homeReal);
        if (!towardHome.startsWith("..") && !isAbsolute(towardHome)) {
          unavailable.push(root);
          continue;
        }
      }
      if (!lstatSync(abs).isDirectory() || !checkReadPathPolicy(abs).allowed) {
        unavailable.push(root);
        continue;
      }
      valid.push({ raw: root, abs, canonical });
    } catch {
      unavailable.push(root);
    }
  }
  return { valid, unavailable };
}

/**
 * Stage 1: Explicit, owner-selected knowledge roots inventory.
 * Registers all policy-allowed regular files (regardless of extension) with detected format and parseStatus.
 */
export function scanKnowledge(roots: readonly string[] | undefined) {
  const configured = configuredKnowledgeRoots(roots);
  const { valid, unavailable } = resolveValidRoots(roots);
  const docs = new Map<string, KnowledgeDocument>();
  let omitted = 0;
  let visited = 0;
  let truncated = false;

  for (const root of valid) {
    const walk = (dir: string, depth: number): void => {
      if (depth > 12 || visited >= MAX_ENTRIES || docs.size >= MAX_FILES) {
        truncated = true;
        return;
      }
      for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (++visited > MAX_ENTRIES || docs.size >= MAX_FILES) {
          truncated = true;
          break;
        }
        if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
        if (entry.isSymbolicLink()) {
          omitted++;
          continue;
        }
        const filePath = join(dir, entry.name);
        if (!checkReadPathPolicy(filePath).allowed) {
          omitted++;
          continue;
        }
        try {
          if (entry.isDirectory()) {
            walk(filePath, depth + 1);
            continue;
          }
          if (!entry.isFile()) continue;
          const stat = lstatSync(filePath);
          const real = realpathSync(filePath);
          const rel = relative(root.canonical, real);
          if (rel.startsWith("..") || isAbsolute(rel) || !stat.isFile() || Buffer.byteLength(filePath) > 800 || /[\u0000-\u001f]/u.test(filePath)) {
            omitted++;
            continue;
          }
          if (!docs.has(real)) {
            const { format, parseStatus } = detectKnowledgeFormat(filePath, stat.size);
            docs.set(real, {
              path: filePath,
              title: relative(root.abs, filePath),
              ref: "file:" + filePath,
              sizeBytes: stat.size,
              mtimeMs: Math.floor(stat.mtimeMs),
              format,
              parseStatus,
            });
          }
        } catch {
          omitted++;
        }
      }
    };
    try {
      walk(root.abs, 0);
    } catch {
      omitted++;
    }
  }

  const documents = [...docs.values()].sort((a, b) => a.path.localeCompare(b.path));
  const status = {
    configuredRoots: configured.length,
    unavailableRoots: [...unavailable],
    omitted,
    complete: !truncated && omitted === 0 && unavailable.length === 0,
  };
  const revision = createHash("sha256").update(JSON.stringify({ documents, ...status })).digest("hex");
  return { documents, ...status, revision };
}

/** O(1) direct containment check for a single `file:<path>` ref under configured roots (avoids full-tree rescan per page). */
export function resolveRegisteredKnowledgeDoc(
  roots: readonly string[] | undefined,
  ref: string,
): { readonly doc: KnowledgeDocument; readonly root: { readonly raw: string; readonly abs: string; readonly canonical: string } } {
  if (!ref.startsWith("file:")) {
    throw new Error("知识文件引用必须以 file: 开头，请先使用 knowledge_list 获取准确引用。");
  }
  const targetPath = ref.slice("file:".length);
  if (!targetPath || !isAbsolute(targetPath) || /[\u0000-\u001f]/u.test(targetPath) || Buffer.byteLength(targetPath) > 800) {
    throw new Error("知识文件路径无效。");
  }
  if (!checkReadPathPolicy(targetPath).allowed) {
    throw new Error("知识文件路径受保护。");
  }
  const { valid } = resolveValidRoots(roots);
  if (valid.length === 0) {
    throw new Error("尚未配置可读的知识库目录。");
  }
  let stat;
  let real: string;
  try {
    stat = lstatSync(targetPath);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new Error("知识文件不存在、为符号链接或不是普通文件。");
    }
    real = realpathSync(targetPath);
  } catch (error) {
    if (error instanceof Error && error.message.includes("符号链接")) throw error;
    throw new Error("知识文件不存在、未登记或目录不可读。请重新 knowledge_list。");
  }

  for (const root of valid) {
    const rel = relative(root.canonical, real);
    if (rel.startsWith("..") || isAbsolute(rel) || rel === "") continue;
    const segments = rel.split(sep);
    if (segments.some((seg) => seg.startsWith(".") || seg === "node_modules")) {
      throw new Error("隐藏目录或 node_modules 中的文件不属于登记知识库。");
    }
    const { format, parseStatus } = detectKnowledgeFormat(targetPath, stat.size);
    return {
      root,
      doc: {
        path: targetPath,
        title: relative(root.abs, targetPath),
        ref: "file:" + targetPath,
        sizeBytes: stat.size,
        mtimeMs: Math.floor(stat.mtimeMs),
        format,
        parseStatus,
      },
    };
  }

  throw new Error("知识文件不存在、未登记、超出支持范围或目录不可读。请重新 knowledge_list。");
}

/** Synchronous bounded UTF-8 raw text reader (unredacted; internal to knowledgeLibrary). */
function readRawKnowledgeText(filePath: string, maxBytes = MAX_TEXT_BYTES): string {
  if (!checkReadPathPolicy(filePath).allowed) throw new Error("知识文件路径受保护。");
  const fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd);
    if (!before.isFile() || before.size > maxBytes) throw new Error("知识文件超出文本大小限制或不是普通文件。");
    const bytes = Buffer.alloc(before.size);
    let received = 0;
    while (received < bytes.length) {
      const count = readSync(fd, bytes, received, bytes.length - received, null);
      if (!count) break;
      received += count;
    }
    const after = fstatSync(fd);
    if (received !== before.size || before.size !== after.size || before.mtimeMs !== after.mtimeMs) {
      throw new Error("知识文件读取时已变化。");
    }
    const raw = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if (raw.includes("\0")) throw new Error("知识文件不是文本。");
    return raw;
  } finally {
    closeSync(fd);
  }
}

/** Synchronous bounded UTF-8 text reader with secret redaction. */
export function readKnowledgeText(filePath: string, maxBytes = MAX_TEXT_BYTES): string {
  return redactLikelySecrets(readRawKnowledgeText(filePath, maxBytes));
}

const GENERIC_REDACTED_PATTERN = /\[REDACTED(?::[A-Za-z0-9_-]+)?\]/gu;

/**
 * Prevents `knowledge_read` redacted placeholders (e.g. `[REDACTED:TOKEN_xxxxxxxx]`) from being
 * written back onto disk and destroying real credentials/configs in the original file.
 */
function assertNoRedactedPlaceholderWrite(incomingContent: string, rawExisting: string | null): void {
  const idMapped = Array.from(incomingContent.matchAll(new RegExp(REDACTED_PLACEHOLDER_PATTERN.source, "g")), (m) => m[0]);
  if (rawExisting === null) {
    if (idMapped.length > 0) {
      throw new Error(
        `检测到写入内容包含脱敏占位符（${idMapped[0]}），为防止把脱敏副本误存为原始知识文档，已拒绝写入；未创建任何文件。`,
      );
    }
    return;
  }
  const existingHasSecrets = redactLikelySecrets(rawExisting) !== rawExisting;
  const candidates = existingHasSecrets
    ? Array.from(new Set([...idMapped, ...Array.from(incomingContent.matchAll(GENERIC_REDACTED_PATTERN), (m) => m[0])]))
    : idMapped;
  const introduced = candidates.find((placeholder) => !rawExisting.includes(placeholder));
  if (introduced) {
    throw new Error(
      `检测到写入内容包含脱敏占位符（${introduced}），为防止 knowledge_read 脱敏后的文本覆盖磁盘原文中的真实凭据或配置，已拒绝写入；原文件未改动。如需修改含密钥的原始文件，请由用户手动编辑。`,
    );
  }
}

/** Stage 3: Format-aware content extraction (UTF-8 text/config/code + shared Office/PDF parser). */
export async function readKnowledgeContent(doc: KnowledgeDocument): Promise<string> {
  if (doc.parseStatus === "unsupported" || doc.format === "binary") {
    throw new Error(
      `文件「${doc.title}」当前格式为 ${doc.format}（parseStatus=${doc.parseStatus}），暂不支持直接正文解析；该文件已登记并可通过路径 ${doc.path} 定位。`,
    );
  }
  if (doc.format === "pdf" || doc.format === "office") {
    if (!checkReadPathPolicy(doc.path).allowed) throw new Error("知识文件路径受保护。");
    const extracted = await extractOfficeDocumentText(doc.path);
    return redactLikelySecrets(extracted);
  }
  // Allow reading on_demand larger text files up to 2MB when explicitly read page-by-page.
  const cap = doc.parseStatus === "on_demand" ? 2 * 1024 * 1024 : MAX_TEXT_BYTES;
  return readKnowledgeText(doc.path, cap);
}

/** Read a registered knowledge source by exact `file:` ref with O(1) containment check and bounded Unicode paging. */
export async function readKnowledge(
  roots: readonly string[] | undefined,
  ref: string,
  offset = 0,
  revision?: string,
) {
  const { doc } = resolveRegisteredKnowledgeDoc(roots, ref);
  const content = await readKnowledgeContent(doc);
  const currentRevision = createHash("sha256").update(content).digest("hex");
  if ((offset > 0 || revision !== undefined) && revision !== currentRevision) {
    throw new Error("知识文件已变化，请从 offset=0 重新读取。");
  }
  const chars = Array.from(content);
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > chars.length) {
    throw new Error("无效的知识文件读取位置。");
  }
  const end = Math.min(chars.length, offset + 1600);
  return {
    ref: doc.ref,
    title: doc.title,
    format: doc.format,
    parseStatus: doc.parseStatus,
    revision: currentRevision,
    offset,
    nextOffset: end < chars.length ? end : null,
    totalChars: chars.length,
    content: chars.slice(offset, end).join(""),
  };
}

function selectTargetRoot(
  roots: readonly string[] | undefined,
  requestedRoot?: string,
): { readonly raw: string; readonly abs: string; readonly canonical: string } {
  const { valid } = resolveValidRoots(roots);
  if (valid.length === 0) {
    throw new Error("尚未配置可用的知识库目录，请先在「记忆」页登记知识目录。");
  }
  if (requestedRoot?.trim()) {
    const resolvedReq = resolve(requestedRoot.trim());
    const found = valid.find((r) => r.abs === resolvedReq || r.raw === requestedRoot.trim());
    if (!found) {
      throw new Error(`指定的知识目录「${requestedRoot}」未在已登记知识目录中。可用目录：${valid.map((r) => r.abs).join("、")}`);
    }
    return found;
  }
  if (valid.length === 1) return valid[0]!;
  throw new Error(`当前配置了多个知识目录，请通过 root 参数明确目标目录：${valid.map((r) => r.abs).join("、")}`);
}

function validateRelativeTargetPath(relativePath: string): string {
  const trimmed = relativePath.trim().replace(/^\/+/u, "");
  if (!trimmed || /[\u0000-\u001f]/u.test(trimmed)) {
    throw new Error("目标相对路径不能为空且不能包含控制字符。");
  }
  const segments = trimmed.split(/[\\/]+/u).filter(Boolean);
  if (segments.length === 0) throw new Error("目标相对路径无效。");
  for (const seg of segments) {
    if (seg === "." || seg === ".." || seg.startsWith(".") || seg === "node_modules") {
      throw new Error(`目标相对路径包含不允许的片段「${seg}」。`);
    }
  }
  return segments.join(sep);
}

/** Stage 5a: Create or update a text/markdown/config document inside a configured knowledge root. */
export function writeKnowledge(
  roots: readonly string[] | undefined,
  input: {
    readonly root?: string;
    readonly relativePath: string;
    readonly content: string;
    readonly expectedRevision?: string;
  },
) {
  const targetRoot = selectTargetRoot(roots, input.root);
  const rel = validateRelativeTargetPath(input.relativePath);
  const targetPath = resolve(targetRoot.abs, rel);
  const checkRel = relative(targetRoot.abs, targetPath);
  if (checkRel.startsWith("..") || isAbsolute(checkRel)) {
    throw new Error("目标路径超出知识库目录范围。");
  }
  if (!checkWritePathPolicy(targetPath).allowed) {
    throw new Error("目标路径受写保护策略限制，无法写入。");
  }
  const existed = existsSync(targetPath);
  let rawExisting: string | null = null;
  if (existed) {
    const st = lstatSync(targetPath);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new Error("目标路径已存在且不是普通文件。");
    }
    const real = realpathSync(targetPath);
    const realRel = relative(targetRoot.canonical, real);
    if (realRel.startsWith("..") || isAbsolute(realRel)) {
      throw new Error("目标文件实际路径超出知识库目录范围。");
    }
    rawExisting = readRawKnowledgeText(targetPath);
    if (input.expectedRevision !== undefined) {
      const currentContent = redactLikelySecrets(rawExisting);
      const currentRev = createHash("sha256").update(currentContent).digest("hex");
      if (currentRev !== input.expectedRevision) {
        throw new Error("知识文件已发生变化（revision 不匹配），请重新读取后再更新。");
      }
    }
  }
  assertNoRedactedPlaceholderWrite(input.content, rawExisting);
  mkdirSync(dirname(targetPath), { recursive: true });
  writeTextFileAtomic(targetPath, input.content);
  const stat = lstatSync(targetPath);
  const { format, parseStatus } = detectKnowledgeFormat(targetPath, stat.size);
  const revision = createHash("sha256").update(redactLikelySecrets(input.content)).digest("hex");
  return {
    ref: "file:" + targetPath,
    path: targetPath,
    title: relative(targetRoot.abs, targetPath),
    format,
    parseStatus,
    revision,
    sizeBytes: stat.size,
    created: !existed,
  };
}

/** Stage 5b: Safely import any file (text, config, .stoverride, Office, PDF, etc.) into a knowledge root with SHA-256 verification. */
export function importKnowledge(
  roots: readonly string[] | undefined,
  input: {
    readonly sourcePath: string;
    readonly root?: string;
    readonly targetRelativePath?: string;
    readonly overwrite?: boolean;
  },
) {
  const sourcePath = resolve(input.sourcePath.trim());
  if (!isAbsolute(input.sourcePath.trim()) || !checkReadPathPolicy(sourcePath).allowed) {
    throw new Error("源文件路径无效或未获读取授权。");
  }
  let srcStat;
  try {
    srcStat = lstatSync(sourcePath);
  } catch {
    throw new Error(`源文件不存在或无法访问：${sourcePath}`);
  }
  if (srcStat.isSymbolicLink() || !srcStat.isFile()) {
    throw new Error("导入源必须是普通文件（不支持符号链接或目录）。");
  }
  if (srcStat.size > MAX_IMPORT_BYTES) {
    throw new Error(`源文件过大（${srcStat.size} bytes），超出 ${MAX_IMPORT_BYTES} bytes 导入上限。`);
  }

  return importKnowledgeBytes(roots, readFileSync(sourcePath), basename(sourcePath), input);
}

/** Whether a structured file is well formed. `parseStatus` only says it can be indexed; this says whether it parses. */
export interface SyntaxVerdict {
  readonly ok: boolean;
  readonly summary: string;
}

const YAML_EXTS = new Set([".yaml", ".yml", ".stoverride"]);

/**
 * The program's own check of a configuration file's syntax, by a real parser. Found by a real-model
 * run (2026-12-18): asked whether a config had an obvious problem, the model wrote a Python script
 * to parse it — which failed for a missing module — then a Ruby one. The verdict was the program's
 * to give. `null` for a format with no parser here: text, code, documents, binaries.
 */
export function checkStructuredSyntax(filePath: string, bytes: Buffer): SyntaxVerdict | null {
  const ext = extname(filePath).toLowerCase();
  if (ext === ".json") {
    try {
      JSON.parse(bytes.toString("utf8"));
      return { ok: true, summary: "JSON 语法正确" };
    } catch (error) {
      return { ok: false, summary: `JSON 语法错误：${error instanceof Error ? error.message : String(error)}` };
    }
  }
  if (!YAML_EXTS.has(ext)) return null;
  const first = parseDocument(bytes.toString("utf8")).errors[0];
  if (!first) return { ok: true, summary: "YAML 语法正确" };
  const position = first.linePos?.[0];
  return {
    ok: false,
    summary: `YAML 语法错误${position ? `（第 ${position.line} 行第 ${position.col} 列）` : ""}：${first.message.split("\n")[0]}`,
  };
}

/** Where an import lands; the same rules for bytes that came from a file and from a message. */
export interface ImportDestination {
  readonly root?: string;
  readonly targetRelativePath?: string;
  readonly overwrite?: boolean;
}

/**
 * The one verified write every import goes through, from a path or from raw input: the bytes are
 * written beside their destination, read back and hashed, and only then moved into place.
 */
export function importKnowledgeBytes(
  roots: readonly string[] | undefined,
  bytes: Buffer,
  sourceName: string,
  destination: ImportDestination,
) {
  const targetRoot = selectTargetRoot(roots, destination.root);
  const rel = validateRelativeTargetPath(destination.targetRelativePath?.trim() || sourceName);
  const targetPath = resolve(targetRoot.abs, rel);
  const checkRel = relative(targetRoot.abs, targetPath);
  if (checkRel.startsWith("..") || isAbsolute(checkRel)) {
    throw new Error("导入目标超出知识库目录范围。");
  }
  if (!checkWritePathPolicy(targetPath).allowed) {
    throw new Error("目标路径受写保护策略限制，无法导入。");
  }
  if (existsSync(targetPath) && !destination.overwrite) {
    throw new Error(`目标文件已存在（${rel}）；如需覆盖请显式传入 overwrite=true。`);
  }

  const expectedSha = createHash("sha256").update(bytes).digest("hex");
  mkdirSync(dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.jinn-import-${process.pid}-${Date.now()}.tmp`;
  writeFileSync(tmpPath, bytes);
  const writtenSha = createHash("sha256").update(readFileSync(tmpPath)).digest("hex");
  if (writtenSha !== expectedSha) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw new Error("导入校验失败（SHA-256 不一致），已回滚。");
  }
  renameSync(tmpPath, targetPath);

  const stat = lstatSync(targetPath);
  const { format, parseStatus } = detectKnowledgeFormat(targetPath, stat.size);
  // The original is kept exactly as it is, wrong or not; whether it parses is reported, not enforced.
  return {
    ref: "file:" + targetPath,
    path: targetPath,
    title: relative(targetRoot.abs, targetPath),
    format,
    parseStatus,
    sha256: expectedSha,
    sizeBytes: stat.size,
    syntax: checkStructuredSyntax(targetPath, bytes),
  };
}

export interface ArchivedKnowledgeDocument {
  readonly archivePath: string;
  readonly root: string;
  readonly archivedAt: string;
  readonly originalRelativePath: string;
  readonly originalRef: string;
  readonly sizeBytes: number;
  readonly mtimeMs: number;
  readonly format: KnowledgeFormat;
  readonly parseStatus: KnowledgeParseStatus;
}

function parseArchiveStampToIso(stamp: string): string {
  // Matches archive stamps like 2026-12-20T12-34-56-789Z (with optional -1 collision suffix)
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z(?:-\d+)?$/u.exec(stamp);
  return match ? `${match[1]}T${match[2]}:${match[3]}:${match[4]}.${match[5]}Z` : stamp;
}

function pruneEmptyArchiveDirs(startDir: string, stopAtDir: string): void {
  let cursor = resolve(startDir);
  const stop = resolve(stopAtDir);
  while (cursor !== stop) {
    const rel = relative(stop, cursor);
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) break;
    try {
      if (readdirSync(cursor).length > 0) break;
      rmdirSync(cursor);
    } catch {
      break;
    }
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
}

/** Stage 5c: Archive a registered knowledge document into `<root>/.archive/` (reversible, excluded from active scans). */
export function archiveKnowledge(
  roots: readonly string[] | undefined,
  input: {
    readonly ref: string;
    readonly reason?: string;
  },
) {
  const { doc, root } = resolveRegisteredKnowledgeDoc(roots, input.ref);
  if (!checkWritePathPolicy(doc.path).allowed) {
    throw new Error("该知识文件受写保护策略限制，无法归档。");
  }
  const baseStamp = new Date().toISOString().replace(/[:.]/gu, "-");
  let archiveTarget = join(root.abs, ".archive", baseStamp, doc.title);
  let suffix = 1;
  while (existsSync(archiveTarget)) {
    archiveTarget = join(root.abs, ".archive", `${baseStamp}-${suffix}`, doc.title);
    suffix += 1;
  }
  mkdirSync(dirname(archiveTarget), { recursive: true });
  renameSync(doc.path, archiveTarget);
  return {
    archivedFromRef: doc.ref,
    archivedToPath: archiveTarget,
    title: doc.title,
    recoverable: true,
  };
}

/** Stage 5d: Enumerate archived knowledge documents across owner-configured `<root>/.archive/` directories. */
export function listArchivedKnowledge(roots: readonly string[] | undefined) {
  const configured = configuredKnowledgeRoots(roots);
  const { valid, unavailable } = resolveValidRoots(roots);
  const byRealPath = new Map<string, ArchivedKnowledgeDocument>();
  let omitted = 0;
  let visited = 0;
  let truncated = false;

  for (const root of valid) {
    const archiveRoot = join(root.abs, ".archive");
    if (!existsSync(archiveRoot)) continue;
    let archiveRootCanonical: string;
    try {
      const archiveStat = lstatSync(archiveRoot);
      if (archiveStat.isSymbolicLink() || !archiveStat.isDirectory()) {
        omitted++;
        continue;
      }
      archiveRootCanonical = realpathSync(archiveRoot);
      const rootRel = relative(root.canonical, archiveRootCanonical);
      if (rootRel.startsWith("..") || isAbsolute(rootRel)) {
        omitted++;
        continue;
      }
    } catch {
      omitted++;
      continue;
    }

    let stampEntries;
    try {
      stampEntries = readdirSync(archiveRoot, { withFileTypes: true }).sort((a, b) => b.name.localeCompare(a.name));
    } catch {
      omitted++;
      continue;
    }

    for (const stampEntry of stampEntries) {
      if (visited >= MAX_ENTRIES || byRealPath.size >= MAX_FILES) {
        truncated = true;
        break;
      }
      if (stampEntry.name.startsWith(".") || stampEntry.isSymbolicLink() || !stampEntry.isDirectory()) {
        if (stampEntry.isSymbolicLink()) omitted++;
        continue;
      }
      const stampDir = join(archiveRoot, stampEntry.name);
      const archivedAt = parseArchiveStampToIso(stampEntry.name);

      const walk = (dir: string, depth: number): void => {
        if (depth > 12 || visited >= MAX_ENTRIES || byRealPath.size >= MAX_FILES) {
          truncated = true;
          return;
        }
        let entries;
        try {
          entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
        } catch {
          omitted++;
          return;
        }
        for (const entry of entries) {
          if (++visited > MAX_ENTRIES || byRealPath.size >= MAX_FILES) {
            truncated = true;
            break;
          }
          if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
          if (entry.isSymbolicLink()) {
            omitted++;
            continue;
          }
          const filePath = join(dir, entry.name);
          if (!checkReadPathPolicy(filePath).allowed) {
            omitted++;
            continue;
          }
          try {
            if (entry.isDirectory()) {
              walk(filePath, depth + 1);
              continue;
            }
            if (!entry.isFile()) continue;
            const stat = lstatSync(filePath);
            const real = realpathSync(filePath);
            const relFromArchive = relative(archiveRootCanonical, real);
            if (
              relFromArchive.startsWith("..") ||
              isAbsolute(relFromArchive) ||
              !stat.isFile() ||
              Buffer.byteLength(filePath) > 1000 ||
              /[\u0000-\u001f]/u.test(filePath)
            ) {
              omitted++;
              continue;
            }
            const originalRel = relative(stampDir, filePath).split(sep).join("/");
            try {
              validateRelativeTargetPath(originalRel);
            } catch {
              omitted++;
              continue;
            }
            if (!byRealPath.has(real)) {
              const { format, parseStatus } = detectKnowledgeFormat(filePath, stat.size);
              const originalPath = resolve(root.abs, originalRel);
              byRealPath.set(real, {
                archivePath: filePath,
                root: root.abs,
                archivedAt,
                originalRelativePath: originalRel,
                originalRef: "file:" + originalPath,
                sizeBytes: stat.size,
                mtimeMs: Math.floor(stat.mtimeMs),
                format,
                parseStatus,
              });
            }
          } catch {
            omitted++;
          }
        }
      };
      walk(stampDir, 0);
    }
  }

  const items = [...byRealPath.values()].sort(
    (a, b) =>
      b.archivedAt.localeCompare(a.archivedAt) ||
      a.originalRelativePath.localeCompare(b.originalRelativePath) ||
      a.archivePath.localeCompare(b.archivePath),
  );
  const status = {
    configuredRoots: configured.length,
    unavailableRoots: [...unavailable],
    omitted,
    complete: !truncated && omitted === 0 && unavailable.length === 0,
  };
  const revision = createHash("sha256").update(JSON.stringify({ items, ...status })).digest("hex");
  return { items, ...status, revision };
}

/** Stage 5e: Restore an archived knowledge document from `<root>/.archive/<stamp>/...` back into its knowledge root. */
export function restoreArchivedKnowledge(
  roots: readonly string[] | undefined,
  input: {
    readonly archivePath: string;
    readonly targetRelativePath?: string;
    readonly overwrite?: boolean;
  },
) {
  const rawArchivePath = input.archivePath.trim();
  if (!rawArchivePath || !isAbsolute(rawArchivePath) || /[\u0000-\u001f]/u.test(rawArchivePath) || Buffer.byteLength(rawArchivePath) > 1000) {
    throw new Error("归档文件路径无效；请从归档列表获取准确 archivePath。未改动任何文件。");
  }
  let stat;
  try {
    stat = lstatSync(rawArchivePath);
  } catch {
    throw new Error("归档文件不存在或无法访问；未改动任何文件。");
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error("归档路径必须是普通文件（不支持符号链接或目录）；未改动任何文件。");
  }
  const realArchive = realpathSync(rawArchivePath);
  const { valid } = resolveValidRoots(roots);

  let matchedRoot: { readonly raw: string; readonly abs: string; readonly canonical: string } | null = null;
  let archiveRootAbs = "";
  let defaultRelativePath = "";
  for (const root of valid) {
    const candidateArchiveRoot = join(root.abs, ".archive");
    if (!existsSync(candidateArchiveRoot)) continue;
    let candidateCanonical: string;
    try {
      const archiveStat = lstatSync(candidateArchiveRoot);
      if (archiveStat.isSymbolicLink() || !archiveStat.isDirectory()) continue;
      candidateCanonical = realpathSync(candidateArchiveRoot);
    } catch {
      continue;
    }
    const relFromArchive = relative(candidateCanonical, realArchive);
    if (!relFromArchive || relFromArchive.startsWith("..") || isAbsolute(relFromArchive)) continue;
    const segments = relFromArchive.split(sep).filter(Boolean);
    if (segments.length < 2) continue;
    matchedRoot = root;
    archiveRootAbs = candidateArchiveRoot;
    defaultRelativePath = segments.slice(1).join("/");
    break;
  }

  if (!matchedRoot) {
    throw new Error("该路径不在已登记知识库的 .archive 归档目录内；未改动任何文件。");
  }

  const targetRel = validateRelativeTargetPath(input.targetRelativePath?.trim() || defaultRelativePath);
  const targetPath = resolve(matchedRoot.abs, targetRel);
  const checkRel = relative(matchedRoot.abs, targetPath);
  if (checkRel.startsWith("..") || isAbsolute(checkRel)) {
    throw new Error("恢复目标超出知识库目录范围；未改动任何文件。");
  }
  if (!checkWritePathPolicy(realArchive).allowed || !checkWritePathPolicy(targetPath).allowed) {
    throw new Error("恢复路径受写保护策略限制，无法恢复；未改动任何文件。");
  }
  if (existsSync(targetPath)) {
    if (!input.overwrite) {
      throw new Error(`目标位置已存在同名知识文档（${targetRel}）；如需覆盖请显式传入 overwrite=true，或指定新的 targetRelativePath。原归档文件未改动。`);
    }
    const existingStat = lstatSync(targetPath);
    if (existingStat.isSymbolicLink() || !existingStat.isFile()) {
      throw new Error("目标位置已存在且不是普通文件，无法覆盖；原归档文件未改动。");
    }
    const existingReal = realpathSync(targetPath);
    const existingRel = relative(matchedRoot.canonical, existingReal);
    if (existingRel.startsWith("..") || isAbsolute(existingRel)) {
      throw new Error("目标文件实际路径超出知识库目录范围；原归档文件未改动。");
    }
  }

  const sourceDir = dirname(rawArchivePath);
  mkdirSync(dirname(targetPath), { recursive: true });
  renameSync(rawArchivePath, targetPath);
  pruneEmptyArchiveDirs(sourceDir, archiveRootAbs);

  const restoredStat = lstatSync(targetPath);
  const { format, parseStatus } = detectKnowledgeFormat(targetPath, restoredStat.size);
  return {
    ref: "file:" + targetPath,
    path: targetPath,
    title: relative(matchedRoot.abs, targetPath),
    restoredFromPath: rawArchivePath,
    format,
    parseStatus,
    sizeBytes: restoredStat.size,
  };
}
