import { returnToCurrentConversation } from "./harness/flows";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { addCustomProviderThroughSettings, currentThread, type Bridge } from "./harness/flows";
import { finish, launchApp, makeDirs, type AppDirs, type LaunchedApp } from "./harness/launchApp";
import type { AppWindow } from "./harness/ui";

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

interface LayoutReport {
  readonly title: string | null;
  readonly width: number;
  readonly documentOverflow: number;
  readonly clippedControls: string[];
  readonly clippedRows: string[];
  readonly visibleControls: number;
}

const LAYOUT_REPORT = `(() => {
  const width = window.innerWidth;
  const shown = (el) => {
    const rect = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
  };
  const fits = (rect) => rect.left >= -1 && rect.right <= width + 1;
  const nameOf = (el) => (el.getAttribute('aria-label') || el.innerText || el.textContent || el.getAttribute('placeholder') || el.tagName).replace(/\\s+/g, ' ').trim().slice(0, 60);
  const controls = Array.from(document.querySelectorAll('button,input,textarea,select,[role="switch"],[role="tab"],[role="radio"],[role="menuitem"]')).filter(shown);
  // Rows inside a horizontal scroller are reachable by scrolling that region; the window must not overflow.
  const rows = Array.from(document.querySelectorAll('[data-resource-ref],[data-light-app-id],[data-telemetry-run],[data-extension-name]')).filter(shown).filter((el) => !el.closest('[data-horizontal-scroll]'));
  return {
    title: document.querySelector('h1')?.textContent?.trim() ?? null,
    width,
    documentOverflow: document.documentElement.scrollWidth - width,
    clippedControls: controls.filter((el) => !fits(el.getBoundingClientRect())).map(nameOf),
    clippedRows: rows.filter((el) => !fits(el.getBoundingClientRect())).map(nameOf),
    visibleControls: controls.length,
  };
})()`;

function writeLightApp(root: string, folder: string, manifest: unknown, files: Readonly<Record<string, string>> = {}): void {
  const dirPath = join(root, folder);
  mkdirSync(dirPath, { recursive: true });
  writeFileSync(join(dirPath, "app.json"), JSON.stringify(manifest));
  for (const [name, content] of Object.entries(files)) {
    const target = join(dirPath, name);
    mkdirSync(join(target, ".."), { recursive: true });
    writeFileSync(target, content);
  }
}

const LONG_GOAL = "矩阵验收目标：在 960 窄窗口和 1280 窗口、深浅两色下完整阅读所有页面与设置分区";
const LONG_TASK = "矩阵验收任务：确认长标题、完整工作定义、验收标准和关联入口都没有被截断或藏起来";
const LONG_INBOX = "矩阵里很长很长很长的一条收件箱标题，用来确认窄窗口下列表行不会把操作挤出窗口之外";

