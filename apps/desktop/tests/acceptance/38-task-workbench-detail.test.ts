import { join } from "node:path";
import { expect, test } from "vitest";
import { openJinnDatabase } from "../../src/main/storage/database";
import { TaskService } from "../../src/main/domain/taskService";
import { TaskRepository } from "../../src/main/storage/taskRepository";
import { addCustomProviderThroughSettings } from "./harness/flows";
import { finish, launchApp, makeDirs, type AppDirs } from "./harness/launchApp";

/**
 * W03 real-app acceptance: the ONE 4-domain detail skeleton (任务定义 / 关系与拆解 / 资源与产物 /
 * 评审与推进) served from `getTaskWorkbenchDetail` on both entries (library page and goal list);
 * the subtask drawer keeps the parent context in its fixed title bar, closes on Esc with focus
 * returned while the main detail survives, and expands to the main surface; a stale flow-version
 * write keeps the draft and recovers via 刷新重核; the input-ref door is a syntax gate with
 * metadata only; the drawer obeys min(660px, 100vw-48px) and fits the 960px window; dark mode;
 * a failed detail read is a real error state that recovers on retry.
 */

interface Seeded {
  readonly parentId: string;
  readonly childId: string;
}

async function seedWorkbench(dirs: AppDirs): Promise<Seeded> {
  const db = await openJinnDatabase(join(dirs.userData, "jinn-v2.sqlite"));
  const tasks = new TaskRepository(db.client);
  const service = new TaskService(tasks, undefined, undefined, undefined, undefined, undefined);
  try {
    await db.client.execute({
      sql: "INSERT INTO threads (id, title, partner_id, pi_session_path, updated_at) VALUES ('th-seed', '试点对话', 'boss', '/s.jsonl', 'now')",
      args: [],
    });
    await db.client.execute({
      sql: "INSERT INTO goals (id, title, objective, success_criteria, status, thread_id, updated_at) VALUES ('g-seed', '试点目标', '验证工作台详情', '四卡片可用', 'active', 'th-seed', 'now')",
      args: [],
    });

    await service.upsertTask({
      id: "t-parent",
      title: "发布准备",
      threadId: "th-seed",
      goalId: "g-seed",
      description: "把这一版发布所需的材料备齐。",
      boundaries: "不动线上配置。",
      acceptanceCriteria: "材料齐全并通过终审。",
      progressSummary: "已列出材料清单。",
      nextAction: "核对发布材料并提交终审。",
    });
    // 阶段流：v1 → 资料收集 → 撰写说明 → 终审（每次语义写恰好 +1）。
    const s1 = await tasks.applyTaskFlowStages({ taskId: "t-parent", expectedFlowVersion: 1, operation: { kind: "add_stage", label: "资料收集" } });
    const s2 = await tasks.applyTaskFlowStages({ taskId: "t-parent", expectedFlowVersion: s1.flowVersion, operation: { kind: "add_stage", label: "撰写说明" } });
    const s3 = await tasks.applyTaskFlowStages({ taskId: "t-parent", expectedFlowVersion: s2.flowVersion, operation: { kind: "add_stage", label: "终审" } });
    await service.upsertTask({ id: "t-child", title: "写发布说明", parentTaskId: "t-parent", threadId: "th-seed", goalId: "g-seed" });
    await service.upsertTask({ id: "t-sibling", title: "画发布海报", parentTaskId: "t-parent", threadId: "th-seed", goalId: "g-seed" });
    // 挂接同一阶段（子创建本身已推进过版本，CAS 锚取磁盘上的当前值）：子详情的「同阶段并行」由此可见。
    const parent = await tasks.get("t-parent");
    const stageB = s3.stages.items[1]!.id;
    const moved1 = await tasks.moveTaskToStage({ taskId: "t-child", expectedFlowVersion: parent!.flowVersion, toStepId: stageB });
    await tasks.moveTaskToStage({ taskId: "t-sibling", expectedFlowVersion: moved1.flowVersion, toStepId: stageB });
    return { parentId: "t-parent", childId: "t-child" };
  } finally {
    db.close();
  }
}

const drawerGone = "document.querySelectorAll(\"[data-testid='subtask-drawer']\").length === 0";

