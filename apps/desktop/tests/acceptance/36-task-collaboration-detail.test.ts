import { join } from "node:path";
import { expect, test } from "vitest";
import { createClient } from "@libsql/client";
import { openJinnDatabase } from "../../src/main/storage/database";
import { TaskService } from "../../src/main/domain/taskService";
import { TaskRepository } from "../../src/main/storage/taskRepository";
import { JinnRepositories } from "../../src/main/storage/repositories";
import { addCustomProviderThroughSettings } from "./harness/flows";
import { finish, launchApp, makeDirs, type AppDirs } from "./harness/launchApp";

/**
 * C06b real-app acceptance: one collaborated Task opened from BOTH entries shows the same card;
 * the batched list projection and the 待我处理 filter; the four states; keyboard and focus return;
 * 960px single column; a stale-card conflict keeps the person's input; a paused card with a
 * still-working job says so and dispatches nothing new; the user verdict and its receipt are
 * re-readable afterwards.
 */

const actor = { kind: "agent" as const, id: "main-agent", displayName: "主 Agent" };
const userReviewer = { kind: "user" as const, id: "owner", displayName: "Owner" };
const partnerReviewer = { kind: "partner" as const, id: "reviewer-b", displayName: "验收伙伴乙" };
const payload = { schemaVersion: 1 as const, fields: {} };
const digest = (key: string): string => `digest:${key}`;

interface Seeded {
  readonly needsMeTaskId: string;
  readonly conflictTaskId: string;
  readonly pausedWorkingTaskId: string;
}

