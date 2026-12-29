import { returnToCurrentConversation } from "./harness/flows";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { addCustomProviderThroughSettings, bindWorkspace, currentThread, send, toolTexts, type Bridge } from "./harness/flows";
import { finish, launchApp, type LaunchedApp } from "./harness/launchApp";
import { type ScriptedReply } from "./harness/scriptedModel";

/**
 * What one way in for what the pages show promised, checked against the real app: a change made by
 * the model in a run reaches a page that is already open — a goal deleted, an inbox item filed away —
 * with no reload and no click.
 */

const call = (id: string, name: string, args: Record<string, unknown>): ScriptedReply => ({ toolCalls: [[id, name, args]] });
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Polls what the page shows; a page that re-reads itself does so in its own time. */
async function until(what: () => Promise<boolean>, timeoutMs = 15_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await what()) return;
    await sleep(150);
  }
  throw new Error("The page did not change in time.");
}

describe("应用：模型的改动实时到页面", () => {
  let app: LaunchedApp;
  let bridge: Bridge;
  const w = () => app.window;

  beforeAll(async () => {
    app = await launchApp();
    bridge = app.bridge;
    await addCustomProviderThroughSettings(w(), app.model.url ?? "");
    await bindWorkspace(w(), bridge, app.dirs.workspace);
  });

  afterAll(async () => {
    await finish(app);
  });

  test("S1 目标页开着的时候，一次运行删掉了目标：页面自己更新，不用重载", async () => {
    const goal = await bridge<{ id: string }>(`goals.upsertGoal(${JSON.stringify({ title: "验收待删目标", objective: "会被一次运行删掉" })})`);
    await w().clickWhenVisible({ nameContains: "目标与定时任务", role: "button" });
    await w().waitForText("验收待删目标", 10_000);

    // The run comes from a schedule, while the page is showing: nothing remounts the page.
    const prompt = `把目标「验收待删目标」（id：${goal.id}）删掉。`;
    const rhythm = await bridge<{ id: string }>(`goals.upsertRhythm(${JSON.stringify({ title: "验收清理", cronExpr: "0 9 * * *", prompt })})`);
    app.model.clear();
    app.model.enqueue(call("d1", "goal_manage", { action: "delete", id: goal.id }));
    app.model.whenEmpty(() => ({ text: "删掉了。" }));
    await bridge(`goals.triggerRhythmNow(${JSON.stringify(rhythm.id)})`);
    await bridge(`goals.deleteRhythm(${JSON.stringify(rhythm.id)})`);

    await until(async () => !(await w().text()).includes("验收待删目标"));
    expect((await bridge<Array<{ id: string }>>("goals.listGoals()")).some((item) => item.id === goal.id)).toBe(false);
    await w().screenshot("S1-goal-removed-live");
  });

  test("S2 收件箱页开着的时候，一次运行把一条标为已处理：它从未读里消失", async () => {
    const item = await bridge<{ id: string }>(`inbox.capture(${JSON.stringify({ title: "验收待处理邮件", parts: [{ kind: "text", text: "正文" }] })})`);
    await w().clickWhenVisible({ nameContains: "收件箱", role: "button" });
    await w().waitForText("验收待处理邮件", 10_000);

    const rhythm = await bridge<{ id: string }>(`goals.upsertRhythm(${JSON.stringify({ title: "验收归档", cronExpr: "0 9 * * *", prompt: `把收件箱里 id 为 ${item.id} 的邮件标为已处理。` })})`);
    app.model.clear();
    app.model.enqueue(call("m1", "inbox_mark", { itemId: item.id, status: "processed" }));
    app.model.whenEmpty(() => ({ text: "处理好了。" }));
    await bridge(`goals.triggerRhythmNow(${JSON.stringify(rhythm.id)})`);
    await bridge(`goals.deleteRhythm(${JSON.stringify(rhythm.id)})`);

    await until(async () => !(await w().text()).includes("验收待处理邮件"));
    await w().screenshot("S2-inbox-filed-live");
  });

  test("S3 模型自己建的定时任务，列表里立刻有；让它现在跑一次也真的跑了", async () => {
    await returnToCurrentConversation(w());
    await w().waitFor({ css: "textarea" }, 20_000);
    await sleep(500);
    app.model.clear();
    app.model.enqueue(call("r1", "rhythm_manage", { action: "upsert", title: "验收模型建的定时任务", cronExpr: "0 9 * * *", prompt: "回一句「跑过了」。" }));
    app.model.enqueue({ text: "建好了。" });
    // The page is left for the goals page in between, so each ask returns to the conversation first.
    const ask = async (text: string): Promise<void> => {
      await returnToCurrentConversation(w());
      await w().waitFor({ css: "textarea" }, 20_000);
      await send(w(), text);
    };
    await ask("帮我建一个每天九点的定时任务，叫「验收模型建的定时任务」");
    await w().waitForText("建好了。", 30_000);
    await w().waitUntilGone({ name: "停止执行" }, 40_000);

    await w().clickWhenVisible({ nameContains: "目标与定时任务", role: "button" });
    await w().waitForText("验收模型建的定时任务", 10_000);
    const made = (await bridge<Array<{ id: string; title: string; lastRunAt: string | null }>>("goals.listRhythms()")).find((rhythm) => rhythm.title === "验收模型建的定时任务");
    if (!made) throw new Error("The rhythm the model made was not saved.");

    app.model.clear();
    app.model.enqueue(call("r2", "rhythm_manage", { action: "trigger", id: made.id }));
    app.model.enqueue({ text: "跑了一次。" });
    app.model.whenEmpty(() => ({ text: "跑过了。" }));
    await ask("让「验收模型建的定时任务」现在跑一次");
    await until(async () => {
      const rhythms = await bridge<Array<{ id: string; lastRunAt: string | null }>>("goals.listRhythms()");
      return rhythms.find((rhythm) => rhythm.id === made.id)?.lastRunAt !== null;
    }, 30_000);
    // Removed while its page is showing: it leaves the list without a reload.
    await w().clickWhenVisible({ nameContains: "目标与定时任务", role: "button" });
    await w().waitForText("验收模型建的定时任务", 10_000);
    await bridge(`goals.deleteRhythm(${JSON.stringify(made.id)})`);
    // The sidebar still names the conversation the run left behind; the card itself is what leaves.
    await until(async () => (await w().count({ name: "编辑定时任务 验收模型建的定时任务" })) === 0);
    await w().screenshot("S3-rhythm-made-and-run");
  });

  test("S4 没人守着的定时任务碰上要你拍板的一步：交给你决定并留一行通知，不冒充跑完，也不算失败；你表了态它才收场", async () => {
    // The run happens in the conversation that is open, so what a person sees while it runs is checked too.
    await returnToCurrentConversation(w());
    await w().waitFor({ css: "textarea" }, 20_000);
    const open = await currentThread(bridge);
    const goal = await bridge<{ id: string }>(
      `goals.upsertGoal(${JSON.stringify({ title: "验收等你决定", objective: "把结果推上去", workspacePath: app.dirs.workspace, threadId: open.id })})`,
    );
    const rhythm = await bridge<{ id: string }>(
      `goals.upsertRhythm(${JSON.stringify({ title: "验收等你决定", cronExpr: "0 9 * * *", prompt: "把结果推上去。", goalId: goal.id })})`,
    );
    app.model.clear();
    app.model.enqueue(call("o1", "bash", { command: "git push origin main" }));
    app.model.whenEmpty(() => ({ text: "其余做完了，推送等你决定。" }));
    // The run comes from the schedule: nobody is at a card to answer it, whoever has the page open.
    await bridge(`goals.triggerRhythmNow(${JSON.stringify(rhythm.id)})`);
    await until(async () => {
      const current = (await bridge<Array<{ id: string; lastStatus: string | null }>>("goals.listRhythms()")).find((item) => item.id === rhythm.id);
      return current?.lastStatus === "needs_user";
    }, 30_000);

    // The step did not run: the model was told so, in as many words — and told that it was put before
    // the person, who can let it through from there (until 2026-12-26 it was only parked and described).
    const told = toolTexts(app.model).join("\n");
    expect(told).toContain("这次操作没有执行");
    expect(told).toContain("这一步已经交给本人批准");
    expect(told).not.toContain("does not appear to be a git repository");

    // The schedule says how its run ended, and is neither struck nor taken off its schedule.
    const after = (await bridge<Array<Record<string, unknown>>>("goals.listRhythms()")).find((item) => item.id === rhythm.id);
    expect(after?.lastThreadId).toBe(open.id);
    expect(after?.consecutiveFailures).toBe(0);
    expect(after?.enabled).toBe(true);
    expect(String(after?.lastError)).toContain("有 1 步在等你决定");

    // While it ran, the conversation said the step waits for the person — not that it failed — and
    // shows the step itself, with the word that lets it through.
    const saysItWaits = async (): Promise<void> => {
      await w().waitForText("运行命令 等你决定：", 10_000);
      await w().waitForText("1 项等你决定", 10_000);
      expect((await w().text()).includes("项失败")).toBe(false);
    };
    await w().waitForText("其余做完了，推送等你决定。", 10_000);
    await saysItWaits();
    const card = { role: "region", name: "等你决定的操作" };
    await w().waitFor(card, 10_000);
    await w().waitForText("git push origin main", 10_000);
    await w().screenshot("S4-conversation-while-it-ran");

    // One row says what waits and where, and is the step itself: no card was asked for while nobody
    // watched, and the run is not reported as failed.
    const feed = await bridge<{ items: readonly { id: string; kind: string; title: string; detail?: string; count: number; target?: { ref?: string } }[] }>("notifications.page()");
    const kinds = feed.items.map((item) => item.kind);
    expect(kinds).not.toContain("needs_user");
    expect(kinds).not.toContain("rhythm_failed");
    const rowsForSteps = (items: readonly { target?: { ref?: string } }[]): number => items.filter((item) => item.target?.ref?.startsWith("proposal:")).length;
    const row = feed.items.find((item) => item.target?.ref?.startsWith("proposal:"));
    if (!row) throw new Error("The step that waits left no row of its own.");
    expect(rowsForSteps(feed.items)).toBe(1);
    const proposals = await bridge<Array<{ id: string; status: string; threadId: string; toolName: string }>>("proposals.listByThread(" + JSON.stringify(open.id) + ")");
    expect(proposals).toMatchObject([{ status: "pending", threadId: open.id, toolName: "bash" }]);
    expect(row).toMatchObject({ kind: "approval", count: 1, target: { page: "chat", ref: `proposal:${proposals[0]!.id}` } });
    expect(row.title).toContain("等你决定：");
    expect(row.title).toContain("git push origin main");

    // The page that is open says so by itself.
    await w().clickWhenVisible({ nameContains: "目标与定时任务", role: "button" });
    await w().waitForText("有步骤等你决定", 10_000);
    await w().waitForText("有 1 步在等你决定", 10_000);
    await w().screenshot("S4-schedule-waits-for-you");

    // The row is the way back to the conversation, and carries the word that may be said on it. Being
    // looked at is not an answer: until 2026-12-26 a click cleared the row and the step with it.
    const rowLocator = { css: `[data-notification-id="${row.id}"]` };
    await w().clickWhenVisible({ name: "通知" });
    await w().waitFor({ name: "批准", within: rowLocator }, 10_000);
    await w().waitFor({ name: "打回修改", within: rowLocator }, 10_000);
    await w().screenshot("S4-the-step-in-notifications");
    const rowsBefore = (await bridge<{ items: readonly unknown[] }>("notifications.page()")).items.length;
    await w().clickWhenVisible({ css: `${rowLocator.css} button` });
    await w().waitForText("其余做完了，推送等你决定。", 10_000);
    await saysItWaits();
    await w().screenshot("S4-the-step-in-its-conversation");
    expect((await bridge<{ items: readonly unknown[] }>("notifications.page()")).items).toHaveLength(rowsBefore);

    // Refused: the step is done with, the row that stood for it goes, and the schedule stops saying it
    // waits (until 2026-12-26 it went on saying so until its next run).
    await bridge(`proposals.decide(${JSON.stringify(proposals[0]!.id)}, "denied")`);
    await until(async () => rowsForSteps((await bridge<{ items: readonly { target?: { ref?: string } }[] }>("notifications.page()")).items) === 0, 10_000);
    expect((await bridge<Array<{ status: string }>>("proposals.listByThread(" + JSON.stringify(open.id) + ")"))[0]?.status).toBe("denied");
    await until(async () => {
      const current = (await bridge<Array<{ id: string; lastStatus: string | null; lastError: string | null }>>("goals.listRhythms()")).find((item) => item.id === rhythm.id);
      return current?.lastStatus === "completed" && current.lastError === null;
    }, 10_000);
    // The page that is open says so by itself, without being read again.
    await until(async () => !(await w().text()).includes("有步骤等你决定"), 10_000);
    await w().screenshot("S4-nothing-waits-anymore");

    await bridge(`goals.deleteRhythm(${JSON.stringify(rhythm.id)})`);
    await bridge(`goals.deleteGoal(${JSON.stringify(goal.id)})`);
  });

  test("S5 目标的定时任务：到点做什么可以不写，留空就按默认推进一步；写了，就以写的为准", async () => {
    const open = await currentThread(bridge);
    const goal = await bridge<{ id: string }>(
      `goals.upsertGoal(${JSON.stringify({ title: "验收推进一步", objective: "每周往前走一步", workspacePath: app.dirs.workspace, threadId: open.id })})`,
    );
    await w().clickWhenVisible({ nameContains: "目标与定时任务", role: "button" });
    await w().clickWhenVisible({ name: "新建定时任务" });
    await w().waitForText("新建定时触发器", 5_000);
    // Until 2026-12-26 a goal's schedule had no place to say what its run should do, and what it was
    // asked was fixed words that only asked it to look and report.
    await w().clickWhenVisible({ role: "radio", name: "推进目标" });
    await w().waitForText("到点让它为这个目标做什么（可选）", 5_000);
    await w().screenshot("S5-schedule-for-a-goal-asks-nothing");
    await w().clickWhenVisible({ name: "保存触发器" });

    const title = "定期推进：验收推进一步";
    await w().waitForText(title, 10_000);
    type Row = { id: string; title: string; prompt: string; targetRef: string | null; lastRunAt: string | null; lastStatus: string | null };
    const rowOf = async (): Promise<Row | undefined> =>
      (await bridge<Row[]>("goals.listRhythms()")).find((rhythm) => rhythm.targetRef === `goal:${goal.id}`);
    const made = await rowOf();
    if (!made) throw new Error("The schedule was not saved.");
    expect(made).toMatchObject({ title, prompt: "" });

    const runOnce = async (reply: string): Promise<Record<string, unknown>[]> => {
      const before = await rowOf();
      app.model.clear();
      app.model.enqueue({ text: reply });
      const from = app.model.requests.length;
      await bridge(`goals.triggerRhythmNow(${JSON.stringify(made.id)})`);
      await until(async () => {
        const now = await rowOf();
        return now?.lastRunAt !== before?.lastRunAt && now?.lastStatus === "completed";
      }, 60_000);
      return app.model.requests.slice(from);
    };

    // Left out: the run is asked to move the goal one real step and leave something to check — in the
    // request as it was really made. Only what this run was asked is read: the conversation it
    // continues carries what the runs before it were asked.
    const label = `定时任务：${title}`;
    const askOf = (requests: Record<string, unknown>[]): string => {
      const messages = (requests[requests.length - 1]?.messages as Array<{ role?: string; content?: unknown }> | undefined) ?? [];
      const asks = messages.filter((message) => message.role === "user" && JSON.stringify(message.content).includes(label));
      return JSON.stringify(asks[asks.length - 1]?.content ?? "");
    };

    const ask = askOf(await runOnce("往前走了一步。"));
    expect(ask).toContain("请推进目标「验收推进一步」");
    expect(ask).toContain("留下可核查的结果");

    // Written on the schedule: the run is asked that instead.
    await w().clickWhenVisible({ name: `编辑定时任务 ${title}` });
    await w().waitForText("编辑定时触发器", 5_000);
    await w().fill({ role: "textbox", name: "到点让它为这个目标做什么" }, "只整理这周已完成的任务，不发起任何对外操作。");
    await w().screenshot("S5-schedule-for-a-goal-with-words");
    await w().clickWhenVisible({ name: "保存触发器" });
    await until(async () => (await rowOf())?.prompt === "只整理这周已完成的任务，不发起任何对外操作。", 10_000);

    const written = askOf(await runOnce("整理好了。"));
    expect(written).toContain("只整理这周已完成的任务，不发起任何对外操作。");
    expect(written).not.toContain("请推进目标「验收推进一步」");

    await bridge(`goals.deleteRhythm(${JSON.stringify(made.id)})`);
    await bridge(`goals.deleteGoal(${JSON.stringify(goal.id)})`);
  }, 180_000);

  // The two halves were one test until 2026-12-26, when a step nobody could approve became a step the
  // person decides on. This half verifies non-blocking page starts and the card's persisted outcome.
  test("S4b 页面立即执行：非阻塞启动；等你决定和失败都写回定时任务卡片", async () => {
    await returnToCurrentConversation(w());
    await w().waitFor({ css: "textarea" }, 20_000);
    const open = await currentThread(bridge);
    const goal = await bridge<{ id: string }>(
      `goals.upsertGoal(${JSON.stringify({ title: "验收等你决定", objective: "把结果推上去", workspacePath: app.dirs.workspace, threadId: open.id })})`,
    );
    const rhythm = await bridge<{ id: string }>(
      `goals.upsertRhythm(${JSON.stringify({ title: "验收等你决定", cronExpr: "0 9 * * *", prompt: "把结果推上去。", goalId: goal.id })})`,
    );

    // The page starts the run non-blockingly. Its card, not a completion toast, is the durable outcome surface.
    app.model.clear();
    app.model.enqueue(call("p2", "bash", { command: "git push origin main" }));
    app.model.whenEmpty(() => ({ text: "其余做完了，推送等你决定。" }));
    await w().clickWhenVisible({ nameContains: "目标与定时任务", role: "button" });
    await w().clickWhenVisible({ name: "立即执行", role: "button" });
    await w().waitForText("已启动「验收等你决定」", 5_000);
    const rhythmCard = { css: `div[data-resource-ref="rhythm:${rhythm.id}"].rounded-2xl` };
    await until(async () => {
      const rhythms = await bridge<Array<{ id: string; lastStatus: string | null }>>("goals.listRhythms()");
      return rhythms.find((item) => item.id === rhythm.id)?.lastStatus === "needs_user";
    }, 30_000);
    await w().waitForText("有步骤等你决定", 10_000);
    const waitingCard = (await w().textOf(rhythmCard)) ?? "";
    expect(waitingCard).toContain("有步骤等你决定");
    expect(waitingCard).not.toContain("执行失败");
    expect(waitingCard).not.toContain("已触发并完成");
    await w().screenshot("S4-run-asked-for-from-the-page");

    // A later failure is written to the same card; the page's start request itself was accepted.
    app.model.clear();
    app.model.whenEmpty(() => ({ status: 400 }));
    await w().clickWhenVisible({ name: "立即执行", role: "button" });
    await w().waitForText("已启动「验收等你决定」", 5_000);
    await until(async () => {
      const rhythms = await bridge<Array<{ id: string; lastStatus: string | null }>>("goals.listRhythms()");
      return rhythms.find((item) => item.id === rhythm.id)?.lastStatus === "failed";
    }, 60_000);
    await w().waitForText("状态说明：", 10_000);
    const failedCard = (await w().textOf(rhythmCard)) ?? "";
    expect(failedCard).toContain("状态说明：");
    expect(failedCard).not.toContain("Error invoking remote method");
    expect(failedCard).not.toContain("jinn:goals");
    expect(await w().textOf({ css: "[data-sonner-toast][data-type='error']" })).toBeNull();
    await w().screenshot("S4-run-failed-from-the-page");
    await bridge(`goals.deleteRhythm(${JSON.stringify(rhythm.id)})`);
    await bridge(`goals.deleteGoal(${JSON.stringify(goal.id)})`);
  });
});
