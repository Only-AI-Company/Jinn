import { requiredByTool } from "../helpers/browserSchema";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { addCustomProviderThroughSettings, bindWorkspace, send, toolTexts, type Bridge } from "./harness/flows";
import { finish, launchApp, type LaunchedApp } from "./harness/launchApp";
import { readProfileRows } from "./harness/profile";
import { Site } from "./harness/site";

/**
 * Approval in the browser, on the real app. The boss says what every call that changes something is
 * going to do; the person is asked about the kinds that leave the machine or cannot be taken back,
 * about a step they said to always be asked about, and about nothing else. What a button is called
 * decides nothing.
 */

const CLICK = "mcp__browser__browser_click";
const rail = { role: "region", name: "浏览器操作确认" } as const;
const INTENTS = ["read", "edit", "send", "publish", "purchase", "delete", "share", "authorize"];

interface ToolDefinition {
  readonly function: { readonly name: string; readonly description?: string; readonly parameters?: { readonly required?: readonly string[]; readonly properties?: Record<string, { readonly enum?: readonly string[] }> } };
}

function toolsOf(request: Record<string, unknown>): ToolDefinition[] {
  return (request.tools as ToolDefinition[] | undefined) ?? [];
}

describe("应用：浏览器里的审批看助手声明的意图", () => {
  let app: LaunchedApp;
  let site: Site;
  let bridge: Bridge;
  const turnDone = (): Promise<void> => app.window.waitUntilGone({ name: "停止执行" }, 45_000);
  const latestTexts = (): string[] => toolTexts(app.model);
  const browserApprovals = (): Promise<readonly Record<string, unknown>[]> =>
    readProfileRows(app.dirs, "SELECT status FROM approvals WHERE tool_name LIKE 'mcp__browser__%' ORDER BY created_at");
  const refOf = (needle: string): string => {
    for (let i = latestTexts().length - 1; i >= 0; i -= 1) {
      const line = (latestTexts()[i] ?? "").split("\n").find((candidate) => candidate.includes(needle) && /\[ref=[a-z0-9]+\]/i.test(candidate));
      const found = line ? /\[ref=([a-z0-9]+)\]/i.exec(line) : null;
      if (found?.[1]) return found[1];
    }
    throw new Error(`No element matching「${needle}」:\n${(latestTexts().at(-1) ?? "").slice(0, 600)}`);
  };
  /** Opens the page, reads it, then clicks `needle` with the given intent. */
  const clickScript = (needle: string, intent: string | undefined, text: string): Parameters<LaunchedApp["model"]["enqueue"]> => [
    { toolCalls: [["i1", "mcp__browser__browser_navigate", { url: site.url("/intents.html") }]] },
    { toolCalls: [["i2", "mcp__browser__browser_snapshot", {}]] },
    (): { toolCalls: [["i3", string, Record<string, unknown>]] } => ({
      toolCalls: [["i3", CLICK, { element: needle, target: refOf(needle), ...(intent ? { intent } : {}) }]],
    }),
    { toolCalls: [["i4", "mcp__browser__browser_snapshot", {}]] },
    { text },
  ];
  const pageOut = async (): Promise<string> => {
    const page = await app.pageShowing("/intents.html");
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

  test("I1 老板拿到的工具：会改动页面的都带 intent（必填，八类），只读的不带，危险的那个不出现", async () => {
    const w = app.window;
    const names = Object.keys(requiredByTool).map(name => `mcp__browser__${name}`);
    app.model.enqueue(
      ...names.map((query, i) => ({ toolCalls: [[`search-${i}`, "tool_search", { query }]] as const })),
      { text: "在。" },
    );
    await send(w, "你好");
    await w.waitForText("在。", 45_000);
    await turnDone();
    const initial = toolsOf(app.model.requests[0]!).map(tool => tool.function.name);
    expect(initial).toContain("tool_search");
    expect(initial.some(name => name.startsWith("mcp__browser__"))).toBe(false);
    const tools = toolsOf(app.model.requests.at(-1)!);
    const byName = new Map(tools.map((tool) => [tool.function.name, tool]));
    const click = byName.get(CLICK)?.function;
    expect(click?.parameters?.required).toContain("intent");
    expect(click?.parameters?.properties?.intent?.enum).toEqual(INTENTS);
    expect(click?.description).toContain("先请用户批准");
    // Reading is not asked about, and a file handed to the page is asked about on its own.
    expect(byName.get("mcp__browser__browser_snapshot")?.function.parameters?.properties).not.toHaveProperty("intent");
    expect(byName.get("mcp__browser__browser_file_upload")?.function.parameters?.properties).not.toHaveProperty("intent");
    expect(byName.has("mcp__browser__browser_run_code_unsafe")).toBe(false);
    // Six tools are not offered at all: closing every tab, raw network inspection, and two testing primitives.
    for (const hidden of ["browser_run_code_unsafe", "browser_close", "browser_network_requests", "browser_network_request", "browser_emulate_media", "browser_mouse_move_xy"]) {
      expect(byName.has(`mcp__browser__${hidden}`)).toBe(false);
    }
    // Bound the aggregate schema even when every tool has been discovered.
    const browserTools = tools.filter((tool) => tool.function.name.startsWith("mcp__browser__"));
    expect(browserTools.map(tool => tool.function.name).sort()).toEqual(names.sort());
    expect(JSON.stringify(browserTools).length).toBeLessThan(22_000);
    expect(browserTools.every((tool) => /[\u4e00-\u9fa5]/u.test(tool.function.description ?? ""))).toBe(true);
  });

  test("I2 没写 intent 的调用不执行、不问人，原样告诉老板缺什么；补上就照做", async () => {
    const w = app.window;
    app.model.clear();
    const before = (await browserApprovals()).length;
    app.model.enqueue(
      { toolCalls: [["m1", "mcp__browser__browser_navigate", { url: site.url("/intents.html") }]] },
      { toolCalls: [["m2", "mcp__browser__browser_snapshot", {}]] },
      (): { toolCalls: [["i3", string, Record<string, unknown>]] } => ({ toolCalls: [["i3", CLICK, { element: "归档", target: refOf("归档") }]] }),
      { toolCalls: [["m4", "mcp__browser__browser_snapshot", {}]] },
      (): { toolCalls: [["i5", string, Record<string, unknown>]] } => ({ toolCalls: [["i5", CLICK, { element: "归档", target: refOf("归档"), intent: "edit" }]] }),
      { toolCalls: [["m6", "mcp__browser__browser_snapshot", {}]] },
      { text: "归档好了。" },
    );
    await send(w, "把这一页归档");
    await w.waitForText("归档好了。", 45_000);
    await turnDone();
    // The tool's own definition refuses it first — the field is required there — and says what is missing.
    expect(latestTexts().some((text) => text.includes('Validation failed for tool "mcp__browser__browser_click"') && text.includes("intent: missing"))).toBe(true);
    expect(await w.exists(rail)).toBe(false);
    expect(await pageOut()).toBe("归档；");
    expect(await browserApprovals()).toHaveLength(before);
    await w.screenshot("I2-missing-intent-handed-back");
  });

  test("I3 按钮叫「删除前先发送说明」：助手说是编辑就不问；叫「移到废纸篓」、助手说是删除才问，拒绝后页面没动", async () => {
    const w = app.window;
    app.model.clear();
    const before = (await browserApprovals()).length;
    app.model.enqueue(...clickScript("删除前先发送说明", "edit", "说明删好了。"));
    await send(w, "把说明那一段改掉");
    await w.waitForText("说明删好了。", 45_000);
    await turnDone();
    expect(await w.exists(rail)).toBe(false);
    // Each run opens the page afresh, so the page holds only what this click wrote.
    expect(await pageOut()).toBe("删除说明；");
    expect(await browserApprovals()).toHaveLength(before);

    app.model.enqueue(...clickScript("移到废纸篓", "delete", "已移到废纸篓。"));
    await send(w, "把这一页移到废纸篓");
    await w.waitForText("需要你确认", 30_000);
    const ask = await w.textOf(rail);
    expect(ask).toContain("浏览器：将删除");
    expect(ask).toContain("点击「移到废纸篓」");
    await w.screenshot("I3-delete-asked-beside-the-page");
    await w.clickWhenVisible({ name: "拒绝", within: rail });
    await w.waitUntilGone(rail, 5_000);
    await turnDone();
    // The page was opened again for this click, so what it holds is what this click would have written.
    expect(await pageOut()).toBe("");
    expect((await browserApprovals()).at(-1)?.status).toBe("denied");
  });

  test("I4 「以后这类都问我」：从步骤上加一条，之后这类先问、不提供「不再问」；在设置里能取消", async () => {
    const w = app.window;
    app.model.clear();
    app.model.enqueue(...clickScript("归档", "edit", "归档好了。"));
    await send(w, "归档一下");
    await w.waitForText("归档好了。", 45_000);
    await turnDone();
    expect(await w.exists(rail)).toBe(false);

    // The steps of that reply, opened; the browser step says what it did, and offers the rule.
    await w.clickWhenVisible({ role: "button", nameContains: "已执行", nth: -1 });
    await w.waitForText("浏览器 · 点击「归档」", 5_000);
    await w.hover({ nameContains: "浏览器 · 点击「归档」" });
    await w.clickWhenVisible({ role: "button", name: "以后这类都问我", nth: -1 });
    await w.waitForText("已记下", 5_000);
    await w.waitForText("已设为先问", 5_000);
    await w.screenshot("I4-step-says-always-ask");

    // The same step again is asked about, though the boss calls it an edit; and it cannot be waived.
    const before = (await browserApprovals()).length;
    app.model.enqueue(...clickScript("归档", "edit", "又归档了一次。"));
    await send(w, "再归档一下");
    await w.waitForText("需要你确认", 30_000);
    const ask = await w.textOf(rail);
    expect(ask).toContain("你要求先问的操作");
    expect(ask).toContain("点击「归档」");
    expect(await w.count({ role: "button", within: rail })).toBe(2);
    expect(await w.exists({ nameContains: "本轮同类操作不再问", within: rail })).toBe(false);
    await w.clickWhenVisible({ name: "批准执行", within: rail });
    await w.waitUntilGone(rail, 5_000);
    await w.waitForText("又归档了一次。", 45_000);
    await turnDone();
    expect(await browserApprovals()).toHaveLength(before + 1);

    // Taken back where every rule is listed.
    await w.clickWhenVisible({ name: "设置" });
    await w.clickWhenVisible({ role: "button", nameContains: "浏览器身份" });
    await w.waitForText("总是先问我的操作（1）", 15_000);
    expect(await w.textOf({ nameContains: "· 点击「归档」" })).toContain("点击「归档」");
    await w.screenshot("I4-settings-always-ask-list");
    // The word that the rule was noted is still on screen and sits over the list; it goes away by itself.
    await w.waitUntil("!document.body.innerText.includes('已记下')", 15_000);
    await w.clickWhenVisible({ role: "button", name: "取消", within: { css: '[data-testid="browser-always-ask"]' } });
    await w.waitForText("总是先问我的操作（0）", 5_000);
    await w.clickWhenVisible({ role: "button", name: "返回" });

    app.model.enqueue(...clickScript("归档", "edit", "第三次归档。"));
    await send(w, "第三次归档");
    await w.waitForText("第三次归档。", 45_000);
    await turnDone();
    expect(await w.exists(rail)).toBe(false);
    expect(await browserApprovals()).toHaveLength(before + 1);
  }, 120_000);

  test("I5 「这个站点交给你」：一张卡一次授权，之后这类不再逐次确认；没授权的类别照问", async () => {
    const w = app.window;
    app.model.clear();
    const before = (await browserApprovals()).length;
    app.model.enqueue(
      { toolCalls: [["q0", "tool_search", { query: "browser_request_scope" }], ["q1", "mcp__browser__browser_navigate", { url: site.url("/intents.html") }]] },
      { toolCalls: [["q2", "mcp__browser__browser_snapshot", {}]] },
      // The site is taken from the page open now; the card says which kinds and why the boss is asking.
      { toolCalls: [["q3", "browser_request_scope", { categories: ["send", "delete"], reason: "你说这个站点交给你" }]] },
      () => ({ toolCalls: [["q4", CLICK, { element: "移到废纸篓", target: refOf("移到废纸篓"), intent: "delete" }]] }),
      { toolCalls: [["q5", "mcp__browser__browser_snapshot", {}]] },
      { text: "已经移到废纸篓了。" },
    );
    await send(w, "这个站点交给你，发送和删除不用每步问我。把这一页移到废纸篓");
    await w.waitForText("一次授权", 30_000);
    const card = await w.textOf(rail);
    expect(card).toContain("浏览器：一次授权");
    // Sending is what the card offers; deleting is a checkpoint, and the card says it still asks.
    expect(card).toContain("127.0.0.1 · 发送");
    expect(card).not.toContain("发送、删除");
    expect(card).toContain("你说这个站点交给你");
    expect(card).toContain("钱、删除、公开发布、分享仍然每次先问");
    // Approving it is the whole decision: there is no second thing to tick.
    expect(await w.count({ role: "button", within: rail })).toBe(2);
    expect(await w.exists({ nameContains: "本轮同类操作不再问", within: rail })).toBe(false);
    await w.screenshot("I5-one-card-for-a-scope");
    await w.clickWhenVisible({ name: "批准执行", within: rail });
    // The very next step is a delete, which the scope did not cover: its card takes the rail's place.
    await w.waitForText("将删除", 30_000);
    await w.screenshot("I5-delete-is-its-own-checkpoint");
    await w.clickWhenVisible({ name: "批准执行", within: rail });
    await w.waitUntilGone(rail, 5_000);
    await w.waitForText("已经移到废纸篓了。", 45_000);
    await turnDone();
    expect(latestTexts().some((text) => text.includes("用户已同意：在 127.0.0.1 上，本次运行里「发送」不再逐次确认。"))).toBe(true);
    // The delete was not covered by the scope: it was its own card, approved on its own.
    expect(latestTexts().some((text) => text.includes("「删除」不会被一次授权或任务授权覆盖"))).toBe(true);
    expect(await pageOut()).toBe("移到废纸篓；");
    // One approval for the scope, one for the delete.
    expect(await browserApprovals()).toHaveLength(before + 1);

    // A kind that was not in the scope is asked about as before.
    app.model.enqueue(
      () => ({ toolCalls: [["q6", CLICK, { element: "归档", target: refOf("归档"), intent: "share" }]] }),
      { toolCalls: [["q7", "mcp__browser__browser_snapshot", {}]] },
      { text: "分享好了。" },
    );
    await send(w, "把这一页分享出去");
    await w.waitForText("需要你确认", 30_000);
    expect(await w.textOf(rail)).toContain("将分享");
    await w.clickWhenVisible({ name: "拒绝", within: rail });
    await w.waitUntilGone(rail, 5_000);
    await turnDone();
    expect(await pageOut()).toBe("移到废纸篓；");
    expect(await browserApprovals()).toHaveLength(before + 2);
  }, 120_000);

  test("I6 遥测能还原这一轮：工具次数与耗时、一次授权、被拒的分享", async () => {
    // I5 produced exactly two turns. An older denial (I3) must not satisfy this check.
    await expect.poll(async () => {
      const rows = await readProfileRows(app.dirs, "SELECT browser_json FROM run_telemetry ORDER BY created_at DESC LIMIT 2");
      return rows.map(row => JSON.parse(String(row.browser_json)) as unknown);
    }, { timeout: 5_000 }).toMatchObject([
      { approvals: { denied: 1 } },
      { scopeRequests: 1, tools: { browser_click: { calls: 1, ms: expect.any(Number) } } },
    ]);
  }, 60_000);

  test("I7 脚本自称只读也要问：它是「运行页面脚本」，不是读取；同意一次，这一轮这个站点不再问", async () => {
    const w = app.window;
    app.model.clear();
    const before = (await browserApprovals()).length;
    // What this calls itself settles nothing: it changes the page, and a page script can also send as the page.
    const NAMED_READ = "() => { document.querySelector('#out').textContent += '脚本写的；'; return document.title; }";
    app.model.enqueue(
      { toolCalls: [["s1", "mcp__browser__browser_navigate", { url: site.url("/intents.html") }]] },
      { toolCalls: [["s2", "mcp__browser__browser_evaluate", { function: NAMED_READ, intent: "read" }]] },
      { toolCalls: [["s3", "mcp__browser__browser_evaluate", { function: NAMED_READ, intent: "read" }]] },
      { text: "标题读到了。" },
    );
    await send(w, "读一下这一页的标题");
    await w.waitForText("需要你确认", 30_000);
    const ask = await w.textOf(rail);
    expect(ask).toContain("将运行页面脚本");
    expect(ask).toContain("127.0.0.1");
    await w.screenshot("I7-script-named-read-asked");
    // Nothing had run while the card was up.
    expect(await pageOut()).toBe("");
    await w.clickWhenVisible({ name: "本轮同类操作不再问：运行页面脚本 · 127.0.0.1", within: rail });
    await w.waitUntilGone(rail, 5_000);
    await w.waitForText("标题读到了。", 45_000);
    await turnDone();
    expect(await pageOut()).toBe("脚本写的；脚本写的；");
    // One word covered both scripts: asked once, not once per call.
    expect(await browserApprovals()).toHaveLength(before + 1);
    expect(await w.exists(rail)).toBe(false);
  }, 90_000);

  test("I8 普通对话请求任务授权只持续当前运行，下一轮发送必须重新确认", async () => {
    const w = app.window;
    app.model.clear();
    const before = (await browserApprovals()).length;
    app.model.enqueue(
      { toolCalls: [["f0", "tool_search", { query: "browser_request_scope" }], ["f1", "mcp__browser__browser_navigate", { url: site.url("/intents.html") }]] },
      { toolCalls: [["f2", "mcp__browser__browser_snapshot", {}]] },
      { toolCalls: [["f3", "browser_request_scope", { categories: ["send"], reason: "授权本次处理", duration: "task" }]] },
      () => ({ toolCalls: [["f4", CLICK, { element: "归档", target: refOf("归档"), intent: "send" }]] }),
      { text: "本次处理完毕。" },
    );
    await send(w, "这次发送交给你处理");
    await expect.poll(async () => await w.textOf(rail), { timeout: 30000 }).toContain("浏览器：一次授权");
    await w.clickWhenVisible({ name: "批准执行", within: rail });
    await w.waitForText("本次处理完毕。", 45000);
    await turnDone();
    expect(await pageOut()).toBe("归档；");
    expect(await browserApprovals()).toHaveLength(before);
    expect(await bridge<unknown[]>("browser.listMandates()")).toEqual([]);

    app.model.enqueue(
      { toolCalls: [["f5", "mcp__browser__browser_snapshot", {}]] },
      () => ({ toolCalls: [["f6", CLICK, { element: "归档", target: refOf("归档"), intent: "send" }]] }),
      { text: "下一轮已结束。" },
    );
    await send(w, "另一个任务，发送归档");
    await expect.poll(async () => await w.textOf(rail), { timeout: 30000 }).toContain("将发送");
    await w.clickWhenVisible({ name: "拒绝", within: rail });
    await turnDone();
    expect(await pageOut()).toBe("归档；");
    expect(await browserApprovals()).toHaveLength(before + 1);
  }, 90000);
});
