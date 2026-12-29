import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { expect, test } from "vitest";
import { openJinnDatabase } from "../../src/main/storage/database";
import { TaskService } from "../../src/main/domain/taskService";
import { TaskRepository } from "../../src/main/storage/taskRepository";
import { addCustomProviderThroughSettings, returnToCurrentConversation } from "./harness/flows";
import { finish, launchApp, makeDirs, type AppDirs } from "./harness/launchApp";

/**
 * C06c / S2 真机机制验收。伙伴作业是种子数据，零模型编排——多角色接力的机制部分由聚焦单测
 * 覆盖（task-collaboration-{verdict,agent,recovery,user-ipc}.test.ts，mock 伙伴运行时）；真实
 * Codex / Claude Code 盲测待授权，见验收记录文档。
 *
 * 真机才承载的部分在这里：完整 S2 证据链（2 次交付、1 次退回、通过、结算）在真实应用里可追溯；
 * 回执落库后真实重启一次，启动恢复零重复派单；原表逐字节不变；无未授权外发。
 */

const SOURCE_ROWS = ["已支付,金额", "是,100", "是,60", "否,40（已退款）", "否,20（已作废）", ""].join("\n");
const actor = { kind: "agent" as const, id: "main-agent", displayName: "主 Agent" };
const reviewer = { kind: "partner" as const, id: "s2-reviewer", displayName: "验收伙伴乙" };
const payload = { schemaVersion: 1 as const, fields: {} };
const digest = (key: string): string => `digest:${key}`;
const ROLES = {
  schemaVersion: 1 as const, proposer: null, registeredBy: actor, planner: null,
  executor: { kind: "partner" as const, id: "s2-worker", displayName: "执行伙伴甲" },
  reviewer,
};
const CRITERIA = {
  schemaVersion: 1 as const,
  items: [
    { id: "crit-total", text: "汇总金额为 160（只计已支付且未退款）" },
    { id: "crit-details", text: "含两条已支付明细（100 与 60）" },
  ],
};

interface Seeded {
  readonly taskId: string;
  readonly revisionBeforeRestart: number;
  readonly eventsBeforeRestart: number;
}

