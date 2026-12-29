import { existsSync, readFileSync, statSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { TOOL_IMAGE_BUDGET_BYTES, TOOL_TEXT_BUDGET_BYTES, readableSize, utf8Bytes } from "@jinn/host-sdk";
import { addCustomProviderThroughSettings, bindWorkspace, send, toolReceipt, type Bridge } from "./harness/flows";
import { finish, launchApp, type LaunchedApp } from "./harness/launchApp";
import { readProfileRows } from "./harness/profile";
import { Site } from "./harness/site";

/**
 * What a tool may put in front of the model, on the real app.
 *
 * A long page used to put a 50,000-character structure and a 3.8MB picture into the request, and a
 * structure over the old limit was replaced by a file the read tool then handed back at its own,
 * larger page. Now every tool return keeps to one budget: text over it is saved whole and the model
 * gets the start, the size, where the whole is, and a way to ask for less; a picture over it is not
 * sent, and the model is told which file it is and how to get a smaller one. Reading the saved file
 * is a page of the read tool's own, within the same budget, so nothing spills a second time.
 */

const NAV = "mcp__browser__browser_navigate";
const SNAPSHOT = "mcp__browser__browser_snapshot";
const SCREENSHOT = "mcp__browser__browser_take_screenshot";

interface WireMessage {
  readonly role?: string;
  readonly content?: unknown;
}

/** Whether any message added since `sinceMessageIndex` carried an inline image from a tool result. */
function requestCarriesToolImage(request: Record<string, unknown>, sinceMessageIndex = 0): boolean {
  const messages = ((request.messages as WireMessage[] | undefined) ?? []).slice(sinceMessageIndex);
  return messages.some((message) => {
    if (!Array.isArray(message.content)) return false;
    return (message.content as Record<string, unknown>[]).some(
      (part) => part.type === "image_url" || part.type === "image",
    );
  });
}

describe("应用：工具返回的体积上限", () => {
  let app: LaunchedApp;
  let site: Site;
  let bridge: Bridge;
  const turnDone = (): Promise<void> => app.window.waitUntilGone({ name: "停止执行" }, 90_000);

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

  test("J1 长页面的结构超过上限：给开头、总长和文件，建议改用查找；全文在磁盘上", async () => {
    const w = app.window;
    app.model.enqueue(
      { toolCalls: [["j1", NAV, { url: site.url("/long.html") }]] },
      { toolCalls: [["j2", SNAPSHOT, {}]] },
      { text: "读完了。" },
    );
    await send(w, "看看这一页");
    await w.waitForText("读完了。", 90_000);
    await turnDone();

    const snapshot = toolReceipt(app.model, "j2");
    expect(snapshot).not.toBe("");
    expect(utf8Bytes(snapshot)).toBeLessThanOrEqual(TOOL_TEXT_BUDGET_BYTES);
    // The start of the tree is there to read, the rest is on disk and said how to get at differently.
    expect(snapshot).toContain('heading "长页面"');
    expect(snapshot).toContain(`超过单次返回的上限（${readableSize(TOOL_TEXT_BUDGET_BYTES)}）`);
    expect(snapshot).toContain("browser_find");
    expect(snapshot).toContain("browser_snapshot { target:");
    const saved = /全文保存在：(\S+)/u.exec(snapshot)?.[1];
    expect(saved).toBeTruthy();
    expect(statSync(saved!).size).toBeGreaterThan(TOOL_TEXT_BUDGET_BYTES * 2);
    expect(readFileSync(saved!, "utf8")).toContain("归档第 259 条");
    await w.screenshot("J1-oversized-snapshot");
  });

  test("J2 读回落盘的全文：一页在上限之内，不再溢出一次", async () => {
    const w = app.window;
    const earlier = toolReceipt(app.model, "j2");
    const saved = /全文保存在：(\S+)/u.exec(earlier)?.[1];
    expect(saved).toBeTruthy();
    app.model.clear();
    app.model.enqueue({ toolCalls: [["j3", "read", { path: saved! }]] }, { text: "读了一页。" });
    await send(w, "把刚才那份全文读一页给我");
    await w.waitForText("读了一页。", 90_000);
    await turnDone();

    const page = toolReceipt(app.model, "j3");
    expect(page).toContain("条目 0");
    expect(utf8Bytes(page)).toBeLessThanOrEqual(TOOL_TEXT_BUDGET_BYTES);
    expect(page).not.toContain("全文保存在");
    expect(page).not.toContain("超过单次返回的上限");
    expect(page).toContain("Use offset=");
  });

  test("J3 整页截图超过图片上限：不内联，告诉文件在哪、怎么截小一点", async () => {
    const w = app.window;
    app.model.clear();
    app.model.enqueue({ toolCalls: [["j4", SCREENSHOT, { scale: "css", fullPage: true, type: "png" }]] }, { text: "截好了。" });
    await send(w, "把整页截下来");
    await w.waitForText("截好了。", 120_000);
    await turnDone();

    const lastReq = app.model.requests.at(-1)!;
    const shot = toolReceipt(app.model, "j4");
    expect(shot).toContain("没有内联");
    expect(shot).toContain(`超过单次返回的上限（${readableSize(TOOL_IMAGE_BUDGET_BYTES)}）`);
    expect(shot).toContain("jpeg");
    expect(shot).toContain("fullPage");
    const file = /文件在：(\S+)/u.exec(shot)?.[1];
    expect(file).toBeTruthy();
    // The picture itself is on disk, whole, and really was over the limit.
    expect(existsSync(file!)).toBe(true);
    expect(statSync(file!).size).toBeGreaterThan(TOOL_IMAGE_BUDGET_BYTES);
    // Nothing in this turn carried an inline image.
    const msgCountBefore = ((app.model.requests[0]?.messages as WireMessage[] | undefined) ?? []).length;
    expect(requestCarriesToolImage(lastReq, msgCountBefore)).toBe(false);
    await w.screenshot("J3-oversized-screenshot");
  });

  test("J4 只截当前可见区域：图片在上限之内，照常内联", async () => {
    const w = app.window;
    app.model.clear();
    app.model.enqueue({ toolCalls: [["j5", SCREENSHOT, { scale: "css", type: "jpeg" }]] }, { text: "截好了。" });
    await send(w, "截一下现在看到的部分");
    await w.waitForText("截好了。", 90_000);
    await turnDone();

    const lastReq = app.model.requests.at(-1)!;
    const msgCountBefore = ((app.model.requests[0]?.messages as WireMessage[] | undefined) ?? []).length;
    expect(requestCarriesToolImage(lastReq, msgCountBefore)).toBe(true);
    expect(toolReceipt(app.model, "j5")).not.toContain("没有内联");
    await w.screenshot("J4-viewport-screenshot");
  });

  test("J5 产物落在按日期的目录里、时间线的步骤上能打开、遥测记下这一步", async () => {
    const w = app.window;
    const today = (() => {
      const now = new Date();
      return `${now.getFullYear()}-${`${now.getMonth() + 1}`.padStart(2, "0")}-${`${now.getDate()}`.padStart(2, "0")}`;
    })();
    const artifactsRoot = `${app.dirs.userData}/jinn/artifacts`;
    // The screenshot J3 saved is under the day directory, not in one flat pile.
    const earlier = toolReceipt(app.model, "j4");
    const saved = /文件在：(\S+)/u.exec(earlier)?.[1];
    expect(saved).toBeTruthy();
    expect(saved!).toContain(`${artifactsRoot}/${today}/`);
    expect(existsSync(saved!)).toBe(true);

    // The step row in the conversation names the file and offers to open it: a button, not only the
    // output text (which names the path too). Each message has its own step card; the first screenshot
    // card is the one whose file was oversized.
    const fileName = saved!.split("/").pop()!;
    await w.clickWhenVisible({ nameContains: "截取页面画面", nth: 0 });
    await w.clickWhenVisible({ role: "button", name: fileName }, 10_000);

    // The run's telemetry row carries the browser's account of it.
    interface BrowserAccount {
      readonly tools: Record<string, { calls: number; ms: number; errors: number }>;
      readonly trimmedImages: number;
      readonly receipts: number;
    }
    // The run that took the oversized picture is the one whose account says a picture was left out.
    const accounts = await (async () => {
      for (let attempt = 0; attempt < 20; attempt += 1) {
        const found = await readProfileRows(app.dirs, "SELECT browser_json FROM run_telemetry ORDER BY created_at DESC LIMIT 10");
        const parsed = found
          .map((row) => {
            try {
              return JSON.parse(String(row.browser_json ?? "{}")) as BrowserAccount;
            } catch {
              return null;
            }
          })
          .filter((account): account is BrowserAccount => account !== null);
        if (parsed.some((account) => (account.trimmedImages ?? 0) >= 1)) return parsed;
        await new Promise((r) => setTimeout(r, 250));
      }
      return [];
    })();
    const trimmedRun = accounts.find((account) => (account.trimmedImages ?? 0) >= 1);
    expect(trimmedRun).toBeTruthy();
    expect(trimmedRun!.tools.browser_take_screenshot?.calls).toBeGreaterThanOrEqual(1);
    expect(trimmedRun!.tools.browser_take_screenshot!.ms).toBeGreaterThan(0);
    await w.screenshot("J5-artifact-and-telemetry");
  });
});
