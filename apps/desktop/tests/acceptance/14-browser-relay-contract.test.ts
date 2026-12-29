import { existsSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { addCustomProviderThroughSettings, bindWorkspace, send, toolReceipt, toolTexts, type Bridge } from "./harness/flows";
import { allowPageScripts, finish, launchApp, makeDirs, type LaunchedApp } from "./harness/launchApp";

/**
 * End-to-end CDP relay contract against real Electron `WebContentsView` + `ElectronCdpRelay` +
 * official `@playwright/mcp`.
 *
 * Run this suite before and after any Electron or `@playwright/mcp` upgrade. It exercises every
 * bridged surface in one pass: navigation & back, snapshot & find, click/type/select/press_key,
 * coordinate click & wheel scroll, screenshot & PDF, multi-tab management, identity isolation,
 * renderer crash auto-recovery, mid-run stop unwind, human handoff resume, and asserts zero
 * unsupported CDP commands were emitted during the whole contract.
 */

const T = {
  nav: "mcp__browser__browser_navigate",
  back: "mcp__browser__browser_navigate_back",
  snap: "mcp__browser__browser_snapshot",
  find: "mcp__browser__browser_find",
  click: "mcp__browser__browser_click",
  type: "mcp__browser__browser_type",
  select: "mcp__browser__browser_select_option",
  key: "mcp__browser__browser_press_key",
  xy: "mcp__browser__browser_mouse_click_xy",
  wheel: "mcp__browser__browser_mouse_wheel",
  shot: "mcp__browser__browser_take_screenshot",
  pdf: "mcp__browser__browser_pdf_save",
  tabs: "mcp__browser__browser_tabs",
  eval: "mcp__browser__browser_evaluate",
  identity: "browser_identity",
  handoff: "browser_handoff",
} as const;

function refOf(texts: readonly string[], needle: string): string {
  for (let i = texts.length - 1; i >= 0; i -= 1) {
    const line = (texts[i] ?? "").split("\n").find((candidate) => candidate.includes(needle) && /\[ref=[a-z0-9]+\]/i.test(candidate));
    const found = line ? /\[ref=([a-z0-9]+)\]/i.exec(line) : null;
    if (found?.[1]) return found[1];
  }
  throw new Error(`No ref matching「${needle}」:\n${(texts.at(-1) ?? "").slice(0, 600)}`);
}

async function startContractServer(): Promise<{ readonly server: Server; readonly baseUrl: string }> {
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = req.url ?? "/";
    if (url === "/home") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html lang="zh"><head><meta charset="utf-8"><title>契约首页</title></head>
<body style="margin:0;height:2000px;font-family:sans-serif">
  <h1>契约首页</h1>
  <input id="note" aria-label="备注" value="初始值" />
  <select id="pick" aria-label="选项"><option value="a">甲</option><option value="b">乙</option></select>
  <button id="act" onclick="document.querySelector('#state').textContent = 'clicked:' + document.querySelector('#note').value + ':' + document.querySelector('#pick').value">记录状态</button>
  <div id="hit" style="position:fixed;top:12px;left:12px;width:60px;height:40px;background:#0a7" onclick="document.querySelector('#xy').textContent='xy-ok'"></div>
  <p id="state">empty</p>
  <p id="xy">xy-none</p>
  <a href="/second">去第二页</a>
</body></html>`);
      return;
    }
    if (url === "/second") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html lang="zh"><head><meta charset="utf-8"><title>契约第二页</title></head><body><h1>第二页内容</h1></body></html>`);
      return;
    }
    if (url === "/set-cookie") {
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "set-cookie": "relay_id=default_only; Path=/; HttpOnly; Max-Age=3600",
      });
      res.end(`<!doctype html><html><head><title>已种Cookie</title></head><body><h1>cookie-set</h1></body></html>`);
      return;
    }
    if (url === "/whoami") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><head><title>身份回显</title></head><body><pre id="cookie">${req.headers.cookie || "NO_COOKIE"}</pre></body></html>`);
      return;
    }
    if (url === "/slow") {
      // Never completes until client cancels, used to test Stop mid-run.
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.write("<!doctype html><html><head><title>慢页</title></head><body>loading...");
      return;
    }
    res.writeHead(404).end("not found");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as AddressInfo;
  return { server, baseUrl: `http://127.0.0.1:${addr.port}` };
}