async function seedCollaboration(dirs: AppDirs): Promise<Seeded> {
  const db = await openJinnDatabase(join(dirs.userData, "jinn-v2.sqlite"));
  const tasks = new TaskRepository(db.client);
  const service = new TaskService(tasks, undefined, undefined, undefined, undefined, undefined);
  try {
    await db.client.execute({
      sql: "INSERT INTO threads (id, title, partner_id, pi_session_path, updated_at) VALUES ('th-seed', '试点对话', 'boss', '/s.jsonl', 'now')",
      args: [],
    });
    await db.client.execute({
      sql: "INSERT INTO goals (id, title, objective, success_criteria, status, thread_id, updated_at) VALUES ('g-seed', '试点目标', '验证协作界面', '界面可用', 'active', 'th-seed', 'now')",
      args: [],
    });
    await db.client.execute({
      sql: "INSERT INTO approvals (id, thread_id, partner_id, tool_name, action_summary, payload_json, idempotency_key, status, created_at) VALUES ('appr-seed', 'th-seed', 'boss', 'terminal_exec', '一条待审批', '{}', 'k-seed', 'pending', 'now')",
      args: [],
    });
    await db.client.execute({
      sql: "INSERT INTO partner_jobs (id, parent_thread_id, partner_id, runtime, prompt, cwd, expected_output, context_refs_json, dispatch_manifest_json, external_session_id, status, result_summary, artifacts_json, token_usage_json, created_at, finished_at) VALUES ('job-seed-live', 'th-seed', 'worker-a', 'fake', 'p', '/tmp', null, '[]', '{}', null, 'running', null, '[]', null, 'now', null)",
      args: [],
    });

    const seed = async (taskId: string, title: string, options: { reviewer: typeof userReviewer | typeof partnerReviewer; delivery?: boolean; pausedWorking?: boolean }): Promise<void> => {
      await service.upsertTask({ id: taskId, title, threadId: "th-seed", goalId: "g-seed" });
      await tasks.createCollaboration({
        taskId, phase: "plan", actor, operationId: `arrange:${taskId}`, requestDigest: digest(`arrange:${taskId}`),
        roles: {
          schemaVersion: 1, proposer: null, registeredBy: actor, planner: null,
          executor: { kind: "partner", id: "worker-a", displayName: "执行伙伴甲" },
          reviewer: options.reviewer,
        },
        criteria: {
          schemaVersion: 1,
          items: [
            { id: "crit-total", text: "汇总数字为 160" },
            { id: "crit-details", text: "两条明细可复算" },
          ],
        },
        payload,
      });
      const started = await tasks.appendCollaborationEvent({
        taskId, expectedRevision: 1, kind: "start", actor,
        operationId: `start:${taskId}`, requestDigest: digest(`start:${taskId}`),
        payload: { schemaVersion: 1, fields: { reworkLimit: 2 } },
        snapshotPatch: { phase: "execute", startedEventId: "self" },
      });
      let revision = started.event.seq;
      if (options.delivery) {
        const delivered = await tasks.appendCollaborationEvent({
          taskId, expectedRevision: revision, kind: "delivery", actor,
          operationId: `delivery:${taskId}`, requestDigest: digest(`delivery:${taskId}`),
          payload: { schemaVersion: 1, fields: { items: [], manifestSha256: "m" } },
          snapshotPatch: { phase: "review", deliveryEventId: "self" },
        });
        revision = delivered.event.seq;
      }
      if (options.pausedWorking) {
        await db.client.execute({
          sql: "UPDATE task_collaboration SET active_job_id = 'job-seed-live' WHERE task_id = ?",
          args: [taskId],
        });
        await tasks.appendCollaborationEvent({
          taskId, expectedRevision: revision, kind: "pause", actor,
          operationId: `pause:${taskId}`, requestDigest: digest(`pause:${taskId}`),
          payload,
          snapshotPatch: { hold: "paused", holdReason: null },
        });
      }
    };

    // 轮到你验收的卡、可制造版本冲突的卡、暂停但执行者仍在收尾的卡、伙伴验收的卡、普通任务。
    await seed("t-monthly", "月报汇总", { reviewer: userReviewer, delivery: true });
    await seed("t-weekly", "周报整理", { reviewer: userReviewer, delivery: true });
    await seed("t-patrol", "环境巡检", { reviewer: partnerReviewer, pausedWorking: true });
    await seed("t-code", "代码评审", { reviewer: partnerReviewer, delivery: true });
    await service.upsertTask({ id: "t-plain", title: "普通任务", threadId: "th-seed", goalId: "g-seed" });
    return { needsMeTaskId: "t-monthly", conflictTaskId: "t-weekly", pausedWorkingTaskId: "t-patrol" };
  } finally {
    db.close();
  }
}

