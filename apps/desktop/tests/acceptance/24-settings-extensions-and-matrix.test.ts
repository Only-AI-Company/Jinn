import { returnToCurrentConversation } from "./harness/flows";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { addCustomProviderThroughSettings, confirmDelete, currentThread, openNamedConversation, send, type Bridge } from "./harness/flows";
import { finish, launchApp, makeDirs, type AppDirs, type LaunchedApp } from "./harness/launchApp";
import type { ScriptedReply } from "./harness/scriptedModel";
import type { AppWindow, Locator } from "./harness/ui";

/**
 * Rollout slice 4, checked in the real app: the extensions page and the MCP page as lists with their
 * filters; what becomes of a reference whose target is gone; and the last matrix — both themes, the
 * 1280 and the narrowest window, reduced motion — over the extensions, MCP, inbox and memory pages.
 *
 * The profile is the acceptance run's own. It starts with one extension file of the person's own in
 * `~/.jinn/extensions`, so that the「独立扩展」source has something to hold.
 */

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** A scripted reply in which the model calls one tool. */
const call = (id: string, name: string, args: Record<string, unknown>): ScriptedReply => ({ toolCalls: [[id, name, args]] });

/** A local extension with one tool, as the assistant would write it: no imports, so it loads on its own. */
const LOCAL_EXTENSION = `// Seeded by the acceptance run: an extension file of the person's own.
export default function (pi) {
  pi.registerTool({
    name: "acceptance_matrix_tool",
    label: "验收矩阵工具",
    description: "A tool from a local extension file, seeded by the acceptance run.",
    parameters: { type: "object", properties: {} },
    async execute() {
      return { content: [{ type: "text", text: "来自本地扩展文件。" }], details: { ok: true } };
    },
  });
}
`;

const LOCAL_EXTENSION_NAME = "acceptance-local.ts";
/** The conversation the acceptance talks in, named so that it can be gone back to by hand. */
const MAIN_CONVERSATION = "验收主对话";
const MCP_SERVER = join(import.meta.dirname, "harness", "standaloneMcp.mjs");
const MCP_SERVER_ID = "matrix-index";

const SOURCE_FILTERS = '[role="group"][aria-label="按来源筛选"] button';
const STATUS_FILTERS = '[role="group"][aria-label="按状态筛选"] button';
const STATUS_GROUP: Locator = { css: '[role="group"][aria-label="按状态筛选"]' };
const row = (name: string): { readonly css: string } => ({ css: `[data-extension-name="${name}"]` });

/** What the settings sidebar says of one extension; only these fields matter here. */
interface ListedExtension {
  readonly id: string;
  readonly name: string;
  readonly displayName?: string | null;
  readonly sourceKind: "jinn-builtin" | "official-optional" | "community-package" | "local-extension" | "mcp-server";
  readonly configured: boolean;
  readonly locked: boolean;
  readonly tools: readonly string[];
  readonly skills: readonly string[];
}

/** How a page lays itself out, measured in the page: overflow, clipped controls, rows that do not fit. */
interface LayoutReport {
  readonly title: string | null;
  readonly width: number;
  /** The page's own scroll container; null when none was found. */
  readonly rootScrollWidth: number | null;
  readonly rootClientWidth: number | null;
  /** Controls that are on screen but stick out past the window's edge. */
  readonly clippedControls: string[];
  /** Rows that stick out past the window's edge, or whose content is wider than the row. */
  readonly rowProblems: string[];
  readonly rowCount: number;
}

const LAYOUT_REPORT = `(() => {
  const heading = document.querySelector('h1');
  let root = heading;
  while (root && !/(auto|scroll)/.test(getComputedStyle(root).overflowY)) root = root.parentElement;
  const width = window.innerWidth;
  const fits = (rect) => rect.width > 0 && rect.height > 0 && rect.left >= -0.5 && rect.right <= width + 0.5;
  const nameOf = (el) => (el.getAttribute('aria-label') || el.innerText || el.textContent || el.getAttribute('placeholder') || el.tagName).replace(/\\s+/g, ' ').trim().slice(0, 60);
  const controls = root ? Array.from(root.querySelectorAll('button,input,textarea,[role="switch"],[role="tab"],[role="radio"]')) : [];
  const clippedControls = controls.filter((el) => { const rect = el.getBoundingClientRect(); return rect.width > 0 && rect.height > 0 && !fits(rect); }).map(nameOf);
  const rows = root ? Array.from(root.querySelectorAll('[data-extension-name],[data-resource-ref^="note:"],[data-resource-ref^="memory:"],[data-resource-ref^="inbox:"]')) : [];
  const rowProblems = rows.filter((el) => !fits(el.getBoundingClientRect()) || el.scrollWidth > el.clientWidth + 1)
    .map((el) => (el.getAttribute('data-extension-name') || el.getAttribute('data-resource-ref') || el.tagName) + ' right=' + Math.round(el.getBoundingClientRect().right) + ' scroll=' + el.scrollWidth + '/' + el.clientWidth);
  return {
    title: heading ? heading.textContent : null,
    width,
    rootScrollWidth: root ? root.scrollWidth : null,
    rootClientWidth: root ? root.clientWidth : null,
    clippedControls,
    rowProblems,
    rowCount: rows.length,
  };
})()`;

