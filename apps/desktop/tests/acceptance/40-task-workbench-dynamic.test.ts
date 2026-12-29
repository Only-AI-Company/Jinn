import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { expect, test } from "vitest";
import { openJinnDatabase } from "../../src/main/storage/database";
import { TaskService } from "../../src/main/domain/taskService";
import { TaskRepository } from "../../src/main/storage/taskRepository";
import type { CollaborationCriteria, CollaborationSubject } from "../../src/shared/domain";
import { addCustomProviderThroughSettings, currentThread, toolNames, turnOpeningWords } from "./harness/flows";
import { finish, launchApp, makeDirs, type AppDirs, type LaunchedApp } from "./harness/launchApp";
import { ScriptedModel } from "./harness/scriptedModel";

/**
 * W05 real-app acceptance (V2.1 §6 :249, W00 矩阵 §3 W05 行): the four collaboration FORMS and
 * their user-visible F3/F4/F5 semantics, on the real app with real IPC and real restarts.
 *
 * Coverage split (the W00 matrix named `38-task-workbench-dynamic`; by then W03/W04 had taken
 * 38/39, so the dynamic acceptance lands as 40):
 * - 免验收外部委派 (reviewer: null): seeded like C06c through the repo's own dispatch/receipt
 *   entries (same occupancy and uniqueness invariants as a real dispatch), settled through the
 *   TRUSTED USER settle door; verdict/review doors refuse fail-closed; 普通极简任务 completes
 *   through the UI; an input ref pointing into a protected path is registered (syntax gate) and
 *   then shown 不可用 with the deny reason — the door is grammar, never a grant (§4.2).
 * - 独立验收退回/重交/通过: the person is the reviewer; the verdict form drives 退回 → (offline
 *   re-delivery) → 通过 → settle across a REAL app restart (零重复派单: job/dispatch counts).
 * - 多阶段并行与一次性解锁 + 崩溃恢复: two parallel stage members complete through the UI; the
 *   next stage wakes the REAL main-Agent conversation; a failed wake (scripted model error)
 *   keeps 等待启动 and writes no mark; a crash between commit and wake is repaired on the next
 *   boot — delivered once, `unlocked` with the SAME flow version (F1), exactly one persistent
 *   mark whose title says 已就绪 (F4: readiness, never 执行中).
 *
 * NOT in automation (recorded in the W05 acceptance report, as in C06c): the real partner
 * runtimes (Codex / Claude Code) never execute here — dispatch/receipt are seeded through the
 * repo entries a real dispatch uses; a real blind test stays gated on授权.
 */

interface StageView {
  readonly id: string;
  readonly label: string;
  readonly unlockStatus: "locked" | "pending_wake" | "unlocked";
  readonly unlockKey: string | null;
  readonly unlockedAt: string | null;
}

interface FlowDetailView {
  readonly task: {
    readonly id: string;
    readonly status: string;
    readonly flowVersion: number;
    readonly stages: { readonly items: readonly StageView[] } | null;
  };
}

interface CollabCardView {
  readonly card: { readonly revision: number; readonly phase: string };
}

interface NotificationRecord {
  readonly id: string;
  readonly groupKey: string;
  readonly kind: string;
  readonly title: string;
  readonly status: string;
}

type Bridge = <T>(call: string) => Promise<T>;

const agentActor: CollaborationSubject = { kind: "agent", id: "main-agent", displayName: "主 Agent" };
const ownerUser: CollaborationSubject = { kind: "user", id: "owner", displayName: "Owner" };
const partnerExecutor: CollaborationSubject = { kind: "partner", id: "w-accept", displayName: "执行伙伴甲" };
const payload = { schemaVersion: 1 as const, fields: {} };
const digest = (key: string): string => `digest:${key}`;

/** The isolated profile gets the boss plus one enabled worker so arrange can name a real partner. */
function seedPartners(dirs: AppDirs, includeReviewer = false): void {
  mkdirSync(dirs.jinnHome, { recursive: true });
  const partners = [
    {
      id: "boss", name: "Jinn", role: "boss", runtime: "pi-session", description: "主 Agent", model: null,
      promptFile: "partners/boss.md", allowedTools: null, defaultSkills: [], defaultCwd: null, enabled: true,
    },
    {
      id: partnerExecutor.id, name: partnerExecutor.displayName, role: "worker", runtime: "pi-session",
      description: "验收用执行伙伴", model: null, promptFile: "partners/w-accept.md",
      allowedTools: null, defaultSkills: [], defaultCwd: null, enabled: true,
    },
  ];
  const reviewer = {
    ...partners[1]!, id: "review", name: "核验伙伴", promptFile: "partners/review.md", readOnlyWorkspace: true,
  };
  if (includeReviewer) partners.push(reviewer);
  writeFileSync(join(dirs.jinnHome, "partners.json"), JSON.stringify(partners, null, 2));
}

function fileExists(path: string): boolean {
  try {
    readFileSync(path);
    return true;
  } catch {
    return false;
  }
}

function readNotifications(dirs: AppDirs): readonly NotificationRecord[] {
  const file = join(dirs.jinnHome, "notifications.json");
  if (!fileExists(file)) return [];
  const parsed = JSON.parse(readFileSync(file, "utf8")) as { records?: readonly NotificationRecord[] };
  return parsed.records ?? [];
}

type DbClient = Awaited<ReturnType<typeof openJinnDatabase>>["client"];

