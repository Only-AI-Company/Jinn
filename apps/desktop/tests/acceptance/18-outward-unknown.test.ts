import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { readFileSync, writeFileSync } from "node:fs";
import { addCustomProviderThroughSettings, bindWorkspace, send, toolTexts, type Bridge } from "./harness/flows";
import { finish, launchApp, type LaunchedApp } from "./harness/launchApp";
import type { ScriptedReply } from "./harness/scriptedModel";

/**
 * An outward action the app was in the middle of when it was killed: nothing is claimed about it,
 * the person is told, and asking for the same thing again says what is still unconfirmed.
 */
// In the repository's pre-push hook: it waits on end the first time, and lets the push through after.
const HOOK = join(".git", "hooks", "pre-push");
/** Where the hook writes its own process id, so the test ends that process and nothing else. */
const HOOK_PID = join(".git", "hooks", "pre-push.pid");
const pushNow = (): ScriptedReply => ({ toolCalls: [["p", "bash", { command: "git push origin main" }]] });

describe("应用：外发做到一半时应用被杀", () => {
  let app: LaunchedApp;
  let bridge: Bridge;
  let remote: string;
  const w = () => app.window;
  const dialog = { role: "region", name: "需要你拍板的外发操作" };
  const git = (cwd: string, ...args: string[]): string => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const remoteHasCommit = (): boolean => {
    try {
      return git(remote, "rev-parse", "--verify", "--quiet", "main") === git(app.dirs.workspace, "rev-parse", "HEAD");
    } catch {
      return false;
    }
  };

  beforeAll(async () => {
    app = await launchApp();
    bridge = app.bridge;
    await addCustomProviderThroughSettings(w(), app.model.url ?? "");
    await bindWorkspace(w(), bridge, app.dirs.workspace);
    app.model.clear();
    remote = join(app.dirs.root, "remote.git");
    execFileSync("git", ["init", "-b", "main"], { cwd: app.dirs.workspace, stdio: "ignore" });
    execFileSync("git", ["init", "--bare", "-b", "main", remote], { stdio: "ignore" });
    const identity = ["-c", "user.name=验收", "-c", "user.email=acceptance@example.invalid", "-c", "commit.gpgsign=false"];
    git(app.dirs.workspace, "add", ".");
    git(app.dirs.workspace, ...identity, "commit", "-m", "验收用的第一次提交");
    git(app.dirs.workspace, "remote", "add", "origin", remote);
    writeFileSync(join(app.dirs.workspace, HOOK), `#!/bin/sh\necho $$ > "${join(app.dirs.workspace, HOOK_PID)}"\nsleep 600\n`, { mode: 0o755 });
  });
  afterAll(async () => {
    // Only the process this test started, by the id it wrote down.
    try {
      process.kill(Number(readFileSync(join(app.dirs.workspace, HOOK_PID), "utf8").trim()), "SIGKILL");
    } catch {
      /* it already ended, or never wrote its id */
    }
    await finish(app);
  });

  test("U1 批准之后、推送之前应用被杀：重开后说有一条结果待核验；再推时卡片提醒，批准后才真的推", async () => {
    // Approved, and the command is still waiting when the app dies without warning.
    app.model.enqueue(pushNow());
    await send(w(), "把提交推到远端");
    await w().waitForText("将执行的命令", 30_000);
    await w().clickWhenVisible({ name: "批准执行", within: dialog });
    await w().waitUntilGone(dialog, 5_000);
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(remoteHasCommit()).toBe(false);
    process.kill(app.pid, "SIGKILL");
    await new Promise((resolve) => setTimeout(resolve, 1_500));

    // Opened again: the push is not said to have failed or to have happened — it is unconfirmed.
    const dirs = app.dirs;
    const model = app.model;
    app = await launchApp({ dirs, model });
    bridge = app.bridge;
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    expect(await readAudit()).toEqual([{ status: "unknown", tool: "bash" }]);
    await w().waitForText("有 1 条对外动作的结果待核验", 20_000);
    await w().screenshot("U1-unknown-after-crash");
    const audit = await readAudit();
    expect(audit).toHaveLength(1);
    expect(audit[0]?.status).toBe("unknown");
    expect(remoteHasCommit()).toBe(false);

    // The same push asked for again: the card names what is unconfirmed, and only approval runs it.
    model.clear();
    writeFileSync(join(app.dirs.workspace, HOOK), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    model.enqueue(pushNow());
    await send(w(), "再推一次");
    await w().waitForText("将执行的命令", 30_000);
    await w().waitForText("上一次同样的操作结果未知", 5_000);
    await w().screenshot("U1-asked-again");
    expect(remoteHasCommit()).toBe(false);
    await w().clickWhenVisible({ name: "批准执行", within: dialog });
    await w().waitUntilGone(dialog, 5_000);
    await w().waitUntilGone({ name: "停止执行" }, 40_000);
    expect(remoteHasCommit()).toBe(true);
    expect(await readAudit()).toEqual(expect.arrayContaining([expect.objectContaining({ status: "committed" })]));
    expect(toolTexts(model).join("\n")).not.toContain("幂等锁");
  });

  const readAudit = async (): Promise<{ status: string; tool: string }[]> =>
    bridge<unknown[]>("settings.listActionAudits(50)").then((rows) =>
      (rows as { status: string; toolName: string }[]).map((row) => ({ status: row.status, tool: row.toolName })),
    );
});