test("C06b 多入口同卡、待我处理、逐项验收、冲突保留输入、暂停晚到、960px、键盘", async () => {
  const dirs = makeDirs();
  const seeded = await seedCollaboration(dirs);
  const app = await launchApp({ dirs });
  try {
    const w = app.window;
    await addCustomProviderThroughSettings(w, app.model.url ?? "");
    app.model.clear();

    // 列表投影：库页行显示协作摘要；待我处理筛选只留轮到本人的卡（计数在分页前聚合）。
    await w.clickWhenVisible({ name: "任务与产物" });
    await w.waitForText("月报汇总", 15_000);
    await w.waitForText("等你逐项验收本次交付", 10_000);
    await w.screenshot("c06b-library-rows");
    await w.clickWhenVisible({ name: "待我处理" });
    // 两张用户验收卡都在「待我处理」里（计数在分页前聚合）；伙伴验收卡与普通任务不在。
    await w.waitUntil("document.querySelectorAll(\"[data-testid='collab-row-summary']\").length === 2", 15_000);
    const body = await w.page.evaluate<string>("document.body.innerText");
    expect(body).toContain("周报整理");
    expect(body).not.toContain("代码评审");
    expect(body).not.toContain("普通任务");

    // 详情（入口一：库页）：固定进展句 + 未判定清单 + 验收表单；审批留在对话，提供跳转。
    await w.clickWhenVisible({ role: "button", name: "查看任务 月报汇总" });
    await w.waitForText("需要你处理", 15_000);
    await w.waitForText("等你逐项验收本次交付", 10_000);
    await w.waitForText("查看对话审批", 10_000);
    await w.waitForText("汇总数字为 160", 10_000);
    const detailBody = await w.page.evaluate<string>("document.body.innerText");
    expect(detailBody).toContain("未判定");
    expect(detailBody).not.toContain("revision");
    expect(detailBody).not.toContain("hold");
    await w.screenshot("c06b-detail-needs-me");

    // 逐项验收：直接提交被客户端预检拦下，输入保留。
    await w.clickWhenVisible({ name: "提交验收结论" });
    await w.waitForText("还有未判定的标准", 10_000);
    await w.screenshot("c06b-verdict-incomplete");

    // 键盘：Tab 到第一个判定按钮，Enter 选中「通过」，焦点管理可用。
    const firstDecision = { role: "button", name: "通过" } as const;
    await w.focus(firstDecision);
    await w.press("Enter");
    const pressed = await w.page.evaluate<string>(
      `(() => { const b = [...document.querySelectorAll("button")].find((x) => x.textContent?.trim() === "通过"); return b?.getAttribute("aria-pressed") ?? "none"; })()`,
    );
    expect(pressed).toBe("true");

    // 完成月报汇总的完整两项逐条验收并提交：成功回执 + 清单落「通过」，可回查。
    const decideAll = async (): Promise<void> => {
      for (const index of [0, 1]) {
        await w.page.send("Runtime.evaluate", {
          expression: `(() => {
            const reasons = [...document.querySelectorAll("input[aria-label^='判定理由']")];
            const buttons = [...document.querySelectorAll("button")].filter((b) => b.textContent?.trim() === "通过");
            if (buttons[${index}] && buttons[${index}].getAttribute("aria-pressed") !== "true") buttons[${index}].click();
            reasons[${index}].focus();
          })()`,
        });
        await w.page.send("Input.insertText", { text: "逐项核对一致" });
        await w.page.send("Runtime.evaluate", {
          expression: `(() => { const inputs = [...document.querySelectorAll("input[aria-label^='证据引用']")]; inputs[${index}].focus(); })()`,
        });
        await w.page.send("Input.insertText", { text: "file:report.md" });
      }
    };
    await decideAll();
    await w.clickWhenVisible({ name: "提交验收结论" });
    await w.waitForText("验收结论已记录", 15_000);
    await w.waitForText("通过", 10_000);
    await w.screenshot("c06b-verdict-recorded");

    // 冲突保留输入：另开一张卡的表单，两项都填好后外部把卡推进，再提交 → 冲突横幅 + 输入仍在。
    await w.press("Escape");
    await w.waitForText("任务与产物", 10_000);
    await w.clickWhenVisible({ role: "button", name: "查看任务 周报整理" });
    await w.waitForText("需要你处理", 15_000);
    const fillAll = async (): Promise<void> => {
      await w.page.send("Runtime.evaluate", {
        expression: `(() => {
          const reason = [...document.querySelectorAll("input[aria-label^='判定理由']")];
          const evidence = [...document.querySelectorAll("input[aria-label^='证据引用']")];
          const passes = [...document.querySelectorAll("button")].filter((b) => b.textContent?.trim() === "通过" && b.getAttribute("aria-pressed") !== "true");
          return [reason.length, evidence.length, passes.length].join("/");
        })()`,
      });
      // 两项都选「通过」；「证据引用」输入框在选中后才出现，逐项填理由与证据。
      const decide = async (index: number): Promise<void> => {
        await w.page.send("Runtime.evaluate", {
          expression: `(() => { const buttons = [...document.querySelectorAll("button")].filter((b) => b.textContent?.trim() === "通过"); buttons[${index}].click(); })()`,
        });
        await w.page.send("Runtime.evaluate", {
          expression: `(() => { const inputs = [...document.querySelectorAll("input[aria-label^='判定理由']")]; inputs[${index}].focus(); })()`,
        });
        await w.page.send("Input.insertText", { text: "首轮核对一致" });
        await w.page.send("Runtime.evaluate", {
          expression: `(() => { const inputs = [...document.querySelectorAll("input[aria-label^='证据引用']")]; inputs[${index}].focus(); })()`,
        });
        await w.page.send("Input.insertText", { text: "file:report.md" });
      };
      await decide(0);
      await decide(1);
    };
    await fillAll();
    const filled = await w.page.evaluate<string>(
      `(() => { const first = document.querySelector("input[aria-label^='判定理由']"); return first instanceof HTMLInputElement ? first.value : ""; })()`,
    );
    expect(filled).toBe("首轮核对一致");
    // 外部推进（可信 IPC 同一道门），随后弹窗内的提交必然版本过期。
    const outsideCard = await app.bridge<{ readonly card: { readonly revision: number } }>(
      `goals.taskCollaboration(${JSON.stringify(seeded.conflictTaskId)})`,
    );
    await app.bridge<{ readonly ok: boolean }>(
      `goals.pauseTaskCollaboration(${JSON.stringify(seeded.conflictTaskId)}, { expectedRevision: ${outsideCard.card.revision}, operationId: "ext-pause-1" })`,
    );
    await w.clickWhenVisible({ name: "提交验收结论" });
    await w.waitForText("任务安排已更新", 10_000);
    const kept = await w.page.evaluate<string>(
      `(() => { const first = document.querySelector("input[aria-label^='判定理由']"); return first instanceof HTMLInputElement ? first.value : ""; })()`,
    );
    expect(kept).toBe("首轮核对一致");
    await w.screenshot("c06b-conflict-kept-input");
    // 主动刷新重核：横幅与草稿一起清空，卡片以最新状态呈现（外部暂停可见）。
    await w.clickWhenVisible({ name: "刷新重核" });
    await w.waitForText("已暂停", 10_000);
    const afterRefresh = await w.page.evaluate<string>(
      `(() => { const first = document.querySelector("input[aria-label^='判定理由']"); return first instanceof HTMLInputElement ? first.value : "no-input"; })()`,
    );
    expect(afterRefresh).toBe("no-input");
    await w.press("Escape");
    // 关掉「待我处理」筛选：两张用户验收卡都已处理完，不关就看不到后面的卡。
    await w.clickWhenVisible({ name: "待我处理" });
    await w.waitForText("环境巡检", 10_000);

    // 暂停后晚到可见：暂停 + 执行者仍在收尾是单独一句；且没有新增派发。
    await w.clickWhenVisible({ role: "button", name: "查看任务 环境巡检" });
    await w.waitForText("已暂停新工作；执行者仍在收尾", 15_000);
    const db = createClient({ url: `file:${join(dirs.userData, "jinn-v2.sqlite")}` });
    try {
      const jobs = await db.execute({ sql: "SELECT COUNT(*) AS n FROM partner_jobs", args: [] });
      expect(Number(jobs.rows[0]!.n)).toBe(1);
    } finally {
      db.close();
    }
    await w.press("Escape");

    // 入口二：目标列表打开同一张卡（已结算的月报汇总仍能看到验收结论回执）。
    await w.clickWhenVisible({ nameContains: "目标与定时任务", role: "button" });
    await w.waitForText("试点目标", 15_000);
    // 行摘要收在折叠的任务列表里：展开后再读。
    if (!(await w.exists({ role: "button", name: "查看任务 月报汇总" }))) {
      await w.clickWhenVisible({ role: "button", nameContains: "关联任务", within: { css: '[data-resource-ref="goal:g-seed"]' } });
    }
    await w.waitForText("第 1 次交付", 15_000);
    await w.clickWhenVisible({ role: "button", name: "查看任务 月报汇总" });
    await w.waitForText("协作进展", 15_000);
    const settledBody = await w.page.evaluate<string>("document.body.innerText");
    expect(settledBody).toContain("通过");
    await w.screenshot("c06b-goal-entry-same-card");

    // 深色与 960px：统一全幅详情单列滚动、不出窗（已移除旧 TaskDetailDialog 弹窗）。
    await w.page.send("Runtime.evaluate", { expression: "document.documentElement.classList.add('dark')" });
    await w.screenshot("c06b-detail-dark");
    await w.page.send("Emulation.setDeviceMetricsOverride", { width: 960, height: 640, deviceScaleFactor: 0, mobile: false });
    const detailBox = await w.page.evaluate<{ x: number; width: number } | null>(
      `(() => { const el = document.querySelector("[data-testid='task-workbench-detail']"); if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.x, width: r.width }; })()`,
    );
    expect(detailBox).not.toBeNull();
    expect(detailBox!.x).toBeGreaterThanOrEqual(0);
    expect(detailBox!.x + detailBox!.width).toBeLessThanOrEqual(960);
    await w.screenshot("c06b-detail-narrow-960");

    // 成功回执可回查：库页关闭弹窗后，验收结论仍在卡上。
    const verdictCheck = await app.bridge<{ checklist: readonly { decision: string | null }[] }>(
      `goals.taskCollaboration(${JSON.stringify(seeded.needsMeTaskId)})`,
    );
    expect(verdictCheck.checklist.every((item) => item.decision === "pass")).toBe(true);
  } finally {
    await finish(app);
  }
}, 180_000);

