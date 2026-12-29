import { TOOL_TEXT_BUDGET_BYTES } from "@jinn/host-sdk";
import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join, relative, sep } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { addCustomProviderThroughSettings, bindWorkspace, send, toolReceipt, toolTexts } from "./harness/flows";
import { allowPageScripts, finish, launchApp, makeDirs, removeDirs, type AppDirs, type LaunchedApp } from "./harness/launchApp";

const pause = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function pwRefOf(texts: readonly string[], needle: string): string {
  for (let i = texts.length - 1; i >= 0; i -= 1) {
    const text = texts[i] ?? "";
    const line = text
      .split("\n")
      .find((candidate) => candidate.includes(needle) && /\[ref=[a-z0-9]+\]/i.test(candidate));
    const found = line ? /\[ref=([a-z0-9]+)\]/i.exec(line) : null;
    if (found?.[1]) return found[1];
  }
  throw new Error(`No Playwright ref matching「${needle}」in:\n${(texts.at(-1) ?? "").slice(0, 600)}`);
}

/**
 * The session's value, made for this one run: the server sets it, the server checks it, and it is
 * written nowhere else — not in what the model is told, not in a tool call's arguments, not in this
 * file. Until 2026-12-14 the same made-up value was in the cookie, on the page and in what the model
 * was told to wait for, so asserting that the model read it masked proved a field was covered and
 * nothing about the request as a whole.
 */
const sessionValue = `sv_${randomBytes(16).toString("hex")}`;

/** Whether the request carries the session this run set: the server's own word on it, not the page's. */
const loggedIn = (cookie: string): boolean => cookie.split(";").some((part) => part.trim() === `session_token=${sessionValue}`);

/**
 * Local test server providing:
 * - `/oauth-start`: opener page calling `window.open('/oauth-popup', 'oauth_win', 'width=500,height=650')`
 * - `/oauth-popup`: sets persistent `HttpOnly` auth cookie `session_token=<this run's value>`, tells the opener
 *   only that it succeeded — `postMessage({ type: 'oauth-ok' }, '*')`, no value — then `window.close()`
 * - `/whoami`: says whether the request carried that session (`LOGGED_IN` / `NONE`), checked by the server, so
 *   cross-restart persistence and multi-profile isolation are proved without the value ever being on a page;
 *   carries a block of padding over the budget of one return, so that an output too large to send is really saved
 * - `/cookie-echo`: shows the `Cookie` header as it came — for the one check that a cookie a page does show is
 *   masked on its way to the model
 * - `/editor`: rich ProseMirror-like contenteditable page with keyboard shortcuts (`Meta+a` / typing)
 * - `/files`: a quiet button and a link that downloads `/report`, a CSV attachment
 */