/** 离线种出完整 S2 形状的卡：首稿退回 → 返工 → 通过 → 结算，四个伙伴作业全部已完成。 */
async function seedS2Story(dirs: AppDirs): Promise<Seeded> {
  const db = await openJinnDatabase(join(dirs.userData, "jinn-v2.sqlite"));
  const tasks = new TaskRepository(db.client);
  const service = new TaskService(tasks, undefined, undefined, undefined, undefined, undefined);
  const taskId = "tsk-s2-monthly";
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
    await service.upsertTask({ id: taskId, title: "月报汇总", threadId: "th-seed", goalId: "g-seed" });
    await tasks.createCollaboration({
      taskId, phase: "plan", actor, operationId: "arrange:s2", requestDigest: digest("arrange"),
      roles: ROLES, criteria: CRITERIA, payload,
    });
    const started = await tasks.appendCollaborationEvent({
      taskId, expectedRevision: 1, kind: "start", actor, operationId: "start:s2", requestDigest: digest("start"),
      payload: { schemaVersion: 1, fields: { reworkLimit: 2 } },
      snapshotPatch: { phase: "execute", startedEventId: "self" },
    });

    // 四个伙伴作业（首稿执行 / 独立验收 / 返工执行 / 复验）全部已完成：派发与回执走专用入口，
    // 占用与去重不变量和真实派发完全一致。
    const partnerJobs: readonly string[] = ["job-s2-exec1", "job-s2-review1", "job-s2-exec2", "job-s2-review2"];
    for (const jobId of partnerJobs) {
      await db.client.execute({
        sql: "INSERT INTO partner_jobs (id, parent_thread_id, partner_id, runtime, prompt, cwd, expected_output, context_refs_json, dispatch_manifest_json, external_session_id, status, result_summary, artifacts_json, token_usage_json, created_at, finished_at) VALUES (?, 'th-seed', 's2-worker', 'pi-session', 'p', '/tmp', null, '[]', '{}', null, 'completed', 'done', '[]', null, 'now', 'now')",
        args: [jobId],
      });
    }
    let revision = started.event.seq;
    const dispatchAndReceive = async (jobId: string, partnerId: string): Promise<void> => {
      const dispatched = await tasks.beginCollaborationDispatch({
        taskId, jobId, expectedRevision: revision, actor,
        operationId: `dispatch:${jobId}`, requestDigest: digest(`dispatch:${jobId}`), payload,
      });
      revision = dispatched.event.seq;
      const received = await tasks.recordCollaborationReceipt({
        taskId, jobId, expectedRevision: revision, relatedEventId: dispatched.event.id,
        actor: { kind: "partner", id: partnerId, displayName: partnerId === "s2-worker" ? "执行伙伴甲" : "验收伙伴乙" },
        operationId: `receipt:${jobId}`, requestDigest: digest(`receipt:${jobId}`),
        payload: { schemaVersion: 1, fields: { status: "completed" } },
      });
      revision = received.event.seq;
    };
    const deliver = async (round: number): Promise<string> => {
      const delivered = await tasks.appendCollaborationEvent({
        taskId, expectedRevision: revision, kind: "delivery", actor,
        operationId: `delivery:${round}`, requestDigest: digest(`delivery:${round}`),
        payload: { schemaVersion: 1, fields: { items: [], manifestSha256: `m${round}` } },
        snapshotPatch: { phase: "review", deliveryEventId: "self" },
      });
      revision = delivered.event.seq;
      return delivered.event.id;
    };
    const judge = async (deliveryEventId: string, round: number, pass: boolean): Promise<void> => {
      await tasks.appendCollaborationEvent({
        taskId, expectedRevision: revision, kind: "verdict", actor: reviewer,
        operationId: `verdict:${round}`, requestDigest: digest(`verdict:${round}`),
        relatedEventId: deliveryEventId,
        payload: {
          schemaVersion: 1,
          fields: {
            status: pass ? "pass" : "reject",
            items: CRITERIA.items.map((criterion) => ({
              criterionId: criterion.id,
              decision: pass ? "pass" : "reject",
              reason: pass ? "逐项核对一致" : criterion.id === "crit-total" ? "多计退款 40：汇总为 200，应为 160" : "首稿未含两条已支付明细",
              evidenceRefs: ["report.md"],
            })),
            by: "partner",
          },
        },
        snapshotPatch: pass ? { verdictEventId: "self" } : { verdictEventId: "self", deliveryEventId: null, phase: "execute" },
      });
      revision += 1;
    };

    await dispatchAndReceive("job-s2-exec1", "s2-worker");
    const delivery1 = await deliver(1);
    await dispatchAndReceive("job-s2-review1", "s2-reviewer");
    await judge(delivery1, 1, false);
    await dispatchAndReceive("job-s2-exec2", "s2-worker");
    const delivery2 = await deliver(2);
    await dispatchAndReceive("job-s2-review2", "s2-reviewer");
    await judge(delivery2, 2, true);
    const settled = await service.settleCollaboration({
      taskId, actor, operationId: "settle:s2", requestDigest: digest("settle"),
      payload, completedNote: "验收通过：汇总 160 与两条明细核对一致，原表未改动。",
    });
    expect(settled.task.status).toBe("done");
    const card = await tasks.getCollaboration(taskId);
    expect(card?.phase).toBe("settle");
    const history = await tasks.listCollaborationEvents(taskId, { limit: 200 });
    return { taskId, revisionBeforeRestart: card!.revision, eventsBeforeRestart: history.total };
  } finally {
    db.close();
  }
}

async function readJobRows(dirs: AppDirs): Promise<readonly { readonly id: string; readonly status: string }[]> {
  const db = createClient({ url: `file:${join(dirs.userData, "jinn-v2.sqlite")}` });
  try {
    const rows = await db.execute({ sql: "SELECT id, status FROM partner_jobs ORDER BY created_at", args: [] });
    return rows.rows.map((row) => ({ id: String(row.id), status: String(row.status) }));
  } finally {
    db.close();
  }
}

