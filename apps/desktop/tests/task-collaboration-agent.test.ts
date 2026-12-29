import { partnerSubjectOf } from "../src/main/partners/partnerSubjects";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DomainChanges } from "../src/main/domain/domainChanges";
import { ArtifactService } from "../src/main/domain/artifactService";
import { ArtifactRepository } from "../src/main/storage/artifactRepository";
import { TaskService } from "../src/main/domain/taskService";
import { PartnerManager } from "../src/main/partners/partnerManager";
import type { PartnerRuntimeAdapter, PartnerRuntimeRunResult } from "../src/main/partners/runtimeRegistry";
import { assertCollaborationDelegateGrants } from "../src/main/pi/toolPolicy";
import { goalsBridge } from "../src/main/pi/goalsBridge";
import { registerJinnHostBridge, type HostBridgeDeps } from "../src/main/pi/hostBridge";
import { BlobStore } from "../src/main/storage/blobStore";
import { openJinnDatabase, type JinnDatabase } from "../src/main/storage/database";
import { JinnRepositories } from "../src/main/storage/repositories";
import { TaskRepository } from "../src/main/storage/taskRepository";
import { ConfigStore, type PartnerUpsert } from "../src/main/storage/configStore";
import { resolveJinnPaths, type JinnPaths } from "../src/main/storage/paths";
import { Check } from "typebox/value";
import { setJinnHostBridge, type JinnHostBridge } from "../src/shared/hostBridge";
import { testScopeResolver } from "./helpers/testScope";
import { registerTaskTools } from "../../../packages/pi-ext-memory/src/taskTool";
import jinnPartnersExtension from "../../../packages/pi-ext-partners/src/index";

/**
 * C06a: the main Agent relays a collaborated Task through the host bridge — dual-source grants on
 * the collaboration dispatch, verdicts read from the stored FULL answer (never tool args), and
 * bounded history pages.
 */

const actor = { kind: "agent" as const, id: "main-agent", displayName: "主 Agent" };
const payload = { schemaVersion: 1 as const, fields: {} };
const digest = (key: string): string => `digest:${key}`;

interface Harness {
  db: JinnDatabase;
  paths: JinnPaths;
  repos: JinnRepositories;
  tasks: TaskRepository;
  taskService: TaskService;
  manager: PartnerManager;
  configStore: ConfigStore;
  goals: JinnHostBridge["goals"];
  launched: string[];
  unblockRun: (jobId: string) => void;
  answers: Map<string, PartnerRuntimeRunResult>;
  grants: { taskRead: boolean; taskCollaborate: boolean; partnerDelegate: boolean };
  root: string;
  cwd: string;
}

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function harness(
  grants: { taskRead: boolean; taskCollaborate: boolean; partnerDelegate: boolean } = {
    taskRead: true,
    taskCollaborate: true,
    partnerDelegate: true,
  },
): Promise<Harness> {
  const root = mkdtempSync(join(tmpdir(), "jinn-c06a-relay-"));
  dirs.push(root);
  const cwd = join(root, "workspace");
  mkdirSync(cwd, { recursive: true });
  const db = await openJinnDatabase(":memory:");
  const repos = new JinnRepositories(db.client);
  const tasks = new TaskRepository(db.client);
  const artifacts = new ArtifactService(new ArtifactRepository(db.client));
  const blobs = new BlobStore(join(root, "blobs"));
  const taskService = new TaskService(tasks, new DomainChanges(), undefined, undefined, artifacts, blobs);
  const paths: JinnPaths = resolveJinnPaths({ homeDir: root, userDataDir: join(root, "userData") });
  const configStore = new ConfigStore(paths);
  // 来源指纹必须把两个伙伴区分开（别名不得绕过独立验收）：验收者以只读工作区为真实差异。
  for (const partner of ["worker-a", "reviewer-b"] as const) {
    configStore.upsertPartner({
      id: partner, name: partner === "worker-a" ? "执行伙伴" : "验收伙伴", role: "worker", enabled: true,
      runtime: partner === "reviewer-b" ? "pi-session" : "fake", description: partner, capabilities: partner === "worker-a" ? ["implement"] : ["review"],
      readOnlyWorkspace: partner === "reviewer-b",
    } satisfies PartnerUpsert);
  }
  const launched: string[] = [];
  const gates = new Map<string, () => void>();
  const unblocked = new Set<string>();
  const answers = new Map<string, PartnerRuntimeRunResult>();
  const fakeAdapter: PartnerRuntimeAdapter = {
    id: "fake", name: "Fake runtime", description: "test-only",
    async probeGlobal() { return { available: true, detail: "ok" }; },
    async checkPartnerHealth() { return { ok: true, detail: "ok" }; },
    async run(job, _p, _pe, _ctx, registerCancel): Promise<PartnerRuntimeRunResult> {
      launched.push(job.id);
      let answered = false;
      let resolveGate: (() => void) | null = null;
      registerCancel(() => {
        answered = true;
        resolveGate?.();
      });
      await new Promise<void>((resolve) => {
        resolveGate = resolve;
        gates.set(job.id, resolve);
        if (answered || unblocked.has(job.id)) resolve();
      });
      return (
        answers.get(job.id) ?? {
          status: "cancelled", summary: "unblocked", externalSessionId: null,
          fullText: "fake full answer", outputComplete: true,
        }
      );
    },
  };
  const manager = new PartnerManager(
    paths, configStore, repos, { sessionFactory: {} as never }, undefined, "test",
    (text) => Promise.resolve(text), undefined, undefined, undefined, tasks, blobs,
  );
  manager.registerRuntime(fakeAdapter);
  manager.registerRuntime({ ...fakeAdapter, id: "pi-session" });
  const h: Harness = {
    db, paths, repos, tasks, taskService, manager, configStore, launched,
    unblockRun: (jobId) => { unblocked.add(jobId); gates.get(jobId)?.(); },
    answers, grants, root, cwd,
  } as Harness;

  const goals = goalsBridge({
    goalService: {} as never,
    taskService,
    artifactService: artifacts,
    repos,
    partnerManager: manager,
    resolveThreadId: (id: string) => id,
    authorizedWorkspacesOf: async () => [cwd],
    canUseOwnerTool: (_sessionId: string, name: string) =>
      name === "task_read"
        ? grants.taskRead
        : name === "task_collaborate"
          ? grants.taskCollaborate
          : name === "partner_delegate"
            ? grants.partnerDelegate
            : true,
  } as never) as JinnHostBridge["goals"];
  h.goals = goals;
  return h;
}