describe("应用：B4 产品验收门（运行统计分页、全页面双主题窗口矩阵、持久化与故障恢复）", () => {
  let app: LaunchedApp;
  let bridge: Bridge;
  let dirs: AppDirs;
  let goalId = "";
  let taskTitle = "";
  const w = (): AppWindow => app.window;

  const toPrimary = async (label: string): Promise<void> => {
    if (await w().exists({ role: "button", name: "返回" })) await w().clickWhenVisible({ role: "button", name: "返回" });
    // The inbox button carries its unread count in the accessible name.
    if (label === "对话") await returnToCurrentConversation(w());
    else if (label === "收件箱") await w().clickWhenVisible({ role: "button", nameContains: label });
    else await w().clickWhenVisible({ role: "button", name: label });
  };
  const toSettings = async (): Promise<void> => {
    if (!(await w().exists({ role: "button", name: "返回" }))) await w().clickWhenVisible({ name: "设置" });
    await w().waitForText("模型、能力与数据", 10_000);
  };
  const toSettingsSection = async (label: string, title: string): Promise<void> => {
    await toSettings();
    await w().clickWhenVisible({ role: "button", name: label });
    await w().waitForText(title, 10_000);
  };
  const expectLayout = async (surface: string, theme: string, size: string): Promise<void> => {
    await sleep(250);
    const report = await w().page.evaluate<LayoutReport>(LAYOUT_REPORT);
    expect(report.documentOverflow, `${surface} ${theme} ${size}: window`).toBeLessThanOrEqual(1);
    expect(report.clippedControls, `${surface} ${theme} ${size}: controls`).toEqual([]);
    expect(report.clippedRows, `${surface} ${theme} ${size}: rows`).toEqual([]);
    expect(report.visibleControls, `${surface} ${theme} ${size}: content is present`).toBeGreaterThan(0);
    await w().screenshot(`b4-${surface}-${theme}-${size}`);
  };
  const waitRunCount = async (loaded: number, total: number): Promise<void> => {
    await w().waitForText(`已加载 ${loaded} / 共 ${total} 次运行`, 15_000);
  };

  beforeAll(async () => {
    dirs = makeDirs();
    writeLightApp(
      join(dirs.jinnHome, "apps"),
      "matrix-app",
      { schemaVersion: 1, id: "matrix-app", name: "矩阵轻应用", description: "矩阵验收的合成静态应用", kind: "static", entry: "index.html" },
      { "index.html": "<!doctype html><html><head><title>矩阵轻应用</title></head><body><h1>矩阵轻应用</h1><p>MATRIX_APP</p></body></html>" },
    );
    app = await launchApp({ dirs });
    bridge = app.bridge;
    await addCustomProviderThroughSettings(w(), app.model.url ?? "");
    const thread = await currentThread(bridge);

    // Real domain rows so every page has something to read: a goal, its task, an inbox item and one note.
    const goal = await bridge<{ id: string }>(`goals.upsertGoal(${JSON.stringify({
      title: LONG_GOAL,
      objective: "所有页面的主要内容在两种窗口宽度与主题下都能完整读到。",
      successCriteria: "不溢出、不截断、设置分区可达。",
      boundaries: "不改真实用户数据与商业资产。",
      stage: "验收中",
      status: "active",
      threadId: thread.id,
    })})`);
    goalId = goal.id;
    const rhythm = await bridge<{ id: string }>(`goals.upsertRhythm(${JSON.stringify({
      title: "矩阵定时任务：长名称与超长路径的关联会话必须在窗口内",
      cronExpr: "30 8 * * *",
      prompt: "长执行说明".repeat(30),
      goalId: goal.id,
      enabled: false,
    })})`);

    const task = await bridge<{ id: string; title: string }>(
      `goals.upsertTask(${JSON.stringify({
        goalId: goal.id,
        title: LONG_TASK,
        description: "逐页检查主要操作、列表行、详情入口与长文本。",
        boundaries: "只读运行记录，不触发外发。",
        acceptanceCriteria: "960 与 1280、深色与浅色下无横向溢出，详情可打开并可用键盘关闭。",
        progressSummary: "页面与数据已准备。",
        status: "pending",
        priority: 2,
        threadId: thread.id,
      })})`,
    );
    taskTitle = task.title;
    await bridge(`inbox.capture(${JSON.stringify({ title: LONG_INBOX, parts: [{ kind: "text", text: "矩阵正文。" }] })})`);
    await bridge(
      `memory.saveMain(${JSON.stringify("<!-- jinn:managed:start -->\n## 矩阵\n- 运行统计、页面与设置都要按真实数据验收\n<!-- jinn:managed:end -->")})`,
    );
    await bridge(`memory.writeTopicNote("matrix-b4", "# 矩阵笔记\\n\\n用于 960 与 1280 的阅读检查。")`);

    // Telemetry history: 62 real rows, including failures, blocked calls and a priced-unknown run.
    const db = createClient({ url: `file:${join(dirs.userData, "jinn-v2.sqlite")}` });
    try {
      await db.execute({ sql: "UPDATE rhythms SET last_thread_id=?, last_error=?, consecutive_failures=1 WHERE id=?", args: [thread.id, "路径问题：/" + "long-directory-name/".repeat(25), rhythm.id] });
      await db.execute({ sql: "UPDATE threads SET title=? WHERE id=?", args: ["很长的关联对话名称".repeat(18), thread.id] });
      await db.execute("DELETE FROM run_telemetry");
      for (let index = 0; index < 61; index += 1) {
        const failed = index % 4 === 0;
        const blocked = index % 3 === 0 ? 2 : 0;
        await db.execute({
          sql: `INSERT INTO run_telemetry
            (id, thread_id, partner_id, trigger_source, model_id, start_context_tokens, total_input_tokens,
             total_output_tokens, tool_calls, tool_errors, blocked_tool_calls, rejected_tool_calls,
             error_breakdown_json, browser_json, status, duration_ms, created_at, cost_usd)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          args: [
            `tel-b4-${String(index).padStart(3, "0")}`,
            thread.id,
            "boss",
            index % 10 === 0 ? "partner_job" : "user",
            "acceptance/b4-model",
            index,
            100,
            50,
            3,
            failed ? 1 : 0,
            blocked,
            blocked,
            "{}",
            "{}",
            failed ? "failed" : "completed",
            index * 10,
            new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
            index % 5 === 0 ? 0.01 : 0.02,
          ],
        });
      }
      await db.execute({
        sql: `INSERT INTO run_telemetry
          (id, thread_id, partner_id, trigger_source, model_id, start_context_tokens, total_input_tokens,
           total_output_tokens, tool_calls, tool_errors, blocked_tool_calls, rejected_tool_calls,
           error_breakdown_json, browser_json, status, duration_ms, created_at, cost_usd)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        args: [
          "tel-b4-cost",
          thread.id,
          "boss",
          "user",
          "acceptance/b4-model",
          10,
          100,
          50,
          1,
          0,
          0,
          0,
          "{}",
          "{}",
          "completed",
          900,
          "2026-02-01T00:00:00.000Z",
          0,
        ],
      });
    } finally {
      db.close();
    }
  }, 150_000);

  afterAll(async () => {
    await finish(app);
  });

  test("V19 运行统计：真实耗时/错误/阻塞/未知价格、服务端筛选与完整历史分页", async () => {
    await toSettingsSection("运行统计", "运行统计");
    await w().waitForText("最近的运行", 10_000);
    await waitRunCount(20, 62);
    expect(await w().text()).toContain("被阻止 42 次 · 你拒绝 42 次");
    expect(await w().text()).toContain("价格未知");
    expect(await w().count({ css: "[data-telemetry-run]" })).toBe(20);
    await w().screenshot("b4-telemetry-all-page-1");

    await w().clickWhenVisible({ role: "button", name: "失败" });
    await waitRunCount(16, 16);
    expect(await w().count({ css: "[data-telemetry-run]" })).toBe(16);
    const failedRows = await w().page.evaluate<string[]>(
      "Array.from(document.querySelectorAll('[data-telemetry-run]')).map((row) => row.textContent || '')",
    );
    expect(failedRows.every((text) => text.includes("失败"))).toBe(true);
    await w().screenshot("b4-telemetry-failed");

    await w().clickWhenVisible({ role: "button", name: "有被阻止的调用" });
    await w().waitForText("已加载 20 / 共 21 次运行", 15_000);
    const blockedRows = await w().page.evaluate<string[]>(
      "Array.from(document.querySelectorAll('[data-telemetry-run]')).map((row) => row.textContent || '')",
    );
    expect(blockedRows.every((text) => text.includes("阻止 2 · 拒绝 2"))).toBe(true);
    await w().clickWhenVisible({ role: "button", name: "加载更早的运行" });
    await waitRunCount(21, 21);
    await w().screenshot("b4-telemetry-blocked");

    await w().clickWhenVisible({ role: "button", name: "全部" });
    await waitRunCount(20, 62);
    for (const loaded of [40, 60, 62]) {
      await w().clickWhenVisible({ role: "button", name: "加载更早的运行" });
      await waitRunCount(loaded, 62);
    }
    expect(await w().count({ css: "[data-telemetry-run]" })).toBe(62);
    expect(await w().exists({ role: "button", name: "加载更早的运行" })).toBe(false);
    await w().screenshot("b4-telemetry-complete-history");
    expect(w().errors()).toEqual([]);
  });

  test("V20 全一级页与全部设置分区：960×640 / 1280×800、深色 / 浅色、长文本、详情键盘关闭与焦点返回", async () => {
    const sizes = [
      ["1280x800", 1280, 800],
      ["960x640", 960, 640],
    ] as const;
    for (const theme of ["dark", "light"] as const) {
      await toSettingsSection("外观与目录", "外观与目录");
      await w().clickWhenVisible({ role: "radio", name: theme === "dark" ? "深色" : "浅色" });
      await w().waitUntil(`document.documentElement.dataset.theme === ${JSON.stringify(theme)}`, 5_000);

      for (const [size, width, height] of sizes) {
        await w().page.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 0, mobile: false });
        await sleep(300);

        await toPrimary("对话");
        await w().waitUntil("Boolean(document.querySelector('textarea'))", 10_000);
        await expectLayout("chat", theme, size);

        await toPrimary("收件箱");
        await w().waitForText(LONG_INBOX, 10_000);
        await expectLayout("inbox", theme, size);

        await toPrimary("目标与定时任务");
        await w().waitForText(LONG_GOAL, 10_000);
        await expectLayout("goals", theme, size);
        const rhythmOverflow = await w().page.evaluate<string[]>(`(() => {
          const cards = Array.from(document.querySelectorAll('[data-resource-ref^="rhythm:"]')).filter(el => el.tagName === 'DIV' && el.querySelector('button'));
          if (!cards.length) return ['no rendered schedule card'];
          return cards.flatMap(card => {
            const bounds = card.getBoundingClientRect();
            return Array.from(card.querySelectorAll('button,[role="switch"]')).filter(el => {
              const rect = el.getBoundingClientRect();
              return rect.width > 0 && (rect.left < bounds.left - 1 || rect.right > bounds.right + 1);
            }).map(el => el.getAttribute('aria-label') || el.textContent || 'overflow');
          });
        })()`);
        expect(rhythmOverflow, `schedule card boundaries ${theme} ${size}`).toEqual([]);
        const goalCard = { css: `[data-resource-ref="goal:${goalId}"]` };
        const taskRow = { role: "button", name: `查看任务 ${taskTitle}`, within: goalCard };
        if (!(await w().exists(taskRow))) {
          await w().clickWhenVisible({ role: "button", nameContains: "关联任务", within: goalCard });
        }
        // Reach it the way a keyboard user does: the row control holds focus when the dialog opens.
        await w().page.evaluate(`Array.from(document.querySelectorAll('button')).find((button) => button.getAttribute('aria-label') === ${JSON.stringify(`查看任务 ${taskTitle}`)})?.focus()`);
        await w().clickWhenVisible(taskRow);
        await w().waitForText("工作定义", 10_000);
        const dialogReport = await w().page.evaluate<{ left: number; right: number; top: number; bottom: number }>(`(() => {
          const dialog = document.querySelector('[role="dialog"]');
          if (!dialog) throw new Error('no dialog');
          const rect = dialog.getBoundingClientRect();
          return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom };
        })()`);
        expect(dialogReport.left).toBeGreaterThanOrEqual(0);
        expect(dialogReport.right).toBeLessThanOrEqual(width + 1);
        expect(dialogReport.top).toBeGreaterThanOrEqual(0);
        expect(dialogReport.bottom).toBeLessThanOrEqual(height + 1);
        await expectLayout("task-detail", theme, size);
        await w().press("Escape");
        await w().waitUntilGone({ role: "dialog" }, 5_000);
        await w().waitUntil(
          `document.activeElement?.getAttribute('aria-label') === ${JSON.stringify(`查看任务 ${taskTitle}`)}`,
          5_000,
        );
        expect(
          await w().page.evaluate<string>("document.activeElement?.getAttribute('aria-label') ?? ''"),
        ).toBe(`查看任务 ${taskTitle}`);

        await toPrimary("伙伴");
        await w().waitFor({ css: "h1" }, 10_000);
        expect(await w().page.evaluate<string>("document.querySelector('h1')?.textContent ?? ''")).toBe("伙伴");
        await expectLayout("partners", theme, size);

        await toPrimary("记忆");
        await w().waitForText("长期记忆", 10_000);
        await expectLayout("memory", theme, size);
        await w().clickWhenVisible({ role: "tab", nameContains: "主题笔记" });
        await w().waitForText("matrix-b4", 10_000);
        await expectLayout("notes", theme, size);

        await toPrimary("轻应用");
        await w().waitForText("矩阵轻应用", 10_000);
        await expectLayout("apps", theme, size);

        await w().clickWhenVisible({ name: "任务与产物" });
        await w().waitForText("任务与产物", 10_000);
        await w().waitForText(taskTitle, 10_000);
        await expectLayout("resources", theme, size);

        for (const [label, title] of [
          ["模型服务", "模型服务"],
          ["外观与目录", "外观与目录"],
          ["技能", "技能"],
          ["插件", "插件"],
          ["MCP 服务", "MCP 服务"],
          ["浏览器身份", "浏览器身份"],
          ["运行统计", "运行统计"],
          ["备份", "备份"],
        ] as const) {
          await toSettingsSection(label, title);
          await expectLayout(`settings-${label}`, theme, size);
        }
      }
      await w().page.send("Emulation.clearDeviceMetricsOverride", {});
    }
    expect(w().errors()).toEqual([]);
  });

  test("V19/V20 主题重启持久化；运行记录读取失败保留页面并重试恢复", async () => {
    await toSettingsSection("外观与目录", "外观与目录");
    await w().clickWhenVisible({ role: "radio", name: "深色" });
    await w().waitUntil("document.documentElement.dataset.theme === 'dark'", 5_000);
    expect((await bridge<{ theme?: string }>("settings.getConfig()")).theme).toBe("dark");

    const model = app.model;
    await app.close();
    app = await launchApp({ dirs, model, env: { JINN_TEST_FAIL_IPC: "jinn:settings:pageRunTelemetry:1" } });
    bridge = app.bridge;
    await w().waitUntil("document.documentElement.dataset.theme === 'dark'", 20_000);

    await toSettingsSection("运行统计", "运行统计");
    await w().waitForText("读取运行记录失败", 15_000);
    expect(await w().exists({ role: "button", name: "重试", within: { role: "alert" } })).toBe(true);
    await w().screenshot("b4-telemetry-failure");
    await w().clickWhenVisible({ role: "button", name: "重试", within: { role: "alert" } });
    await waitRunCount(20, 62);
    expect(await w().exists({ role: "alert" })).toBe(false);
    await w().screenshot("b4-telemetry-recovered");
    expect(w().errors()).toEqual([]);
  });
});
