import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { checkReadPathPolicy, checkWritePathPolicy, findDeniedExecLabel, isPathInsideWorkspaces } from "./pathPolicy";

/**
 * Translates a kernel sandbox refusal found in a failed shell result into a three-part hint the model
 * can act on (what was refused, what to do instead, what is safe).
 *
 * The hint says only what is known. A line that carries "operation not permitted" is read for a
 * named tool or a path, and the path is then classified by the same policy that built the sandbox
 * profile (`pathPolicy.ts`) and by whether it lies inside the authorized workspaces. What is never
 * done is guessing: not between reading and writing, and not between "missing" and "refused" — EPERM
 * is always a refusal, never a missing file.
 *
 * Shell wordings this reads:
 *   zsh:    operation not permitted: security            → exec refusal
 *   zsh:    operation not permitted: ../outside.txt      → refusal on a path
 *   cat:    /Users/x/.ssh/id_rsa: Operation not permitted → refusal on a path
 *   node:   EPERM: operation not permitted, open '/path'
 *   python: PermissionError: [Errno 1] Operation not permitted: '/path'
 *   git:    failed to get: -50                            → keychain unreachable from the sandbox
 */

export interface SandboxDenialContext {
  /** Directory the command ran in; relative paths in its output resolve against it. */
  readonly cwd: string;
  /** The thread's authorized workspaces (or `[cwd]` in scratch-only diagnostic context). */
  readonly workspaces: readonly string[];
  /** True when running in temporary scratch mode with no explicit project workspace write grants. */
  readonly scratchOnly?: boolean;
}

export const DENIAL_PHRASE = /operation not permitted|EPERM/i;
/** How keychain clients report failure inside the sandbox; the keychain daemon is not reachable from it. */
const KEYCHAIN_FAILURE = /credential-osxkeychain|failed to get: -\d+|errSec[A-Za-z]+|User interaction is not allowed|SecKeychain/;
/** A failure the sandbox causes without the kernel refusing anything on the spot. */
const KEYCHAIN_HINT =
  "沙箱里的命令连不上系统钥匙串：需要已保存凭据的操作（例如 git / gh 访问私有仓库）在这里会失败。请把这一步交给用户在右侧终端执行，或改用不需要凭据的地址；本机没有任何改动。";