/** Opens the profile's own database, seeds the conversation/goal rows, runs `run`, closes. */
async function withTaskDb<T>(dirs: AppDirs, run: (tasks: TaskRepository, service: TaskService, client: DbClient) => Promise<T>): Promise<T> {
  const db = await openJinnDatabase(join(dirs.userData, "jinn-v2.sqlite"));
  const tasks = new TaskRepository(db.client);
  const service = new TaskService(tasks, undefined, undefined, undefined, undefined, undefined);
  try {
    await db.client.execute({
      sql: "INSERT OR IGNORE INTO threads (id, title, partner_id, pi_session_path, updated_at) VALUES ('th-seed', '试点对话', 'boss', '/s.jsonl', 'now')",
      args: [],
    });
    await db.client.execute({
      sql: "INSERT OR IGNORE INTO goals (id, title, objective, success_criteria, status, thread_id, updated_at) VALUES ('g-seed', '试点目标', '验证工作台动态流程', '四形态可用', 'active', 'th-seed', 'now')",
      args: [],
    });
    return await run(tasks, service, db.client);
  } finally {
    db.close();
  }
}

async function arrangeCard(
  tasks: TaskRepository,
  input: { readonly taskId: string; readonly reviewer: CollaborationSubject | null; readonly criteria: CollaborationCriteria },
): Promise<number> {
  const created = await tasks.createCollaboration({
    taskId: input.taskId,
    phase: "plan",
    actor: agentActor,
    operationId: `arrange:${input.taskId}`,
    requestDigest: digest(`arrange:${input.taskId}`),
    roles: { schemaVersion: 1, proposer: null, registeredBy: agentActor, planner: null, executor: partnerExecutor, reviewer: input.reviewer },
    criteria: input.criteria,
    payload,
  });
  const started = await tasks.appendCollaborationEvent({
    taskId: input.taskId, expectedRevision: created.event.seq, kind: "start", actor: agentActor,
    operationId: `start:${input.taskId}`, requestDigest: digest(`start:${input.taskId}`),
    payload: { schemaVersion: 1, fields: { reworkLimit: 2 } },
    snapshotPatch: { phase: "execute", startedEventId: "self" },
  });
  return started.event.seq;
}

/** One real-shaped partner job: the row, the dispatch, the terminal write, the receipt. */
async function partnerRound(
  client: DbClient,
  tasks: TaskRepository,
  input: { readonly taskId: string; readonly jobId: string; readonly revision: number },
): Promise<number> {
  await client.execute({
    sql: "INSERT INTO partner_jobs (id, parent_thread_id, partner_id, runtime, prompt, cwd, expected_output, context_refs_json, dispatch_manifest_json, external_session_id, status, result_summary, artifacts_json, token_usage_json, created_at, finished_at) VALUES (?, 'th-seed', ?, 'pi-session', 'p', '/tmp', null, '[]', '{}', null, 'completed', 'done', '[]', null, 'now', 'now')",
    args: [input.jobId, partnerExecutor.id],
  });
  const dispatched = await tasks.beginCollaborationDispatch({
    taskId: input.taskId, jobId: input.jobId, expectedRevision: input.revision, actor: agentActor,
    operationId: `dispatch:${input.jobId}`, requestDigest: digest(`dispatch:${input.jobId}`), payload,
  });
  const received = await tasks.recordCollaborationReceipt({
    taskId: input.taskId, jobId: input.jobId, expectedRevision: dispatched.event.seq, relatedEventId: dispatched.event.id,
    actor: agentActor, operationId: `receipt:${input.jobId}`, requestDigest: digest(`receipt:${input.jobId}`),
    payload: { schemaVersion: 1, fields: { status: "completed" } },
  });
  return received.event.seq;
}

/** The REAL delivery door (service): register the delivery, then — for reviewed cards — hand it in. */
async function deliverAndRequestReview(
  service: TaskService,
  tasks: TaskRepository,
  input: { readonly taskId: string; readonly round: number; readonly requestReview: boolean },
): Promise<void> {
  const card = await tasks.getCollaboration(input.taskId);
  if (!card) throw new Error(`任务 ${input.taskId} 的协作卡丢失`);
  await service.recordCollaborationDelivery({
    taskId: input.taskId, expectedRevision: card.revision, actor: agentActor,
    operationId: `delivery:${input.taskId}:${input.round}`, requestDigest: digest(`delivery:${input.round}`),
    items: [{ purpose: "对账单", ref: `report-${input.round}.md`, text: `第 ${input.round} 轮对账结果` }],
  });
  if (!input.requestReview) return;
  await service.requestCollaborationReview({
    taskId: input.taskId, actor: agentActor,
    operationId: `review:${input.taskId}:${input.round}`, requestDigest: digest(`review:${input.round}`), payload,
  });
}

async function refused(promise: Promise<unknown>, needle: string): Promise<string> {
  try {
    await promise;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    expect(message).toContain(needle);
    return message;
  }
  throw new Error(`预期被拒绝的调用成功了（应包含「${needle}」）`);
}

async function pollStage(
  bridge: Bridge,
  taskId: string,
  label: string,
  want: StageView["unlockStatus"],
  timeoutMs: number,
): Promise<StageView> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const detail = await bridge<FlowDetailView>(`goals.getTaskWorkbenchDetail(${JSON.stringify(taskId)})`);
    const stage = detail.task.stages?.items.find((item) => item.label === label);
    if (stage && stage.unlockStatus === want) return stage;
    if (Date.now() >= deadline) {
      throw new Error(`轮询超时（${timeoutMs} ms）：任务 ${taskId} 的阶段「${label}」未到达 ${want}。`);
    }
    await new Promise((resolve) => setTimeout(resolve, 800));
  }
}

// ---------------------------------------------------------------------------
// 形态二：免验收外部委派；形态外的普通极简任务；输入资料越权拦截；键盘打开；空态；看板四列。
// ---------------------------------------------------------------------------