const filterLabels = (w: AppWindow, group: string): Promise<string[]> =>
  w.page.evaluate<string[]>(`Array.from(document.querySelectorAll('${group}')).map((button) => button.getAttribute('aria-label'))`);

/** The extensions on screen, by name, in the order they are listed. */
const listedNames = (w: AppWindow): Promise<string[]> =>
  w.page.evaluate<string[]>(`Array.from(document.querySelectorAll('[data-extension-name]')).map((el) => el.getAttribute('data-extension-name'))`);

describe("应用：设置里的扩展与 MCP 页、失效引用的去向、双主题与宽度矩阵", () => {
  let app: LaunchedApp;
  let bridge: Bridge;
  let dirs: AppDirs;
  let extensions: readonly ListedExtension[];
  /** What this profile calls its main agent; the inbox actions say that name, not a role word. */
  let agentName = "Jinn";
  const w = (): AppWindow => app.window;

  /** Says something; the model may call a tool first; waits for the whole turn to be over. */
  const ask = async (text: string, reply: ScriptedReply | null, answer: string): Promise<void> => {
    app.model.clear();
    if (reply) app.model.enqueue(reply);
    app.model.enqueue({ text: answer });
    await send(w(), text);
    await w().waitForText(answer, 30_000);
    await w().waitUntilGone({ name: "停止执行" }, 40_000);
  };
  /** The conversation page, with the acceptance's own conversation open. */
  const toChat = async (): Promise<void> => {
    // Settings has its own left column; its back button leaves it for wherever it was opened from.
    if (await w().exists({ role: "button", name: "返回" })) await w().clickWhenVisible({ role: "button", name: "返回" });
    await returnToCurrentConversation(w());
    // Picked in the list: another conversation — one that may since have been deleted — can be the open one.
    await openNamedConversation(w(), bridge, MAIN_CONVERSATION);
    await w().waitUntil("Boolean(document.querySelector('textarea'))", 10_000);
  };
  const toSettingsSection = async (section: string): Promise<void> => {
    if (!(await w().exists({ role: "button", name: "返回" }))) await w().clickWhenVisible({ name: "设置" });
    await w().waitForText("模型、能力与数据", 10_000);
    await w().clickWhenVisible({ role: "button", nameContains: section });
  };
  const toChatWithDetail = async (): Promise<void> => {
    await toChat();
    await w().clickWhenVisible({ name: "打开会话详情" });
    await w().waitFor({ css: '[aria-label="会话详情"]' }, 10_000);
  };
  /** The plugins section as a first visit shows it: whatever filter an earlier scenario left is not inherited. */
  const reopenPlugins = async (): Promise<void> => {
    await toSettingsSection("技能");
    await toSettingsSection("插件");
    await w().waitForText("重新加载插件", 10_000);
  };
  /** Waits until no notice is on screen: they stack at the bottom right, over what sits there. */
  const letNoticesGo = async (): Promise<void> => {
    await w().waitUntilGone({ css: "[data-sonner-toast]" }, 20_000);
  };
  /** A source filter's full name, the count included: `内置（6 个）`. */
  const sourceChip = async (prefix: string): Promise<string> => {
    const label = (await filterLabels(w(), SOURCE_FILTERS)).find((candidate) => candidate?.startsWith(prefix));
    if (!label) throw new Error(`no source filter starts with「${prefix}」`);
    return label;
  };
  /** Reads the extensions again: the page follows whatever the host lists now. */
  const readExtensions = async (): Promise<void> => {
    extensions = await bridge<ListedExtension[]>("settings.listExtensions()");
  };

  beforeAll(async () => {
    dirs = makeDirs();
    mkdirSync(join(dirs.jinnHome, "extensions"), { recursive: true });
    writeFileSync(join(dirs.jinnHome, "extensions", LOCAL_EXTENSION_NAME), LOCAL_EXTENSION);
    app = await launchApp({ dirs });
    bridge = app.bridge;
    agentName =
      (await bridge<Array<{ name: string; role: string }>>("partners.list()")).find((partner) => partner.role === "boss")?.name ?? "Jinn";
    await addCustomProviderThroughSettings(w(), app.model.url ?? "");
    // The conversation the acceptance talks in gets a name of its own: after another one was the open
    // one, this one is gone back to in the list. The window reads its conversations again to show it.
    const main = await currentThread(bridge);
    await bridge(`chat.updateThread(${JSON.stringify(main.id)}, { title: ${JSON.stringify(MAIN_CONVERSATION)} })`);
    await w().page.evaluate("window.__jinnReloadMarker = true; window.location.reload()");
    await w().waitUntil("!window.__jinnReloadMarker && typeof window.jinn === 'object' && Boolean(document.body) && document.querySelectorAll('button').length > 3", 30_000);
    await w().waitForText(MAIN_CONVERSATION, 15_000);
    await readExtensions();
  }, 120_000);

  afterAll(async () => {
    await finish(app);
  });

  test("E7-1 扩展页是一张列表：来源筛选带着数量，行按来源成组，每行说清来源与增量", async () => {
    // What the page has to show: everything installed, and what this build offers to install.
    const listed = extensions.filter((ext) => ext.sourceKind !== "mcp-server" && (ext.configured || ext.sourceKind === "official-optional"));
    const count = (kind: ListedExtension["sourceKind"]): number => listed.filter((ext) => ext.sourceKind === kind).length;
    const optional = count("official-optional");
    const external = count("community-package") + count("local-extension");
    const builtin = count("jinn-builtin");
    const everything = `全部（${listed.length} 个）`;
    // The expectations are only worth something when there is something of each source.
    expect(optional).toBeGreaterThan(0);
    expect(external).toBe(1);
    expect(builtin).toBeGreaterThan(0);

    await toSettingsSection("插件");
    await w().waitForText("重新加载插件", 10_000);
    expect(await filterLabels(w(), SOURCE_FILTERS)).toEqual([everything, `可选扩展（${optional} 个）`, `独立扩展（${external} 个）`, `内置（${builtin} 个）`]);
    expect(await filterLabels(w(), `${SOURCE_FILTERS}[aria-pressed="true"]`)).toEqual([everything]);

    // One list: every extension is a row, and the sources come in the page's reading order —
    // what this build offers, what was added, then the app's own.
    const shown = await listedNames(w());
    expect([...shown].sort()).toEqual([...listed.map((ext) => ext.name)].sort());
    const rank = (name: string): number => {
      const kind = listed.find((ext) => ext.name === name)?.sourceKind;
      return kind === "official-optional" ? 0 : kind === "jinn-builtin" ? 2 : 1;
    };
    const ranks = shown.map(rank);
    expect(ranks).toEqual([...ranks].sort((left, right) => left - right));

    // A row says where it comes from, and what it adds — the tool count, and the skills by name.
    const withSkills = listed.find((ext) => ext.sourceKind === "jinn-builtin" && ext.skills.length > 0 && ext.tools.length > 0);
    if (!withSkills) throw new Error("expected a built-in extension that ships a skill and a tool");
    const text = (await w().textOf(row(withSkills.name))) ?? "";
    expect(text).toContain("内置");
    expect(text).toContain(`${withSkills.tools.length} 个工具`);
    expect(text).toContain(`附带技能：${withSkills.skills.join("、")}`);
    // What is not installed yet says so, and offers to install.
    const installable = listed.find((ext) => !ext.configured);
    if (!installable) throw new Error("expected an official plugin that is not installed");
    expect(await w().textOf(row(installable.name))).toContain("可安装");
    expect(await w().exists({ role: "button", nameContains: "安装", within: row(installable.name) })).toBe(true);

    // Each source filter leaves its own rows and is the one pressed.
    const groups: ReadonlyArray<readonly [string, readonly ListedExtension["sourceKind"][]]> = [
      [`可选扩展（${optional} 个）`, ["official-optional"]],
      [`独立扩展（${external} 个）`, ["community-package", "local-extension"]],
      [`内置（${builtin} 个）`, ["jinn-builtin"]],
    ];
    for (const [label, kinds] of groups) {
      await w().clickWhenVisible({ name: label });
      expect((await listedNames(w())).sort()).toEqual([...listed.filter((ext) => kinds.includes(ext.sourceKind)).map((ext) => ext.name)].sort());
      expect(await filterLabels(w(), `${SOURCE_FILTERS}[aria-pressed="true"]`)).toEqual([label]);
    }
    await w().clickWhenVisible({ name: everything });
    expect(await listedNames(w())).toHaveLength(listed.length);
  });

  test("E7-2 扩展页：搜索与状态各自收窄、可以叠加；选中的来源空了就回到全部", async () => {
    if (!(await w().exists({ name: "重新加载插件" }))) await toSettingsSection("插件");
    const search = { placeholder: "搜索扩展名称、包名或描述…" };
    const statusChip = (label: string): { readonly role: "button"; readonly name: string } => ({ role: "button", name: label });
    const onlyStatus = async (label: string): Promise<void> => {
      await w().clickWhenVisible({ ...statusChip(label), within: STATUS_GROUP });
    };

    // The search looks at the name, the package and the description: either letter case, spaces aside.
    await w().fill(search, "GMAIL");
    expect((await listedNames(w())).length).toBe(1);
    expect((await listedNames(w()))[0]?.toLowerCase()).toContain("gmail");
    await w().fill(search, "  acceptance  ");
    expect(await listedNames(w())).toEqual([LOCAL_EXTENSION_NAME]);
    await w().fill(search, "zzz-nothing-matches");
    await w().waitForText("没有匹配「zzz-nothing-matches」的扩展；换个词，或清空搜索看全部。", 5_000);
    await w().fill(search, "");
    expect((await listedNames(w())).length).toBeGreaterThan(1);

    // A status filter leaves out what is not installed yet: an uninstalled plugin is not「switched off」.
    await onlyStatus("已停用");
    await w().waitForText("没有「已停用」的扩展；点「全部」可以看所有扩展。", 5_000);

    // Switched off while it is listed; from then on it is the one thing under「已停用」.
    await onlyStatus("全部");
    await w().clickWhenVisible({ role: "switch", within: row(LOCAL_EXTENSION_NAME) });
    await w().waitForText("已停用", 5_000);
    await onlyStatus("已停用");
    expect(await listedNames(w())).toEqual([LOCAL_EXTENSION_NAME]);

    // The two filters narrow together, and an empty result says how to widen it. Back on every
    // source, the status still holds: only the switched-off one is listed.
    await w().clickWhenVisible({ name: await sourceChip("内置") });
    await w().waitForText("「内置」里没有「已停用」的扩展；点「全部」可以放宽条件。", 5_000);
    await w().clickWhenVisible({ name: await sourceChip("全部") });
    expect(await listedNames(w())).toEqual([LOCAL_EXTENSION_NAME]);

    // Switched back on: gone from「已停用」and, under everything again, one of all of them.
    await w().clickWhenVisible({ role: "switch", within: row(LOCAL_EXTENSION_NAME) });
    await w().waitForText("已启用", 5_000);
    await w().waitForText("没有「已停用」的扩展；点「全部」可以看所有扩展。", 5_000);
    await onlyStatus("全部");
    expect((await listedNames(w())).length).toBeGreaterThan(1);
    await letNoticesGo();

    // The last extension of a source goes away while that source is chosen: the choice falls back
    // to everything — not to an empty list with no filter selected.
    const external = extensions.find((ext) => ext.name === LOCAL_EXTENSION_NAME);
    if (!external) throw new Error("the seeded local extension is not listed");
    await w().clickWhenVisible({ name: await sourceChip("独立扩展") });
    expect(await listedNames(w())).toEqual([LOCAL_EXTENSION_NAME]);
    await w().clickWhenVisible({ role: "button", nameContains: "详情", within: row(LOCAL_EXTENSION_NAME) });
    await w().waitForText("删除本地文件", 10_000);
    await w().clickWhenVisible({ role: "button", nameContains: "删除 " });
    await w().clickWhenVisible({ name: "确认删除文件" });
    await w().waitForText("重新加载插件", 10_000);
    await w().waitUntilGone(row(LOCAL_EXTENSION_NAME), 10_000);
    expect((await filterLabels(w(), SOURCE_FILTERS)).some((label) => label?.startsWith("独立扩展"))).toBe(false);
    const all = (await filterLabels(w(), SOURCE_FILTERS))[0];
    if (!all) throw new Error("the source filters are gone");
    expect(await filterLabels(w(), `${SOURCE_FILTERS}[aria-pressed="true"]`)).toEqual([all]);
    expect((await listedNames(w())).length).toBeGreaterThan(1);
    await readExtensions();
  });

  test("E7-3 扩展详情：点一行打开、返回回到列表；核心保护的扩展没有开关，并说明原因", async () => {
    await reopenPlugins();
    const target = extensions.find((ext) => ext.name === "@jinn/pi-ext-browser") ?? extensions.find((ext) => ext.sourceKind === "jinn-builtin" && !ext.locked);
    if (!target) throw new Error("no built-in extension to open");
    const locked = extensions.find((ext) => ext.locked);
    if (!locked) throw new Error("no core-protected extension in this build");

    const displayOf = (ext: { readonly name: string; readonly displayName?: string | null }): string =>
      ext.displayName?.trim() || ext.name;
    // On the list the protected one has a lock where the others have a switch.
    expect(await w().textOf(row(locked.name))).toContain("核心保护");
    expect(await w().count({ role: "switch", within: row(locked.name) })).toBe(0);
    expect(await w().count({ role: "switch", within: row(target.name) })).toBe(1);

    await w().clickWhenVisible({ role: "button", nameContains: "详情", within: row(target.name) });
    for (const section of ["关于", "能力", "权限与信任", "配置"]) await w().waitForText(section, 10_000);
    // Said beside the switch: the conversation in progress sees a change from its next message.
    await w().waitForText("启停变更从下次组装起生效。", 5_000);
    // Where there is no secret to enter, nothing claims one is kept.
    expect(await w().text()).not.toContain("密钥仅存 macOS 钥匙串");
    await w().clickWhenVisible({ name: "返回插件列表" });
    await w().waitForText("重新加载插件", 10_000);
    expect(await w().exists(row(target.name))).toBe(true);

    // An extension that asks for a key says where the key is kept. One that ships with this build
    // and takes one is installed for a moment to see it.
    const withSecret = extensions.find((ext) => ext.name === "@jinn/pi-ext-hindsight" && !ext.configured);
    if (!withSecret) throw new Error(`no official plugin with a key to enter in this build: ${JSON.stringify(extensions.map((ext) => [ext.name, ext.configured]))}`);
    const secretLabel = displayOf(withSecret);
    await w().clickWhenVisible({ role: "button", nameContains: "安装", within: row(withSecret.name) });
    await w().waitForText("已安装", 10_000);
    await w().waitFor({ role: "switch", within: row(withSecret.name) }, 15_000);
    await letNoticesGo();
    await w().clickWhenVisible({ role: "button", nameContains: "详情", within: row(withSecret.name) });
    await w().waitForText("密钥仅存 macOS 钥匙串，不回显明文", 10_000);
    await w().clickWhenVisible({ name: "返回插件列表" });
    await w().waitForText("重新加载插件", 10_000);
    // Taken out again, so the conversations that follow are offered what they were offered before.
    await w().clickWhenVisible({ role: "button", nameContains: "移除", within: row(withSecret.name) });
    await w().clickWhenVisible({ name: "确认移除" });
    await w().waitFor({ role: "button", nameContains: "安装", within: row(withSecret.name) }, 10_000);
    await readExtensions();

    await w().clickWhenVisible({ role: "button", nameContains: "详情", within: row(locked.name) });
    await w().waitForText("核心保护：这是 Jinn 的安全边界，始终启用，不能停用。", 10_000);
    expect(await w().count({ role: "switch", name: `启停 ${displayOf(locked)}` })).toBe(0);
    expect(w().errors()).toEqual([]);
  });

  test("E7-4 MCP 页：已添加的服务与常用服务都是列表行；连接状态在前，地址与工具数跟在后面；搜索两边的列表", async () => {
    await reopenPlugins();
    // A local server of the acceptance run's own: it answers, and brings two tools.
    await bridge(
      `settings.upsertMcpServer(${JSON.stringify(MCP_SERVER_ID)}, { command: ${JSON.stringify(process.execPath)}, args: [${JSON.stringify(MCP_SERVER)}], description: "验收用的本机服务", enabled: true })`,
    );
    await w().clickWhenVisible({ role: "button", nameContains: "MCP 服务" });
    await w().waitForText("添加 MCP 服务", 10_000);
    await w().waitForText("已连接", 20_000);
    // The one-time notice of the default loadout goes, so the rows are what is looked at.
    await w().clickWhenVisible({ name: "知道了" });
    await w().waitUntilGone({ name: "知道了" }, 5_000);

    await w().waitForText("已添加的服务（1）", 5_000);
    const text = (await w().textOf(row(MCP_SERVER_ID))) ?? "";
    // Whether it answers comes first; then what it is and where it runs from, and how much it brings.
    expect(text.indexOf("已连接")).toBeLessThan(text.indexOf("本机服务"));
    for (const part of ["本地命令", "按需搜索", "常规放行", "验收用的本机服务", "个工具"]) expect(text).toContain(part);
    expect(await w().exists({ name: `编辑 ${MCP_SERVER_ID} 的配置` })).toBe(true);
    expect(await w().exists({ role: "switch", name: `启停 ${MCP_SERVER_ID}` })).toBe(true);
    // The ready-made services are rows too, each with its one action.
    // One action per row: each preset's button is named for its service.
    const presets = await w().page.evaluate<number>(`document.querySelectorAll('li button[aria-label^="添加 "]').length`);
    expect(presets).toBeGreaterThan(0);
    await w().waitForText(`可添加的常用服务（${presets}）`, 5_000);
    await w().waitForText("已放行工具（总是允许）", 5_000);

    // One search for both lists: a name, or a fragment of the command, finds the server; a preset's
    // name finds the preset and leaves the servers empty — each empty list says so.
    const search = { placeholder: "搜索服务名称、地址或说明…" };
    await w().fill(search, "standaloneMcp");
    expect(await listedNames(w())).toEqual([MCP_SERVER_ID]);
    await w().fill(search, "tavily");
    expect(await listedNames(w())).toEqual([]);
    await w().waitForText("没有匹配「tavily」的服务；换个词，或清空搜索看全部。", 5_000);
    expect(await w().exists({ name: "添加 Tavily 搜索" })).toBe(true);
    await w().fill(search, "e6-zz-nothing");
    await w().waitForText("没有匹配「e6-zz-nothing」的常用服务；换个词，或清空搜索看全部。", 5_000);
    await w().fill(search, "");
    expect(await listedNames(w())).toEqual([MCP_SERVER_ID]);

    // Removed for good: the row goes, and the list says there is nothing added.
    await confirmDelete(w(), `移除 ${MCP_SERVER_ID}`, "确认移除");
    await w().waitUntilGone(row(MCP_SERVER_ID), 5_000);
    await w().waitForText("已添加的服务（0）", 5_000);
    await w().waitForText("还没有添加 MCP 服务", 5_000);
    expect(w().errors()).toEqual([]);
  });

  test("E1k-1 记忆被撤回、笔记被删除后：对话里的两个引用仍在原处，地址与对话原文都不变，不白屏不报错", async () => {
    await toChat();
    // An entry written by a real turn the person asked for in their own words, and a note.
    await ask("请记住：验收条目：被引用之后会撤回", call("d2", "memory_record", { kind: "rule", content: "验收条目：被引用之后会撤回", reason: "本人要求" }), "记住了。");
    const entry = (await bridge<Array<{ id: string; content: string }>>("memory.activeEntries()")).find((item) => item.content.includes("被引用之后会撤回"));
    if (!entry) throw new Error("the memory entry was not written");
    const note = "stale-note";
    await bridge(`memory.writeTopicNote(${JSON.stringify(note)}, "# 会被删掉的笔记\\n\\n正文。")`);
    const threadId = (await currentThread(bridge)).id;

    // The conversation cites both.
    app.model.clear();
    const citation = `这条规则在这里：{{memory:${entry.id}}}，笔记在这里：{{note:${note}}}。`;
    app.model.enqueue({ text: citation });
    await send(w(), "引用一下那条规则和那篇笔记");
    await w().waitForText("这条规则在这里", 30_000);
    await w().waitUntilGone({ name: "停止执行" }, 40_000);
    const memoryChip = { css: `[data-resource-ref="memory:${entry.id}"]` };
    const noteChip = { css: `[data-resource-ref="note:${note}"]` };
    await w().waitUntil(`document.querySelector(${JSON.stringify(memoryChip.css)})?.textContent?.includes('被引用之后会撤回')`, 10_000);
    await w().waitUntil(`document.querySelector(${JSON.stringify(noteChip.css)})?.textContent?.includes(${JSON.stringify(note)})`, 10_000);
    // The assistant's words as they were kept: the two addresses, exactly as written.
    const stored = (await bridge<Array<{ role: string; text: string }>>(`chat.loadMessages(${JSON.stringify(threadId)})`)).find((message) => message.text.includes("这条规则在这里"))?.text;
    expect(stored).toBe(citation);

    // Taken away the way a person does it: the memory file saved empty, the note deleted.
    await w().clickWhenVisible({ nameContains: "记忆", role: "button" });
    await w().clickWhenVisible({ role: "tab", nameContains: "长期记忆" });
    await w().waitForText("长期记忆", 10_000);
    await w().clickWhenVisible({ nameContains: "高级编辑（原始记忆文件）" });
    await w().waitUntil("Boolean(document.querySelector('textarea'))", 10_000);
    await w().fill({ css: "textarea" }, "");
    await w().clickWhenVisible({ name: "保存修改" });
    await w().waitForText("已保存到 ~/.jinn/MEMORY.md", 10_000);
    await w().clickWhenVisible({ role: "tab", nameContains: "主题笔记" });
    await confirmDelete(w(), `删除笔记 ${note}`);
    await w().waitForText(`已删除笔记 ${note}`, 10_000);
    expect((await bridge<Array<{ id: string }>>("memory.activeEntries()")).some((item) => item.id === entry.id)).toBe(false);

    // Back in the conversation both references are still there, under the same addresses, and the
    // conversation reads exactly as before.
    await toChat();
    await w().waitForText("这条规则在这里", 10_000);
    await w().waitFor(memoryChip);
    await w().waitFor(noteChip);
    expect(await w().count(memoryChip)).toBe(1);
    expect(await w().count(noteChip)).toBe(1);
    // What was kept did not change: nothing was rewritten, nothing was removed.
    const kept = (await bridge<Array<{ role: string; text: string }>>(`chat.loadMessages(${JSON.stringify(threadId)})`)).find((message) => message.text.includes("这条规则在这里"))?.text;
    expect(kept).toBe(citation);
    // Clicking where they are harms nothing: the page stays whole and says nothing wrong.
    await w().click(memoryChip);
    await w().click(noteChip);
    expect(await w().text()).toContain("这条规则在这里");
    expect(await w().exists({ css: "textarea" })).toBe(true);
    expect(w().errors()).toEqual([]);
    await w().screenshot("e1k-stale-references-stay");
  });

  test("E1k-2 从还引得动的入口跟一个已不存在的引用：落到对应的页面、出声说明去向，引用不改写", async () => {
    await toChatWithDetail();
    const panel = { css: '[aria-label="会话详情"]' };

    // 1. A skill this conversation was offered, whose package is switched off afterwards. The panel
    //    still lists it from this conversation's last assembly — and following it now lands on the
    //    skills page, saying what became of it.
    const skillName = "jinn-browser";
    const owner = extensions.find((ext) => ext.skills.includes(skillName));
    if (!owner || owner.locked) throw new Error("no switchable package ships the skill this scenario follows");
    const skillChip = { role: "button", name: skillName, within: panel };
    await w().waitFor(skillChip, 10_000);
    await toSettingsSection("插件");
    await w().clickWhenVisible({ role: "switch", within: row(owner.name) });
    await w().waitForText("已停用", 10_000);
    await toChatWithDetail();
    await w().waitFor(skillChip, 10_000);
    await letNoticesGo(); // the notice of the switch just flipped goes, so the one below is read for what it says
    await w().clickWhenVisible(skillChip);
    await w().waitForText("模型、能力与数据", 10_000);
    await w().waitForText("该技能已不存在或未加载；已打开技能页。引用本身没有改动。", 10_000);
    expect(await w().page.evaluate<string>("document.querySelector('h1')?.textContent ?? ''")).toBe("技能");
    expect(await w().exists({ css: `[data-resource-ref="skill:${skillName}"]` })).toBe(false);
    // Switched back on for what follows.
    await w().clickWhenVisible({ role: "button", nameContains: "插件" });
    await w().clickWhenVisible({ role: "switch", within: row(owner.name) });
    await w().waitForText("已启用", 10_000);

    // 2. Deleting a conversation clears live inbox links, while historical references (such as a
    //    memory entry's evidenceThreadId) remain intact. Following that stale thread reference
    //    stays on the current page, explains why, starts nothing, and never rewrites the reference.
    await toChat();
    await bridge(`inbox.capture(${JSON.stringify({ title: "来源对话会被删掉的条目", parts: [{ kind: "text", text: "正文" }] })})`);
    await w().clickWhenVisible({ nameContains: "收件箱", role: "button" });
    await w().waitForText("来源对话会被删掉的条目", 10_000);
    const handOver = { name: `交给 ${agentName}` };
    app.model.clear();
    app.model.enqueue(call("e1k2-mem", "memory_record", { kind: "fact", content: "验收条目：来源对话随后会被删掉", reason: "验收失效来源对话引用" }));
    app.model.enqueue({ text: "收到了，已记下。" });
    await w().clickWhenVisible(handOver);
    await w().waitForText("收到了，已记下。", 30_000);
    await w().waitUntilGone({ name: "停止执行" }, 40_000);
    const item = (await bridge<Array<{ id: string; threadId: string | null }>>("inbox.list()")).find((candidate) => candidate.threadId !== null);
    if (!item?.threadId) throw new Error("the inbox item was not linked to a conversation");
    const staleEntry = (await bridge<Array<{ id: string; content: string; evidenceThreadId: string | null }>>("memory.activeEntries()")).find((candidate) =>
      candidate.content.includes("来源对话随后会被删掉"),
    );
    if (!staleEntry || staleEntry.evidenceThreadId !== item.threadId) {
      throw new Error("the memory entry was not linked to the handed-over conversation");
    }

    await w().clickWhenVisible({ nameContains: "记忆", role: "button" });
    await w().clickWhenVisible({ role: "tab", nameContains: "长期记忆" });
    await w().waitForText("来源对话随后会被删掉", 10_000);
    await w().clickWhenVisible({ css: `[data-resource-ref="memory:${staleEntry.id}"]` });
    await w().waitFor({ role: "button", name: "查看来源对话" }, 10_000);

    await bridge(`chat.deleteThread(${JSON.stringify(item.threadId)})`);
    const refreshedItem = (await bridge<Array<{ id: string; threadId: string | null }>>("inbox.list()")).find((candidate) => candidate.id === item.id);
    expect(refreshedItem?.threadId).toBeNull();
    const threadsBefore = (await bridge<Array<{ id: string }>>("chat.listThreads()")).length;
    const requestsBefore = app.model.requests.length;
    await letNoticesGo();
    await w().clickWhenVisible({ role: "button", name: "查看来源对话" });
    await w().waitForText("这段来源对话已不存在；引用本身没有改动。", 10_000);
    expect(await w().page.evaluate<string>("document.querySelector('h1')?.textContent ?? ''")).toBe("记忆");
    expect((await bridge<Array<{ id: string }>>("chat.listThreads()")).length).toBe(threadsBefore);
    expect(app.model.requests.length).toBe(requestsBefore);
    const keptEntry = (await bridge<Array<{ id: string; evidenceThreadId: string | null }>>("memory.activeEntries()")).find(
      (candidate) => candidate.id === staleEntry.id,
    );
    expect(keptEntry?.evidenceThreadId).toBe(item.threadId);
    await w().screenshot("e1k-stale-thread-from-memory");
    // Nothing left behind: the inbox item goes too, and the acceptance's own conversation is the open one again.
    await bridge(`inbox.updateStatus(${JSON.stringify(item.id)}, "archived")`);
    await bridge(`inbox.deleteItem(${JSON.stringify(item.id)})`);
    await letNoticesGo();
    await toChat();
    expect(w().errors()).toEqual([]);
  });

  test("G1 双主题 × 两个宽度：扩展、MCP、收件箱与记忆页的主操作与列表行都不溢出、不被截断", async () => {
    // Something to show in each list: two inbox items — one with a long title — a memory entry and a note.
    await bridge(
      `inbox.capture(${JSON.stringify({ title: "矩阵条目", parts: [{ kind: "text", text: "一段正文。" }] })})`,
    );
    await bridge(
      `inbox.capture(${JSON.stringify({ title: "矩阵里很长很长很长的一个标题，用来检查列表行在窄窗口下会不会被挤出窗口之外", parts: [{ kind: "text", text: "另一段正文。" }] })})`,
    );
    await bridge(
      `memory.saveMain(${JSON.stringify("<!-- jinn:managed:start -->\n## 规则\n- 验收条目：矩阵里的一条记忆\n<!-- jinn:managed:end -->")})`,
    );
    await bridge(`memory.writeTopicNote("matrix-note", "# 矩阵笔记\\n\\n一行正文。")`);
    await bridge(
      `settings.upsertMcpServer(${JSON.stringify(MCP_SERVER_ID)}, { command: ${JSON.stringify(process.execPath)}, args: [${JSON.stringify(MCP_SERVER)}], description: "验收用的本机服务", enabled: true })`,
    );

    /** One page in one theme at one size: measured, judged and pictured. */
    const check = async (page: string, theme: string, size: string): Promise<void> => {
      const report = await w().page.evaluate<LayoutReport>(LAYOUT_REPORT);
      expect(report.rootClientWidth, `${page} ${theme} ${size}: the page has a scroll container`).not.toBeNull();
      // Nothing sticks out sideways: not the window, not the page, not a control, not a row.
      expect(await w().page.evaluate<number>("document.documentElement.scrollWidth"), `${page} ${theme} ${size}: the window`).toBeLessThanOrEqual(report.width);
      expect(report.rootScrollWidth, `${page} ${theme} ${size}: the page`).toBeLessThanOrEqual((report.rootClientWidth ?? 0) + 1);
      expect(report.clippedControls, `${page} ${theme} ${size}: controls inside the window`).toEqual([]);
      expect(report.rowProblems, `${page} ${theme} ${size}: rows inside the window`).toEqual([]);
      expect(report.rowCount, `${page} ${theme} ${size}: rows to look at`).toBeGreaterThan(0);
      await w().screenshot(`matrix-${page}-${theme}-${size}`);
    };

    for (const theme of ["dark", "light"] as const) {
      await toSettingsSection("外观与目录");
      await w().clickWhenVisible({ role: "radio", name: theme === "dark" ? "深色" : "浅色" });
      await w().waitUntil(`document.documentElement.dataset.theme === ${JSON.stringify(theme)}`, 5_000);

      for (const [size, width, height] of [["1280", 1280, 800], ["960", 960, 640]] as const) {
        // The smallest window the app allows (main process: minWidth 960, minHeight 640).
        await w().page.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 0, mobile: false });
        await sleep(400);

        await toSettingsSection("插件");
        await w().waitForText("安装插件", 10_000);
        await w().waitForText("重新加载插件", 10_000);
        await check("extensions", theme, size);

        await w().clickWhenVisible({ role: "button", nameContains: "MCP 服务" });
        await w().waitForText("添加 MCP 服务", 10_000);
        await w().waitFor(row(MCP_SERVER_ID), 10_000);
        await check("mcp", theme, size);

        await toChat();
        await w().clickWhenVisible({ nameContains: "收件箱", role: "button" });
        await w().clickWhenVisible({ role: "tab", nameContains: "全部" });
        await w().waitForText("矩阵条目", 10_000);
        await check("inbox", theme, size);

        await w().clickWhenVisible({ nameContains: "记忆", role: "button" });
        await w().clickWhenVisible({ role: "tab", nameContains: "长期记忆" });
        await w().waitForText("验收条目：矩阵里的一条记忆", 10_000);
        await check("memory", theme, size);
        await w().clickWhenVisible({ role: "tab", nameContains: "主题笔记" });
        await w().waitForText("matrix-note", 10_000);
        await check("notes", theme, size);
      }
      await w().page.send("Emulation.clearDeviceMetricsOverride", {});
    }
    expect(w().errors()).toEqual([]);
  });

  test("G2 减弱动效：系统要求减少动态效果时，两页照常可用，零控制台错误", async () => {
    await toSettingsSection("外观与目录");
    await w().clickWhenVisible({ role: "radio", name: "深色" });
    await w().waitUntil("document.documentElement.dataset.theme === 'dark'", 5_000);
    await w().page.send("Emulation.setDeviceMetricsOverride", { width: 960, height: 640, deviceScaleFactor: 0, mobile: false });
    await w().page.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
    // The page is really under the preference, or the rest of this proves nothing.
    expect(await w().page.evaluate<boolean>("window.matchMedia('(prefers-reduced-motion: reduce)').matches")).toBe(true);

    await toSettingsSection("插件");
    await w().waitForText("重新加载插件", 10_000);
    // Filters, search, the detail page and its return, a switch both ways.
    const sources = await filterLabels(w(), SOURCE_FILTERS);
    const optional = sources.find((label) => label?.startsWith("可选扩展"));
    if (!optional) throw new Error("the source filters are not on the page");
    await w().clickWhenVisible({ name: optional });
    expect(await filterLabels(w(), `${SOURCE_FILTERS}[aria-pressed="true"]`)).toEqual([optional]);
    await w().fill({ placeholder: "搜索扩展名称、包名或描述…" }, "gmail");
    expect(await listedNames(w())).toHaveLength(1);
    await w().fill({ placeholder: "搜索扩展名称、包名或描述…" }, "");
    await w().clickWhenVisible({ name: sources[0] ?? "全部" });
    const toggleable = extensions.find((ext) => ext.sourceKind === "jinn-builtin" && !ext.locked && ext.name !== "@jinn/pi-ext-browser");
    if (!toggleable) throw new Error("no built-in extension that can be switched");
    await w().clickWhenVisible({ role: "switch", within: row(toggleable.name) });
    await w().waitForText("已停用", 10_000);
    await w().clickWhenVisible({ role: "switch", within: row(toggleable.name) });
    await w().waitForText("已启用", 10_000);
    await w().clickWhenVisible({ role: "button", nameContains: "详情", within: row(toggleable.name) });
    await w().waitForText("权限与信任", 10_000);
    await w().clickWhenVisible({ name: "返回插件列表" });
    await w().waitForText("重新加载插件", 10_000);
    await letNoticesGo();
    await w().screenshot("matrix-reduced-motion-extensions");

    // The MCP page: the edit dialog opens and closes; a server is removed through the two-step button.
    await w().clickWhenVisible({ role: "button", nameContains: "MCP 服务" });
    await w().waitFor(row(MCP_SERVER_ID), 10_000);
    await w().clickWhenVisible({ name: `编辑 ${MCP_SERVER_ID} 的配置` });
    await w().waitForText("工具加载方式", 10_000);
    await w().clickWhenVisible({ name: "取消", within: { role: "dialog" } });
    await w().waitUntilGone({ role: "dialog" }, 5_000);
    await letNoticesGo();
    await confirmDelete(w(), `移除 ${MCP_SERVER_ID}`, "确认移除");
    await w().waitUntilGone(row(MCP_SERVER_ID), 5_000);
    await w().screenshot("matrix-reduced-motion-mcp");
    expect(w().errors()).toEqual([]);

    await w().page.send("Emulation.setEmulatedMedia", { features: [] });
    await w().page.send("Emulation.clearDeviceMetricsOverride", {});
    expect(await w().page.evaluate<boolean>("window.matchMedia('(prefers-reduced-motion: reduce)').matches")).toBe(false);
  });
});
