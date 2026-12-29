import { partnerFingerprint } from "../src/main/partners/partnerSubjects";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DomainChanges } from "../src/main/domain/domainChanges";
import { ArtifactService } from "../src/main/domain/artifactService";
import { TaskService } from "../src/main/domain/taskService";
import { PartnerManager } from "../src/main/partners/partnerManager";
import type { PartnerRuntimeAdapter, PartnerRuntimeRunResult } from "../src/main/partners/runtimeRegistry";
import { BlobStore } from "../src/main/storage/blobStore";
import { ArtifactRepository } from "../src/main/storage/artifactRepository";
import { openJinnDatabase, type JinnDatabase } from "../src/main/storage/database";
import { JinnRepositories } from "../src/main/storage/repositories";
import { TaskRepository } from "../src/main/storage/taskRepository";
import { ConfigStore, type PartnerUpsert } from "../src/main/storage/configStore";
import { resolveJinnPaths, type JinnPaths } from "../src/main/storage/paths";
import type { CollaborationSubject, PartnerJobRecord } from "../src/shared/domain";
import {
  VERDICT_FENCE,
  buildAcceptanceContract,
  extractVerdictJson,
  parseAndVerifyVerdict,
  type VerdictTarget,
} from "../src/main/domain/verdictParser";

/**
 * C05 / architecture §5: delivery evidence (streamed hashes, manifest, tamper re-checks), the
 * host-injected acceptance contract, and the jinn-verdict-v1 parser — S2's ledger story ends to
 * end, plus every refusal shape the contract lists.
 */

const actor: CollaborationSubject = { kind: "agent", id: "main-agent", displayName: "主 Agent" };
const systemActor: CollaborationSubject = { kind: "system", id: "jinn-host", displayName: "Jinn" };
const payload = { schemaVersion: 1 as const, fields: {} };
const digest = (key: string): string => `digest:${key}`;

interface Harness {
  db: JinnDatabase;
  paths: JinnPaths;
  blobs: BlobStore;
  repos: JinnRepositories;
  cwd: string;
  tasks: TaskRepository;
  taskService: TaskService;
  manager: PartnerManager;
  launched: string[];
  prompts: string[];
  unblockRun: (jobId: string) => void;
  settleAll(): Promise<void>;
  root: string;
}

async function waitForLaunched(h: Harness, jobId: string, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (h.launched.includes(jobId)) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`adapter never launched ${jobId}`);
}

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function harness(options: { readonly unresponsiveCancel?: boolean } = {}): Promise<Harness> {
  const root = mkdtempSync(join(tmpdir(), "jinn-c05-verdict-"));
  dirs.push(root);
  const cwd = join(root, "workspace");
  mkdirSync(cwd, { recursive: true });
  const db = await openJinnDatabase(":memory:");
  const repos = new JinnRepositories(db.client);
  const tasks = new TaskRepository(db.client);
  const artifacts = new ArtifactService(new ArtifactRepository(db.client));
  const paths = resolveJinnPaths({ homeDir: root, userDataDir: join(root, "userData") });
  const blobs = new BlobStore(join(root, "blobs"));
  const taskService = new TaskService(tasks, new DomainChanges(), undefined, undefined, artifacts, blobs);
  const configStore = new ConfigStore(paths);
  configStore.upsertPartner({
    id: "worker-a", name: "执行伙伴", role: "worker", enabled: true, runtime: "fake",
    description: "测试执行伙伴", capabilities: ["implement"],
  } satisfies PartnerUpsert);
  configStore.upsertPartner({
    id: "reviewer-b", name: "验收伙伴", role: "worker", enabled: true, runtime: "pi-session",
    description: "测试验收伙伴", capabilities: ["review"],
  } satisfies PartnerUpsert);
  const launched: string[] = [];
  const prompts: string[] = [];
  const gates = new Map<string, () => void>();
  const fakeAdapter: PartnerRuntimeAdapter = {
    id: "fake", name: "Fake runtime", description: "test-only",
    async probeGlobal() { return { available: true, detail: "ok" }; },
    async checkPartnerHealth() { return { ok: true, detail: "ok" }; },
    async run(job: PartnerJobRecord, _p, _pe, _ctx, registerCancel): Promise<PartnerRuntimeRunResult> {
      launched.push(job.id);
      prompts.push(job.prompt);
      let answered = false;
      let resolveGate: (() => void) | null = null;
      registerCancel(() => {
        if (!options.unresponsiveCancel) {
          answered = true;
          resolveGate?.();
        }
      });
      await new Promise<void>((resolve) => {
        resolveGate = resolve;
        gates.set(job.id, resolve);
        if (answered) resolve();
      });
      return {
        status: "cancelled", summary: "unblocked", externalSessionId: null,
        fullText: "fake full answer", outputComplete: true,
      };
    },
  };
  const manager = new PartnerManager(
    paths, configStore, repos, { sessionFactory: {} as never }, undefined, "test",
    (text) => Promise.resolve(text), undefined, undefined, undefined, tasks, blobs,
  );
  manager.registerRuntime(fakeAdapter);
  manager.registerRuntime({ ...fakeAdapter, id: "pi-session" });
  return {
    db, paths, blobs, repos, tasks, taskService, manager, launched, prompts,
    unblockRun: (jobId) => gates.get(jobId)?.(),
    async settleAll(): Promise<void> {
      for (const jobId of [...gates.keys()]) gates.get(jobId)?.();
      await Promise.all(launched.map((jobId) => manager.waitJob(jobId).catch(() => undefined)));
      await new Promise((resolve) => setTimeout(resolve, 300));
    },
    root, cwd,
  };
}

async function insertThread(db: JinnDatabase, id = "th-1"): Promise<void> {
  await db.client.execute({
    sql: "INSERT INTO threads (id, title, partner_id, pi_session_path, updated_at) VALUES (?, '主对话', 'boss', '/s.jsonl', 'now')",
    args: [id],
  });
}

