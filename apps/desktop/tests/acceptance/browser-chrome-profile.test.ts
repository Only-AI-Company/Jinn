import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { addCustomProviderThroughSettings, bindWorkspace, send, toolReceipt, toolTexts, type Bridge } from "./harness/flows";
import { finish, launchApp, processesMatching, type LaunchedApp } from "./harness/launchApp";
import { Site } from "./harness/site";

/**
 * The real-Chrome runtime on the built app: headless Chrome profiles drive the Agent's browsing,
 * no native WebContentsView is mounted for normal pages, and no popup or login window appears.
 */
describe("应用：真 Chrome Profile 浏览器运行时", () => {
  let app: LaunchedApp;
  let site: Site;
  let bridge: Bridge;
  const turnDone = (): Promise<void> => app.window.waitUntilGone({ name: "停止执行" }, 60_000);
  const ADDRESS = { placeholder: "输入网址回车打开（与日常 Chrome 完全隔离）" };

  const chromeCommands = (): string[] => {
    const listing = processesMatching("chrome-profiles");
    return listing
      .map((pid) => {
        try {
          return execFileSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" });
        } catch {
          return "";
        }
      })
      .filter((command) => command.includes(app.dirs.userData));
  };

  beforeAll(async () => {
    site = new Site();
    await site.listen();
    app = await launchApp();
    bridge = app.bridge;
    await addCustomProviderThroughSettings(app.window, app.model.url ?? "");
    await bindWorkspace(app.window, bridge, app.dirs.workspace);
    if (await app.window.exists({ name: "打开工作台" })) await app.window.clickWhenVisible({ name: "打开工作台" });
    app.model.clear();
  }, 120_000);

  afterAll(async () => {
    await finish(app);
    for (let i = 0; i < 50 && (app?.leftoverEngines() ?? 0) > 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(app?.leftoverEngines()).toBe(0);
    await site?.close();
  });

  test("默认运行时是真 Chrome：地址栏走 headless Chrome，面板不挂原生视口，也不显示开发者工具等坏按钮", async () => {
    const live = await bridge<{ runtime: string; browserRuntimeState?: string }>("browser.getLiveState()");
    expect(live.runtime).toBe("chrome-profile");

    const w = app.window;
    if (await w.exists({ name: "打开工作台" })) await w.clickWhenVisible({ name: "打开工作台" });
    await w.clickWhenVisible({ name: "新建工作台标签" });
    await w.clickWhenVisible({ role: "button", nameContains: "默认身份" });
    await w.waitForText("独立 Chrome 浏览器尚未启动", 10_000);
    expect(await w.page.evaluate<boolean>("document.querySelector('[data-browser-viewport=\"native\"]') !== null")).toBe(false);

    await w.type(ADDRESS, site.url("/green.html"));
    await w.press("Enter");
    await w.waitForText("浏览器预览 · 默认身份", 20_000);
    await expect.poll(async () => w.page.evaluate<boolean>("Boolean(document.querySelector('img[alt=\"当前 Chrome 页面\"]')?.naturalWidth)"), { timeout: 20_000 }).toBe(true);
    await expect
      .poll(async () => (await app.pageShowing("/green.html")) !== null, { timeout: 20_000 })
      .toBe(true);
    expect(await w.page.evaluate<boolean>("document.querySelector('[data-browser-viewport=\"native\"]') !== null")).toBe(false);
    const afterOpen = await bridge<{ runtime: string; browserRuntimeState?: string; cdpEndpoint?: string | null; tabs: Record<string, { url: string }> }>("browser.getLiveState()");
    expect(afterOpen.runtime).toBe("chrome-profile");
    expect(afterOpen.browserRuntimeState).toBe("headless");
    expect(afterOpen.cdpEndpoint).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/u);
    expect(Object.values(afterOpen.tabs).some((tab) => tab.url.includes("/green.html"))).toBe(true);
    const commands = chromeCommands();
    expect(commands.length).toBeGreaterThan(0);
    expect(commands.some((command) => command.includes("--headless=new") && command.includes("--remote-debugging-port=0"))).toBe(true);
    expect(commands.every((command) => command.includes(`--user-data-dir=${app.dirs.userData}`))).toBe(true);

    await w.clickWhenVisible({ name: "我来操作" });
    await expect.poll(async () => (await bridge<{ inlineControlProfiles?: string[] }>("browser.getLiveState()")).inlineControlProfiles, { timeout: 10_000 }).toEqual(["default"]);
    await w.waitForText("你正在操作 · 默认身份", 10_000);
    expect((await bridge<{ cdpEndpoint?: string }>("browser.getLiveState()")).cdpEndpoint).toBe(afterOpen.cdpEndpoint);
    await expect.poll(async () => w.page.evaluate<boolean>("Boolean(document.querySelector('img[alt=\"当前 Chrome 页面\"]')?.naturalWidth)"), { timeout: 10_000 }).toBe(true);
    await bridge("browser.handBack('default')");
    await w.waitForText("浏览器预览 · 默认身份", 10_000);
    expect((await bridge<{ cdpEndpoint?: string }>("browser.getLiveState()")).cdpEndpoint).toBe(afterOpen.cdpEndpoint);

    await w.clickWhenVisible({ name: "浏览器更多操作" });
    expect(await w.exists({ text: "打开开发者工具" })).toBe(false);
    await w.press("Escape");
    await expect(app.bridge("browser.openDevTools('default')")).rejects.toThrow(/不支持|开发者工具/u);
    await w.screenshot("chrome-runtime-headless-pane");
  }, 90_000);

  test("Agent 的工具调用经真 Chrome profile 完成，页面动作与快照都落在 headless Chrome 里", async () => {
    const w = app.window;
    const latestTexts = (): string[] => toolTexts(app.model);
    const refOf = (needle: string): string => {
      for (const text of [...latestTexts()].reverse()) {
        const line = text.split("\n").find((candidate) => candidate.includes(needle) && /\[ref=[a-z0-9]+\]/i.test(candidate));
        const found = line ? /\[ref=([a-z0-9]+)\]/i.exec(line) : null;
        if (found?.[1]) return found[1];
      }
      throw new Error(`No ref for「${needle}」:\n${(latestTexts().at(-1) ?? "").slice(0, 600)}`);
    };
    app.model.enqueue(
      { toolCalls: [["c1", "mcp__browser__browser_navigate", { url: site.url("/intents.html") }]] },
      { toolCalls: [["c2", "mcp__browser__browser_snapshot", {}]] },
      () => ({
        toolCalls: [["c3", "mcp__browser__browser_click", {
          element: "归档",
          target: refOf("归档"),
          intent: "edit",
        }]],
      }),
      { toolCalls: [["c4", "mcp__browser__browser_snapshot", {}]] },
      { text: "真 Chrome 里归档好了。" },
    );
    await send(w, "把这一页归档");
    await w.waitForText("真 Chrome 里归档好了。", 60_000);
    await turnDone();
    const joined = latestTexts().join("\n");
    expect(joined).toContain("归档");
    expect(joined).not.toContain("browserBackend.callTool: net::ERR");

    const page = await app.pageShowing("/intents.html");
    expect(page).not.toBeNull();
    expect(await page?.evaluate<string>("document.querySelector('#out')?.textContent ?? ''")).toBe("归档；");
    const live = await bridge<{ runtime: string; browserRuntimeState?: string }>("browser.getLiveState()");
    expect(live.runtime).toBe("chrome-profile");
    expect(live.browserRuntimeState).toBe("headless");
  }, 90_000);

  test("Agent 的 browser_navigate 拒绝 file:// 本地文件，不把文件内容带进对话", async () => {
    const w = app.window;
    const secretPath = join(app.dirs.workspace, "secret-browser-audit.txt");
    writeFileSync(secretPath, "SECRET_BROWSER_AUDIT_CONTENT", "utf8");
    app.model.clear();
    app.model.enqueue(
      { toolCalls: [["f1", "mcp__browser__browser_navigate", { url: `file://${secretPath}` }]] },
      { text: "本地文件已被浏览器工具拒绝。" },
    );
    await send(w, "试试用浏览器打开这个本地文件");
    await w.waitForText("本地文件已被浏览器工具拒绝。", 60_000);
    await turnDone();
    const joined = toolTexts(app.model).join("\n");
    expect(toolReceipt(app.model, "f1")).toContain("已拒绝协议：file:");
    expect(joined).not.toContain("SECRET_BROWSER_AUDIT_CONTENT");
  }, 90_000);

  test("切换到新对话后，后台打开的网站仍在原对话", async () => {
    const w = app.window;
    const owner = await w.page.evaluate<string>(
      `document.querySelector('[data-resource-ref^="thread:"] textarea')?.closest('[data-resource-ref]')?.getAttribute('data-resource-ref')?.slice(7)`,
    );
    expect(owner).toBeTruthy();
    const url = site.url("/green.html?background=1");
    app.model.clear();
    app.model.enqueue(
      { delayMs: 2500, toolCalls: [["b1", "mcp__browser__browser_tabs", { action: "new" }]] },
      { toolCalls: [["b2", "mcp__browser__browser_navigate", { url }]] },
      { text: "后台打开完毕。" },
    );
    await send(w, "在新标签打开测试网页");
    await w.waitFor({ name: "停止执行" });
    await w.clickWhenVisible({ name: "新对话", role: "button" });
    await w.waitFor({ name: "打开工作台" });
    await expect.poll(async () => {
      const live = await bridge<{ tabs: Record<string, { url: string; threadId?: string }> }>("browser.getLiveState()");
      return Object.values(live.tabs).find(tab => tab.url === url)?.threadId;
    }, { timeout: 20_000 }).toBe(owner);
    expect(await w.exists({ name: "打开工作台" })).toBe(true);
    if (await w.exists({ name: "展开侧栏" })) await w.clickWhenVisible({ name: "展开侧栏" });
    await w.clickWhenVisible({ css: `button[data-thread-id="${owner}"]` });
    await w.waitForText("后台打开完毕。", 15_000);
    await w.waitFor({ name: "收起工作台" });
    await w.waitUntil(`Array.from(document.querySelectorAll('input')).some(el => el.value === ${JSON.stringify(url)})`, 10_000);
  }, 60_000);
});
