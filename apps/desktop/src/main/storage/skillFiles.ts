import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  statSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { parse, stringify } from "yaml";
import type {
  SkillDeleteImpact,
  SkillFrontmatterView,
  SkillResourceNode,
  SkillResourcePreview,
} from "@shared/skills";
import { sanitizeSlug } from "./configDefaults";
import { writeTextFileAtomic } from "./atomicJsonStore";

const SKILL_FILE = "SKILL.md";
const MAX_SKILL_BYTES = 1024 * 1024;
const MAX_RESOURCE_BYTES = 512 * 1024;
const MAX_TREE_ENTRIES = 500;
const MAX_SCAN_DEPTH = 12;
const SECRET_FILE_PATTERN = /(^|\/)(\.env(?:\..*)?|[^/]*\.(?:pem|key|p12|pfx)|id_(?:rsa|ed25519|ecdsa)(?:\.pub)?|credentials?(?:\.[^/]*)?|secrets?(?:\.[^/]*)?|\.netrc|\.npmrc|\.pypirc)$/iu;
const BINARY_EXTENSIONS = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".ico", ".pdf", ".zip", ".gz", ".tar", ".tgz",
  ".mp3", ".mp4", ".mov", ".wav", ".ogg", ".woff", ".woff2", ".ttf", ".otf", ".exe", ".dll", ".so",
  ".dylib", ".sqlite", ".db", ".wasm", ".pyc", ".o", ".class", ".jar", ".bin", ".dat",
]);
const IMAGE_MIME: Readonly<Record<string, string>> = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp",
};

export interface ParsedSkillMarkdown {
  readonly frontmatter: SkillFrontmatterView | null;
  readonly frontmatterRaw: Readonly<Record<string, unknown>> | null;
  readonly body: string;
  readonly error: string | null;
}

function normalizeNewlines(text: string): string {
  return text.replace(/\r\n?/gu, "\n");
}