test("W05 免验收外部委派：免验收卡无验收表单、fail-closed、免验收结算；普通极简任务 UI 完成；输入资料越权拦截", async () => {
  const dirs = makeDirs();
  seedPartners(dirs);
  await withTaskDb(dirs, async (tasks, service, client) => {
    await service.upsertTask({ id: "t-plain", title: "记一笔待办", threadId: "th-seed", goalId: "g-seed", description: "把本周发票整理归档。", acceptanceCriteria: "发票齐全。", progressSummary: "已开始。" });
    await service.upsertTask({ id: "t-rf", title: "月度汇总", threadId: "th-seed", goalId: "g-seed" });
    const revision = await arrangeCard(tasks, {
      taskId: "t-rf",
      reviewer: null,
      criteria: { schemaVersion: 1, items: [{ id: "crit-sum", text: "汇总口径一致" }, { id: "crit-detail", text: "含已支付明细" }] },
    });
    const afterJob = await partnerRound(client, tasks, { taskId: "t-rf", jobId: "job-rf-1", revision });
    void afterJob;
    await deliverAndRequestReview(service, tasks, { taskId: "t-rf", round: 1, requestReview: false });
  });

  const app = await launchApp({ dirs });
  try {
    const w = app.window;

    // 普通极简任务：键盘 Enter 打开全幅详情；四卡片骨架、零协作槽位、零阶段骨架；
    // Linear 直接就地编辑（零「编辑任务」按钮，零「下一步/卡点/进度检查点」表单）。
    await w.clickWhenVisible({ name: "任务与产物" });
    await w.waitForText("记一笔待办", 15_000);
    await w.focus({ role: "button", name: "查看任务 记一笔待办" });
    await w.press("Enter");
    await w.waitForText("任务定义", 15_000);
    const plainBody = await w.page.evaluate<string>("document.body.innerText");
    expect(plainBody).toContain("关系与拆解");
    expect(plainBody).toContain("资源与产物");
    expect(plainBody).toContain("评审与推进");
    expect(plainBody).not.toContain("协作进展");
    expect(plainBody).not.toContain("阶段与子任务");
    expect(plainBody).not.toContain("编辑任务");
    expect(plainBody).not.toContain("下一步");
    expect(plainBody).not.toContain("进度检查点");
    expect(plainBody).not.toContain("阻塞原因");
    await w.screenshot("w05-plain-minimal");

    // 直接就地编辑：点击标题立即编辑回车保存 + 1-click 分段优先级胶囊一键切换立即落库（零下拉框、零「编辑→保存」模式墙）。
    await w.clickWhenVisible({ role: "button", name: "点击直接编辑任务标题" });
    await w.fill({ css: "input[aria-label='编辑任务标题']" }, "记一笔待办（已改名）");
    await w.press("Enter");
    await w.waitForText("标题已保存", 10_000);
    const renamed = await app.bridge<{ task: { title: string } }>("goals.getTaskWorkbenchDetail(\"t-plain\")");
    expect(renamed.task.title).toBe("记一笔待办（已改名）");
    await w.clickWhenVisible({ role: "button", name: "P1 高优" });
    await w.waitForText("优先级已更新", 10_000);
    const inlineEdited = await app.bridge<{ readonly task: { readonly title: string; readonly priority: number } }>(
      "goals.getTaskWorkbenchDetail(\"t-plain\")",
    );
    expect(inlineEdited.task.title).toBe("记一笔待办（已改名）");
    expect(inlineEdited.task.priority).toBe(1);
    // 恢复原标题以便后续用例沿用
    await w.clickWhenVisible({ role: "button", name: "点击直接编辑任务标题" });
    await w.fill({ css: "input[aria-label='编辑任务标题']" }, "记一笔待办");
    await w.press("Enter");
    await w.waitForText("标题已保存", 10_000);

    // 输入资料越权拦截（§4.2）：语法门放行登记；读取侧逐 kind 拒绝，徽章 不可用 + 拒绝原因，
    // 全程零文件内容上屏。
    await w.fill({ css: "input[aria-label='新增输入资料引用']" }, "file:~/.ssh/id_rsa");
    await w.clickWhenVisible({ name: "登记" });
    await w.waitForText("已登记输入资料", 10_000);
    await w.waitForText("不可用", 10_000);
    const blockedBody = await w.page.evaluate<string>("document.body.innerText");
    expect(blockedBody).toContain("敏感凭据");
    expect(blockedBody).toContain("来源：你");
    expect(blockedBody).not.toContain("PRIVATE KEY");
    await w.screenshot("w05-input-ref-blocked");
    await w.press("Escape");
    await w.waitUntil("document.querySelector(\"[data-testid='task-workbench-detail']\") === null", 10_000);

    // UI 完成（用户确认）；看板四列只读投影：完成后的普通任务落到已完成列。
    await w.clickWhenVisible({ role: "button", name: "查看任务 记一笔待办" });
    await w.waitForText("任务定义", 15_000);
    await w.fill({ css: "input[aria-label='完成确认备注']" }, "本周发票已核对归档。");
    await w.clickWhenVisible({ name: "标记完成" });
    await w.waitForText("任务已标记完成（由你确认）", 10_000);
    await w.waitForText("完成确认", 10_000);
    await w.press("Escape");
    await w.waitUntil("document.querySelector(\"[data-testid='task-workbench-detail']\") === null", 10_000);
    await w.clickWhenVisible({ role: "tab", name: "看板" });
    await w.waitForText("待规划", 15_000);
    const columns = await w.page.evaluate<string[]>(
      `(() => Array.from(document.querySelectorAll("section[aria-label$='列']")).map((el) => el.getAttribute("aria-label")))()`,
    );
    expect(columns).toEqual(["待规划列", "进行中列", "验收中列", "已完成列"]);
    await w.waitUntil("document.body.innerText.includes('月度汇总')", 15_000);
    await w.waitUntil("document.body.innerText.includes('记一笔待办')", 15_000);
    await w.screenshot("w05-board-after-plain-done");
    await w.clickWhenVisible({ role: "tab", name: "列表" });

    // 免验收卡由工作流核验有效交付后自动结算。
    await w.clickWhenVisible({ role: "button", name: "查看任务 月度汇总" });
    await w.waitUntil("document.querySelector(\"[data-testid='task-workbench-detail']\")?.innerText.includes('已结算') === true", 15_000);
    const rfBody = await w.page.evaluate<string>(
      "document.querySelector(\"[data-testid='task-workbench-detail']\")?.innerText ?? \"\"",
    );
    expect(rfBody).toContain("免验收（无独立验收者）");
    expect(rfBody).not.toContain("需要你处理");
    expect(rfBody).not.toContain("提交验收结论");
    expect(rfBody).not.toContain("开启自主执行");
    expect(rfBody).not.toContain("标记完成");
    expect(rfBody).toContain("已结算");
    await w.screenshot("w05-review-free-card");

    // fail-closed：免验收卡拒绝用户验收；旧版本结算被乐观锁拒绝。
    const card = await app.bridge<CollabCardView>("goals.taskCollaboration(\"t-rf\")");
    expect(card.card.phase).toBe("settle");
    await refused(
      app.bridge(`goals.applyUserTaskVerdict("t-rf", { expectedRevision: ${card.card.revision}, operationId: "w05-verdict-refused", items: [{ criterionId: "crit-sum", decision: "pass", reason: "核对一致", evidenceRefs: ["report.md"] }] })`),
      "免验收",
    );
    await refused(
      app.bridge(`goals.settleTaskCollaboration("t-rf", { expectedRevision: 99999, operationId: "w05-settle-stale", completedNote: "不该写入。" })`),
      "请重新读取后再提交",
    );

    const settledDetail = await app.bridge<FlowDetailView>("goals.getTaskWorkbenchDetail(\"t-rf\")");
    expect(settledDetail.task.status).toBe("done");
    const settledBody = await w.page.evaluate<string>("document.body.innerText");
    expect(settledBody).toContain("已结算");
    expect(settledBody).toContain("交付与验收已核验。");
    await w.screenshot("w05-review-free-settled");
    await w.press("Escape");
    await w.waitUntil("document.querySelector(\"[data-testid='task-workbench-detail']\") === null", 10_000);

    // 真实 UI 闭环：点「新建任务」→ Jinn Switch 开启伙伴协作（1-click 验收分段 + 立即启动）→ 详情内点「调整角色」1-click 切由我验收。
    await w.clickWhenVisible({ role: "button", name: "新建任务" });
    await w.waitForText("安排外部伙伴协作（可选）", 10_000);
    await w.screenshot("w05-create-dialog-linear");
    await w.fill({ css: "input[aria-label='新任务标题']" }, "周报整理");
    await w.clickWhenVisible({ role: "switch", name: "安排外部伙伴协作" });
    await w.waitForText("执行伙伴", 10_000);
    await w.waitUntil(`Array.from(document.querySelectorAll('[aria-label="新任务验收方式"] button'))
      .some(button => button.textContent === '伙伴验收' && button.disabled)`, 10_000);
    await w.screenshot("w05-create-dialog-collab-expanded");
    await w.fill({ css: "textarea[aria-label='新任务验收标准']" }, "覆盖本周全部条目");
    await w.clickWhenVisible({ role: "switch", name: "创建后立即启动协作" });
    await w.clickWhenVisible({ role: "button", name: "创建任务" });
    await w.waitForText("免验收（无独立验收者）", 15_000);
    // The isolated profile has no model. Starting now must really dispatch, and only
    // explicit recovery may dispatch a second attempt after the failure receipt.
    await w.waitForText("继续推进", 15_000);
    const failedPanel = await w.page.evaluate<string>(`document.querySelector('[aria-label="协作进展"]')?.innerText ?? ""`);
    expect(failedPanel).toContain("待处理");
    expect(failedPanel).not.toContain("执行中");
    expect(await w.page.evaluate<string>("document.body.innerText")).not.toContain("job-wf-");
    await w.screenshot("w05-review-free-arranged-live");
    const live = createClient({ url: `file:${join(dirs.userData, "jinn-v2.sqlite")}` });
    try {
      const attempts = async (): Promise<number> => {
        const rows = await live.execute(`SELECT j.id FROM partner_jobs j
          JOIN task_collaboration_events e ON e.partner_job_id = j.id AND e.kind = 'receipt'
          JOIN tasks t ON t.id = e.task_id
          WHERE t.title = '周报整理' AND t.status = 'blocked' AND j.status = 'failed'`);
        return rows.rows.length;
      };
      expect(await attempts()).toBe(1);
      await w.clickWhenVisible({ role: "button", name: "继续推进" });
      await expect.poll(attempts, { timeout: 15_000 }).toBe(2);
      await w.waitForText("继续推进", 10_000);
      await w.screenshot("w05-explicit-retry");
    } finally {
      live.close();
    }
    await w.clickWhenVisible({ role: "button", name: "调整角色" });
    await w.waitForText("保存角色调整", 10_000);
    await w.clickWhenVisible({ role: "button", name: "由我验收" });
    await w.clickWhenVisible({ role: "button", name: "保存角色调整" });
    await w.waitForText("验收：你", 10_000);
    // 在详情页顶栏直接安全删除刚才创建的「周报整理」，验证工作台删除闭环。
    await w.clickWhenVisible({ role: "button", name: "删除任务" });
    await w.waitForText("删除任务「周报整理」？", 10_000);
    await w.clickWhenVisible({ role: "button", name: "确认删除" });
    await w.waitForText("已删除任务「周报整理」", 10_000);
    await w.waitUntil("document.querySelector(\"[data-testid='task-workbench-detail']\") === null", 10_000);

    // 零重复派单：月度汇总一次、周报整理首次及显式重试各一次。
    const db = createClient({ url: `file:${join(dirs.userData, "jinn-v2.sqlite")}` });
    try {
      const jobs = await db.execute({ sql: "SELECT COUNT(*) AS n FROM partner_jobs", args: [] });
      expect(Number(jobs.rows[0]!.n)).toBe(3);
      const dispatches = await db.execute({ sql: "SELECT COUNT(*) AS n FROM task_collaboration_events WHERE kind = 'dispatch'", args: [] });
      expect(Number(dispatches.rows[0]!.n)).toBe(1);
    } finally {
      db.close();
    }

    // 空态（四态之一）：搜索无匹配如实提示。
    await w.clickWhenVisible({ role: "tab", name: "列表" });
    await w.fill({ role: "textbox", name: "搜索任务" }, "绝不存在的任务");
    await w.waitForText("没有匹配的任务。", 10_000);
    await w.screenshot("w05-list-empty-state");
    await w.fill({ role: "textbox", name: "搜索任务" }, "");
  } finally {
    await finish(app);
  }
}, 240_000);

