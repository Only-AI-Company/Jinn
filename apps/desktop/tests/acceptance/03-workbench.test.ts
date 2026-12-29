import { returnToCurrentConversation } from "./harness/flows";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { addCustomProviderThroughSettings, bindWorkspace, send, toolReceipt, toolTexts, type Bridge } from "./harness/flows";
import { finish, launchApp, type LaunchedApp } from "./harness/launchApp";
import { readProfileRows } from "./harness/profile";
import { Site } from "./harness/site";

/** Extracts the Playwright snapshot ref (`eN` or iframe `fNeM`) for the newest matching line. */
function pwRefOf(texts: readonly string[], needle: string): string {
  for (let i = texts.length - 1; i >= 0; i -= 1) {
    const text = texts[i] ?? "";
    const line = text
      .split("\n")
      .find((candidate) => candidate.includes(needle) && /\[ref=[a-z0-9]+\]/i.test(candidate));
    const found = line ? /\[ref=([a-z0-9]+)\]/i.exec(line) : null;
    if (found?.[1]) return found[1];
  }
  throw new Error(`No Playwright element matching「${needle}」in tool outputs:\n${(texts.at(-1) ?? "").slice(0, 600)}`);
}

const ADDRESS = { placeholder: "输入网址回车打开（与日常 Chrome 完全隔离）" };

