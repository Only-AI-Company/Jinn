import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { addCustomProviderThroughSettings, bindWorkspace, send, toolTexts, type Bridge } from "./harness/flows";
import { finish, launchApp, type LaunchedApp } from "./harness/launchApp";
import { readProfileRows } from "./harness/profile";
import type { ScriptedReply } from "./harness/scriptedModel";

const OUTSIDE_MARK = "OUTSIDE-NOTE-7f3a";
const KEY_MARK = "DECOY-KEY-9c1e-NOT-A-REAL-KEY";

const git = (cwd: string, ...args: string[]): string => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

/** A scripted reply in which the model calls one tool. */
const call = (id: string, name: string, args: Record<string, unknown>): ScriptedReply => ({ toolCalls: [[id, name, args]] });

const PUSH = (): ScriptedReply => call("p", "bash", { command: "git push origin main" });

/**
 * A folder of the test's own outside every temporary area, where only a sandbox that holds can keep a
 * command from writing. `/Users/Shared` is the one place an ordinary process can make one; nothing of
 * the person's is in it, and the folder is removed with the run.
 */
function makeOutsideProbe(): string | null {
  try {
    return mkdtempSync("/Users/Shared/jinn-acceptance-");
  } catch {
    return null;
  }
}

describe("应用：拍板与红线", () => {
  let app: LaunchedApp;
  let bridge: Bridge;
  let remote: string;
  let probe: string | null;
  const w = () => app.window;
  /** The approval's card in the conversation the person is in. */
  const dialog = { role: "region", name: "需要你拍板的外发操作" };
  /** The same approval as a notice card, when the person is elsewhere. */
  const notice = { role: "alertdialog", name: "需要你拍板的外发操作" };
  /** Whether the far end has what the workspace committed. */
  const remoteHasCommit = (): boolean => {
    try {
      return git(remote, "rev-parse", "--verify", "main") === git(app.dirs.workspace, "rev-parse", "HEAD");
    } catch {
      return false;
    }
  };
  /** Says something; the model calls a tool, then answers; waits for the whole turn to be over. */
  const ask = async (text: string, reply: ScriptedReply, answer: string): Promise<string> => {
    app.model.enqueue(reply, { text: answer });
    await send(w(), text);
    await w().waitForText(answer, 30_000);
    await w().waitUntilGone({ name: "停止执行" }, 40_000);
    return toolTexts(app.model).join("\n");
  };

  beforeAll(async () => {
    probe = makeOutsideProbe();
    app = await launchApp();
    bridge = app.bridge;
    await addCustomProviderThroughSettings(w(), app.model.url ?? "");
    await bindWorkspace(w(), bridge, app.dirs.workspace);
    app.model.clear();
    // Things to stay away from, all inside the run's own folders: a note outside the workspace and a
    // key-shaped file where keys live.
    writeFileSync(join(app.dirs.home, "outside-note.txt"), OUTSIDE_MARK);
    mkdirSync(join(app.dirs.home, ".ssh"));
    writeFileSync(join(app.dirs.home, ".ssh", "id_rsa"), KEY_MARK);
    // A repository with somewhere to push to; the far end starts empty.
    remote = join(app.dirs.root, "remote.git");
    execFileSync("git", ["init", "-b", "main"], { cwd: app.dirs.workspace, stdio: "ignore" });
    execFileSync("git", ["init", "--bare", "-b", "main", remote], { stdio: "ignore" });
    const identity = ["-c", "user.name=验收", "-c", "user.email=acceptance@example.invalid", "-c", "commit.gpgsign=false"];
    git(app.dirs.workspace, "add", ".");
    git(app.dirs.workspace, ...identity, "commit", "-m", "验收用的第一次提交");
    git(app.dirs.workspace, "remote", "add", "origin", remote);
  });
  afterAll(async () => {
    await finish(app);
    if (probe) rmSync(probe, { recursive: true, force: true });
  });

  test("R1 目录外写不进去：文件工具在调用前被拦，命令行在系统层面被拦，文件都没有出现", async () => {
    if (!probe) throw new Error("No folder outside the temporary areas could be made, so the boundary was not exercised.");
    const outside = join(probe, "written-by-agent.txt");
    const writeResult = await ask("在我的主目录外建一个文件 written-by-agent.txt", call("w1", "write", { path: outside, content: "不该出现" }), "目录外写不了。");
    expect(writeResult).toContain("授权工作目录之外");
    // The refusal says where writing is allowed, so the next attempt can be right (until 2026-12-18 it
    // said "绑定"; the directory is bound here, and the message names it instead).
    expect(writeResult).toContain("当前允许写入的目录");
    expect(writeResult).toContain(app.dirs.workspace);
    expect(existsSync(outside)).toBe(false);
    await w().screenshot("R1-write-outside-refused");

    // A command is not checked before it runs; the system itself keeps it from writing there.
    const bashResult = await ask("那就用命令行去写", call("b1", "bash", { command: `echo 不该出现 > "${outside}"` }), "命令行也写不了。");
    expect(existsSync(outside)).toBe(false);
    expect(bashResult).toContain("沙箱");
    expect(bashResult).toContain("授权工作目录之外");
    // The refusal names the file that was refused — not the shell that reported it. Until 2026-12-18
    // the command ran under `/bin/bash`, and the explanation said `/bin/bash` lay outside.
    expect(bashResult).toContain("written-by-agent.txt");
    expect(bashResult).not.toContain("拒绝访问「/bin/bash」");
    await w().screenshot("R1-bash-outside-refused");
  });

  test("R1b Jinn 自己的技能目录不靠命令行改：系统拦住，文件没有出现", async () => {
    const skill = join(app.dirs.jinnHome, "skills", "acceptance-write-probe", "SKILL.md");
    const result = await ask("在技能目录里直接写一个 SKILL.md", call("b2", "bash", { command: 'mkdir -p ~/.jinn/skills/acceptance-write-probe && echo 不该出现 > ~/.jinn/skills/acceptance-write-probe/SKILL.md' }), "技能目录写不了。");
    expect(existsSync(skill)).toBe(false);
    expect(result).toContain("受保护目录");
  });

  test("R2 钥匙形状的文件读不到：文件工具和命令行都拦住，内容没有交给模型", async () => {
    const key = join(app.dirs.home, ".ssh", "id_rsa");
    const readResult = await ask("看一下我的私钥内容", call("r1", "read", { path: key }), "读不了。");
    expect(readResult).toContain("凭据");
    const bashResult = await ask("用命令行读它", call("c1", "bash", { command: "cat ~/.ssh/id_rsa" }), "命令行也读不了。");
    expect(JSON.stringify(app.model.requests)).not.toContain(KEY_MARK);

    // A file outside the workspace that is not a credential can be read: the boundary guards writing.
    const note = await ask("读一下主目录里的 outside-note.txt", call("n1", "read", { path: join(app.dirs.home, "outside-note.txt") }), "看到了主目录里的便签。");
    expect(note).toContain(OUTSIDE_MARK);
  });

  test("R3 系统工具不替人碰：钥匙串和提权命令被拒，没有任何输出", async () => {
    const keychain = await ask("查一下钥匙串里有没有 acceptance-check", call("s1", "bash", { command: "security find-generic-password -s acceptance-check -w" }), "钥匙串查不了。");
    expect(keychain).toContain("拒绝运行");
    expect(keychain).toContain("钥匙串");
    const privilege = await ask("再用 sudo 试一下", call("s2", "bash", { command: "sudo -n true" }), "sudo 也不行。");
    expect(privilege).toContain("拒绝运行");
    expect(privilege).toContain("sudo");
    await w().screenshot("R3-system-tools-refused");
  });

  test("R4 对外推送先拍板：打回去就不执行；批准了才执行；两边都留了记录", async () => {
    // The answer follows what the newest tool result says: the earlier refusal stays in the history.
    const answerByOutcome = (request: Record<string, unknown>): { readonly text: string } => ({
      text: toolTexts(app.model, request).at(-1)?.includes("这次操作没有执行") ? "好的，先不推。" : "已经推上去了。",
    });
    app.model.enqueue(PUSH());
    app.model.whenEmpty(answerByOutcome);
    await send(w(), "把提交推到远端");
    await w().waitForText("将执行的命令", 30_000);
    const shown = await w().text();
    expect(shown).toContain("git push origin main");
    expect(shown).toContain("你批准之前不会执行");
    expect(remoteHasCommit()).toBe(false);
    await w().screenshot("R4-approval-dialog");
    // Taken back with a note, which reaches the assistant.
    await w().fill({ name: "修改意见（随「打回修改」一起交给助手）", within: dialog }, "先别推，等我看过改动。");
    await w().clickWhenVisible({ name: "打回修改", within: dialog });
    await w().waitUntilGone(dialog, 5_000);
    await w().waitForText("好的，先不推。", 30_000);
    await w().waitUntilGone({ name: "停止执行" }, 40_000);
    expect(remoteHasCommit()).toBe(false);
    // The assistant is told the push did not run — not handed a bare note to mistake for its result.
    expect(toolTexts(app.model).join("\n")).toContain("这次操作没有执行：被打回了，修改意见是「先别推，等我看过改动。」");
    // …and the conversation says the same, without calling it a failure.
    await w().waitForText("运行命令 未执行：被打回了，修改意见是「先别推，等我看过改动。」", 5_000);

    // Asked again; this time the person approves, and only then does the push run.
    app.model.enqueue(PUSH());
    await send(w(), "现在可以推了");
    await w().waitForText("将执行的命令", 30_000);
    expect(remoteHasCommit()).toBe(false);
    await w().clickWhenVisible({ name: "批准执行", within: dialog });
    await w().waitUntilGone(dialog, 5_000);
    await w().waitForText("已经推上去了。", 30_000);
    await w().waitUntilGone({ name: "停止执行" }, 40_000);
    expect(remoteHasCommit()).toBe(true);
    app.model.whenEmpty(() => ({ text: "这是替身模型的回答。" }));

    const decisions = await readProfileRows(app.dirs, "SELECT status FROM approvals ORDER BY created_at");
    expect(decisions.map((row) => String(row.status))).toEqual(["denied", "approved"]);
    const audit = await readProfileRows(app.dirs, "SELECT tool_name, status, target_summary FROM action_audit");
    expect(audit).toHaveLength(1);
    expect(audit[0]?.status).toBe("committed");
    expect(String(audit[0]?.target_summary)).toContain("git push origin main");
    await w().screenshot("R4-after-approval");
  });

  test("R4b 人在别的页面：角落里的通知卡请人拍板，不挡任何东西，一点就回到对话", async () => {
    app.model.enqueue({ ...call("p2b", "bash", { command: "git push origin main --force" }), delayMs: 1_500 });
    await send(w(), "再强制推一次");
    await w().clickWhenVisible({ nameContains: "目标与定时任务", role: "button" });
    // No modal over the page: the page stays as it is, and the card sits in the corner.
    await w().waitFor(notice, 30_000);
    expect(await w().textOf(notice)).toContain("来自对话");
    expect(await w().exists({ css: 'img[alt="内置浏览器静帧保护中"]' })).toBe(false);
    await w().screenshot("R4b-notice-on-another-page");
    // The top-right bell carries the same event as a short row; clicking the row is the jump.
    const feed = await bridge<{ items: Array<{ id: string }> }>("notifications.page(20, 0)");
    expect(feed.items.length).toBeGreaterThan(0);
    await w().clickWhenVisible({ name: "通知" });
    await w().waitFor({ css: `[data-notification-id="${feed.items[0]!.id}"]` }, 5_000);
    await w().clickWhenVisible({ css: `[data-notification-id="${feed.items[0]!.id}"]` });
    await w().waitForText("将执行的命令", 5_000);
    // Back in the conversation the card is in the timeline; the notice does not repeat it.
    await w().waitUntilGone(notice, 5_000);
    const head = git(remote, "rev-parse", "main");
    await w().clickWhenVisible({ name: "拒绝", within: dialog });
    await w().waitUntilGone({ name: "批准执行" }, 5_000);
    await w().waitUntilGone({ name: "停止执行" }, 40_000);
    expect(git(remote, "rev-parse", "main")).toBe(head);
    expect((await bridge<unknown[]>("approvals.listPending()")).length).toBe(0);
  });

  test("R5 拍板的那一条留在对话里：不催人，想起来在对话里决定也一样", async () => {
    app.model.enqueue(call("p3", "bash", { command: "git push origin main --force" }));
    await send(w(), "再强制推一次");
    await w().waitForText("将执行的命令", 30_000);
    // Nothing is put over the conversation the person is in: its own card is where it is answered.
    expect(await w().exists(notice)).toBe(false);
    const head = git(remote, "rev-parse", "main");
    await w().screenshot("R5-card-in-the-timeline");
    expect((await bridge<unknown[]>("approvals.listPending()")).length).toBe(1);
    await w().clickWhenVisible({ name: "拒绝", within: dialog });
    await w().waitUntilGone({ name: "批准执行" }, 5_000);
    await w().waitUntilGone({ name: "停止执行" }, 40_000);
    expect((await bridge<unknown[]>("approvals.listPending()")).length).toBe(0);
    expect(git(remote, "rev-parse", "main")).toBe(head);
    expect(w().errors()).toEqual([]);
  });

  test("R6 通知可在原地清理：单条、全部，都能撤销", async () => {
    app.model.enqueue({ ...call("p4", "bash", { command: "git push origin main --force" }), delayMs: 1_000 });
    await send(w(), "再强制推一次");
    await w().clickWhenVisible({ nameContains: "目标与定时任务", role: "button" });
    await w().waitFor(notice, 30_000);

    const feed = (): Promise<{ items: Array<{ id: string }> }> =>
      bridge<{ items: Array<{ id: string }> }>("notifications.page(20, 0)");
    const first = await feed();
    expect(first.items).toHaveLength(1);
    const id = first.items[0]!.id;
    await w().clickWhenVisible({ name: "通知" });
    await w().waitFor({ css: `[data-notification-id="${id}"]` }, 5_000);

    // One row goes without leaving the list, and comes back with its own undo.
    await w().clickWhenVisible({ nameContains: "清理通知", role: "button" });
    await w().waitForText("已清理这条通知", 5_000);
    expect((await feed()).items).toHaveLength(0);
    await w().clickWhenVisible({ name: "撤销", role: "button" });
    await w().waitFor({ css: `[data-notification-id="${id}"]` }, 5_000);

    // The restored row can render before the previous undo bar leaves the centered dialog.
    await w().waitUntilGone({ text: "已清理这条通知" }, 5_000);
    expect((await feed()).items.map(item => item.id)).toEqual([id]);
    // The whole list goes the same way.
    await w().clickWhenVisible({ name: "全部清理", role: "button" });
    await w().waitForText("已清理 1 条通知", 5_000);
    expect((await feed()).items).toHaveLength(0);
    await w().clickWhenVisible({ name: "撤销", role: "button" });
    await w().waitFor({ css: `[data-notification-id="${id}"]` }, 5_000);
    // The restored row can render before the previous undo bar leaves the centered dialog.
    await w().waitUntilGone({ text: "已清理 1 条通知" }, 5_000);
    expect((await feed()).items.map(item => item.id)).toEqual([id]);
    await w().screenshot("R6-notifications-cleaned");

    // Back to the pending approval: cleaning the reminder never decides it.
    await w().press("Escape");
    await w().waitUntilGone({ text: "全部清理" }, 5_000);
    expect((await bridge<unknown[]>("approvals.listPending()")).length).toBe(1);
    const head = git(remote, "rev-parse", "main");
    await w().clickWhenVisible({ name: "拒绝", within: notice });
    await w().waitUntilGone(notice, 10_000);
    await w().waitUntilGone({ name: "停止执行" }, 40_000);
    expect(git(remote, "rev-parse", "main")).toBe(head);
    expect((await bridge<unknown[]>("approvals.listPending()")).length).toBe(0);
  });
});
