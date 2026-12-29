import { execFileSync } from "node:child_process";

/**
 * Git 环境变量：hook / CI 场景会向子进程注入 GIT_DIR/GIT_INDEX_FILE，测试夹具仓库的
 * git 操作必须与宿主 git 环境隔离（同 context-assembly.test.ts 的做法），只保留作者身份。
 */
export function fixtureGit(cwd: string, args: readonly string[]): void {
  const env = Object.fromEntries(Object.entries(process.env).filter(
    ([key]) => !key.startsWith("GIT_") || key === "GIT_AUTHOR_NAME" || key === "GIT_AUTHOR_EMAIL",
  ));
  execFileSync("git", args, { cwd, stdio: "pipe", env });
}