async function insertThread(db: JinnDatabase, id = "th-1"): Promise<void> {
  await db.client.execute({
    sql: "INSERT INTO threads (id, title, partner_id, pi_session_path, updated_at) VALUES (?, '主对话', 'boss', '/s.jsonl', 'now')",
    args: [id],
  });
}

async function seededCard(h: Harness, taskId = "t-1"): Promise<number> {
  await h.tasks.upsert({ id: taskId, title: "月报汇总", threadId: "th-1" });
  const created = await h.tasks.createCollaboration({
    taskId, phase: "plan", actor, operationId: `arrange:${taskId}`, requestDigest: digest(`arrange:${taskId}`),
    roles: {
      schemaVersion: 1, proposer: null, registeredBy: actor, planner: null,
      executor: partnerSubjectOf("worker-a", "执行者", id => h.configStore.getPartner(id)),
      reviewer: partnerSubjectOf("reviewer-b", "验收者", id => h.configStore.getPartner(id)),
    },
    criteria: {
      schemaVersion: 1,
      items: [
        { id: "crit-total", text: "汇总 160" },
        { id: "crit-details", text: "两条明细" },
      ],
    },
    payload: { schemaVersion: 1, fields: { reworkLimit: 1 } },
  });
  await h.tasks.appendCollaborationEvent({
    taskId, expectedRevision: created.event.seq, kind: "start", actor,
    operationId: `start:${taskId}`, requestDigest: digest(`start:${taskId}`),
    payload: { schemaVersion: 1, fields: { reworkLimit: 1 } },
    snapshotPatch: { phase: "execute", startedEventId: "self" },
  });
  return (await h.tasks.getCollaboration(taskId))!.revision;
}

async function executeRound(h: Harness, taskId: string, jobId: string): Promise<void> {
  const result = await h.manager.delegateCollaborationTask({
    taskId, jobId, partnerId: "worker-a", parentThreadId: "th-1",
    prompt: "执行", expectedRevision: (await h.tasks.getCollaboration(taskId))!.revision, actor,
    operationId: `dispatch:${jobId}`, requestDigest: digest(`dispatch:${jobId}`), payload,
  });
  expect(result.started).toBe(true);
  await h.repos.finishPartnerJob(result.job.id, "completed", "执行完成", [], null);
  await h.taskService.reconcileCollaborationJobFinished((await h.repos.getPartnerJob(jobId))!);
  h.unblockRun(jobId);
  await h.manager.waitJob(jobId).catch(() => undefined);
  await new Promise((resolve) => setTimeout(resolve, 200));
}

type CollabFacet = Required<NonNullable<JinnHostBridge["goals"]["collaboration"]>>;

