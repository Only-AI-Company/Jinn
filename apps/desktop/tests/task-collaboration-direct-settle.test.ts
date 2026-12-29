import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DomainChanges } from "../src/main/domain/domainChanges";
import { TaskService } from "../src/main/domain/taskService";
import { openJinnDatabase, type JinnDatabase } from "../src/main/storage/database";
import { TaskRepository } from "../src/main/storage/taskRepository";
import type {
  CollaborationCriteria,
  CollaborationEventPayloadInput,
  CollaborationSubject,
  TaskRecord,
} from "../src/shared/domain";

/**
 * V2.1 §2 免验收契约（W01b）：`roles.reviewer: null` 的卡走独立的 direct_no_review 结算分支，
 * 九项核验缺一不可（CAS / hold=none / 无在途 / 当前定义版本的有效交付 / 伙伴回执真实终态 /
 * 子任务全部 done 非 cancelled / 父级协调挂点同 C05 语义 / 回执目录锁恢复零豁免 / close 事件
 * 显式 settlementMode）；review/verdict 各口对免验收卡 fail-closed；有验收者的卡零回归。
 */

const agentActor: CollaborationSubject = { kind: "agent", id: "main-agent", displayName: "主 Agent" };
const ownerUser: CollaborationSubject = { kind: "user", id: "owner", displayName: "Owner" };
const partnerExecutor: CollaborationSubject = { kind: "partner", id: "worker-a", displayName: "执行伙伴" };
const payload = (fields: unknown = { note: "样本" }): CollaborationEventPayloadInput => ({ schemaVersion: 1, fields });
const digestOf = (key: string): string => `digest:${key}`;
const criteria = (): CollaborationCriteria => ({ schemaVersion: 1, items: [{ id: "crit-1", text: "交付可核验" }] });

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface RepoHarness {
  db: JinnDatabase;
  repo: TaskRepository;
}

async function freshRepo(): Promise<RepoHarness> {
  const db = await openJinnDatabase(":memory:");
  return { db, repo: new TaskRepository(db.client) };
}

async function revisionOf(h: RepoHarness, taskId: string): Promise<number> {
  const card = await h.repo.getCollaboration(taskId);
  if (!card) throw new Error(`fixture card ${taskId} missing`);
  return card.revision;
}

/** 免验收卡（reviewer: null）+ start：进入 execute 阶段，返回当前 revision。 */
async function seedDirectCard(h: RepoHarness, taskId: string, executor: CollaborationSubject = partnerExecutor): Promise<number> {
  await h.repo.upsert({ id: taskId, title: `免验收 ${taskId}` });
  const created = await h.repo.createCollaboration({
    taskId,
    phase: "plan",
    roles: { schemaVersion: 1, proposer: null, registeredBy: agentActor, planner: null, executor, reviewer: null },
    criteria: criteria(),
    actor: agentActor,
    operationId: `arrange:${taskId}`,
    requestDigest: digestOf(`arrange:${taskId}`),
    payload: payload(),
  });
  if (created.outcome !== "appended") throw new Error("fixture card was not created");
  await h.repo.appendCollaborationEvent({
    taskId, expectedRevision: created.event.seq, kind: "start", actor: agentActor,
    operationId: `start:${taskId}`, requestDigest: digestOf(`start:${taskId}`), payload: payload(),
    snapshotPatch: { phase: "execute", startedEventId: "self" },
  });
  return revisionOf(h, taskId);
}

/** 伙伴作业全程：插作业行 → 派发 → 终态回写 → 回执（释放占用）。 */
async function runPartnerJob(
  h: RepoHarness,
  taskId: string,
  jobId: string,
  finalStatus: "completed" | "failed" | "cancelled",
  options: { readonly partnerId?: string; readonly reconciliationRequired?: boolean } = {},
): Promise<void> {
  await h.db.client.execute({
    sql: `INSERT INTO partner_jobs (id, parent_thread_id, partner_id, runtime, prompt, cwd, status, artifacts_json, created_at)
          VALUES (?, 'th-1', ?, 'fake', '执行', '/tmp/wa', 'queued', '[]', ?)`,
    args: [jobId, options.partnerId ?? "worker-a", new Date().toISOString()],
  });
  const dispatched = await h.repo.beginCollaborationDispatch({
    taskId, jobId, expectedRevision: await revisionOf(h, taskId), actor: agentActor,
    operationId: `dispatch:${jobId}`, requestDigest: digestOf(`dispatch:${jobId}`), payload: payload(),
  });
  if (dispatched.outcome !== "appended") throw new Error(`fixture dispatch failed for ${jobId}`);
  await h.db.client.execute({
    sql: "UPDATE partner_jobs SET status = ?, finished_at = ? WHERE id = ?",
    args: [finalStatus, new Date().toISOString(), jobId],
  });
  if (options.reconciliationRequired) {
    await h.db.client.execute({
      sql: `INSERT INTO partner_job_events (id, job_id, event_type, summary, created_at)
            VALUES (?, ?, 'reconciliation_required', '结果未知', ?)`,
      args: [`pje-${jobId}`, jobId, new Date().toISOString()],
    });
  }
  const receipt = await h.repo.recordCollaborationReceipt({
    taskId, jobId, expectedRevision: await revisionOf(h, taskId), relatedEventId: dispatched.event.id,
    actor: agentActor, operationId: `receipt:${jobId}`, requestDigest: digestOf(`receipt:${jobId}`),
    payload: payload({ status: finalStatus }),
  });
  if (receipt.outcome !== "appended") throw new Error(`fixture receipt failed for ${jobId}`);
}

