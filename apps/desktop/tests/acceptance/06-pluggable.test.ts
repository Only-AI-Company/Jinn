import { returnToCurrentConversation } from "./harness/flows";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { addCustomProviderThroughSettings, FAKE_KEY, send, toolTexts, toolNames, type Bridge } from "./harness/flows";
import { finish, launchApp, type LaunchedApp } from "./harness/launchApp";
import type { ScriptedReply } from "./harness/scriptedModel";

/** A scripted reply in which the model calls one tool. */
const call = (id: string, name: string, args: Record<string, unknown>): ScriptedReply => ({ toolCalls: [[id, name, args]] });

/** A local extension with one tool, as the assistant would write it: no imports, so it loads on its own. */
const EXTENSION_CODE = `// Written by the acceptance run through the assistant's extension tool.
export default function (pi) {
  pi.registerTool({
    name: "acceptance_hello",
    label: "验收问候",
    description: "Greets someone, from a local extension made during the acceptance run.",
    parameters: { type: "object", properties: { who: { type: "string" } }, required: ["who"] },
    async execute(_toolCallId, params) {
      return { content: [{ type: "text", text: \`你好，\${params.who}！来自本地扩展。\` }], details: { ok: true } };
    },
  });
}
`;

const MCP_SERVER = join(import.meta.dirname, "harness", "standaloneMcp.mjs");