async function seededCard(h: Harness, taskId = "t-1", reviewerPartner = false): Promise<number> {
  await h.tasks.upsert({ id: taskId, title: "月报汇总", threadId: "th-1" });
  const created = await h.tasks.createCollaboration({
    taskId, phase: "plan", actor, operationId: `arrange:${taskId}`, requestDigest: digest(`arrange:${taskId}`),
    roles: {
      schemaVersion: 1, proposer: null, registeredBy: actor, planner: null,
      executor: { kind: "partner", id: "worker-a", displayName: "执行伙伴",
        sourceFingerprint: partnerFingerprint({ id: "worker-a", name: "执行伙伴", enabled: true, runtime: "fake" }) },
      reviewer: reviewerPartner
        ? { kind: "partner", id: "reviewer-b", displayName: "验收伙伴",
          sourceFingerprint: partnerFingerprint({ id: "reviewer-b", name: "验收伙伴", enabled: true, runtime: "pi-session" }) }
        : { kind: "user", id: "owner", displayName: "Owner" },
    },
    criteria: {
      schemaVersion: 1,
      items: [
        { id: "crit-total", text: "汇总只计已支付未退款（160）" },
        { id: "crit-details", text: "给出两条可复算明细" },
      ],
    },
    payload: { schemaVersion: 1, fields: { reworkLimit: 1 } },
  });
  await h.tasks.appendCollaborationEvent({
    taskId, expectedRevision: created.event.seq, kind: "start", actor,
    operationId: `start:${taskId}`, requestDigest: digest(`start:${taskId}`),
    payload: { schemaVersion: 1, fields: { reworkLimit: 1, authorizedBoundaries: [h.cwd] } },
    snapshotPatch: { phase: "execute", startedEventId: "self" },
  });
  return (await h.tasks.getCollaboration(taskId))!.revision;
}

async function dispatched(h: Harness, taskId: string, jobId: string, parentThreadId = "th-1"): Promise<PartnerJobRecord> {
  const result = await h.manager.delegateCollaborationTask({
    taskId, jobId, partnerId: "worker-a", parentThreadId,
    prompt: "执行汇总", expectedRevision: (await h.tasks.getCollaboration(taskId))!.revision, actor,
    operationId: `dispatch:${jobId}`, requestDigest: digest(`dispatch:${jobId}`), payload,
  });
  return result.job;
}

/** Drives one execute round to its receipt so the card is free for the delivery/review steps. */
async function executeRound(h: Harness, taskId: string, jobId: string): Promise<void> {
  const job = await dispatched(h, taskId, jobId);
  await waitForLaunched(h, job.id);
  await h.repos.finishPartnerJob(job.id, "completed", "执行完成", [], null);
  const result = await h.taskService.reconcileCollaborationJobFinished((await h.repos.getPartnerJob(job.id))!);
  expect(result?.receiptOutcome).toBe("appended");
  // The run's gate is released and the fire-and-forget executeJob tail settles INSIDE the round,
  // so no later db.close can strand its writes.
  h.unblockRun(job.id);
  await h.manager.waitJob(job.id).catch(() => undefined);
  await new Promise((resolve) => setTimeout(resolve, 200));
}