// ---------------------------------------------------------------------------
// 形态三：独立验收（验收者 = 本人）退回 → 重交 → 通过 → 结算，跨一次真实重启；零重复派单。
// ---------------------------------------------------------------------------

const CRIT_A = "对账总额与流水一致";
const CRIT_B = "附两条已支付明细";

test("W05 独立验收退回/重交/通过：验收表单走真实 UI，跨重启重交零重复派单；详情读取失败三段式可恢复", async () => {
  const dirs = makeDirs();
  seedPartners(dirs);
  await withTaskDb(dirs, async (tasks, service, client) => {
    await service.upsertTask({ id: "t-verify", title: "月度对账", threadId: "th-seed", goalId: "g-seed" });
    const revision = await arrangeCard(tasks, {
      taskId: "t-verify",
      reviewer: ownerUser,
      criteria: { schemaVersion: 1, items: [{ id: "crit-a", text: CRIT_A }, { id: "crit-b", text: CRIT_B }] },
    });
    const afterJob = await partnerRound(client, tasks, { taskId: "t-verify", jobId: "job-verify-1", revision });
    void afterJob;
    await deliverAndRequestReview(service, tasks, { taskId: "t-verify", round: 1, requestReview: true });
  });

  // 详情读取的第一跳按故障计划失败：三段式错误 + 重试恢复（四态之 error）。
  let current: LaunchedApp | undefined;
  try {
    current = await launchApp({ dirs, env: { JINN_TEST_FAIL_IPC: "jinn:tasks:workbenchDetail:1" } });
    let w = current.window;
    await w.clickWhenVisible({ name: "任务与产物" });
    await w.waitForText("月度对账", 15_000);
    await w.clickWhenVisible({ role: "button", name: "查看任务 月度对账" });
    await w.waitForText("读取任务详情失败", 15_000);
    const errorBody = await w.page.evaluate<string>("document.body.innerText");
    expect(errorBody).toContain("点击重试重新读取");
    expect(errorBody).toContain("任务记录与它的执行历史没有被改动");
    await w.screenshot("w05-detail-error-state");
    await w.clickWhenVisible({ name: "重试" });
    await w.waitForText("协作进展", 15_000);

    // 第一轮交付待验收：需要你处理 + 逐项判定表单。
    await w.waitForText("需要你处理", 10_000);
    await w.waitForText("第 1 次交付", 10_000);

    // 客户端预检：缺证据未填证据引用不写入（与服务端同一条规则），已填理由保留。
    await w.clickWhenVisible({ css: `[aria-label="标准判定：${CRIT_A}"] button`, nth: 2 });
    await w.fill({ css: `input[aria-label='判定理由：${CRIT_A}']` }, "数字对得上。");
    await w.clickWhenVisible({ name: "提交验收结论" });
    await w.waitForText("需要引用可核验证据", 10_000);
    expect(await w.page.evaluate<string>(
      `(() => { const el = document.querySelector("input[aria-label='判定理由：${CRIT_A}']"); return el instanceof HTMLInputElement ? el.value : ""; })()`,
    )).toBe("数字对得上。");

    // 退回：两项都退，理由 + 证据；写入后回到执行中，需要你处理消失，历史留退回依据。
    await w.clickWhenVisible({ css: `[aria-label="标准判定：${CRIT_A}"] button`, nth: 1 });
    await w.fill({ css: `input[aria-label='证据引用：${CRIT_A}']` }, "ledger.csv");
    await w.clickWhenVisible({ css: `[aria-label="标准判定：${CRIT_B}"] button`, nth: 1 });
    await w.fill({ css: `input[aria-label='判定理由：${CRIT_B}']` }, "第二条明细缺失");
    await w.fill({ css: `input[aria-label='证据引用：${CRIT_B}']` }, "ledger.csv");
    await w.clickWhenVisible({ name: "提交验收结论" });
    await w.waitForText("验收结论已记录", 10_000);
    await w.waitUntil("!document.body.innerText.includes('需要你处理')", 10_000);
    await w.waitForText("退回：第二条明细缺失", 10_000);
    await w.screenshot("w05-verdict-rejected");
    await w.press("Escape");
    await w.waitUntil("document.querySelector(\"[data-testid='task-workbench-detail']\") === null", 10_000);

    // 真实关闭进程（退回已落库），离线补第二轮执行与交付，再真实启动。
    const closeResult = await current.close();
    expect(closeResult.exit).toBe("quit");
    await withTaskDb(dirs, async (tasks, service, client) => {
      const card = await tasks.getCollaboration("t-verify");
      if (!card) throw new Error("重交前的协作卡丢失");
      await partnerRound(client, tasks, { taskId: "t-verify", jobId: "job-verify-2", revision: card.revision });
      // 重交走真实交付门（退回后的新交付清掉旧验收指针，第二轮重新轮到本人验收）。
      await deliverAndRequestReview(service, tasks, { taskId: "t-verify", round: 2, requestReview: true });
    });
    current = await launchApp({ dirs });
    w = current.window;
    await w.clickWhenVisible({ name: "任务与产物" });
    await w.waitForText("月度对账", 15_000);

    // 重启后零重复派单：两个作业、两条派发，都是故事本身的两轮。
    const db = createClient({ url: `file:${join(dirs.userData, "jinn-v2.sqlite")}` });
    try {
      const jobs = await db.execute({ sql: "SELECT id, status FROM partner_jobs ORDER BY id", args: [] });
      expect(jobs.rows.map((row) => [String(row.id), String(row.status)])).toEqual([
        ["job-verify-1", "completed"],
        ["job-verify-2", "completed"],
      ]);
      const dispatches = await db.execute({ sql: "SELECT COUNT(*) AS n FROM task_collaboration_events WHERE kind = 'dispatch'", args: [] });
      expect(Number(dispatches.rows[0]!.n)).toBe(2);
    } finally {
      db.close();
    }

    // 第二轮验收：通过（逐项理由 + 证据）→ 验收通过等结算 → 本人结算门 → done。
    await w.clickWhenVisible({ role: "button", name: "查看任务 月度对账" });
    await w.waitForText("需要你处理", 15_000);
    await w.waitForText("第 2 次交付", 10_000);
    for (const [criterion, reason] of [[CRIT_A, "重交后总额一致"], [CRIT_B, "两条明细齐全"]] as const) {
      await w.clickWhenVisible({ css: `[aria-label="标准判定：${criterion}"] button`, nth: 0 });
      await w.fill({ css: `input[aria-label='判定理由：${criterion}']` }, reason);
      await w.fill({ css: `input[aria-label='证据引用：${criterion}']` }, "ledger.csv");
    }
    await w.clickWhenVisible({ name: "提交验收结论" });
    await w.waitForText("验收结论已记录", 10_000);
    // 通过后仍在验收阶段（等结算），但不再需要本人处理；两项标准都落「通过」。
    await w.waitUntil("!document.body.innerText.includes('需要你处理')", 10_000);
    const passedBody = await w.page.evaluate<string>("document.body.innerText");
    expect(passedBody).toContain("通过");
    await w.screenshot("w05-verdict-passed");
    await w.press("Escape");
    await w.waitUntil("document.querySelector(\"[data-testid='task-workbench-detail']\") === null", 10_000);

    const card2 = await current.bridge<CollabCardView>("goals.taskCollaboration(\"t-verify\")");
    expect(card2.card.phase).toBe("review");
    await current.bridge(
      `goals.settleTaskCollaboration("t-verify", { expectedRevision: ${card2.card.revision}, operationId: "w05-settle-verify", completedNote: "两轮验收：退回后重交通过，已结算。" })`,
    );
    const doneDetail = await current.bridge<FlowDetailView>("goals.getTaskWorkbenchDetail(\"t-verify\")");
    expect(doneDetail.task.status).toBe("done");
    await w.clickWhenVisible({ role: "button", name: "查看任务 月度对账" });
    await w.waitForText("已结算", 15_000);
    await w.waitForText("验收通过，等结算", 10_000);
    await w.screenshot("w05-verify-settled");
  } finally {
    if (current) await finish(current);
  }
}, 300_000);