/** `operation not permitted: security` (zsh) · `operation not permitted, open '/path'` (node) · `…: '/path'` (python). */
const DENIED_TOKEN = /operation not permitted[:, \t]+(?:[a-z]+[ \t]+)?(['"]?)([^\s'"]+)/i;
/** An absolute path at a token boundary: `./x` and `a/b` must not be read as `/x` and `/b`. */
const ABSOLUTE_PATH = /(?<![\w.~$-])\/[^\s'"`:;，。)<>]+/g;

function shortName(path: string): string {
  const parts = path.split("/").filter(Boolean);
  return path.startsWith("/") && parts.length > 2 ? `…/${parts.slice(-2).join("/")}` : path;
}

/** A token that names a path, or `undefined` when it names something else (a program). */
function asPathToken(token: string, cwd: string): string | undefined {
  const clean = token.replace(/^['"]/, "").replace(/['",:;]+$/, "");
  if (!clean) return undefined;
  if (clean.includes("/") || clean.startsWith("~")) return clean;
  // A bare word is a file only when it exists relative to the command's directory.
  return existsSync(resolve(cwd, clean)) ? clean : undefined;
}

function deniedToolByWord(lines: readonly string[]): string | undefined {
  // Wordings that never name a path: `env: sudo: Operation not permitted`, `xargs: open: …`.
  for (const line of lines) {
    for (const word of line.split(/\s+/)) {
      const label = findDeniedExecLabel(word.replace(/:$/, ""));
      if (label) return label;
    }
  }
  return undefined;
}

function execHint(label: string): string {
  return `系统沙箱拒绝运行「${label}」：它属于 Jinn 不自动运行的系统工具（钥匙串、提权、自动化、启动应用、登录项这一类），同样不能被读取或复制。请改用受管工具或在授权目录内换一种做法；确实需要时请让用户本人操作。本机没有任何改动。`;
}

function formatAllowedWriteRootsHint(context: SandboxDenialContext): string {
  const unique = Array.from(new Set(context.workspaces.map((dir) => dir.trim()).filter(Boolean)));
  if (context.scratchOnly || unique.length === 0) {
    return context.cwd
      ? `当前仅限临时目录写入（当前工作目录 ${context.cwd} 及系统临时目录）。`
      : "当前仅限系统临时目录写入。";
  }
  const shown = unique.slice(0, 6).join("、");
  const suffix = unique.length > 6 ? ` 等共 ${unique.length} 个目录` : "";
  return `当前允许写入的目录：${shown}${suffix}（以及系统临时目录）。`;
}

function pathHint(path: string, context: SandboxDenialContext): string {
  const shown = shortName(path);
  if (/\/(\.zcode|\.claude|\.codex|\.cursor|\.gemini)(\/|$)/u.test(path)) {
    return `系统沙箱拒绝访问「${shown}」：这是其他程序（ZCode、Claude 等）自己的目录。它们不是这个任务管辖的对象：不读、不改、不替它们排障；它们的故障由用户本人处理。本机没有任何改动。`;
  }
  if (!checkReadPathPolicy(path, context.cwd).allowed) {
    return `系统沙箱拒绝读取「${shown}」：它属于凭据隔离范围，Jinn 不读取这类文件。请改用对应的受管工具，或请用户本人提供所需信息。原文件未受影响。`;
  }
  if (!checkWritePathPolicy(path, context.cwd).allowed) {
    return `系统沙箱拒绝写入「${shown}」：它属于受保护目录（Jinn 控制面、技能目录、宿主配置或其他 Agent 的目录）。请改用对应的受管工具。原文件未受影响。`;
  }
  if (isPathInsideWorkspaces(path, context.workspaces, context.cwd)) {
    const scopeLabel = context.scratchOnly ? "当前临时工作目录内" : "授权目录内";
    return `「${shown}」在${scopeLabel}，沙箱并没有拦这个路径；这个「operation not permitted」另有原因——常见的是文件被锁定（可用 ls -lO 查看 uchg / schg 标志），或命令间接碰到了被隔离的系统工具（复制、硬链接 security / sudo 一类）。请确认文件标志、macOS 隐私权限、命令实际访问的其他资源及当前执行环境；无需重复绑定 Workspace。`;
  }
  const allowedRootsHint = formatAllowedWriteRootsHint(context);
  return `系统沙箱拒绝访问「${shown}」：它在实际文件写入授权范围（授权工作目录之外）中未获授权。${allowedRootsHint}请将写入路径改到上述允许目录内，或检查文件授权策略后重试；原文件未受影响。`;
}

function genericHint(context: SandboxDenialContext): string {
  const allowedRootsHint = formatAllowedWriteRootsHint(context);
  return `该命令被系统沙箱拦截：${allowedRootsHint}凭据与受保护目录不可读写。请调整目标路径或改用受管工具；本机文件未受影响。`;
}

/** The shell at the start of a refusal line, when it names itself by its path: `/bin/bash: …`. */
const SHELL_NAMING_ITSELF = /^\s*(\/[^\s:]+):\s/;

/** The paths a refusal line names, without the shell that only reported it. */
function reportedPaths(line: string): readonly string[] {
  const paths = line.match(ABSOLUTE_PATH) ?? [];
  const shell = line.match(SHELL_NAMING_ITSELF)?.[1];
  return shell !== undefined && paths[0] === shell ? paths.slice(1) : paths;
}

export function explainSandboxDenial(output: string, context: SandboxDenialContext): string | undefined {
  const lines = output.split("\n");
  const refused = lines.filter((line) => DENIAL_PHRASE.test(line));
  if (refused.length === 0) {
    // A keychain client fails with its own wording, never with "operation not permitted".
    return lines.some((line) => KEYCHAIN_FAILURE.test(line)) ? KEYCHAIN_HINT : undefined;
  }

  // Every token the refusal names: the word right after "operation not permitted" and any path on the line.
  const tokens = refused
    .flatMap((line) => [line.match(DENIED_TOKEN)?.[2] ?? "", ...(line.match(ABSOLUTE_PATH) ?? [])])
    .filter((token) => token.length > 0);

  const label = tokens.map((token) => findDeniedExecLabel(token)).find((found) => found !== undefined);
  if (label) return execHint(label);

  // Paths before bare words: in `EPERM: … open '/x'` the word `open` is a call, not the tool `open`.
  // A shell that names itself by its path reports first and is not what was refused
  // (`/bin/bash: /outside/file: Operation not permitted`): that path is left out here, and only here —
  // it is still read above as a tool the kernel may have refused to run.
  for (const token of refused.flatMap((line) => [line.match(DENIED_TOKEN)?.[2] ?? "", ...reportedPaths(line)]).filter((token) => token.length > 0)) {
    const path = asPathToken(token, context.cwd);
    if (path) return pathHint(path, context);
  }
  const toolLabel = deniedToolByWord(refused);
  if (toolLabel) return execHint(toolLabel);
  const program = tokens[0];
  return program
    ? `系统沙箱拒绝执行「${program}」。沙箱只放行授权目录内的操作和常规开发工具；需要系统工具时请让用户本人操作。本机没有任何改动。`
    : genericHint(context);
}
