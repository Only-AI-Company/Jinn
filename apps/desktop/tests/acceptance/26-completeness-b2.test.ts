import { existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import type { ManagedExtensionInfo, PartnerConfig, PartnerJobRecord } from "@shared/domain";
import { addCustomProviderThroughSettings, bindWorkspace, confirmDelete, openNamedConversation, send, toolNames, type Bridge } from "./harness/flows";
import { finish, launchApp, makeDirs, type AppDirs, type LaunchedApp } from "./harness/launchApp";
import type { ScriptedReply } from "./harness/scriptedModel";
import type { AppWindow, Locator } from "./harness/ui";

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

const LONG_END = "LONG_SKILL_END_MARKER_验收末尾";
const LONG_DIR = "deeply-nested-reference-directory-with-a-very-long-name-that-must-wrap-without-truncation";
const LONG_FILE = "notes-with-an-unusually-long-filename-for-layout-check.md";
const skillRow = (name: string): Locator => ({ css: `[data-resource-ref="skill:${name}"]` });

function seedSkillProfile(dirs: AppDirs): { readonly skillDir: string; readonly skillFile: string; readonly content: string } {
  const skillDir = join(dirs.jinnHome, "skills", "seo-coach");
  mkdirSync(join(skillDir, "references", LONG_DIR), { recursive: true });
  mkdirSync(join(skillDir, "scripts"), { recursive: true });
  mkdirSync(join(skillDir, "assets"), { recursive: true });
  const content = [
    "---",
    "name: seo-coach",
    "description: 多语言长文验收技能",
    "disable-model-invocation: true",
    "allowed-tools:",
    "  - read",
    "custom-note: 扩展 frontmatter 字段必须显示",
    "---",
    "",
    "# 适用场景",
    "",
    "中文段落：" + "这是一段需要完整阅读的长技能说明，不能伪装全文，也不能只显示前面一部分。".repeat(60),
    "",
    "English paragraph: " + "A complete skill detail must remain readable across long paragraphs. ".repeat(60),
    "",
    "```ts",
    "export function check(value: string): number {",
    "  return value.split('').length;",
    "}",
    "```",
    "",
    ...Array.from({ length: 30 }, (_, index) => `- 第 ${index + 1} 步：核对结果并保留证据。`),
    "",
    LONG_END,
  ].join("\n");
  const skillFile = join(skillDir, "SKILL.md");
  writeFileSync(skillFile, content);
  writeFileSync(join(skillDir, "references", LONG_DIR, LONG_FILE), "# 深层参考\n\nREFERENCE_DEEP_MARKER\n");
  writeFileSync(join(skillDir, "references", "guide.md"), "# 参考\n\nGUIDE_PREVIEW_MARKER\n");
  writeFileSync(join(skillDir, "scripts", "run.sh"), "#!/bin/sh\necho SCRIPT_PREVIEW_MARKER\n");
  writeFileSync(join(skillDir, "assets", "pixel.png"), PNG_1X1);
  writeFileSync(join(skillDir, ".env"), "API_KEY=SHOULD_NOT_BE_READ");
  writeFileSync(join(skillDir, "references", "huge.txt"), "x".repeat(513 * 1024));
  const outside = join(dirs.root, "outside-secret.md");
  writeFileSync(outside, "OUTSIDE_MUST_NOT_BE_READ");
  symlinkSync(outside, join(skillDir, "references", "outside-link.md"));
  // A malformed skill must be reported by Pi's loader diagnostics, never listed as usable.
  mkdirSync(join(dirs.jinnHome, "skills", "broken-skill"), { recursive: true });
  writeFileSync(join(dirs.jinnHome, "skills", "broken-skill", "SKILL.md"), "---\nname: [unterminated\n---\n\nbroken\n");
  return { skillDir, skillFile, content };
}

describe("应用 B2：Skill 完整详情、真实资源、冲突诊断与跨入口一致", () => {
  let app: LaunchedApp;
  let w: AppWindow;
  let bridge: Bridge;
  let dirs: AppDirs;
  let seeded: ReturnType<typeof seedSkillProfile>;

  beforeAll(async () => {
    dirs = makeDirs();
    seeded = seedSkillProfile(dirs);
    app = await launchApp({ dirs });
    w = app.window;
    bridge = app.bridge;
  }, 120_000);

  afterAll(async () => {
    await finish(app);
  });

  test("C01/C02：完整布局阅读长文、真实 frontmatter、深层资源预览、敏感/链接/超限不伪装、个人编辑热加载", async () => {
    if (await w.exists({ name: "返回", role: "button" })) await w.clickWhenVisible({ name: "返回", role: "button" });
    await w.clickWhenVisible({ name: "设置" });
    await w.clickWhenVisible({ role: "button", name: "技能" });
    await w.waitFor({ css: '[data-resource-ref^="skill:"]' }, 10_000);
    // Unlisted malformed skill: a disclosure above the list says how many did not pass the loading
    // check, and names them once opened; there is no usable row for it. (Until 5426b46d this was a
    // banner titled「技能加载诊断」; the page no longer raises an alert for skills that merely failed to load.)
    await w.waitForText("1 个技能未通过加载检查", 5_000);
    await w.clickWhenVisible({ css: "details > summary" });
    await w.waitForText("broken-skill", 5_000);
    expect(await w.exists(skillRow("broken-skill"))).toBe(false);
    await w.screenshot("b2-skill-loader-diagnostics");

    // Filter + search must survive the detail round trip.
    const personalFilter = (await w.page.evaluate<string[]>(
      `Array.from(document.querySelectorAll('[role="group"][aria-label="按来源筛选"] button')).map((b) => b.getAttribute('aria-label'))`,
    )).find((label) => label?.startsWith("个人创建"));
    if (!personalFilter) throw new Error("no personal source filter");
    await w.clickWhenVisible({ name: personalFilter });
    await w.fill({ placeholder: "搜索技能名称或简介…" }, "seo");
    await w.clickWhenVisible(skillRow("seo-coach"));
    await w.waitForText("个人技能（可编辑）", 10_000);
    await w.waitForText("不进入模型提示词（仅手动 /skill）", 10_000);
    expect(await w.exists({ name: "模型可用" })).toBe(false);
    const overview = await w.text();
    expect(overview).toContain("禁止自动调用");
    expect(overview).toContain("是（模型不会自动选用）");
    // Full frontmatter including custom keys; full paths without truncation.
    expect(overview).toContain("allowed-tools");
    expect(overview).toContain("custom-note");
    expect(overview).toContain("扩展 frontmatter 字段必须显示");
    expect(overview).toContain(seeded.skillFile);
    expect(overview).toContain("完整显示");
    expect(overview).toContain(LONG_END);
    expect(await w.page.evaluate<boolean>(`Boolean(document.querySelector('[data-skill-detail]'))`)).toBe(true);

    // Source mode shows the whole file without faking a truncated version.
    await w.clickWhenVisible({ role: "button", name: "源码" });
    await w.waitForText("custom-note: 扩展 frontmatter 字段必须显示", 5_000);
    expect(await w.text()).toContain(LONG_END);
    await w.clickWhenVisible({ role: "button", name: "渲染" });

    // Resource tree: deep nested markdown, script, image; secrets/links disabled; oversized clearly unavailable.
    await w.waitForText("资源目录", 5_000);
    const deepRel = `references/${LONG_DIR}/${LONG_FILE}`;
    expect(await w.text()).toContain(LONG_FILE);
    await w.clickWhenVisible({ name: `打开资源 ${deepRel}` });
    await w.waitForText("REFERENCE_DEEP_MARKER", 5_000);
    await w.clickWhenVisible({ name: "打开资源 references/guide.md" });
    await w.waitForText("GUIDE_PREVIEW_MARKER", 5_000);
    await w.clickWhenVisible({ name: "打开资源 scripts/run.sh" });
    await w.waitForText("SCRIPT_PREVIEW_MARKER", 5_000);
    await w.clickWhenVisible({ name: "打开资源 assets/pixel.png" });
    await w.waitUntil(`Boolean(document.querySelector('[data-skill-detail] img[alt="assets/pixel.png"]'))`, 5_000);
    await w.clickWhenVisible({ name: "打开资源 references/huge.txt" });
    await w.waitForText("超过 512 KB，无法在应用内完整预览", 5_000);
    const secretDisabled = await w.page.evaluate<boolean>(
      `Boolean(document.querySelector('button[aria-label="打开资源 .env"]')?.disabled)`,
    );
    const linkDisabled = await w.page.evaluate<boolean>(
      `Boolean(document.querySelector('button[aria-label="打开资源 references/outside-link.md"]')?.disabled)`,
    );
    expect(secretDisabled).toBe(true);
    expect(linkDisabled).toBe(true);
    expect(await w.text()).toContain("疑似凭据文件，不读取");
    expect(await w.text()).toContain("符号链接，不跟随");
    expect(await w.text()).not.toContain("SHOULD_NOT_BE_READ");
    expect(await w.text()).not.toContain("OUTSIDE_MUST_NOT_BE_READ");
    await w.screenshot("b2-skill-full-detail");

    // Personal editing writes through and hot reloads the same object.
    await w.clickWhenVisible({ name: "编辑技能" });
    const textarea = { css: 'textarea[aria-label="编辑 SKILL.md"]' };
    await w.fill(textarea, `${seeded.content}\n\nEDIT_SAVED_MARKER\n`);
    await w.clickWhenVisible({ name: "保存并热加载" });
    await w.waitForText("技能已更新并热加载", 10_000);
    expect(readFileSync(seeded.skillFile, "utf8")).toContain("EDIT_SAVED_MARKER");
    await w.waitForText("EDIT_SAVED_MARKER", 5_000);
    await w.waitForText("共", 5_000);

    // Return restores filter, search text and focus-able list state.
    await w.clickWhenVisible({ name: "返回技能列表" });
    await w.waitFor(skillRow("seo-coach"), 5_000);
    expect(await w.page.evaluate<string>(`document.querySelector('[aria-label="搜索技能"]')?.value ?? ''`)).toBe("seo");
    const pressed = await w.page.evaluate<string | null>(
      `document.querySelector('[role="group"][aria-label="按来源筛选"] button[aria-pressed="true"]')?.getAttribute('aria-label') ?? null`,
    );
    expect(pressed?.startsWith("个人创建")).toBe(true);
    await w.fill({ placeholder: "搜索技能名称或简介…" }, "");
    const allLabel = await w.page.evaluate<string | null>(
      `Array.from(document.querySelectorAll('[role="group"][aria-label="按来源筛选"] button')).map((b) => b.getAttribute('aria-label')).find((l) => l && l.startsWith('全部')) ?? null`,
    );
    if (allLabel) await w.clickWhenVisible({ name: allLabel });
    await w.waitFor(skillRow("seo-coach"), 5_000);
    expect(w.errors()).toEqual([]);
  });

  test("C06：设置技能、插件附带技能与引用进入唯一完整详情，返回位置正确", async () => {
    // Settings opens the full detail and resolves the owning extension.
    await w.clickWhenVisible(skillRow("jinn-browser"));
    await w.waitForText("只读预览", 10_000);
    expect(await w.text()).toContain("SKILL.md");
    expect(await w.exists({ name: "查看所属扩展" })).toBe(true);
    expect(await w.exists({ name: "编辑技能" })).toBe(false);
    await w.clickWhenVisible({ name: "查看所属扩展" });
    await w.waitForText("重新加载插件", 10_000);
    const extensionCard = await w.waitForText("jinn-browser", 10_000).then(() => true);
    expect(extensionCard).toBe(true);
    await w.screenshot("b2-skill-owner-from-settings");

    // The sole settings management page shows the saved edit.
    await w.clickWhenVisible({ role: "button", name: "技能" });
    await w.waitFor(skillRow("seo-coach"), 10_000);
    await w.clickWhenVisible(skillRow("seo-coach"));
    await w.waitForText("个人技能（可编辑）", 10_000);
    await w.waitForText("EDIT_SAVED_MARKER", 10_000);
    expect(await w.text()).toContain("custom-note");

    // Plugin-provided skill opens the unified detail for that exact skill path.
    const extensions = await bridge<ManagedExtensionInfo[]>("settings.listExtensions()");
    const withSkill = extensions.find(
      (ext) => (ext.sourceKind === "jinn-builtin" || ext.sourceKind === "official-optional") && ext.configured && ext.skills.length > 0,
    );
    if (!withSkill) throw new Error("no installed extension with a skill");
    const skillName = withSkill.skills[0]!;
    await w.clickWhenVisible({ name: "插件" });
    await w.waitForText("重新加载插件", 10_000);
    await w.clickWhenVisible({ role: "button", nameContains: "详情", within: { css: `[data-extension-name="${withSkill.name}"]` } });
    await w.waitForText("能力", 10_000);
    await w.clickWhenVisible({ name: `查看技能 ${skillName}` });
    await w.waitForText("只读预览", 10_000);
    expect(await w.text()).toContain("SKILL.md");
    expect(await w.text()).toContain(skillName);
    await w.screenshot("b2-skill-from-plugin-detail");

    // Narrowest window and light theme: full detail readable, long path wraps, nothing clipped.
    await w.page.send("Emulation.setDeviceMetricsOverride", { width: 960, height: 640, deviceScaleFactor: 0, mobile: false });
    await w.clickWhenVisible({ name: "返回技能列表" });
    await w.waitFor(skillRow("seo-coach"), 10_000);
    await w.clickWhenVisible(skillRow("seo-coach"));
    await w.waitForText("个人技能（可编辑）", 10_000);
    const layout = await w.page.evaluate<{ rootScroll: number; rootClient: number; pathScroll: number; pathClient: number }>(
      `(() => { const root = document.querySelector('[data-skill-detail]'); const path = document.querySelector('[data-skill-path-line]'); return { rootScroll: root ? root.scrollWidth : 0, rootClient: root ? root.clientWidth : 0, pathScroll: path ? path.scrollWidth : 0, pathClient: path ? path.clientWidth : 0 }; })()`,
    );
    expect(layout.rootScroll).toBeLessThanOrEqual(layout.rootClient + 1);
    expect(layout.pathScroll).toBeLessThanOrEqual(layout.pathClient + 1);
    await w.screenshot("b2-skill-detail-narrow-960");
    await w.page.send("Emulation.clearDeviceMetricsOverride", {});
    await w.clickWhenVisible({ name: "返回技能列表" });
    await w.clickWhenVisible({ role: "button", name: "外观与目录" });
    await w.clickWhenVisible({ role: "radio", name: "浅色" });
    await w.waitUntil("document.documentElement.dataset.theme === 'light'", 5_000);
    await w.clickWhenVisible({ role: "button", name: "技能" });
    await w.clickWhenVisible(skillRow("seo-coach"));
    await w.waitForText("个人技能（可编辑）", 10_000);
    await w.screenshot("b2-skill-detail-light");
    expect(w.errors()).toEqual([]);
  });
});

describe("应用 B2：伙伴配置真实生效、插件/MCP 工具契约详情", () => {
  let app: LaunchedApp;
  let w: AppWindow;
  let bridge: Bridge;
  let dirs: AppDirs;

  beforeAll(async () => {
    dirs = makeDirs();
    app = await launchApp({ dirs });
    w = app.window;
    bridge = app.bridge;
    await addCustomProviderThroughSettings(w, app.model.url ?? "");
    const bound = await bindWorkspace(w, bridge, dirs.workspace);
    await bridge(`chat.updateThread(${JSON.stringify(bound.id)}, { title: "B2验收主对话" })`);
    await w.page.evaluate("window.__jinnReloadMarker = true; window.location.reload()");
    await w.waitUntil("!window.__jinnReloadMarker && typeof window.jinn === 'object' && Boolean(document.body) && document.querySelectorAll('button').length > 3", 30_000);
    await w.waitForText("B2验收主对话", 15_000);
    app.model.clear();
  }, 120_000);

  afterAll(async () => {
    await finish(app);
  });

  test("C13/V10：伙伴编辑保持简洁；内部工具与技能配置由系统管理；外部驱动保存不丢旧配置", async () => {
    await bridge("memory.saveSkill('partner-skill', '---\\nname: partner-skill\\ndescription: 伙伴专属技能\\n---\\n\\n只给这个伙伴。\\n')");
    await bridge("memory.saveSkill('other-skill', '---\\nname: other-skill\\ndescription: 其他技能\\n---\\n\\n其他伙伴用。\\n')");
    await bridge(`partners.upsert(${JSON.stringify({
      id: "config-ui-partner", name: "配置验收伙伴", role: "worker", runtime: "pi-session",
      description: "验证配置字段。", allowedTools: ["read", "grep"], defaultSkills: ["partner-skill"],
      defaultCwd: dirs.workspace, enabled: true,
    })})`);
    await w.clickWhenVisible({ nameContains: "伙伴", role: "button" });
    await w.waitForText("主 Agent", 5_000);
    const configuredCard = { css: '[data-resource-ref="partner:config-ui-partner"]' };
    await w.clickWhenVisible({ name: "编辑", within: configuredCard });
    await w.waitForText("配置验收伙伴", 5_000);
    expect(await w.exists({ name: "默认技能名" })).toBe(false);
    expect(await w.exists({ name: "限制伙伴可用工具" })).toBe(false);
    expect(await w.exists({ name: "启动参数（空格分隔）" })).toBe(false);
    await w.fill({ name: "职责简介", role: "textbox" }, "验证配置字段（已改）。");
    await w.screenshot("b2-partner-config-editor");
    await w.clickWhenVisible({ name: "保存", within: { role: "dialog" } });
    await w.waitForText("伙伴配置已保存", 5_000);
    const configured = (await bridge<PartnerConfig[]>("partners.list()")).find((p) => p.id === "config-ui-partner");
    if (!configured) throw new Error("configured partner was not saved");
    expect(configured.allowedTools).toEqual(["read", "grep"]);
    expect(configured.defaultSkills).toEqual(["partner-skill"]);
    expect(configured.defaultCwd).toBe(dirs.workspace);

    // External runtime: fields shown as N/A, old values retained when saving another change.
    await bridge(
      `partners.upsert(${JSON.stringify({
        id: "external-a",
        name: "外部配置伙伴",
        role: "worker",
        runtime: "claude-cli",
        description: "外部 CLI 测试",
        allowedTools: ["read"],
        defaultSkills: ["partner-skill"],
        defaultCwd: dirs.workspace,
        enabled: true,
      })})`,
    );
    await w.clickWhenVisible({ name: "重新检测状态" });
    const externalCard = { css: '[data-resource-ref="partner:external-a"]' };
    await w.waitFor(externalCard, 10_000);
    await w.clickWhenVisible({ name: "编辑", within: externalCard });
    await w.waitForText("外部配置伙伴", 5_000);
    expect(await w.exists({ name: "默认技能名" })).toBe(false);
    expect(await w.exists({ name: "限制伙伴可用工具" })).toBe(false);
    await w.fill({ name: "职责简介", role: "textbox" }, "外部 CLI 测试（已改）");
    await w.clickWhenVisible({ name: "保存", within: { role: "dialog" } });
    await w.waitForText("伙伴配置已保存", 5_000);
    const external = (await bridge<PartnerConfig[]>("partners.list()")).find((p) => p.id === "external-a");
    expect(external).toMatchObject({
      description: "外部 CLI 测试（已改）",
      allowedTools: ["read"],
      defaultSkills: ["partner-skill"],
      defaultCwd: dirs.workspace,
    });

    // An ACP partner with no command truthfully reports unhealthy, not ready.
    await bridge(
      `partners.upsert(${JSON.stringify({
        id: "acp-missing",
        name: "缺命令 ACP 伙伴",
        role: "worker",
        runtime: "acp",
        description: "缺少启动命令",
        enabled: true,
      })})`,
    );
    await w.clickWhenVisible({ name: "重新检测状态" });
    const acpCard = { css: '[data-resource-ref="partner:acp-missing"]' };
    await w.waitFor(acpCard, 10_000);
    await w.waitForText("ACP 伙伴未配置启动命令", 10_000);
    const health = await bridge<{ ok: boolean; detail: string }>(`partners.checkHealth('acp-missing')`);
    expect(health.ok).toBe(false);
    expect((await w.textOf(acpCard)) ?? "").toContain(health.detail);

    // Real delegation with no explicit cwd: the partner's defaultCwd and defaults are actually used.
    app.model.clear();
    const workerSeen = (request: Record<string, unknown>): boolean => {
      const messages = (request.messages as Array<{ role: string; content: unknown }> | undefined) ?? [];
      const last = messages[messages.length - 1];
      return last?.role === "user" && JSON.stringify(last.content).includes("子任务：汇报配置");
    };
    app.model.enqueue({
      toolCalls: [["c1", "partner_delegate", { partnerId: configured.id, prompt: "子任务：汇报配置" }]],
    } satisfies ScriptedReply);
    app.model.whenEmpty((request) => ({
      text: workerSeen(request) ? "子伙伴已按配置完成。" : "已经委派出去了。",
    }));
    await openNamedConversation(w, bridge, "B2验收主对话");
    await w.waitUntil("Boolean(document.querySelector('textarea'))", 10_000);
    await send(w, "把配置验证任务交给配置验收伙伴");
    await w.waitForText("已经委派出去了。", 30_000);
    await w.waitUntilGone({ name: "停止执行" }, 40_000);

    let job: PartnerJobRecord | undefined;
    for (let i = 0; i < 80; i += 1) {
      job = (await bridge<PartnerJobRecord[]>("partners.listJobs()")).find((entry) => entry.partnerId === configured.id);
      if (job?.status === "completed") break;
      await sleep(250);
    }
    expect(job?.status).toBe("completed");
    expect(job?.resultSummary).toContain("子伙伴已按配置完成");
    expect(realpathSync(job!.cwd)).toBe(realpathSync(dirs.workspace));

    const workerRequest = app.model.requests.find((request) => workerSeen(request));
    expect(workerRequest).toBeDefined();
    const workerTools = toolNames(app.model, workerRequest);
    expect(workerTools).toContain("read");
    expect(workerTools).toContain("grep");
    expect(workerTools).toContain("tool_search");
    for (const forbidden of ["bash", "write", "edit", "partner_delegate", "extensions_manage"]) {
      expect(workerTools, forbidden).not.toContain(forbidden);
    }
    const systemText = ((workerRequest?.messages as Array<{ role: string; content: unknown }> | undefined) ?? [])
      .filter((message) => message.role === "system")
      .map((message) => JSON.stringify(message.content))
      .join("\n");
    expect(systemText).toContain("partner-skill");
    expect(systemText).not.toContain("other-skill");

    await w.clickWhenVisible({ nameContains: "伙伴", role: "button" });
    await w.waitForText("近期委派记录", 5_000);
    await w.screenshot("b2-partner-configured-job");
    expect(w.errors()).toEqual([]);
  }, 120_000);

  test("C15/C16/C17/V13：插件工具展开真实 schema 与技能直达；MCP 独立详情展示连接/信任/工具 schema 与启停", async () => {
    const extensions = await bridge<ManagedExtensionInfo[]>("settings.listExtensions()");
    const withTool = extensions.find(
      (ext) => (ext.sourceKind === "jinn-builtin" || ext.sourceKind === "official-optional") && ext.configured && ext.tools.length > 0,
    );
    if (!withTool) throw new Error("no extension with tools");
    await w.clickWhenVisible({ name: "设置" });
    await w.waitForText("模型、能力与数据", 10_000);
    await w.clickWhenVisible({ role: "button", name: "插件" });
    await w.waitForText("重新加载插件", 10_000);
    await w.clickWhenVisible({ role: "button", nameContains: "详情", within: { css: `[data-extension-name="${withTool.name}"]` } });
    await w.waitForText("能力", 10_000);
    const firstTool = withTool.tools[0]!;
    await w.clickWhenVisible({ name: `查看工具详情 ${firstTool}` });
    await w.waitForText("输入参数 schema", 5_000);
    const pluginDetailText = await w.text();
    expect(pluginDetailText).toContain("注册名称");
    expect(pluginDetailText).toContain(firstTool);
    expect(pluginDetailText).toContain("向模型暴露方式");
    await w.screenshot("b2-plugin-tool-schema");
    if (withTool.skills.length > 0) {
      await w.clickWhenVisible({ name: `查看技能 ${withTool.skills[0]}` });
      await w.waitForText("只读预览", 10_000);
      await w.clickWhenVisible({ name: "返回技能列表" });
    } else {
      await w.clickWhenVisible({ name: "返回插件列表" });
    }

    // MCP: add real standalone server, open its dedicated detail, expand real tool schema.
    const mcpServer = join(import.meta.dirname, "harness", "standaloneMcp.mjs");
    await bridge(
      `settings.upsertMcpServer('b2-mcp', { command: ${JSON.stringify(process.execPath)}, args: [${JSON.stringify(mcpServer)}], description: "B2 验收 MCP", exposure: "direct", enabled: true })`,
    );
    await w.clickWhenVisible({ role: "button", name: "MCP 服务" });
    await w.waitForText("添加 MCP 服务", 10_000);
    await w.clickWhenVisible({ name: "重新检测服务" });
    await w.waitForText("已连接", 20_000);
    await w.clickWhenVisible({ name: "查看 b2-mcp 详情" });
    await w.waitForText("连接与认证", 10_000);
    const mcpText = await w.text();
    expect(mcpText).toContain("B2 验收 MCP");
    expect(mcpText).toContain("直接声明");
    expect(mcpText).toContain("常规放行");
    expect(mcpText).toContain("工具（2）");
    expect(mcpText).toContain("凭据配置（不显示明文）");
    await w.clickWhenVisible({ name: "查看工具详情 mcp__b2_mcp__hello" });
    await w.waitForText("Greets someone. Written for the acceptance run.", 5_000);
    const toolText = await w.text();
    expect(toolText).toContain("输入参数 schema");
    expect(toolText).toContain('"who"');
    expect(toolText).toContain('"required"');
    expect(toolText).toContain("工具注解（声明值）");
    expect(toolText).toContain("开放世界=是");
    await w.screenshot("b2-mcp-detail-tool-schema");

    // Disabling the service is reflected truthfully in the same detail, and re-enabling restores tools.
    await w.clickWhenVisible({ role: "switch", name: "启停 b2-mcp" });
    await w.waitForText("已停用 b2-mcp", 10_000);
    await w.waitForText("服务已停用：不会连接，也不会向模型提供工具", 10_000);
    await w.screenshot("b2-mcp-detail-disabled");
    await w.clickWhenVisible({ role: "switch", name: "启停 b2-mcp" });
    await w.waitForText("已启用 b2-mcp", 10_000);
    await w.clickWhenVisible({ name: "重新检测" });
    await w.waitForText("工具（2）", 20_000);
    // Remove with two-step confirmation through the detail.
    await confirmDelete(w, "移除 b2-mcp", "确认移除");
    await w.waitUntilGone({ name: "查看 b2-mcp 详情" }, 5_000);
    expect((await bridge<ManagedExtensionInfo[]>("settings.listExtensions()")).some((ext) => ext.id === "mcp:b2-mcp")).toBe(false);
    expect(w.errors()).toEqual([]);
  }, 120_000);
});


describe("应用 B2：同名 Skill 归属与碰撞展示（C03）", () => {
  let app: LaunchedApp;
  let w: AppWindow;
  let bridge: Bridge;
  let dirs: AppDirs;

  beforeAll(async () => {
    dirs = makeDirs();
    // Personal skill deliberately shares the built-in package skill's name.
    const personalDir = join(dirs.jinnHome, "skills", "jinn-browser");
    mkdirSync(personalDir, { recursive: true });
    writeFileSync(
      join(personalDir, "SKILL.md"),
      "---\nname: jinn-browser\ndescription: 个人同名浏览器技能\n---\n\nPERSONAL_JINN_BROWSER_BODY\n",
    );
    app = await launchApp({ dirs });
    w = app.window;
    bridge = app.bridge;
  }, 120_000);

  afterAll(async () => {
    await finish(app);
  });

  test("同名个人技能与扩展技能各自保留来源，只有扩展技能能跳转到所属扩展", async () => {
    const skills = await bridge<Array<{ name: string; path: string; ownerExtensionId?: string | null }>>("memory.listSkills()");
    expect(skills.some(skill => skill.name === "jinn-browser")).toBe(false);
    const matches = skills.filter(skill => skill.name.startsWith("jinn-browser-"));
    expect(matches).toHaveLength(2);
    expect(new Set(matches.map(skill => skill.name)).size).toBe(2);
    const personal = matches.find(skill => skill.path === join(dirs.jinnHome, "skills", "jinn-browser", "SKILL.md"))!;
    const packaged = matches.find(skill => skill.path.includes("/pi-ext-browser/"))!;
    expect(personal.ownerExtensionId ?? null).toBeNull();
    expect(packaged.ownerExtensionId).toContain("pi-ext-browser");

    if (await w.exists({ name: "返回", role: "button" })) await w.clickWhenVisible({ name: "返回", role: "button" });
    await w.clickWhenVisible({ name: "设置" });
    await w.clickWhenVisible({ role: "button", name: "技能" });
    await w.waitFor(skillRow(personal.name), 10_000);
    expect(await w.textOf(skillRow(personal.name))).toContain("个人创建");
    expect(await w.textOf(skillRow(packaged.name))).toContain("随扩展提供");
    await w.screenshot("b2-skill-same-name-row");

    await w.clickWhenVisible(skillRow(personal.name));
    await w.waitForText("个人技能（可编辑）", 10_000);
    expect(await w.text()).toContain(personal.path);
    expect(await w.exists({ name: "查看所属扩展" })).toBe(false);
    await w.clickWhenVisible({ name: "返回技能列表" });
    await w.clickWhenVisible(skillRow(packaged.name));
    await w.waitForText("只读预览", 10_000);
    expect(await w.text()).toContain(packaged.path);
    await w.clickWhenVisible({ name: "查看所属扩展" });
    await w.waitForText("重新加载插件", 10_000);
    const ownerCard = { css: `[data-resource-ref="extension:${packaged.ownerExtensionId}"]` };
    await w.waitFor(ownerCard, 10_000);
    expect(await w.textOf(ownerCard)).toContain(packaged.name);
    await w.waitUntil(
      `(() => { const el = document.querySelector(${JSON.stringify(ownerCard.css)}); if (!el) return false; const box = el.getBoundingClientRect(); return box.top >= 0 && box.bottom <= window.innerHeight; })()`,
      5_000,
    );
    await w.screenshot("b2-skill-same-name-detail");
    expect(w.errors()).toEqual([]);
  }, 120_000);
});

describe("应用 B2：伙伴局部读取失败不伪装空/未检测，重试恢复（C14）", () => {
  let app: LaunchedApp;
  let w: AppWindow;
  let bridge: Bridge;
  let dirs: AppDirs;

  beforeAll(async () => {
    app = await launchApp({
      env: {
        JINN_TEST_FAIL_IPC: "jinn:partners:listRuntimes:2,jinn:partners:checkHealth:1,jinn:partners:listArtifacts:1",
      },
    });
    w = app.window;
    bridge = app.bridge;
    dirs = app.dirs;
    await addCustomProviderThroughSettings(w, app.model.url ?? "");
    await bindWorkspace(w, bridge, dirs.workspace);
    app.model.clear();
  }, 120_000);

  afterAll(async () => {
    await finish(app);
  });

  test("驱动清单、健康检查、产物读取失败各自披露并保留其余信息；重试后恢复且不显示假健康/空产物", async () => {
    // A real completed job so the artifact read has an object to fail on.
    await bridge(
      `partners.upsert(${JSON.stringify({
        id: "c14-worker",
        name: "C14 工人",
        role: "worker",
        runtime: "pi-session",
        description: "验证局部失败",
        enabled: true,
      })})`,
    );
    const workerSeen = (request: Record<string, unknown>): boolean => {
      const messages = (request.messages as Array<{ role: string; content: unknown }> | undefined) ?? [];
      const last = messages[messages.length - 1];
      return last?.role === "user" && JSON.stringify(last.content).includes("子任务：验收产物读取");
    };
    app.model.enqueue({
      toolCalls: [["c14-1", "partner_delegate", { partnerId: "c14-worker", prompt: "子任务：验收产物读取", cwd: dirs.workspace }]],
    } satisfies ScriptedReply);
    app.model.whenEmpty((request) => ({ text: workerSeen(request) ? "C14 子伙伴完成。" : "C14 委派完成。" }));
    const threads = await bridge<Array<{ id: string; updatedAt: string }>>("chat.listThreads()");
    const thread = threads.reduce((latest, item) => (latest.updatedAt > item.updatedAt ? latest : item));
    await bridge(`chat.updateThread(${JSON.stringify(thread.id)}, { title: "C14验收对话" })`);
    await w.page.evaluate("window.__jinnReloadMarker = true; window.location.reload()");
    await w.waitUntil("!window.__jinnReloadMarker && typeof window.jinn === 'object' && Boolean(document.body) && document.querySelectorAll('button').length > 3", 30_000);
    await w.waitForText("C14验收对话", 15_000);
    await openNamedConversation(w, bridge, "C14验收对话");
    await w.waitUntil("Boolean(document.querySelector('textarea'))", 10_000);
    await send(w, "派发 C14 任务");
    await w.waitForText("C14 委派完成。", 30_000);
    await w.waitUntilGone({ name: "停止执行" }, 40_000);
    let job: PartnerJobRecord | undefined;
    for (let i = 0; i < 80; i += 1) {
      job = (await bridge<PartnerJobRecord[]>("partners.listJobs()")).find((entry) => entry.partnerId === "c14-worker");
      if (job?.status === "completed") break;
      await sleep(250);
    }
    expect(job?.status).toBe("completed");

    // Enter partners page with all three read faults still armed.
    await w.clickWhenVisible({ nameContains: "伙伴", role: "button" });
    await w.waitForText("C14 工人", 10_000);
    await w.waitForText("读取伙伴名单失败", 5_000).catch(() => undefined);
    await w.waitForText("项伙伴附属信息没有读到", 15_000);
    await w.waitForText("健康状态暂不可用", 15_000);
    await w.waitForText("产物读取失败", 15_000);
    const failedText = await w.text();
    expect(failedText).toContain("主 Agent");
    expect(failedText).not.toContain("还没有添加伙伴");
    expect(failedText).toContain("未显示不代表没有交付物");
    await w.screenshot("b2-partner-partial-failures");

    // The editor states that runtime availability is unknown instead of pretending it is fine.
    await w.clickWhenVisible({ name: "编辑", within: { css: '[data-resource-ref="partner:c14-worker"]' } });
    await w.clickWhenVisible({ text: "权限与工作范围", within: { role: "dialog" } });
    await w.waitForText("运行适配信息暂不可用", 5_000);
    expect(await w.text()).toContain("jinn:partners:listRuntimes");
    await w.clickWhenVisible({ name: "取消", within: { role: "dialog" } });
    await w.waitUntilGone({ role: "dialog" }, 5_000);

    // Retry succeeds: per-object errors disappear, roster/jobs remain intact.
    await w.clickWhenVisible({ name: "重新检测状态" });
    await w.waitUntilGone({ css: "[data-sonner-toast]" }, 15_000).catch(() => undefined);
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const now = await w.text();
      if (
        !now.includes("检测伙伴健康状态") &&
        now.includes("C14 工人") &&
        !now.includes("健康状态暂不可用") &&
        !now.includes("产物读取失败") &&
        !now.includes("项伙伴附属信息没有读到")
      ) {
        break;
      }
      await sleep(200);
    }
    const recovered = await w.text();
    expect(recovered).not.toContain("健康状态暂不可用");
    expect(recovered).not.toContain("产物读取失败");
    expect(recovered).not.toContain("项伙伴信息或状态没有读到");
    expect(recovered).toContain("C14 工人");
    expect(recovered).toContain("子任务：验收产物读取");
    await w.screenshot("b2-partner-recovered");
    expect(w.errors()).toEqual([]);
  }, 120_000);
});
