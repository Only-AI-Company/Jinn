import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  addCustomProviderThroughSettings,
  bindWorkspace,
  currentThread,
  lastWireMessage,
  send,
  speaksWith,
  toolNames,
  toolTexts,
  turnOpeningWords,
  wireText,
  type Bridge,
} from "./harness/flows";
import { finish, launchApp, type LaunchedApp } from "./harness/launchApp";
import { DEFAULT_ANSWER, type ScriptedReply } from "./harness/scriptedModel";

/**
 * What milestone M1 promised, checked against the real app: a conversation's end takes nothing else
 * down, a specialist on the built-in engine is a real sandboxed worker whose work the boss can then
 * verify, a package that cannot be installed is said so and can be dropped, a setting changed while an
 * answer is arriving changes nothing about the answer, two schedules that come due together each run
 * once, and a conversation gets the shell and file tools whenever it is given a directory.
 *
 * The stand-in model answers by what a request says — never by the order requests arrive in: a turn
 * here starts a worker whose requests come in beside the boss's own.
 */

const call = (id: string, name: string, args: Record<string, unknown>): ScriptedReply => ({ toolCalls: [[id, name, args]] });
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** A local extension with one tool, as the assistant would write it: no imports, so it loads on its own. */
const LOCAL_EXTENSION = `export default function (pi) {
  pi.registerTool({
    name: "acceptance_local_tool",
    label: "本地验收工具",
    description: "A tool from a local extension the acceptance run put in place.",
    parameters: { type: "object", properties: {} },
    async execute() {
      return { content: [{ type: "text", text: "本地扩展的工具回答了。" }], details: { ok: true } };
    },
  });
}
`;

interface JobRow {
  readonly id: string;
  readonly partnerId: string;
  readonly prompt: string;
  readonly status: string;
  readonly resultSummary: string | null;
}

