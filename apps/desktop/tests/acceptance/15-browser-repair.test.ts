import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { addCustomProviderThroughSettings, bindWorkspace, send, toolReceipt, toolTexts, type Bridge } from "./harness/flows";
import { finish, launchApp, type LaunchedApp } from "./harness/launchApp";
import { Site } from "./harness/site";

/**
 * The repairs the host makes on its own, on the real app.
 *
 * Two things the web does constantly, with no site knowledge involved: a button is re-rendered after a
 * read, so the reference the model holds is stale; and two controls share one accessible name. The model
 * keeps doing what it was told to do; the host reads the page again and makes the same act once more.
 * What is asserted is the outcome (the click landed) and that the reply says it was redone.
 */

const NAV = "mcp__browser__browser_navigate";
const SNAP = "mcp__browser__browser_snapshot";
const CLICK = "mcp__browser__browser_click";
const WAIT = "mcp__browser__browser_wait_for";

describe("应用：网页自己造成的失败由宿主重做一次", () => {
  let app: LaunchedApp;
  let site: Site;
  let bridge: Bridge;
  const turnDone = (): Promise<void> => app.window.waitUntilGone({ name: "停止执行" }, 60_000);
  const refOf = (needle: string): string => {
    for (const text of [...toolTexts(app.model)].reverse()) {
      const line = text.split("\n").find((candidate) => candidate.includes(needle) && /\[ref=[a-z0-9]+\]/i.test(candidate));
      const found = line ? /\[ref=([a-z0-9]+)\]/i.exec(line) : null;
      if (found?.[1]) return found[1];
    }
    throw new Error(`No ref for「${needle}」:\n${(toolTexts(app.model).at(-1) ?? "").slice(0, 500)}`);
  };
  const pageOut = async (): Promise<string> => {
    const page = await app.pageShowing("/repair.html");
    return page ? page.evaluate<string>("document.querySelector('#out')?.textContent ?? ''") : "(no page)";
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
  });
  afterAll(async () => {
    await finish(app);
    await site?.close();
  });

  test("R1 按钮在读完以后被重绘（引用失效）：宿主重读页面并重做，点击真的落地", async () => {
    const w = app.window;
    app.model.enqueue(
      { toolCalls: [["r1", NAV, { url: site.url("/repair.html") }]] },
      { toolCalls: [["r2", SNAP, {}]] },
      // The page replaces the button 600 ms after load; waiting makes the reference that was just read stale.
      { toolCalls: [["r3", WAIT, { time: 1 }]] },
      (): { toolCalls: [["r4", string, Record<string, unknown>]] } => ({
        toolCalls: [["r4", CLICK, { element: "会变身的按钮", target: refOf("会变身的按钮"), intent: "edit" }]],
      }),
      { text: "点完了。" },
    );
    await send(w, "点一下那个会变身的按钮");
    await w.waitForText("点完了。", 60_000);
    await turnDone();

    expect(await pageOut()).toContain("点到了");
    expect(toolTexts(app.model).some((text) => text.includes("已重新读取页面，按你描述的元素重做了一次"))).toBe(true);
    await w.screenshot("R1-stale-ref-repaired");
  });

  test("R2 两个同名按钮（选择器命中两个）：宿主不猜测目标、不点击任意一个", async () => {
    const w = app.window;
    const before = await pageOut();
    app.model.clear();
    app.model.enqueue(
      () => ({
        toolCalls: [["r5", CLICK, { element: "同名按钮", target: 'button:has-text("同名按钮")', intent: "edit" }]],
      }),
      { text: "需要确认是哪一个。" },
    );
    await send(w, "点一下那个同名按钮");
    await w.waitForText("需要确认是哪一个。", 60_000);
    await turnDone();

    expect(await pageOut()).toBe(before);
    expect(toolTexts(app.model).some((text) => text.includes("无法唯一确认目标，未重试"))).toBe(true);
    await w.screenshot("R2-ambiguous-not-retried");
  });

  test("R3 元素根本不在页面上：不瞎重试，如实告诉模型并给当前页面", async () => {
    const w = app.window;
    const before = await pageOut();
    app.model.clear();
    app.model.enqueue(
      { toolCalls: [["r6", CLICK, { element: "并不存在的按钮", target: "e99999", intent: "edit" }]] },
      { text: "它不在页面上。" },
    );
    await send(w, "点一下那个并不存在的按钮");
    await w.waitForText("它不在页面上。", 60_000);
    await turnDone();

    const last = toolReceipt(app.model, "r6");
    expect(last).toMatch(/未重试|仍未成功|e99999.*not found/u);
    expect(last).not.toContain("Tool mcp__");
    // Nothing new was clicked: the page says what it said before this turn.
    expect(await pageOut()).toBe(before);
    await w.screenshot("R3-missing-element-not-faked");
  });
});
