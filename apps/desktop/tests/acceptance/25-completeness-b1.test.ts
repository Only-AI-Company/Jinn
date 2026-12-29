import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { finish, launchApp, makeDirs, type AppDirs, type LaunchedApp } from "./harness/launchApp";
import type { AppWindow, Locator } from "./harness/ui";
import { addCustomProviderThroughSettings, bindWorkspace } from "./harness/flows";
import { Site } from "./harness/site";

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const sqlLiteral = (value: string): string => `'${value.replaceAll("'", "''")}'`;

function sqlitePath(dirs: AppDirs): string {
  return join(dirs.userData, "jinn-v2.sqlite");
}

const skillRow = (name: string): Locator => ({ css: `[data-resource-ref="skill:${name}"]` });
const settingsButton = { name: "设置", role: "button" } as const;

describe("应用 B1：Skill 创建冲突/删除回收站、Task/Artifact/Inbox 完整分页", () => {
  let app: LaunchedApp;
  let w: AppWindow;
  let dirs: AppDirs;

  beforeAll(async () => {
    dirs = makeDirs();
    app = await launchApp({ dirs });
    w = app.window;
  }, 120_000);

  afterAll(async () => {
    await finish(app);
  });

  test("C04/C05：同名创建不覆盖原技能、外部修改触发冲突保护、删除显示范围并可撤销恢复；扩展技能不可删", async () => {
    await w.clickWhenVisible({ name: "设置" });
    await w.clickWhenVisible({ role: "button", name: "技能" });
    await w.waitFor({ css: '[data-resource-ref^="skill:"]' }, 10_000);

    const longBody = [
      "# 适用场景",
      "",
      "这是一段很长的技能说明，用于验证详情不再被 12 行文本框截断。",
      "English paragraph: " + "A complete skill detail must remain readable across long paragraphs. ".repeat(70),
      "",
      "```ts",
      "export function example(input: string): string {",
      "  return input.split('').reverse().join('');",
      "}",
      "```",
      "",
      "## 步骤",
      ...Array.from({ length: 40 }, (_, index) => `- 第 ${index + 1} 步：核对结果并保存证据。`),
    ].join("\n");

    await w.clickWhenVisible({ name: "新建技能" });
    await w.waitForText("新建个人技能", 5_000);
    await w.fill({ placeholder: "例如：weekly-seo-report" }, "acceptance-long-skill");
    await w.fill({ placeholder: "例如：每周拉取站群流量并输出行动建议" }, "验收长文本技能");
    await w.fill({ role: "textbox", nameContains: "SKILL.md 正文" }, longBody);
    await w.clickWhenVisible({ name: "保存并热加载" });
    await w.waitForText("已创建并加载技能", 10_000);
    await w.waitFor(skillRow("acceptance-long-skill"), 10_000);
    const skillFile = join(dirs.jinnHome, "skills", "acceptance-long-skill", "SKILL.md");
    expect(readFileSync(skillFile, "utf8")).toContain("A complete skill detail must remain readable");

    // Second creation with the same name is refused and leaves the dialog draft in place.
    await w.clickWhenVisible({ name: "新建技能" });
    await w.waitForText("新建个人技能", 5_000);
    await w.fill({ placeholder: "例如：weekly-seo-report" }, "acceptance-long-skill");
    await w.fill({ placeholder: "例如：每周拉取站群流量并输出行动建议" }, "第二次覆盖");
    await w.fill({ role: "textbox", nameContains: "SKILL.md 正文" }, "SECOND OVERWRITE BODY");
    await w.clickWhenVisible({ name: "保存并热加载" });
    await w.waitForText("未覆盖原技能", 10_000);
    expect(readFileSync(skillFile, "utf8")).toContain("A complete skill detail must remain readable");
    expect(readFileSync(skillFile, "utf8")).not.toContain("SECOND OVERWRITE BODY");
    const draft = await w.page.evaluate<string>("document.querySelector('[role=\"dialog\"] textarea')?.value ?? ''");
    expect(draft).toContain("SECOND OVERWRITE BODY");
    await w.clickWhenVisible({ name: "取消" });
    await w.waitUntilGone({ role: "dialog" }, 5_000);

    // Add resources, then inspect the long document and trigger a concurrent-edit conflict.
    mkdirSync(join(dirs.jinnHome, "skills", "acceptance-long-skill", "references"), { recursive: true });
    mkdirSync(join(dirs.jinnHome, "skills", "acceptance-long-skill", "scripts"), { recursive: true });
    writeFileSync(join(dirs.jinnHome, "skills", "acceptance-long-skill", "references", "guide.md"), "参考资料");
    writeFileSync(join(dirs.jinnHome, "skills", "acceptance-long-skill", "scripts", "run.sh"), "#!/bin/sh\necho ok\n");
    await w.clickWhenVisible(skillRow("acceptance-long-skill"));
    await w.waitForText("个人技能（可编辑）", 10_000);
    await w.waitForText("资源目录（2 个文件）", 10_000);
    // Resources appear in the directory tree and can be previewed on demand.
    await w.clickWhenVisible({ name: "打开资源 references/guide.md" });
    await w.waitForText("参考资料", 5_000);
    await w.clickWhenVisible({ name: "打开资源 scripts/run.sh" });
    await w.waitForText("echo ok", 5_000);
    await w.clickWhenVisible({ name: "编辑技能" });
    const shownLength = await w.page.evaluate<number>("document.querySelector('textarea[aria-label=\"编辑 SKILL.md\"]')?.value.length ?? 0");
    expect(shownLength).toBeGreaterThan(5000);
    writeFileSync(skillFile, "---\nname: acceptance-long-skill\ndescription: 外部修改\n---\n\n外部修改后的正文");
    await w.clickWhenVisible({ name: "保存并热加载" });
    await w.waitForText("已被其他操作", 10_000);
    expect(readFileSync(skillFile, "utf8")).toContain("外部修改后的正文");
    const keptDraft = await w.page.evaluate<string>("document.querySelector('textarea[aria-label=\"编辑 SKILL.md\"]')?.value ?? ''");
    expect(keptDraft).toContain("A complete skill detail must remain readable");
    await w.screenshot("b1-skill-conflict-kept-draft");
    await w.clickWhenVisible({ name: "取消编辑" });
    await w.clickWhenVisible({ name: "返回技能列表" });
    await w.waitFor(skillRow("acceptance-long-skill"), 5_000);

    // Delete shows impact and moves the whole directory to trash; undo restores resources.
    await w.clickWhenVisible(skillRow("acceptance-long-skill"));
    await w.waitForText("个人技能（可编辑）", 10_000);
    await w.clickWhenVisible({ name: "删除技能…" });
    await w.waitForText("删除个人技能「acceptance-long-skill」？", 5_000);
    await w.waitForText("共 3 个文件、2 个目录、2 个附加资源", 5_000);
    await w.screenshot("b1-skill-delete-impact");
    await w.clickWhenVisible({ name: "确认删除并移入回收站" });
    await w.waitUntilGone({ role: "dialog" }, 5_000);
    await w.waitUntilGone(skillRow("acceptance-long-skill"), 10_000);
    expect(existsSync(join(dirs.jinnHome, "skills", "acceptance-long-skill"))).toBe(false);
    await w.clickWhenVisible({ name: "撤销恢复" });
    await w.waitFor(skillRow("acceptance-long-skill"), 10_000);
    expect(readFileSync(join(dirs.jinnHome, "skills", "acceptance-long-skill", "references", "guide.md"), "utf8")).toBe("参考资料");
    await w.screenshot("b1-skill-restored-from-trash");

    // A package-provided skill is read-only and offers no delete action.
    await w.clickWhenVisible(skillRow("jinn-browser"));
    await w.waitForText("只读预览", 10_000);
    expect(await w.exists({ name: "删除技能…" })).toBe(false);
    expect(await w.exists({ name: "编辑技能" })).toBe(false);
    expect(await w.exists({ name: "保存并热加载" })).toBe(false);
    await w.clickWhenVisible({ name: "返回技能列表" });
    await w.waitFor({ css: '[data-resource-ref^="skill:"]' }, 5_000);
    expect(w.errors()).toEqual([]);
  });

  test("C10/C11：超过 300 个任务/产物与 255 条收件箱可通过服务端查找、计数、筛选与加载更多完整到达", async () => {
    const threads = await app.bridge<Array<{ id: string }>>("chat.listThreads()");
    const threadId = threads[0]?.id;
    if (!threadId) throw new Error("no thread");
    await app.bridge(`goals.upsertGoal({ id: "goal-seed-ui", title: "数据量验收目标", objective: "验证分页", successCriteria: "全量可达", threadId: ${JSON.stringify(threadId)} })`);

    const db = createClient({ url: `file:${sqlitePath(dirs)}` });
    const base = Date.UTC(2026, 0, 1, 0, 0, 0);
    const stamp = (i: number): string => new Date(base + i * 1000).toISOString();
    try {
      const statements: string[] = [];
      for (let i = 0; i < 301; i += 1) {
        const title = `seed-task-${String(i).padStart(3, "0")}`;
        const goal = i < 120 ? sqlLiteral("goal-seed-ui") : "NULL";
        statements.push(`INSERT INTO tasks (id, goal_id, title, status, priority, created_at, updated_at) VALUES (${sqlLiteral(`tsk-seed-${i}`)}, ${goal}, ${sqlLiteral(title)}, 'pending', 2, ${sqlLiteral(stamp(i))}, ${sqlLiteral(stamp(i))});`);
        statements.push(`INSERT INTO artifacts (id, thread_id, goal_id, kind, title, location, producer, status, summary, created_at) VALUES (${sqlLiteral(`art-seed-${i}`)}, ${sqlLiteral(threadId)}, ${goal}, 'file', ${sqlLiteral(`seed-art-${String(i).padStart(3, "0")}`)}, ${sqlLiteral(`/tmp/seed-art-${i}.txt`)}, 'boss', 'produced', '', ${sqlLiteral(stamp(i))});`);
      }
      for (let i = 0; i < 255; i += 1) {
        const title = i === 210 ? "rare-inbox-needle-210" : `seed-inbox-${String(i).padStart(3, "0")}`;
        const parts = JSON.stringify([{ kind: "text", text: title }]);
        statements.push(`INSERT INTO inbox_items (id, source_extension_id, title, parts_json, snapshot_status, status, created_at, updated_at) VALUES (${sqlLiteral(`inb-seed-${i}`)}, 'manual', ${sqlLiteral(title)}, ${sqlLiteral(parts)}, 'none', 'unread', ${sqlLiteral(stamp(i))}, ${sqlLiteral(stamp(i))});`);
      }
      for (let offset = 0; offset < statements.length; offset += 120) {
        await db.executeMultiple(statements.slice(offset, offset + 120).join("\n"));
      }
    } finally {
      db.close();
    }

    // Let earlier notices clear so bottom-right toasts do not cover the load-more controls.
    await w.waitUntilGone({ css: "[data-sonner-toast]" }, 20_000);
    await w.clickWhenVisible({ name: "返回", role: "button" });
    // Goal page shows real totals and its "view all" carries the goal filter into the server-backed library.
    await w.clickWhenVisible({ nameContains: "目标与定时任务", role: "button" });
    await w.waitForText("数据量验收目标", 10_000);
    await w.waitForText("关联任务（进行中 120 / 共 120 条）", 10_000);
    await w.waitForText("交付产物（共 120 条）", 10_000);
    await w.clickWhenVisible({ role: "button", name: "在任务工作台管理", within: { css: '[data-resource-ref="goal:goal-seed-ui"]' } });
    await w.waitForText("仅看目标：", 10_000);
    // The library states its totals as two counts (a sentence until the page shells were unified on
    // 2026-12-17); both are read, so a filter that reached one tab but not the other is still caught.
    await w.waitForText("已加载 50 条 / 共 120 条", 10_000);
    await w.clickWhenVisible({ role: "tab", name: "产物" });
    await w.waitForText("已加载 50 条 / 共 120 条", 10_000);
    await w.clickWhenVisible({ role: "tab", name: "列表" });
    await w.clickWhenVisible({ name: "清除目标筛选" });
    await w.waitForText("已加载 50 条 / 共 301 条", 10_000);
    await w.fill({ role: "textbox", name: "搜索任务" }, "seed-task-299");
    await w.waitForText("seed-task-299", 5_000);
    await w.waitFor({ role: "button", name: "查看任务 seed-task-299" }, 5_000);
    await w.waitUntil("!document.body.innerText.includes('seed-task-298')", 5_000);
    await w.fill({ role: "textbox", name: "搜索任务" }, "");
    await w.waitForText("已加载 50 条 / 共 301 条", 5_000);
    await w.waitUntilGone({ css: "[data-sonner-toast]" }, 15_000);
    await w.clickWhenVisible({ name: "加载更多任务" });
    await w.waitForText("已加载 100 条 / 共 301 条", 5_000);
    await w.clickWhenVisible({ role: "tab", name: "产物" });
    await w.waitForText("seed-art-300", 5_000);
    await w.clickWhenVisible({ name: "加载更多产物" });
    await w.waitForText("已加载 100 条 / 共 301 条", 5_000);
    await w.screenshot("b1-library-pagination");

    await w.clickWhenVisible({ nameContains: "收件箱", role: "button" });
    await w.waitForText("未读 (255)", 10_000);
    await w.waitForText("已加载 50 条 / 共 255 条", 5_000);
    await w.clickWhenVisible({ name: "加载更多（还有 205 条）" });
    await w.waitForText("已加载 100 条 / 共 255 条", 5_000);
    await w.fill({ role: "textbox", name: "搜索收件箱" }, "rare-inbox-needle-210");
    await w.waitForText("rare-inbox-needle-210", 5_000);
    await w.waitForText("未读 (1)", 5_000);
    await w.fill({ role: "textbox", name: "搜索收件箱" }, "");
    await w.waitForText("未读 (255)", 10_000);
    await w.screenshot("b1-inbox-pagination");
    expect(w.errors()).toEqual([]);
  });
});

