import { decodePromptEnvelope } from "../../src/main/pi/envelope";
import type { ManagedExtensionInfo } from "@shared/domain";
import { returnToCurrentConversation } from "./harness/flows";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { addCustomProviderThroughSettings, bindWorkspace, composer, lastUserText, send, toolReceipt, toolResults, turnOpeningWords, wireText } from "./harness/flows";
import { finish, launchApp, type LaunchedApp } from "./harness/launchApp";
import { DEFAULT_ANSWER, type ScriptedModel } from "./harness/scriptedModel";

const PNG_1X1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

const draft = (app: LaunchedApp): Promise<string> => app.window.page.evaluate<string>("document.querySelector('textarea').value");
const activeThreadId = (app: LaunchedApp): Promise<string> =>
  app.window.page.evaluate<string>("document.querySelector('[data-resource-ref^=\"thread:\"] textarea')?.closest('[data-resource-ref]')?.getAttribute('data-resource-ref')?.slice(7) ?? ''");

describe("应用：对话", () => {
  let app: LaunchedApp;
  let notesPath: string;

  beforeAll(async () => {
    app = await launchApp();
    await addCustomProviderThroughSettings(app.window, app.model.url ?? "");
    await bindWorkspace(app.window, app.bridge, app.dirs.workspace);
    notesPath = join(app.dirs.workspace, "notes.txt");
    app.model.clear();
  });
  afterEach(() => {
    app.model.clear().whenEmpty(() => ({ text: DEFAULT_ANSWER }));
  });
  afterAll(async () => {
    await finish(app);
  });

  test("C1 发出去马上显示，不等模型；回答来了才结束", async () => {
    const w = app.window;
    app.model.enqueue({ text: "来了。", delayMs: 2_500 });
    const t0 = Date.now();
    await send(w, "第一条");
    await w.waitForText("第一条", 5_000);
    const shownAfter = Date.now() - t0;
    expect(shownAfter).toBeLessThan(1_500);
    expect(await w.exists({ name: "停止执行" })).toBe(true);
    await w.waitForText("来了。", 10_000);
    await w.waitUntilGone({ name: "停止执行" });
    expect(await draft(app)).toBe("");
    await w.screenshot("C1-reply");
  });

  test("C2 模型调用工具：步骤卡片说人话，结果真的交回了模型", async () => {
    const w = app.window;
    app.model.enqueue({ toolCalls: [["call_read", "read", { path: notesPath }]] }, { text: "文件有两行。" });
    await send(w, "读一下 notes.txt");
    await w.waitForText("文件有两行。", 20_000);
    expect(toolResults(app.model)).toContain("first line");
    await w.waitForText("已执行 1 个步骤");
    expect(await w.textOf({ role: "button", nameContains: "已执行 1 个步骤" })).toContain("读取文件");
    await w.screenshot("C2-tool-step");
  });

  test("C3 点停止：3 秒内停下，说清楚可能已经生效", async () => {
    const w = app.window;
    app.model.enqueue({ text: "不该出现的长回答", delayMs: 60_000 });
    const askedBefore = app.model.requests.length;
    await send(w, "说一个很长的故事");
    await w.waitForText("正在等待模型回应", 10_000);
    // The stand-in takes a request as it reaches it, and holds this answer back for a minute. Stop
    // only once it has: stopped earlier, the request never arrives, and the held answer stays queued
    // for whatever is asked next (seen once in six runs on 2026-12-18, and seven scenarios after it
    // failed while that next one waited the minute out).
    for (let waited = 0; app.model.requests.length <= askedBefore && waited < 100; waited += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(app.model.requests.length).toBe(askedBefore + 1);
    const t0 = Date.now();
    await w.click({ name: "停止执行" });
    await w.waitForText("已停止这一轮", 5_000);
    const stoppedAfter = Date.now() - t0;
    expect(stoppedAfter).toBeLessThan(3_000);
    expect(await w.text()).toContain("可能已经生效");
    expect(await w.text()).not.toContain("（本轮未生成文字回复）");
    await w.waitUntilGone({ name: "停止执行" });
    await w.waitForText("不该出现的长回答", 8_000).then(
      () => {
        throw new Error("停止之后迟到的回答仍然显示了出来");
      },
      () => undefined,
    );
    await w.screenshot("C3-stopped");
    // The conversation goes on afterwards.
    app.model.enqueue({ text: "接着来。" });
    await send(w, "继续聊");
    await w.waitForText("接着来。", 10_000);
  });

  test("C3b 模型长时间不回应：15 秒左右界面主动说明，并且能停", async () => {
    const w = app.window;
    app.model.enqueue({ text: "迟到的回答", delayMs: 60_000 });
    await send(w, "再等一次");
    await w.waitForText("秒没有回应", 25_000);
    expect(await w.text()).toContain("点「停止」");
    await w.screenshot("C3b-silence-hint");
    await w.click({ name: "停止执行" });
    await w.waitForText("已停止这一轮", 5_000);
    await w.waitUntilGone({ name: "停止执行" });
  });

  test("C4 执行中插话：回车加入等待队列，点击立即发送后模型收到", async () => {
    const w = app.window;
    const steering = "插话：顺便看看 README";
    const start = app.model.requests.length;
    // Inject during an actual in-flight model call. The UI can show "waiting"
    // before the first request, when Pi may still fold a steer into that input.
    app.model.enqueue({ toolCalls: [["c1", "read", { path: notesPath }]], delayMs: 4_000 });
    const receivedSteer = (request: Record<string, unknown>): boolean => {
      const envelope = decodePromptEnvelope(turnOpeningWords(request) ?? "");
      return envelope.source === "steer" && envelope.text === steering;
    };
    app.model.whenEmpty(request => receivedSteer(request)
      ? { text: "收到插话。" }
      : { text: "第二段。", delayMs: 4_000 });
    await send(w, "开始第二步");
    await w.waitForText("正在等待模型回应", 10_000);
    await expect.poll(() => app.model.requests.length, { timeout: 10_000 }).toBeGreaterThan(start);
    await send(w, steering);
    await w.clickWhenVisible({ name: "立即发送第 1 条等待消息" });
    await w.waitForText("插话：顺便看看 README", 5_000);
    expect(await w.text()).toContain(steering);
    await w.waitForText("收到插话。", 20_000);
    await w.waitUntilGone({ name: "停止执行" });
    const deliveries = app.model.requests.slice(start).filter(receivedSteer);
    expect(deliveries).toHaveLength(1);
    const messages = deliveries[0]!.messages as Array<{ role: string; content: unknown }>;
    expect(messages.filter(item => item.role === "user" &&
      decodePromptEnvelope(wireText(item.content)).text === steering)).toHaveLength(1);
    expect(toolReceipt(app.model, "c1")).toContain("first line");
    await w.screenshot("C4-steer");
  });

  test("C5 模型出错：说明发生了什么，原话放回输入框", async () => {
    const w = app.window;
    let failedInput: string | undefined;
    app.model.whenEmpty(request => {
      failedInput = turnOpeningWords(request);
      return { status: 500 };
    });
    await send(w, "这条会失败");
    await w.waitForText("本轮未能完成", 40_000);
    const text = await w.text();
    expect(failedInput).toBe("这条会失败");
    expect(text).toContain("放回输入框");
    // The stopped or failed reply itself is not also announced as an empty one.
    expect(text).not.toContain("（本轮未生成文字回复）");
    // Nothing is left to click: the words are back where they were typed, so Enter sends them again.
    expect(await w.exists({ name: "重发上一条" })).toBe(false);
    expect(await draft(app)).toBe("这条会失败");
    await w.screenshot("C5-model-failure");
    app.model.whenEmpty(() => ({ text: "又好了。" }));
    await w.press("Enter");
    await w.waitForText("又好了。", 10_000);
  });

  test("C6 回答被截断：给出「继续输出」，一点就接着写", async () => {
    const w = app.window;
    app.model.enqueue({ text: "写到一半", finish: "length" }, { text: "写完了。" });
    await send(w, "写一段");
    await w.clickWhenVisible({ name: "继续输出" }, 20_000);
    await w.waitForText("写完了。", 20_000);
    expect(lastUserText(app.model)).toBe("继续");
  });

  test("C7 附件：图片和文档发出去后输入框清空，内容真的到了模型", async () => {
    const w = app.window;
    const image = join(app.dirs.root, "pixel.png");
    const document_ = join(app.dirs.root, "说明.txt");
    writeFileSync(image, Buffer.from(PNG_1X1, "base64"));
    writeFileSync(document_, "附件正文：这是验收用的文本文件。");
    await w.setFiles({ name: "选择要附带的文件" }, [image, document_]);
    // An image keeps the name of the file it came from, and says how big it is.
    await w.waitFor({ name: "查看图片 pixel.png" }, 10_000);
    expect(await w.count({ name: "查看图片 图片.png" })).toBe(0);
    app.model.enqueue({ text: "两个文件都看到了。" });
    await send(w, "看看这两个文件");
    await w.waitForText("两个文件都看到了。", 20_000);
    // The Owner's complaint: files used to stay in the composer after sending.
    expect(await w.count({ name: "移除 pixel.png" })).toBe(0);
    expect(await w.count({ name: "移除 说明.txt" })).toBe(0);
    expect(await draft(app)).toBe("");
    expect(await w.count({ name: "查看图片 pixel.png" })).toBe(1);
    expect(await w.count({ name: "查看文件 说明.txt" })).toBe(1);
    const wire = JSON.stringify(app.model.requests);
    expect(wire).toContain("image_url");
    expect(wire).toContain("附件正文");
    await w.screenshot("C7-attachments");
  });

  test("C8 点击已发送的文件能打开预览，看完关闭", async () => {
    const w = app.window;
    await w.clickWhenVisible({ name: "查看文件 说明.txt" });
    await w.waitForText("附件正文", 10_000);
    await w.screenshot("C8-preview");
    await w.clickWhenVisible({ name: "关闭" });
    await w.waitUntilGone({ name: "复制文本" });
    await w.clickWhenVisible({ name: "查看图片 pixel.png" });
    await w.waitForText("pixel.png", 5_000);
    await w.screenshot("C8-image-preview");
    await w.clickWhenVisible({ name: "关闭" });
    await w.waitUntilGone({ text: "pixel.png" }, 5_000).catch(() => undefined);
    expect(w.errors()).toEqual([]);
  });

  test("F2 重新打开应用：带附件的那条消息还在，图片还是原来的文件名", async () => {
    await app.close();
    app = await launchApp({ dirs: app.dirs, model: app.model });
    const w = app.window;
    await w.waitForText("两个文件都看到了。", 15_000);
    expect(await w.count({ name: "查看图片 pixel.png" })).toBe(1);
    expect(await w.count({ name: "查看文件 说明.txt" })).toBe(1);
    await w.screenshot("F2-after-restart");
  });

  test("C9 对话去设置再返回：草稿、待发附件、工作目录和工作台展开状态都在，不发模型请求", async () => {
    const w = app.window;
    const beforeReqs = app.model.requests.length;
    const draftFile = join(app.dirs.root, "draft-note.txt");
    writeFileSync(draftFile, "尚未发送的附件草稿内容");

    await w.fill(composer(), "还没发出的报价草稿");
    await w.setFiles({ name: "选择要附带的文件" }, [draftFile]);
    await w.waitFor({ name: "移除 draft-note.txt" }, 10_000);
    await w.clickWhenVisible({ name: "打开工作台", role: "button" });
    await w.waitFor({ name: "收起工作台", role: "button" }, 5_000);

    await w.clickWhenVisible({ name: "设置" });
    await w.clickWhenVisible({ role: "button", nameContains: "外观与目录" });
    await w.waitForText("系统目录与工作目录", 10_000);
    await w.clickWhenVisible({ name: "返回", role: "button" });
    await w.waitForText("两个文件都看到了。", 10_000);

    expect(await draft(app)).toBe("还没发出的报价草稿");
    expect(await w.count({ name: "移除 draft-note.txt" })).toBe(1);
    expect(await w.exists({ name: "收起工作台", role: "button" })).toBe(true);
    expect(await w.text()).toContain(app.dirs.workspace.split("/").pop() ?? "workspace");
    expect(app.model.requests.length).toBe(beforeReqs);
    await w.screenshot("C9-settings-roundtrip-preserved");
  });

  test("C10 切换两个对话：草稿、待发附件和工作台展开状态各自独立，不串数据也不发模型请求", async () => {
    const w = app.window;
    const beforeReqs = app.model.requests.length;
    const threadAId = await activeThreadId(app);

    await w.clickWhenVisible({ name: "新对话", role: "button" });
    await w.waitUntil(`Boolean(document.querySelector('[data-resource-ref^="thread:"] textarea')) && !document.querySelector(${JSON.stringify(`[data-resource-ref="thread:${threadAId}"] textarea`)} )`, 10_000);
    const threadBId = await activeThreadId(app);
    expect(await w.count({ name: "移除 draft-note.txt" })).toBe(0);
    expect(await w.exists({ name: "打开工作台", role: "button" })).toBe(true);

    await w.fill(composer(), "对话 B 的草稿");
    if (await w.exists({ name: "展开侧栏" })) await w.clickWhenVisible({ name: "展开侧栏" });
    await w.clickWhenVisible({ css: `button[data-thread-id="${threadAId}"]` });
    await w.waitForText("两个文件都看到了。", 10_000);
    expect(await draft(app)).toBe("还没发出的报价草稿");
    expect(await w.count({ name: "移除 draft-note.txt" })).toBe(1);
    expect(await w.exists({ name: "收起工作台", role: "button" })).toBe(true);

    await w.clickWhenVisible({ css: `button[data-thread-id="${threadBId}"]` });
    await w.waitUntil("document.querySelector('textarea') && document.querySelector('textarea').value === '对话 B 的草稿'", 5_000);
    expect(await w.count({ name: "移除 draft-note.txt" })).toBe(0);
    expect(app.model.requests.length).toBe(beforeReqs);
    await w.screenshot("C10-thread-switch-isolated");
  });

  test("C11 会话详情面板：只读展示本对话关联的收件箱条目，点条目定位原文，Esc 关闭，全程零模型请求零写入", async () => {
    const w = app.window;
    const beforeReqs = app.model.requests.length;
    // An inbox item linked to THIS conversation — bound the way delegation does, through the same IPC.
    const created = await app.bridge<{ id: string }>(
      `inbox.capture(${JSON.stringify({ title: "详情面板里的报价核对", parts: [{ kind: "text", text: "北岸报价第二稿需要核对" }] })})`,
    );
    const currentId = await activeThreadId(app);
    await app.bridge(`inbox.updateStatus(${JSON.stringify(created.id)}, "unread", ${JSON.stringify(currentId)})`);

    await w.clickWhenVisible({ name: "打开会话详情" });
    await w.waitForText("详情面板里的报价核对", 10_000);
    await w.waitForText("待处理", 5_000);
    // That it is read-only is checked by what does not change (below), not by a notice: the panel's
    // "只读展示" line moved into its explanations of a failure.
    await w.screenshot("C11-session-detail");

    // Clicking the row routes through the existing inbox reference: the inbox page, row highlighted.
    // The row's accessible name is its whole line (title, badge, source), so match by containment.
    await w.clickWhenVisible({ nameContains: "详情面板里的报价核对" });
    await w.waitFor({ name: "选择 详情面板里的报价核对", role: "checkbox" }, 10_000);
    expect(await w.count({ name: "选择 详情面板里的报价核对", role: "checkbox" })).toBe(1);

    // Back to the conversation: exact name "对话" hits the nav item, never the "新对话" CTA above it.
    await returnToCurrentConversation(w);
    await w.waitUntil("Boolean(document.querySelector('textarea'))", 10_000);
    const [item] = await app.bridge<Array<{ status: string }>>(`inbox.list("unread")`);
    expect(item?.status).toBe("unread");

    // Reopen and close with Escape only.
    await w.clickWhenVisible({ name: "打开会话详情" });
    await w.waitForText("详情面板里的报价核对", 10_000);
    await w.press("Escape");
    await w.waitUntilGone({ name: "关闭会话详情" }, 5_000);
    expect(await w.exists({ name: "打开会话详情" })).toBe(true);
    expect(app.model.requests.length).toBe(beforeReqs);
    await w.screenshot("C11-session-detail-closed");
  });

  test("C12 当前上下文摘要：一次真实组装后 IPC 与详情面板给出区块名与技能名，永不出现提示词正文，且模型请求次数与内容不受观测影响", async () => {
    const w = app.window;
    // This file's app starts with the untouched default MEMORY.md, which reads as empty (no memory
    // section is assembled). Seed real memory through the memory page's own save path so the
    // assembly genuinely carries the memory section for the parity assertions below.
    await app.bridge(`memory.saveMain(${JSON.stringify("验收记忆：回答永远结论先行。")})`);
    // A real turn: the summary is recorded by the same prompt assembly the model actually saw.
    const beforeReqs = app.model.requests.length;
    app.model.enqueue({ text: "摘要验收回答。" });
    await send(w, "随便说一句触发组装");
    await w.waitForText("摘要验收回答。", 30_000);
    await w.waitUntilGone({ name: "停止执行" }, 40_000);
    // The observation added nothing to the wire: the same single request the reply needed.
    expect(app.model.requests.length).toBe(beforeReqs + 1);

    const current = { id: await activeThreadId(app) };
    const summary = await app.bridge<{
      outline: { sectionNames: string[]; skills: Array<{ name: string }>; contextFiles: Array<{ path: string; chars: number }> } | null;
      compaction: unknown;
    } | null>(`chat.getContextSummary(${JSON.stringify(current.id)})`);
    expect(summary).not.toBeNull();
    expect(summary?.outline).not.toBeNull();
    expect(summary?.outline?.sectionNames.length).toBeGreaterThan(0);
    // The assembly carried the seeded memory section — and the outline names it without its body.
    expect(summary?.outline?.sectionNames).toContain("memory");
    // Names only: no section body, no memory file content, ever.
    const raw = JSON.stringify(summary);
    expect(raw).not.toContain("验收记忆");
    expect(raw).not.toContain("## 用户长期记忆");
    // The panel shows the same facts.
    await w.clickWhenVisible({ name: "打开会话详情" });
    // The panel's names as they read since 65c519f9 (「当前上下文」and「提示词结构（」are gone).
    await w.waitForText("上下文与资源", 10_000);
    await w.waitForText("最近模型请求", 10_000);
    await w.waitForText("长期记忆", 5_000);
    await w.screenshot("C12-context-summary-panel");
    await w.press("Escape");
    await w.waitUntilGone({ name: "关闭会话详情" }, 5_000);
  });

  test("C12b 面板开着发消息：结束后摘要与上下文自动更新，无需关闭重开", async () => {
    const w = app.window;
    const beforeReqs = app.model.requests.length;
    // A fresh conversation: its panel legitimately starts at "no assembly yet" (C12's thread has one).
    await w.clickWhenVisible({ name: "新对话", role: "button" });
    await w.waitUntil("document.querySelector('textarea') && document.querySelector('textarea').value === ''", 5_000);
    // Panel FIRST, message second — the order the review flagged as broken.
    await w.clickWhenVisible({ name: "打开会话详情" });
    await w.waitForText("等待首次模型请求", 10_000);
    app.model.enqueue({ text: "实时刷新验收回答。" });
    await send(w, "再说一句触发新组装");
    await w.waitForText("实时刷新验收回答。", 30_000);
    await w.waitUntilGone({ name: "停止执行" }, 40_000);
    // The open panel follows the new assembly on its own; the stale placeholder is gone.
    await w.waitUntil("!document.body.innerText.includes('等待首次模型请求')", 15_000);
    await w.waitForText("最近模型请求", 10_000);
    // Two controls share the close label while open: the header toggle and the panel's own X.
    expect(await w.count({ name: "关闭会话详情" })).toBe(2);
    expect(app.model.requests.length).toBe(beforeReqs + 1);
    await w.press("Escape");
    await w.waitUntilGone({ name: "关闭会话详情" }, 5_000);
  });

  test("C12c 面板开着发消息：组装一完成就刷新，不等整轮回答结束；刷新期间面板不闪回加载占位", async () => {
    const w = app.window;
    const beforeReqs = app.model.requests.length;
    // A fresh conversation: its panel legitimately starts at "no assembly yet".
    await w.clickWhenVisible({ name: "新对话", role: "button" });
    await w.waitUntil("document.querySelector('textarea') && document.querySelector('textarea').value === ''", 5_000);
    await w.clickWhenVisible({ name: "打开会话详情" });
    await w.waitForText("等待首次模型请求", 10_000);
    // From here on the panel's own text is watched: a refresh must neither bring back the loading
    // placeholder nor take away what was already shown.
    await w.page.evaluate(`(() => {
      const panel = document.querySelector('[aria-label="会话详情"]');
      const probe = { placeholder: 0, dropped: 0, sawSections: false, observer: null };
      const look = () => {
        const text = panel.innerText;
        if (text.includes('正在读取会话详情')) probe.placeholder += 1;
        if (text.includes('关联的收件箱条目')) probe.sawSections = true;
        else if (probe.sawSections) probe.dropped += 1;
      };
      probe.observer = new MutationObserver(look);
      probe.observer.observe(panel, { childList: true, subtree: true, characterData: true });
      window.__c12cProbe = probe;
    })()`);
    // The reply is held back for a while: the assembly is recorded as soon as the turn starts,
    // seconds before this answer lands.
    app.model.enqueue({ text: "组装即时刷新验收回答。", delayMs: 8_000 });
    await send(w, "再说一句触发新组装");
    // The turn is still running — the answer has not arrived — and the panel already shows the assembly.
    await w.waitForText("最近模型请求", 15_000);
    expect(await w.exists({ name: "停止执行" })).toBe(true);
    expect(await w.text()).not.toContain("组装即时刷新验收回答。");
    const probe = await w.page.evaluate<{ placeholder: number; dropped: number }>(`(() => {
      const probe = window.__c12cProbe;
      probe.observer.disconnect();
      delete window.__c12cProbe;
      return { placeholder: probe.placeholder, dropped: probe.dropped };
    })()`);
    // The old placeholder was replaced in place: nothing blinked, nothing already shown went away.
    expect(probe).toEqual({ placeholder: 0, dropped: 0 });
    await w.screenshot("C12c-panel-refreshed-mid-turn");
    await w.waitForText("组装即时刷新验收回答。", 30_000);
    await w.waitUntilGone({ name: "停止执行" }, 40_000);
    // Following the assembly asked nothing more of the model: one reply, one request.
    expect(app.model.requests.length).toBe(beforeReqs + 1);
    await w.press("Escape");
    await w.waitUntilGone({ name: "关闭会话详情" }, 5_000);
  });

  test("C12d 面板的技能与扩展：技能区「管理」直达设置技能页；扩展分组只列本轮实际提供工具的扩展，点名称直达设置里那张卡", async () => {
    const w = app.window;
    const beforeReqs = app.model.requests.length;
    const current = { id: await activeThreadId(app) };
    const panel = { css: '[aria-label="会话详情"]' };
    // The panel follows the conversation, not the page: it may be open already.
    if (await w.exists({ name: "打开会话详情" })) await w.clickWhenVisible({ name: "打开会话详情" });
    await w.waitForText("候选技能（", 10_000);

    // Skills: the section's own「管理」opens the settings skills page — the same list the memory tab shows.
    await w.clickWhenVisible({ name: "管理技能", role: "button" });
    await w.waitForText("技能来源", 10_000);
    await w.screenshot("C12d-skills-manage");
    await w.clickWhenVisible({ name: "返回", role: "button" });

    // What this assembly declared, and what is installed: the same two sources the panel reads.
    const [extensions, summary] = await Promise.all([
      app.bridge<ManagedExtensionInfo[]>("settings.listExtensions()"),
      app.bridge<{ outline: { toolNames: string[] } } | null>(`chat.getContextSummary(${JSON.stringify(current.id)})`),
    ]);
    if (!summary) throw new Error("C12d expects the assembly of the conversation C12c just ran.");
    const provided = extensions.filter((ext) => ext.tools.some((tool) => summary.outline.toolNames.includes(tool)));
    const silent = extensions.filter((ext) => !provided.includes(ext));
    expect(provided.length).toBeGreaterThan(0);
    // There is something for the rule to leave out: packages that are installed but gave this turn no tool.
    expect(silent.length).toBeGreaterThan(0);

    await w.clickWhenVisible({ name: "打开会话详情" });
    await w.waitForText("扩展（", 10_000);
    for (const ext of provided) expect(await w.count({ css: `button[data-resource-ref="extension:${ext.id}"]`, within: panel }), ext.name).toBe(1);
    for (const ext of silent) expect(await w.count({ css: `button[data-resource-ref="extension:${ext.id}"]`, within: panel }), ext.name).toBe(0);
    await w.screenshot("C12d-extensions-provided");

    // A name goes straight to that package's own card in settings.
    const first = provided[0];
    if (!first) throw new Error("C12d expects at least one package that provided a tool.");
    await w.clickWhenVisible({ css: `button[data-resource-ref="extension:${first.id}"]`, within: panel });
    await w.waitForText("浏览、安装和管理 Pi 扩展包", 10_000);
    await w.waitFor({ css: `[data-resource-ref="extension:${first.id}"]` }, 10_000);
    await w.screenshot("C12d-extension-located");
    await w.clickWhenVisible({ name: "返回", role: "button" });

    // The group's own「管理」opens the same page without naming a package.
    await w.clickWhenVisible({ name: "打开会话详情" });
    await w.waitForText("扩展（", 10_000);
    await w.clickWhenVisible({ name: "管理扩展", role: "button" });
    await w.waitForText("浏览、安装和管理 Pi 扩展包", 10_000);
    await w.clickWhenVisible({ name: "返回", role: "button" });
    // Looking, going to settings and coming back asked nothing of the model.
    expect(app.model.requests.length).toBe(beforeReqs);
  });

  test("E 全程界面文字不出现内部术语，界面不报错", async () => {
    const texts = await app.window.page.evaluate<string[]>("Array.from(document.querySelectorAll('body *')).filter((el) => el.children.length === 0).map((el) => el.textContent ?? '')");
    const banned = /\b(thread|lease|CAS|generation|JSONL|sessionId|session_id|runId|tool_call|toolCallId)\b/i;
    expect(texts.filter((t) => banned.test(t))).toEqual([]);
    expect(app.window.errors()).toEqual([]);
  });
});