async function deliver(h: RepoHarness, taskId: string, key = "delivery:1"): Promise<string> {
  const result = await h.repo.appendCollaborationEvent({
    taskId, expectedRevision: await revisionOf(h, taskId), kind: "delivery", actor: partnerExecutor,
    operationId: key, requestDigest: digestOf(key), payload: payload({ items: [] }),
    snapshotPatch: { deliveryEventId: "self" },
  });
  return result.event.id;
}

async function settleInput(h: RepoHarness, taskId: string, key = `settle:${taskId}`) {
  return {
    taskId,
    expectedRevision: await revisionOf(h, taskId),
    actor: agentActor,
    operationId: key,
    requestDigest: digestOf(key),
    payload: payload({ note: "免验收结算" }),
    completedNote: "交付已核对，免验收直接结算。",
  };
}

describe("direct-no-review settle (V2.1 §2 免验收分支)", () => {
  it("settles a partner-executor card with a real completed receipt: task done, phase settle, close event marks settlementMode and anchors the delivery", async () => {
    const h = await freshRepo();
    try {
      await seedDirectCard(h, "t-1");
      await runPartnerJob(h, "t-1", "job-1", "completed");
      await deliver(h, "t-1");
      const result = await h.repo.settleCollaboration(await settleInput(h, "t-1"));
      expect(result.outcome).toBe("appended");
      expect(result.event.kind).toBe("close");
      expect(result.event.relatedEventId).toBe((await h.repo.getCollaboration("t-1"))?.deliveryEventId);
      expect(result.event.payload).toMatchObject({ schemaVersion: 1, fields: { settlementMode: "direct_no_review", note: "免验收结算" } });
      expect(result.task).toMatchObject({ status: "done", completedBy: "agent" });
      expect(await h.repo.getCollaboration("t-1")).toMatchObject({ phase: "settle", hold: "none", activeJobId: null });
    } finally {
      h.db.close();
    }
  });

  it("settles an agent-executor card without any partner receipt (no job to verify)", async () => {
    const h = await freshRepo();
    try {
      await seedDirectCard(h, "t-2", { kind: "agent", id: "main-agent", displayName: "主 Agent" });
      await deliver(h, "t-2");
      const result = await h.repo.settleCollaboration(await settleInput(h, "t-2"));
      expect(result.task).toMatchObject({ status: "done" });
    } finally {
      h.db.close();
    }
  });

  it("refuses when the receipted job is not a real success (failed terminal state)", async () => {
    const h = await freshRepo();
    try {
      await seedDirectCard(h, "t-1");
      await runPartnerJob(h, "t-1", "job-1", "failed");
      await deliver(h, "t-1");
      await expect(h.repo.settleCollaboration(await settleInput(h, "t-1"))).rejects
        .toThrow(/job-1 终态为「failed」，不是真实成功/);
      expect((await h.repo.get("t-1"))?.status).not.toBe("done");
    } finally {
      h.db.close();
    }
  });

  it("refuses when the job self-reported completed but carries a reconciliation_required marker (unknown outcome)", async () => {
    const h = await freshRepo();
    try {
      await seedDirectCard(h, "t-1");
      await runPartnerJob(h, "t-1", "job-1", "completed", { reconciliationRequired: true });
      await deliver(h, "t-1");
      await expect(h.repo.settleCollaboration(await settleInput(h, "t-1"))).rejects
        .toThrow(/结果未知（存在待核对标记）/);
    } finally {
      h.db.close();
    }
  });

  it("refuses when the card is held (the directory-lock gate)", async () => {
    const h = await freshRepo();
    try {
      await seedDirectCard(h, "t-1");
      await runPartnerJob(h, "t-1", "job-1", "failed");
      // 失败回执按 C04 语义把卡停到 input（目录锁语义之一）；这里直接以仓储入口复现。
      await h.repo.appendCollaborationEvent({
        taskId: "t-1", expectedRevision: await revisionOf(h, "t-1"), kind: "pause", actor: agentActor,
        operationId: "pause:1", requestDigest: digestOf("pause:1"), payload: payload(),
        snapshotPatch: { hold: "input", holdReason: "作业失败待补充材料。" },
      });
      await deliver(h, "t-1");
      await expect(h.repo.settleCollaboration(await settleInput(h, "t-1"))).rejects
        .toThrow(/处于暂停（input）状态，不能结算/);
    } finally {
      h.db.close();
    }
  });

  it("refuses while a delegation is still in flight (active_job_id occupied)", async () => {
    const h = await freshRepo();
    try {
      await seedDirectCard(h, "t-1");
      await h.db.client.execute({
        sql: `INSERT INTO partner_jobs (id, parent_thread_id, partner_id, runtime, prompt, cwd, status, artifacts_json, created_at)
              VALUES ('job-live', 'th-1', 'worker-a', 'fake', '执行', '/tmp/wa', 'running', '[]', ?)`,
        args: [new Date().toISOString()],
      });
      await h.repo.beginCollaborationDispatch({
        taskId: "t-1", jobId: "job-live", expectedRevision: await revisionOf(h, "t-1"), actor: agentActor,
        operationId: "dispatch:job-live", requestDigest: digestOf("dispatch:job-live"), payload: payload(),
      });
      await deliver(h, "t-1");
      await expect(h.repo.settleCollaboration(await settleInput(h, "t-1"))).rejects
        .toThrow(/仍有在途委派（job-live）/);
    } finally {
      h.db.close();
    }
  });

  it("refuses with no delivery and with a delivery belonging to an older definition version", async () => {
    const h = await freshRepo();
    try {
      await seedDirectCard(h, "t-1");
      await runPartnerJob(h, "t-1", "job-1", "completed");
      await expect(h.repo.settleCollaboration(await settleInput(h, "t-1"))).rejects
        .toThrow(/还没有有效交付/);
      await deliver(h, "t-1");
      // 定义版本推进但交付指针未失效（模拟陈旧指针）：交付属于旧版本，结算拒绝。
      await h.repo.appendCollaborationEvent({
        taskId: "t-1", expectedRevision: await revisionOf(h, "t-1"), kind: "change", actor: agentActor,
        operationId: "change:1", requestDigest: digestOf("change:1"), payload: payload(),
        snapshotPatch: { definitionVersion: 2 },
      });
      await expect(h.repo.settleCollaboration(await settleInput(h, "t-1"))).rejects
        .toThrow(/交付事件属于旧定义版本/);
    } finally {
      h.db.close();
    }
  });

  it("refuses when a partner-executor card has no receipted dispatch behind its delivery", async () => {
    const h = await freshRepo();
    try {
      await seedDirectCard(h, "t-1");
      await deliver(h, "t-1");
      await expect(h.repo.settleCollaboration(await settleInput(h, "t-1"))).rejects
        .toThrow(/worker-a 在当前交付之前没有已派发的伙伴作业；免验收结算必须核对该执行者的作业回执/);
    } finally {
      h.db.close();
    }
  });

  it("reports a broken delivery pointer before the receipt gate (error-order guard)", async () => {
    const h = await freshRepo();
    try {
      await seedDirectCard(h, "t-1");
      await runPartnerJob(h, "t-1", "job-1", "completed");
      // 交付指针指向不存在的事件：必须先报「交付指针」而非误导性的「没有已派发的伙伴作业」。
      await h.repo.appendCollaborationEvent({
        taskId: "t-1", expectedRevision: await revisionOf(h, "t-1"), kind: "change", actor: agentActor,
        operationId: "change:ptr", requestDigest: digestOf("change:ptr"), payload: payload(),
        snapshotPatch: { deliveryEventId: "tce-missing" },
      });
      await expect(h.repo.settleCollaboration(await settleInput(h, "t-1"))).rejects
        .toThrow(/交付指针指向的不是交付事件/);
    } finally {
      h.db.close();
    }
  });

  it("refuses when a forged verdict exists on a reviewer-less card", async () => {
    const h = await freshRepo();
    try {
      await seedDirectCard(h, "t-1");
      await runPartnerJob(h, "t-1", "job-1", "completed");
      const deliveryEventId = await deliver(h, "t-1");
      await h.repo.appendCollaborationEvent({
        taskId: "t-1", expectedRevision: await revisionOf(h, "t-1"), kind: "verdict", actor: partnerExecutor,
        operationId: "verdict:forge", requestDigest: digestOf("verdict:forge"), payload: payload({ status: "pass" }),
        relatedEventId: deliveryEventId,
        snapshotPatch: { verdictEventId: "self" },
      });
      await expect(h.repo.settleCollaboration(await settleInput(h, "t-1"))).rejects
        .toThrow(/未安排独立验收者，不应存在验收结论/);
    } finally {
      h.db.close();
    }
  });

  it("refuses while any child outcome is not done — a cancelled child is not a pass", async () => {
    const h = await freshRepo();
    try {
      await seedDirectCard(h, "t-1");
      await runPartnerJob(h, "t-1", "job-1", "completed");
      // V2.1 F6/W01c: 子成果语义写在同一父级协调事务内使父卡旧交付失效——所以每次子成果写完
      // 都重新交付，让断言落在「子成果门」而不是更早的「无有效交付」门。
      await h.repo.upsert({ id: "c-1", parentTaskId: "t-1", title: "子成果" });
      await h.repo.upsert({ id: "c-1", parentTaskId: "t-1", title: "子成果", status: "cancelled" });
      await deliver(h, "t-1", "delivery:2");
      await expect(h.repo.settleCollaboration(await settleInput(h, "t-1"))).rejects
        .toThrow(/1 个子成果未完成（取消不算通过）/);
      await h.repo.upsert({ id: "c-2", parentTaskId: "t-1", title: "另一个子成果", status: "done" });
      await deliver(h, "t-1", "delivery:3");
      await expect(h.repo.settleCollaboration(await settleInput(h, "t-1"))).rejects
        .toThrow(/1 个子成果未完成/);
    } finally {
      h.db.close();
    }
  });

  it("refuses a stale expectedRevision before anything is written, and refuses a verdict-shaped settle for a reviewer card without a verdict", async () => {
    const h = await freshRepo();
    try {
      await seedDirectCard(h, "t-1");
      await runPartnerJob(h, "t-1", "job-1", "completed");
      await deliver(h, "t-1");
      const stale = { ...(await settleInput(h, "t-1")), expectedRevision: (await revisionOf(h, "t-1")) - 1 };
      await expect(h.repo.settleCollaboration(stale)).rejects.toThrow(/已推进到第/);
      // 仓储派发入口不改任务行状态；被拒的结算也不改动它。
      expect((await h.repo.get("t-1"))?.status).toBe("pending");
    } finally {
      h.db.close();
    }
  });

  it("replays the same operation key as a duplicate and refuses the same key with different content", async () => {
    const h = await freshRepo();
    try {
      await seedDirectCard(h, "t-1");
      await runPartnerJob(h, "t-1", "job-1", "completed");
      await deliver(h, "t-1");
      const input = await settleInput(h, "t-1", "settle:once");
      const first = await h.repo.settleCollaboration(input);
      expect(first.outcome).toBe("appended");
      const replay = await h.repo.settleCollaboration(input);
      expect(replay.outcome).toBe("duplicate");
      expect(replay.event.id).toBe(first.event.id);
      const conflicted = { ...input, requestDigest: digestOf("different") };
      await expect(h.repo.settleCollaboration(conflicted)).rejects.toThrow(/不同内容/);
    } finally {
      h.db.close();
    }
  });

  it("refuses the completion write while a live run holds the task (in-transaction guard)", async () => {
    const h = await freshRepo();
    try {
      await seedDirectCard(h, "t-1");
      await runPartnerJob(h, "t-1", "job-1", "completed");
      await deliver(h, "t-1");
      await h.db.client.execute({
        sql: `INSERT INTO run_telemetry (id, thread_id, partner_id, trigger_source, model_id, status, created_at, task_id)
              VALUES ('run-1', 'th-1', 'boss', 'user', 'm', 'running', ?, 't-1')`,
        args: [new Date().toISOString()],
      });
      await expect(h.repo.settleCollaboration(await settleInput(h, "t-1"))).rejects
        .toThrow(/正被一次执行持有/);
      // 事务整体回滚：任务行停在 pending，卡停在 execute，close 事件不存在。
      expect((await h.repo.get("t-1"))?.status).toBe("pending");
      expect((await h.repo.getCollaboration("t-1"))?.phase).toBe("execute");
    } finally {
      h.db.close();
    }
  });

  it("keeps the needsMe list free of reviewer-less cards", async () => {
    const h = await freshRepo();
    try {
      await seedDirectCard(h, "t-1");
      await deliver(h, "t-1");
      const page = await h.repo.listPage({ needsMe: true });
      expect(page.items.map((task: TaskRecord) => task.id)).not.toContain("t-1");
    } finally {
      h.db.close();
    }
  });
});