describe("应用 B1：设置读取失败不伪装空、可重试、外发核验与历史完整", () => {
  let app: LaunchedApp;
  let w: AppWindow;
  let dirs: AppDirs;

  beforeAll(async () => {
    dirs = makeDirs();
    app = await launchApp({
      dirs,
      env: {
        JINN_TEST_FAIL_IPC: "jinn:settings:listExtensionConfigs:1,jinn:settings:listMcpServers:1,jinn:settings:pageActionAudits:1",
      },
    });
    w = app.window;
    const db = createClient({ url: `file:${sqlitePath(dirs)}` });
    try {
      const statements: string[] = [];
      for (let i = 0; i < 55; i += 1) {
        const created = new Date(Date.UTC(2026, 1, 1, 0, 0, i)).toISOString();
        statements.push(`INSERT INTO action_audit (id, idempotency_key, approval_id, thread_id, tool_name, target_summary, status, created_at) VALUES (${sqlLiteral(`aud-ui-ok-${i}`)}, ${sqlLiteral(`key-ui-ok-${i}`)}, NULL, 'thr-ui', 'ext_send', '已提交动作 ${i}', 'committed', ${sqlLiteral(created)});`);
      }
      statements.push(`INSERT INTO action_audit (id, idempotency_key, approval_id, thread_id, tool_name, target_summary, status, external_receipt_json, created_at) VALUES ('aud-ui-unknown', 'key-ui-unknown', NULL, 'thr-ui', 'bash', '旧的外发命令', 'unknown', '{"phase":"reconciled"}', '2025-01-01T00:00:00.000Z');`);
      await db.executeMultiple(statements.join("\n"));
    } finally {
      db.close();
    }
    await app.bridge(`inbox.capture({ title: "故障期间的条目", parts: [{ kind: "text", text: "内容仍在" }] })`);
  }, 120_000);

  afterAll(async () => {
    await finish(app);
  });

  test("C18/C19/C20/C12：扩展配置/MCP/收件箱来源/外发记录读取失败保留旧态并可重试；外发核验写入独立结论且历史可分页", async () => {
    await w.clickWhenVisible(settingsButton);
    await w.waitForText("模型、能力与数据", 10_000);

    await w.clickWhenVisible({ role: "button", name: "插件" });
    await w.waitForText("读取扩展配置面板失败", 10_000);
    expect(await w.text()).not.toContain("没有可列出的扩展");
    await w.clickWhenVisible({ name: "重试" });
    await w.waitForText("重新加载插件", 10_000);
    await w.waitUntilGone({ role: "alert" }, 5_000);

    await w.clickWhenVisible({ role: "button", name: "MCP 服务" });
    await w.waitForText("读取 MCP 服务配置失败", 10_000);
    expect(await w.text()).not.toContain("还没有添加 MCP 服务");
    await w.screenshot("b1-settings-mcp-failure");
    await w.clickWhenVisible({ name: "重试" });
    await w.waitForText("已添加的服务（", 10_000);
    await w.waitUntilGone({ role: "alert" }, 5_000);

    await w.clickWhenVisible({ role: "button", name: "运行统计" });
    await w.waitForText("累计执行次数", 10_000);
    await w.waitForText("读取外发记录失败", 10_000);
    await w.screenshot("b1-telemetry-audit-failure");
    await w.clickWhenVisible({ name: "重试" });
    await w.waitForText("结果待核验", 10_000);
    await w.clickWhenVisible({ name: "核验…" });
    await w.waitForText("核验外发结果", 5_000);
    await w.clickWhenVisible({ name: "核验结论" });
    await w.clickWhenVisible({ role: "option", nameContains: "确认未执行" });
    await w.fill({ css: "#audit-evidence" }, "目标平台没有发送记录");
    await w.clickWhenVisible({ name: "保存核验结果" });
    await w.waitUntilGone({ role: "dialog" }, 5_000);
    await w.waitForText("已核验：确认未执行", 10_000);
    await w.screenshot("b1-audit-verified");
    const audits = await app.bridge<{ items: Array<{ id: string; status: string; verification: { outcome: string; evidence: string } | null }> }>(
      'settings.pageActionAudits({ filter: "all", limit: 100 })',
    );
    const row = audits.items.find((item) => item.id === "aud-ui-unknown");
    expect(row?.status).toBe("unknown");
    expect(row?.verification).toMatchObject({ outcome: "confirmed_not_executed", evidence: "目标平台没有发送记录" });
    expect(await app.bridge<number>("settings.countUnresolvedActionAudits()")).toBe(0);

    await w.clickWhenVisible({ role: "button", name: "全部历史" });
    await w.waitForText("已加载 20 条 / 共 56 条", 10_000);
    await w.waitUntilGone({ css: "[data-sonner-toast]" }, 15_000);
    await w.clickWhenVisible({ name: "加载更多" });
    await w.waitForText("已加载 40 条 / 共 56 条", 10_000);

    if (await w.exists({ role: "button", name: "返回" })) {
      await w.clickWhenVisible({ role: "button", name: "返回" });
    }
    expect(w.errors()).toEqual([]);
  });
});