test("C06b 读取失败四态：三段式错误 + 重试恢复；空态区分无需你处理", async () => {
  const dirs = makeDirs();
  await seedCollaboration(dirs);
  const app = await launchApp({
    dirs,
    // W03 moved the detail read to the workbench aggregate; the fault plan follows the channel.
    env: { JINN_TEST_FAIL_IPC: "jinn:tasks:workbenchDetail:1" },
  });
  try {
    const w = app.window;
    await addCustomProviderThroughSettings(w, app.model.url ?? "");
    app.model.clear();
    await w.clickWhenVisible({ name: "任务与产物" });
    await w.waitForText("月报汇总", 15_000);
    await w.clickWhenVisible({ role: "button", name: "查看任务 月报汇总" });
    // 第一次读取按故障计划失败：三段式错误。
    await w.waitForText("读取任务详情失败", 15_000);
    await w.screenshot("c06b-detail-error-state");
    // 重试恢复为成功态。
    await w.clickWhenVisible({ name: "重试" });
    await w.waitForText("协作进展", 15_000);
    await w.press("Escape");

    // 无需你处理的空态：月报验收通过、周报被暂停后，再筛「待我处理」就没有卡了；
    // 文案与「无匹配」不同。
    const monthlyCard = await app.bridge<{ readonly card: { readonly revision: number } }>(`goals.taskCollaboration("t-monthly")`);
    await app.bridge<{ readonly status: string }>(`goals.applyUserTaskVerdict("t-monthly", { expectedRevision: ${monthlyCard.card.revision}, operationId: "ui-verdict-empty-1", items: [
      { criterionId: "crit-total", decision: "pass", reason: "核对一致", evidenceRefs: ["file:report.md"] },
      { criterionId: "crit-details", decision: "pass", reason: "核对一致", evidenceRefs: ["file:report.md"] },
    ] })`);
    const weeklyCard = await app.bridge<{ readonly card: { readonly revision: number } }>(`goals.taskCollaboration("t-weekly")`);
    await app.bridge<{ readonly ok: boolean }>(`goals.pauseTaskCollaboration("t-weekly", { expectedRevision: ${weeklyCard.card.revision}, operationId: "ui-pause-empty-1" })`);
    await w.clickWhenVisible({ name: "待我处理" });
    await w.waitForText("没有需要你处理的任务", 15_000);
    await w.screenshot("c06b-needs-me-empty");
  } finally {
    await finish(app);
  }
}, 120_000);