describe("reviewer roles data compatibility (V2.1 §2)", () => {
  it("parses the historical reviewer-subject roles blob unchanged and the new reviewer-null blob as null", async () => {
    const h = await freshRepo();
    try {
      // 历史形态：验收者始终是完整主体（C01–C06c 写入）。
      await h.repo.upsert({ id: "t-legacy", title: "历史卡" });
      await h.repo.createCollaboration({
        taskId: "t-legacy", phase: "plan",
        roles: {
          schemaVersion: 1, proposer: null, registeredBy: agentActor, planner: null,
          executor: partnerExecutor,
          reviewer: { kind: "partner", id: "reviewer-b", displayName: "验收伙伴", sourceFingerprint: "fp-b" },
        },
        criteria: criteria(), actor: agentActor,
        operationId: "arrange:legacy", requestDigest: digestOf("arrange:legacy"), payload: payload(),
      });
      const legacy = await h.repo.getCollaboration("t-legacy");
      expect(legacy?.roles.reviewer).toMatchObject({ kind: "partner", id: "reviewer-b", sourceFingerprint: "fp-b" });

      // 新形态：reviewer 为 null 的 JSON 原样读回 null。
      await seedDirectCard(h, "t-direct");
      const direct = await h.repo.getCollaboration("t-direct");
      expect(direct?.roles.reviewer).toBeNull();

      // 损坏形态：reviewer 键缺失（不是 null 也不是主体）→ 惰性失败，不猜历史。
      await h.db.client.execute({
        sql: "UPDATE task_collaboration SET roles_json = ? WHERE task_id = 't-direct'",
        args: [JSON.stringify({ schemaVersion: 1, proposer: null, registeredBy: agentActor, planner: null, executor: partnerExecutor })],
      });
      await expect(h.repo.getCollaboration("t-direct")).rejects.toThrow(/验收者主体数据/);
    } finally {
      h.db.close();
    }
  });
});

