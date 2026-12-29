import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { addCustomProviderThroughSettings, bindWorkspace, send, toolTexts, type Bridge } from "./harness/flows";
import { finish, launchApp, type LaunchedApp } from "./harness/launchApp";
import { Site } from "./harness/site";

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

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe("应用：内置原生浏览器视图、Overlay Guard 与富文本块编辑", () => {
  let app: LaunchedApp;
  let site: Site;
  let bridge: Bridge;
  const rail = { role: "region", name: "浏览器操作确认" } as const;
  const turnDone = (): Promise<void> => app.window.waitUntilGone({ name: "停止执行" }, 45_000);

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

  const ADDRESS = { placeholder: "输入网址回车打开（与日常 Chrome 完全隔离）" };

  const collapseWorkbench = async (): Promise<void> => {
    await app.window.clickWhenVisible({ name: "收起工作台", nth: 0 });
    await app.window.waitUntilGone({ name: "新建工作台标签" }, 5_000);
    await pause(400);
  };

  test("原生 WebContentsView 只在工作台展开时挂载，弹窗打开触发 Overlay Guard，收起后隐藏且不干扰桌面", async () => {
    await app.bridge("browser.openTab('tab-green', 'default', " + JSON.stringify(site.url("/green.html")) + ")");
    await expect
      .poll(async () => (await app.pageShowing("/green.html")) !== null, { timeout: 15_000 })
      .toBe(true);
    // When workbench is closed, native viewport host is not mounted in the DOM.
    expect(await app.window.page.evaluate<boolean>("document.querySelector('[data-browser-viewport=\"native\"]') !== null")).toBe(false);

    // Open workbench and select the green tab -> native viewport container mounts cleanly.
    await app.window.clickWhenVisible({ name: "打开工作台" });
    await app.window.clickWhenVisible({ role: "tab", nameContains: "绿页" });
    await app.window.waitUntil("document.querySelector('[data-browser-viewport=\"native\"]') !== null", 10_000);
    await app.window.screenshot("agent-page-shown-in-pane");

    // Overlay Guard: opening search command palette freezes native view into an image snapshot so menus stay on top.
    await app.window.clickWhenVisible({ role: "button", nameContains: "搜索" });
    await app.window.waitFor({ placeholder: "搜索对话、页面、操作与记忆资料..." }, 5_000);
    await app.window.waitUntil(
      "document.querySelector('[data-browser-viewport=\"native\"] img[src^=\"data:image/\"]') !== null || document.body.innerText.includes('网页暂时收起')",
      5_000,
    );
    await app.window.press("Escape");
    await app.window.waitUntilGone({ placeholder: "搜索对话、页面、操作与记忆资料..." }, 5_000);

    // Collapse workbench -> native viewport vanishes cleanly.
    await collapseWorkbench();
    expect(await app.window.page.evaluate<boolean>("document.querySelector('[data-browser-viewport=\"native\"]') !== null")).toBe(false);

    // Opening directly from address bar also loads inside native WebContentsView.
    await app.window.clickWhenVisible({ name: "打开工作台" });
    await app.window.clickWhenVisible({ name: "新建工作台标签" });
    await app.window.clickWhenVisible({ role: "button", nameContains: "默认身份" });
    await app.window.waitForText("还没有打开网页");
    await app.window.type(ADDRESS, site.url("/green.html"));
    await app.window.press("Enter");
    await app.window.waitForText("绿页", 15_000);
    await collapseWorkbench();
  });

  const palette = { placeholder: "搜索对话、页面、操作与记忆资料..." };
  const editBlockPage = async (withPalette: boolean): Promise<string> => {
    const w = app.window;
    const latestTexts = (): string[] => toolTexts(app.model);
    app.model.enqueue(
      async () => {
        // A user cannot send from behind a modal. Open it after submission and before navigation.
        if (withPalette) {
          await w.clickWhenVisible({ role: "button", nameContains: "搜索" });
          await w.waitFor(palette, 5_000);
        }
        return { toolCalls: [["g1", "mcp__browser__browser_navigate", { url: site.url("/blocks.html") }]] };
      },
      { toolCalls: [["g2", "mcp__browser__browser_snapshot", {}]] },
      () => ({ toolCalls: [["g3", "mcp__browser__browser_click", { element: "页面操作", target: pwRefOf(latestTexts(), "页面操作"), intent: "read" }]] }),
      { toolCalls: [["g4", "mcp__browser__browser_snapshot", {}]] },
      () => ({ toolCalls: [["g5", "mcp__browser__browser_click", { element: "复制一份", target: pwRefOf(latestTexts(), "复制一份"), intent: "edit" }]] }),
      { toolCalls: [["g5-snapshot", "mcp__browser__browser_snapshot", {}]] },
      { toolCalls: [["g6", "mcp__browser__browser_evaluate", {
        intent: "edit",
        function: "() => { const t = document.getElementById('title'); if (t) t.textContent = '新标题'; const p = document.querySelector('[data-block=\"b2\"] p'); if (p) p.textContent = '改过的正文'; return document.body.innerText; }",
      }]] },
      { toolCalls: [["g7", "mcp__browser__browser_snapshot", {}]] },
      { text: "复制好了，也改好了。" },
    );
    await send(w, "把这份文档复制一份，再把标题和第二段改掉");
    await w.waitForText("将运行页面脚本", 30_000);
    if (withPalette) {
      expect(await w.exists(palette)).toBe(true);
      expect(latestTexts().at(-1)).toContain("已复制");
      expect(latestTexts().at(-1)).toContain("原标题");
      await w.press("Escape");
      await w.waitUntilGone(palette, 5_000);
    }
    // The first grant only lasts for that turn. The second must request approval again.
    await w.clickWhenVisible({ role: "button", name: withPalette ? "批准执行" : "本轮同类操作不再问：运行页面脚本 · 127.0.0.1" });
    await w.waitUntilGone(rail, 5_000);
    await turnDone();
    return latestTexts().at(-1) ?? "";
  };

  test("工作台关闭与打开弹窗时，Agent 均可在后台静默操作复杂块编辑器页面", async () => {
    const last = await editBlockPage(false);
    expect(last).toContain("已复制");
    expect(last).toContain("新标题");
    expect(last).toContain("改过的正文");
    expect(await app.window.exists(rail)).toBe(false);
    await app.window.screenshot("block-editor-nobody-watching");

    if (await app.window.exists({ name: "打开工作台" })) {
      await app.window.clickWhenVisible({ name: "打开工作台" });
    }
    const last2 = await editBlockPage(true);
    expect(last2).toContain("已复制");
    expect(last2).toContain("新标题");
    expect(last2).toContain("改过的正文");
  });
});