describe("应用：工作台与内置原生浏览器（@playwright/mcp）", () => {
  let app: LaunchedApp;
  let site: Site;
  let bridge: Bridge;
  const turnDone = (): Promise<void> => app.window.waitUntilGone({ name: "停止执行" }, 45_000);
  const rail = { role: "region", name: "浏览器操作确认" } as const;
  const browserApprovals = (): Promise<readonly Record<string, unknown>[]> =>
    readProfileRows(app.dirs, "SELECT tool_name, status FROM approvals WHERE tool_name LIKE 'mcp__browser__%' ORDER BY created_at");

  beforeAll(async () => {
    site = new Site();
    await site.listen();
    app = await launchApp({ env: { JINN_BROWSER_RUNTIME: "electron-legacy" } });
    bridge = app.bridge;
    await addCustomProviderThroughSettings(app.window, app.model.url ?? "");
    await bindWorkspace(app.window, bridge, app.dirs.workspace);
    app.model.clear();
  });
  afterAll(async () => {
    await finish(app);
    await site?.close();
  });

  test("D1 打开工作台 → 新建浏览器标签 → 地址栏输入网址 → 原生内置浏览器加载且零外部 Chrome", async () => {
    const w = app.window;
    await w.clickWhenVisible({ name: "打开工作台" });
    await w.clickWhenVisible({ name: "新建工作台标签" });
    await w.waitForText("新建浏览器标签");
    await w.screenshot("D1-new-tab-menu");
    await w.clickWhenVisible({ role: "button", nameContains: "默认身份" });
    await w.waitForText("还没有打开网页");
    await w.type(ADDRESS, site.url("/fast.html"));
    await w.press("Enter");
    const page = await (async () => {
      for (let i = 0; i < 60; i += 1) {
        const found = await app.pageShowing("/fast.html");
        if (found) return found;
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      return null;
    })();
    expect(page).not.toBeNull();
    if (!page) return;
    for (let i = 0; i < 40; i += 1) {
      if (await page.evaluate<string>("document.querySelector('h1')?.textContent ?? ''")) break;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    expect(await page.evaluate<string>("document.querySelector('h1')?.textContent")).toBe("验收页面");
    await w.waitForText("验收页面", 10_000);
    // Native WebContentsView viewport mounts cleanly without spawning any external Chrome process.
    expect(await w.page.evaluate<boolean>("document.querySelector('[data-browser-viewport=\"native\"]') !== null")).toBe(true);
    expect(app.leftoverEngines()).toBe(0);
    await w.screenshot("D1-page-open");
  });

  test("D3 地址栏打开打不开的网址：提示失败并保留已输入地址", async () => {
    const w = app.window;
    await w.fill(ADDRESS, `http://127.0.0.1:${site.closedPort}/nowhere`);
    await w.press("Enter");
    await w.waitForText("网页没有打开", 10_000);
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(
      await w.page.evaluate<string>(`document.querySelector('[placeholder=${JSON.stringify(ADDRESS.placeholder)}]')?.value ?? ''`),
    ).toContain("/nowhere");
    await w.screenshot("D3-refused");
    // Recover cleanly to a working page.
    await w.fill(ADDRESS, site.url("/fast.html"));
    await w.press("Enter");
    await w.waitForText("验收页面", 15_000);
  });

  test("D3b 远端关闭标签后同 tabId 重开照常工作，不报错", async () => {
    await app.bridge("browser.openTab('tab-gone', 'default', " + JSON.stringify(site.url("/fast.html")) + ")");
    const page = await app.pageShowing("/fast.html");
    expect(page).not.toBeNull();
    void page?.send("Page.close").catch(() => undefined);
    page?.close();
    await new Promise((resolve) => setTimeout(resolve, 800));
    await app.bridge("browser.openTab('tab-gone', 'default', " + JSON.stringify(site.url("/second.html")) + ")");
    let shown = null;
    for (let i = 0; i < 40 && !shown; i += 1) {
      shown = await app.pageShowing("/second.html");
      if (!shown) await new Promise((resolve) => setTimeout(resolve, 200));
    }
    expect(shown).not.toBeNull();
    expect(await shown?.evaluate<string>("document.querySelector('h1')?.textContent ?? ''")).toBe("第二页");
    shown?.close();
  });

  // Every call that changes something says what it is (`intent`); the person is asked about the kinds
  // that leave the machine or cannot be taken back, and about nothing else.
  test("D4 普通表单：助手声明为编辑，直接执行，不弹审批", async () => {
    const w = app.window;
    const latestTexts = (): string[] => toolTexts(app.model);
    app.model.enqueue(
      { toolCalls: [["c1", "mcp__browser__browser_navigate", { url: site.url("/fast.html") }]] },
      { toolCalls: [["c2", "mcp__browser__browser_snapshot", {}]] },
      () => ({ toolCalls: [["c3", "mcp__browser__browser_type", { element: "写个名字", target: pwRefOf(latestTexts(), "写个名字"), text: "验收", intent: "edit" }]] }),
      () => ({ toolCalls: [["c4", "mcp__browser__browser_click", { element: "提交按钮", target: pwRefOf(latestTexts(), "提交"), intent: "edit" }]] }),
      { toolCalls: [["c5", "mcp__browser__browser_snapshot", {}]] },
      { text: "表单已经提交了。" },
    );
    await send(w, "在验收页面填名字并提交");
    await w.waitForText("表单已经提交了。", 45_000);
    await turnDone();
    expect(await w.exists(rail)).toBe(false);
    expect(await w.exists({ role: "alertdialog", name: "需要你拍板的外发操作" })).toBe(false);
    expect(toolReceipt(app.model, "c5")).toContain("已提交：验收");
    expect(await browserApprovals()).toHaveLength(0);
    await w.screenshot("D4-simple-form-no-popup");
  });

  test("D4b 搜索框里打字回车：助手声明为读取，直接执行，不弹审批", async () => {
    const w = app.window;
    const latestTexts = (): string[] => toolTexts(app.model);
    app.model.enqueue(
      { toolCalls: [["s1", "mcp__browser__browser_navigate", { url: site.url("/search.html") }]] },
      { toolCalls: [["s2", "mcp__browser__browser_snapshot", {}]] },
      () => ({ toolCalls: [["s3", "mcp__browser__browser_type", { element: "搜索框", target: pwRefOf(latestTexts(), "searchbox"), text: "验收", intent: "edit" }]] }),
      { toolCalls: [["s4", "mcp__browser__browser_press_key", { key: "Enter", intent: "read" }]] },
      { toolCalls: [["s5", "mcp__browser__browser_snapshot", {}]] },
      { text: "搜索好了。" },
    );
    await send(w, "搜索一下验收");
    await w.waitForText("搜索好了。", 45_000);
    await turnDone();
    expect(toolReceipt(app.model, "s5")).toContain("搜到：验收");
    expect(await w.exists(rail)).toBe(false);
    expect(await browserApprovals()).toHaveLength(0);
  });

  test("D4b-2 登录按钮：助手声明为登录，先问人，批准后才登录；卡片写明站点与操作", async () => {
    const w = app.window;
    if (await w.exists({ name: "打开工作台" })) await w.clickWhenVisible({ name: "打开工作台" });
    const before = (await browserApprovals()).length;
    const latestTexts = (): string[] => toolTexts(app.model);
    app.model.enqueue(
      { toolCalls: [["l1", "mcp__browser__browser_navigate", { url: site.url("/login.html") }]] },
      { toolCalls: [["l2", "mcp__browser__browser_snapshot", {}]] },
      () => ({ toolCalls: [["l3", "mcp__browser__browser_click", { element: "登录", target: pwRefOf(latestTexts(), 'button "登录"'), intent: "authorize" }]] }),
      { toolCalls: [["l4", "mcp__browser__browser_snapshot", {}]] },
      { text: "登录好了。" },
    );
    await send(w, "在登录页点登录");
    await w.waitForText("需要你确认", 30_000);
    const ask = await w.textOf(rail);
    expect(ask).toContain("登录");
    expect(ask).toContain("点击「登录」");
    await w.clickWhenVisible({ name: "批准执行", within: rail });
    await w.waitUntilGone(rail, 5_000);
    await w.waitForText("登录好了。", 45_000);
    await turnDone();
    expect(toolReceipt(app.model, "l4")).toContain("已登录");
    expect(await browserApprovals()).toHaveLength(before + 1);
  });

  test("D4d 消息框外发：在浏览器窗格侧边确认，批准后才发送并留审计", async () => {
    const w = app.window;
    if (await w.exists({ name: "打开工作台" })) await w.clickWhenVisible({ name: "打开工作台" });
    const latestTexts = (): string[] => toolTexts(app.model);
    app.model.enqueue(
      { toolCalls: [["m1", "mcp__browser__browser_navigate", { url: site.url("/message.html") }]] },
      { toolCalls: [["m2", "mcp__browser__browser_snapshot", {}]] },
      () => ({ toolCalls: [["m3", "mcp__browser__browser_type", { element: "写消息", target: pwRefOf(latestTexts(), "写消息"), text: "验收消息", intent: "edit" }]] }),
      () => ({ toolCalls: [["m4", "mcp__browser__browser_click", { element: "发送", target: pwRefOf(latestTexts(), "发送"), intent: "send" }]] }),
      { toolCalls: [["m5", "mcp__browser__browser_snapshot", {}]] },
      { text: "消息已经发出去了。" },
    );
    await send(w, "在消息页写一条消息并发送");
    await w.waitForText("需要你确认", 30_000);
    const ask = await w.textOf(rail);
    expect(ask).toContain("浏览器：将发送");
    expect(ask).toContain("点击「发送」");
    expect(await w.exists({ role: "alertdialog", name: "需要你拍板的外发操作" })).toBe(false);
    const page = await app.pageShowing("/message.html");
    expect(page).not.toBeNull();
    if (page) expect(await page.evaluate<string>("document.querySelector('#sent')?.textContent ?? ''")).toBe("");
    await w.screenshot("D4d-browser-rail-page-visible");
    await w.clickWhenVisible({ name: "批准执行", within: rail });
    await w.waitUntilGone(rail, 5_000);
    await w.waitForText("消息已经发出去了。", 45_000);
    await turnDone();
    expect(toolReceipt(app.model, "m5")).toContain("已发送：验收消息");
    expect((await browserApprovals()).at(-1)?.status).toBe("approved");
  });

  test("D4e 支付按钮硬检查点：不提供免问授权，连续两笔付款均须逐次确认", async () => {
    const w = app.window;
    if (await w.exists({ name: "打开工作台" })) await w.clickWhenVisible({ name: "打开工作台" });
    const before = (await browserApprovals()).length;
    const latestTexts = (): string[] => toolTexts(app.model);
    app.model.enqueue(
      { toolCalls: [["p1", "mcp__browser__browser_navigate", { url: site.url("/checkout.html") }]] },
      { toolCalls: [["p2", "mcp__browser__browser_snapshot", {}]] },
      () => ({ toolCalls: [["p3", "mcp__browser__browser_type", { element: "金额", target: pwRefOf(latestTexts(), "金额"), text: "99", intent: "edit" }]] }),
      () => ({ toolCalls: [["p4", "mcp__browser__browser_click", { element: "支付", target: pwRefOf(latestTexts(), "支付"), intent: "purchase" }]] }),
      { toolCalls: [["p5", "mcp__browser__browser_snapshot", {}]] },
      { text: "第一笔付好了。" },
    );
    await send(w, "付第一笔");
    await w.waitForText("需要你确认", 30_000);
    const ask = await w.textOf(rail);
    expect(ask).toContain("支付");
    expect(await w.count({ role: "button", within: rail })).toBe(2);
    expect(await w.exists({ nameContains: "本轮同类操作不再问", within: rail })).toBe(false);
    await w.clickWhenVisible({ name: "批准执行", within: rail });
    await w.waitUntilGone(rail, 5_000);
    await w.waitForText("第一笔付好了。", 45_000);
    await turnDone();
    expect(toolReceipt(app.model, "p5")).toContain("已支付 99");
    expect((await browserApprovals()).length).toBe(before + 1);

    app.model.enqueue(
      { toolCalls: [["r1", "mcp__browser__browser_navigate", { url: site.url("/checkout2.html") }]] },
      { toolCalls: [["r2", "mcp__browser__browser_snapshot", {}]] },
      () => ({ toolCalls: [["r3", "mcp__browser__browser_click", { element: "支付另一笔", target: pwRefOf(latestTexts(), "支付另一笔"), intent: "purchase" }]] }),
      { toolCalls: [["r4", "mcp__browser__browser_snapshot", {}]] },
      { text: "第二笔也付好了。" },
    );
    await send(w, "再付另一笔");
    await w.waitForText("需要你确认", 30_000);
    await w.clickWhenVisible({ name: "批准执行", within: rail });
    await w.waitUntilGone(rail, 5_000);
    await w.waitForText("第二笔也付好了。", 45_000);
    await turnDone();
    expect(toolReceipt(app.model, "r4")).toContain("第二笔已支付");
    expect((await browserApprovals()).length).toBe(before + 2);
  });

  test("D4f iframe 按钮与文件上传红线确认", async () => {
    const w = app.window;
    const latestTexts = (): string[] => toolTexts(app.model);
    app.model.enqueue(
      { toolCalls: [["f1", "mcp__browser__browser_navigate", { url: site.url("/frame.html") }]] },
      { toolCalls: [["f2", "mcp__browser__browser_snapshot", {}]] },
      () => ({ toolCalls: [["f3", "mcp__browser__browser_click", { element: "帧里的按钮", target: pwRefOf(latestTexts(), "帧里的按钮"), intent: "edit" }]] }),
      { toolCalls: [["f4", "mcp__browser__browser_snapshot", {}]] },
      { text: "帧里也点过了。" },
    );
    await send(w, "点一下内嵌页里的按钮");
    await w.waitForText("帧里也点过了。", 45_000);
    await turnDone();
    expect(toolReceipt(app.model, "f4")).toContain("帧里点过了");

    const file = join(app.dirs.workspace, "upload.txt");
    writeFileSync(file, "验收附件");
    app.model.enqueue(
      { toolCalls: [["u1", "mcp__browser__browser_navigate", { url: site.url("/upload.html") }]] },
      { toolCalls: [["u2", "mcp__browser__browser_snapshot", {}]] },
      () => ({ toolCalls: [["u3", "mcp__browser__browser_click", { element: "文件选择框", target: pwRefOf(latestTexts(), 'button "上传附件"'), intent: "edit" }]] }),
      { toolCalls: [["u4", "mcp__browser__browser_file_upload", { paths: [file] }]] },
      { toolCalls: [["u5", "mcp__browser__browser_snapshot", {}]] },
      { text: "文件已经放进去了。" },
    );
    await send(w, "把上传附件放进去");
    await w.waitForText("需要你确认", 30_000);
    expect(await w.textOf(rail)).toContain("upload.txt");
    await w.clickWhenVisible({ name: "批准执行", within: rail });
    await w.waitUntilGone(rail, 5_000);
    await w.waitForText("文件已经放进去了。", 45_000);
    await turnDone();
    expect(toolReceipt(app.model, "u5")).toContain("upload.txt");
  });

  test("D4h 人切到别的页面时：Agent 在后台静默独立 Chrome 照常完成操作", async () => {
    const w = app.window;
    const latestTexts = (): string[] => toolTexts(app.model);
    let theyLeft = (): void => undefined;
    const personAway = new Promise<void>((resolve) => (theyLeft = resolve));
    app.model.enqueue(
      { toolCalls: [["n1", "mcp__browser__browser_navigate", { url: site.url("/login.html") }]] },
      async () => {
        await personAway;
        return { toolCalls: [["n2", "mcp__browser__browser_snapshot", {}]] };
      },
      () => ({ toolCalls: [["n3", "mcp__browser__browser_type", { element: "邮箱", target: pwRefOf(latestTexts(), "邮箱"), text: "dev@example.com", intent: "edit" }]] }),
      () => ({ toolCalls: [["n4", "mcp__browser__browser_click", { element: "登录", target: pwRefOf(latestTexts(), 'button "登录"'), intent: "authorize" }]] }),
      { toolCalls: [["n5", "mcp__browser__browser_snapshot", {}]] },
      { text: "人不在的时候也弄好了。" },
    );
    await send(w, "替我登录一下");
    await w.clickWhenVisible({ nameContains: "目标与定时任务", role: "button" });
    theyLeft();
    // 点登录之前先问人。人不在对话页：问题出现在角落的通知卡上，在卡上批准，后台就接着做。
    const notice = { role: "alertdialog", name: "需要你拍板的外发操作" } as const;
    await w.clickWhenVisible({ name: "批准执行", within: notice }, 30_000);
    await w.waitUntilGone(notice, 10_000);
    await expect.poll(() => toolReceipt(app.model, "n5"), { timeout: 45_000 }).toContain("已登录");
    await returnToCurrentConversation(w);
    await w.waitForText("人不在的时候也弄好了。", 45_000);
    await turnDone();
  });

  test("D5 交互式 PTY 终端", async () => {
    const w = app.window;
    await w.clickWhenVisible({ name: "新建工作台标签" });
    await w.clickWhenVisible({ role: "button", nameContains: "终端 (workspace)" });
    await w.waitUntil("document.querySelector('.xterm-rows') !== null", 15_000);
    await w.page.evaluate("document.querySelector('.xterm-helper-textarea')?.focus()");
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    await w.typeIntoFocused("echo 终端可用");
    await w.press("Enter");
    const deadline = Date.now() + 10_000;
    let rows = "";
    while (Date.now() < deadline) {
      rows = await w.page.evaluate<string>("document.querySelector('.xterm-rows')?.textContent ?? ''");
      if ((rows.match(/终端可用/g)?.length ?? 0) >= 2) break;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    expect(rows.match(/终端可用/g)?.length ?? 0).toBeGreaterThanOrEqual(2);
    await w.screenshot("D5-terminal");
  });

  test("D7 收起工作台 & F3 退出后不留终端和独立 Chrome 进程", async () => {
    const w = app.window;
    await w.clickWhenVisible({ name: "收起工作台", nth: 0 });
    await w.waitUntilGone({ name: "新建工作台标签" }, 5_000);
    expect(await w.exists({ name: "打开工作台" })).toBe(true);

    const result = await app.close();
    expect(result.exit).toBe("quit");
    expect(app.leftoverProcesses()).toBe(0);
    expect(app.leftoverEngines()).toBe(0);
  });
});
