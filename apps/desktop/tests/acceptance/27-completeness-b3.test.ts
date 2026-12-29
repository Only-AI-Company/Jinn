import { returnToCurrentConversation, openNamedConversation } from "./harness/flows";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import type { ArtifactRecord, GoalRecord, PartnerConfig, TaskRecord } from "@shared/domain";
import type { LightAppView } from "@shared/lightApps";
import type { ArtifactDetailView, TaskDetailView } from "@shared/resourceIpc";
import { addCustomProviderThroughSettings, bindWorkspace, send, type Bridge } from "./harness/flows";
import { finish, launchApp, makeDirs, type AppDirs, type LaunchedApp } from "./harness/launchApp";
import type { ScriptedReply } from "./harness/scriptedModel";
import type { AppWindow, Locator } from "./harness/ui";

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const sqlLiteral = (value: string): string => `'${value.replaceAll("'", "''")}'`;

describe("应用 B3：Task/Artifact 跨天执行闭环、统一详情与真实关系（C07/C09/V08/V15）", () => {
  let app: LaunchedApp;
  let w: AppWindow;
  let bridge: Bridge;
  let dirs: AppDirs;
  let threadId = "";
  let taskId = "";
  const GOAL_ID = "goal-b3";
  const GOAL_TITLE = "跨天交付报告";
  const SECOND_GOAL_ID = "goal-b3-second";
  const SECOND_GOAL_TITLE = "第二跨天目标";
  const taskButton = (title: string): Locator => ({ role: "button", name: `查看任务 ${title}` });
  const artifactButton = (title: string): Locator => ({ role: "button", name: `查看产物 ${title}` });

  const reloadAndShowThread = async (target: AppWindow, title: string): Promise<void> => {
    await target.page.evaluate("window.__jinnReloadMarker = true; window.location.reload()");
    await target.waitUntil("!window.__jinnReloadMarker && typeof window.jinn === 'object' && Boolean(document.body) && document.querySelectorAll('button').length > 3", 30_000);
    await target.waitForText(title, 15_000);
  };

  const openGoalTask = async (title: string): Promise<void> => {
    await w.clickWhenVisible({ role: "button", name: "目标与定时任务" });
    const card = { css: `[data-resource-ref="goal:${GOAL_ID}"]` };
    const toggle = { role: "button", nameContains: "关联任务", within: card };
    await w.waitFor({ role: "button", nameContains: "共 2 条", within: card }, 10_000);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (await w.exists(taskButton(title))) break;
      const expandedAttr = await w.page.evaluate<string | null>(
        `document.querySelector('[data-resource-ref="goal:${GOAL_ID}"] button[aria-expanded]')?.getAttribute('aria-expanded') ?? null`,
      );
      if (expandedAttr === "false") {
        await w.clickWhenVisible(toggle);
        await w.waitUntil(
          `document.querySelector('[data-resource-ref="goal:${GOAL_ID}"] button[aria-expanded]')?.getAttribute('aria-expanded') === 'true'`,
          3_000,
        ).catch(() => undefined);
      } else {
        await sleep(200);
      }
    }
    await w.clickWhenVisible(taskButton(title));
  };

  const openThread = async (target: AppWindow, title: string): Promise<void> => {
    await openNamedConversation(target, bridge, title);
    await target.waitUntil("Boolean(document.querySelector('textarea'))", 10_000);
  };

  beforeAll(async () => {
    dirs = makeDirs();
    app = await launchApp({ dirs });
    w = app.window;
    bridge = app.bridge;
    await addCustomProviderThroughSettings(w, app.model.url ?? "");
    const bound = await bindWorkspace(w, bridge, dirs.workspace);
    threadId = bound.id;
    await bridge(`chat.updateThread(${JSON.stringify(threadId)}, { title: "B3任务主对话" })`);
    await reloadAndShowThread(w, "B3任务主对话");
    await bridge(
      `goals.upsertGoal({ id: ${JSON.stringify(GOAL_ID)}, title: ${JSON.stringify(GOAL_TITLE)}, objective: "用真实执行记录完成报告", successCriteria: "报告文件存在且包含三条证据", boundaries: "不改动线上配置", stage: "执行中", status: "active", threadId: ${JSON.stringify(threadId)}, workspacePath: ${JSON.stringify(dirs.workspace)} })`,
    );
    await bridge(
      `goals.upsertGoal({ id: ${JSON.stringify(SECOND_GOAL_ID)}, title: ${JSON.stringify(SECOND_GOAL_TITLE)}, objective: "另一个目标", successCriteria: "独立产物归属", boundaries: "无", stage: "启动中", status: "active", threadId: ${JSON.stringify(threadId)} })`,
    );
    app.model.clear();
  }, 120_000);

  afterAll(async () => {
    await finish(app);
  });

  test("C07/V08：真实 Agent 创建跨天任务 → 详情完整字段/子任务 → 等待/编辑 → 重启恢复 → Agent 续接完成 → 用户解除阻塞并确认完成", async () => {
    // Real agent writes the task contract + checkpoint through its task_update tool.
    app.model.enqueue({
      toolCalls: [
        [
          "b3-task-1",
          "task_update",
          {
            action: "upsert",
            goalId: GOAL_ID,
            title: "跨天交付验收报告",
            description: "整理本周真实运行证据并生成报告",
            boundaries: "不改动线上配置与真实客户数据",
            acceptanceCriteria: "b3-report.md 存在且包含三条证据",
            progressSummary: "已完成证据收集，等待客户确认结论",
            status: "waiting",
            blockedReason: "等待客户确认结论",
            nextAction: "客户确认后生成最终报告",
            priority: 1,
            dueAt: "2026-12-20",
          },
        ],
      ],
    } satisfies ScriptedReply);
    app.model.enqueue({ text: "跨天任务已经创建并记录了当前进度。" });
    await openThread(w, "B3任务主对话");
    await send(w, "请创建跨天任务并记录进度");
    await w.waitForText("跨天任务已经创建并记录了当前进度。", 30_000);
    await w.waitUntilGone({ name: "停止执行" }, 40_000);

    const page = await bridge<{ items: TaskRecord[]; total: number }>(`goals.pageTasks({ goalId: ${JSON.stringify(GOAL_ID)} })`);
    expect(page.total).toBe(1);
    const task = page.items[0]!;
    taskId = task.id;
    expect(task).toMatchObject({
      goalId: GOAL_ID,
      threadId,
      title: "跨天交付验收报告",
      description: "整理本周真实运行证据并生成报告",
      boundaries: "不改动线上配置与真实客户数据",
      acceptanceCriteria: "b3-report.md 存在且包含三条证据",
      progressSummary: "已完成证据收集，等待客户确认结论",
      status: "waiting",
      blockedReason: "等待客户确认结论",
      nextAction: "客户确认后生成最终报告",
      priority: 1,
      dueAt: "2026-12-20",
      completedBy: null,
    });

    await bridge(
      `goals.upsertTask({ goalId: ${JSON.stringify(GOAL_ID)}, parentTaskId: ${JSON.stringify(task.id)}, title: "校验报告附件", status: "pending", priority: 2 })`,
    );

    await openGoalTask("跨天交付验收报告");
    await w.waitForText("任务定义", 5_000);
    const initialDetail = await w.text();
    for (const expected of [
      "整理本周真实运行证据并生成报告",
      "不改动线上配置与真实客户数据",
      "b3-report.md 存在且包含三条证据",
      "已完成证据收集，等待客户确认结论",
      "等待客户确认结论",
      "客户确认后生成最终报告",
      "等待中",
      "子任务",
    ]) {
      expect(initialDetail, expected).toContain(expected);
    }
    expect(initialDetail).not.toContain("待完善契约");
    await w.waitForText(GOAL_TITLE, 5_000);
    await w.screenshot("b3-task-detail-full");

    // Child/parent navigation stays on the real relation records.
    await w.clickWhenVisible({ role: "button", name: "查看子任务 校验报告附件" });
    // 抽屉内的子任务详情异步聚合加载：「上级任务」出现即代表详情已就绪（等待本身即断言）。
    await w.waitForText("上级任务", 10_000);
    await w.clickWhenVisible({ role: "button", name: "查看父任务 跨天交付验收报告" });
    await w.waitForText("跨天交付验收报告", 5_000);
    // GoalsPage 使用统一的 SubTaskDrawer 承载任务详情；回到父任务后已在父任务详情中，直接继续操作。

    // Waiting -> continue -> inline edit description & priority (progressSummary/nextAction remain system-owned).
    await w.clickWhenVisible({ role: "button", name: "继续推进" });
    await w.waitForText("待开始", 5_000);
    expect((await bridge<TaskDetailView | null>(`resources.taskDetail(${JSON.stringify(task.id)})`))?.task.status).toBe("pending");
    await w.clickWhenVisible({ role: "button", name: "点击直接编辑任务说明" });
    await w.fill({ role: "textbox", name: "编辑任务说明" }, "第二阶段：证据已归档，准备生成最终报告");
    await w.clickWhenVisible({ role: "button", name: "保存" });
    await w.waitForText("说明已保存", 5_000);
    await w.waitForText("第二阶段：证据已归档，准备生成最终报告", 5_000);
    await w.clickWhenVisible({ role: "button", name: "P3 低优" });
    await w.waitForText("优先级已更新", 5_000);
    const edited = await bridge<TaskDetailView | null>(`resources.taskDetail(${JSON.stringify(task.id)})`);
    expect(edited?.task).toMatchObject({
      description: "第二阶段：证据已归档，准备生成最终报告",
      progressSummary: "已完成证据收集，等待客户确认结论",
      nextAction: "客户确认后生成最终报告",
      priority: 3,
      status: "pending",
    });
    await w.clickWhenVisible({ name: "关闭子任务抽屉", within: { role: "dialog" } });
    await w.waitUntilGone({ role: "dialog" }, 5_000);

    // Restart the app on the same profile: the real record and fields are still there.
    const model = app.model;
    await app.close();
    app = await launchApp({ dirs, model });
    w = app.window;
    bridge = app.bridge;
    const persisted = await bridge<TaskDetailView | null>(`resources.taskDetail(${JSON.stringify(task.id)})`);
    expect(persisted?.task).toMatchObject({
      title: "跨天交付验收报告",
      description: "第二阶段：证据已归档，准备生成最终报告",
      progressSummary: "已完成证据收集，等待客户确认结论",
      nextAction: "客户确认后生成最终报告",
      priority: 3,
      status: "pending",
    });
    expect(persisted?.childrenTotal).toBe(1);

    await openGoalTask("跨天交付验收报告");
    await w.waitForText("第二阶段：证据已归档，准备生成最终报告", 5_000);
    await w.screenshot("b3-task-persisted-after-restart");
    await w.clickWhenVisible({ name: "关闭子任务抽屉", within: { role: "dialog" } });
    await w.waitUntilGone({ role: "dialog" }, 5_000);

    // Resume with the real Agent after restart: progress + agent confirmation.
    await openThread(w, "B3任务主对话");
    app.model.clear();
    // Closing a task as done is its own call and takes the observable evidence it was done
    // (completionNote); progress and anything else are written before it, in a call of their own.
    app.model.enqueue({
      toolCalls: [
        [
          "b3-task-progress",
          "task_update",
          {
            action: "upsert",
            id: taskId,
            goalId: GOAL_ID,
            progressSummary: "跨天续接：报告已生成并通过助手核对",
            blockedReason: "",
          },
        ],
        [
          "b3-task-2",
          "task_update",
          {
            action: "complete",
            id: taskId,
            completionNote: "报告已生成，并经助手逐项核对",
          },
        ],
      ],
    } satisfies ScriptedReply);
    app.model.enqueue({ text: "跨天任务已续接完成。" });
    await send(w, "继续昨天的任务并收尾");
    await w.waitForText("跨天任务已续接完成。", 30_000);
    await w.waitUntilGone({ name: "停止执行" }, 40_000);
    const agentDone = await bridge<TaskDetailView | null>(`resources.taskDetail(${JSON.stringify(task.id)})`);
    expect(agentDone?.task).toMatchObject({
      status: "done",
      completedBy: "agent",
      blockedReason: null,
      progressSummary: "跨天续接：报告已生成并通过助手核对",
    });
    expect(agentDone?.task.completedAt).toBeTruthy();

    await openGoalTask("跨天交付验收报告");
    await w.waitForText("助手（Agent 确认）", 5_000);
    expect(await w.text()).toContain("完成确认");
    await w.screenshot("b3-task-agent-completed");
    await w.clickWhenVisible({ name: "关闭子任务抽屉", within: { role: "dialog" } });
    await w.waitUntilGone({ role: "dialog" }, 5_000);

    // Blocked -> unblocked -> user completion with note, distinct from agent completion.
    await bridge(`goals.upsertTask({ id: ${JSON.stringify(task.id)}, status: "blocked", blockedReason: "等待附件校对" })`);
    await w.clickWhenVisible(taskButton("跨天交付验收报告"));
    await w.waitForText("受阻", 5_000);
    await w.waitForText("等待附件校对", 5_000);
    await w.clickWhenVisible({ role: "button", name: "解除阻塞" });
    await w.waitForText("待开始", 5_000);
    expect((await bridge<TaskDetailView | null>(`resources.taskDetail(${JSON.stringify(task.id)})`))?.task).toMatchObject({ status: "pending", blockedReason: null });
    await w.fill({ role: "textbox", name: "完成确认备注" }, "我已人工复核报告与证据");
    await w.clickWhenVisible({ role: "button", name: "标记完成" });
    await w.waitForText("你（用户确认）", 5_000);
    expect(await w.text()).toContain("完成确认");
    const userDone = await bridge<TaskDetailView | null>(`resources.taskDetail(${JSON.stringify(task.id)})`);
    expect(userDone?.task).toMatchObject({
      status: "done",
      completedBy: "user",
      completionNote: "我已人工复核报告与证据",
    });
    await w.screenshot("b3-task-user-completed");
    await w.clickWhenVisible({ name: "关闭子任务抽屉", within: { role: "dialog" } });
    await w.waitUntilGone({ role: "dialog" }, 5_000);
    expect(w.errors()).toEqual([]);
  }, 180_000);

  test("C09/V15：Artifact 详情展示真实字段、可达性与独立目标；旧页之外的引用仍精准定位记录", async () => {
    const reportPath = join(dirs.workspace, "b3-report.md");
    writeFileSync(reportPath, "# B3 报告\n\n证据 1：真实运行记录\n证据 2：验收结果\n证据 3：核验备注\n");
    const missingPath = join(dirs.workspace, "gone-report.md");
    const db = createClient({ url: `file:${join(dirs.userData, "jinn-v2.sqlite")}` });
    const base = Date.UTC(2026, 0, 1, 0, 0, 0);
    const stamp = (i: number): string => new Date(base + i * 1000).toISOString();
    try {
      const statements: string[] = [
        `INSERT INTO artifacts (id, run_id, thread_id, goal_id, partner_job_id, kind, title, location, mime_type, size_bytes, producer, status, summary, created_at) VALUES (${sqlLiteral("art-b3-file")}, 'run-b3', ${sqlLiteral(threadId)}, ${sqlLiteral(GOAL_ID)}, NULL, 'file', ${sqlLiteral("交付报告 b3-report.md")}, ${sqlLiteral(reportPath)}, 'text/markdown', 64, 'boss', 'verified', ${sqlLiteral("报告证据")}, ${sqlLiteral(stamp(0))})`,
        `INSERT INTO artifacts (id, run_id, thread_id, goal_id, partner_job_id, kind, title, location, mime_type, size_bytes, producer, status, summary, created_at) VALUES (${sqlLiteral("art-b3-url")}, NULL, ${sqlLiteral(threadId)}, NULL, NULL, 'url', ${sqlLiteral("外部来源链接")}, 'https://example.com/b3-source', NULL, NULL, 'agent', 'produced', '', ${sqlLiteral(stamp(1))})`,
        `INSERT INTO artifacts (id, run_id, thread_id, goal_id, partner_job_id, kind, title, location, mime_type, size_bytes, producer, status, summary, created_at) VALUES (${sqlLiteral("art-b3-missing")}, NULL, 'thread-deleted', 'goal-deleted', NULL, 'report', ${sqlLiteral("缺失的旧报告")}, ${sqlLiteral(missingPath)}, NULL, NULL, 'boss', 'produced', '', ${sqlLiteral(stamp(2))})`,
        `INSERT INTO artifacts (id, run_id, thread_id, goal_id, partner_job_id, kind, title, location, mime_type, size_bytes, producer, status, summary, created_at) VALUES (${sqlLiteral("art-b3-other")}, NULL, ${sqlLiteral(threadId)}, ${sqlLiteral(SECOND_GOAL_ID)}, NULL, 'report', ${sqlLiteral("另一目标产物")}, 'https://example.com/other-goal', NULL, NULL, 'boss', 'produced', '', ${sqlLiteral(stamp(3))})`,
      ];
      for (let i = 0; i < 55; i += 1) {
        statements.push(
          `INSERT INTO artifacts (id, thread_id, goal_id, kind, title, location, producer, status, summary, created_at) VALUES (${sqlLiteral(`art-b3-filler-${i}`)}, ${sqlLiteral(threadId)}, ${sqlLiteral(GOAL_ID)}, 'file', ${sqlLiteral(`填充产物 ${i}`)}, '/tmp/filler-${i}.txt', 'boss', 'produced', '', ${sqlLiteral(stamp(100 + i))})`,
        );
      }
      await db.batch(statements, "write");
    } finally {
      db.close();
    }

    // Resolver sends both task and artifact references to the record library (detail opens there).
    const resolved = await bridge<Array<{ ref: string; route?: { page: string } }>>(
      `resources.resolve([${JSON.stringify(`task:${taskId}`)}, ${JSON.stringify("artifact:art-b3-file")}])`,
    );
    expect(resolved.find((view) => view.ref === `task:${taskId}`)?.route?.page).toBe("resources");
    expect(resolved.find((view) => view.ref === "artifact:art-b3-file")?.route?.page).toBe("resources");

    // A citation to an artifact outside the loaded library page still opens its exact record detail.
    await openThread(w, "B3任务主对话");
    app.model.clear();
    app.model.enqueue({ text: "交付报告在这里：{{artifact:art-b3-file}}。" });
    await send(w, "给我交付报告的引用");
    await w.waitForText("交付报告在这里", 20_000);
    await w.waitUntilGone({ name: "停止执行" }, 40_000);
    await w.hover({ name: "交付报告 b3-report.md" });
    await w.waitForText("打开完整页面", 5_000);
    await w.clickWhenVisible({ name: "打开完整页面" });
    await w.waitForText("实际位置与检查", 10_000);
    const fileDetail = await w.text();
    expect(fileDetail).toContain(reportPath);
    expect(fileDetail).toContain("文件当前存在且路径策略允许读取");
    expect(fileDetail).toContain("run-b3");
    expect(fileDetail).toContain("producer");
    expect(fileDetail).toContain(GOAL_TITLE);
    expect(fileDetail).toContain("关联任务（taskId）");
    await w.screenshot("b3-artifact-detail-file");
    await w.clickWhenVisible({ role: "button", name: "预览产物" });
    await w.waitForText("B3 报告", 10_000);
    await w.waitForText("证据 1：真实运行记录", 10_000);
    await w.screenshot("b3-artifact-preview");
    await w.clickWhenVisible({ name: "关闭", within: { role: "dialog" } });
    await w.waitUntilGone({ role: "dialog" }, 5_000);

    // Open the library and inspect missing / URL / different-goal artifacts.
    await w.clickWhenVisible({ name: "任务与产物" });
    await w.waitForText("任务与产物", 10_000);
    await w.clickWhenVisible({ role: "tab", nameContains: "产物" });
    const search = { role: "textbox", name: "搜索产物" };
    await w.fill(search, "缺失的旧报告");
    await w.clickWhenVisible(artifactButton("缺失的旧报告"));
    await w.waitForText("产物文件当前不可用", 5_000);
    const missingText = await w.text();
    expect(missingText).toContain("关联目标已删除");
    expect(missingText).toContain("来源对话已删除");
    expect(await w.exists({ role: "button", name: "预览产物" })).toBe(false);
    await w.screenshot("b3-artifact-detail-missing");
    await w.clickWhenVisible({ name: "关闭", within: { role: "dialog" } });
    await w.waitUntilGone({ role: "dialog" }, 5_000);

    await w.fill(search, "外部来源链接");
    await w.clickWhenVisible(artifactButton("外部来源链接"));
    await w.waitForText("外部网址（不会后台访问，点击打开时才访问）", 5_000);
    expect(await w.exists({ role: "button", name: "打开链接" })).toBe(true);
    await w.clickWhenVisible({ name: "关闭", within: { role: "dialog" } });
    await w.waitUntilGone({ role: "dialog" }, 5_000);

    await w.fill(search, "另一目标产物");
    await w.clickWhenVisible(artifactButton("另一目标产物"));
    await w.waitForText("真实关联", 5_000);
    await w.waitForText(SECOND_GOAL_TITLE, 5_000);
    const otherText = (await w.textOf({ role: "dialog" })) ?? "";
    expect(otherText).toContain(SECOND_GOAL_TITLE);
    expect(otherText).not.toContain(GOAL_TITLE);
    await w.screenshot("b3-artifact-detail-other-goal");
    await w.clickWhenVisible({ name: "关闭", within: { role: "dialog" } });
    await w.waitUntilGone({ role: "dialog" }, 5_000);

    const detailApi = await bridge<ArtifactDetailView | null>("resources.artifactDetail('art-b3-file')");
    expect(detailApi?.goal?.id).toBe(GOAL_ID);
    expect(detailApi?.location).toMatchObject({ kind: "file", available: true, reason: null });
    expect(detailApi?.artifact.runId).toBe("run-b3");
    expect(w.errors()).toEqual([]);
  }, 120_000);
});