// ---------------------------------------------------------------------------
// 形态四：多阶段并行成员 + 一次性解锁；崩溃恢复补唤醒且零重复派单；F4「已就绪」非「执行中」。
// ---------------------------------------------------------------------------

test("W05 多阶段并行与一次性解锁：并行成员完成恰好一次唤醒；唤醒失败保留等待启动；崩溃重启补唤醒零重复；解锁零版本递增；960px 深色", async () => {
  const dirs = makeDirs();
  const model = new ScriptedModel();
  await model.listen();

  let current: LaunchedApp | undefined;
  try {
    current = await launchApp({ dirs, model });
    await addCustomProviderThroughSettings(current.window, model.url ?? "");
    model.clear();
    const thread = await currentThread(current.bridge.bind(current));

    // 父任务 + 两阶段；两个并行成员挂第一阶段（UI 拆分挂接）。
    await current.bridge(`goals.upsertTask({ id: "t-flow", title: "品牌焕新", threadId: ${JSON.stringify(thread.id)} })`);
    const s1 = await current.bridge<{ readonly flowVersion: number }>("goals.updateTaskFlowStages({ taskId: \"t-flow\", expectedFlowVersion: 1, operation: { kind: \"add_stage\", label: \"资料采集\" } })");
    const s2 = await current.bridge<{ readonly flowVersion: number; readonly stages: { readonly items: readonly StageView[] } }>(
      `goals.updateTaskFlowStages({ taskId: "t-flow", expectedFlowVersion: ${s1.flowVersion}, operation: { kind: "add_stage", label: "撰写发布说明" } })`,
    );
    const stage1Id = s2.stages.items[0]!.id;

    const w = current.window;
    await w.clickWhenVisible({ name: "任务与产物" });
    await w.waitForText("品牌焕新", 15_000);
    await w.clickWhenVisible({ role: "button", name: "查看任务 品牌焕新" });
    await w.waitForText("阶段与子任务", 15_000);
    const attachChild = async (title: string): Promise<void> => {
      await w.clickWhenVisible({ role: "button", name: "在阶段 资料采集 新增子任务" });
      await w.fill({ css: "input[aria-label='子任务标题']" }, title);
      await w.clickWhenVisible({ name: "拆出" });
      await w.waitFor({ role: "button", name: `查看子任务 ${title}` }, 10_000);
    };
    await attachChild("收集旧素材");
    await attachChild("整理品牌关键词");
    await w.clickWhenVisible({ role: "button", name: "拓扑图" });
    await w.waitUntil("document.querySelector(\"[data-testid='stage-topology-graph']\") !== null", 10_000);
    await w.screenshot("w05-stage-topology-graph");
    await w.clickWhenVisible({ role: "button", name: "层级流" });

    // 父任务进入已启动（用户受阻说明），第一阶段获得执行资格并唤醒主 Agent；回合完成 → 已解锁。
    await current.bridge("goals.upsertTask({ id: \"t-flow\", status: \"blocked\", blockedReason: \"等法务确认边界\" })");
    const startedStage = await pollStage(current.bridge.bind(current), "t-flow", "资料采集", "unlocked", 60_000);
    expect(startedStage.unlockedAt).not.toBeNull();
    expect(readNotifications(dirs).filter((record) => record.kind === "stage_unlocked")).toHaveLength(1);

    // 并行成员逐个完成（抽屉联动：从阶段组打开子任务抽屉完成）；第二个完成后下一阶段恰一次待唤醒。
    model.clear();
    model.enqueue({ status: 500 }, { status: 500 }, { status: 500 }, { status: 500 }, { status: 500 }, { status: 500 });
    const completeChild = async (title: string): Promise<void> => {
      await w.clickWhenVisible({ role: "button", name: `查看子任务 ${title}` });
      await w.waitForText("隶属「品牌焕新」", 15_000);
      await w.fill({ css: "[data-testid='subtask-drawer'] input[aria-label='完成确认备注']" }, `${title}：已核对完成。`);
      await w.clickWhenVisible({ name: "标记完成", within: { css: "[data-testid='subtask-drawer']" } });
      await w.waitForText("任务已标记完成（由你确认）", 10_000);
      await w.press("Escape");
      await w.waitUntil("document.querySelectorAll(\"[data-testid='subtask-drawer']\").length === 0", 10_000);
    };
    await completeChild("收集旧素材");
    await completeChild("整理品牌关键词");

    // F5：唤醒失败（脚本化模型错误）→ 保留等待启动，不落盘标记，不误标已解锁、不显示执行中。
    const pendingStage = await pollStage(current.bridge.bind(current), "t-flow", "撰写发布说明", "pending_wake", 30_000);
    const pendingVersion = (await current.bridge<FlowDetailView>("goals.getTaskWorkbenchDetail(\"t-flow\")")).task.flowVersion;
    expect(pendingStage.unlockKey ?? "").toContain(":v");
    await w.waitUntil("document.querySelector(\"[data-testid='task-workbench-detail']\")?.innerText.includes('等待启动') === true", 15_000);
    const pendingBody = await w.page.evaluate<string>("document.querySelector(\"[data-testid='task-workbench-detail']\")?.innerText ?? ''");
    expect(pendingBody).not.toContain("执行中");
    expect(readNotifications(dirs).filter((record) => record.kind === "stage_unlocked")).toHaveLength(1);
    await w.screenshot("w05-stage-pending-wake");
    const wakeRequestsBeforeCrash = model.requests.filter((request) => JSON.stringify(request).includes("已解锁")).length;
    expect(wakeRequestsBeforeCrash).toBeGreaterThanOrEqual(2);

    // 崩溃窗口：提交后、唤醒成功前进程退出。重启 → 启动恢复补唤醒 → 恰好一次送达并解锁。
    await current.close();
    model.clear();
    current = await launchApp({ dirs, model });
    const w2 = current.window;
    const unlockedStage = await pollStage(current.bridge.bind(current), "t-flow", "撰写发布说明", "unlocked", 60_000);
    expect(unlockedStage.unlockKey).toBe(pendingStage.unlockKey);
    expect(unlockedStage.unlockedAt).not.toBeNull();
    // F1：解锁迁移零版本递增。
    expect((await current.bridge<FlowDetailView>("goals.getTaskWorkbenchDetail(\"t-flow\")")).task.flowVersion).toBe(pendingVersion);

    // F4 用户可见语义：等待启动徽章消失；正文与通知中心都只说「已就绪」，从不说「执行中」。
    await w2.clickWhenVisible({ name: "任务与产物" });
    await w2.waitForText("品牌焕新", 15_000);
    await w2.clickWhenVisible({ role: "button", name: "查看任务 品牌焕新" });
    await w2.waitForText("阶段与子任务", 15_000);
    const unlockedBody = await w2.page.evaluate<string>("document.body.innerText");
    expect(unlockedBody).not.toContain("等待启动");
    expect(unlockedBody).not.toContain("执行中");
    // 弹窗打开时页面根部被 aria-hidden，铃铛不可达：先关详情，再开通知中心。
    await w2.press("Escape");
    await w2.waitUntil("document.querySelector(\"[data-testid='task-workbench-detail']\") === null", 10_000);
    await w2.clickWhenVisible({ role: "button", name: "通知" });
    await w2.waitForText("「撰写发布说明」已就绪", 10_000);
    const centerBody = await w2.page.evaluate<string>("document.body.innerText");
    expect(centerBody).toContain("「资料采集」已就绪");
    expect(centerBody).not.toContain("执行中");
    await w2.screenshot("w05-notification-ready");

    // 持久标记：两条 stage_unlocked（每阶段一条），撰写那条的 groupKey 就是崩溃前的解锁键。
    const marks = readNotifications(dirs).filter((record) => record.kind === "stage_unlocked");
    expect(marks).toHaveLength(2);
    expect(marks.filter((record) => record.groupKey === pendingStage.unlockKey)).toHaveLength(1);
    for (const record of marks) expect(record.title).toContain("已就绪");

    // 零重复派单 + 零重复唤醒：无任何派发/作业；重启后恰好多一次唤醒请求。
    const wakeRequestsAfterRecovery = model.requests.filter((request) => JSON.stringify(request).includes("已解锁")).length;
    expect(wakeRequestsAfterRecovery).toBe(wakeRequestsBeforeCrash + 1);
    const db = createClient({ url: `file:${join(dirs.userData, "jinn-v2.sqlite")}` });
    try {
      const jobs = await db.execute({ sql: "SELECT COUNT(*) AS n FROM partner_jobs", args: [] });
      expect(Number(jobs.rows[0]!.n)).toBe(0);
      const events = await db.execute({ sql: "SELECT COUNT(*) AS n FROM task_collaboration_events", args: [] });
      expect(Number(events.rows[0]!.n)).toBe(0);
    } finally {
      db.close();
    }

    // 看板在正常宽度先切好、内容落定，再改窗口：960 重排进行中的落点会被吃掉。
    await w2.press("Escape");
    // 通知中心（对话框）完全关掉再动窗口与页签，否则收尾动画会吃掉落点。
    await w2.waitUntil("!document.body.innerText.includes('全部清理')", 10_000);
    await w2.clickWhenVisible({ role: "tab", name: "看板" });
    await w2.waitForText("待规划", 15_000);

    // 960px + 深色：rail 折叠、看板全宽不出窗（浮层/弹窗打开态截图即 Overlay Guard 时刻）。
    await w2.page.send("Runtime.evaluate", {
      expression: "document.documentElement.classList.add('dark'); document.documentElement.classList.remove('light'); document.documentElement.dataset.theme = 'dark';",
    });
    await w2.page.send("Emulation.setDeviceMetricsOverride", { width: 960, height: 640, deviceScaleFactor: 0, mobile: false });
    await w2.waitUntil("document.querySelectorAll(\"[data-testid='workbench-rail']\").length === 0", 10_000);
    const narrow = await w2.page.evaluate<{ overflow: number }>(
      "(() => ({ overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth }))()",
    );
    expect(narrow.overflow).toBeLessThanOrEqual(1);
    await w2.screenshot("w05-board-960-dark");
  } finally {
    if (current) {
      await current.close();
      await current.model.close();
    }
  }
}, 360_000);