async function startAcceptanceAuthServer(): Promise<{ readonly server: Server; readonly baseUrl: string }> {
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = req.url ?? "/";
    if (url.startsWith("/oauth-start")) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><head><title>OAuth Login Test</title></head><body>
        <h1>OAuth Opener</h1>
        <button id="google-btn" onclick="window.open('/oauth-popup', 'oauth_win', 'width=500,height=650')">Continue with Google</button>
        <div id="oauth-status">waiting</div>
        <div id="ua-box"></div>
        <script>
          document.getElementById('ua-box').textContent = navigator.userAgent;
          window.addEventListener('message', (ev) => {
            if (ev.data && ev.data.type === 'oauth-ok') {
              document.getElementById('oauth-status').textContent = 'OPENER_RECEIVED';
            }
          });
        </script>
      </body></html>`);
      return;
    }
    if (url.startsWith("/oauth-popup")) {
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "set-cookie": `session_token=${sessionValue}; Path=/; HttpOnly; Max-Age=86400; SameSite=Lax`,
      });
      res.end(`<!doctype html><html><head><title>OAuth Popup</title></head><body>
        <h1>Popup Auth</h1>
        <script>
          setTimeout(() => {
            if (window.opener) {
              window.opener.postMessage({ type: 'oauth-ok' }, '*');
              window.close();
            }
          }, 120);
        </script>
      </body></html>`);
      return;
    }
    if (url.startsWith("/whoami")) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><head><title>WhoAmI</title></head><body>
        <h1>Session Check</h1>
        <div id="cookie-val">${loggedIn(req.headers.cookie ?? "") ? "LOGGED_IN" : "NONE"}</div>
        <script type="application/json" id="pad">${"x".repeat(TOOL_TEXT_BUDGET_BYTES + 1)}</script>
      </body></html>`);
      return;
    }
    if (url.startsWith("/cookie-echo")) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><head><title>Cookie Echo</title></head><body>
        <h1>Cookie As Sent</h1>
        <div id="cookie-val">${req.headers.cookie ?? "NONE"}</div>
      </body></html>`);
      return;
    }
    if (url.startsWith("/editor")) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><head><title>Rich Editor</title></head><body>
        <h1>文档标题</h1>
        <div id="canvas" contenteditable="true" role="textbox" aria-label="正文编辑区" style="min-height:120px;border:1px solid #ccc;padding:8px;">初始内容</div>
        <div id="key-log"></div>
        <script>
          document.addEventListener('keydown', (e) => {
            document.getElementById('key-log').textContent = e.key + ':' + (e.metaKey || e.ctrlKey);
          });
        </script>
      </body></html>`);
      return;
    }
    if (url.startsWith("/files")) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><head><title>Files</title></head><body>
        <h1>Files</h1>
        <button id="quiet">Say hello</button> <a id="dl" href="/report">Download report</a>
        <p id="out"></p>
        <script>document.getElementById("quiet").addEventListener("click", () => { document.getElementById("out").textContent = "hello"; });</script>
      </body></html>`);
      return;
    }
    if (url.startsWith("/report")) {
      res.writeHead(200, { "content-type": "text/csv", "content-disposition": 'attachment; filename="quarterly-report.csv"' });
      res.end("name,value\nalpha,1\n");
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end("<!doctype html><html><head><title>Home</title></head><body><h1>Home</h1></body></html>");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { server, baseUrl: `http://127.0.0.1:${port}` };
}

/** Every file under a directory, by path. */
function filesUnder(dir: string): string[] {
  if (!statSync(dir, { throwIfNoEntry: false })?.isDirectory()) return [];
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .map((name) => join(dir, name as string))
    .filter((file) => statSync(file).isFile());
}

/**
 * That the session's value is nowhere it should not be: in no request made to the model, and in no
 * file the app wrote — the conversation's file and an output too large to send, saved whole, included.
 * A conversation file and a saved output must both be there, or the scan would cover nothing.
 */
function expectTheValueNowhere(app: LaunchedApp): void {
  app.model.requests.forEach((request, at) => expect(JSON.stringify(request), `request ${at + 1} to the model`).not.toContain(sessionValue));
  const files = filesUnder(app.dirs.jinnHome);
  expect(files.filter((file) => file.includes(`${sep}sessions${sep}`) && file.endsWith(".jsonl")).length).toBeGreaterThan(0);
  expect(files.filter((file) => file.includes(`${sep}blobs${sep}`)).length).toBeGreaterThan(0);
  for (const file of files) expect(readFileSync(file, "utf8"), relative(app.dirs.jinnHome, file)).not.toContain(sessionValue);
}