export function parseSkillMarkdown(rawContent: string): ParsedSkillMarkdown {
  const content = normalizeNewlines(rawContent);
  if (!content.startsWith("---")) return { frontmatter: null, frontmatterRaw: null, body: content, error: null };
  const lines = content.split("\n");
  if (lines[0]?.trim() !== "---") return { frontmatter: null, frontmatterRaw: null, body: content, error: null };
  const close = lines.findIndex((line, index) => index > 0 && line.trim() === "---");
  if (close < 0) return { frontmatter: null, frontmatterRaw: null, body: content, error: "frontmatter 没有结束的 --- 行" };
  const rawYaml = lines.slice(1, close).join("\n");
  try {
    const parsed = parse(rawYaml) as unknown;
    if (parsed === null || parsed === undefined) {
      return { frontmatter: null, frontmatterRaw: null, body: lines.slice(close + 1).join("\n").replace(/^\n+/u, ""), error: null };
    }
    if (typeof parsed !== "object" || Array.isArray(parsed)) {
      return { frontmatter: null, frontmatterRaw: null, body: lines.slice(close + 1).join("\n").replace(/^\n+/u, ""), error: "frontmatter 必须是键值映射" };
    }
    const record = parsed as Record<string, unknown>;
    const name = typeof record.name === "string" ? record.name : null;
    const description = typeof record.description === "string" ? record.description : null;
    const disableModelInvocation = record["disable-model-invocation"] === true;
    const extra: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(record)) {
      if (key !== "name" && key !== "description" && key !== "disable-model-invocation") extra[key] = value;
    }
    return {
      frontmatter: { name, description, disableModelInvocation, extra },
      frontmatterRaw: record,
      body: lines.slice(close + 1).join("\n").replace(/^\n+/u, ""),
      error: null,
    };
  } catch (error) {
    return {
      frontmatter: null,
      frontmatterRaw: null,
      body: lines.slice(close + 1).join("\n").replace(/^\n+/u, ""),
      error: `frontmatter 解析失败：${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

function renderFrontmatter(keys: Readonly<Record<string, unknown>>): string {
  const ordered: Record<string, unknown> = {};
  for (const preferred of ["name", "description", "disable-model-invocation"]) {
    if (keys[preferred] !== undefined) ordered[preferred] = keys[preferred];
  }
  for (const [key, value] of Object.entries(keys)) {
    if (!(key in ordered)) ordered[key] = value;
  }
  return `---\n${stringify(ordered).trimEnd()}\n---\n\n`;
}

/**
 * Normalizes a create/update payload into one valid SKILL.md whose frontmatter name matches its
 * directory identity. Custom frontmatter keys survive untouched; only missing required keys are
 * added and a conflicting name is refused.
 */
export function normalizeSkillMarkdown(
  slug: string,
  rawContent: string,
  fallback?: { readonly description?: string | null; readonly frontmatter?: Readonly<Record<string, unknown>> | null },
): string {
  const parsed = parseSkillMarkdown(rawContent);
  if (parsed.error) {
    throw new Error(`技能内容无法保存：${parsed.error}。原文件没有改动。请修正 frontmatter 后重试。`);
  }
  const keys: Record<string, unknown> = {
    ...(fallback?.frontmatter ?? {}),
    ...(parsed.frontmatterRaw ?? {}),
  };
  const name = typeof keys.name === "string" ? keys.name.trim() : "";
  if (name && name !== slug) {
    throw new Error(`frontmatter 里的名称「${name}」与目标目录「${slug}」不一致；技能身份由目录决定，请改成一致或另存为新技能。原文件没有改动。`);
  }
  keys.name = slug;
  const description = typeof keys.description === "string" && keys.description.trim()
    ? keys.description.trim()
    : (fallback?.description?.trim() || `Saved Jinn skill (${slug})`);
  keys.description = description;
  const body = parsed.body.trim();
  if (!body) throw new Error("技能正文不能为空；原文件没有改动。");
  if (!rawContent.trimStart().startsWith("---")) {
    // Plain body update: keep the existing frontmatter keys (including extensions) instead of replacing
    // them with a synthesized one, so a later save never drops disable-model-invocation or custom fields.
    return `${renderFrontmatter(keys)}${body}\n`;
  }
  return `${renderFrontmatter(keys)}${body}\n`;
}

export function skillRevision(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

function isInside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

export function realRoot(root: string): string {
  return realpathSync(root);
}

/** True when every existing path segment between root and target is a real directory (no symlink jump). */
export function hasSymlinkOnPath(root: string, target: string): boolean {
  const rel = relative(root, target);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return rel !== "";
  let cursor = root;
  for (const segment of rel.split(sep)) {
    if (!segment) continue;
    cursor = join(cursor, segment);
    try {
      if (lstatSync(cursor).isSymbolicLink()) return true;
    } catch {
      // Not created yet: the remaining segments do not exist and cannot be links.
      return false;
    }
  }
  return false;
}

export function readSkillDocument(
  filePath: string,
  allowedRoots: readonly string[],
  requireRootBoundary = true,
): { readonly content: string; readonly editable: boolean; readonly revision: string; readonly baseDir: string } {
  const abs = resolve(filePath);
  if (basename(abs) !== SKILL_FILE) throw new Error("只能读取技能入口文件 SKILL.md；其他文件请走技能资源预览。");
  if (!existsSync(abs)) throw new Error("未找到对应的技能文件。");
  const stable = (() => {
    try { return statSync(abs); } catch { return null; }
  })();
  if (!stable?.isFile()) throw new Error("技能入口不是普通文件，已拒绝读取。");
  const canonicalFile = realpathSync(abs);
  const baseDir = dirname(abs);
  const canonicalBase = realpathSync(baseDir);
  const roots = allowedRoots.map((root) => {
    try { return realRoot(root); } catch { return resolve(root); }
  });
  if (requireRootBoundary && !roots.some((root) => isInside(root, canonicalBase) && isInside(root, canonicalFile))) {
    throw new Error("这个路径不在已发现技能的根目录内，已拒绝读取；引用没有改动。");
  }
  if (hasSymlinkOnPath(baseDir, abs)) throw new Error("技能入口经过符号链接，已拒绝读取。");
  const stat = statSync(canonicalFile);
  if (stat.size > MAX_SKILL_BYTES) {
    throw new Error(`技能入口超过 ${Math.round(MAX_SKILL_BYTES / 1024)} KB，无法在应用内完整读取（共 ${stat.size} 字节）；原文件没有改动。`);
  }
  const content = readFileSync(canonicalFile, "utf8");
  return {
    content,
    editable: false,
    revision: skillRevision(content),
    baseDir: canonicalBase,
  };
}

export function skillTree(baseDir: string): {
  readonly nodes: readonly SkillResourceNode[];
  readonly files: number;
  readonly directories: number;
  readonly linksSkipped: number;
  readonly resourceCount: number;
  readonly truncated: boolean;
} {
  const canonicalBase = realpathSync(baseDir);
  let count = 0;
  let files = 0;
  let directories = 0;
  let linksSkipped = 0;
  let resourceCount = 0;
  let truncated = false;
  const walk = (dir: string, relPrefix: string, depth: number): readonly SkillResourceNode[] => {
    if (depth > MAX_SCAN_DEPTH) { truncated = true; return []; }
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return [];
    }
    const sorted = [...entries].sort((a, b) => a.localeCompare(b));
    const nodes: SkillResourceNode[] = [];
    for (const name of sorted) {
      if (count >= MAX_TREE_ENTRIES) { truncated = true; break; }
      const full = join(dir, name);
      const rel = relPrefix ? `${relPrefix}/${name}` : name;
      let stat;
      try { stat = lstatSync(full); } catch { continue; }
      count += 1;
      if (stat.isSymbolicLink()) {
        linksSkipped += 1;
        nodes.push({ path: rel, name, kind: "file", link: true, secret: SECRET_FILE_PATTERN.test(rel) });
        continue;
      }
      if (stat.isDirectory()) {
        if (name === ".git" || name === "node_modules" || name.startsWith(".")) continue;
        directories += 1;
        const children = walk(full, rel, depth + 1);
        nodes.push({ path: rel, name, kind: "directory", children });
        continue;
      }
      if (!stat.isFile()) continue;
      files += 1;
      if (rel !== SKILL_FILE) resourceCount += 1;
      const secret = SECRET_FILE_PATTERN.test(rel);
      const binary = BINARY_EXTENSIONS.has(extOf(name).toLowerCase());
      nodes.push({ path: rel, name, kind: "file", sizeBytes: stat.size, binary, secret });
    }
    return nodes;
  };
  const nodes = walk(canonicalBase, "", 0);
  return { nodes, files, directories, linksSkipped, resourceCount, truncated };
}

function extOf(name: string): string {
  const idx = name.lastIndexOf(".");
  return idx >= 0 ? name.slice(idx) : "";
}

export function readSkillResourceFile(baseDir: string, relativePath: string): SkillResourcePreview {
  const canonicalBase = realpathSync(baseDir);
  const cleaned = relativePath.replace(/\\/gu, "/").trim();
  if (!cleaned || cleaned.startsWith("/") || cleaned.split("/").some((part) => part === ".." || part === "" || part === ".")) {
    throw new Error("技能资源路径必须是技能目录内的相对路径；已拒绝读取。");
  }
  if (cleaned === SKILL_FILE) {
    return { kind: "unavailable", relativePath: cleaned, path: join(canonicalBase, SKILL_FILE), sizeBytes: 0, reason: "入口文件请使用 SKILL.md 阅读视图。" };
  }
  if (SECRET_FILE_PATTERN.test(cleaned)) {
    throw new Error("这个文件看起来存放凭据或密钥；技能资源预览不会读取它。");
  }
  const target = resolve(canonicalBase, ...cleaned.split("/"));
  if (!isInside(canonicalBase, target)) throw new Error("技能资源路径越出了技能目录；已拒绝读取。");
  if (hasSymlinkOnPath(canonicalBase, target)) throw new Error("技能资源路径经过符号链接；已拒绝读取。");
  if (!existsSync(target)) throw new Error("技能资源文件不存在；可能已被移动或删除。");
  const stat = lstatSync(target);
  if (!stat.isFile()) throw new Error("技能资源不是普通文件，无法预览。");
  if (stat.size > MAX_RESOURCE_BYTES) {
    return { kind: "unavailable", relativePath: cleaned, path: target, sizeBytes: stat.size, reason: `文件超过 ${Math.round(MAX_RESOURCE_BYTES / 1024)} KB，无法在应用内完整预览。` };
  }
  const ext = extOf(cleaned).toLowerCase();
  const imageMime = IMAGE_MIME[ext];
  if (imageMime) {
    const data = readFileSync(target);
    return { kind: "image", relativePath: cleaned, path: target, mimeType: imageMime, dataUrl: `data:${imageMime};base64,${data.toString("base64")}`, sizeBytes: stat.size };
  }
  const buffer = readFileSync(target);
  if (BINARY_EXTENSIONS.has(ext) || buffer.includes(0)) {
    return { kind: "unavailable", relativePath: cleaned, path: target, sizeBytes: stat.size, reason: "这是二进制文件，无法在应用内作为文本预览；可用外部应用打开。" };
  }
  const text = buffer.toString("utf8");
  return { kind: "text", relativePath: cleaned, path: target, text, truncated: false, totalChars: text.length, sizeBytes: stat.size };
}

export interface SkillFilePolicy {
  readonly skillsDir: string;
  readonly trashDir: string;
}

export function skillFilePolicy(homeDir: string, skillsDir: string): SkillFilePolicy {
  return { skillsDir: resolve(skillsDir), trashDir: join(resolve(homeDir), ".trash", "skills") };
}

export function assertPersonalSkillDir(policy: SkillFilePolicy, filePath: string): { readonly abs: string; readonly baseDir: string; readonly slug: string } {
  const abs = resolve(filePath);
  if (basename(abs) !== SKILL_FILE) throw new Error("仅允许操作个人技能入口文件 SKILL.md。");
  const baseDir = dirname(abs);
  if (resolve(baseDir) === policy.skillsDir) throw new Error("技能目录路径异常，不能直接操作技能根目录。");
  if (hasSymlinkOnPath(policy.skillsDir, abs)) throw new Error("技能路径经过符号链接，已拒绝操作。");
  let rootReal: string;
  let targetReal: string;
  try {
    rootReal = realpathSync(policy.skillsDir);
    targetReal = realpathSync(abs);
  } catch {
    throw new Error("未找到对应的个人技能文件。");
  }
  if (!isInside(rootReal, targetReal)) {
    throw new Error("仅允许操作 ~/.jinn/skills/ 目录下的个人技能文件。");
  }
  const slug = basename(baseDir);
  if (!slug || slug.includes("/") || slug.includes("\\")) throw new Error("技能目录名称无效。");
  return { abs, baseDir: resolve(baseDir), slug };
}

export function readPersonalSkill(policy: SkillFilePolicy, filePath: string): { readonly content: string; readonly revision: string; readonly baseDir: string; readonly slug: string } {
  const target = assertPersonalSkillDir(policy, filePath);
  const stat = statSync(target.abs);
  if (!stat.isFile()) throw new Error("技能入口不是普通文件。");
  if (stat.size > MAX_SKILL_BYTES) throw new Error(`技能入口超过 ${Math.round(MAX_SKILL_BYTES / 1024)} KB，无法读取。`);
  const content = readFileSync(target.abs, "utf8");
  return { content, revision: skillRevision(content), baseDir: target.baseDir, slug: target.slug };
}

export function createPersonalSkill(policy: SkillFilePolicy, name: string, content: string): string {
  const slug = sanitizeSlug(name);
  mkdirSync(policy.skillsDir, { recursive: true });
  if (lstatSync(policy.skillsDir).isSymbolicLink()) {
    throw new Error("~/.jinn/skills 是符号链接；为避免写到链接指向的位置，未创建技能。");
  }
  const entries = existsSync(policy.skillsDir) ? readdirSync(policy.skillsDir) : [];
  const collision = entries.find((entry) => entry.toLowerCase() === slug.toLowerCase());
  if (collision || existsSync(join(policy.skillsDir, slug))) {
    throw new Error(`已存在同名技能目录「${collision ?? slug}」（大小写或名称规范化后相同）；未覆盖原技能。如需修订已有技能供 Owner 审阅，请改用 skill_propose 提交草案，或换一个名称新建。`);
  }
  const normalized = normalizeSkillMarkdown(slug, content);
  const skillDir = join(policy.skillsDir, slug);
  try {
    mkdirSync(skillDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new Error(`已存在同名技能目录「${slug}」；未覆盖原技能。如需修订已有技能供 Owner 审阅，请改用 skill_propose 提交草案，或换一个名称新建。`);
    }
    throw error;
  }
  const skillFile = join(skillDir, SKILL_FILE);
  try {
    writeTextFileAtomic(skillFile, normalized);
  } catch (error) {
    // A failed write removes only the directory this call just made; an existing skill is untouched.
    try { readdirSync(skillDir).length === 0 && rmEmptyDir(skillDir); } catch { /* ignore cleanup */ }
    throw error;
  }
  return skillFile;
}

function rmEmptyDir(dir: string): void {
  try { rmdirSync(dir); } catch { /* ignore cleanup */ }
}

export function updatePersonalSkill(
  policy: SkillFilePolicy,
  filePath: string,
  content: string,
  options: { readonly revision?: string | null } = {},
): string {
  const target = assertPersonalSkillDir(policy, filePath);
  const existing = readPersonalSkill(policy, filePath);
  if (options.revision && options.revision !== existing.revision) {
    throw new Error("技能文件已被其他操作（可能是助手或另一个窗口）修改；本次没有写入。你的草稿还在，请先对比最新内容再保存。");
  }
  const normalized = normalizeSkillMarkdown(target.slug, content, {
    description: null,
    frontmatter: parseSkillMarkdown(existing.content).frontmatterRaw,
  });
  writeTextFileAtomic(target.abs, normalized);
  return target.abs;
}

export function trashPersonalSkill(policy: SkillFilePolicy, filePath: string): { readonly trashed: boolean; readonly trashPath: string | null; readonly originalPath: string } {
  const target = assertPersonalSkillDir(policy, filePath);
  if (!existsSync(target.abs)) return { trashed: false, trashPath: null, originalPath: target.abs };
  mkdirSync(policy.trashDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  let trashPath = join(policy.trashDir, `${stamp}-${target.slug}`);
  let suffix = 1;
  while (existsSync(trashPath)) {
    suffix += 1;
    trashPath = join(policy.trashDir, `${stamp}.dup${suffix}-${target.slug}`);
  }
  renameSync(target.baseDir, trashPath);
  return { trashed: true, trashPath, originalPath: target.abs };
}

export function restoreTrashedSkill(policy: SkillFilePolicy, trashPath: string): string {
  const absTrash = resolve(trashPath);
  if (!existsSync(absTrash)) throw new Error("回收站里已经没有这个技能；无法恢复。");
  if (lstatSync(absTrash).isSymbolicLink()) throw new Error("回收站条目是符号链接，已拒绝恢复。");
  const rootReal = existsSync(policy.trashDir) ? realpathSync(policy.trashDir) : resolve(policy.trashDir);
  const canonicalTrash = realpathSync(absTrash);
  if (!isInside(rootReal, canonicalTrash) || canonicalTrash === rootReal) throw new Error("只能恢复从回收站移出的个人技能。");
  const base = basename(absTrash);
  const slug = base.replace(/^\d{4}-\d{2}-\d{2}T[0-9-]+Z(?:\.dup\d+)?-/, "");
  let targetName = slug;
  let suffix = 1;
  while (existsSync(join(policy.skillsDir, targetName))) {
    suffix += 1;
    targetName = `${slug}-restored-${suffix}`;
  }
  mkdirSync(policy.skillsDir, { recursive: true });
  const destination = join(policy.skillsDir, targetName);
  renameSync(absTrash, destination);
  return join(destination, SKILL_FILE);
}

export function personalSkillImpact(policy: SkillFilePolicy, filePath: string): SkillDeleteImpact {
  const exists = existsSync(filePath);
  let editable = false;
  let baseDir = dirname(resolve(filePath));
  let reason: string | null = null;
  if (!exists) {
    reason = "技能文件已不存在。";
  } else {
    try {
      const target = assertPersonalSkillDir(policy, filePath);
      editable = true;
      baseDir = target.baseDir;
    } catch (error) {
      reason = error instanceof Error ? error.message : "这不是可删除的个人技能。";
    }
  }
  let files = 0;
  let directories = 0;
  let linksSkipped = 0;
  let resourceCount = 0;
  if (exists) {
    try {
      const tree = skillTree(baseDir);
      files = tree.files;
      directories = tree.directories;
      linksSkipped = tree.linksSkipped;
      resourceCount = tree.resourceCount;
    } catch {
      reason ??= "技能目录无法读取。";
    }
  }
  return {
    skillPath: resolve(filePath),
    baseDir,
    editable,
    files,
    directories,
    resources: resourceCount,
    linksSkipped,
    offeredToModel: false,
    disabledModelInvocation: false,
    canDelete: editable && exists,
    canRestore: true,
    reason: editable && exists ? null : reason,
  };
}

export function resolveSkillFrontmatter(content: string): { readonly frontmatter: SkillFrontmatterView | null; readonly error: string | null } {
  const parsed = parseSkillMarkdown(content);
  if (parsed.error) return { frontmatter: null, error: parsed.error };
  return { frontmatter: parsed.frontmatter, error: null };
}