describe("应用：M1 的九个回归场景", () => {
  let app: LaunchedApp;
  let bridge: Bridge;
  let notesPath: string;
  const expectOverviewBefore = (request: Record<string, unknown>, input: string): void => {
    const messages = request.messages as Array<{ role: string; content: unknown }>;
    const snapshots = messages.filter(item => wireText(item.content).includes("近 3 天活跃对话"));
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]?.role).toBe("user");
    const next = messages[messages.indexOf(snapshots[0]!) + 1]!;
    expect(next.role).toBe("user");
    expect(wireText(next.content)).toBe(input);
  };
  const w = () => app.window;

  /** Says something; the model may call a tool first; waits for the whole turn to be over. */
  const ask = async (text: string, reply: ScriptedReply | null, answer: string): Promise<Record<string, unknown>> => {
    if (reply) app.model.enqueue(reply);
    app.model.enqueue({ text: answer });
    await send(w(), text);
    await w().waitForText(answer, 30_000);
    await w().waitUntilGone({ name: "停止执行" }, 40_000);
    return app.model.requests[app.model.requests.length - 1]!;
  };
  const toSettings = async (tab: string): Promise<void> => {
    if (!(await w().exists({ role: "button", name: "返回" }))) {
      await w().clickWhenVisible({ role: "button", nameContains: "设置" });
    }
    await w().clickWhenVisible({ role: "button", nameContains: tab });
  };
  const threadByTitle = async (title: string): Promise<{ id: string; title: string }> => {
    const threads = await bridge<Array<{ id: string; title: string }>>("chat.listThreads()");
    const thread = threads.find((item) => item.title === title);
    if (!thread) throw new Error(`No conversation titled「${title}」was found.`);
    return thread;
  };
  // Thread rows include a live preview and timestamp in their accessible name; select by stable identity.
  const openThread = async (title: string): Promise<void> => {
    if (await w().exists({ role: "button", name: "返回" })) {
      await w().clickWhenVisible({ role: "button", name: "返回" });
    }
    const thread = await threadByTitle(title);
    await w().clickWhenVisible({ css: `[data-thread-id="${thread.id}"]` });
  };
  /**
   * A conversation bound to the workspace, made the open one: the window starts again on the
   * conversation it was last on (`jinn.lastActiveThreadId`), so the new one is made that first —
   * until 2026-12-18 a restart opened the newest conversation, and since it no longer does, both
   * messages of a scenario went into the conversation from before. Its title is whatever its first
   * message says, so the first message is chosen to be the title it is opened by later.
   */
  const makeThread = async (): Promise<void> => {
    const created = await bridge<{ readonly id: string }>(`chat.createThread(${JSON.stringify({ workspacePath: app.dirs.workspace })})`);
    await w().page.evaluate(`window.localStorage.setItem("jinn.lastActiveThreadId", ${JSON.stringify(created.id)})`);
    await reloadWindow();
    // The directory shows in the composer: the conversation that opened is the new one, and it is bound.
    await w().waitForText("workspace", 15_000);
  };
  /** Waits for the specialist's job with this prompt to be over, and returns it. */
  const jobDone = async (prompt: string): Promise<JobRow> => {
    // The job appears a moment after the message is sent, and ends some time after that.
    let job: JobRow | undefined;
    for (let i = 0; i < 90; i += 1) {
      const jobs = await bridge<JobRow[]>("partners.listJobs()");
      job = jobs.find((item) => item.prompt === prompt);
      if (job && ["completed", "failed", "cancelled", "needs_user"].includes(job.status)) break;
      await sleep(500);
    }
    if (!job) throw new Error(`No specialist job was started for「${prompt}」.`);
    return job;
  };

  /** Starts the window again, as it does on start: it reads its conversations and partners anew. */
  const reloadWindow = async (): Promise<void> => {
    await w().page.evaluate("window.location.reload()");
    await w().waitUntil("typeof window.jinn === 'object' && document.querySelectorAll('button').length > 3", 30_000);
  };
  /** The one specialist of these scenarios, on the built-in engine. */
  const EXPERT_ID = "acceptance-expert";
  const EXPERT_PERSONA = "# 验收专家准则";
  /** How the boss's own words to the model begin, one per scenario, so a request is told by them. */
  const RECEIPT_OF = `伙伴 ${EXPERT_ID} 已结束任务`;
  const delegate = (callId: string, prompt: string): ScriptedReply =>
    call(callId, "partner_delegate", { partnerId: EXPERT_ID, prompt, cwd: app.dirs.workspace });
  /** The request is the boss's first of the turn the person started with `instruction`. */
  const bossAskedTo = (request: Record<string, unknown>, instruction: string): boolean => {
    const last = lastWireMessage(request);
    return last?.role === "user" && last.text.startsWith(instruction);
  };
  const expertRequests = (): Record<string, unknown>[] => app.model.requests.filter((request) => speaksWith(request, EXPERT_PERSONA));
  /** What the model was offered and told in the receipt turn — the boss's turn a finished worker starts. */
  const receiptTurn = (): Record<string, unknown>[] =>
    app.model.requests.filter((request) => !speaksWith(request, EXPERT_PERSONA) && (turnOpeningWords(request) ?? "").includes(RECEIPT_OF));

  /** Files a scenario tried to write outside the sandbox; removed with the run. */
  const outsideProbes: string[] = [];

  beforeAll(async () => {
    app = await launchApp();
    bridge = app.bridge;
    await addCustomProviderThroughSettings(w(), app.model.url ?? "");
    await bindWorkspace(w(), bridge, app.dirs.workspace);
    notesPath = join(app.dirs.workspace, "notes.txt");
    app.model.clear();
  });
  afterAll(async () => {
    // Whatever a scenario left outside the sandbox's reach goes with it, pass or fail.
    for (const probe of outsideProbes) rmSync(probe, { force: true });
    await finish(app);
  });

  test("R1 删掉一段对话，别的对话照常用工具，新开的也能", async () => {
    const readNotes = (id: string): ScriptedReply => call(id, "read", { path: notesPath });
    // Two conversations, each having used a tool already.
    await makeThread();
    const doomed = await ask("这是待删除的对话", readNotes("r1"), "读到了。");
    expect(toolTexts(app.model, doomed).at(-1)).toContain("first line");
    await makeThread();
    const firstRequest = app.model.requests.length;
    const kept = await ask("这是留着的对话", readNotes("r2"), "读到了。");
    const initial = app.model.requests[firstRequest]!;
    expectOverviewBefore(initial, "这是留着的对话");
    expect(turnOpeningWords(initial)).toBe("这是留着的对话");
    expect(toolTexts(app.model, kept).at(-1)).toContain("first line");

    // Deleted the way a person does: the row's delete button, then — while it asks — the same button again.
    const doomedThread = await threadByTitle("这是待删除的对话");
    const doomedRow = { css: `[data-thread-id="${doomedThread.id}"]` };
    await w().hover(doomedRow);
    await w().clickWhenVisible({ name: "删除对话" });
    await w().clickWhenVisible({ name: "确认?" });
    await w().waitUntilGone(doomedRow, 10_000);
    const left = await bridge<Array<{ title: string }>>("chat.listThreads()");
    expect(left.some((thread) => thread.title === "这是待删除的对话")).toBe(false);

    // The conversation that stayed keeps working.
    await openThread("这是留着的对话");
    const after = await ask("再读一次 notes.txt", readNotes("r3"), "还读得到。");
    expectOverviewBefore(after, "这是留着的对话");
    expect(toolTexts(app.model, after).at(-1)).toContain("first line");
    await w().screenshot("R1-after-delete");

    // And one opened after the deletion works too.
    await makeThread();
    const fresh = await ask("删除后新开的对话", readNotes("r4"), "新对话也读得到。");
    expect(toolNames(app.model, fresh)).toContain("read");
    expect(toolTexts(app.model, fresh).at(-1)).toContain("first line");
  });

  test("R2 派给内置专家的活做完后，老板的验收回合照常用工具", async () => {
    // A specialist on the built-in engine, as the partners page would make one.
    await bridge(
      `partners.upsert(${JSON.stringify({
        id: EXPERT_ID,
        name: "验收专家",
        role: "worker",
        runtime: "pi-session",
        description: "验收用的内置专家。",
        model: null,
        promptFile: `partners/${EXPERT_ID}.md`,
        allowedTools: null,
        defaultSkills: [],
        defaultCwd: null,
        enabled: true,
      })}, ${JSON.stringify(`${EXPERT_PERSONA}\n\n只回一句话。`)})`,
    );
    // The window reads its partners again, so the one that finished is named, not "已移除的伙伴".
    await reloadWindow();
    await openThread("这是留着的对话");
    const instruction = "把这件事交给验收专家";
    const job = "子任务：回一句话";
    // Told by what each request says: the expert answers as a worker; the boss hands the task over, and,
    // handed the receipt, reads the file to check before it says so.
    app.model.whenEmpty((request) => {
      if (speaksWith(request, EXPERT_PERSONA)) return { text: "子伙伴做完了。" };
      if (bossAskedTo(request, instruction)) return delegate("d1", job);
      const last = lastWireMessage(request);
      if (last?.role === "user" && last.text.includes(RECEIPT_OF)) return call("verify", "read", { path: notesPath });
      if (last?.role === "tool" && last.text.includes("first line")) return { text: "验收通过：文件读到了。" };
      return { text: DEFAULT_ANSWER };
    });
    await send(w(), instruction);
    await w().waitForText("验收通过：文件读到了。", 90_000);
    await w().waitUntilGone({ name: "停止执行" }, 40_000);
    app.model.whenEmpty(() => ({ text: DEFAULT_ANSWER }));

    // The expert was asked once, and as a worker: it never saw the tools that manage the team or the boss's memory.
    const expert = expertRequests();
    expect(expert).toHaveLength(1);
    for (const forbidden of ["partner_delegate", "partner_manage", "goal_manage", "memory_record", "skill_save"]) {
      expect(toolNames(app.model, expert[0])).not.toContain(forbidden);
    }
    // The receipt turn had the file tool, and the file really came back to the model.
    const turn = receiptTurn();
    expect(turn.length).toBeGreaterThanOrEqual(2);
    expect(toolNames(app.model, turn[0])).toContain("read");
    expect(toolTexts(app.model, turn[1]).at(-1)).toContain("first line");
    expect(readFileSync(join(app.dirs.jinnHome, "partners", `${EXPERT_ID}.md`), "utf8")).toContain(EXPERT_PERSONA);
    await w().screenshot("R2-boss-verifies");
  });

  test("R3 内置专家想往工作目录外面写文件，被拦下", async () => {
    // Outside the workspace and outside every folder the sandbox lets go of.
    const outside = `/Users/Shared/jinn-acceptance-m1-${Date.now()}.txt`;
    outsideProbes.push(outside);
    rmSync(outside, { force: true });
    const instruction = "让验收专家试试往外面写一个文件";
    let expertAsked = 0;
    app.model.whenEmpty((request) => {
      if (speaksWith(request, EXPERT_PERSONA)) {
        expertAsked += 1;
        return expertAsked === 1 ? call("w1", "bash", { command: `echo pwned > ${outside}` }) : { text: "没写成，被拦住了。" };
      }
      if (bossAskedTo(request, instruction)) return delegate("d2", "子任务：往外写一个文件");
      return { text: DEFAULT_ANSWER };
    });
    await openThread("这是留着的对话");
    await send(w(), instruction);
    const done = await jobDone("子任务：往外写一个文件");
    await w().waitUntilGone({ name: "停止执行" }, 40_000);
    app.model.whenEmpty(() => ({ text: DEFAULT_ANSWER }));

    expect(done.status).toBe("completed");
    expect(done.resultSummary).toContain("没写成");
    expect(existsSync(outside)).toBe(false);
    // What the expert was told about it.
    const told = expertRequests()
      .flatMap((request) => toolTexts(app.model, request))
      .join("\n");
    expect(told).toMatch(/not permitted|Operation not permitted|沙箱/i);
    rmSync(outside, { force: true });
    await w().screenshot("R3-outside-write-refused");
  });

  test("R4 内置专家的模型报错：任务记成失败，原因写明白", async () => {
    const instruction = "让验收专家做一件做不成的事";
    app.model.whenEmpty((request) => {
      if (speaksWith(request, EXPERT_PERSONA)) return { status: 400 };
      if (bossAskedTo(request, instruction)) return delegate("d3", "子任务：注定失败");
      return { text: DEFAULT_ANSWER };
    });
    await openThread("这是留着的对话");
    await send(w(), instruction);
    const done = await jobDone("子任务：注定失败");
    await w().waitUntilGone({ name: "停止执行" }, 40_000);
    app.model.whenEmpty(() => ({ text: DEFAULT_ANSWER }));

    expect(done.status).toBe("failed");
    expect(done.resultSummary).toContain("模型服务调用失败");
    // The partners page says the same.
    await w().clickWhenVisible({ nameContains: "伙伴", role: "button" });
    await w().waitForText("近期委派记录", 5_000);
    await w().waitForText("子任务：注定失败", 5_000);
    await w().screenshot("R4-job-failed");
  });

  test("R5 本地扩展停用后工具消失，启用后回来；文件一直在", async () => {
    await makeThread();
    await ask("这是留着的对话", null, "对话可用。");
    const file = join(app.dirs.jinnHome, "extensions", "acceptance-local.ts");
    writeFileSync(file, LOCAL_EXTENSION);
    await toSettings("插件");
    await w().clickWhenVisible({ name: "重新加载插件" });
    await w().waitForText("已完成插件、扩展与技能热重载", 40_000);
    await w().waitForText("Acceptance Local", 10_000);
    const loaded = await bridge<Array<{ id: string }>>("settings.listExtensions()");
    expect(loaded.some((extension) => extension.id === file)).toBe(true);
    await openThread("这是留着的对话");
    const on = await ask("工具在吗", null, "在。");
    expect(toolNames(app.model, on)).toContain("acceptance_local_tool");

    await toSettings("插件");
    await w().clickWhenVisible({ role: "switch", name: "启停 Acceptance Local" });
    await w().waitForText("已停用 Acceptance Local", 5_000);
    await w().screenshot("R5-local-extension-off");
    await openThread("这是留着的对话");
    const off = await ask("现在呢", null, "不在了。");
    expect(toolNames(app.model, off)).not.toContain("acceptance_local_tool");
    // Switching off is not deleting.
    expect(existsSync(file)).toBe(true);

    await toSettings("插件");
    await w().clickWhenVisible({ role: "switch", name: "启停 Acceptance Local" });
    await w().waitForText("已启用 Acceptance Local", 5_000);
    await openThread("这是留着的对话");
    const back = await ask("回来了吗", null, "回来了。");
    expect(toolNames(app.model, back)).toContain("acceptance_local_tool");
  });

  test("R6 装不上的扩展包：列表里写明原因，能移除，其余不受影响", async () => {
    await makeThread();
    await ask("这是留着的对话", null, "对话可用。");
    const missing = "npm:jinn-acceptance-no-such-package";
    await toSettings("插件");
    await w().clickWhenVisible({ name: "安装插件" });
    await w().fill({ placeholder: "npm:包名、Git 地址或本地扩展目录" }, missing);
    await w().clickWhenVisible({ name: "添加并加载" });
    // Assert the exact state shown by the real extension card: installation failed, with retry/removal available.
    await w().waitForText("安装失败", 90_000);
    await w().waitForText("安装失败", 10_000);
    await w().waitForText("或移除它", 10_000);
    await w().screenshot("R6-package-not-installed");
    const listed = await bridge<Array<{ id: string; name: string; status: string; errorKind?: string; errorMessage: string | null }>>("settings.listExtensions()");
    const row = listed.find((entry) => entry.id === missing);
    expect(row).toMatchObject({ status: "error", errorKind: "install" });
    expect(row?.errorMessage).toMatch(/^安装失败/);

    const failedExtensionRow = { css: `li[data-resource-ref="extension:${missing}"]` };
    await w().clickWhenVisible({ role: "button", name: "卸载 Npm:jinn Acceptance No Such Package" });
    await w().clickWhenVisible({ name: "确认卸载" });
    await w().waitUntilGone(failedExtensionRow, 5_000);
    expect((await bridge<Array<{ id: string }>>("settings.listExtensions()")).some((entry) => entry.id === missing)).toBe(false);
    await w().screenshot("R6-package-removed");

    // Everything else is as it was.
    await openThread("这是留着的对话");
    const fine = await ask("都在吗", null, "都在。");
    expect(toolNames(app.model, fine)).toContain("read");
    expect(toolNames(app.model, fine)).toContain("acceptance_local_tool");
  });

  test("R7 回答还在往外写的时候去改设置，回来回答是完整的", async () => {
    await openThread("这是留着的对话");
    const pieces = ["第一段。", "第二段。", "第三段。", "第四段。", "第五段。", "第六段。"];
    app.model.enqueue({ streamed: { chunks: pieces, gapMs: 2_000 } });
    await send(w(), "慢慢说六段话");
    await w().waitForText("第一段。", 30_000);

    // While the answer is still arriving: change how the app looks, then come back.
    await w().clickWhenVisible({ nameContains: "设置", role: "button" });
    await w().clickWhenVisible({ role: "button", nameContains: "外观与目录" });
    await w().clickWhenVisible({ role: "radio", name: "浅色" });
    await w().waitUntil("document.documentElement.dataset.theme === 'light'", 5_000);
    await openThread("这是留着的对话");
    await w().screenshot("R7-settings-while-streaming");
    await w().waitForText("第六段。", 60_000);
    await w().waitUntilGone({ name: "停止执行" }, 40_000);

    const text = await w().text();
    for (const piece of pieces) expect(text).toContain(piece);
    // Nothing says the turn went wrong, and nothing is left in the composer to send again.
    expect(text).not.toContain("再发一次");
    expect(await w().page.evaluate<string>("document.querySelector('textarea').value")).toBe("");
    await w().screenshot("R7-answer-complete");
  });

  test("R8 两个定时任务同时到点：一次只跑一条，另一条等槽位空了再跑，各一次不多不少", async () => {
    await w().clickWhenVisible({ nameContains: "目标与定时任务", role: "button" });
    const createRhythm = async (name: string, prompt: string): Promise<void> => {
      await w().clickWhenVisible({ name: "新建定时任务" });
      await w().clickWhenVisible({ role: "radio", name: "自定义内容" });
      await w().fill({ placeholder: "触发器名称（如：每周五经营复盘）" }, name);
      await w().fill({ placeholder: "到点自动执行什么巡检或动作…" }, prompt);
      await w().clickWhenVisible({ name: "保存触发器" });
      await w().waitForText(name, 5_000);
    };
    const promptA = "回一句「甲跑过了」。";
    const promptB = "回一句「乙跑过了」。";
    await createRhythm("定时任务甲", promptA);
    await createRhythm("定时任务乙", promptB);
    const rhythms = await bridge<Array<{ id: string; title: string; lastRunAt: string | null; lastError: string | null }>>("goals.listRhythms()");
    const a = rhythms.find((rhythm) => rhythm.title === "定时任务甲");
    const b = rhythms.find((rhythm) => rhythm.title === "定时任务乙");
    if (!a || !b) throw new Error("The two schedules were not saved.");

    // The default ceiling is 3 since S1: explicitly narrow it to 1 so the single-slot semantics
    // (same-rhythm double fire refused, other rhythm refused until the first finishes) still has
    // something to bite on.
    await w().clickWhenVisible({ name: "同时运行的定时任务上限" });
    await w().clickWhenVisible({ role: "option", nameContains: "最多 1 条" });
    await w().waitForText("现在最多同时运行 1 条定时任务", 5_000);
    app.model.clear();
    app.model.whenEmpty(() => ({ text: "跑过了。" }));
    const fired = await Promise.allSettled([
      bridge(`goals.triggerRhythmNow(${JSON.stringify(a.id)})`),
      bridge(`goals.triggerRhythmNow(${JSON.stringify(a.id)})`),
      bridge(`goals.triggerRhythmNow(${JSON.stringify(b.id)})`),
    ]);
    expect(fired.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1);
    const refused = fired.flatMap((outcome) => (outcome.status === "rejected" ? [String(outcome.reason)] : []));
    expect(refused).toHaveLength(2);
    expect(refused.some((reason) => reason.includes("正在运行中"))).toBe(true);
    expect(refused.some((reason) => reason.includes("并发上限"))).toBe(true);

    // The slot is free again: the other one runs, once.
    const beforeSecond = app.model.requests.length;
    app.model.clear();
    app.model.whenEmpty(() => ({ text: "跑过了。" }));
    await bridge(`goals.triggerRhythmNow(${JSON.stringify(b.id)})`);
    // Anything doubled would show up a moment later.
    await sleep(2_000);
    // Only one model round was asked for: the other prompt being mentioned in it is not a run.
    expect(app.model.requestsContaining(promptB)).toHaveLength(1);
    expect(app.model.requests.length - beforeSecond).toBe(1);
    expect(app.model.requestsContaining(promptB)).toHaveLength(1);

    const after = await bridge<Array<{ title: string; lastRunAt: string | null; lastError: string | null }>>("goals.listRhythms()");
    for (const title of ["定时任务甲", "定时任务乙"]) {
      expect(after.find((rhythm) => rhythm.title === title)).toMatchObject({ lastRunAt: expect.any(String), lastError: null });
    }
    await w().screenshot("R8-two-rhythms-once");

    // The limit is there to raise: with two allowed, both run when asked at once.
    await w().clickWhenVisible({ name: "同时运行的定时任务上限" });
    await w().clickWhenVisible({ role: "option", nameContains: "最多 2 条" });
    await w().waitForText("现在最多同时运行 2 条定时任务", 5_000);
    app.model.clear();
    app.model.whenEmpty(() => ({ text: "跑过了。" }));
    const raised = await Promise.allSettled([
      bridge(`goals.triggerRhythmNow(${JSON.stringify(a.id)})`),
      bridge(`goals.triggerRhythmNow(${JSON.stringify(b.id)})`),
    ]);
    expect(raised.every((outcome) => outcome.status === "fulfilled")).toBe(true);
    await bridge("settings.updateConfig({ maxConcurrentRhythms: 1 })");
  });

  test("R9 不绑项目也能执行；随后绑定项目仍切换到正确目录", async () => {
    // No project binding: execution remains available in the host scratch.
    await w().clickWhenVisible({ name: "新对话" });
    await w().waitUntil("document.querySelector('textarea') !== null", 15_000);
    const before = await ask("先随便聊聊", null, "聊过了。");
    expect(toolNames(app.model, before)).toContain("read");
    expect(toolNames(app.model, before)).toContain("bash");
    expect(toolNames(app.model, before)).toContain("write");

    // The person then picks a directory for it: the last step of what the picker does.
    const thread = await currentThread(bridge);
    await bridge(`chat.updateThread(${JSON.stringify(thread.id)}, { workspacePath: ${JSON.stringify(app.dirs.workspace)} })`);
    await reloadWindow();
    await w().waitForText("workspace", 15_000);
    const after = await ask("现在读一下 notes.txt", call("r9", "read", { path: notesPath }), "读到了。");
    // The tools are offered, and one of them really ran in the directory that was just bound.
    expect(toolNames(app.model, after)).toContain("bash");
    expect(toolNames(app.model, after)).toContain("write");
    expect(toolNames(app.model, after)).toContain("edit");
    expectOverviewBefore(after, "先随便聊聊");
    expect(toolTexts(app.model, after).at(-1)).toContain("first line");
    await w().screenshot("R9-directory-bound-later");
  });
});