describe("应用 B1：收件箱来源读取失败单独显示并可重试，条目不消失", () => {
  let app: LaunchedApp;
  let w: AppWindow;

  beforeAll(async () => {
    app = await launchApp({ env: { JINN_TEST_FAIL_IPC: "jinn:inbox:listSources:1" } });
    w = app.window;
    await app.bridge(`inbox.capture({ title: "故障期间的条目", parts: [{ kind: "text", text: "内容仍在" }] })`);
  }, 120_000);

  afterAll(async () => {
    await finish(app);
  });

  test("C12：来源列表读取失败不伪装成没有来源，重试后恢复且条目一直可见", async () => {
    await w.clickWhenVisible({ nameContains: "收件箱", role: "button" });
    await w.waitForText("故障期间的条目", 10_000);
    await w.waitForText("读取收件箱来源失败", 10_000);
    expect(await w.exists({ text: "还没有可见的来源渠道。" })).toBe(false);
    await w.screenshot("b1-inbox-source-failure");
    await w.clickWhenVisible({ name: "重试" });
    await w.waitUntilGone({ role: "alert" }, 5_000);
    await w.waitForText("还没有可见的来源渠道。", 5_000);
    await w.waitForText("故障期间的条目", 5_000);
    expect(w.errors()).toEqual([]);
  });
});

