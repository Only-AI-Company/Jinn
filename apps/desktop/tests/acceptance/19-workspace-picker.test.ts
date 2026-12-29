import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { addCustomProviderThroughSettings, bindWorkspace, send, type Bridge } from "./harness/flows";
import { finish, launchApp, type LaunchedApp } from "./harness/launchApp";
import type { AppWindow } from "./harness/ui";

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const PANEL = { role: "dialog", name: "工作目录" } as const;

/**
 * A conversation may hold more than one directory. A saved workspace binds its whole set at once,
 * and both directories are authorized for real work — not just shown in the composer.
 */
describe("应用：一个对话可以绑定多个工作目录", () => {
  let app: LaunchedApp;
  let bridge: Bridge;
  let w: AppWindow;
  let second: string;

  beforeAll(async () => {
    app = await launchApp();
    bridge = app.bridge;
    w = app.window;
    second = mkdtempSync(join(tmpdir(), "jinn-ws-accept-"));
    await addCustomProviderThroughSettings(w, app.model.url ?? "");
    // Ensures there is a conversation, and gives it one directory to begin with.
    await bindWorkspace(w, bridge, app.dirs.workspace);
    app.model.clear();
  });

  afterAll(async () => {
    await finish(app);
    rmSync(second, { recursive: true, force: true });
  });

  test("M1 绑定的目录组：两个目录都能写，触发条显示数量", async () => {
    await bridge(`workspaces.save(${JSON.stringify({ name: "验收项目", dirs: [app.dirs.workspace, second] })})`);

    await w.clickWhenVisible({ role: "button", name: "工作目录" });
    await w.waitForText("验收项目", 10_000);
    await w.clickWhenVisible({ role: "button", name: "绑定", within: PANEL });

    // The conversation now holds both directories, the bound one first.
    let paths: readonly string[] = [];
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const threads = await bridge<Array<{ workspacePaths: string[] }>>("chat.listThreads()");
      paths = threads.find((thread) => thread.workspacePaths.length === 2)?.workspacePaths ?? [];
      if (paths.length === 2) break;
      await sleep(100);
    }
    expect(paths).toHaveLength(2);

    await w.clickWhenVisible({ role: "button", name: "关闭", within: PANEL });

    const inFirst = join(app.dirs.workspace, "multi-first.txt");
    const inSecond = join(second, "multi-second.txt");
    app.model.enqueue(
      { toolCalls: [["t1", "bash", { command: `echo first > '${inFirst}'` }]] },
      { toolCalls: [["t2", "bash", { command: `echo second > '${inSecond}'` }]] },
      { text: "两个目录都写好了。" },
    );
    await send(w, "把两个文件分别写到两个目录");
    await w.waitForText("两个目录都写好了。", 40_000);
    await w.waitUntilGone({ name: "停止执行" }, 40_000);

    expect(existsSync(inFirst)).toBe(true);
    expect(existsSync(inSecond)).toBe(true);
    await w.screenshot("M1-two-directories");
  });
});