describe("应用硬验收：原生 Electron WebContentsView + CdpRelay + 官方 @playwright/mcp（5项红线）", () => {
  let srv: { readonly server: Server; readonly baseUrl: string };
  let dirs: AppDirs;
  let app1: LaunchedApp | undefined;
  let app2: LaunchedApp | undefined;
  let personalId = "";
  let businessId = "";
  /** What this profile calls its main agent; the handoff cards name it. */
  let agentName = "Jinn";

  beforeAll(async () => {
    srv = await startAcceptanceAuthServer();
    dirs = makeDirs();
    // Page scripts are allowed beforehand: these scenarios read pages with them and are not about that gate.
    allowPageScripts(dirs);
    app1 = await launchApp({ dirs, env: { JINN_BROWSER_RUNTIME: "electron-legacy" } });
    agentName =
      (await app1.bridge<Array<{ name: string; role: string }>>("partners.list()")).find((partner) => partner.role === "boss")
        ?.name ?? "Jinn";
    await addCustomProviderThroughSettings(app1.window, app1.model.url ?? "");
    await bindWorkspace(app1.window, app1.bridge, dirs.workspace);
    app1.model.clear();

    // Create two persistent isolated identities (Personal & Business)
    const snap1 = await app1.bridge<{ profiles: Array<{ id: string; name: string }> }>(
      `browser.upsertProfile(${JSON.stringify({ name: "Personal", mode: "isolated-partition", accountHint: "me@mail.example" })})`,
    );
    personalId = snap1.profiles.find((p) => p.name === "Personal")!.id;
    const snap2 = await app1.bridge<{ profiles: Array<{ id: string; name: string }> }>(
      `browser.upsertProfile(${JSON.stringify({ name: "Business", mode: "isolated-partition", accountHint: "work@company.example" })})`,
    );
    businessId = snap2.profiles.find((p) => p.name === "Business")!.id;
  }, 90_000);

  afterAll(async () => {
    await finish(app2, app1);
    removeDirs(dirs);
    srv?.server.close();
  });

  test("验收1+2：官方 @playwright/mcp 驱动原生 WebContentsView（富文本/快捷键/多标签/截图）+ 原生 UA + OAuth window.opener 回调零重启", async () => {
    const app = app1!;
    const w = app.window;
    const turnDone = (): Promise<void> => w.waitUntilGone({ name: "停止执行" }, 45_000);
    const latestTexts = (): string[] => toolTexts(app.model);

    // 1. Switch to Personal, test rich editor, keyboard press, multi-tab create/close, screenshot
    app.model.enqueue(
      { toolCalls: [["e_ts", "tool_search", { query: "browser_identity browser_handoff" }]] },
      { toolCalls: [["e0", "browser_identity", { action: "switch", profileId: personalId }]] },
      { toolCalls: [["e1", "mcp__browser__browser_navigate", { url: `${srv.baseUrl}/editor` }]] },
      { toolCalls: [["e2", "mcp__browser__browser_snapshot", {}]] },
      // Moving the caret there is reading; typing into it is editing. Neither is asked about.
      () => ({ toolCalls: [["e3", "mcp__browser__browser_click", { element: "正文编辑区", target: pwRefOf(latestTexts(), "正文编辑区"), intent: "read" }]] }),
      { toolCalls: [["e4", "mcp__browser__browser_press_key", { key: "End", intent: "read" }]] },
      () => ({ toolCalls: [["e5", "mcp__browser__browser_type", { element: "正文编辑区", target: pwRefOf(latestTexts(), "正文编辑区"), text: " + Playwright原生输入", intent: "edit" }]] }),
      { toolCalls: [["e6", "mcp__browser__browser_take_screenshot", { filename: "native-editor.png", type: "png", scale: "css" }]] },
      { toolCalls: [["e7", "mcp__browser__browser_tabs", { action: "new" }]] },
      { toolCalls: [["e8", "mcp__browser__browser_tabs", { action: "list" }]] },
      { toolCalls: [["e9", "mcp__browser__browser_tabs", { action: "close" }]] },
      { toolCalls: [["e10", "mcp__browser__browser_evaluate", { function: "() => document.getElementById('canvas')?.textContent ?? ''", intent: "read" }]] },
      { text: "编辑、多标签和截图全部成功。" },
    );
    await send(w, "用 Personal 测试编辑、快捷键、多标签和截图");
    await w.waitForText("编辑、多标签和截图全部成功。", 45_000);
    await turnDone();
    expect(latestTexts().join("\n")).toContain("Playwright原生输入");
    expect(app.leftoverEngines()).toBe(0);

    // 2. OAuth window.open popup in Personal preserves window.opener + writes HttpOnly cookie in the SAME partition!
    app.model.clear();
    app.model.enqueue(
      { toolCalls: [["o0", "browser_identity", { action: "switch", profileId: personalId }]] },
      { toolCalls: [["o1", "mcp__browser__browser_navigate", { url: `${srv.baseUrl}/oauth-start` }]] },
      { toolCalls: [["o2", "mcp__browser__browser_snapshot", {}]] },
      // A sign-in is asked about first, whatever the button is called; the person approves beside the page.
      () => ({ toolCalls: [["o3", "mcp__browser__browser_click", { element: "Continue with Google", target: pwRefOf(latestTexts(), "Continue with Google"), intent: "authorize" }]] }),
      { toolCalls: [["o4", "mcp__browser__browser_wait_for", { text: "OPENER_RECEIVED" }]] },
      { toolCalls: [["o5", "mcp__browser__browser_evaluate", { function: "() => ({ ua: document.getElementById('ua-box')?.textContent, status: document.getElementById('oauth-status')?.textContent })", intent: "read" }]] },
      { toolCalls: [["o6", "mcp__browser__browser_navigate", { url: `${srv.baseUrl}/whoami` }]] },
      { toolCalls: [["o7", "mcp__browser__browser_evaluate", { function: "() => document.getElementById('cookie-val')?.textContent ?? ''", intent: "read" }]] },
      // Over the budget of one return: the whole of it is saved elsewhere for the model to read on.
      { toolCalls: [["o8", "mcp__browser__browser_evaluate", { function: "() => document.getElementById('pad')?.textContent ?? ''", intent: "read" }]] },
      { text: "OAuth 弹窗回调与同分区登录态全部验证通过。" },
    );
    await send(w, "验证 OAuth 弹窗登录与回调");
    const rail = { role: "region", name: "浏览器操作确认" } as const;
    await w.waitForText("需要你确认", 30_000);
    expect(await w.textOf(rail)).toContain("点击「Continue with Google」");
    await w.clickWhenVisible({ name: "批准执行", within: rail });
    await w.waitUntilGone(rail, 5_000);
    await w.waitForText("OAuth 弹窗回调与同分区登录态全部验证通过。", 45_000);
    await turnDone();
    const oauthJoined = latestTexts().join("\n");
    // The opener was told it succeeded, and the server says the same session came back with the next
    // request. The model read a yes or no and nothing else: the value is in no request it was sent,
    // in no file the app wrote — the conversation's own and the output saved elsewhere included.
    expect(oauthJoined).toContain("OPENER_RECEIVED");
    expect(oauthJoined).toContain("LOGGED_IN");
    const saved = /全文保存在：(\S+)/u.exec(toolReceipt(app.model, "o8"))?.[1];
    expect(saved).toBeTruthy();
    expect(readFileSync(saved!, "utf8")).toContain("x".repeat(TOOL_TEXT_BUDGET_BYTES + 1));
    expectTheValueNowhere(app);
    // Orca-verified native Electron UA: keeps Electron & Chrome tokens, removes app token
    expect(oauthJoined).toContain("Electron/");
    expect(oauthJoined).toContain("Chrome/");
    expect(oauthJoined).not.toContain("@jinn/desktop");
  }, 120_000);

  test("验收：页面把 Cookie 原文显示出来时，模型读到的是遮住的字段；原值不在任何请求、会话文件和保存的大输出里", async () => {
    const app = app1!;
    const w = app.window;
    app.model.clear();
    app.model.enqueue(
      { toolCalls: [["c1", "browser_identity", { action: "switch", profileId: personalId }]] },
      { toolCalls: [["c2", "mcp__browser__browser_navigate", { url: `${srv.baseUrl}/cookie-echo` }]] },
      { toolCalls: [["c3", "mcp__browser__browser_evaluate", {
        function: `() => document.getElementById('cookie-val').textContent + ' ' + 'x'.repeat(${TOOL_TEXT_BUDGET_BYTES})`,
        intent: "read",
      }]] },
      { toolCalls: [["c4", "mcp__browser__browser_evaluate", {
        function: `() => document.getElementById('cookie-val').textContent.split('=')[1] + ' ' + 'x'.repeat(${TOOL_TEXT_BUDGET_BYTES})`,
        intent: "read",
      }]] },
      { text: "登录信息读完了。" },
    );
    await send(w, "读一下页面上显示的登录信息");
    await w.waitForText("登录信息读完了。", 45_000);
    await w.waitUntilGone({ name: "停止执行" }, 45_000);
    // Apart from the login check above, on its own: a page that does show the cookie has it masked on
    // the way to the model, as a field — and the value behind it is in nothing the app sent or wrote.
    const receipt = toolReceipt(app.model, "c3");
    const masked = /session_token=\[REDACTED:VALUE_[a-z2-7]{8}\]/;
    expect(receipt).toMatch(masked);
    const file = /全文保存在：(\S+)/u.exec(receipt)?.[1];
    expect(file).toBeTruthy();
    const saved = readFileSync(file!, "utf8");
    expect(saved).not.toContain(sessionValue);
    expect(saved).toMatch(masked);
    const bare = toolReceipt(app.model, "c4");
    const placeholder = masked.exec(saved)![0].slice("session_token=".length);
    expect(bare).toContain(placeholder);
    const echoed = /全文保存在：(\S+)/u.exec(bare)?.[1];
    expect(echoed).toBeTruthy();
    const echoedText = readFileSync(echoed!, "utf8");
    expect(echoedText).toContain(placeholder);
    expect(echoedText).not.toContain(sessionValue);
    expectTheValueNowhere(app);
  }, 60_000);

  test("验收2b：真实 Google 登录提交不被拒登（原生 Electron UA，不伪装纯 Chrome）", async () => {
    const app = app1!;
    const w = app.window;
    const turnDone = (): Promise<void> => w.waitUntilGone({ name: "停止执行" }, 45_000);
    // Submitting a synthetic address exercises the same browser check that redirected spoofed
    // Chrome UAs to /v3/signin/rejected ("This browser or app may not be secure").
    const submitProbeEmail = `async () => {
      const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const input = document.querySelector('#identifierId') || document.querySelector('input[type="email"]');
      if (!input) return { submitted: false, url: location.href, title: document.title, text: (document.body?.innerText ?? '').slice(0, 300) };
      input.focus();
      input.value = 'jinn-probe-signin@example.com';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
      await sleep(400);
      const button = document.querySelector('#identifierNext button') || document.querySelector('#identifierNext') || Array.from(document.querySelectorAll('button')).find((item) => /next|下一步/iu.test(item.innerText ?? ''));
      const form = input.closest('form');
      if (!button && !form) return { submitted: false };
      const started = performance.now();
      if (button) button.click(); else form.requestSubmit();
      await sleep(5000);
      const submitted = performance.getEntriesByType('resource').some(entry =>
        entry.startTime >= started && entry.responseStatus === 200 &&
        new URL(entry.name).origin === location.origin && new URL(entry.name).pathname.includes('/signin/') &&
        ['fetch', 'xmlhttprequest'].includes(entry.initiatorType));
      return { submitted, url: location.href, title: document.title, text: (document.body?.innerText ?? '').slice(0, 500) };
    }`;
    app.model.clear();
    app.model.enqueue(
      { toolCalls: [["g1", "mcp__browser__browser_navigate", { url: "https://accounts.google.com/v3/signin/identifier?continue=https%3A%2F%2Fwww.google.com%2F&flowName=GlifWebSignIn&flowEntry=ServiceLogin&hl=en" }]] },
      { toolCalls: [["g2", "mcp__browser__browser_evaluate", { intent: "authorize", function: submitProbeEmail }]] },
      { text: "Google 登录页已检查。" },
    );
    await send(w, "检查 Google 登录页");
    const rail = { role: "region", name: "浏览器操作确认" } as const;
    await w.waitForText("需要你确认", 30_000);
    expect(await w.textOf(rail)).toContain("accounts.google.com");
    await w.clickWhenVisible({ name: "批准执行", within: rail });
    await w.waitUntilGone(rail, 5_000);
    await w.waitForText("Google 登录页已检查。", 75_000);
    await turnDone();
    const out = toolReceipt(app.model, "g2");
    expect(out).toMatch(/"submitted"\s*:\s*true/u);
    expect(out).toContain("accounts.google.com");
    expect(out).toMatch(/couldn[’']t find (this account|your Google Account)|找不到您的 Google 帐号/iu);
    expect(out).not.toContain("This browser or app may not be secure");
    expect(out).not.toContain("此浏览器或应用可能不安全");
    expect(out).not.toContain("/signin/rejected");
  }, 90_000);

  test("验收4：多身份彻底隔离 + 零重启弹出/收回独立大窗 + Overlay Guard + 隐藏态持续 65 秒零掉线", async () => {
    const app = app1!;
    const w = app.window;
    const turnDone = (): Promise<void> => w.waitUntilGone({ name: "停止执行" }, 45_000);

    // 1. Multi-profile isolation: Business must NOT see Personal's session_token cookie!
    app.model.clear();
    app.model.enqueue(
      { toolCalls: [["b1", "browser_identity", { action: "switch", profileId: businessId }]] },
      { toolCalls: [["b2", "mcp__browser__browser_navigate", { url: `${srv.baseUrl}/whoami` }]] },
      { toolCalls: [["b3", "mcp__browser__browser_evaluate", { function: "() => document.getElementById('cookie-val')?.textContent ?? ''", intent: "read" }]] },
      { text: "Business 隔离检查完成。" },
    );
    await send(w, "检查 Business 身份是否隔离");
    await w.waitForText("Business 隔离检查完成。", 45_000);
    await turnDone();
    // The server's own word: this identity's request carried no session, and the model read exactly that.
    expect(toolReceipt(app.model, "b3")).toContain("NONE");
    expectTheValueNowhere(app);

    // 2. Zero-restart Popout (takeOver) and Dock (handBack) preserve live JS memory state without reloading!
    await app.bridge(`browser.openTab('tab-popout-check', ${JSON.stringify(personalId)}, ${JSON.stringify(`${srv.baseUrl}/whoami?popout=1`)})`);
    const popPage = await (async () => {
      for (let i = 0; i < 40; i += 1) {
        const found = await app.pageShowing("/whoami?popout=1");
        if (found) return found;
        await pause(200);
      }
      return null;
    })();
    expect(popPage).not.toBeNull();
    await popPage!.evaluate("window.__jinnLiveMarker = 'ZERO_RELOAD_OK'");
    await app.bridge("browser.popOut('tab-popout-check')");
    await pause(300);
    expect(await popPage!.evaluate<string>("window.__jinnLiveMarker")).toBe("ZERO_RELOAD_OK");
    await app.bridge("browser.dock('tab-popout-check')");
    await pause(300);
    expect(await popPage!.evaluate<string>("window.__jinnLiveMarker")).toBe("ZERO_RELOAD_OK");
    popPage!.close();

    // 3. Collapse workbench (hidden offscreen WebContentsView) and run continuous Playwright ops past 65s!
    if (await w.exists({ name: "收起工作台" })) {
      await w.clickWhenVisible({ name: "收起工作台", nth: 0 });
      await pause(300);
    }
    const startTs = Date.now();
    for (let round = 1; round <= 3; round += 1) {
      if (round > 1) await pause(33_000);
      const firstRequest = app.model.requests.length;
      app.model.clear();
      app.model.enqueue(
        { toolCalls: [[`s${round}a`, "browser_identity", { action: "switch", profileId: personalId }]] },
        { toolCalls: [[`s${round}b`, "mcp__browser__browser_navigate", { url: `${srv.baseUrl}/whoami?r=${round}` }]] },
        { toolCalls: [[`s${round}c`, "mcp__browser__browser_evaluate", { function: "() => document.getElementById('cookie-val')?.textContent ?? ''", intent: "read" }]] },
        { toolCalls: [[`s${round}d`, "mcp__browser__browser_take_screenshot", { filename: `hidden-round-${round}.png`, type: "png", scale: "css" }]] },
        { text: `后台长稳轮次 ${round} 完成。` },
      );
      await send(w, `执行后台长稳检查 ${round}`);
      await w.waitForText(`后台长稳轮次 ${round} 完成。`, 45_000);
      await turnDone();
      // Background requests can follow the screenshot. Validate what Pi actually
      // received for each call this round and check the file independently.
      const receipt = (step: string): string => toolReceipt(app.model, `s${round}${step}`, firstRequest + 1);
      expect(receipt("a")).toContain(personalId);
      expect(receipt("b")).toContain(`${srv.baseUrl}/whoami?r=${round}`);
      expect(receipt("c")).toContain("LOGGED_IN");
      const filename = `hidden-round-${round}.png`;
      expect(receipt("d")).toContain(filename);
      const files = filesUnder(join(app.dirs.userData, "jinn", "artifacts")).filter(file => file.endsWith(sep + filename));
      expect(files).toHaveLength(1);
      expect(readFileSync(files[0]!).subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
    }
    expect(Date.now() - startTs).toBeGreaterThanOrEqual(65_000);
    expect(app.leftoverEngines()).toBe(0);
  }, 180_000);

  test("验收：人接管时主 Agent 还在跑，之后的「交给主 Agent 继续」立刻生效，排队的操作接着做", async () => {
    const app = app1!;
    const w = app.window;
    const turnDone = (): Promise<void> => w.waitUntilGone({ name: "停止执行" }, 45_000);
    app.model.clear();
    app.model.enqueue(
      { toolCalls: [["k1", "mcp__browser__browser_navigate", { url: `${srv.baseUrl}/editor` }]] },
      { toolCalls: [["k2", "mcp__browser__browser_wait_for", { time: 4 }]] },
      { toolCalls: [["k3", "mcp__browser__browser_evaluate", { function: "() => 'PAUSED-CALL-RAN:' + document.title", intent: "read" }]] },
      { text: "接管与交还都验证完了。" },
    );
    const before = app.model.requests.length;
    await send(w, "验证我来操作之后交还");

    // While the agent is busy with its 4-second wait, the person takes over.
    await pause(1_500);
    await app.bridge("browser.takeOver(undefined, '测试我来操作')");
    expect((await app.bridge<{ agentStatus: { mode: string } }>("browser.getLiveState()")).agentStatus.mode).toBe("user_control");

    // The agent's next browser call arrives and stays paused: no further model request is made.
    for (let i = 0; i < 50 && app.model.requests.length < before + 3; i += 1) await pause(200);
    expect(app.model.requests.length).toBe(before + 3);
    await pause(1_000);
    expect(app.model.requests.length).toBe(before + 3);

    // Handing back returns at once (before 2026-12-08 this call never returned) and the paused call goes on.
    const started = Date.now();
    expect(await app.bridge<boolean>("browser.handBack()")).toBe(true);
    expect(Date.now() - started).toBeLessThan(3_000);
    await w.waitForText("接管与交还都验证完了。", 30_000);
    await turnDone();
    expect(app.model.requests.length).toBe(before + 4);
    expect(toolTexts(app.model, app.model.requests[before + 2]).join("\n")).not.toContain("PAUSED-CALL-RAN");
    expect(toolTexts(app.model, app.model.requests[before + 3]).join("\n")).toContain("PAUSED-CALL-RAN");
  }, 60_000);

  test("验收：主 Agent 请人登录而人在别的页面——角落通知卡带人回去，「这次不处理」立刻结束等待", async () => {
    const app = app1!;
    const w = app.window;
    const turnDone = (): Promise<void> => w.waitUntilGone({ name: "停止执行" }, 45_000);
    const before = app.model.requests.length;
    app.model.clear();
    app.model.enqueue(
      { toolCalls: [["n0", "mcp__browser__browser_navigate", { url: `${srv.baseUrl}/whoami` }]] },
      { toolCalls: [["n1", "browser_handoff", { reason: "请登录测试站点" }]] },
      { text: "等待结束了。" },
    );
    await send(w, "演示一次登录交接");
    for (let i = 0; i < 50 && app.model.requests.length < before + 2; i += 1) await pause(200);
    expect(app.model.requests.length).toBe(before + 2);
    await w.waitForText("请登录测试站点", 10_000);

    // Elsewhere in the app, the same request reaches the person as a card in the corner.
    await w.clickWhenVisible({ name: "收件箱", role: "button" });
    await w.waitForText(`${agentName} 需要你在内置浏览器里处理一件事`, 10_000);
    expect(await w.exists({ name: "这次不处理" })).toBe(true);

    // The card leads back to the conversation that asked.
    await w.clickWhenVisible({ name: "去处理" });
    await w.waitForText(`请在下方内置浏览器完成登录或验证，完成后交给 ${agentName} 继续`, 10_000);

    // Declining ends the wait at once, and the agent is told it was declined.
    await w.waitUntilGone({ role: "button", name: "去处理" });
    await w.clickWhenVisible({ role: "button", name: "这次不处理" });
    await w.waitForText("等待结束了。", 30_000);
    await turnDone();
    expect(toolTexts(app.model, app.model.requests[before + 2]).join("\n")).toContain("用户这次不处理你请求的登录或验证");
  }, 60_000);

  test("验收：没改变网址的点击也带回当前页面；下载的文件和导出的 PDF 都告诉了模型", async () => {
    const app = app1!;
    const w = app.window;
    app.model.clear();
    const firstRequest = app.model.requests.length;
    app.model.enqueue(
      { toolCalls: [["r0", "browser_identity", { action: "switch", profileId: personalId }]] },
      { toolCalls: [["r1", "mcp__browser__browser_navigate", { url: `${srv.baseUrl}/files` }]] },
      { toolCalls: [["r2", "mcp__browser__browser_snapshot", {}]] },
      () => ({ toolCalls: [["r3", "mcp__browser__browser_click", { element: "download link", target: pwRefOf(toolTexts(app.model), "Download report"), intent: "read" }]] }),
      () => ({ toolCalls: [["r4", "mcp__browser__browser_click", { element: "Say hello button", target: pwRefOf(toolTexts(app.model), "Say hello"), intent: "edit" }]] }),
      { toolCalls: [["r5", "mcp__browser__browser_pdf_save", { filename: "files-page.pdf" }]] },
      { toolCalls: [["r6", "mcp__browser__browser_navigate", { url: `${srv.baseUrl}/report` }]] },
      { text: "回执、下载和导出都看到了。" },
    );
    await send(w, "下载报表、点一下按钮、导出 PDF");
    await w.waitForText("回执、下载和导出都看到了。", 45_000);
    await w.waitUntilGone({ name: "停止执行" }, 45_000);

    const [switched, opened, snapshot, downloadClick, quietClick, pdf, downloadNavigation] =
      Array.from({ length: 7 }, (_, i) => toolReceipt(app.model, `r${i}`, firstRequest + 1));
    expect(switched).toContain(`已切换到浏览器身份「Personal」（${personalId}`);
    expect(opened).toContain("Page Title: Files");
    expect(snapshot).toContain("Download report");
    // A click that downloaded a file names the file and where it is, and still says where the page is.
    expect(downloadClick).toContain(`- Page URL: ${srv.baseUrl}/files`);
    expect(downloadClick).toMatch(/已下载「quarterly-report(?: \(\d+\))?\.csv」，保存在 ".+quarterly-report(?: \(\d+\))?\.csv"/);
    // A click that changed neither the address nor the title used to come back as nothing at all.
    expect(quietClick).toBe(`### Page\n- Page URL: ${srv.baseUrl}/files\n- Page Title: Files`);
    // Printing to PDF failed on every page before; now the model gets the file.
    expect(pdf).toContain("files-page.pdf");
    expect(pdf).not.toContain("### Error");
    // Opening a download address used to fail after three seconds without a word about the file.
    expect(downloadNavigation).not.toContain("Download is starting");
    expect(downloadNavigation).toContain("已下载「quarterly-report");
    expect(app.leftoverEngines()).toBe(0);
  }, 60_000);

  test("验收3+5：彻底退出并重启 Electron 进程后登录态 Cookie 100% 持久保留 + 退出零残留进程", async () => {
    // Completely shut down Electron #1
    const closed1 = await app1!.close();
    expect(closed1.exit).toBe("quit");
    expect(app1!.leftoverProcesses()).toBe(0);
    expect(app1!.leftoverEngines()).toBe(0);
    const model1 = app1!.model;
    app1 = undefined;

    // Launch brand-new Electron #2 reusing the exact same userData/Partitions directory!
    app2 = await launchApp({ dirs, model: model1, env: { JINN_BROWSER_RUNTIME: "electron-legacy" } });
    const w = app2.window;
    const turnDone = (): Promise<void> => w.waitUntilGone({ name: "停止执行" }, 45_000);
    const latestTexts = (): string[] => toolTexts(app2!.model);

    app2.model.clear();
    app2.model.enqueue(
      { toolCalls: [["p0", "tool_search", { query: "browser_identity" }]] },
      { toolCalls: [["p1", "browser_identity", { action: "switch", profileId: personalId }]] },
      { toolCalls: [["p2", "mcp__browser__browser_navigate", { url: `${srv.baseUrl}/whoami?afterRestart=1` }]] },
      { toolCalls: [["p3", "mcp__browser__browser_evaluate", { function: "() => document.getElementById('cookie-val')?.textContent ?? ''", intent: "read" }]] },
      { text: "重启后登录态验证完成。" },
    );
    await send(w, "重启后验证 Personal 登录态是否还在");
    await w.waitForText("重启后登录态验证完成。", 45_000);
    await turnDone();
    expect(toolReceipt(app2.model, "p3", 0)).toContain("LOGGED_IN");
    // Across the restart too: both processes' requests, and every file either wrote.
    expectTheValueNowhere(app2);

    const closed2 = await app2.close();
    expect(closed2.exit).toBe("quit");
    expect(app2.leftoverProcesses()).toBe(0);
    expect(app2.leftoverEngines()).toBe(0);
  }, 120_000);
});