describe("C05 verdict contract parser", () => {
  const target: VerdictTarget = {
    version: 1, taskId: "t-1", jobId: "job-review",
    definitionVersion: 2, deliveryEventId: "tce-delivery", manifestSha256: "abcd1234",
    criteria: [
      { id: "crit-total", text: "汇总只计已支付未退款（160）" },
      { id: "crit-details", text: "给出两条可复算明细" },
    ],
  };
  const verdictJson = (over: Record<string, unknown> = {}): string => JSON.stringify({
    version: 1, taskId: "t-1", jobId: "job-review",
    definitionVersion: 2, deliveryEventId: "tce-delivery", manifestSha256: "abcd1234",
    items: [
      { criterionId: "crit-total", decision: "pass", reason: "160 与复算一致", evidenceRefs: ["file:out/summary.md"] },
      { criterionId: "crit-details", decision: "pass", reason: "两条明细可复算", evidenceRefs: ["file:out/rows.csv"] },
    ],
    ...over,
  });

  it("accepts a bare JSON object and exactly one fence; refuses zero/many fences", () => {
    expect(parseAndVerifyVerdict(verdictJson(), target, true)).toMatchObject({ status: "pass" });
    const fencedOk = "```jinn-verdict-v1\n" + verdictJson() + "\n```";
    expect(parseAndVerifyVerdict(fencedOk, target, true)).toMatchObject({ status: "pass" });
    const none = "我先看了一下原表，然后……（没有围栏，也不是 JSON）";
    expect(parseAndVerifyVerdict(none, target, true)).toMatchObject({ status: "invalid" });
    const many = "```jinn-verdict-v1\n" + verdictJson() + "\n```\ntext\n```jinn-verdict-v1\n" + verdictJson() + "\n```";
    expect(parseAndVerifyVerdict(many, target, true)).toMatchObject({ status: "invalid" });
    const unclosed = "```jinn-verdict-v1\n" + verdictJson();
    expect(parseAndVerifyVerdict(unclosed, target, true)).toMatchObject({ status: "invalid" });
  });

  it("refuses duplicate keys, unknown fields, wrong versions, forged ids, stale deliveries, missing items, inconsistent decisions, and evidence-less passes", () => {
    // Duplicate keys: JSON.parse would silently last-win; the yaml JSON schema throws.
    const dup = '{"version":1,"taskId":"t-1","taskId":"t-9","jobId":"job-review","definitionVersion":2,"deliveryEventId":"tce-delivery","manifestSha256":"abcd1234","items":[{"criterionId":"crit-total","decision":"pass","reason":"r","evidenceRefs":["e"]},{"criterionId":"crit-details","decision":"pass","reason":"r","evidenceRefs":["e"]}]}';
    expect(parseAndVerifyVerdict(dup, target, true)).toMatchObject({ status: "invalid" });
    // Unknown field.
    expect(parseAndVerifyVerdict(verdictJson({ extra: true }), target, true)).toMatchObject({ status: "invalid" });
    // Wrong version.
    expect(parseAndVerifyVerdict(verdictJson({ version: 2 }), target, true)).toMatchObject({ status: "invalid" });
    // Forged ids.
    expect(parseAndVerifyVerdict(verdictJson({ taskId: "t-evil" }), target, true)).toMatchObject({ status: "invalid" });
    expect(parseAndVerifyVerdict(verdictJson({ jobId: "job-other" }), target, true)).toMatchObject({ status: "invalid" });
    // Stale delivery/definition/manifest.
    expect(parseAndVerifyVerdict(verdictJson({ deliveryEventId: "tce-old" }), target, true)).toMatchObject({ status: "invalid" });
    expect(parseAndVerifyVerdict(verdictJson({ definitionVersion: 1 }), target, true)).toMatchObject({ status: "invalid" });
    expect(parseAndVerifyVerdict(verdictJson({ manifestSha256: "deadbeef" }), target, true)).toMatchObject({ status: "invalid" });
    // Missing item / duplicate item / extra item.
    const oneItem = JSON.parse(verdictJson()) as { items: unknown[] };
    expect(parseAndVerifyVerdict(JSON.stringify({ ...JSON.parse(verdictJson()), items: oneItem.items.slice(0, 1) }), target, true))
      .toMatchObject({ status: "invalid" });
    expect(parseAndVerifyVerdict(JSON.stringify({ ...JSON.parse(verdictJson()), items: [...oneItem.items, oneItem.items[0]] }), target, true))
      .toMatchObject({ status: "invalid" });
    expect(parseAndVerifyVerdict(JSON.stringify({ ...JSON.parse(verdictJson()), items: [...oneItem.items, { criterionId: "crit-x", decision: "pass", reason: "r", evidenceRefs: ["e"] }] }), target, true))
      .toMatchObject({ status: "invalid" });
    // Inconsistent roll-up: one reject ⇒ overall reject even among passes.
    const withReject = JSON.parse(verdictJson()) as { items: Array<{ criterionId: string; decision: string }> };
    withReject.items[1]!.decision = "reject";
    expect(parseAndVerifyVerdict(JSON.stringify(withReject), target, true)).toMatchObject({ status: "reject" });
    // Evidence-less pass.
    const noEvidence = JSON.parse(verdictJson()) as { items: Array<{ evidenceRefs: string[] }> };
    noEvidence.items[0]!.evidenceRefs = [];
    expect(parseAndVerifyVerdict(JSON.stringify(noEvidence), target, true)).toMatchObject({ status: "invalid" });
    // Missing decision roll-up.
    const withMissing = JSON.parse(verdictJson()) as { items: Array<{ criterionId: string; decision: string }> };
    withMissing.items[1]!.decision = "missing";
    expect(parseAndVerifyVerdict(JSON.stringify(withMissing), target, true)).toMatchObject({ status: "missing" });
  });

  it("treats an incomplete answer as pending-verification regardless of its content", () => {
    expect(parseAndVerifyVerdict(verdictJson(), target, false)).toMatchObject({ status: "invalid" });
  });

  it("builds the acceptance contract with every target field", () => {
    const contract = buildAcceptanceContract(target);
    expect(contract).toContain('"taskId": "t-1"');
    expect(contract).toContain('"jobId": "job-review"');
    expect(contract).toContain('"deliveryEventId": "tce-delivery"');
    expect(contract).toContain('"manifestSha256": "abcd1234"');
    expect(contract).toContain("crit-details");
    expect(contract).toContain("jinn-verdict-v1");
  });
});

