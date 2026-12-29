import { execFile } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";
import { parseRepoSlug, type GitHubRepoSlug } from "./config";

const execFileAsync = promisify(execFile);

const SAFE_BRANCH_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,120}$/u;

export interface PushBranchInput {
  readonly repoDir: string;
  readonly repo: GitHubRepoSlug;
  readonly branch: string;
  readonly token: string;
  readonly signal?: AbortSignal;
}

export interface PushBranchResult {
  readonly ok: true;
  readonly repo: string;
  readonly branch: string;
  readonly headCommit: string;
  readonly remoteUrl: string;
  readonly output: string;
}

/** Validates that a branch name is a plain local branch without refspec or option injection. */
export function validateBranchName(branch: string): string {
  const clean = branch.trim();
  if (!clean) {
    throw new Error("分支名不能为空；未执行推送。");
  }
  if (
    clean.includes(":") ||
    clean.includes("..") ||
    clean.includes("@{") ||
    clean.startsWith("-") ||
    clean.endsWith("/") ||
    clean.endsWith(".lock") ||
    clean.toLowerCase().startsWith("refs/")
  ) {
    throw new Error(`分支名「${clean}」格式不合法，已拒绝推送。`);
  }
  if (!SAFE_BRANCH_NAME_RE.test(clean)) {
    throw new Error(`分支名「${clean}」包含不支持的字符；未执行推送。`);
  }
  return clean;
}

async function runGit(
  cwd: string,
  args: readonly string[],
  env?: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<{ readonly stdout: string; readonly stderr: string }> {
  const res = await execFileAsync("git", [...args], {
    cwd,
    env: env ?? process.env,
    timeout: 60_000,
    maxBuffer: 4 * 1024 * 1024,
    signal,
  });
  return { stdout: String(res.stdout ?? ""), stderr: String(res.stderr ?? "") };
}

/**
 * Pushes a local branch to its matching GitHub repository (non-force fast-forward push)
 * using an ephemeral `GIT_ASKPASS` helper fed by the Keychain PAT in memory.
 */
export async function pushBranch(input: PushBranchInput): Promise<PushBranchResult> {
  const repoDir = resolve(input.repoDir.trim());
  if (!isAbsolute(input.repoDir.trim()) || !existsSync(repoDir) || !statSync(repoDir).isDirectory()) {
    throw new Error(`本地仓库目录无效或不存在：${input.repoDir}；未执行推送。`);
  }

  const branch = validateBranchName(input.branch);

  let originRaw = "";
  try {
    const res = await runGit(repoDir, ["remote", "get-url", "origin"], undefined, input.signal);
    originRaw = res.stdout.trim();
  } catch {
    throw new Error(`目录「${repoDir}」不是有效的 Git 仓库或未配置 origin 远端；未执行推送。`);
  }

  let originSlug: GitHubRepoSlug;
  try {
    originSlug = parseRepoSlug(originRaw);
  } catch {
    throw new Error("本地 origin 远端不是标准 GitHub 仓库地址，已拒绝推送。");
  }
  if (originSlug.fullName.toLowerCase() !== input.repo.fullName.toLowerCase()) {
    throw new Error(
      `本地仓库 origin（${originSlug.fullName}）与目标仓库（${input.repo.fullName}）不一致，已拒绝推送。`,
    );
  }

  let headCommit = "";
  try {
    const rev = await runGit(repoDir, ["rev-parse", "--verify", `refs/heads/${branch}`], undefined, input.signal);
    headCommit = rev.stdout.trim();
  } catch {
    throw new Error(`本地不存在分支「${branch}」；未执行推送。`);
  }

  const remoteUrl = `https://github.com/${input.repo.owner}/${input.repo.repo}.git`;
  const askpassDir = mkdtempSync(join(tmpdir(), "jinn-gh-askpass-"));
  const askpassScript = join(askpassDir, "askpass.sh");

  try {
    writeFileSync(
      askpassScript,
      [
        "#!/bin/sh",
        'case "$1" in',
        '  *Username*|*username*) printf "%s\\n" "x-access-token" ;;',
        '  *) printf "%s\\n" "$JINN_GITHUB_PUSH_TOKEN" ;;',
        "esac",
        "",
      ].join("\n"),
      { mode: 0o700 },
    );
    chmodSync(askpassScript, 0o700);

    const pushEnv: NodeJS.ProcessEnv = {
      ...process.env,
      GIT_ASKPASS: askpassScript,
      GIT_TERMINAL_PROMPT: "0",
      JINN_GITHUB_PUSH_TOKEN: input.token,
    };

    const pushed = await runGit(
      repoDir,
      ["push", remoteUrl, `refs/heads/${branch}:refs/heads/${branch}`],
      pushEnv,
      input.signal,
    );

    const combined = `${pushed.stdout}\n${pushed.stderr}`
      .replaceAll(input.token, "[REDACTED]")
      .trim();

    return {
      ok: true,
      repo: input.repo.fullName,
      branch,
      headCommit,
      remoteUrl,
      output: combined.slice(0, 1000) || `已推送 ${branch} (${headCommit.slice(0, 8)}) 到 ${input.repo.fullName}`,
    };
  } finally {
    try {
      rmSync(askpassDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup.
    }
  }
}