test("手动启动后 Pi 真实派发，独立验收请求只读，结算重启不重派", async () => {
  const dirs = makeDirs();
  seedPartners(dirs, true);
  const model = new ScriptedModel();
  await model.listen();
  let app: LaunchedApp | undefined;
  try {
    app = await launchApp({ dirs, model });
    await addCustomProviderThroughSettings(app.window, model.url ?? "");
    const thread = await currentThread(app.bridge.bind(app));
    const reviews: string[][] = [];
    model.clear().whenEmpty(request => {
      const prompt = turnOpeningWords(request) ?? "";
      if (!prompt.includes("验收目标契约")) return { text: "周报汇总，合计 120 件。" };
      reviews.push(toolNames(model, request));
      const target = JSON.parse(prompt.split("验收目标契约")[1]!.split("```json")[1]!.split("```")[0]!) as Record<string, unknown>;
      const { criteria, ...identity } = target;
      expect(criteria).toEqual([{ id: "count", text: "总数 120" }]);
      const items = [{ criterionId: "count", decision: "pass", reason: "合计 120 件", evidenceRefs: ["交付报告.md"] }];
      return { text: JSON.stringify({ ...identity, items }) };
    });
    await app.bridge(`goals.upsertTask({ id: "live-pi", title: "周报汇总", threadId: ${JSON.stringify(thread.id)} })`);
    const card = await app.bridge<{ revision: number }>(`goals.arrangeTaskCollaboration("live-pi", {
      operationId: "arrange", executorPartnerId: "w-accept", reviewerPartnerId: "review",
      criteria: [{id: "count", text: "总数 120"}] })`);
    await app.bridge(`goals.startTaskCollaboration("live-pi", { operationId: "go", expectedRevision: ${card.revision} })`);
    const detail = async () => app!.bridge<FlowDetailView>('goals.getTaskWorkbenchDetail("live-pi")');
    await expect.poll(async () => (await detail()).task.status, { timeout: 25_000 }).toMatch(/^(done|blocked)$/);
    expect((await detail()).task).toMatchObject({ status: "done", blockedReason: null });
    expect(reviews).toHaveLength(1);
    expect(reviews[0]).toContain("read");
    for (const name of ["write", "edit", "partner_delegate", "task_update"]) expect(reviews[0]).not.toContain(name);
    await app.close();
    app = await launchApp({ dirs, model });
    expect((await detail()).task.status).toBe("done");
    const db = createClient({ url: `file:${join(dirs.userData, "jinn-v2.sqlite")}` });
    try {
      const rows = await db.execute("SELECT partner_id, external_session_id FROM partner_jobs ORDER BY created_at");
      expect(rows.rows.map(row => row.partner_id)).toEqual(["w-accept", "review"]);
      expect(rows.rows[1]?.external_session_id).toMatch(/^pi:blind-/);
    } finally {
      db.close();
    }
  } finally {
    await app?.close();
    await model.close();
  }
});