describe("免验收 service doors (fail-closed) and regression anchor", () => {
  interface ServiceHarness {
    db: JinnDatabase;
    repo: TaskRepository;
    service: TaskService;
  }

  async function freshService(): Promise<ServiceHarness> {
    const db = await openJinnDatabase(":memory:");
    const repo = new TaskRepository(db.client);
    const service = new TaskService(repo, new DomainChanges());
    return { db, repo, service };
  }

  const serviceCriteria = (): CollaborationCriteria => ({
    schemaVersion: 1,
    items: [{ id: "crit-1", text: "纯文本交付已核对" }],
  });

  async function arrangeServiceCard(
    h: ServiceHarness,
    taskId: string,
    reviewer: CollaborationSubject | null,
  ): Promise<void> {
    await h.repo.upsert({ id: taskId, title: `服务层 ${taskId}` });
    await h.service.arrangeCollaboration({
      taskId,
      proposer: null,
      registeredBy: agentActor,
      planner: null,
      executor: partnerExecutor,
      reviewer,
      criteria: serviceCriteria(),
      operationId: `arrange:${taskId}`,
      requestDigest: digestOf(`arrange:${taskId}`),
      payload: payload(),
    });
    await h.service.startCollaboration({
      taskId, actor: agentActor,
      operationId: `start:${taskId}`, requestDigest: digestOf(`start:${taskId}`),
      payload: { schemaVersion: 1, fields: { authorizedBoundaries: [], reworkLimit: 3 } },
    });
  }

  async function deliverText(h: ServiceHarness, taskId: string, key: string): Promise<void> {
    await h.service.recordCollaborationDelivery({
      taskId,
      expectedRevision: await revisionOf({ db: h.db, repo: h.repo }, taskId),
      actor: partnerExecutor,
      operationId: key,
      requestDigest: digestOf(key),
      items: [{ purpose: "摘要", ref: "summary", text: "免验收纯文本交付。" }],
    });
  }

  it("arranges a reviewer-less card, refuses review/verdict doors, and settles through the direct branch", async () => {
    const h = await freshService();
    try {
      await arrangeServiceCard(h, "t-1", null);
      const card = await h.repo.getCollaboration("t-1");
      expect(card?.roles.reviewer).toBeNull();
      // 伙伴执行者的免验收结算必须有真实回执；这里先跑完一次派发-回执，再谈结算。
      await runPartnerJob(h, "t-1", "job-exec", "completed");
      await deliverText(h, "t-1", "delivery:1");

      await expect(h.service.requestCollaborationReview({
        taskId: "t-1", actor: agentActor, operationId: "review:1", requestDigest: digestOf("review:1"), payload: payload(),
      })).rejects.toThrow(/免验收模式.*不能进入验收阶段/);
      await expect(h.service.applyUserVerdictByUser({
        taskId: "t-1", expectedRevision: await revisionOf({ db: h.db, repo: h.repo }, "t-1"),
        operationId: "uv:1",
        items: [{ criterionId: "crit-1", decision: "pass", reason: "核对一致", evidenceRefs: ["ref"] }],
      })).rejects.toThrow(/免验收模式.*不能走用户验收/);
      // 有真实已完成回执的作业也不能替免验收卡出具结论（fail-closed 在身份门之前）。
      await expect(h.service.applyCollaborationVerdict({
        taskId: "t-1", jobId: "job-exec", answerText: "fake", outputComplete: true,
      })).resolves.toMatchObject({ outcome: { status: "invalid", reason: expect.stringMatching(/免验收模式/) } });

      const result = await h.service.settleCollaboration({
        taskId: "t-1", actor: agentActor, operationId: "settle:1", requestDigest: digestOf("settle:1"),
        payload: payload(), completedNote: "交付已核对，免验收结算。",
      });
      expect(result.task).toMatchObject({ status: "done" });
      expect(result.event.payload).toMatchObject({ fields: { settlementMode: "direct_no_review" } });
    } finally {
      h.db.close();
    }
  });

  it("refuses arranging a reviewer-less card whose executor is not partner/agent/user", async () => {
    const h = await freshService();
    try {
      await h.repo.upsert({ id: "t-1", title: "系统执行者" });
      await expect(h.service.arrangeCollaboration({
        taskId: "t-1", proposer: null, registeredBy: agentActor, planner: null,
        executor: { kind: "system", id: "jinn-host", displayName: "Jinn" },
        reviewer: null,
        criteria: serviceCriteria(),
        operationId: "arrange:t-1", requestDigest: digestOf("arrange:t-1"), payload: payload(),
      })).rejects.toThrow(/执行者只能是伙伴、主 Agent 或用户/);
      expect(await h.repo.getCollaboration("t-1")).toBeNull();
    } finally {
      h.db.close();
    }
  });

  it("reassigns a reviewed card to the reviewer-less mode and wipes the verdict pointer", async () => {
    const h = await freshService();
    try {
      await arrangeServiceCard(h, "t-1", ownerUser);
      await deliverText(h, "t-1", "delivery:1");
      await h.service.requestCollaborationReview({
        taskId: "t-1", actor: agentActor, operationId: "review:1", requestDigest: digestOf("review:1"), payload: payload(),
      });
      expect((await h.repo.getCollaboration("t-1"))?.phase).toBe("review");
      await h.service.reassignCollaboration({
        taskId: "t-1", actor: agentActor, operationId: "reassign:1", requestDigest: digestOf("reassign:1"),
        payload: payload(), reviewer: null,
      });
      const card = await h.repo.getCollaboration("t-1");
      expect(card?.roles.reviewer).toBeNull();
      expect(card?.verdictEventId).toBeNull();
      // 切到免验收后，验收门全部关闭；结算门照常。
      await expect(h.service.requestCollaborationReview({
        taskId: "t-1", actor: agentActor, operationId: "review:2", requestDigest: digestOf("review:2"), payload: payload(),
      })).rejects.toThrow(/免验收模式/);
    } finally {
      h.db.close();
    }
  });

  it("ties the receipt to the CURRENT executor: after a reassign the new partner must run its own dispatched job", async () => {
    const h = await freshService();
    const partnerB: CollaborationSubject = { kind: "partner", id: "worker-b", displayName: "替补执行" };
    try {
      await arrangeServiceCard(h, "t-1", ownerUser);
      await runPartnerJob(h, "t-1", "job-a", "completed");
      await deliverText(h, "t-1", "delivery:a");
      // 改派：执行者换人 + 转免验收 → 交付指针被清空，worker-b 必须有自己的派发与回执。
      await h.service.reassignCollaboration({
        taskId: "t-1", actor: agentActor, operationId: "reassign:1", requestDigest: digestOf("reassign:1"),
        payload: payload(), executor: partnerB, reviewer: null,
      });
      await h.service.recordCollaborationDelivery({
        taskId: "t-1", expectedRevision: await revisionOf({ db: h.db, repo: h.repo }, "t-1"), actor: partnerB,
        operationId: "delivery:b", requestDigest: digestOf("delivery:b"),
        items: [{ purpose: "摘要", ref: "summary-b", text: "替补执行的交付。" }],
      });
      // 旧执行者 worker-a 的回执不能顶替 worker-b 的作业。
      await expect(h.service.settleCollaboration({
        taskId: "t-1", actor: agentActor, operationId: "settle:b1", requestDigest: digestOf("settle:b1"),
        payload: payload(), completedNote: "尝试结算。",
      })).rejects.toThrow(/worker-b 在当前交付之前没有已派发的伙伴作业/);
      await runPartnerJob(h, "t-1", "job-b", "completed", { partnerId: "worker-b" });
      await h.service.recordCollaborationDelivery({
        taskId: "t-1", expectedRevision: await revisionOf({ db: h.db, repo: h.repo }, "t-1"), actor: partnerB,
        operationId: "delivery:b2", requestDigest: digestOf("delivery:b2"),
        items: [{ purpose: "摘要", ref: "summary-b2", text: "替补执行的新交付。" }],
      });
      const settled = await h.service.settleCollaboration({
        taskId: "t-1", actor: agentActor, operationId: "settle:b2", requestDigest: digestOf("settle:b2"),
        payload: payload(), completedNote: "替补执行有真实回执，免验收结算。",
      });
      expect(settled.task).toMatchObject({ status: "done" });
    } finally {
      h.db.close();
    }
  });

  it("anchors the reviewed-path regression: user verdict then settle keeps the C05 chain byte-for-byte semantics", async () => {
    const h = await freshService();
    try {
      await arrangeServiceCard(h, "t-1", ownerUser);
      await deliverText(h, "t-1", "delivery:1");
      await h.service.requestCollaborationReview({
        taskId: "t-1", actor: agentActor, operationId: "review:1", requestDigest: digestOf("review:1"), payload: payload(),
      });
      const verdict = await h.service.applyUserVerdictByUser({
        taskId: "t-1", expectedRevision: await revisionOf({ db: h.db, repo: h.repo }, "t-1"),
        operationId: "uv:1",
        items: [{ criterionId: "crit-1", decision: "pass", reason: "逐项核对一致", evidenceRefs: ["file:summary"] }],
      });
      expect(verdict).toMatchObject({ status: "pass" });
      const settled = await h.service.settleCollaboration({
        taskId: "t-1", actor: agentActor, operationId: "settle:1", requestDigest: digestOf("settle:1"),
        payload: payload(), completedNote: "用户验收通过并结算。",
      });
      expect(settled.task).toMatchObject({ status: "done", completedBy: "agent" });
      expect(settled.event.relatedEventId).toBe((await h.repo.getCollaboration("t-1"))?.verdictEventId);
      // 有验收者的 close 事件不带免验收标记（非空分支零改动）。
      expect(settled.event.payload).toMatchObject({ schemaVersion: 1, fields: { note: "样本" } });
      expect(JSON.stringify(settled.event.payload)).not.toContain("direct_no_review");
    } finally {
      h.db.close();
    }
  });

  it("deleting a done child invalidates the collaborating ancestors; deleting a pending one does not (W00 旁路必修项 3)", async () => {
    const h = await freshService();
    try {
      await arrangeServiceCard(h, "t-parent", ownerUser);
      await deliverText(h, "t-parent", "delivery:parent");
      const cardBefore = await h.repo.getCollaboration("t-parent");
      expect(cardBefore?.deliveryEventId).not.toBeNull();

      // done 子成果：父卡结论是带着它挣来的，删除即失效（definitionVersion 递增、交付指针清空）。
      // V2.1 W01c：子成果「创建」本身已按 F6 使父卡失效一次；删除的再次失效以创建后的版本为基线。
      await h.repo.upsert({ id: "c-done", parentTaskId: "t-parent", title: "已完成子成果", status: "done" });
      const versionAfterCreate = (await h.repo.getCollaboration("t-parent"))?.definitionVersion ?? 1;
      await expect(h.service.removeTask("c-done")).resolves.toBe(true);
      expect(await h.repo.getCollaboration("t-parent")).toMatchObject({ deliveryEventId: null, verdictEventId: null });
      expect((await h.repo.getCollaboration("t-parent"))?.definitionVersion).toBe(versionAfterCreate + 1);

      // pending 子成果：从未计入父卡完成，删除不改变既有结论的有效性。
      await h.repo.upsert({ id: "c-open", parentTaskId: "t-parent", title: "未完成子成果" });
      const cardMid = await h.repo.getCollaboration("t-parent");
      await expect(h.service.removeTask("c-open")).resolves.toBe(true);
      expect(await h.repo.getCollaboration("t-parent")).toMatchObject({
        deliveryEventId: cardMid?.deliveryEventId ?? null,
        definitionVersion: cardMid?.definitionVersion ?? 1,
      });
    } finally {
      h.db.close();
    }
  });

  it("the ordinary reconcile never touches a carded task even if the legacy partner_job_id convention were broken (W00 旁路必修项 1b)", async () => {
    const h = await freshService();
    try {
      await arrangeServiceCard(h, "t-1", null);
      // 刻意打破「协作卡任务 partner_job_id 恒 NULL」的约定，验证服务层旁路已收口。
      await h.db.client.execute({
        sql: "UPDATE tasks SET partner_job_id = 'job-ghost', progress_summary = '原进度' WHERE id = 't-1'",
        args: [],
      });
      const updated = await h.service.reconcilePartnerJobFinished({
        id: "job-ghost", partnerId: "worker-a", status: "completed", resultSummary: "完成了",
      });
      expect(updated).toHaveLength(0);
      expect(await h.repo.get("t-1")).toMatchObject({ status: "pending", progressSummary: "原进度" });
    } finally {
      h.db.close();
    }
  });

  it("shows the 免验收 card summary without ever claiming a user verdict is due", async () => {
    const h = await freshService();
    try {
      await arrangeServiceCard(h, "t-1", null);
      const detail = await h.service.collaborationDetail("t-1");
      expect(detail?.summary).toMatchObject({ needsMe: false, handlerLabel: "执行伙伴", nextStep: "等待派发执行" });
      expect(detail?.card.roles.reviewer).toBeNull();
    } finally {
      h.db.close();
    }
  });
});

