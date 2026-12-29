import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { parseSkillMarkdown } from "../storage/skillFiles";

const execFileAsync = promisify(execFile);
const MAX_FILES = 500;
const MAX_BYTES = 20 * 1024 * 1024;
const SOURCE_FILE = ".jinn/source.json";

export interface ExternalSkillInstallResult {
  readonly path: string;
  readonly name: string;
  readonly description: string;
  readonly source: string;
}

interface GitHubSkillSource {
  readonly cloneUrl: string;
  readonly ref?: string;
  readonly subpath?: string;
  readonly source: string;
}

export function parseGitHubSkillSource(input: string): GitHubSkillSource {
  const rawPath = input.trim().split(/[?#]/u, 1)[0] ?? "";
  const pathSegments = rawPath.split("/");
  if (pathSegments.some((segment) => {
    try {
      const decoded = decodeURIComponent(segment);
      return decoded === "." || decoded === "..";
    } catch {
      return true;
    }
  })) throw new Error("GitHub 地址包含无效路径段。");
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    throw new Error("请输入 GitHub 仓库地址，可附带 /tree/分支/技能目录。");
  }
  if (url.protocol !== "https:" || url.hostname.toLowerCase() !== "github.com" || url.username || url.password) {
    throw new Error("目前只支持公开 GitHub HTTPS 仓库地址。");
  }
  const parts = url.pathname.split("/").filter(Boolean);
  const owner = parts[0];
  const repository = parts[1];
  if (!owner || !repository || !/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(repository)) {
    throw new Error("GitHub 地址必须包含 owner 和 repository。");
  }
  const marker = parts[2];
  const tail = parts.slice(3);
  let ref: string | undefined;
  let subpath: string | undefined;
  if (marker) {
    if (marker !== "tree" || tail.length < 1) throw new Error("技能目录地址格式应为 /tree/分支名/技能目录。");
    ref = decodeURIComponent(tail[0]!);
    if (!/^[A-Za-z0-9][A-Za-z0-9._/-]*$/u.test(ref) || ref.split("/").some(part => !part || part === "." || part === "..")) {
      throw new Error("GitHub 分支或标签名称无效。");
    }
    subpath = tail.slice(1).map(part => decodeURIComponent(part)).join("/");
    if (subpath && subpath.split("/").some(part => !part || part === "." || part === "..")) throw new Error("技能目录路径无效。");
  }
  return {
    cloneUrl: `https://github.com/${owner}/${repository}.git`,
    ...(ref ? { ref } : {}),
    ...(subpath ? { subpath } : {}),
    source: input.trim(),
  };
}

export async function discoverSkillDirectory(checkout: string, repository: string): Promise<string> {
  const rootSkill = join(checkout, "SKILL.md");
  try {
    if ((await lstat(rootSkill)).isFile()) return checkout;
  } catch {
    // Continue with conventional skill directories.
  }

  const skillRoots = [
    "skills",
    ".agents/skills",
    ".claude/skills",
    ".codex/skills",
    ".openclaw/skills",
    ".cursor/skills",
    ".pi/skills",
  ];
  const candidates: string[] = [];
  for (const skillRoot of skillRoots) {
    const directory = join(checkout, skillRoot);
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      continue;
    }
    if (entries.some(entry => entry.isFile() && entry.name === "SKILL.md")) candidates.push(directory);
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const candidate = join(directory, entry.name);
      try {
        if ((await lstat(join(candidate, "SKILL.md"))).isFile()) candidates.push(candidate);
      } catch {
        // Not a skill directory.
      }
    }
  }

  const matching = candidates.filter(candidate => basename(candidate).toLowerCase() === repository.toLowerCase());
  const canonicalMatches = matching.filter(candidate => candidate.startsWith(join(checkout, "skills") + sep));
  if (canonicalMatches.length === 1) return canonicalMatches[0]!;
  if (matching.length === 1) return matching[0]!;
  if (candidates.length === 1) return candidates[0]!;
  if (candidates.length > 1) {
    throw new Error(`仓库中发现 ${candidates.length} 个 Skill，无法确定要安装哪一个。请使用 GitHub /tree/分支/技能目录 地址指定目标。`);
  }
  throw new Error("仓库中没有找到 SKILL.md。请提供具体技能目录地址（例如 /tree/main/skills/技能名称）。");
}