describe("应用：内置浏览器 CDP 中继全能力契约", () => {
  let app: LaunchedApp;
  let site: { readonly server: Server; readonly baseUrl: string };
  let bridge: Bridge;
  const turnDone = (): Promise<void> => app.window.waitUntilGone({ name: "停止执行" }, 60_000);
  const latest = (): string[] => toolTexts(app.model);

  beforeAll(async () => {
    site = await startContractServer();
    // This suite is about what the relay carries, not about the script gate: the one script here is allowed beforehand.
    const dirs = makeDirs();
    allowPageScripts(dirs);
    app = await launchApp({ dirs, env: { JINN_BROWSER_RUNTIME: "electron-legacy" } });
    bridge = app.bridge;
    await addCustomProviderThroughSettings(app.window, app.model.url ?? "");
    await bindWorkspace(app.window, bridge, app.dirs.workspace);
    if (await app.window.exists({ name: "打开工作台" })) await app.window.clickWhenVisible({ name: "打开工作台" });
    app.model.clear();
  });

  afterAll(async () => {
    await finish(app);
    await new Promise<void>((resolve) => site?.server.close(() => resolve()));
  });

  test("C1–C4 导航/查找/点击/输入/按键/坐标/滚轮/截图/PDF 全链路正常", async () => {
    const w = app.window;
    app.model.enqueue(
      { toolCalls: [["c1", T.nav, { url: `${site.baseUrl}/home` }]] },
      { toolCalls: [["c2", T.find, { text: "记录状态" }]] },
      { toolCalls: [["c3", T.snap, {}]] },
      // Focus input, select all via Meta+a + Backspace, type new text, select option, click button.
      () => ({ toolCalls: [["c4", T.click, { element: "备注", target: refOf(latest(), "备注"), intent: "edit" }]] }),
      { toolCalls: [["c5", T.key, { key: "Meta+a", intent: "edit" }]] },
      { toolCalls: [["c6", T.key, { key: "Backspace", intent: "edit" }]] },
      () => ({ toolCalls: [["c7", T.type, { element: "备注", target: refOf(latest(), "备注"), text: "新值", intent: "edit" }]] }),
      () => ({ toolCalls: [["c8", T.select, { element: "选项", target: refOf(latest(), "选项"), values: ["乙"], intent: "edit" }]] }),
      () => ({ toolCalls: [["c9", T.click, { element: "记录状态", target: refOf(latest(), "记录状态"), intent: "edit" }]] }),
      // Coordinate click on fixed #hit box (top:12, left:12, 60x40) + wheel scroll.
      { toolCalls: [["c10", T.xy, { x: 40, y: 30, intent: "edit" }]] },
      { toolCalls: [["c11", T.wheel, { deltaX: 0, deltaY: 240 }]] },
      { toolCalls: [["c12", T.eval, { function: "() => ({ state: document.querySelector('#state').textContent, xy: document.querySelector('#xy').textContent, y: window.scrollY })", intent: "read" }]] },
      // Screenshot (jpeg viewport) + PDF save.
      { toolCalls: [["c13", T.shot, { scale: "css", type: "jpeg", filename: "contract-view.jpg" }]] },
      { toolCalls: [["c14", T.pdf, { filename: "contract-page.pdf" }]] },
      // Navigate to second page and back.
      { toolCalls: [["c15", T.nav, { url: `${site.baseUrl}/second` }]] },
      { toolCalls: [["c16", T.back, {}]] },
      { text: "基础链路完成。" },
    );

    await send(w, "跑一下浏览器基础契约");
    await w.waitForText("基础链路完成。", 90_000);
    await turnDone();

    const texts = latest();
    expect(texts.some((t) => t.includes("clicked:新值:b"))).toBe(true);
    expect(texts.some((t) => t.includes("xy-ok"))).toBe(true);
    const pdfReply = texts.find((t) => t.includes("contract-page.pdf")) ?? "";
    const pdfPath = /\]\(([^)\n]+contract-page\.pdf)\)/u.exec(pdfReply)?.[1] ?? /"([^"\n]+contract-page\.pdf)"/u.exec(pdfReply)?.[1];
    expect(pdfPath && existsSync(pdfPath)).toBe(true);
    expect(readFileSync(pdfPath!).subarray(0, 5).toString("utf8")).toBe("%PDF-");
    expect(texts.at(-1) ?? "").toContain("/home");
  });

  test("C5–C6 多标签管理与多身份 Cookie 隔离", async () => {
    const w = app.window;
    app.model.clear();
    app.model.enqueue(
      // Open second tab, list, switch back, close second tab.
      { toolCalls: [["t0", "tool_search", { query: "browser_identity browser_handoff" }], ["t1", T.tabs, { action: "new", url: `${site.baseUrl}/second` }]] },
      { toolCalls: [["t2", T.tabs, { action: "list" }]] },
      { toolCalls: [["t3", T.tabs, { action: "select", index: 0 }]] },
      { toolCalls: [["t4", T.tabs, { action: "close", index: 1 }]] },
      // Set cookie under default identity, verify default sees it, switch to anonymous and verify isolation.
      { toolCalls: [["t5", T.nav, { url: `${site.baseUrl}/set-cookie` }]] },
      { toolCalls: [["t6", T.nav, { url: `${site.baseUrl}/whoami` }]] },
      { toolCalls: [["t7", T.snap, {}]] },
      { toolCalls: [["t8", T.identity, { action: "switch", profileId: "anonymous" }]] },
      { toolCalls: [["t9", T.nav, { url: `${site.baseUrl}/whoami` }]] },
      { toolCalls: [["t10", T.snap, {}]] },
      { toolCalls: [["t11", T.identity, { action: "switch", profileId: "default" }]] },
      { text: "多标签和隔离完成。" },
    );

    await send(w, "测一下多标签和身份隔离");
    await w.waitForText("多标签和隔离完成。", 90_000);
    await turnDone();

    const tabs = toolReceipt(app.model, "t2");
    expect(tabs).toContain("契约首页");
    expect(tabs).toContain("契约第二页");
    expect(toolReceipt(app.model, "t7")).toContain("relay_id=default_only");
    const anonymous = toolReceipt(app.model, "t10");
    expect(anonymous).toContain("NO_COOKIE");
    expect(anonymous).not.toContain("relay_id=default_only");
  });

  test("C7–C9 崩溃自动重开、交接暂停/交还与中途停止不锁死，且全程零不支持的 CDP 指令", async () => {
    const w = app.window;
    app.model.clear();
    // 1. Open /home and crash its renderer via Electron's own CDP target, verify automatic reopen & crash notice.
    app.model.enqueue(
      { toolCalls: [["r1", T.nav, { url: `${site.baseUrl}/home` }]] },
      { text: "打开了。" },
    );
    await send(w, "打开首页");
    await w.waitForText("打开了。", 60_000);
    await turnDone();

    const page = await app.pageShowing("/home");
    expect(page).not.toBeNull();
    await page!.send("Page.crash").catch(() => undefined);

    app.model.clear();
    app.model.enqueue(
      { toolCalls: [["r2", T.snap, {}]] },
      { text: "崩溃恢复了。" },
    );
    await send(w, "看看页面还在不在");
    await w.waitForText("崩溃恢复了。", 60_000);
    await turnDone();
    const afterCrash = latest().at(-1) ?? "";
    expect(afterCrash).toContain("页面崩溃");
    expect(afterCrash).toContain("契约首页");

    // 2. Handoff pause -> hand back -> automation resumes on the same page.
    app.model.clear();
    app.model.enqueue(
      { toolCalls: [["h1", T.handoff, { reason: "契约测试交接" }]] },
      { toolCalls: [["h2", T.snap, {}]] },
      { text: "交接后继续完成。" },
    );
    await send(w, "请交给我处理一下");
    await w.waitForText("契约测试交接", 30_000);
    await bridge("browser.handBack()");
    await w.waitForText("交接后继续完成。", 60_000);
    await turnDone();
    expect(latest().at(-1) ?? "").toContain("契约首页");

    // 3. Stop mid-run while waiting on a handoff, then verify the next browser call still works immediately.
    app.model.clear();
    app.model.enqueue({ toolCalls: [["s1", T.handoff, { reason: "等待中被停止" }]] }, { text: "不会到这里。" });
    await send(w, "再来一次交接然后停掉");
    await w.waitForText("等待中被停止", 30_000);
    await w.clickWhenVisible({ name: "停止执行" });
    await turnDone();

    app.model.clear();
    app.model.enqueue(
      { toolCalls: [["s2", T.nav, { url: `${site.baseUrl}/second` }]] },
      { text: "停止后仍然可用。" },
    );
    await send(w, "去第二页");
    await w.waitForText("停止后仍然可用。", 60_000);
    await turnDone();
    expect(latest().at(-1) ?? "").toContain("契约第二页");

    // 4. Zero unsupported CDP commands logged across the entire contract suite.
    expect(app.output()).not.toContain("[Jinn Browser CDP] unsupported");
  });
});