function writeLightApp(root: string, folder: string, manifest: unknown, files: Readonly<Record<string, string>> = {}): string {
  const dirPath = join(root, folder);
  mkdirSync(dirPath, { recursive: true });
  writeFileSync(join(dirPath, "app.json"), typeof manifest === "string" ? manifest : JSON.stringify(manifest));
  for (const [name, content] of Object.entries(files)) {
    const target = join(dirPath, name);
    mkdirSync(join(target, ".."), { recursive: true });
    writeFileSync(target, content);
  }
  return dirPath;
}

async function waitForUrl(url: string, timeoutMs = 8_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(1_000) });
      const text = await res.text();
      if (res.ok) return text;
    } catch {
      // not ready yet
    }
    if (Date.now() > deadline) throw new Error(`url did not become reachable: ${url}`);
    await sleep(150);
  }
}

async function expectUrlGone(url: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  for (;;) {
    try {
      await fetch(url, { signal: AbortSignal.timeout(500) });
    } catch {
      return;
    }
    if (Date.now() > deadline) throw new Error(`url still reachable after stop: ${url}`);
    await sleep(150);
  }
}

describe("应用 B3：轻应用真实 Electron 契约（V16）", () => {
  let app: LaunchedApp;
  let w: AppWindow;
  let bridge: Bridge;
  let dirs: AppDirs;
  let appsRoot = "";

  beforeAll(async () => {
    dirs = makeDirs();
    appsRoot = join(dirs.jinnHome, "apps");
    writeLightApp(
      appsRoot,
      "static-app",
      { schemaVersion: 1, id: "static-app", name: "静态工作台", description: "合成静态应用", kind: "static", entry: "index.html" },
      { "index.html": "<!doctype html><html><head><title>静态工作台</title></head><body><h1>静态工作台</h1><p>STATIC_APP_READY</p></body></html>" },
    );
    writeLightApp(
      appsRoot,
      "service-app",
      {
        schemaVersion: 1,
        id: "service-app",
        name: "本地服务",
        description: "合成服务型应用",
        kind: "service",
        command: process.execPath,
        args: ["server.js"],
        healthPath: "/health",
        startupTimeoutMs: 15_000,
      },
      {
        "server.js": [
          "const http = require('node:http');",
          "const fs = require('node:fs');",
          "const path = require('node:path');",
          "const port = Number(process.env.PORT);",
          "const server = http.createServer((req, res) => {",
          "  if (req.url === '/health') { res.writeHead(200); res.end('ok'); return; }",
          "  if (req.url === '/env') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ host: process.env.HOST, leaked: process.env.JINN_TEST_PARENT_SECRET ?? null })); return; }",
          "  if (req.url === '/sandbox') { let result; try { fs.writeFileSync(path.join(__dirname, '..', 'escaped.txt'), 'escape'); result = 'WROTE'; } catch (e) { result = 'REFUSED ' + e.code; } res.writeHead(200); res.end(result); return; }",
          "  res.writeHead(404); res.end();",
          "});",
          "server.listen(port, '127.0.0.1', () => console.log('SERVICE_READY ' + port));",
        ].join("\n"),
      },
    );
    writeLightApp(appsRoot, "bad-start", {
      schemaVersion: 1,
      id: "bad-start",
      name: "启动失败应用",
      description: "启动即退出",
      kind: "service",
      command: process.execPath,
      args: ["-e", "process.exit(3)"],
      healthPath: "/health",
      startupTimeoutMs: 3_000,
    });
    writeLightApp(
      appsRoot,
      "unhealthy-app",
      {
        schemaVersion: 1,
        id: "unhealthy-app",
        name: "健康检查失败应用",
        description: "健康检查一直返回 500",
        kind: "service",
        command: process.execPath,
        args: ["server.js"],
        healthPath: "/health",
        startupTimeoutMs: 1_200,
      },
      {
        "server.js": "const http=require('node:http');http.createServer((req,res)=>{res.writeHead(500);res.end('down');}).listen(Number(process.env.PORT),'127.0.0.1');",
      },
    );
    writeLightApp(appsRoot, "invalid-app", { schemaVersion: 2, id: "invalid-app", name: "无效清单应用", description: "坏 app.json", kind: "static" });
    app = await launchApp({ dirs, env: { JINN_TEST_PARENT_SECRET: "b3-parent-secret" } });
    w = app.window;
    bridge = app.bridge;
  }, 120_000);

  afterAll(async () => {
    await finish(app);
  });

  const appCard = (id: string): Locator => ({ css: `[data-light-app-id="${id}"]` });
  const openApps = async (): Promise<void> => {
    await w.clickWhenVisible({ role: "button", name: "轻应用" });
    await w.waitForText("静态工作台", 10_000);
  };
  const appView = async (id: string): Promise<LightAppView> => {
    const list = await bridge<LightAppView[]>("apps.list()");
    const found = list.find((item) => item.id === id);
    if (!found) throw new Error(`no light app ${id}`);
    return found;
  };
  const waitEnabled = async (name: string): Promise<void> => {
    await w.waitUntil(
      `Array.from(document.querySelectorAll('button')).some((b) => ((b.getAttribute('aria-label') || b.textContent || '').replace(/\\s+/g, ' ').trim() === ${JSON.stringify(name)} && !b.disabled))`,
      15_000,
    );
  };

  test("V16-1 发现合成应用、坏清单如实报错；静态应用启动/原生加载/固定/跨页/停止/重启/日志", async () => {
    await openApps();
    await w.waitForText("本地服务", 5_000);
    await w.waitFor({ css: '[data-light-app-id="invalid-app"]' }, 5_000);
    const invalidText = (await w.textOf(appCard("invalid-app"))) ?? "";
    expect(invalidText).toContain("invalid-app");
    expect(invalidText).toContain("schemaVersion 必须是 1");
    const invalidStartDisabled = await w.page.evaluate<boolean>(
      `Array.from(document.querySelectorAll('[data-light-app-id="invalid-app"] button')).find((b) => (b.textContent || '').trim() === '启动')?.disabled ?? false`,
    );
    expect(invalidStartDisabled).toBe(true);
    await w.screenshot("b3-lightapp-list");

    await w.clickWhenVisible({ name: "启动", within: appCard("static-app") });
    await waitEnabled("停止");
    const running = await appView("static-app");
    expect(running.status).toBe("running");
    expect(running.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/$/u);
    const html = await waitForUrl(running.url!);
    expect(html).toContain("STATIC_APP_READY");
    // Real native WebContentsView is mounted for the light-app tab (protected from Playwright/CDP by design).
    await w.waitFor({ css: '[data-light-app-viewport="static-app"]' }, 5_000);
    let liveTabUrl = "";
    let liveTabTitle = "";
    for (let i = 0; i < 60; i += 1) {
      const live = await bridge<{ activeTabId: string | null; tabs: Record<string, { url: string; title: string }> }>("browser.getLiveState()");
      liveTabUrl = live.tabs["light-app:static-app"]?.url ?? "";
      liveTabTitle = live.tabs["light-app:static-app"]?.title ?? "";
      if (liveTabUrl === running.url && liveTabTitle === "静态工作台") break;
      await sleep(200);
    }
    expect(liveTabUrl).toBe(running.url);
    expect(liveTabTitle).toBe("静态工作台");
    const live = await bridge<{ activeTabId: string | null }>("browser.getLiveState()");
    expect(live.activeTabId).toBe("light-app:static-app");
    await app.windowShot("b3-lightapp-static-native");
    await w.screenshot("b3-lightapp-static-stage");

    // Pin into the top bar, go back, switch pages, and reopen from the pinned strip across pages.
    await w.clickWhenVisible({ role: "button", name: "固定到顶部" });
    await w.waitFor({ css: '[aria-label="固定轻应用"] button' }, 5_000);
    await w.clickWhenVisible({ role: "button", name: "轻应用" });
    await w.waitForText("运行中", 10_000);
    await returnToCurrentConversation(w);
    await w.waitFor({ css: '[aria-label="固定轻应用"] button' }, 5_000);
    expect(await w.exists({ css: '[aria-label="固定轻应用"] button' })).toBe(true);
    await w.clickWhenVisible({ css: '[aria-label="固定轻应用"] button', nth: 0 });
    await w.waitForText("取消固定", 10_000);
    const stillRunning = await appView("static-app");
    expect(stillRunning.status).toBe("running");
    expect(stillRunning.url).toBe(running.url);
    await w.screenshot("b3-lightapp-pinned-reopen");

    // Stop closes the static server; restart yields a fresh reachable URL.
    await waitEnabled("停止");
    await w.clickWhenVisible({ role: "button", name: "停止" });
    await w.waitForText("已停止", 10_000);
    await expectUrlGone(running.url!);
    await w.clickWhenVisible({ name: "启动", within: appCard("static-app") });
    await waitEnabled("重启");
    const restartedTo = await appView("static-app");
    expect(restartedTo.status).toBe("running");
    await waitForUrl(restartedTo.url!);
    const logsBeforeRestart = (await bridge<string[]>("apps.getLogs('static-app')")).length;
    await waitEnabled("重启");
    await w.clickWhenVisible({ role: "button", name: "重启" });
    let afterRestart = await appView("static-app");
    for (let i = 0; i < 80; i += 1) {
      await sleep(200);
      afterRestart = await appView("static-app");
      const logsNow = await bridge<string[]>("apps.getLogs('static-app')");
      if (afterRestart.status === "running" && logsNow.length >= logsBeforeRestart + 2) break;
    }
    expect(afterRestart.status).toBe("running");
    expect(await waitForUrl(afterRestart.url!)).toContain("STATIC_APP_READY");
    await waitEnabled("停止");
    await sleep(200);
    await w.clickWhenVisible({ role: "button", name: "停止" });
    let stopped = await appView("static-app");
    for (let i = 0; i < 40 && stopped.status !== "stopped"; i += 1) {
      await sleep(150);
      stopped = await appView("static-app");
    }
    expect(stopped.status).toBe("stopped");
    await w.waitForText("已停止", 10_000);
    expect(await w.exists(appCard("static-app"))).toBe(true);
    expect(w.errors()).toEqual([]);
  }, 120_000);

  test("V16-2 服务型应用：真实 health、沙箱与最小环境、运行日志弹层、交给 Agent 绑定正确目录", async () => {
    await openApps();
    await w.clickWhenVisible({ name: "启动", within: appCard("service-app") });
    await w.waitForText("固定到顶部", 20_000);
    const running = await appView("service-app");
    expect(running.status).toBe("running");
    expect(running.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/$/u);
    expect(await waitForUrl(`${running.url}health`)).toBe("ok");
    const env = JSON.parse(await waitForUrl(`${running.url}env`)) as { host: string; leaked: string | null };
    expect(env).toEqual({ host: "127.0.0.1", leaked: null });
    const sandboxResult = await waitForUrl(`${running.url}sandbox`);
    expect(sandboxResult).toMatch(/^REFUSED/u);
    expect(existsSync(join(appsRoot, "escaped.txt"))).toBe(false);

    await w.clickWhenVisible({ role: "button", name: "日志" });
    await w.waitForText("运行日志 · 本地服务", 10_000);
    await w.waitForText("SERVICE_READY", 5_000);
    await w.screenshot("b3-lightapp-service-logs-dialog");
    await w.clickWhenVisible({ name: "关闭", within: { role: "dialog" } });
    await w.waitUntilGone({ role: "dialog" }, 5_000);

    const boss = (await bridge<PartnerConfig[]>("partners.list()")).find((partner) => partner.role === "boss");
    const bossName = boss?.name ?? "Jinn";
    await w.clickWhenVisible({ role: "button", name: `交给 ${bossName} 执行` });
    await w.waitForText("处理：本地服务", 10_000);
    const threads = await bridge<Array<{ id: string; title: string; workspacePath: string | null; updatedAt: string }>>("chat.listThreads()");
    const newest = threads.reduce((latest, item) => (item.updatedAt > latest.updatedAt ? item : latest));
    expect(newest.title).toContain("本地服务");
    expect(newest.workspacePath).toBe(running.dirPath);
    const draft = await w.page.evaluate<string>("document.querySelector('textarea')?.value ?? ''");
    expect(draft).toContain("本地服务");
    expect(draft).toContain("service-app");
    await w.screenshot("b3-lightapp-handoff-directory");
    await bridge("apps.stop('service-app')");
    await expectUrlGone(running.url!);
    expect(w.errors()).toEqual([]);
  }, 120_000);

  test("V16-3 服务启动失败与 health 失败如实报错，应用仍可从界面重试；坏清单也不影响其他应用", async () => {
    await openApps();
    await w.clickWhenVisible({ name: "启动", within: appCard("bad-start") });
    await w.waitForText("服务进程已退出", 10_000);
    const badText = (await w.textOf(appCard("bad-start"))) ?? "";
    expect(badText).toContain("出错");
    expect(badText).toContain("退出码 3");
    let retryEnabled = false;
    for (let i = 0; i < 30 && !retryEnabled; i += 1) {
      retryEnabled = await w.page.evaluate<boolean>(
        `Array.from(document.querySelectorAll('[data-light-app-id="bad-start"] button')).some((b) => (b.textContent || '').trim() === '重启' && !b.disabled)`,
      );
      if (!retryEnabled) await sleep(100);
    }
    expect(retryEnabled).toBe(true);
    await w.screenshot("b3-lightapp-start-failed");

    await w.clickWhenVisible({ name: "启动", within: appCard("unhealthy-app") });
    await w.waitForText("启动超时", 10_000);
    const unhealthyText = (await w.textOf(appCard("unhealthy-app"))) ?? "";
    expect(unhealthyText).toContain("健康检查");
    expect(unhealthyText).toContain("出错");
    await w.screenshot("b3-lightapp-health-failed");
    await bridge("apps.stop('unhealthy-app')");
    expect(w.errors()).toEqual([]);
  }, 120_000);
});