async function validateSkillDirectory(directory: string): Promise<{ name: string; description: string; skillFile: string }> {
  const skillFile = join(directory, "SKILL.md");
  const markdown = await readFile(skillFile, "utf8").catch(() => "");
  if (!markdown.trim()) throw new Error("指定目录中没有有效的 SKILL.md。");
  const parsed = parseSkillMarkdown(markdown);
  if (parsed.error || !parsed.frontmatter?.name?.trim() || !parsed.frontmatter.description?.trim()) {
    throw new Error("SKILL.md 格式无效：必须包含有效的 name 和 description frontmatter。");
  }
  if (Buffer.byteLength(markdown, "utf8") > 1024 * 1024) throw new Error("SKILL.md 超过 1 MB，已拒绝安装。");
  const name = parsed.frontmatter.name.trim();
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(name)) throw new Error("Skill name 必须使用小写字母、数字、点、下划线或连字符。");
  let count = 0;
  let bytes = 0;
  const walk = async (current: string, depth = 0): Promise<void> => {
    if (depth > 12) throw new Error("技能资源目录层级超过 12 层，已拒绝安装。");
    for (const entry of await readdir(current, { withFileTypes: true })) {
      if (entry.name === ".git" || entry.name === "node_modules") continue;
      const path = join(current, entry.name);
      const stat = await lstat(path);
      if (stat.isSymbolicLink()) throw new Error("技能目录包含符号链接，出于安全考虑已拒绝安装。");
      if (stat.isDirectory()) await walk(path, depth + 1);
      else if (stat.isFile()) {
        count += 1;
        bytes += stat.size;
        if (count > MAX_FILES || bytes > MAX_BYTES) throw new Error("技能资源超过安装限制（最多 500 个文件、20 MB）。");
      }
    }
  };
  await walk(directory);
  return { name, description: parsed.frontmatter.description.trim(), skillFile };
}

export async function installExternalSkill(skillsDir: string, input: string): Promise<ExternalSkillInstallResult> {
  const source = parseGitHubSkillSource(input);
  const tempRoot = await mkdtemp(join(tmpdir(), "jinn-skill-"));
  const checkout = join(tempRoot, "repo");
  const staged = join(skillsDir, `.install-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  try {
    const repository = new URL(source.cloneUrl).pathname.split("/").filter(Boolean).at(-1)?.replace(/\.git$/u, "") ?? "";
    const args = ["clone", "--depth", "1", ...(source.ref ? [`--branch=${source.ref}`] : []), source.cloneUrl, checkout];
    await execFileAsync("git", args, { timeout: 120_000, maxBuffer: 8 * 1024 * 1024 });
    const selected = source.subpath
      ? resolve(checkout, source.subpath)
      : await discoverSkillDirectory(checkout, repository);
    const checkoutReal = await realpath(checkout);
    const selectedStat = await lstat(selected);
    if (selectedStat.isSymbolicLink() || !selectedStat.isDirectory()) throw new Error("指定技能路径不是安全的普通目录。");
    const selectedReal = await realpath(selected);
    const selectedRelative = relative(checkoutReal, selectedReal);
    if (selectedRelative.startsWith("..") || isAbsolute(selectedRelative)) throw new Error("技能目录超出仓库范围。");
    const skill = await validateSkillDirectory(selectedReal);
    await mkdir(skillsDir, { recursive: true });
    const target = join(skillsDir, skill.name);
    try {
      await lstat(target);
      throw new Error(`技能「${skill.name}」已存在；没有覆盖现有内容。`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    await cp(selectedReal, staged, { recursive: true, errorOnExist: true, force: false, dereference: false, filter: (path) => ![".git", "node_modules"].includes(basename(path)) });
    await mkdir(join(staged, ".jinn"), { recursive: true });
    await writeFile(join(staged, SOURCE_FILE), JSON.stringify({ source: source.source, cloneUrl: source.cloneUrl, ref: source.ref ?? null, subpath: source.subpath ?? null, installedAt: new Date().toISOString() }, null, 2) + "\n", { flag: "wx" });
    await rename(staged, target);
    return { path: join(target, "SKILL.md"), name: skill.name, description: skill.description, source: source.source };
  } catch (error) {
    await rm(staged, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  } finally {
    await rm(tempRoot, { recursive: true, force: true }).catch(() => undefined);
  }
}

export function externalSkillSource(skillPath: string): string | null {
  try {
    const data = JSON.parse(readFileSync(join(dirname(skillPath), SOURCE_FILE), "utf8")) as { source?: unknown };
    return typeof data.source === "string" ? data.source : null;
  } catch {
    return null;
  }
}