test("W03 四卡片同骨架、抽屉联动与宽度、Esc 焦点回还、全屏打开、乐观锁冲突保稿、输入资料门、960px、深浅色", async () => {
  const dirs = makeDirs();
  const seeded = await seedWorkbench(dirs);
  const app = await launchApp({ dirs });
  try {
    const w = app.window;
    await addCustomProviderThroughSettings(w, app.model.url ?? "");
    app.model.clear();

    // 本测试环境 prefers-color-scheme 解析为深色（useAppStore.applyDocumentTheme），不显式翻转
    // 的话「浅色」截图只是深色重拍。浅色要把 data-theme 与 .dark/.light 一起翻。
    await w.page.send("Runtime.evaluate", {
      expression: "document.documentElement.classList.add('light'); document.documentElement.classList.remove('dark'); document.documentElement.dataset.theme = 'light';",
    });

    // 入口一：资源库页 → 主任务详情。
    await w.clickWhenVisible({ name: "任务与产物" });
    await w.waitForText("发布准备", 15_000);
    await w.clickWhenVisible({ role: "button", name: "查看任务 发布准备" });
    await w.waitForText("任务定义", 15_000);
    await w.waitForText("把这一版发布所需的材料备齐。", 10_000);
    await w.waitForText("核对发布材料并提交终审。", 10_000);

    // 顶栏范围徽标 + 四卡片骨架（主任务）。
    const scopeBadge = await w.page.evaluate<string | null>(
      `(() => { const el = document.querySelector("[data-testid='task-scope-badge']"); return el ? el.textContent : null; })()`,
    );
    expect(scopeBadge).toBe("主任务");
    const mainBody = await w.page.evaluate<string>("document.body.innerText");
    expect(mainBody).toContain("关系与拆解");
    expect(mainBody).toContain("资源与产物");
    expect(mainBody).toContain("评审与推进");
    // 阶段与子任务合一段落 + 空态不渲染旁白（子任务行内嵌在各自阶段下）。
    expect(mainBody).toContain("阶段与子任务");
    expect(mainBody).toContain("资料收集");
    expect(mainBody).toContain("撰写说明");
    expect(mainBody).toContain("终审");
    expect(mainBody).toContain("写发布说明");
    expect(mainBody).toContain("画发布海报");
    // F4 用语（资格，不是执行）；常态（locked/unlocked）不挂徽章，正文无「未开放/已就绪」字样。
    expect(mainBody).not.toContain("执行中");
    expect(mainBody).not.toContain("未开放");
    expect(mainBody).not.toContain("已就绪");
    // 空槽位零旁白。
    expect(mainBody).not.toContain("没有子任务");
    expect(mainBody).not.toContain("没有登记输入资料");
    expect(mainBody).not.toContain("还没有交付产物");
    expect(mainBody).not.toContain("这条任务没有协作安排");
    expect(mainBody).not.toContain("尚未填写");
    expect(mainBody).not.toContain("未设置（不是日历待办）");
    // 零内部术语。
    expect(mainBody).not.toContain("flowVersion");
    expect(mainBody).not.toContain("pending_wake");
    await w.screenshot("w03-main-detail-light");

    // The library detail must preserve its own draft when closing, independently of the drawer.
    await w.fill({ css: "input[aria-label='新增阶段名称']" }, "主详情草稿");
    await w.press("Escape");
    await w.waitForText("详情里有未提交的输入", 10_000);
    expect(await w.exists({ css: "[data-testid='dialog-close-confirm']" })).toBe(true);
    await w.clickWhenVisible({ name: "继续编辑" });
    await w.fill({ css: "input[aria-label='新增阶段名称']" }, "");

    // 刷新保稿：拆分草稿在后台域刷新后不被清掉；草稿可靠清空后，下一次域刷新照常进来。
    const clearReactInput = (ariaLabel: string): string => `(() => {
      const input = document.querySelector("input[aria-label='${ariaLabel}']");
      if (!input) return "missing";
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
      setter.call(input, "");
      input.dispatchEvent(new Event("input", { bubbles: true }));
      return "cleared";
    })()`;
    await w.page.send("Runtime.evaluate", {
      expression: `(() => { const input = document.querySelector("input[aria-label='子任务标题']"); input.focus(); })()`,
    });
    await w.page.send("Input.insertText", { text: "草稿子任务" });
    await app.bridge<unknown>(`goals.upsertTask({ id: "t-sibling", title: "画发布海报·二稿" })`);
    const keptSplit = await w.page.evaluate<string>(
      `(() => { const input = document.querySelector("input[aria-label='子任务标题']"); return input instanceof HTMLInputElement ? input.value : ""; })()`,
    );
    expect(keptSplit).toBe("草稿子任务");
    // 草稿清空后守卫解除：下一次域刷新照常进来（二稿/三稿是否早已在屏取决于事件时序，不作断言）。
    await w.page.send("Runtime.evaluate", { expression: clearReactInput("子任务标题") });
    await app.bridge<unknown>(`goals.upsertTask({ id: "t-sibling", title: "画发布海报·三稿" })`);
    await w.waitForText("画发布海报·三稿", 10_000);

    // 乐观锁冲突保稿：输入新阶段 → 外部推进版本 → 提交被拒 → 草稿仍在 → 刷新重核恢复且草稿仍不清。
    await w.page.send("Runtime.evaluate", {
      expression: `(() => { const input = document.querySelector("input[aria-label='新增阶段名称']"); input.focus(); })()`,
    });
    await w.page.send("Input.insertText", { text: "临时阶段" });
    const outside = await app.bridge<{ readonly task: { readonly flowVersion: number } }>(
      `goals.getTaskWorkbenchDetail(${JSON.stringify(seeded.parentId)})`,
    );
    await app.bridge<{ readonly flowVersion: number }>(
      `goals.updateTaskFlowStages({ taskId: ${JSON.stringify(seeded.parentId)}, expectedFlowVersion: ${outside.task.flowVersion}, operation: { kind: "add_stage", label: "外部阶段" } })`,
    );
    await w.clickWhenVisible({ name: "添加阶段" });
    await w.waitForText("阶段安排刚被其他地方更新", 10_000);
    const keptDraft = await w.page.evaluate<string>(
      `(() => { const input = document.querySelector("input[aria-label='新增阶段名称']"); return input instanceof HTMLInputElement ? input.value : ""; })()`,
    );
    expect(keptDraft).toBe("临时阶段");
    await w.screenshot("w03-stage-conflict-kept-draft");
    await w.clickWhenVisible({ name: "刷新重核" });
    await w.waitForText("外部阶段", 10_000);
    // 「你的输入仍在」必须为真：重核只刷新数据，草稿不清。
    const keptAfterRefresh = await w.page.evaluate<string>(
      `(() => { const input = document.querySelector("input[aria-label='新增阶段名称']"); return input instanceof HTMLInputElement ? input.value : ""; })()`,
    );
    expect(keptAfterRefresh).toBe("临时阶段");
    const bannerGone = await w.page.evaluate<boolean>("!document.body.innerText.includes('阶段安排刚被其他地方更新')");
    expect(bannerGone).toBe(true);

    // 输入资料门（§4.2）：语法门本地拒绝、合法引用只登记地址与来源，读取逐 kind 再授权。
    await w.page.send("Runtime.evaluate", {
      expression: `(() => { const input = document.querySelector("input[aria-label='新增输入资料引用']"); input.focus(); })()`,
    });
    await w.page.send("Input.insertText", { text: "随便写的一句话" });
    await w.clickWhenVisible({ name: "登记" });
    await w.waitForText("引用格式需为", 10_000);
    const notWritten = await app.bridge<{ readonly inputRefs: readonly unknown[] }>(
      `goals.getTaskWorkbenchDetail(${JSON.stringify(seeded.parentId)})`,
    );
    expect(notWritten.inputRefs.length).toBe(0);
    await w.fill({ css: "input[aria-label='新增输入资料引用']" }, "file:notes.md");
    await w.clickWhenVisible({ name: "登记" });
    await w.waitForText("已登记输入资料", 10_000);
    await w.waitUntil("document.querySelectorAll(\"button[aria-label^='移除输入资料']\").length === 1", 10_000);
    expect(await w.page.evaluate<string>("document.body.innerText")).toContain("来源：你");
    await w.screenshot("w03-input-refs");
    await w.clickWhenVisible({ role: "button", name: "移除输入资料 file:notes.md" });
    await w.waitForText("已移除输入资料", 10_000);
    await w.waitUntil("document.querySelectorAll(\"button[aria-label^='移除输入资料']\").length === 0", 10_000);

    // 子任务抽屉：键盘 Enter 打开；焦点移入抽屉；固定顶栏常驻父任务信息；宽度 = min(660, 100vw-48)。
    await w.focus({ role: "button", name: "查看子任务 写发布说明" });
    await w.press("Enter");
    await w.waitForText("隶属「发布准备」", 15_000);
    await w.waitForText("写发布说明", 10_000);
    const focusInDrawer = await w.page.evaluate<boolean>(
      `(() => { const el = document.activeElement; return el instanceof HTMLElement && el.closest("[data-testid='subtask-drawer']") !== null; })()`,
    );
    expect(focusInDrawer).toBe(true);
    const geo = await w.page.evaluate<{ x: number; width: number; innerWidth: number } | null>(
      `(() => { const el = document.querySelector("[data-testid='subtask-drawer']"); if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.x, width: r.width, innerWidth: window.innerWidth }; })()`,
    );
    expect(geo).not.toBeNull();
    expect(geo!.width).toBeCloseTo(Math.min(660, geo!.innerWidth - 48), 0);
    expect(geo!.x).toBeGreaterThanOrEqual(0);
    // 抽屉里的同一骨架：子任务的关系卡带 上级/前置/并行/后续。
    const drawerBody = await w.page.evaluate<string>("document.body.innerText");
    expect(drawerBody).toContain("任务定义");
    expect(drawerBody).toContain("上级任务");
    expect(drawerBody).toContain("前置依赖");
    expect(drawerBody).toContain("同阶段并行");
    expect(drawerBody).toContain("画发布海报·三稿");
    expect(drawerBody).toContain("完成后解锁");
    await w.screenshot("w03-drawer-light");

    // 脏关闭确认：抽屉里有草稿时，Esc 先出确认条而不是丢弃。
    await w.fill({ css: "[data-testid='subtask-drawer'] input[aria-label='子任务标题']" }, "抽屉草稿");
    await w.press("Escape");
    await w.waitForText("抽屉里有未提交的输入", 10_000);
    const drawerStillOpen = await w.page.evaluate<boolean>("document.querySelectorAll(\"[data-testid='subtask-drawer']\").length === 1");
    expect(drawerStillOpen).toBe(true);
    await w.screenshot("w03-drawer-dirty-confirm");
    // 第二次 Esc（确认已在）才真正关闭；主详情保留，焦点回到打开它的按钮（restore 走 setTimeout(0)，轮询等它落点）。
    await w.press("Escape");
    await w.waitUntil(drawerGone, 10_000);
    await w.waitForText("任务定义", 10_000);
    await w.waitUntil(
      `(() => { const el = document.activeElement; return el instanceof HTMLElement && (el.getAttribute("aria-label") ?? "") === "查看子任务 写发布说明"; })()`,
      5_000,
    );

    // 深色 + 960px：抽屉铺满可用宽度且不出窗、无横向溢出。
    await w.clickWhenVisible({ role: "button", name: "查看子任务 写发布说明" });
    await w.waitForText("隶属「发布准备」", 15_000);
    await w.page.send("Runtime.evaluate", {
      expression: "document.documentElement.classList.add('dark'); document.documentElement.classList.remove('light'); document.documentElement.dataset.theme = 'dark';",
    });
    await w.screenshot("w03-drawer-dark");
    await w.page.send("Emulation.setDeviceMetricsOverride", { width: 960, height: 640, deviceScaleFactor: 0, mobile: false });
    const narrow = await w.page.evaluate<{ x: number; width: number; overflow: number } | null>(
      `(() => { const el = document.querySelector("[data-testid='subtask-drawer']"); if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.x, width: r.width, overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth }; })()`,
    );
    expect(narrow).not.toBeNull();
    // min(660px, calc(100vw - 48px)) at a 960px viewport picks the 660px cap and stays inside the window.
    expect(narrow!.width).toBeCloseTo(660, 0);
    expect(narrow!.x).toBeGreaterThanOrEqual(0);
    expect(narrow!.x + narrow!.width).toBeLessThanOrEqual(960);
    expect(narrow!.overflow).toBeLessThanOrEqual(1);
    await w.screenshot("w03-drawer-960-dark");

    // 全屏打开：主详情换成子任务（带 隶属 徽标），抽屉关闭。
    await w.clickWhenVisible({ role: "button", name: "全屏打开这个任务" });
    await w.waitUntil(drawerGone, 10_000);
    await w.waitUntil(
      `(document.querySelector("[data-testid='task-scope-badge']")?.textContent ?? "").includes("子任务")`,
      10_000,
    );
    const childScope = await w.page.evaluate<string | null>(
      `(() => { const el = document.querySelector("[data-testid='task-scope-badge']"); return el ? el.textContent : null; })()`,
    );
    expect(childScope).toContain("子任务");
    expect(childScope).toContain("隶属「发布准备」");
    await w.screenshot("w03-expanded-child");
    await w.press("Escape");
    await w.waitForText("发布准备", 10_000);

    // 入口二：目标列表用同一骨架（目标卡 → 展开任务 → 主任务详情 → 抽屉）。
    await w.clickWhenVisible({ nameContains: "目标与定时任务", role: "button" });
    await w.waitForText("试点目标", 15_000);
    if (!(await w.exists({ role: "button", name: "查看任务 发布准备" }))) {
      await w.clickWhenVisible({ role: "button", nameContains: "关联任务", within: { css: '[data-resource-ref="goal:g-seed"]' } });
    }
    await w.waitForText("发布准备", 15_000);
    await w.clickWhenVisible({ role: "button", name: "查看任务 发布准备" });
    await w.waitForText("任务定义", 15_000);
    expect(await w.page.evaluate<string>("document.body.innerText")).toContain("关系与拆解");
    await w.clickWhenVisible({ role: "button", name: "查看子任务 写发布说明" });
    await w.waitForText("隶属「发布准备」", 15_000);
    await w.screenshot("w03-goal-entry-same-skeleton");
    await w.press("Escape");
    await w.waitUntil(drawerGone, 10_000);

    // 抽屉详情的脏关闭确认：Esc 不再无条件丢弃未保存输入；点击「放弃输入并关闭」后退回目标页列表。
    if (!(await w.exists({ css: "input[aria-label='新增阶段名称']" }))) {
      if (!(await w.exists({ role: "button", name: "查看任务 发布准备" }))) {
        await w.clickWhenVisible({ role: "button", nameContains: "关联任务", within: { css: '[data-resource-ref="goal:g-seed"]' } });
      }
      await w.clickWhenVisible({ role: "button", name: "查看任务 发布准备" });
    }
    await w.fill({ css: "input[aria-label='新增阶段名称']" }, "弹窗草稿");
    await w.press("Escape");
    await w.waitForText("抽屉里有未提交的输入", 10_000);
    const detailStillOpen = await w.page.evaluate<boolean>(
      "document.querySelector(\"[data-testid='subtask-drawer']\") !== null && document.body.innerText.includes('放弃输入并关闭')",
    );
    expect(detailStillOpen).toBe(true);
    await w.clickWhenVisible({ name: "放弃输入并关闭" });
    await w.waitUntil("document.querySelector(\"[data-testid='task-workbench-detail']\") === null", 10_000);
    await w.waitForText("发布准备", 10_000);
  } finally {
    await finish(app);
  }
}, 180_000);

test("W03 读取失败四态：三段式错误 + 重试恢复", async () => {
  const dirs = makeDirs();
  await seedWorkbench(dirs);
  const app = await launchApp({
    dirs,
    env: { JINN_TEST_FAIL_IPC: "jinn:tasks:workbenchDetail:1" },
  });
  try {
    const w = app.window;
    await addCustomProviderThroughSettings(w, app.model.url ?? "");
    app.model.clear();
    await w.clickWhenVisible({ name: "任务与产物" });
    await w.waitForText("发布准备", 15_000);
    await w.clickWhenVisible({ role: "button", name: "查看任务 发布准备" });
    // 第一次读取按故障计划失败：三段式错误，而不是空白。
    await w.waitForText("读取任务详情失败", 15_000);
    await w.screenshot("w03-detail-error-state");
    await w.clickWhenVisible({ name: "重试" });
    await w.waitForText("任务定义", 15_000);
    await w.screenshot("w03-detail-recovered");
  } finally {
    await finish(app);
  }
}, 120_000);
