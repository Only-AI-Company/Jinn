import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { FAKE_KEY, FIRST_RUN_BANNER, MODEL_ID, PROVIDER_ID, addCustomProviderThroughSettings } from "./harness/flows";
import { finish, launchApp, type AppDirs, type LaunchedApp } from "./harness/launchApp";

const NAV = ["目标与定时任务", "任务与产物", "轻应用", "伙伴", "记忆", "资产", "收件箱", "新对话", "设置"];

function filesUnder(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const info = lstatSync(full);
    if (info.isSymbolicLink()) return out;
    if (info.isDirectory()) filesUnder(full, out);
    else out.push(full);
  }
  return out;
}

/** Files of the app's own directories that contain `text` in plaintext. */
function filesContaining(dirs: AppDirs, text: string): string[] {
  return [...filesUnder(dirs.userData), ...filesUnder(dirs.jinnHome)].filter((file) => {
    try {
      return readFileSync(file).includes(text);
    } catch {
      return false;
    }
  });
}

describe("应用：启动与接入模型", () => {
  let app: LaunchedApp;
  beforeAll(async () => {
    app = await launchApp();
  });
  afterAll(async () => {
    await finish(app);
  });

  test("A1 第一次打开：全部一级入口和设置都在，首屏说实话，界面不报错", async () => {
    const w = app.window;
    expect(app.startupMs).toBeLessThan(15_000);
    for (const name of NAV) expect(await w.exists({ name, role: "button" }), name).toBe(true);
    const readOrder = () => w.page.evaluate<string[]>(`Array.from(document.querySelectorAll('aside [aria-label="主导航"] button, aside [data-sidebar-new-thread]')).map(el => el.getAttribute("aria-label") || el.querySelector("span")?.textContent?.trim() || el.textContent?.trim())`);
    expect(await readOrder()).toEqual(NAV.slice(0, -1));
    const idsBefore = (await app.bridge<Array<{ id: string }>>("chat.listThreads()")).map(t => t.id);
    await w.clickWhenVisible({ name: "收件箱", role: "button" });
    await w.clickWhenVisible({ css: 'aside button[data-current-thread="true"]' });
    expect((await app.bridge<Array<{ id: string }>>("chat.listThreads()")).map(t => t.id)).toEqual(idsBefore);
    await w.clickWhenVisible({ name: "收起侧栏", role: "button" });
    await w.waitUntil('document.querySelector("aside")?.getAttribute("data-collapsed") === "true"');
    expect(await readOrder()).toEqual(NAV.slice(0, -1));
    await w.clickWhenVisible({ name: "展开侧栏", role: "button" });
    await w.waitUntil('document.querySelector("aside")?.getAttribute("data-collapsed") === "false"');
    await w.waitForText(FIRST_RUN_BANNER);
    expect(await w.exists({ name: "前往配置" })).toBe(true);
    expect(w.errors()).toEqual([]);
    await w.screenshot("A1-first-screen");
  });

  test("A2 每个页面都能打开，空白时说清楚是什么、怎么开始", async () => {
    const w = app.window;
    const expectations: Record<string, string> = {
      收件箱: "收件箱目前为空",
      目标与定时任务: "还没有建立长期目标",
      伙伴: "主 Agent",
      "记忆": "长期记忆",
      设置: "当前对话默认模型",
    };
    for (const [name, text] of Object.entries(expectations)) {
      await w.clickWhenVisible({ name, role: "button" });
      await w.waitForText(text);
      if (name === "设置") {
        const filter = { role: "switch", name: "仅看已启用供应商" };
        await w.clickWhenVisible(filter);
        await w.waitForText("当前没有已启用的服务商。");
        await w.clickWhenVisible(filter);
      }
      expect(w.errors(), name).toEqual([]);
      await w.screenshot(`A2-${NAV.indexOf(name) + 1}-${name}`);
    }
  });

  test("B1 添加自定义模型服务：填名称、标识、地址、密钥 → 同步出模型 → 启用并设为默认", async () => {
    const w = app.window;
    const url = app.model.url ?? "";
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/v1$/);
    await addCustomProviderThroughSettings(w, url);
    // The app asked the stand-in for its models, with the key it was given.
    expect(app.model.requests.length).toBe(0);
    await w.screenshot("B1-configured");
  });

  test("C0 发一条消息，替身模型回答，密钥随请求带出", async () => {
    const w = app.window;
    app.model.enqueue({ text: "这是替身模型的回答。" });
    await w.fill({ css: "textarea" }, "你好");
    await w.press("Enter");
    await w.waitForText("这是替身模型的回答。", 20_000);
    const request = app.model.requests[0] ?? {};
    expect(JSON.stringify(request)).toContain("你好");
    expect(app.model.authorizationOf(request)).toBe(`Bearer ${FAKE_KEY}`);
    await w.screenshot("C0-first-reply");
  });

  test("G4 密钥不明文落盘：应用自己的目录里找不到那把钥匙", async () => {
    const hits = filesContaining(app.dirs, FAKE_KEY);
    expect(hits).toEqual([]);
    expect(app.output()).not.toContain(FAKE_KEY);
  });

  test("B3 退出：按退出后应用自己结束，不留进程", async () => {
    const result = await app.close();
    expect(result.exit).toBe("quit");
    expect(result.afterMs).toBeLessThan(10_000);
    expect(app.leftoverProcesses()).toBe(0);
    app = await launchApp({ dirs: (app as LaunchedApp).dirs, model: (app as LaunchedApp).model });
  });

  test("F1 重新打开：模型服务、默认模型、对话都还在", async () => {
    const w = app.window;
    expect(await w.exists({ text: FIRST_RUN_BANNER })).toBe(false);
    await w.waitForText("这是替身模型的回答。");
    await w.clickWhenVisible({ name: "设置", role: "button" });
    await w.waitForText("已启用（1）");
    await w.clickWhenVisible({ role: "button", nameContains: PROVIDER_ID });
    await w.waitFor({ css: `[role="switch"][aria-label="启用 ${MODEL_ID}"][aria-checked="true"]` });
    expect(await app.bridge("settings.getConfig()")).toMatchObject({
      activeModel: { provider: PROVIDER_ID, modelId: MODEL_ID },
    });
    await w.screenshot("F1-after-restart");
    expect(filesContaining(app.dirs, FAKE_KEY)).toEqual([]);
  });
});