describe("应用 B1：可恢复备份在真实重启前暂存并在启动时切换，保留原状回退备份", () => {
  let app: LaunchedApp;
  let dirs: AppDirs;

  beforeAll(async () => {
    dirs = makeDirs();
    app = await launchApp({ dirs });
  }, 120_000);

  afterAll(async () => {
    await finish(app);
  });

  test("C21：导出→修改→准备恢复→重启→数据与数据库恢复，回退备份可检查", async () => {
    const w = app.window;
    const archivePath = join(app.dirs.root, "restore-roundtrip.jinnbackup");
    await app.bridge('memory.saveMain("# BACKUP-MARKER-ONLY\\n\\n这条记忆应该被恢复回来。\\n")');
    const summary = await app.bridge<{ path: string; files: number; databaseVersion: number }>(
      `settings.exportBackupArchive(${JSON.stringify(archivePath)})`,
    );
    expect(summary.files).toBeGreaterThan(3);
    expect(existsSync(archivePath)).toBe(true);
    expect(existsSync(join(archivePath, "manifest.json"))).toBe(true);

    await app.bridge('memory.saveMain("# MUTATED-AFTER-ARCHIVE\\n")');
    const prepared = await app.bridge<{ ok: boolean; rollbackArchivePath: string | null }>(
      `settings.prepareBackupRestore(${JSON.stringify(archivePath)})`,
    );
    expect(prepared.ok).toBe(true);
    expect(prepared.rollbackArchivePath).toBeTruthy();
    const statusBefore = await app.bridge<{ pending: unknown }>("settings.getBackupRestoreStatus()");
    expect(statusBefore.pending).not.toBeNull();

    await w.clickWhenVisible(settingsButton);
    await w.waitForText("模型、能力与数据", 10_000);
    await w.clickWhenVisible({ role: "button", name: "备份" });
    await w.waitForText("有 1 份备份等待重启后恢复", 10_000);
    await w.screenshot("b1-backup-pending-restart");

    const model = app.model;
    await app.close();
    app = await launchApp({ dirs, model });
    const w2 = app.window;
    await sleep(1_500);
    const memory = await app.bridge<{ content: string }>("memory.view()");
    expect(memory.content).toContain("BACKUP-MARKER-ONLY");
    expect(memory.content).not.toContain("MUTATED-AFTER-ARCHIVE");
    const statusAfter = await app.bridge<{
      pending: unknown;
      lastResult: { ok: boolean; rollbackArchivePath: string | null } | null;
    }>("settings.getBackupRestoreStatus()");
    expect(statusAfter.pending).toBeNull();
    expect(statusAfter.lastResult?.ok).toBe(true);
    const rollbackPath = statusAfter.lastResult?.rollbackArchivePath;
    expect(rollbackPath).toBeTruthy();
    expect(existsSync(rollbackPath!)).toBe(true);
    const rollbackInspect = await app.bridge<{ ok: boolean }>(
      `settings.inspectBackupArchive(${JSON.stringify(rollbackPath)})`,
    );
    expect(rollbackInspect.ok).toBe(true);

    await w2.clickWhenVisible(settingsButton);
    await w2.waitForText("模型、能力与数据", 10_000);
    await w2.clickWhenVisible({ role: "button", name: "备份" });
    await w2.waitForText("上次恢复已应用", 10_000);
    await w2.screenshot("b1-backup-restored-after-restart");
    expect(w2.errors()).toEqual([]);
  });
});