describe("C06a collaboration relay through the host bridge", () => {
  it("runs the S2 ledger relay end to end through bridge.goals + a collaboration dispatch", async () => {
    const h = await harness();
    try {
      await insertThread(h.db);
      const goals = h.goals.collaboration as CollabFacet;

      // Relay 1 — arrange (creates the card) and start through the bridge.
      await h.tasks.upsert({ id: "t-1", title: "月报汇总", threadId: "th-1" });
      const card = await goals.arrange({
        taskId: "t-1", expectedRevision: 1, operationId: "arrange:relay", requestDigest: digest("arrange:relay"),
        executorPartnerId: "worker-a", reviewerPartnerId: "reviewer-b",
        criteria: [
          { id: "crit-total", text: "汇总 160" },
          { id: "crit-details", text: "两条明细" },
        ],
      }, "sess-main");
      expect(card).toMatchObject({ phase: "plan", activeJobId: null });
      await goals.start({
        taskId: "t-1", expectedRevision: card!.revision, operationId: "start:relay", requestDigest: digest("start:relay"),
        reworkLimit: 1, authorizedBoundaries: [h.root],
      }, "sess-main");

      // Relay 2 — execute through the manager (dispatch already covered in C03/C04).
      await executeRound(h, "t-1", "job-exec");

      // Relay 3 — deliver through the bridge.
      const docPath = join(h.cwd, "report.md");
      writeFileSync(docPath, "汇总 200（多计退款 40）");
      const delivered = await goals.delivery({
        taskId: "t-1", expectedRevision: (await h.tasks.getCollaboration("t-1"))!.revision,
        operationId: "delivery:relay", requestDigest: digest("delivery:relay"),
        items: [{ purpose: "报告", ref: "report.md", absPath: docPath }],
      }, "sess-main");
      expect(delivered.manifestSha256).not.toBe("");
      await goals.requestReview({
        taskId: "t-1", expectedRevision: (await h.tasks.getCollaboration("t-1"))!.revision,
        operationId: "review:relay", requestDigest: digest("review:relay"),
      }, "sess-main");

      // Relay 4 — the review dispatch carries the collaboration binding; the host injects the
      // contract into the reviewer's prompt (verified via the stored dispatch payload).
      const reviewRound = await h.manager.delegateCollaborationTask({
        taskId: "t-1", jobId: "job-review-relay", partnerId: "reviewer-b", parentThreadId: "th-1",
        prompt: "独立验收", expectedRevision: (await h.tasks.getCollaboration("t-1"))!.revision, actor,
        operationId: "dispatch:review-relay", requestDigest: digest("dispatch:review-relay"), payload,
      });
      expect(reviewRound.started).toBe(true);
      // The run must be INSIDE the adapter before the host can have a full answer to archive.
      const deadline = Date.now() + 3000;
      while (!h.launched.includes(reviewRound.job.id) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(h.launched.includes(reviewRound.job.id)).toBe(true);
      // The reviewer's FULL final answer is whatever the run returns — the host archives it and
      // apply_verdict reads exactly that archive (never a tool argument).
      const verified = await h.taskService.verifyCollaborationDelivery("t-1");
      expect(verified.ok).toBe(true);
      h.answers.set(reviewRound.job.id, {
        status: "completed", summary: "验收完成", externalSessionId: null, outputComplete: true,
        fullText: "```jinn-verdict-v1\n" + JSON.stringify({
          version: 1, taskId: "t-1", jobId: reviewRound.job.id,
          definitionVersion: (await h.tasks.getCollaboration("t-1"))!.definitionVersion,
          deliveryEventId: delivered.deliveryEventId,
          manifestSha256: (verified as { ok: true; manifestSha256: string }).manifestSha256,
          items: [
            { criterionId: "crit-total", decision: "pass", reason: "核对一致", evidenceRefs: ["report.md"] },
            { criterionId: "crit-details", decision: "pass", reason: "核对一致", evidenceRefs: ["report.md"] },
          ],
        }) + "\n```",
      });
      // Natural completion: the host archives the full answer, then the receipt lands.
      h.unblockRun(reviewRound.job.id);
      await h.manager.waitJob(reviewRound.job.id).catch(() => undefined);
      await h.taskService.reconcileCollaborationJobFinished((await h.repos.getPartnerJob(reviewRound.job.id))!);

      // Relay 5 — apply the verdict: the host reads the STORED answer (never a tool argument).
      const verdict = await goals.applyVerdict("t-1", reviewRound.job.id, "sess-main");
      expect(verdict.outcome.status).toBe("pass");
      // Relay 6 — history pages, newest first, bounded.
      const page1 = await goals.history("t-1", { limit: 4 }, "sess-main");
      expect(page1.items.length).toBeLessThanOrEqual(4);
      expect(page1.hasMore).toBe(true);
      const page2 = await goals.history("t-1", { cursor: page1.nextCursor, limit: 4 }, "sess-main");
      const seqs = [...page1.items, ...page2.items].map((row) => row.seq);
      expect(new Set(seqs).size).toBe(seqs.length);
      expect(page1.items[0]!.seq).toBeGreaterThan(page2.items[0]!.seq);
    } finally {
      for (const jobId of [...h.launched]) h.unblockRun(jobId);
      await Promise.all(h.launched.map((jobId) => h.manager.waitJob(jobId).catch(() => undefined)));
      await new Promise((resolve) => setTimeout(resolve, 200));
      h.db.close();
    }
  }, 20_000);

  it("settle through the bridge lands the task done after a pass verdict", async () => {
    const h = await harness();
    try {
      await insertThread(h.db);
      await seededCard(h, "t-1");
      await executeRound(h, "t-1", "job-exec");
      const docPath = join(h.cwd, "report.md");
      writeFileSync(docPath, "final");
      const goals = h.goals.collaboration as CollabFacet;
      const delivered = await goals.delivery({
        taskId: "t-1", expectedRevision: (await h.tasks.getCollaboration("t-1"))!.revision,
        operationId: "delivery:s", requestDigest: digest("delivery:s"),
        items: [{ purpose: "报告", ref: "report.md", absPath: docPath }],
      }, "sess-main");
      await goals.requestReview({
        taskId: "t-1", expectedRevision: (await h.tasks.getCollaboration("t-1"))!.revision,
        operationId: "review:s", requestDigest: digest("review:s"),
      }, "sess-main");
      const reviewRound = await h.manager.delegateCollaborationTask({
        taskId: "t-1", jobId: "job-review-s", partnerId: "reviewer-b", parentThreadId: "th-1",
        prompt: "验收", expectedRevision: (await h.tasks.getCollaboration("t-1"))!.revision, actor,
        operationId: "dispatch:review-s", requestDigest: digest("dispatch:review-s"), payload,
      });
      const launchDeadline = Date.now() + 3000;
      while (!h.launched.includes(reviewRound.job.id) && Date.now() < launchDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      const verified = await h.taskService.verifyCollaborationDelivery("t-1");
      expect(verified.ok).toBe(true);
      h.answers.set(reviewRound.job.id, {
        status: "completed", summary: "验收完成", externalSessionId: null, outputComplete: true,
        fullText: "```jinn-verdict-v1\n" + JSON.stringify({
          version: 1, taskId: "t-1", jobId: reviewRound.job.id,
          definitionVersion: (await h.tasks.getCollaboration("t-1"))!.definitionVersion,
          deliveryEventId: delivered.deliveryEventId,
          manifestSha256: (verified as { ok: true; manifestSha256: string }).manifestSha256,
          items: [
            { criterionId: "crit-total", decision: "pass", reason: "核对一致", evidenceRefs: ["report.md"] },
            { criterionId: "crit-details", decision: "pass", reason: "核对一致", evidenceRefs: ["report.md"] },
          ],
        }) + "\n```",
      });
      h.unblockRun(reviewRound.job.id);
      await h.manager.waitJob(reviewRound.job.id).catch(() => undefined);
      await h.taskService.reconcileCollaborationJobFinished((await h.repos.getPartnerJob(reviewRound.job.id))!);
      const verdict = await goals.applyVerdict("t-1", reviewRound.job.id, "sess-main");
      expect(verdict.outcome.status).toBe("pass");
      const settled = await goals.settle({
        taskId: "t-1", expectedRevision: (await h.tasks.getCollaboration("t-1"))!.revision,
        operationId: "settle:s", requestDigest: digest("settle:s"),
        completedNote: "验收通过并结算。",
      }, "sess-main");
      expect(settled.task).toMatchObject({ status: "done", completedBy: "agent" });
      h.unblockRun(reviewRound.job.id);
    } finally {
      for (const jobId of [...h.launched]) h.unblockRun(jobId);
      await Promise.all(h.launched.map((jobId) => h.manager.waitJob(jobId).catch(() => undefined)));
      await new Promise((resolve) => setTimeout(resolve, 200));
      h.db.close();
    }
  }, 20_000);

  it("delivery refuses absPath outside the session's authorized workspaces; zero writes (安全红线)", async () => {
    const h = await harness();
    try {
      await insertThread(h.db);
      const goals = h.goals.collaboration as CollabFacet;
      await h.tasks.upsert({ id: "t-1", title: "月报汇总", threadId: "th-1" });
      const card = await goals.arrange({
        taskId: "t-1", expectedRevision: 1, operationId: "arrange:p0", requestDigest: digest("arrange:p0"),
        executorPartnerId: "worker-a", reviewerPartnerId: "reviewer-b",
      }, "sess-main");
      await goals.start({ taskId: "t-1", expectedRevision: card.revision, operationId: "start:p0", requestDigest: digest("start:p0"), reworkLimit: 1 }, "sess-main");
      const inside = join(h.cwd, "ok.md");
      writeFileSync(inside, "body");
      // 越权路径：/etc/passwd 与授权目录外的真实文件都被拒；交付零写入。
      await expect(goals.delivery({
        taskId: "t-1", expectedRevision: (await h.tasks.getCollaboration("t-1"))!.revision,
        operationId: "d-out1", requestDigest: digest("d-out1"),
        items: [{ purpose: "系统文件", ref: "passwd", absPath: "/etc/passwd" }],
      }, "sess-main")).rejects.toThrow(/越出本会话授权目录/);
      await expect(goals.delivery({
        taskId: "t-1", expectedRevision: (await h.tasks.getCollaboration("t-1"))!.revision,
        operationId: "d-out2", requestDigest: digest("d-out2"),
        items: [{ purpose: "外部文件", ref: "outside", absPath: join(h.root, "outside.md") }],
      }, "sess-main")).rejects.toThrow(/越出本会话授权目录/);
      expect((await h.tasks.getCollaboration("t-1"))!.deliveryEventId).toBeNull();
      // 授权目录内的文件照常登记。
      const delivered = await goals.delivery({
        taskId: "t-1", expectedRevision: (await h.tasks.getCollaboration("t-1"))!.revision,
        operationId: "d-in", requestDigest: digest("d-in"),
        items: [{ purpose: "报告", ref: "ok.md", absPath: inside }],
      }, "sess-main");
      expect(delivered.manifestSha256).not.toBe("");
      expect((await h.tasks.getCollaboration("t-1"))!.deliveryEventId).not.toBeNull();
    } finally {
      h.db.close();
    }
  });

  it("arrange verifies the REAL partner config: nonexistent and disabled partners refuse; real names and fingerprints land on the card", async () => {
    const h = await harness();
    try {
      await insertThread(h.db);
      const goals = h.goals.collaboration as CollabFacet;
      await h.tasks.upsert({ id: "t-1", title: "月报汇总", threadId: "th-1" });
      // 不存在的伙伴直接拒绝。
      await expect(goals.arrange({
        taskId: "t-1", expectedRevision: 1, operationId: "a-ghost", requestDigest: digest("a-ghost"),
        executorPartnerId: "ghost-partner", reviewerPartnerId: "reviewer-b",
      }, "sess-main")).rejects.toThrow(/不存在或已删除/);
      // 停用的伙伴拒绝。
      h.configStore.upsertPartner({
        id: "reviewer-off", name: "停用验收员", role: "worker", enabled: false, runtime: "fake",
        description: "停用", capabilities: [],
      } satisfies PartnerUpsert);
      await expect(goals.arrange({
        taskId: "t-1", expectedRevision: 1, operationId: "a-off", requestDigest: digest("a-off"),
        executorPartnerId: "worker-a", reviewerPartnerId: "reviewer-off",
      }, "sess-main")).rejects.toThrow(/已停用/);
      expect(await h.tasks.getCollaboration("t-1")).toBeNull();
      // 正常安排：displayName 来自真实配置，卡片带来源指纹。
      const card = await goals.arrange({
        taskId: "t-1", expectedRevision: 1, operationId: "a-ok", requestDigest: digest("a-ok"),
        executorPartnerId: "worker-a", reviewerPartnerId: "reviewer-b",
      }, "sess-main");
      expect(card.roles.executor).toMatchObject({ id: "worker-a", displayName: "执行伙伴" });
      expect(card.roles.executor.sourceFingerprint).toMatch(/^[0-9a-f]{64}:[0-9a-f]{64}$/);
      expect(card.roles.reviewer?.sourceFingerprint).toMatch(/^[0-9a-f]{64}:[0-9a-f]{64}$/);
      expect(card.roles.executor.sourceFingerprint).not.toBe(card.roles.reviewer?.sourceFingerprint);
    } finally {
      h.db.close();
    }
  });

  it("two alias partners with the SAME source fingerprint refuse independent review", async () => {
    const h = await harness();
    try {
      await insertThread(h.db);
      const goals = h.goals.collaboration as CollabFacet;
      await h.tasks.upsert({ id: "t-1", title: "月报汇总", threadId: "th-1" });
      // 同一来源配置的两个别名：同 runtime、同命令形状 → 同指纹 → 独立验收拒绝。
      const aliasBase = {
        role: "worker" as const, enabled: true, runtime: "pi-session", capabilities: [], model: null,
        defaultSkills: [], defaultCwd: null, description: "别名",
      };
      h.configStore.upsertPartner({ id: "alias-a", name: "别名甲", ...aliasBase } satisfies PartnerUpsert);
      h.configStore.upsertPartner({ id: "alias-b", name: "别名乙", ...aliasBase } satisfies PartnerUpsert);
      await expect(goals.arrange({
        taskId: "t-1", expectedRevision: 1, operationId: "a-alias", requestDigest: digest("a-alias"),
        executorPartnerId: "alias-a", reviewerPartnerId: "alias-b",
      }, "sess-main")).rejects.toThrow(/别名不得绕过独立验收/);
      expect(await h.tasks.getCollaboration("t-1")).toBeNull();
    } finally {
      h.db.close();
    }
  });

  it("reassign supports reviewerIsUser and keeps verifying partners; settle honors the caller's revision", async () => {
    const h = await harness();
    try {
      await insertThread(h.db);
      const goals = h.goals.collaboration as CollabFacet;
      await h.tasks.upsert({ id: "t-1", title: "月报汇总", threadId: "th-1" });
      const card = await goals.arrange({
        taskId: "t-1", expectedRevision: 1, operationId: "a-r", requestDigest: digest("a-r"),
        executorPartnerId: "worker-a", reviewerPartnerId: "reviewer-b",
      }, "sess-main");
      // 改派回用户本人验收。
      await goals.reassign({
        taskId: "t-1", expectedRevision: card.revision, operationId: "r-user", requestDigest: digest("r-user"),
        reviewerIsUser: true,
      }, "sess-main");
      const after = (await h.tasks.getCollaboration("t-1"))!;
      expect(after.roles.reviewer).toMatchObject({ kind: "user", id: "owner" });
      // 改派到停用伙伴拒绝。
      h.configStore.upsertPartner({
        id: "off-exec", name: "停用执行员", role: "worker", enabled: false, runtime: "fake",
        description: "停用", capabilities: [],
      } satisfies PartnerUpsert);
      await expect(goals.reassign({
        taskId: "t-1", expectedRevision: after.revision, operationId: "r-off", requestDigest: digest("r-off"),
        executorPartnerId: "off-exec",
      }, "sess-main")).rejects.toThrow(/已停用/);
      // settle 携带过期版本 → 冲突；当前版本 → 通过并落 done。
      await expect(goals.settle({
        taskId: "t-1", expectedRevision: after.revision - 1, operationId: "s-stale", requestDigest: digest("s-stale"),
        completedNote: "x",
      }, "sess-main")).rejects.toThrow(/协作版本已变化/);
    } finally {
      h.db.close();
    }
  });

  it("gates collaboration reads on task_read and collaboration writes on task_collaborate", async () => {
    const h = await harness({ taskRead: false, taskCollaborate: false, partnerDelegate: true });
    try {
      await insertThread(h.db);
      await seededCard(h, "t-1");
      const goals = h.goals.collaboration as CollabFacet;
      await expect(goals.card("t-1", "sess-x")).rejects.toThrow("无权读取任务协作状态");
      await expect(goals.history("t-1", { limit: 5 }, "sess-x")).rejects.toThrow("无权读取任务协作状态");
      await expect(goals.arrange({
        taskId: "t-1", expectedRevision: 1, operationId: "a", requestDigest: "d",
        executorPartnerId: "worker-a", reviewerPartnerId: "reviewer-b",
      }, "sess-x")).rejects.toThrow("无权驱动任务协作");
      await expect(goals.applyVerdict("t-1", "job-x", "sess-x")).rejects.toThrow("无权驱动任务协作");
    } finally {
      h.db.close();
    }
  });
});

describe("C06a dual-source collaboration dispatch gate", () => {
  it("requires BOTH sources; either alone refuses, both pass", () => {
    expect(() => assertCollaborationDelegateGrants({ taskCollaborate: true, partnerDelegate: true })).not.toThrow();
    expect(() => assertCollaborationDelegateGrants({ taskCollaborate: false, partnerDelegate: true })).toThrow(/任一缺失/);
    expect(() => assertCollaborationDelegateGrants({ taskCollaborate: true, partnerDelegate: false })).toThrow(/任一缺失/);
    expect(() => assertCollaborationDelegateGrants({ taskCollaborate: false, partnerDelegate: false })).toThrow(/任一缺失/);
  });
});

describe("C06a tool-level parameters and answer smuggling", () => {
  type RegisteredTool = {
    readonly name: string;
    readonly parameters: object;
    readonly execute: (
      id: string,
      params: Record<string, unknown>,
      signal?: AbortSignal,
      onUpdate?: unknown,
      ctx?: unknown,
    ) => Promise<{ readonly content: ReadonlyArray<{ readonly type: string; readonly text?: string }>; readonly details?: unknown }>;
  };

  /** Installs a capturing stand-in bridge and registers BOTH real extension tools against it. */
  function toolHarness(): {
    tools: Map<string, RegisteredTool>;
    ctx: { sessionManager: { getSessionId: () => string; getSessionFile: () => string | undefined } };
    calls: {
      applyVerdict: unknown[][];
      arrange: unknown[][];
      history: unknown[][];
      delegate: unknown[];
      change: unknown[][];
      reassign: unknown[][];
      settle: unknown[][];
      delivery: unknown[][];
    };
  } {
    const calls = {
      applyVerdict: [] as unknown[][], arrange: [] as unknown[][], history: [] as unknown[][], delegate: [] as unknown[],
      change: [] as unknown[][], reassign: [] as unknown[][], settle: [] as unknown[][], delivery: [] as unknown[][],
    };
    setJinnHostBridge(
      {
        protocolVersion: 1,
        resolveThreadId: (id: string) => id,
        goals: {
          listTasks: async () => ({ items: [], total: 0, nextCursor: null }),
          upsertTask: async () => { throw new Error("not exercised"); },
          removeTask: async () => false,
          collaboration: {
            arrange: async (input: unknown, sessionId: string) => {
              calls.arrange.push([input, sessionId]);
              return { taskId: "t-1", phase: "plan", revision: 2, definitionVersion: 1, activeJobId: null };
            },
            history: async (taskId: string, page: unknown, sessionId: string) => {
              calls.history.push([taskId, page, sessionId]);
              return {
                items: [{ id: "ev-1", seq: 3, kind: "arrange", actor: { kind: "agent", id: "main-agent", displayName: "主 Agent" }, createdAt: "now", operationId: "a1", partnerJobId: null, relatedEventId: null, payload: { schemaVersion: 1, fields: {} } }],
                total: 1, nextCursor: null, hasMore: false,
              };
            },
            applyVerdict: async (taskId: string, jobId: string, sessionId: string) => {
              calls.applyVerdict.push([taskId, jobId, sessionId]);
              return { taskId, jobId, outcome: { status: "pass", items: [] }, reworkLimit: 1, reworkUsed: 0 };
            },
            change: async (input: unknown, sessionId: string) => { calls.change.push([input, sessionId]); return { id: "ev", seq: 4, definitionVersion: 2 }; },
            reassign: async (input: unknown, sessionId: string) => { calls.reassign.push([input, sessionId]); return { id: "ev", seq: 5 }; },
            settle: async (input: unknown, sessionId: string) => { calls.settle.push([input, sessionId]); return { task: { id: "t-1", status: "done" } }; },
            delivery: async (input: unknown, sessionId: string) => { calls.delivery.push([input, sessionId]); return { deliveryEventId: "de", manifestSha256: "m" }; },
          },
        },
        partners: {
          delegate: async (input: unknown) => {
            calls.delegate.push(input);
            return {
              id: "job-1", jobId: "job-1", parentThreadId: "th-1", partnerId: "worker-a", status: "queued",
              prompt: "p", expectedOutput: null, contextRefs: [], cwd: null, resultSummary: null,
              artifacts: [], createdAt: "now", finishedAt: null, externalSessionId: null, tokenUsage: null, runtime: "fake",
            };
          },
        },
      } as unknown as JinnHostBridge,
      testScopeResolver,
    );
    const tools = new Map<string, RegisteredTool>();
    const pi = {
      registerTool: (tool: RegisteredTool) => { tools.set(tool.name, tool); },
      getActiveTools: () => Array.from(tools.keys()),
      on: () => undefined,
    };
    registerTaskTools(pi as never);
    jinnPartnersExtension(pi as never);
    const ctx = { sessionManager: { getSessionId: () => "sess-1", getSessionFile: () => undefined } };
    return { tools, ctx, calls };
  }

  it("apply_verdict cannot smuggle an answer through tool args; the host gets only (taskId, jobId, sessionId)", async () => {
    const h = toolHarness();
    try {
      await expect(h.tools.get("task_collaborate")!.execute("call-1", {
        action: "apply_verdict", id: "t-1", jobId: "job-9",
        answerText: "伪造的完整答复", verdict: "全部通过",
      }, undefined, undefined, h.ctx)).rejects.toThrow(/不接受 answerText/);
      expect(h.calls.applyVerdict).toEqual([]);
      await h.tools.get("task_collaborate")!.execute("call-2", { action: "apply_verdict", id: "t-1", jobId: "job-9" }, undefined, undefined, h.ctx);
      expect(h.calls.applyVerdict).toEqual([["t-1", "job-9", "sess-1"]]);
    } finally {
      setJinnHostBridge(null);
    }
  });

  it("collaboration actions flow through the real tool under their bounded field allow-list", async () => {
    const h = toolHarness();
    try {
      // C06c E2E found the gap: the card's per-criterion standards MUST be settable at arrange
      // time through the tool (product §3), matching what the host bridge already accepts.
      await h.tools.get("task_collaborate")!.execute("call-2", {
        action: "arrange", id: "t-1", expectedRevision: 2, operationId: "a1", requestDigest: "d",
        executorPartnerId: "worker-a", reviewerPartnerId: "reviewer-b",
        criteria: [{ id: "crit-total", text: "汇总 160" }],
      }, undefined, undefined, h.ctx);
      expect(h.calls.arrange).toEqual([[
        expect.objectContaining({ taskId: "t-1", expectedRevision: 2, operationId: "a1", executorPartnerId: "worker-a", reviewerPartnerId: "reviewer-b", criteria: [{ id: "crit-total", text: "汇总 160" }] }),
        "sess-1",
      ]]);
      await h.tools.get("task_collaborate")!.execute("call-2b", {
        action: "arrange", id: "t-1", expectedRevision: 2, operationId: "a2", requestDigest: "d",
        executorPartnerId: "worker-a", reviewerPartnerId: "reviewer-b",
      }, undefined, undefined, h.ctx);
      expect(h.calls.arrange[1]![0]).not.toHaveProperty("criteria");
      await h.tools.get("task_read")!.execute("call-3", { action: "history", id: "t-1", historyLimit: 4 }, undefined, undefined, h.ctx);
      expect(h.calls.history).toEqual([["t-1", { cursor: null, limit: 4 }, "sess-1"]]);
    } finally {
      setJinnHostBridge(null);
    }
  });

  it("change criteria, delivery text items and reassign reviewerIsUser flow through the tool", async () => {
    const h = toolHarness();
    try {
      await h.tools.get("task_collaborate")!.execute("c1", {
        action: "change", id: "t-1", expectedRevision: 3, operationId: "ch1",
        criteria: [{ id: "crit-new", text: "新标准" }],
      }, undefined, undefined, h.ctx);
      expect(h.calls.change).toEqual([[
        expect.objectContaining({ taskId: "t-1", expectedRevision: 3, criteria: [{ id: "crit-new", text: "新标准" }] }),
        "sess-1",
      ]]);
      await h.tools.get("task_collaborate")!.execute("c2", {
        action: "delivery", id: "t-1", expectedRevision: 3, operationId: "d1",
        deliveryItems: [{ purpose: "摘要", ref: "summary", text: "纯文本交付内容" }],
      }, undefined, undefined, h.ctx);
      expect(h.calls.delivery).toEqual([[
        expect.objectContaining({ items: [{ purpose: "摘要", ref: "summary", text: "纯文本交付内容" }] }),
        "sess-1",
      ]]);
      await h.tools.get("task_collaborate")!.execute("c3", {
        action: "reassign", id: "t-1", expectedRevision: 3, operationId: "r1", reviewerIsUser: true,
      }, undefined, undefined, h.ctx);
      expect(h.calls.reassign).toEqual([[
        expect.objectContaining({ taskId: "t-1", reviewerIsUser: true }),
        "sess-1",
      ]]);
      await h.tools.get("task_collaborate")!.execute("c4", {
        action: "settle", id: "t-1", expectedRevision: 3, operationId: "s1", completionNote: "依据充分",
      }, undefined, undefined, h.ctx);
      expect(h.calls.settle).toEqual([[
        expect.objectContaining({ taskId: "t-1", expectedRevision: 3, completedNote: "依据充分" }),
        "sess-1",
      ]]);
    } finally {
      setJinnHostBridge(null);
    }
  });

  it("history keeps its bounded verdict/delivery payload summary and halves under budget pressure", async () => {
    const h = toolHarness();
    try {
      // 结构化要点保留：分页查询按请求的 limit 执行。
      await h.tools.get("task_read")!.execute("h1", { action: "history", id: "t-1", historyLimit: 4 }, undefined, undefined, h.ctx);
      expect(h.calls.history).toEqual([["t-1", { cursor: null, limit: 4 }, "sess-1"]]);
      // 折半收敛：让单页超预算（构造大 payload），工具必须减半而不是报错或丢页。
      setJinnHostBridge(
        {
          protocolVersion: 1,
          resolveThreadId: (id: string) => id,
          goals: {
            listTasks: async () => ({ items: [], total: 0, nextCursor: null }),
            upsertTask: async () => { throw new Error("not exercised"); },
            removeTask: async () => false,
            collaboration: {
              history: async (taskId: string, page: { limit: number }) => ({
                items: Array.from({ length: page.limit }, (_, index) => ({
                  id: `ev-${index}`, seq: index + 1, kind: "verdict",
                  actor: { kind: "partner", id: "reviewer-b", displayName: "验收伙伴" },
                  createdAt: "now", operationId: `v${index}`, partnerJobId: null, relatedEventId: null,
                  payload: { schemaVersion: 1, fields: { status: "pass", items: Array.from({ length: 10 }, (_, item) => ({ criterionId: `crit-${item}`, decision: "pass", reason: "核".repeat(150), evidenceRefs: ["r"] })) } },
                })),
                total: page.limit, limit: page.limit, hasMore: false, nextCursor: null,
              }),
            },
          },
        } as unknown as JinnHostBridge,
        testScopeResolver,
      );
      // 40 条 × 长理由必然超出单次返回预算：工具必须折半收敛到预算内，而不是报错或丢页。
      const result = await h.tools.get("task_read")!.execute("h2", { action: "history", id: "t-1", historyLimit: 40 }, undefined, undefined, h.ctx);
      const text = result.content[0]?.text ?? "";
      expect(text).not.toContain("manifestSha256");
      const effectiveLimit = /"limit":(\d+)/u.exec(text)?.[1];
      expect(Number(effectiveLimit)).toBeLessThan(40);
      expect(Number(effectiveLimit)).toBeGreaterThan(0);
    } finally {
      setJinnHostBridge(null);
    }
  });

  it("a collaboration action without the collaboration facet fails loudly instead of reaching upsertTask", async () => {
    const h = toolHarness();
    try {
      setJinnHostBridge(
        {
          protocolVersion: 1,
          resolveThreadId: (id: string) => id,
          goals: {
            listTasks: async () => ({ items: [], total: 0, nextCursor: null }),
            upsertTask: async () => ({ id: "t-9", title: "不应被创建" }),
            removeTask: async () => false,
            // collaboration 缺失：协作动作必须显式失败，而不是穿透到普通 upsert。
          },
        } as unknown as JinnHostBridge,
        testScopeResolver,
      );
      const tools = new Map<string, RegisteredTool>();
      const pi = { registerTool: (tool: RegisteredTool) => { tools.set(tool.name, tool); }, getActiveTools: () => Array.from(tools.keys()), on: () => undefined };
      registerTaskTools(pi as never);
      await expect(tools.get("task_collaborate")!.execute("m1", {
        action: "pause", id: "t-1", expectedRevision: 2, operationId: "p1",
      }, undefined, undefined, h.ctx)).rejects.toThrow(/任务协作服务未装配/);
    } finally {
      setJinnHostBridge(null);
    }
  });

  it("partner_delegate carries the collaboration binding in its schema; plain delegation stays untouched", async () => {
    const h = toolHarness();
    try {
      const schema = h.tools.get("partner_delegate")!.parameters as Parameters<typeof Check>[0];
      expect(Check(schema, { partnerId: "worker-a", prompt: "执行", collaboration: { taskId: "t-1", expectedRevision: 3, operationId: "d1" } })).toBe(true);
      // The binding object structurally cannot carry an answer.
      expect(Check(schema, { partnerId: "worker-a", prompt: "执行", collaboration: { taskId: "t-1", expectedRevision: 3, operationId: "d1", answerText: "伪造" } })).toBe(false);
      await h.tools.get("partner_delegate")!.execute("call-1", { partnerId: "worker-a", prompt: "执行", collaboration: { taskId: "t-1", expectedRevision: 3, operationId: "d1" } }, undefined, undefined, h.ctx);
      expect(h.calls.delegate).toHaveLength(1);
      expect(h.calls.delegate[0]).toMatchObject({ partnerId: "worker-a", collaboration: { taskId: "t-1", expectedRevision: 3, operationId: "d1" } });
      await h.tools.get("partner_delegate")!.execute("call-2", { partnerId: "worker-a", prompt: "普通委派" }, undefined, undefined, h.ctx);
      expect("collaboration" in (h.calls.delegate[1] as Record<string, unknown>)).toBe(false);
    } finally {
      setJinnHostBridge(null);
    }
  });
});


describe("C06a host bridge dual-source dispatch gate", () => {
  function delegateHarness(grants: { taskCollaborate: boolean; partnerDelegate: boolean }): {
    partners: NonNullable<JinnHostBridge["partners"]>;
    delegateCollaborationTask: ReturnType<typeof vi.fn>;
    plainDelegate: ReturnType<typeof vi.fn>;
  } {
    const delegateCollaborationTask = vi.fn(async () => ({
      job: { id: "job-c", parentThreadId: "th-1", partnerId: "worker-a", status: "queued", prompt: "执行", artifacts: [], createdAt: "now", finishedAt: null },
      started: true,
    }));
    const plainDelegate = vi.fn(async () => ({
      id: "job-p", parentThreadId: "th-1", partnerId: "worker-a", status: "queued", prompt: "普通", artifacts: [], createdAt: "now", finishedAt: null,
    }));
    const deps = {
      sessionHost: {
        resolveThreadId: (id: string) => id,
        sessionCanUseOwnerTool: (sessionId: string, name: string) =>
          name === "partner_delegate" ? grants.partnerDelegate : name === "task_collaborate" ? grants.taskCollaborate : true,
      },
      partnerManager: { delegate: plainDelegate, delegateCollaborationTask },
      browserManager: {},
      configStore: { getPaths: () => ({ browserMandatesFile: "/tmp/jinn-c06a-mandates.json" }) },
    } as unknown as HostBridgeDeps;
    return { partners: registerJinnHostBridge(deps).partners!, delegateCollaborationTask, plainDelegate };
  }

  it("a collaboration dispatch needs BOTH grants right now; plain delegation keeps working with one", async () => {
    // Both sources granted → the whole-group binding path runs, with the host deriving the digest.
    const both = delegateHarness({ taskCollaborate: true, partnerDelegate: true });
    const job = await both.partners.delegate({
      sessionId: "sess-main", parentThreadId: "th-1", partnerId: "worker-a", prompt: "执行",
      collaboration: { taskId: "t-1", expectedRevision: 2, operationId: "d1" },
    });
    expect(job.id).toBe("job-c");
    expect(both.plainDelegate).not.toHaveBeenCalled();
    const bound = both.delegateCollaborationTask.mock.calls[0]![0] as Record<string, unknown>;
    expect(bound).toMatchObject({
      taskId: "t-1", expectedRevision: 2, operationId: "d1", partnerId: "worker-a",
      actor: { kind: "agent", id: "main-agent", displayName: "主 Agent" },
    });
    expect(typeof bound.requestDigest).toBe("string");
    expect((bound.requestDigest as string).length).toBe(64);

    // task_collaborate revoked → refused fail-closed, zero side effects.
    const revoked = delegateHarness({ taskCollaborate: false, partnerDelegate: true });
    await expect(revoked.partners.delegate({
      sessionId: "sess-main", parentThreadId: "th-1", partnerId: "worker-a", prompt: "执行",
      collaboration: { taskId: "t-1", expectedRevision: 2, operationId: "d2" },
    })).rejects.toThrow(/任一缺失/);
    expect(revoked.delegateCollaborationTask).not.toHaveBeenCalled();

    // partner_delegate revoked → also refused for a collaboration dispatch.
    const revokedDelegation = delegateHarness({ taskCollaborate: true, partnerDelegate: false });
    await expect(revokedDelegation.partners.delegate({
      sessionId: "sess-main", parentThreadId: "th-1", partnerId: "worker-a", prompt: "执行",
      collaboration: { taskId: "t-1", expectedRevision: 2, operationId: "d3" },
    })).rejects.toThrow(/无权委派|任一缺失/);
    expect(revokedDelegation.delegateCollaborationTask).not.toHaveBeenCalled();

    // Plain (unbound) delegation with ONLY partner_delegate is untouched — no grant transference.
    const plain = delegateHarness({ taskCollaborate: false, partnerDelegate: true });
    const plainJob = await plain.partners.delegate({ sessionId: "sess-main", parentThreadId: "th-1", partnerId: "worker-a", prompt: "普通委派" });
    expect(plainJob.id).toBe("job-p");
    expect(plain.plainDelegate).toHaveBeenCalledTimes(1);
    expect(plain.delegateCollaborationTask).not.toHaveBeenCalled();
  });
});

it("requires the collaboration grant before forwarding an upstream reopen", async () => {
  const h = await harness({ taskRead: true, taskCollaborate: false, partnerDelegate: true });
  try {
    const reopenUpstream = vi.fn(async () => ({ status: "reopened" as const, flowVersion: 4 }));
    const goals = goalsBridge({
      goalService: {} as never, taskService: h.taskService, partnerManager: h.manager, repos: h.repos,
      resolveThreadId: id => id, authorizedWorkspacesOf: async () => [h.cwd],
      canUseOwnerTool: (_session, name) => name === "task_collaborate" && h.grants.taskCollaborate,
      workflow: { reopenUpstream },
    });
    const request = { parentTaskId: "parent", targetTaskIds: ["upstream"], operationId: "decision",
      feedback: "Correct the contract", evidenceRefs: ["task:downstream"] };
    await expect(goals.collaboration!.reopenUpstream!(request, "session")).rejects.toThrow();
    expect(reopenUpstream).not.toHaveBeenCalled();
    h.grants.taskCollaborate = true;
    await expect(goals.collaboration!.reopenUpstream!(request, "session")).resolves.toMatchObject({ status: "reopened" });
    expect(reopenUpstream).toHaveBeenCalledWith(request);
  } finally { h.db.close(); }
});
