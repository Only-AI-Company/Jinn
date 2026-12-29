import { join } from "node:path";
import { expect, test } from "vitest";
import { openJinnDatabase } from "../../src/main/storage/database";
import { TaskService } from "../../src/main/domain/taskService";
import { TaskRepository } from "../../src/main/storage/taskRepository";
import { addCustomProviderThroughSettings } from "./harness/flows";
import { finish, launchApp, makeDirs, type AppDirs } from "./harness/launchApp";

/**
 * W04 real-app acceptance: the workbench MAIN view (V2.1 §5.3.1 / §5.1) — the recursive
 * parent→child tree with stage labels read off the parent's own flow, CONCURRENT node expansions
 * (each node's read token is independent: expanding B while A is in flight must not drop A's
 * children), the four READ-ONLY server-projected board buckets (`cancelled` outside all four),
 * the 已取消 standalone filter, search forcing the flat presentation, the rail's goal filter and
 * collaborator live-state empty truth, and the sub-1100px rail collapse with its guarded overlay.
 * (The four collaboration FORMS and the drawer matrix stay in the W05 acceptance slice.)
 */

interface Seeded {
  readonly goalId: string;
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
      sql: "INSERT INTO goals (id, title, objective, success_criteria, status, thread_id, updated_at) VALUES ('g-seed', '试点目标', '验证工作台主视图', '树与看板可用', 'active', 'th-seed', 'now')",
      args: [],
    });

    const flow = async (taskId: string, stages: readonly string[]): Promise<void> => {
      let version = 1;
      for (const label of stages) {
        const result = await tasks.applyTaskFlowStages({ taskId, expectedFlowVersion: version, operation: { kind: "add_stage", label } });
        version = result.flowVersion;
      }
    };
    const childUnder = async (parentId: string, childId: string, title: string, stageIndex: number): Promise<void> => {
      await service.upsertTask({ id: childId, title, parentTaskId: parentId, threadId: "th-seed", goalId: "g-seed" });
      const parent = await tasks.get(parentId);
      await tasks.moveTaskToStage({ taskId: childId, expectedFlowVersion: parent!.flowVersion, toStepId: parent!.stages!.items[stageIndex]!.id });
    };

    await service.upsertTask({ id: "t-root-a", title: "发布战役", priority: 1, threadId: "th-seed", goalId: "g-seed" });
    await flow("t-root-a", ["调研", "执行"]);
    await childUnder("t-root-a", "t-child-a", "写战役文案", 0);

    await service.upsertTask({ id: "t-root-b", title: "长跑活动", priority: 2, threadId: "th-seed", goalId: "g-seed" });
    await flow("t-root-b", ["筹备", "落地"]);
    await childUnder("t-root-b", "t-child-b", "定场地", 0);

    await service.upsertTask({ id: "t-plain", title: "普通任务甲", priority: 2, threadId: "th-seed", goalId: "g-seed" });
    await service.upsertTask({ id: "t-gone", title: "已取消的旧任务", threadId: "th-seed", goalId: "g-seed", status: "cancelled" });
    return { goalId: "g-seed" };
  } finally {
    db.close();
  }
}