describe("应用 B1：原生 WebContentsView 前的通用弹层保护（C22）", () => {
  let app: LaunchedApp;
  let site: Site;
  let dirs: AppDirs;

  beforeAll(async () => {
    site = new Site();
    await site.listen();
    dirs = makeDirs();
    app = await launchApp({ dirs, env: { JINN_BROWSER_RUNTIME: "electron-legacy" } });
    await addCustomProviderThroughSettings(app.window, app.model.url ?? "");
    await bindWorkspace(app.window, app.bridge, app.dirs.workspace);
    app.model.clear();
    await app.bridge("browser.openTab('tab-overlay', 'default', " + JSON.stringify(site.url("/green.html")) + ")");
    for (let attempt = 0; attempt < 150 && (await app.pageShowing("/green.html")) === null; attempt += 1) {
      await sleep(100);
    }
    if ((await app.pageShowing("/green.html")) === null) throw new Error("built-in browser page never appeared");
    await app.window.clickWhenVisible({ name: "打开工作台" });
    await app.window.clickWhenVisible({ role: "tab", nameContains: "绿页" });
    await app.window.waitUntil("document.querySelector('[data-browser-viewport=\"native\"]') !== null", 10_000);
  }, 120_000);

  afterAll(async () => {
    await finish(app);
    await site?.close();
  });

  test("审批模式菜单与模型选择弹层接入 Overlay Guard，原生视图收起为快照，关闭后恢复", async () => {
    const w = app.window;
    const frozen = "document.querySelector('[data-browser-viewport=\"native\"] img[src^=\"data:image/\"]') !== null || document.body.innerText.includes('网页暂时收起')";
    await w.waitUntil(`!(${frozen})`, 5_000);
    await w.clickWhenVisible({ nameContains: "权限模式：" });
    await w.waitUntil(frozen, 5_000);
    await w.screenshot("b1-overlay-guard-permission-menu");
    expect(await w.exists({ name: "全机普通文件", role: "menuitemradio" })).toBe(false);
    await w.clickWhenVisible({ name: "高级权限设置", role: "button" });
    await w.clickWhenVisible({ name: "全机普通文件", role: "menuitemradio" });
    await w.waitForText("确认全机文件授权", 5_000);
    const before = await app.bridge<{ fileWriteAccess?: { mode: string } }>("approvals.getPermissionPolicy()");
    expect(before.fileWriteAccess?.mode).toBe("context");
    await w.clickWhenVisible({ name: "确认全机文件授权" });
    for (let i = 0; i < 30; i++) {
      const current = await app.bridge<{ fileWriteAccess?: { mode: string } }>("approvals.getPermissionPolicy()");
      if (current.fileWriteAccess?.mode === "full") break;
      await sleep(100);
    }
    expect((await app.bridge<{ fileWriteAccess?: { mode: string } }>("approvals.getPermissionPolicy()")).fileWriteAccess?.mode).toBe("full");
    await w.screenshot("b1-full-file-access");
    await w.clickWhenVisible({ name: "指定目录", role: "menuitemradio" });
    await w.waitForText("未授权持久目录", 5_000);
    expect((await app.bridge<{ fileWriteAccess?: { mode: string; roots?: string[] } }>("approvals.getPermissionPolicy()")).fileWriteAccess).toEqual({ mode: "directories", roots: [] });
    await w.clickWhenVisible({ name: "兼容现有项目授权", role: "menuitemradio" });
    await w.waitUntil('!document.body.innerText.includes("未授权持久目录")', 5_000);

    await w.clickWhenVisible({ name: "高级权限设置", role: "button" });
    const threads = await app.bridge<Array<{ id: string }>>("chat.listThreads()");
    const threadId = threads[0]!.id;
    await w.clickWhenVisible({ nameContains: "完全访问 · Full Access", role: "menuitemradio" });
    await w.waitForText("确认完全访问", 5_000);
    expect((await app.bridge<{ localExecution?: string }>("approvals.getPermissionPolicy()")).localExecution).not.toBe("full");
    await w.clickWhenVisible({ name: "确认完全访问" });
    await w.waitForText("完全访问", 5_000);
    expect(await app.bridge(`approvals.getConversationPermission(${JSON.stringify(threadId)})`)).toMatchObject({ preset: "full", policy: { mode: "skip", localExecution: "full" } });
    expect(await app.bridge("approvals.getPermissionPolicy()")).toMatchObject({ localExecution: "sandboxed" });
    await w.clickWhenVisible({ nameContains: "权限模式：完全访问" });
    await w.clickWhenVisible({ nameContains: "默认权限", role: "menuitemradio" });
    await w.waitForText("默认权限", 5_000);
    expect(await app.bridge(`approvals.getConversationPermission(${JSON.stringify(threadId)})`)).toMatchObject({ preset: "default", policy: { mode: "auto", localExecution: "sandboxed" } });

    await w.press("Escape");
    await w.waitUntil(`!(${frozen})`, 5_000);

    // The model picker portal is guarded too (it previously had no registration).
    const modelTrigger = await w.exists({ name: "选择模型" }) || await w.exists({ nameContains: "模型" });
    if (modelTrigger) {
      await w.clickWhenVisible({ role: "button", nameContains: "选择模型" });
      await w.waitUntil(frozen, 5_000);
      await w.screenshot("b1-overlay-guard-model-picker");
      await w.press("Escape");
      await w.waitUntil(`!(${frozen})`, 5_000);
    } else {
      await w.clickWhenVisible({ role: "button", nameContains: "Jinn" });
      await w.waitUntil(frozen, 5_000);
      await w.press("Escape");
      await w.waitUntil(`!(${frozen})`, 5_000);
    }
    expect(w.errors()).toEqual([]);
  });
});
