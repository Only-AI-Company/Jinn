import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { addCustomProviderThroughSettings, bindWorkspace, lastUserText, returnToCurrentConversation, toolTexts, type Bridge } from "./harness/flows";
import { finish, launchApp, type LaunchedApp } from "./harness/launchApp";
import type { ScriptedReply } from "./harness/scriptedModel";

/**
 * A step a run nobody watched handed back, end to end in the real app: the person says the word on
 * it from wherever they read about it, and it runs once by itself — or is refused, or is sent back
 * to be changed. The step is a `git push` to a remote of the test's own, so whether anything went
 * out is read from the remote, not from what the app says about itself.
 */

const call = (id: string, name: string, args: Record<string, unknown>): ScriptedReply => ({ toolCalls: [[id, name, args]] });
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Polls what the app holds and what it shows; a page that re-reads itself does so in its own time. */
async function until(what: () => Promise<boolean>, timeoutMs = 15_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await what()) return;
    await sleep(150);
  }
  throw new Error("The app did not change in time.");
}

interface ProposalRow {
  readonly id: string;
  readonly threadId: string;
  readonly toolName: string;
  readonly status: string;
  readonly reviseRequested: boolean;
  readonly note: string | null;
  /** The call's arguments as the model gave them. */
  readonly rawInputJson: string;
}

interface FeedItem {
  readonly id: string;
  readonly kind: string;
  readonly title: string;
  readonly detail?: string;
  readonly count: number;
  readonly target?: { readonly page?: string; readonly ref?: string };
}

interface RhythmRow {
  readonly id: string;
  readonly lastRunAt: string | null;
  readonly lastStatus: string | null;
  readonly lastError: string | null;
  readonly lastCompletedAt: string | null;
}

/** True while the light beside a conversation is of one tone — read as a colour, the way a person sees it. */
const lightIs = (threadId: string, tone: "bg-warning" | "bg-success"): string => `(() => {
  const row = document.querySelector('[data-thread-id="${threadId}"]');
  if (!row) return false;
  const light = row.querySelector(':scope > span:first-child > span');
  if (!light) return false;
  const probe = document.createElement('span');
  probe.className = '${tone}';
  document.body.appendChild(probe);
  const expected = getComputedStyle(probe).backgroundColor;
  probe.remove();
  return getComputedStyle(light).backgroundColor === expected;
})()`;

const noLight = (threadId: string): string => `(() => {
  const row = document.querySelector('[data-thread-id="${threadId}"]');
  return Boolean(row) && !row.querySelector(':scope > span:first-child > span');
})()`;