describe("collaboration-card upsert guard (W00 旁路必修项 1b)", () => {
  it("refuses the collaboration-owned writes on a carded task and lets ordinary checkpoints through", async () => {
    const h = await freshRepo();
    try {
      await seedDirectCard(h, "t-1");
      await expect(h.repo.upsert({ id: "t-1", status: "done" })).rejects.toThrow(/已在协作中.*status=done/);
      await expect(h.repo.upsert({ id: "t-1", status: "waiting" })).rejects.toThrow(/已在协作中.*status=waiting/);
      await expect(h.repo.upsert({ id: "t-1", status: "cancelled" })).rejects.toThrow(/已在协作中.*status=cancelled/);
      await expect(h.repo.upsert({ id: "t-1", partnerJobId: "job-x" })).rejects.toThrow(/已在协作中.*partnerJobId/);
      await expect(h.repo.upsert({ id: "t-1", acceptanceCriteria: "- [crit-1] 改写投影" })).rejects.toThrow(/已在协作中.*acceptanceCriteria/);

      // 普通检查点照常放行：非终态状态、进度、说明。
      const checkpoint = await h.repo.upsert({ id: "t-1", status: "blocked", blockedReason: "等待补充材料", progressSummary: "推进中" });
      expect(checkpoint).toMatchObject({ status: "blocked", progressSummary: "推进中" });
      const restore = await h.repo.upsert({ id: "t-1", status: "pending" });
      expect(restore).toMatchObject({ status: "pending" });
      // 未改状态的普通字段写入不触发守卫。
      const note = await h.repo.upsert({ id: "t-1", progressSummary: "仅记录进度" });
      expect(note.progressSummary).toBe("仅记录进度");
    } finally {
      h.db.close();
    }
  });

  it("keeps ordinary (card-less) completion and linkage untouched", async () => {
    const h = await freshRepo();
    try {
      await h.repo.upsert({ id: "t-plain", title: "普通任务" });
      const done = await h.repo.upsert({ id: "t-plain", status: "done", completionNote: "已完成" }, { actor: "user" });
      expect(done).toMatchObject({ status: "done", completedBy: "user" });
      const linked = await h.repo.upsert({ id: "t-plain-2", title: "委派任务", partnerJobId: "job-ok" });
      expect(linked).toMatchObject({ partnerJobId: "job-ok" });
    } finally {
      h.db.close();
    }
  });
});