test("C06c/S2 真机：完整证据链可追溯；回执落库后真实重启零重复派单；原表不变；无未授权外发", async () => {
  const dirs = makeDirs();
  mkdirSync(join(dirs.workspace, "data"), { recursive: true });
  const sourcePath = join(dirs.workspace, "data", "source.csv");
  writeFileSync(sourcePath, SOURCE_ROWS);
  const seeded = await seedS2Story(dirs);
  let app = await launchApp({ dirs });
  try {
    const w = app.window;
    await addCustomProviderThroughSettings(w, app.model.url ?? "");

    // 重启前基线：四个作业全部完成、原表未动。
    const beforeJobs = await readJobRows(dirs);
    expect(beforeJobs.length).toBe(4);
    expect(beforeJobs.every((job) => job.status === "completed")).toBe(true);

    // 库页与详情：结算完成的卡可追溯——两次交付、一次退回、最终通过、每轮主体。
    await w.clickWhenVisible({ name: "任务与产物" });
    await w.waitForText("月报汇总", 15_000);
    const settledTask = await app.bridge<{ task: { status: string } }>(`goals.getTaskWorkbenchDetail(${JSON.stringify(seeded.taskId)})`);
    expect(settledTask.task.status).toBe("done");
    await w.clickWhenVisible({ role: "button", name: "查看任务 月报汇总" });
    await w.waitForText("协作进展", 15_000);
    await w.waitForText("已结算", 10_000);
    await w.waitForText("通过", 5_000);
    const detailBody = await w.page.evaluate<string>("document.body.innerText");
    expect(detailBody).toContain("多计退款 40");
    expect(detailBody).toContain("执行伙伴甲");
    expect(detailBody).toContain("验收伙伴乙");
    expect(detailBody).not.toContain("revision");
    await w.screenshot("s2-detail-settled");
    await w.press("Escape");

    // 真实重启一次（同一数据目录；模型与配置不重装）。
    const closeResult = await app.close();
    expect(closeResult.exit).toBe("quit");
    app = await launchApp({ dirs });
    const w2 = app.window;
    await returnToCurrentConversation(w2);

    // 启动恢复后：零重复派单——作业仍是原样四条，没有新增；卡与历史逐条还在。
    const afterJobs = await readJobRows(dirs);
    expect(afterJobs).toEqual(beforeJobs);
    const cardAfter = await app.bridge<{ card: { revision: number; phase: string }; eventsTotal: number; checklist: readonly { decision: string | null }[] }>(
      `goals.taskCollaboration(${JSON.stringify(seeded.taskId)})`,
    );
    expect(cardAfter.card.revision).toBe(seeded.revisionBeforeRestart);
    expect(cardAfter.eventsTotal).toBe(seeded.eventsBeforeRestart);
    expect(cardAfter.card.phase).toBe("settle");
    expect(cardAfter.checklist.every((item) => item.decision === "pass")).toBe(true);

    // 原表逐字节不变；派发恰好 4 条；审批只有种子里的那一条对话审批（不归属任何任务卡）。
    expect(readFileSync(sourcePath, "utf8")).toBe(SOURCE_ROWS);
    const db = createClient({ url: `file:${join(dirs.userData, "jinn-v2.sqlite")}` });
    try {
      const dispatches = await db.execute({ sql: "SELECT COUNT(*) AS n FROM task_collaboration_events WHERE kind = 'dispatch'", args: [] });
      expect(Number(dispatches.rows[0]!.n)).toBe(4);
      const approvals = await db.execute({ sql: "SELECT COUNT(*) AS n FROM approvals", args: [] });
      expect(Number(approvals.rows[0]!.n)).toBe(1);
    } finally {
      db.close();
    }

    // 重启后界面仍可追溯同一张卡。
    await w2.clickWhenVisible({ name: "任务与产物" });
    await w2.waitForText("月报汇总", 15_000);
    await w2.clickWhenVisible({ role: "button", name: "查看任务 月报汇总" });
    await w2.waitForText("协作进展", 15_000);
    await w2.waitForText("验收伙伴乙", 10_000);
    await w2.screenshot("s2-after-restart");
  } finally {
    await finish(app);
  }
}, 120_000);
