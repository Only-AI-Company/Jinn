import type { ChildProcess } from "node:child_process";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { makeDirs, removeDirs, startAppProcess, type AppDirs } from "./harness/launchApp";

/**
 * A start that cannot go on is not a silent exit. The real app, built, on a profile whose database
 * is not a database: it leaves with an error, and says why where it can be read once it is gone.
 * Until 2026-12-13 it wrote one line to the standard error and left, which is nothing at all to
 * someone who opened it from the Dock.
 */

function runToExit(dirs: AppDirs, extraEnv: Readonly<Record<string, string>> = {}): Promise<{ code: number | null; output: string }> {
  return new Promise((resolveRun) => {
    const child: ChildProcess = startAppProcess(dirs, [], extraEnv);
    let output = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      output += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      output += chunk.toString("utf8");
    });
    // The launcher has told the start to keep its record and leave: nobody here is at the screen.
    const timer = setTimeout(() => child.kill("SIGKILL"), 30_000);
    child.once("exit", (code) => {
      clearTimeout(timer);
      resolveRun({ code, output });
    });
  });
}

describe("应用：启动失败", () => {
  test("数据库打不开：带着错误退出，原因留在数据目录的记录文件里", async () => {
    const dirs = makeDirs();
    try {
      // Where the database should be, a file that is not one.
      writeFileSync(join(dirs.userData, "jinn-v2.sqlite"), "this is not a database");
      const { code, output } = await runToExit(dirs);
      const logFile = join(dirs.userData, "startup-error.log");
      expect(existsSync(logFile), `no record was kept. The app said:\n${output.slice(-1_500)}`).toBe(true);
      // An error, not a quiet end: whoever starts the app next — a launcher, a script — can tell.
      expect(code).toBe(1);
      const kept = readFileSync(logFile, "utf8");
      expect(kept).toContain("没能启动");
      // The database's own words are in it, not a summary of there having been words.
      expect(kept).toMatch(/not a database/i);
      // Kept for the person and whoever helps them: no other account on the machine can read it.
      expect(statSync(logFile).mode & 0o777).toBe(0o600);
    } finally {
      removeDirs(dirs);
    }
  }, 60_000);

  test("主模块加载时就有模块出错：同样留下记录并以错误退出，不会停在程序坞里没有窗口", async () => {
    const dirs = makeDirs();
    try {
      // A module that cannot be read throws before the first line of the main module runs. Until
      // 2026-12-14 nothing received it: no record, and the app left in the Dock.
      const { code, output } = await runToExit(dirs, { JINN_STARTUP_FAIL_LOAD: "1" });
      expect(code, `The app said:\n${output.slice(-1_500)}`).toBe(1);
      expect(output).toContain("fatal startup error");
      const logFile = join(dirs.userData, "startup-error.log");
      expect(existsSync(logFile), `no record was kept. The app said:\n${output.slice(-1_500)}`).toBe(true);
      expect(readFileSync(logFile, "utf8")).toContain("验收：主模块加载期失败");
    } finally {
      removeDirs(dirs);
    }
  }, 60_000);
});