describe("应用：没人守着的运行交出的一步", () => {
  let app: LaunchedApp;
  let bridge: Bridge;
  let remote: string;
  let work: { readonly id: string };
  const w = () => app.window;
  const dialog = { role: "region", name: "需要你拍板的外发操作" };
  const card = { role: "region", name: "等你决定的操作" };
  const git = (cwd: string, ...args: string[]): string => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const feed = async (): Promise<readonly FeedItem[]> => (await bridge<{ items: readonly FeedItem[] }>("notifications.page()")).items;
  const proposalsOf = async (threadId: string): Promise<ProposalRow[]> => bridge<ProposalRow[]>(`proposals.listByThread(${JSON.stringify(threadId)})`);
  /** The proposal for one call, wherever it sits in the conversation's list; undefined until it stands. */
  const proposalFor = async (threadId: string, command: string): Promise<ProposalRow | undefined> =>
    (await proposalsOf(threadId)).find((row) => row.rawInputJson.includes(JSON.stringify(command)));
  const rhythmRow = async (id: string): Promise<RhythmRow | undefined> =>
    (await bridge<RhythmRow[]>("goals.listRhythms()")).find((row) => row.id === id);
  /** Whether the remote's `ref` is the commit the workspace is at. */
  const remoteHas = (ref: string): boolean => {
    try {
      return git(remote, "rev-parse", "--verify", "--quiet", ref) === git(app.dirs.workspace, "rev-parse", "HEAD");
    } catch {
      return false;
    }
  };
  const audits = async (): Promise<{ status: string; toolName: string; approvalId: string | null }[]> =>
    bridge<unknown[]>("settings.listActionAudits(50)").then((rows) =>
      (rows as { status: string; toolName: string; approvalId: string | null }[]).map((row) => ({
        status: row.status,
        toolName: row.toolName,
        approvalId: row.approvalId,
      })),
    );
  /** Makes sure the conversation's row is on screen, whichever of the sidebar's tabs lists it. */
  const showRowOf = async (threadId: string): Promise<void> => {
    const inView = `Boolean(document.querySelector('[data-thread-id="${threadId}"]'))`;
    try {
      await w().waitUntil(inView, 3_000);
      return;
    } catch {
      // Listed under another tab.
    }
    for (const tab of ["定时", "目标", "对话"]) {
      await w().clickWhenVisible({ role: "tab", name: tab });
      try {
        await w().waitUntil(inView, 3_000);
        return;
      } catch {
        // Not this one.
      }
    }
    throw new Error(`The conversation ${threadId} is not listed in the sidebar.`);
  };

  beforeAll(async () => {
    app = await launchApp();
    bridge = app.bridge;
    await addCustomProviderThroughSettings(w(), app.model.url ?? "");
    work = await bindWorkspace(w(), bridge, app.dirs.workspace);
    app.model.clear();
    remote = join(app.dirs.root, "remote.git");
    execFileSync("git", ["init", "-b", "main"], { cwd: app.dirs.workspace, stdio: "ignore" });
    execFileSync("git", ["init", "--bare", "-b", "main", remote], { stdio: "ignore" });
    const identity = ["-c", "user.name=验收", "-c", "user.email=acceptance@example.invalid", "-c", "commit.gpgsign=false"];
    git(app.dirs.workspace, "add", ".");
    git(app.dirs.workspace, ...identity, "commit", "-m", "验收用的第一次提交");
    git(app.dirs.workspace, "remote", "add", "origin", remote);
  }, 120_000);

  afterAll(async () => {
    await finish(app);
  });

  test("P1 定时任务跑完：留一行带收尾话的通知，对话旁亮绿灯（重开后仍在），点进去看完就熄", async () => {
    app.model.clear();
    app.model.enqueue(call("c1", "inbox_list", {}));
    app.model.whenEmpty(() => ({ text: "看过了，没有新邮件。" }));
    const rhythm = await bridge<{ id: string }>(
      `goals.upsertRhythm(${JSON.stringify({ title: "验收跑完了", cronExpr: "0 9 * * *", prompt: "看一眼收件箱就回。" })})`,
    );
    await bridge(`goals.triggerRhythmNow(${JSON.stringify(rhythm.id)})`);
    await until(async () => (await rhythmRow(rhythm.id))?.lastStatus === "completed", 60_000);

    // When its last run finished is kept with the schedule — until 2026-12-26 only when it last started was.
    expect((await rhythmRow(rhythm.id))?.lastCompletedAt).toBeTruthy();
    const rows = await feed();
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    // The row says how the run ended in the run's own closing words, not as a fixed phrase.
    expect(row).toMatchObject({ kind: "result_ready", title: "「验收跑完了」跑完了", detail: "看过了，没有新邮件。", count: 1 });
    expect(row.target?.page).toBe("chat");
    expect(row.target?.ref).toMatch(/^thread:/);
    const threadId = row.target?.ref?.slice("thread:".length);

    // Away from that conversation, its light is green; opened again, it is still green (it used to
    // last one sitting), and goes out only when the person has looked.
    await w().clickWhenVisible({ nameContains: "收件箱", role: "button" });
    await showRowOf(threadId!);
    await w().waitUntil(lightIs(threadId!, "bg-success"), 10_000);
    await w().screenshot("P1-result-ready-light");

    const dirs = app.dirs;
    const model = app.model;
    const closed = await app.close();
    expect(closed.exit).toBe("quit");
    app = await launchApp({ dirs, model });
    bridge = app.bridge;
    await showRowOf(threadId!);
    await w().waitUntil(lightIs(threadId!, "bg-success"), 20_000);
    await w().screenshot("P1-light-after-reopen");

    await w().clickWhenVisible({ name: "通知" });
    await w().clickWhenVisible({ css: `[data-notification-id="${row.id}"]` });
    await w().waitForText("看过了，没有新邮件。", 10_000);
    await w().waitUntil(noLight(threadId!), 10_000);
    expect(await feed()).toHaveLength(0);
    await w().screenshot("P1-seen");

    await bridge(`goals.deleteRhythm(${JSON.stringify(rhythm.id)})`);
  }, 120_000);

  test("P2 批准：这一步自己执行一次，远端这才收到推送；没有人再被问一遍", async () => {
    await returnToCurrentConversation(w());
    await w().waitFor({ css: "textarea" }, 20_000);
    const goal = await bridge<{ id: string }>(
      `goals.upsertGoal(${JSON.stringify({ title: "验收批准", objective: "把提交推到远端", workspacePath: app.dirs.workspace, threadId: work.id })})`,
    );
    const rhythm = await bridge<{ id: string }>(
      `goals.upsertRhythm(${JSON.stringify({ title: "验收批准", cronExpr: "0 9 * * *", prompt: "把提交推到远端。", goalId: goal.id })})`,
    );
    const push = { command: "git push origin main" };
    app.model.clear();
    app.model.enqueue(call("p1", "bash", push));
    app.model.whenEmpty(() => ({ text: "提交准备好了，推送等你决定。" }));
    const firstRequest = app.model.requests.length;
    await bridge(`goals.triggerRhythmNow(${JSON.stringify(rhythm.id)})`);
    await until(async () => (await proposalFor(work.id, push.command))?.status === "pending", 60_000);

    // Nothing went out, and the run was told up front what would become of such a step — in the
    // request as it was really made, not only in the words of a prompt on disk.
    expect(remoteHas("main")).toBe(false);
    const asked = app.model.requests.slice(firstRequest).find((request) => JSON.stringify(request).includes("把提交推到远端"));
    if (!asked) throw new Error("The request of the run was not captured.");
    expect(JSON.stringify(asked)).toContain("## 无人值守的运行");
    expect(toolTexts(app.model).join("\n")).toContain("这一步已经交给本人批准");
    expect(await w().count(dialog)).toBe(0);

    // Away from the conversation, its light says a word is owed.
    await w().clickWhenVisible({ nameContains: "收件箱", role: "button" });
    await showRowOf(work.id);
    await w().waitUntil(lightIs(work.id, "bg-warning"), 10_000);

    const proposal = (await proposalFor(work.id, push.command))!;
    const row = (await feed()).find((item) => item.target?.ref === `proposal:${proposal.id}`);
    if (!row) throw new Error("The step that waits left no row of its own.");
    const rowLocator = { css: `[data-notification-id="${row.id}"]` };

    // Said from the notifications, in one click: the run that takes the step replays the call as it
    // was made, and nothing is asked of anyone on the way.
    app.model.clear();
    app.model.enqueue(call("p2", "bash", push));
    app.model.whenEmpty(() => ({ text: "推送完成。" }));
    const resumeFrom = app.model.requests.length;
    await w().clickWhenVisible({ name: "通知" });
    await w().clickWhenVisible({ name: "批准", within: rowLocator });
    await w().press("Escape");
    await until(() => Promise.resolve(remoteHas("main")), 60_000);
    await until(async () => (await proposalFor(work.id, push.command))?.status === "executed", 30_000);
    expect(await w().count(dialog)).toBe(0);

    const resumed = app.model.requests.slice(resumeFrom).find((request) => JSON.stringify(request).includes(`[proposal ${proposal.id}]`));
    if (!resumed) throw new Error("The request of the run that takes the step was not captured.");
    const said = JSON.stringify(resumed);
    expect(said).toContain("本人批准了你之前交出的这一步");
    expect(said).toContain("git push origin main");
    await expect(audits()).resolves.toEqual(expect.arrayContaining([expect.objectContaining({ status: "committed", toolName: "bash", approvalId: `proposal:${proposal.id}` })]));

    // The schedule's run is finished with, and nothing anywhere says a word is still owed: the light
    // beside the conversation is the ordinary green of a result not yet looked at, no longer amber.
    await until(async () => {
      const current = await rhythmRow(rhythm.id);
      return current?.lastStatus === "completed" && current.lastError === null;
    }, 10_000);
    expect((await feed()).filter((item) => item.target?.ref?.startsWith("proposal:"))).toHaveLength(0);
    await showRowOf(work.id);
    await w().waitUntil(lightIs(work.id, "bg-success"), 10_000);
    await w().screenshot("P2-no-word-owed");

    await returnToCurrentConversation(w());
    await w().waitForText("已执行 · ", 10_000);
    await w().screenshot("P2-executed");

    // Until 2026-12-26 nothing kept a daily run from putting yesterday's sent letter before the
    // person again: the same call, a day on, is not put before them a second time.
    app.model.clear();
    app.model.enqueue(call("p3", "bash", push));
    app.model.whenEmpty(() => ({ text: "推送过了。" }));
    await bridge(`goals.triggerRhythmNow(${JSON.stringify(rhythm.id)})`);
    await until(async () => toolTexts(app.model).join("\n").includes("经本人批准执行过"), 60_000);
    await until(async () => (await rhythmRow(rhythm.id))?.lastStatus === "completed", 30_000);
    expect(await proposalsOf(work.id)).toHaveLength(1);
    expect((await feed()).filter((item) => item.target?.ref?.startsWith("proposal:"))).toHaveLength(0);
    await bridge(`goals.deleteRhythm(${JSON.stringify(rhythm.id)})`);
    await bridge(`goals.deleteGoal(${JSON.stringify(goal.id)})`);
  }, 240_000);

  test("P3 拒绝与打回修改：拒绝的没有发出；打回的带着意见重交，改过的那一步才被批准发出", async () => {
    await returnToCurrentConversation(w());
    await w().waitFor({ css: "textarea" }, 20_000);
    const goal = await bridge<{ id: string }>(
      `goals.upsertGoal(${JSON.stringify({ title: "验收打回", objective: "把提交推到另一个分支", workspacePath: app.dirs.workspace, threadId: work.id })})`,
    );
    const rhythm = await bridge<{ id: string }>(
      `goals.upsertRhythm(${JSON.stringify({ title: "验收打回", cronExpr: "0 9 * * *", prompt: "把提交推到另一个分支。", goalId: goal.id })})`,
    );
    const refused = { command: "git push origin main:refused" };
    app.model.clear();
    app.model.enqueue(call("r1", "bash", refused));
    app.model.whenEmpty(() => ({ text: "等你说行不行。" }));
    await bridge(`goals.triggerRhythmNow(${JSON.stringify(rhythm.id)})`);
    await until(async () => (await proposalFor(work.id, refused.command))?.status === "pending", 60_000);

    // Refused from the conversation: the card becomes one line, and nothing reaches the remote.
    await w().waitFor(card);
    await w().clickWhenVisible({ name: "拒绝", within: card });
    await until(async () => (await proposalFor(work.id, refused.command))?.status === "denied", 10_000);
    expect(remoteHas("refused")).toBe(false);
    await w().waitForText("已拒绝 · ", 10_000);
    await w().screenshot("P3-refused");

    // Sent back with what should change: the run is told at once, and what it hands back is changed.
    const sentBack = { command: "git push origin main:review" };
    app.model.clear();
    app.model.enqueue(call("r2", "bash", sentBack));
    app.model.whenEmpty(() => ({ text: "又交了一步。" }));
    await bridge(`goals.triggerRhythmNow(${JSON.stringify(rhythm.id)})`);
    await until(async () => (await proposalFor(work.id, sentBack.command))?.status === "pending", 60_000);
    const unchanged = (await proposalFor(work.id, sentBack.command))!;

    app.model.clear();
    app.model.enqueue(call("v1", "bash", { command: "git push origin main:review-2" }));
    app.model.whenEmpty(() => ({ text: "按你的意见改好了，等你批准。" }));
    const reviseFrom = app.model.requests.length;
    await w().waitFor(card);
    await w().clickWhenVisible({ name: "打回修改", within: card });
    await w().fill({ role: "textbox", within: card }, "分支名带上版本号");
    await w().clickWhenVisible({ name: "交回修改", within: card });
    await until(async () => (await proposalFor(work.id, "git push origin main:review-2"))?.status === "pending", 60_000);
    const changed = (await proposalFor(work.id, "git push origin main:review-2"))!;
    expect(changed.id).not.toBe(unchanged.id);
    const revision = app.model.requests.slice(reviseFrom).find((request) => JSON.stringify(request).includes(`[proposal ${unchanged.id}]`));
    expect(JSON.stringify(revision)).toContain("分支名带上版本号");
    expect(remoteHas("review")).toBe(false);
    await w().waitForText("已打回修改", 10_000);

    // The changed step is approved and goes out — exactly as it was handed back.
    app.model.clear();
    app.model.enqueue(call("v2", "bash", { command: "git push origin main:review-2" }));
    app.model.whenEmpty(() => ({ text: "推好了。" }));
    await w().waitFor(card);
    await w().screenshot("P3-changed-step-waits");
    await w().clickWhenVisible({ name: "批准", within: card });
    await until(() => Promise.resolve(remoteHas("review-2")), 60_000);
    await until(async () => (await proposalFor(work.id, "git push origin main:review-2"))?.status === "executed", 30_000);
    expect(await w().count(dialog)).toBe(0);
    expect(remoteHas("review")).toBe(false);
    expect(remoteHas("refused")).toBe(false);
    await w().waitForText("推好了。", 10_000);
    await w().screenshot("P3-changed-step-sent");

    await bridge(`goals.deleteRhythm(${JSON.stringify(rhythm.id)})`);
    await bridge(`goals.deleteGoal(${JSON.stringify(goal.id)})`);
  }, 240_000);

  test("P4 目标的定时任务带着交接开始：上一次交出、还在等本人决定的那一步摆在眼前，不再发起一遍；收件箱回执说数据新不新", async () => {
    await returnToCurrentConversation(w());
    await w().waitFor({ css: "textarea" }, 20_000);
    const goal = await bridge<{ id: string }>(
      `goals.upsertGoal(${JSON.stringify({ title: "验收带着交接开始", objective: "把提交推到一个新分支", workspacePath: app.dirs.workspace, threadId: work.id })})`,
    );
    // Nothing is written for "what to do when the time comes": the run is asked to move the goal a step.
    const rhythm = await bridge<{ id: string }>(
      `goals.upsertRhythm(${JSON.stringify({ title: "验收带着交接开始", cronExpr: "0 9 * * *", goalId: goal.id })})`,
    );
    const push = { command: "git push origin main:handoff" };
    app.model.clear();
    app.model.enqueue(call("h1", "bash", push));
    app.model.whenEmpty(() => ({ text: "推送等你决定。" }));
    await bridge(`goals.triggerRhythmNow(${JSON.stringify(rhythm.id)})`);
    await until(async () => (await proposalFor(work.id, push.command))?.status === "pending", 60_000);
    const proposal = (await proposalFor(work.id, push.command))!;

    // The next run of the same goal starts with what the host holds: the step waits for the person, and
    // the run is told not to put it before them again. The run looks at the inbox first, and its
    // receipt says how fresh each source's data is (until 2026-12-26 an empty inbox read as "nothing new").
    app.model.clear();
    app.model.enqueue(call("h2", "inbox_list", {}));
    app.model.whenEmpty(() => ({ text: "那一步还在等你，我没有再发起。" }));
    const ranAt = (await rhythmRow(rhythm.id))?.lastRunAt;
    const runFrom = app.model.requests.length;
    await bridge(`goals.triggerRhythmNow(${JSON.stringify(rhythm.id)})`);
    await until(async () => {
      const current = await rhythmRow(rhythm.id);
      return current?.lastRunAt !== ranAt && current?.lastStatus === "completed";
    }, 60_000);
    const run = app.model.requests.slice(runFrom).find((request) => JSON.stringify(request).includes("请推进目标「验收带着交接开始」"));
    if (!run) {
      throw new Error(`The request of the run was not captured (${app.model.requests.slice(runFrom).length} came); the run was asked: ${lastUserText(app.model).slice(0, 600)}`);
    }
    const said = JSON.stringify(run);
    expect(said).toContain("这个目标里等本人的事");
    expect(said).toContain("等本人决定，不要再发起同样的调用");
    expect(said).toContain("git push origin main:handoff");
    expect(said).toContain(`{{proposal:${proposal.id}}}`);
    expect(toolTexts(app.model).join("\n")).toContain('"freshness"');
    expect(remoteHas("handoff")).toBe(false);
    await until(async () => (await proposalsOf(work.id)).filter((row) => row.rawInputJson.includes(JSON.stringify(push.command))).length === 1, 5_000);

    await bridge(`proposals.decide(${JSON.stringify(proposal.id)}, "denied")`);
    await bridge(`goals.deleteRhythm(${JSON.stringify(rhythm.id)})`);
    await bridge(`goals.deleteGoal(${JSON.stringify(goal.id)})`);
  }, 240_000);

  test("P5 多条待决定操作在底部横向幻灯片展开：默认放大最早一条、悬停切到下一条、支持向下收起", async () => {
    await returnToCurrentConversation(w());
    await w().waitFor({ css: "textarea" }, 20_000);
    const goal = await bridge<{ id: string }>(
      `goals.upsertGoal(${JSON.stringify({ title: "验收横向托盘", objective: "准备三次外发推送", workspacePath: app.dirs.workspace, threadId: work.id })})`,
    );
    const rhythm = await bridge<{ id: string }>(
      `goals.upsertRhythm(${JSON.stringify({ title: "验收横向托盘", cronExpr: "0 9 * * *", prompt: "依次准备三条推送供确认。", goalId: goal.id })})`,
    );
    const cmd1 = "git push origin main:slide-1";
    const cmd2 = "git push origin main:slide-2";
    const cmd3 = "git push origin main:slide-3";
    app.model.clear();
    app.model.enqueue(
      call("s1", "bash", { command: cmd1 }),
      call("s2", "bash", { command: cmd2 }),
      call("s3", "bash", { command: cmd3 }),
    );
    app.model.whenEmpty(() => ({ text: "三条外发都准备好了，请在底部逐条决定。" }));
    await bridge(`goals.triggerRhythmNow(${JSON.stringify(rhythm.id)})`);
    await until(
      async () =>
        (await proposalFor(work.id, cmd1))?.status === "pending" &&
        (await proposalFor(work.id, cmd2))?.status === "pending" &&
        (await proposalFor(work.id, cmd3))?.status === "pending",
      60_000,
    );

    // Default state: bottom deck shows count + earliest item enlarged, others as horizontal slides.
    await w().waitForText("3 项等你决定", 10_000);
    await w().waitFor(card, 10_000);
    expect(await w().count(card)).toBe(1);
    await w().waitForText(cmd1, 10_000);
    await w().waitFor({ nameContains: "查看第 2 项" }, 10_000);
    await w().waitFor({ nameContains: "查看第 3 项" }, 10_000);
    await w().screenshot("P5-deck-multi-initial");

    // Hovering slide #2 enlarges it in place and shrinks slide #1 to the left.
    await w().hover({ nameContains: "查看第 2 项" });
    await w().waitFor({ nameContains: "查看第 1 项" }, 10_000);
    await w().waitForText(cmd2, 10_000);
    await w().screenshot("P5-deck-hover-second");

    // Collapse downwards into a single bar and expand back up.
    await w().clickWhenVisible({ name: "向下收起待决定面板" });
    await w().waitUntilGone(card, 5_000);
    await w().waitFor({ name: "展开待决定面板" }, 5_000);
    await w().screenshot("P5-deck-collapsed");

    await w().clickWhenVisible({ name: "展开待决定面板" });
    await w().waitFor(card, 5_000);

    // Refusing the active slide (#2) advances smoothly to #3.
    await w().clickWhenVisible({ name: "拒绝", within: card });
    await until(async () => (await proposalFor(work.id, cmd2))?.status === "denied", 10_000);
    await w().waitForText("2 项等你决定", 10_000);
    await w().waitForText(cmd3, 10_000);

    // Clean up remaining slides.
    const p1 = (await proposalFor(work.id, cmd1))!;
    const p3 = (await proposalFor(work.id, cmd3))!;
    await bridge(`proposals.decide(${JSON.stringify(p1.id)}, "denied")`);
    await bridge(`proposals.decide(${JSON.stringify(p3.id)}, "denied")`);
    await w().waitUntilGone(card, 10_000);
    await bridge(`goals.deleteRhythm(${JSON.stringify(rhythm.id)})`);
    await bridge(`goals.deleteGoal(${JSON.stringify(goal.id)})`);
  }, 240_000);
});