test("W04 主视图：递归树并发展开互不丢弃、阶段 label、四列只读看板、已取消筛选、搜索扁平、rail 目标过滤与 960 折叠浮层", async () => {
  const dirs = makeDirs();
  const seeded = await seedWorkbench(dirs);
  // 树的子任务读取统一延迟：展开 A 在途时再展开 B 成为确定性场景，而不是靠响应快慢碰运气。
  const app = await launchApp({ dirs, env: { JINN_TEST_DELAY_IPC: "jinn:tasks:page:600" } });
  try {
    const w = app.window;
    await addCustomProviderThroughSettings(w, app.model.url ?? "");
    app.model.clear();

    // 看板：默认打开四列看板、依生命周期排序、cancelled 不入列。
    await w.clickWhenVisible({ name: "任务与产物" });
    await w.waitForText("待规划", 15_000);
    const columns = await w.page.evaluate<string[]>(
      `(() => Array.from(document.querySelectorAll("section[aria-label$='列']")).map((el) => el.getAttribute("aria-label")))()`,
    );
    expect(columns).toEqual(["待规划列", "进行中列", "验收中列", "已完成列"]);
    await w.waitUntil("document.body.innerText.includes('发布战役')", 15_000);
    const boardBody = await w.page.evaluate<string>("document.body.innerText");
    expect(boardBody).toContain("长跑活动");
    expect(boardBody).not.toContain("已取消的旧任务");
    await w.screenshot("w04-board-four-columns");

    // 树：切到列表呈现，两个可展开的根；子任务收起。
    await w.clickWhenVisible({ role: "tab", name: "列表" });
    await w.waitForText("发布战役", 15_000);
    await w.waitForText("普通任务甲", 10_000);
    await w.waitUntil("document.querySelectorAll(\"button[aria-label^='展开子任务']\").length === 2", 10_000);
    expect(await w.page.evaluate<string>("document.body.innerText")).not.toContain("写战役文案");

    // 并发展开 A、B：两路读取各自到达（共享令牌会错杀先发的一路，使其永远停在加载态）。
    await w.clickWhenVisible({ role: "button", name: "展开子任务 发布战役" });
    await w.clickWhenVisible({ role: "button", name: "展开子任务 长跑活动" });
    await w.waitForText("写战役文案", 15_000);
    await w.waitForText("定场地", 15_000);
    // 阶段 label 来自父任务自己的阶段表；查不到的阶段不猜。
    await w.waitForText("阶段：调研", 10_000);
    await w.waitForText("阶段：筹备", 10_000);
    await w.screenshot("w04-tree-both-expanded");

    // rail：目标范围（试点目标可选中）、协作者实态空态如实（无已派发作业就没有「忙碌」）。
    await w.waitForText("目标范围", 10_000);
    await w.waitForText("当前没有伙伴正在执行作业。", 10_000);
    await w.clickWhenVisible({ role: "button", name: "试点目标" });
    await w.waitUntil("document.body.innerText.includes('发布战役')", 15_000);
    await w.waitForText("仅看目标：试点目标", 10_000);
    await w.screenshot("w04-rail-goal-filter");
    await w.clickWhenVisible({ role: "button", name: "全部目标" });

    // 已取消：独立筛选（用「消失」轮询——未过滤树里 cancelled 本就排最后可见）。
    await w.clickWhenVisible({ role: "button", name: "已取消" });
    await w.waitUntil("!document.body.innerText.includes('发布战役')", 15_000);
    await w.waitForText("已取消的旧任务", 10_000);
    await w.screenshot("w04-cancelled-filter");
    await w.clickWhenVisible({ role: "button", name: "已取消" });
    await w.waitUntil("document.body.innerText.includes('发布战役')", 15_000);

    // 搜索强制扁平：全部匹配直接可见，树的展开箭头不出现。
    await w.fill({ role: "textbox", name: "搜索任务" }, "发布战役");
    await w.waitUntil("document.querySelectorAll(\"button[aria-label^='展开子任务']\").length === 0", 10_000);
    await w.screenshot("w04-search-flat");
    await w.fill({ role: "textbox", name: "搜索任务" }, "");

    // 960px：rail 折叠、内容全宽不出窗；筛选浮层 Overlay Guard 保护并可 Esc 关闭。
    await w.page.send("Emulation.setDeviceMetricsOverride", { width: 960, height: 640, deviceScaleFactor: 0, mobile: false });
    await w.waitUntil("document.querySelectorAll(\"[data-testid='workbench-rail']\").length === 0", 10_000);
    const narrow = await w.page.evaluate<{ overflow: number }>(
      "(() => ({ overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth }))()",
    );
    expect(narrow.overflow).toBeLessThanOrEqual(1);
    await w.clickWhenVisible({ role: "button", name: "筛选与协作者" });
    await w.waitUntil("document.querySelectorAll(\"[data-testid='workbench-rail-overlay']\").length === 1", 10_000);
    await w.waitForText("目标范围", 10_000);
    await w.waitForText("试点目标", 10_000);
    await w.screenshot("w04-960-rail-overlay");
    await w.press("Escape");
    await w.waitUntil("document.querySelectorAll(\"[data-testid='workbench-rail-overlay']\").length === 0", 10_000);

    // 真实长按整行跨优先级拖拽排序：恢复宽屏，把 P2「普通任务甲」长按拖到 P1「发布战役」之上。
    // 校验四件事：1) 松手不误触打开详情；2) DOM 顺序立刻更新且不弹回；3) 落库持久；4) 轻点仍能正常进详情。
    await w.page.send("Emulation.clearDeviceMetricsOverride");
    await w.waitUntil("document.querySelectorAll(\"[data-testid='workbench-rail']\").length === 1", 10_000);
    await w.waitForText("发布战役", 10_000);

    const readOrder = (): Promise<string[]> =>
      w.page.evaluate<string[]>(
        `(() => Array.from(document.querySelectorAll("article[data-resource-ref^='task:']")).map((el) => el.getAttribute("data-resource-ref") ?? ""))()`,
      );
    const beforeOrder = await readOrder();
    expect(beforeOrder.indexOf("task:t-root-a")).toBeLessThan(beforeOrder.indexOf("task:t-plain"));

    const srcBox = await w.box({ role: "button", name: "查看任务 普通任务甲" });
    const dstBox = await w.box({ role: "button", name: "查看任务 发布战役" });
    expect(srcBox).not.toBeNull();
    expect(dstBox).not.toBeNull();
    const sx = srcBox!.x + srcBox!.width * 0.35;
    const sy = srcBox!.y + srcBox!.height / 2;
    const dx = dstBox!.x + dstBox!.width * 0.35;
    const dy = dstBox!.y + 4;

    await w.page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: sx, y: sy, button: "none" });
    await w.page.send("Input.dispatchMouseEvent", { type: "mousePressed", x: sx, y: sy, button: "left", buttons: 1, clickCount: 1 });
    // 长按超过 180ms 激活拖拽
    await new Promise((resolve) => setTimeout(resolve, 260));
    const steps = 10;
    for (let i = 1; i <= steps; i += 1) {
      const mx = sx + ((dx - sx) * i) / steps;
      const my = sy + ((dy - sy) * i) / steps;
      await w.page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: mx, y: my, button: "left", buttons: 1 });
      await new Promise((resolve) => setTimeout(resolve, 18));
    }
    await w.page.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: dx, y: dy, button: "left", buttons: 0, clickCount: 1 });

    // 1) 松手绝不误开详情；2) 顺序立即变成 t-plain 在 t-root-a 之前且不弹回
    await w.waitUntil(
      `(() => { const ids = Array.from(document.querySelectorAll("article[data-resource-ref^='task:']")).map((el) => el.getAttribute("data-resource-ref")); return ids.indexOf("task:t-plain") >= 0 && ids.indexOf("task:t-plain") < ids.indexOf("task:t-root-a"); })()`,
      10_000,
    );
    expect(await w.count({ css: "[data-testid='task-workbench-detail']" })).toBe(0);
    // 等 1s 超过 600ms 延迟的 domainChanged 刷新，确认绝不弹回原位！
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    const afterStableOrder = await readOrder();
    expect(afterStableOrder.indexOf("task:t-plain")).toBeLessThan(afterStableOrder.indexOf("task:t-root-a"));
    await w.screenshot("w04-after-drag-reorder");

    // 3) 服务端数据库真实落库顺位
    const persisted = await app.bridge<{ readonly items: ReadonlyArray<{ readonly id: string }> }>(
      "goals.pageTasks({ rootOnly: true, sortBy: \"default\", limit: 20 })",
    );
    const persistedIds = persisted.items.map((item) => item.id);
    expect(persistedIds.indexOf("t-plain")).toBeLessThan(persistedIds.indexOf("t-root-a"));

    // 4) 轻点同一行仍然直接进入详情
    await w.clickWhenVisible({ role: "button", name: "查看任务 普通任务甲" });
    await w.waitForText("任务定义", 10_000);
    expect(seeded.goalId).toBe("g-seed");
  } finally {
    await finish(app);
  }
}, 180_000);