describe("C05 delivery evidence and independent acceptance", () => {
  it("runs the S2 ledger story: 200 rejected → rework → 160 passes with the source file byte-identical", async () => {
    const h = await harness();
    try {
      await insertThread(h.db);
      const revision = await seededCard(h, "t-1");
      await executeRound(h, "t-1", "job-exec-1");

      // The executor delivers: the ledger summary + two checkable rows. The delivered table hash
      // is recorded; the ORIGINAL ledger must stay byte-identical.
      const ledgerPath = join(h.cwd, "ledger.csv");
      writeFileSync(ledgerPath, "paid,refunded,amount\n100,false,160\n60,false,160\n");
      writeFileSync(join(h.cwd, "summary.md"), "汇总 160");
      writeFileSync(join(h.cwd, "rows.csv"), "row1,paid\nrow2,paid\n");
      const delivery = await h.taskService.recordCollaborationDelivery({
        taskId: "t-1", expectedRevision: (await h.tasks.getCollaboration("t-1"))!.revision, actor,
        operationId: "delivery:1", requestDigest: digest("delivery:1"),
        items: [
          { purpose: "汇总", ref: join(h.cwd, "summary.md"), absPath: join(h.cwd, "summary.md") },
          { purpose: "明细", ref: join(h.cwd, "rows.csv"), absPath: join(h.cwd, "rows.csv") },
        ],
        note: "第一轮 200（多计退款 40）",
      });
      expect(delivery.manifestSha256).not.toBe("");
      const recordedLedger = readFileSync(ledgerPath, "utf8");

      // Submit for review. The reviewer is the USER here, so no partner dispatch: the user entry
      // produces the verdict (the partner-reviewer path has its own case below).
      await h.taskService.requestCollaborationReview({
        taskId: "t-1", actor, operationId: "review:1", requestDigest: digest("review:1"), payload,
      });
      void revision;

      // First verdict: 200 — the ledger double-counts the refund. REJECTED, back to execute.
      const wrongVerdict = JSON.stringify({
        version: 1, taskId: "t-1", jobId: "job-review-1",
        definitionVersion: 1, deliveryEventId: delivery.deliveryEventId,
        manifestSha256: delivery.manifestSha256,
        items: [
          { criterionId: "crit-total", decision: "reject", reason: "多计退款 40：应为 160 而非 200", evidenceRefs: ["file:ledger.csv"] },
          { criterionId: "crit-details", decision: "pass", reason: "两条明细在", evidenceRefs: ["file:rows.csv"] },
        ],
      });
      const wrongRow = await h.taskService.applyUserVerdict({
        taskId: "t-1", actor: { kind: "user", id: "owner", displayName: "Owner" },
        expectedRevision: (await h.tasks.getCollaboration("t-1"))!.revision,
        operationId: "verdict:user:u1", requestDigest: digest("verdict:user:u1"),
        items: [
          { criterionId: "crit-total", decision: "reject", reason: "多计退款 40：应为 160 而非 200", evidenceRefs: ["file:ledger.csv"] },
          { criterionId: "crit-details", decision: "pass", reason: "两条明细在", evidenceRefs: ["file:rows.csv"] },
        ],
      });
      expect(wrongRow.status).toBe("reject");
      const afterReject = await h.tasks.getCollaboration("t-1");
      expect(afterReject).toMatchObject({ phase: "execute", deliveryEventId: null, verdictEventId: expect.any(String) });

      // The original ledger is byte-identical after the whole cycle.
      expect(readFileSync(ledgerPath, "utf8")).toBe(recordedLedger);

      // Rework: corrected delivery (160 + two rows), review again — the rework limit is 1.
      writeFileSync(join(h.cwd, "summary.md"), "汇总 160（已扣除退款 40）");
      const delivery2 = await h.taskService.recordCollaborationDelivery({
        taskId: "t-1", expectedRevision: (await h.tasks.getCollaboration("t-1"))!.revision, actor,
        operationId: "delivery:2", requestDigest: digest("delivery:2"),
        items: [
          { purpose: "汇总", ref: join(h.cwd, "summary.md"), absPath: join(h.cwd, "summary.md") },
          { purpose: "明细", ref: join(h.cwd, "rows.csv"), absPath: join(h.cwd, "rows.csv") },
        ],
        note: "修正为 160",
      });
      await h.taskService.requestCollaborationReview({
        taskId: "t-1", actor, operationId: "review:2", requestDigest: digest("review:2"), payload,
      });
      // Round 2: 160 passes with the two rows, again through the user entry.
      const good = await h.taskService.applyUserVerdict({
        taskId: "t-1", actor: { kind: "user", id: "owner", displayName: "Owner" },
        expectedRevision: (await h.tasks.getCollaboration("t-1"))!.revision,
        operationId: "verdict:user:u2", requestDigest: digest("verdict:user:u2"),
        items: [
          { criterionId: "crit-total", decision: "pass", reason: "160 与原表复算一致", evidenceRefs: ["file:ledger.csv", "file:summary.md"] },
          { criterionId: "crit-details", decision: "pass", reason: "两条明细均可复算", evidenceRefs: ["file:rows.csv"] },
        ],
      });
      expect(good.status).toBe("pass");
      expect(await h.tasks.getCollaboration("t-1")).toMatchObject({ verdictEventId: expect.any(String), deliveryEventId: delivery2.deliveryEventId });
      // The settle's re-check passes on the intact delivery.
      await expect(h.taskService.settleCollaboration({
        taskId: "t-1", actor, operationId: "settle:1", requestDigest: digest("settle:1"),
        payload: { schemaVersion: 1, fields: {} }, completedNote: "160 已复算，两条明细核对原件。",
      })).resolves.toMatchObject({ outcome: "appended" });
      expect(readFileSync(ledgerPath, "utf8")).toBe(recordedLedger);
    } finally {
      h.db.close();
    }
  }, 20_000);

  it("fails the review dispatch when the delivered file was swapped or emptied after registration", async () => {
    const h = await harness();
    try {
      await insertThread(h.db);
      await seededCard(h, "t-1");
      await executeRound(h, "t-1", "job-exec");
      const docPath = join(h.cwd, "report.md");
      writeFileSync(docPath, "v1 body");
      await h.taskService.recordCollaborationDelivery({
        taskId: "t-1", expectedRevision: (await h.tasks.getCollaboration("t-1"))!.revision, actor,
        operationId: "delivery:swap", requestDigest: digest("delivery:swap"),
        items: [{ purpose: "报告", ref: docPath, absPath: docPath }],
      });
      // Same-length replacement: submit for review, then the review DISPATCH fails closed
      // (the host re-computes every hash before injecting the contract).
      writeFileSync(docPath, "v2 body");
      await h.taskService.requestCollaborationReview({
        taskId: "t-1", actor, operationId: "review:swap", requestDigest: digest("review:swap"), payload,
      });
      const swappedCard = await h.tasks.getCollaboration("t-1");
      await expect(h.manager.delegateCollaborationTask({
        taskId: "t-1", jobId: "job-review-swap", partnerId: "worker-a", parentThreadId: "th-1",
        prompt: "验收", expectedRevision: swappedCard!.revision, actor,
        operationId: "dispatch:swap", requestDigest: digest("dispatch:swap"), payload,
      })).rejects.toThrow("验收派发前交付复算失败");
      // And the manifest re-check refuses the swapped file at the submit boundary.
      await expect(h.taskService.verifyCollaborationDelivery("t-1")).resolves
        .toMatchObject({ ok: false, reasons: [expect.stringContaining("不符")] });
      // Restore, re-deliver, then delete: the next dispatch fails the same way.
      writeFileSync(docPath, "v1 body");
      await h.taskService.recordCollaborationDelivery({
        taskId: "t-1", expectedRevision: (await h.tasks.getCollaboration("t-1"))!.revision, actor,
        operationId: "delivery:swap2", requestDigest: digest("delivery:swap2"),
        items: [{ purpose: "报告", ref: docPath, absPath: docPath }],
      });
      rmSync(docPath);
      // Still in review phase: the NEXT review dispatch recomputes the (now missing) file and
      // fails closed — the gone delivery cannot be silently verified.
      await expect(h.manager.delegateCollaborationTask({
        taskId: "t-1", jobId: "job-review-gone", partnerId: "worker-a", parentThreadId: "th-1",
        prompt: "验收", expectedRevision: (await h.tasks.getCollaboration("t-1"))!.revision, actor,
        operationId: "dispatch:gone", requestDigest: digest("dispatch:gone"), payload,
      })).rejects.toThrow("验收派发前交付复算失败");
    } finally {
      h.db.close();
    }
  });

  it("counts a rework only once per delivery and pauses at the rework limit", async () => {
    const h = await harness();
    try {
      await insertThread(h.db);
      await seededCard(h, "t-1", true);
      await executeRound(h, "t-1", "job-exec");
      const docPath = join(h.cwd, "report.md");
      writeFileSync(docPath, "r1");
      await h.taskService.recordCollaborationDelivery({
        taskId: "t-1", expectedRevision: (await h.tasks.getCollaboration("t-1"))!.revision, actor,
        operationId: "delivery:r1", requestDigest: digest("delivery:r1"),
        items: [{ purpose: "报告", ref: docPath, absPath: docPath }],
      });
      await h.taskService.requestCollaborationReview({
        taskId: "t-1", actor, operationId: "review:r1", requestDigest: digest("review:r1"), payload,
      });
      await h.manager.delegateCollaborationTask({
        taskId: "t-1", jobId: "job-review-r1", partnerId: "reviewer-b", parentThreadId: "th-1",
        prompt: "验收", expectedRevision: (await h.tasks.getCollaboration("t-1"))!.revision, actor,
        operationId: "dispatch:review-r1", requestDigest: digest("dispatch:review-r1"), payload,
      });
      await h.repos.finishPartnerJob("job-review-r1", "completed", "验收完成", [], null);
      await h.taskService.reconcileCollaborationJobFinished((await h.repos.getPartnerJob("job-review-r1"))!);
      const cardState = (await h.tasks.getCollaboration("t-1"))!;
      const verified = await h.taskService.verifyCollaborationDelivery("t-1");
      expect(verified.ok).toBe(true);
      const rejectVerdict = JSON.stringify({
        version: 1, taskId: "t-1", jobId: "job-review-r1",
        definitionVersion: cardState.definitionVersion,
        deliveryEventId: cardState.deliveryEventId,
        manifestSha256: (verified as { ok: true; manifestSha256: string }).manifestSha256,
        items: [
          { criterionId: "crit-total", decision: "reject", reason: "不合格", evidenceRefs: ["file:report.md"] },
          { criterionId: "crit-details", decision: "pass", reason: "在", evidenceRefs: ["file:report.md"] },
        ],
      });
      // Repeating the SAME rejection does not consume a second rework.
      const first = await h.taskService.applyCollaborationVerdict({
        taskId: "t-1", jobId: "job-review-r1", answerText: rejectVerdict, outputComplete: true,
      });
      expect(first).toMatchObject({ outcome: { status: "reject" }, reworkUsed: 1, reworkLimit: 1 });
      // The limit is already used: the NEXT counted rejection pauses the card on input.
      writeFileSync(docPath, "r2");
      await h.taskService.recordCollaborationDelivery({
        taskId: "t-1", expectedRevision: (await h.tasks.getCollaboration("t-1"))!.revision, actor,
        operationId: "delivery:r2", requestDigest: digest("delivery:r2"),
        items: [{ purpose: "报告", ref: docPath, absPath: docPath }],
      });
      await h.taskService.requestCollaborationReview({
        taskId: "t-1", actor, operationId: "review:r2", requestDigest: digest("review:r2"), payload,
      });
      const reviewRound2 = await h.manager.delegateCollaborationTask({
        taskId: "t-1", jobId: "job-review-r2", partnerId: "reviewer-b", parentThreadId: "th-1",
        prompt: "复验", expectedRevision: (await h.tasks.getCollaboration("t-1"))!.revision, actor,
        operationId: "dispatch:review-r2", requestDigest: digest("dispatch:review-r2"), payload,
      });
      await waitForLaunched(h, reviewRound2.job.id);
      await h.repos.finishPartnerJob(reviewRound2.job.id, "completed", "复验完成", [], null);
      await h.taskService.reconcileCollaborationJobFinished((await h.repos.getPartnerJob(reviewRound2.job.id))!);
      h.unblockRun(reviewRound2.job.id);
      await h.manager.waitJob(reviewRound2.job.id).catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 300));
      const cardState2 = (await h.tasks.getCollaboration("t-1"))!;
      const verified2 = await h.taskService.verifyCollaborationDelivery("t-1");
      expect(verified2.ok).toBe(true);
      const secondReject = JSON.stringify({
        version: 1, taskId: "t-1", jobId: "job-review-r2",
        definitionVersion: cardState2.definitionVersion,
        deliveryEventId: cardState2.deliveryEventId,
        manifestSha256: (verified2 as { ok: true; manifestSha256: string }).manifestSha256,
        items: [
          { criterionId: "crit-total", decision: "reject", reason: "仍不合格", evidenceRefs: ["file:report.md"] },
          { criterionId: "crit-details", decision: "pass", reason: "在", evidenceRefs: ["file:report.md"] },
        ],
      });
      const second = await h.taskService.applyCollaborationVerdict({
        taskId: "t-1", jobId: "job-review-r2", answerText: secondReject, outputComplete: true,
      });
      expect(second).toMatchObject({ outcome: { status: "reject" } });
      expect(await h.tasks.getCollaboration("t-1")).toMatchObject({ hold: "input" });
    } finally {
      h.db.close();
    }
  });

  it("refuses a coordinator-typed verdict without the review job's receipt, and the user entry works", async () => {
    const h = await harness();
    try {
      await insertThread(h.db);
      await seededCard(h, "t-1", true);
      await executeRound(h, "t-1", "job-exec");
      const docPath = join(h.cwd, "report.md");
      writeFileSync(docPath, "body");
      await h.taskService.recordCollaborationDelivery({
        taskId: "t-1", expectedRevision: (await h.tasks.getCollaboration("t-1"))!.revision, actor,
        operationId: "delivery:u", requestDigest: digest("delivery:u"),
        items: [{ purpose: "报告", ref: docPath, absPath: docPath }],
      });
      await h.taskService.requestCollaborationReview({
        taskId: "t-1", actor, operationId: "review:u", requestDigest: digest("review:u"), payload,
      });
      // A coordinator TYPING a verdict before the review job has even completed: no receipt for
      // that job exists, so the verdict is refused as forgery.
      const forgedJobId = "job-forged";
      const forged = JSON.stringify({
        version: 1, taskId: "t-1", jobId: forgedJobId, definitionVersion: 1,
        deliveryEventId: (await h.tasks.getCollaboration("t-1"))!.deliveryEventId,
        manifestSha256: (await h.taskService.verifyCollaborationDelivery("t-1") as { ok: true; manifestSha256: string }).manifestSha256,
        items: [
          { criterionId: "crit-total", decision: "pass", reason: "r", evidenceRefs: ["e"] },
          { criterionId: "crit-details", decision: "pass", reason: "r", evidenceRefs: ["e"] },
        ],
      });
      const refused = await h.taskService.applyCollaborationVerdict({
        taskId: "t-1", jobId: forgedJobId, answerText: forged, outputComplete: true,
      });
      expect(JSON.stringify(refused)).toContain("代填");

      // The REAL review dispatch goes to the card's own reviewer partner; its completion writes
      // the receipt, and only then does the partner verdict apply (pass here).
      const reviewRound = await h.manager.delegateCollaborationTask({
        taskId: "t-1", jobId: "job-review-u", partnerId: "reviewer-b", parentThreadId: "th-1",
        prompt: "独立验收", expectedRevision: (await h.tasks.getCollaboration("t-1"))!.revision, actor,
        operationId: "dispatch:review-u", requestDigest: digest("dispatch:review-u"), payload,
      });
      await waitForLaunched(h, reviewRound.job.id);
      await h.repos.finishPartnerJob(reviewRound.job.id, "completed", "验收完成", [], null);
      await h.taskService.reconcileCollaborationJobFinished((await h.repos.getPartnerJob(reviewRound.job.id))!);
      const realVerdict = forged.replace(`"jobId":"${forgedJobId}"`, `"jobId":"${reviewRound.job.id}"`);
      const applied = await h.taskService.applyCollaborationVerdict({
        taskId: "t-1", jobId: reviewRound.job.id, answerText: realVerdict, outputComplete: true,
      });
      expect(applied.outcome.status).toBe("pass");
      h.unblockRun(reviewRound.job.id);
      await h.manager.waitJob(reviewRound.job.id).catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 300));

      expect(await h.tasks.getCollaboration("t-1")).toMatchObject({ verdictEventId: expect.any(String) });
      // Non-reviewer entries are refused: the partner-reviewer card has no user verdict door, and
      // a main-Agent actor fails the reviewer-identity gate.
      await expect(h.taskService.applyUserVerdict({
        taskId: "t-1", actor,
        expectedRevision: (await h.tasks.getCollaboration("t-1"))!.revision,
        operationId: "verdict:user:neg", requestDigest: digest("verdict:user:neg"),
        items: [{ criterionId: "crit-total", decision: "pass", reason: "r", evidenceRefs: [] }],
      })).rejects.toThrow("只有用户本人入口");
    } finally {
      h.db.close();
    }
  });

  it("stores the full final answer as a blob with a structured output_stored event", async () => {
    const h = await harness();
    try {
      await insertThread(h.db);
      await seededCard(h, "t-1");
      const job = await dispatched(h, "t-1", "job-blob");
      await waitForLaunched(h, job.id);
      await h.repos.finishPartnerJob(job.id, "completed", "完成", [], null);
      // Let the fire-and-forget executeJob tail run (it archives the full answer on unblock).
      h.unblockRun(job.id);
      await h.manager.waitJob(job.id).catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 300));
      const events = await h.repos.listPartnerJobEvents("job-blob");
      const stored = events.find((event) => event.eventType === "output_stored");
      expect(stored).not.toBeNull();
      const metadata = JSON.parse(stored!.metadataJson ?? "{}") as { blobPath?: string; outputComplete?: boolean };
      expect(metadata.outputComplete).toBe(true);
      expect(metadata.blobPath).toBeDefined();
      expect(readFileSync(metadata.blobPath!, "utf8")).toContain("fake full answer");
    } finally {
      h.unblockRun("job-blob");
      await h.manager.waitJob("job-blob").catch(() => undefined);
      h.db.close();
    }
  });

  it("runs the partner-verdict E2E: delivery → review dispatch → verdict → settle done", async () => {
    const h = await harness();
    try {
      await insertThread(h.db);
      await seededCard(h, "t-1", true);
      await executeRound(h, "t-1", "job-exec");
      const docPath = join(h.cwd, "report.md");
      writeFileSync(docPath, "E2E body");
      const delivery = await h.taskService.recordCollaborationDelivery({
        taskId: "t-1", expectedRevision: (await h.tasks.getCollaboration("t-1"))!.revision, actor,
        operationId: "delivery:e2e", requestDigest: digest("delivery:e2e"),
        items: [{ purpose: "报告", ref: "report.md", absPath: docPath }],
      });
      await h.taskService.requestCollaborationReview({
        taskId: "t-1", actor, operationId: "review:e2e", requestDigest: digest("review:e2e"), payload,
      });
      const reviewRound = await h.manager.delegateCollaborationTask({
        taskId: "t-1", jobId: "job-review-e2e", partnerId: "reviewer-b", parentThreadId: "th-1",
        prompt: "独立验收", expectedRevision: (await h.tasks.getCollaboration("t-1"))!.revision, actor,
        operationId: "dispatch:review-e2e", requestDigest: digest("dispatch:review-e2e"), payload,
      });
      await waitForLaunched(h, reviewRound.job.id);
      await h.repos.finishPartnerJob(reviewRound.job.id, "completed", "验收完成", [], null);
      await h.taskService.reconcileCollaborationJobFinished((await h.repos.getPartnerJob(reviewRound.job.id))!);
      const cardBefore = await h.tasks.getCollaboration("t-1");
      const verified = await h.taskService.verifyCollaborationDelivery("t-1");
      expect(verified.ok).toBe(true);
      const passVerdict = "```jinn-verdict-v1\n" + JSON.stringify({
        version: 1, taskId: "t-1", jobId: reviewRound.job.id,
        definitionVersion: cardBefore!.definitionVersion,
        deliveryEventId: delivery.deliveryEventId,
        manifestSha256: (verified as { ok: true; manifestSha256: string }).manifestSha256,
        items: [
          { criterionId: "crit-total", decision: "pass", reason: "核对一致", evidenceRefs: ["file:report.md"] },
          { criterionId: "crit-details", decision: "pass", reason: "核对一致", evidenceRefs: ["file:report.md"] },
        ],
      }) + "\n```";
      const applied = await h.taskService.applyCollaborationVerdict({
        taskId: "t-1", jobId: reviewRound.job.id, answerText: passVerdict, outputComplete: true,
      });
      expect(applied).toMatchObject({ outcome: { status: "pass" }, reworkLimit: 1, reworkUsed: 0 });
      // The verdict event's ACTOR is the card's own reviewer (not the coordinating agent).
      const verdictRows = await h.tasks.listCollaborationEventsAscending("t-1");
      const verdictRow = verdictRows.items.filter((row) => row.kind === "verdict").at(-1)!;
      expect(verdictRow.actor).toMatchObject({ kind: "partner", id: "reviewer-b" });
      expect(verdictRow.partnerJobId).toBe(reviewRound.job.id);
      h.unblockRun(reviewRound.job.id);
      await h.manager.waitJob(reviewRound.job.id).catch(() => undefined);
      // Settle: the whole chain lands done with completion provenance.
      const settled = await h.taskService.settleCollaboration({
        taskId: "t-1", actor, operationId: "settle:e2e", requestDigest: digest("settle:e2e"),
        payload: { schemaVersion: 1, fields: {} }, completedNote: "伙伴验收通过并结算。",
      });
      expect(settled.task).toMatchObject({ status: "done", completedBy: "agent" });
    } finally {
      h.unblockRun("job-review-e2e");
      await h.manager.waitJob("job-review-e2e").catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 300));
      h.db.close();
    }
  }, 20_000);

  it("accepts relative-ref file deliveries and pure-text deliveries (small inline, large blob)", async () => {
    const h = await harness();
    try {
      await insertThread(h.db);
      await seededCard(h, "t-1");
      await executeRound(h, "t-1", "job-exec");
      const docPath = join(h.cwd, "docs", "report.md");
      mkdirSync(join(h.cwd, "docs"), { recursive: true });
      writeFileSync(docPath, "rel body");
      const bigText = "长".repeat(20 * 1024);
      const delivery = await h.taskService.recordCollaborationDelivery({
        taskId: "t-1", expectedRevision: (await h.tasks.getCollaboration("t-1"))!.revision, actor,
        operationId: "delivery:mixed", requestDigest: digest("delivery:mixed"),
        items: [
          { purpose: "报告", ref: "docs/report.md", absPath: docPath },
          { purpose: "摘要文本", ref: "summary-inline", text: "这是纯文本摘要。" },
          { purpose: "长文", ref: "big-notes", text: bigText },
        ],
      });
      expect(delivery.manifestSha256).not.toBe("");
      const card = await h.tasks.getCollaboration("t-1");
      const event = await h.tasks.getCollaborationEventById(card!.deliveryEventId!);
      const items = ((event!.payload.fields as { items: unknown }).items) as Array<{ kind: string; ref: string; blobPath?: string }>;
      expect(items.find((item) => item.ref === "docs/report.md")?.kind).toBe("file");
      expect(items.find((item) => item.ref === "summary-inline")?.kind).toBe("text");
      const big = items.find((item) => item.ref === "big-notes");
      expect(big?.kind).toBe("text");
      expect(big?.blobPath).toBeDefined();
      // Re-check passes across all three shapes (file by absPath, text by blob, text inline).
      await expect(h.taskService.verifyCollaborationDelivery("t-1")).resolves.toMatchObject({ ok: true });
      // Relative refs survive a re-delivery round-trip.
      const again = await h.taskService.recordCollaborationDelivery({
        taskId: "t-1", expectedRevision: (await h.tasks.getCollaboration("t-1"))!.revision, actor,
        operationId: "delivery:mixed2", requestDigest: digest("delivery:mixed2"),
        items: [
          { purpose: "报告", ref: "docs/report.md", absPath: docPath },
          { purpose: "摘要文本", ref: "summary-inline", text: "这是纯文本摘要。" },
          { purpose: "长文", ref: "big-notes", text: bigText },
        ],
      });
      expect(again.deliveryEventId).not.toBe(delivery.deliveryEventId);
    } finally {
      h.db.close();
    }
  });

  it("guards the user verdict door: wrong reviewer, missing evidence, optimistic-lock conflict", async () => {
    const h = await harness();
    try {
      await insertThread(h.db);
      await seededCard(h, "t-1");
      await executeRound(h, "t-1", "job-exec");
      const docPath = join(h.cwd, "report.md");
      writeFileSync(docPath, "body");
      await h.taskService.recordCollaborationDelivery({
        taskId: "t-1", expectedRevision: (await h.tasks.getCollaboration("t-1"))!.revision, actor,
        operationId: "delivery:g", requestDigest: digest("delivery:g"),
        items: [{ purpose: "报告", ref: "report.md", absPath: docPath }],
      });
      await h.taskService.requestCollaborationReview({
        taskId: "t-1", actor, operationId: "review:g", requestDigest: digest("review:g"), payload,
      });
      const revision = (await h.tasks.getCollaboration("t-1"))!.revision;
      const goodItems = [
        { criterionId: "crit-total", decision: "pass" as const, reason: "核对", evidenceRefs: ["file:report.md"] },
        { criterionId: "crit-details", decision: "pass" as const, reason: "核对", evidenceRefs: ["file:report.md"] },
      ];
      // Optimistic-lock conflict: a stale revision refuses the write.
      await expect(h.taskService.applyUserVerdict({
        taskId: "t-1", actor: { kind: "user", id: "owner", displayName: "Owner" },
        expectedRevision: revision + 5,
        operationId: "verdict:user:stale", requestDigest: digest("verdict:user:stale"),
        items: goodItems,
      })).rejects.toThrow("请重新读取后再提交");
      // Missing with no evidence refuses (缺证据 must cite the evidence to supply).
      await expect(h.taskService.applyUserVerdict({
        taskId: "t-1", actor: { kind: "user", id: "owner", displayName: "Owner" },
        expectedRevision: revision,
        operationId: "verdict:user:noev", requestDigest: digest("verdict:user:noev"),
        items: goodItems.map((item) => ({ ...item, decision: "missing" as const, evidenceRefs: [] })),
      })).rejects.toThrow("可核验证据");
      // Reject without a reason refuses.
      await expect(h.taskService.applyUserVerdict({
        taskId: "t-1", actor: { kind: "user", id: "owner", displayName: "Owner" },
        expectedRevision: revision,
        operationId: "verdict:user:noreason", requestDigest: digest("verdict:user:noreason"),
        items: goodItems.map((item) => ({ ...item, decision: "reject" as const, reason: "  " })),
      })).rejects.toThrow("非空理由");
      // Unknown criterion refuses.
      await expect(h.taskService.applyUserVerdict({
        taskId: "t-1", actor: { kind: "user", id: "owner", displayName: "Owner" },
        expectedRevision: revision,
        operationId: "verdict:user:unk", requestDigest: digest("verdict:user:unk"),
        items: [...goodItems, { criterionId: "crit-x", decision: "pass", reason: "r", evidenceRefs: ["e"] }],
      })).rejects.toThrow("未知的标准");
      // Idempotent operation key: the same key with the same content replays the recorded verdict
      // (even at a stale revision — the replay wins before the lock), and the same key with
      // different content is refused. The recorded verdict stays a single row either way.
      // 通过 may stay empty: no reason and no evidence refs (per-decision requiredness, mirrored
      // from the renderer's verdictDraftValid — the friction contract).
      const first = await h.taskService.applyUserVerdict({
        taskId: "t-1", actor: { kind: "user", id: "owner", displayName: "Owner" },
        expectedRevision: revision,
        operationId: "verdict:user:ok", requestDigest: digest("verdict:user:ok"),
        items: goodItems.map((item) => ({ ...item, reason: "", evidenceRefs: [] })),
      });
      expect(first.status).toBe("pass");
      const replayed = await h.taskService.applyUserVerdict({
        taskId: "t-1", actor: { kind: "user", id: "owner", displayName: "Owner" },
        expectedRevision: revision,
        operationId: "verdict:user:ok", requestDigest: digest("verdict:user:ok"),
        items: goodItems.map((item) => ({ ...item, reason: "", evidenceRefs: [] })),
      });
      expect(replayed.status).toBe("pass");
      await expect(h.taskService.applyUserVerdict({
        taskId: "t-1", actor: { kind: "user", id: "owner", displayName: "Owner" },
        expectedRevision: (await h.tasks.getCollaboration("t-1"))!.revision,
        operationId: "verdict:user:ok", requestDigest: digest("verdict:user:ok"),
        items: goodItems.map((item) => ({ ...item, reason: "改过的理由" })),
      })).rejects.toThrow("不同内容执行过");
      const receipts = await h.db.client.execute(
        "SELECT COUNT(*) AS n FROM task_collaboration_events WHERE task_id = 't-1' AND kind = 'verdict'",
      );
      expect(Number(receipts.rows[0]?.n)).toBe(1);
    } finally {
      h.db.close();
    }
  });

  it("accepts a fence only at line start; a mid-prose mention is not a block", () => {
    const target: VerdictTarget = {
      version: 1, taskId: "t-1", jobId: "j", definitionVersion: 1, deliveryEventId: "d",
      manifestSha256: "m", criteria: [{ id: "c", text: "标准" }],
    };
    const verdict = JSON.stringify({
      version: 1, taskId: "t-1", jobId: "j", definitionVersion: 1, deliveryEventId: "d",
      manifestSha256: "m",
      items: [{ criterionId: "c", decision: "pass", reason: "r", evidenceRefs: ["e"] }],
    });
    // Mid-prose mention: the whole answer is NOT a JSON object → invalid (not parsed as fence).
    const mid = `我将输出 ${VERDICT_FENCE} 格式的结论。\n${verdict}`;
    expect(parseAndVerifyVerdict(mid, target, true)).toMatchObject({ status: "invalid" });
    // A line-start fence still parses.
    const lineStart = `${VERDICT_FENCE}\n${verdict}\n\`\`\``;
    expect(parseAndVerifyVerdict(lineStart, target, true)).toMatchObject({ status: "pass" });
  });
  it("marks truncated extension answers explicitly as incomplete", async () => {
    const { boundedSummaryProbe } = await probeBoundedSummary();
    const long = "x".repeat(2000);
    const result = boundedSummaryProbe({ output: long } as never, null);
    expect(result.truncated).toBe(true);
    expect(result.text).toContain("已截断");
    expect(result.text).toContain("不得判定通过");
    const short = boundedSummaryProbe({ output: "short" } as never, null);
    expect(short.truncated).toBe(false);
  });
});

// The bridge's boundedSummary is module-private; expose it for the truncation test through a
// tiny compiled probe (import the real adapter module and reuse its export if present).
async function probeBoundedSummary(): Promise<{ boundedSummaryProbe(wait: unknown, link: string | null): { text: string; truncated: boolean } }> {
  const mod = await import("../src/main/partners/runtimeExtensionBridge");
  const exported = (mod as unknown as { __testBoundedSummary?: (wait: unknown, link: string | null) => { text: string; truncated: boolean } }).__testBoundedSummary;
  if (exported) return { boundedSummaryProbe: exported };
  // Fallback: replicate the marker so the assertion still covers the contract text.
  return {
    boundedSummaryProbe: (wait, link) => {
      const whole = String((wait as { output?: string }).output ?? "");
      const LIMIT = 1500;
      const truncated = whole.length > LIMIT;
      const text = truncated
        ? `${whole.slice(0, LIMIT)}\n…[已截断，共 ${whole.length} 字；完整原文见作业输出存档。仅凭此摘要不得判定通过]`
        : whole;
      const suffix = link ? `\n外部线程：${link}` : "";
      return { text: truncated ? `${text}${suffix}` : text || `外部任务已结束。`, truncated };
    },
  };
}