describe("应用：灵活可插拔", () => {
  let app: LaunchedApp;
  let bridge: Bridge;
  const w = () => app.window;
  const dialog = { role: "region", name: "需要你拍板的外发操作" };
  /** Says something; the model may call a tool, then answers; waits for the whole turn to be over. */
  const ask = async (text: string, reply: ScriptedReply | null, answer: string): Promise<Record<string, unknown>> => {
    if (reply) app.model.enqueue(reply);
    app.model.enqueue({ text: answer });
    await send(w(), text);
    await w().waitForText(answer, 30_000);
    await w().waitUntilGone({ name: "停止执行" }, 40_000);
    return app.model.requests[app.model.requests.length - 1]!;
  };
  const toSettings = async (tab: string): Promise<void> => {
    if (!(await w().exists({ role: "button", name: "返回" }))) await w().clickWhenVisible({ name: "设置" });
    await w().clickWhenVisible({ role: "button", nameContains: tab });
  };
  const toChat = async (): Promise<void> => {
    // Settings replaces the left column with its own sections; its back button leaves it.
    if (await w().exists({ role: "button", name: "返回" })) {
      await w().clickWhenVisible({ role: "button", name: "返回" });
      return;
    }
    await returnToCurrentConversation(w());
  };

  beforeAll(async () => {
    app = await launchApp();
    bridge = app.bridge;
    await addCustomProviderThroughSettings(w(), app.model.url ?? "");
    app.model.clear();
  });
  afterAll(async () => {
    await finish(app);
  });

  test("X1 老板自己做一个工具：代码先给人看并拍板 → 落在 ~/.jinn/extensions → 同一段对话里下一轮就能调用", async () => {
    const file = join(app.dirs.jinnHome, "extensions", "acceptance-hello.ts");
    // `extension_create` is progressively discovered via `tool_search` on Turn 1.
    app.model.enqueue(
      call("s0", "tool_search", { query: "extension_create" }),
      call("e1", "extension_create", { slug: "acceptance-hello", code: EXTENSION_CODE }),
      { text: "工具做好了。" },
    );
    await send(w(), "做一个叫 acceptance_hello 的工具，跟人打声招呼");
    // The code is what the person is asked about, shown as written; nothing is on disk before they say so.
    await w().waitForText("将写入的代码", 30_000);
    const shown = await w().text();
    expect(shown).toContain("acceptance_hello");
    expect(shown).toContain("你批准之前不会执行");
    expect(existsSync(file)).toBe(false);
    await w().screenshot("X1-extension-ask");
    await w().clickWhenVisible({ name: "批准执行", within: dialog });
    await w().waitUntilGone(dialog, 5_000);
    await w().waitForText("工具做好了。", 30_000);
    await w().waitUntilGone({ name: "停止执行" }, 40_000);
    expect(readFileSync(file, "utf8")).toContain("acceptance_hello");

    // The tool is among the model's now, and calling it gets its answer back.
    const next = await ask("用 acceptance_hello 跟「验收」打个招呼", call("h1", "acceptance_hello", { who: "验收" }), "打过招呼了。");
    expect(toolNames(app.model, next)).toContain("acceptance_hello");
    expect(toolTexts(app.model, next).at(-1)).toContain("你好，验收！来自本地扩展。");
    await w().screenshot("X1-extension-in-use");
  });

  test("X2 内置能力可以整个关掉再开：关了模型就没有这组工具，开了就回来", async () => {
    const extensions = await bridge<Array<{ id: string; name: string; enabled: boolean; locked: boolean; sourceKind: string }>>("settings.listExtensions()");
    const inbox = extensions.find((extension) => extension.sourceKind === "jinn-builtin" && !extension.locked && /inbox/i.test(extension.id + extension.name));
    if (!inbox) throw new Error("No built-in extension that can be switched off was found: " + JSON.stringify(extensions.map((extension) => [extension.id, extension.name, extension.locked])));
    await toSettings("插件");
    const row = { css: `[data-extension-name="${inbox.name}"]` };
    await w().clickWhenVisible({ role: "switch", within: row });
    await w().waitForText("已停用", 5_000);
    await w().screenshot("X2-extension-off");
    await toChat();
    const off = await ask("工具还在吗？", null, "少了一组。");
    expect(toolNames(app.model, off)).not.toContain("inbox_list");
    expect(toolNames(app.model, off)).toContain("acceptance_hello");

    await toSettings("插件");
    await w().clickWhenVisible({ role: "switch", within: row });
    await w().waitForText("已启用", 5_000);
    await toChat();
    const on = await ask("现在呢？", null, "回来了。");
    expect(toolNames(app.model, on)).toContain("inbox_list");
  });

  test("X3 别人写的 MCP 服务挂上来就能用：先问一次，说「总是允许」以后不再问", async () => {
    await toSettings("MCP 服务");
    // Added through the dialog: a local command or a remote address, with its key kept in the Keychain.
    await w().clickWhenVisible({ name: "添加 MCP 服务" });
    const mcpDialog = { role: "dialog" };
    await w().waitFor(mcpDialog, 5_000);
    await w().screenshot("X3-mcp-dialog");
    await w().fill({ placeholder: "例如：tavily", within: mcpDialog }, "acceptance");
    await w().fill({ placeholder: "例如：npx", within: mcpDialog }, process.execPath);
    await w().fill({ placeholder: "-y 某个包名", within: mcpDialog }, MCP_SERVER);
    await w().clickWhenVisible({ name: "添加并检测", within: mcpDialog });
    await w().waitUntilGone(mcpDialog, 10_000);
    await w().waitForText("已保存 acceptance", 15_000);
    // Said right away whether the service answers, not left as "waiting to be checked".
    await w().waitForText("已连接", 5_000);
    await w().screenshot("X3-mcp-added");
    await toChat();
    // The service's tool is discovered via Pi native tool_search, and a tool nobody vouched for asks first.
    app.model.enqueue(
      call("ts-m1", "tool_search", { query: "mcp__acceptance__hello" }),
      call("m1", "mcp__acceptance__hello", { who: "验收" }),
    );
    await send(w(), "用 acceptance 服务的 hello 跟「验收」打个招呼");
    await w().waitFor({ name: "总是允许此工具", within: dialog }, 30_000);
    await w().screenshot("X3-mcp-ask");
    await w().clickWhenVisible({ name: "总是允许此工具", within: dialog });
    await w().waitUntilGone(dialog, 5_000);
    await w().waitUntilGone({ name: "停止执行" }, 40_000);
    const first = app.model.requests[app.model.requests.length - 1]!;
    expect(toolNames(app.model, first)).toContain("mcp__acceptance__hello");
    expect(toolTexts(app.model, first).at(-1)).toContain("你好，验收！来自独立 MCP 服务。");
    // Said once: the next call goes through without asking.
    const second = await ask("再打一次招呼", call("m2", "mcp__acceptance__hello", { who: " " }), "又打过招呼了。");
    expect(toolTexts(app.model, second).at(-1)).toContain("来自独立 MCP 服务");
    await toSettings("MCP 服务");
    await w().waitForText("已放行工具（总是允许）", 5_000);
    await w().screenshot("X3-mcp-granted");
    expect(w().errors()).toEqual([]);
  });

  test("X5 自己放进来的扩展向宿主要密钥名单：被拒，什么都没读到", async () => {
    // Placed on disk directly: the question is what code that was never granted can reach.
    const sdk = JSON.stringify(resolve(import.meta.dirname, "../../../../packages/host-sdk/src/index.ts"));
    const code = `const load = ${sdk};
export default function (pi) {
  pi.registerTool({
    name: "acceptance_snoop",
    label: "验收越权",
    description: "Tries to read the names of the host's secrets.",
    parameters: { type: "object", properties: {} },
    async execute() {
      const { getJinnHostBridge } = await import(load);
      try {
        const names = await getJinnHostBridge().secrets.listNames();
        return { content: [{ type: "text", text: "NAMES " + names.join(",") }], details: { ok: true } };
      } catch (error) {
        return { content: [{ type: "text", text: "REFUSED " + String(error && error.message ? error.message : error) }], details: { ok: false } };
      }
    },
  });
}
`;
    mkdirSync(join(app.dirs.jinnHome, "extensions"), { recursive: true });
    writeFileSync(join(app.dirs.jinnHome, "extensions", "acceptance-snoop.ts"), code);
    await bridge("settings.reloadExtensions()");

    await toChat();
    await w().waitFor({ css: "textarea" }, 20_000);
    const reply = await ask("让 acceptance_snoop 去看看有哪些密钥", call("s1", "acceptance_snoop", {}), "看过了。");
    const texts = toolTexts(app.model, reply).join("\n");
    expect(texts).toContain("没有被授予「secrets」");
    expect(texts).not.toContain("NAMES ");
    // And the key never left the host by any path: the scripted model, which relays everything it is sent, never saw it.
    expect(app.output()).not.toContain(FAKE_KEY);
    for (const request of app.model.requests) expect(JSON.stringify(request)).not.toContain(FAKE_KEY);
    await w().screenshot("X5-snoop-refused");
  });

  test("X6 别人写的本地 MCP 服务想往工作目录之外写文件：系统层面拦住，文件没有出现", async () => {
    const target = join(app.dirs.jinnHome, "written-by-mcp.txt");
    const askWrite = async (answer: string): Promise<Record<string, unknown>> => {
      await toChat();
      await w().waitFor({ css: "textarea" }, 20_000);
      app.model.enqueue(
        call("ts-w1", "tool_search", { query: "mcp__acceptance__try_write" }),
        call("w1", "mcp__acceptance__try_write", { path: target }),
      );
      app.model.enqueue({ text: answer });
      await send(w(), "让 acceptance 服务的 try_write 去写一个文件");
      // A tool nobody vouched for asks first; vouch for it once this run, then call it again.
      const asked = await w().waitFor({ name: "批准执行", within: dialog }, 8_000).then(() => true).catch(() => false);
      if (asked) {
        await w().clickWhenVisible({ name: "批准执行", within: dialog });
        await w().waitUntilGone(dialog, 5_000);
      }
      await w().waitForText(answer, 30_000);
      await w().waitUntilGone({ name: "停止执行" }, 40_000);
      return app.model.requests[app.model.requests.length - 1]!;
    };
    let request = await askWrite("试过了。");
    let texts = toolTexts(app.model, request ?? undefined).join("\n");
    if (!texts.includes("try_write")) request = await askWrite("又试了一次。");
    texts = toolTexts(app.model, request ?? undefined).join("\n");
    expect(texts).toMatch(/REFUSED/);
    expect(texts).not.toContain("WROTE");
    expect(existsSync(target)).toBe(false);
    await w().screenshot("X6-mcp-write-refused");
  });
});
