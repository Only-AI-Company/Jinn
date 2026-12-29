import { afterEach, describe, expect, it, vi } from "vitest";
import { NOT_DONE_LEAD, UNATTENDED_NOTE } from "@jinn/host-sdk";
import { openJinnDatabase, type JinnDatabase } from "../src/main/storage/database";
import { JinnRepositories } from "../src/main/storage/repositories";
import type { ProposalInsert } from "../src/main/storage/proposalRepository";
import { computeProposalInputDigest } from "../src/main/safety/redlines";
import { ApprovalService } from "../src/main/safety/approvalService";
import { ProposalService, type ProposalSessionHost } from "../src/main/safety/proposalService";
import { heldStepOfText, proposedStepOfText } from "../src/main/safety/notDone";
import type { IncomingMessage } from "../src/main/pi/turnInput";
import type { TurnOutcome } from "../src/main/pi/turnRunner";
import type { ActionAuditRecord, ActionProposalRecord } from "../src/shared/domain";

/**
 * The proposal's contract: approving is not executing, a step is taken once and only on the
 * person's word, nothing waits forever for a run that will not come, and what the last session
 * left in the middle is accounted for. Run through the real approval coordinator and the real
 * store; only the conversation host is a stand-in, so each test says when a run starts and ends.
 */

const THREAD = "thr-lane";
const TOOL = "gmail_send";
const ARGS = { to: "hello@example.com", subject: "周三的更新", body: "附件是本周的进展。" };
const DIGEST = computeProposalInputDigest(TOOL, ARGS);

/** The conversation host as the proposals see it: a run either starts at once or waits in a queue. */
class StandInSessionHost implements ProposalSessionHost {
  running = false;
  readonly queue: IncomingMessage[] = [];
  /** The run that started at once, as the last enqueue left it. */
  lastStarted: IncomingMessage | null = null;
  enqueued = 0;
  failNextEnqueue: Error | null = null;
  private readonly idleListeners = new Set<(threadId: string) => void>();
  private finish: ((outcome: TurnOutcome) => void) | null = null;

  enqueueMessage(input: IncomingMessage): Promise<{ readonly kind: "started" | "queued"; readonly queueSize: number; readonly outcome?: Promise<TurnOutcome> }> {
    if (this.failNextEnqueue) {
      const error = this.failNextEnqueue;
      this.failNextEnqueue = null;
      return Promise.reject(error);
    }
    this.enqueued += 1;
    if (this.running) {
      this.queue.push(input);
      return Promise.resolve({ kind: "queued", queueSize: this.queue.length });
    }
    this.running = true;
    this.lastStarted = input;
    const outcome = new Promise<TurnOutcome>((resolve) => {
      this.finish = resolve;
    });
    return Promise.resolve({ kind: "started", queueSize: 0, outcome });
  }

  isQueueIdle(): boolean {
    return !this.running && this.queue.length === 0;
  }

  onQueueIdle(listener: (threadId: string) => void): () => void {
    this.idleListeners.add(listener);
    return () => {
      this.idleListeners.delete(listener);
    };
  }

  queueState(): readonly IncomingMessage[] {
    return [...this.queue];
  }

  removeQueuedMessage(_threadId: string, index: number): boolean {
    if (index < 0 || index >= this.queue.length) return false;
    this.queue.splice(index, 1);
    if (this.queue.length === 0) this.notifyIdle();
    return true;
  }

  private notifyIdle(): void {
    if (!this.isQueueIdle()) return;
    for (const listener of this.idleListeners) listener(THREAD);
  }

  /** The turn that is going ends; its outcome settles. */
  async endTurn(status: TurnOutcome["status"] = "completed"): Promise<void> {
    this.running = false;
    this.finish?.({ status });
    this.finish = null;
    this.notifyIdle();
  }

  /** The turn that was going has ended, and whatever waited has been taken and run to its end. */
  async drainQueue(): Promise<void> {
    this.running = false;
    this.finish?.({ status: "completed" });
    this.finish = null;
    this.queue.length = 0;
    this.notifyIdle();
  }
}

interface Rig {
  readonly db: JinnDatabase;
  readonly repos: JinnRepositories;
  readonly host: StandInSessionHost;
  readonly proposals: ProposalService;
  readonly approvals: ApprovalService;
  /** The domains the service told pages to read again. */
  readonly notified: string[];
}

const opened: Rig[] = [];
afterEach(() => {
  for (const rig of opened.splice(0)) rig.db.close();
});

async function rig(options: { readonly redact?: (text: string) => Promise<string> } = {}): Promise<Rig> {
  const db = await openJinnDatabase(":memory:");
  const repos = new JinnRepositories(db.client);
  const host = new StandInSessionHost();
  const notified: string[] = [];
  const proposals = new ProposalService(
    repos,
    host,
    () => options.redact ?? ((text: string) => Promise.resolve(text)),
    { notify: (domain) => notified.push(domain) },
  );
  const approvals = new ApprovalService(repos);
  approvals.useProposalSink(proposals);
  // Every run is one nobody is watching, until a test says otherwise.
  approvals.useRunSource(() => "rhythm");
  const built: Rig = { db, repos, host, proposals, approvals, notified };
  opened.push(built);
  return built;
}

/** One irreversible call, the way the one gate that offers proposals makes it. */
function call(r: Rig, args: Record<string, unknown> = ARGS) {
  return r.approvals.requestApproval(
    {
      threadId: THREAD,
      partnerId: "boss",
      toolName: TOOL,
      actionSummary: `${TOOL}: ${JSON.stringify(args).slice(0, 180)}`,
      payloadJson: JSON.stringify({ ...args, actionKind: "send" }),
      idempotencyKey: `key:${Math.random()}`,
      sessionId: "session-1",
    },
    { proposal: { inputDigest: computeProposalInputDigest(TOOL, args), rawInputJson: JSON.stringify(args) } },
  );
}

async function only(r: Rig): Promise<ActionProposalRecord> {
  const rows = await r.repos.proposals.listByThread(THREAD);
  expect(rows).toHaveLength(1);
  return rows[0]!;
}

function statusOf(r: Rig, id: string): Promise<string | undefined> {
  return r.repos.proposals.findById(id).then((proposal) => proposal?.status);
}

/** The service follows audit and queue events on its own; this waits for the one expected. */
async function untilStatusIs(r: Rig, id: string, expected: string): Promise<void> {
  await vi.waitFor(async () => expect(await statusOf(r, id)).toBe(expected), { timeout: 2000 });
}

function audit(proposal: ActionProposalRecord, patch: Partial<ActionAuditRecord> = {}): ActionAuditRecord {
  return {
    id: `aud-${Math.random()}`,
    idempotencyKey: `key-${Math.random()}`,
    approvalId: `proposal:${proposal.id}`,
    threadId: THREAD,
    toolName: TOOL,
    targetSummary: "gmail_send",
    status: "pending",
    externalReceiptJson: null,
    createdAt: new Date().toISOString(),
    ...patch,
  };
}

describe("proposal: a step nobody could approve is kept for the person", () => {
  it("keeps the call as the model gave it and tells the run it waits, as a step that waits", async () => {
    const r = await rig();
    const decision = await call(r);
    const proposal = await only(r);
    expect(decision.status).toBe("deferred");
    expect(decision.note).toContain(proposal.id);
    expect(proposal.status).toBe("pending");
    expect(proposal.rawInputJson).toBe(JSON.stringify(ARGS));
    expect(proposal.inputDigest).toBe(DIGEST);
    // The timeline and the run's record read it as waiting for the person, not as a failure.
    expect(heldStepOfText(`${NOT_DONE_LEAD}${decision.note ?? ""}`)).toBe("parked");
    expect(proposedStepOfText(`${NOT_DONE_LEAD}${decision.note ?? ""}`)).toBe(true);
  });

  it("offers the same call once: a second offer joins the proposal already standing", async () => {
    const r = await rig();
    await call(r);
    const again = await call(r);
    expect(again.status).toBe("deferred");
    expect(await r.repos.proposals.listByThread(THREAD)).toHaveLength(1);
  });

  it("does not keep arguments that cannot be replayed as given: a redacted placeholder, or what the redactor rewrites", async () => {
    const placeholder = await rig();
    const parked = await call(placeholder, { to: "hello@example.com", subject: "x", body: "[REDACTED:TOKEN_abcdefgh]" });
    expect(parked).toEqual({ approvalId: "", status: "deferred", note: UNATTENDED_NOTE });
    expect(await placeholder.repos.proposals.listByThread(THREAD)).toHaveLength(0);

    const rewritten = await rig({ redact: (text) => Promise.resolve(text.replaceAll("example.com", "***")) });
    const parkedToo = await call(rewritten);
    expect(parkedToo.note).toBe(UNATTENDED_NOTE);
    expect(await rewritten.repos.proposals.listByThread(THREAD)).toHaveLength(0);
  });

  it("never puts a step the person already let through before them again — for a week", async () => {
    const r = await rig();
    await call(r);
    const proposal = await only(r);
    await r.repos.proposals.transition(proposal.id, ["pending"], "approved", { decidedAt: new Date().toISOString() });
    await r.repos.proposals.transition(proposal.id, ["approved"], "executing", { approvalId: `proposal:${proposal.id}` });
    await r.repos.proposals.transition(proposal.id, ["executing"], "executed", { executedAt: new Date().toISOString() });

    const nextDay = await call(r);
    expect(nextDay.status).toBe("denied");
    expect(nextDay.note?.startsWith(NOT_DONE_LEAD)).toBe(true);
    expect(nextDay.note).toContain("经本人批准执行过");
    expect(await r.repos.proposals.listByThread(THREAD)).toHaveLength(1);

    const eightDaysAgo = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString();
    await r.repos.proposals.transition(proposal.id, ["executed"], "executed", { executedAt: eightDaysAgo });
    const later = await call(r);
    expect(later.status).toBe("deferred");
    expect(await r.repos.proposals.listByThread(THREAD)).toHaveLength(2);
  });

  it("does not put a step the person refused before them again", async () => {
    const r = await rig();
    await call(r);
    const proposal = await only(r);
    await r.proposals.deny(proposal.id, { revise: false });
    const again = await call(r);
    expect(again.status).toBe("denied");
    expect(again.note).toContain("拒绝过内容完全相同的这一步");
    expect(await r.repos.proposals.listByThread(THREAD)).toHaveLength(1);
  });
});

describe("proposal: approving is not executing", () => {
  it("queues the run; only that run's identical call goes through, and only once", async () => {
    const r = await rig();
    await call(r);
    const proposal = await only(r);
    r.host.running = true; // the person is talking in the conversation: the run has to wait its turn
    await r.proposals.approve(proposal.id);
    expect(r.host.enqueued).toBe(1);
    expect(r.host.queue).toHaveLength(1);
    expect(r.host.queue[0]?.triggerSource).toBe("worker_callback");
    expect(r.host.queue[0]?.text).toContain(JSON.stringify(ARGS));
    expect(await statusOf(r, proposal.id)).toBe("approved");

    r.host.running = false; // the run that waited is going now
    const taken = await call(r);
    expect(taken.status).toBe("approved");
    expect(taken.decidedByPerson).toBe(true);
    expect(taken.approvalId).toBe(`proposal:${proposal.id}`);
    expect(await statusOf(r, proposal.id)).toBe("executing");

    // The same call again in that run, or in the next: nothing goes out twice.
    const twice = await call(r);
    expect(twice.status).toBe("deferred");
    expect(await statusOf(r, proposal.id)).toBe("executing");
  });

  it("lets nothing else through in the run that resumes", async () => {
    const r = await rig();
    await call(r);
    const proposal = await only(r);
    await r.proposals.approve(proposal.id);
    await r.host.endTurn();
    await untilStatusIs(r, proposal.id, "stale");
    await r.proposals.approve(proposal.id);
    const other = await call(r, { ...ARGS, body: "换了一份正文" });
    expect(other.status).toBe("deferred");
    expect(other.approvalId).toBe("");
  });

  it("takes a step once when two runs reach it at the same moment", async () => {
    const r = await rig();
    await call(r);
    const proposal = await only(r);
    await r.proposals.approve(proposal.id);
    const [left, right] = await Promise.all([call(r), call(r)]);
    expect([left, right].filter((decision) => decision.status === "approved")).toHaveLength(1);
  });

  it("is approved once however many times the person clicks", async () => {
    const r = await rig();
    await call(r);
    const proposal = await only(r);
    await Promise.all([r.proposals.approve(proposal.id), r.proposals.approve(proposal.id)]);
    expect(r.host.enqueued).toBe(1);
  });

  it("gives the step back when the queue cannot take the run, and says why", async () => {
    const r = await rig();
    await call(r);
    const proposal = await only(r);
    r.host.failNextEnqueue = new Error("未找到对应对话");
    await expect(r.proposals.approve(proposal.id)).rejects.toThrow("续跑没能启动");
    const after = await r.repos.proposals.findById(proposal.id);
    expect(after?.status).toBe("pending");
    expect(after?.note).toContain("未找到对应对话");
  });

  it("does not stay approved forever when the run that was to take it ends without taking it", async () => {
    const r = await rig();
    await call(r);
    const proposal = await only(r);
    r.host.running = true;
    await r.proposals.approve(proposal.id);
    await r.host.drainQueue(); // the run came and went, and never made the call
    await untilStatusIs(r, proposal.id, "stale");
    expect((await r.repos.proposals.findById(proposal.id))?.note).toContain("重新批准");
    // The person's next word on it is taken: it is queued again.
    await r.proposals.approve(proposal.id);
    expect(r.host.enqueued).toBe(2);
    expect(await statusOf(r, proposal.id)).toBe("approved");
  });

  it("is not set down while its run is still waiting in the queue", async () => {
    const r = await rig();
    await call(r);
    const proposal = await only(r);
    r.host.running = true;
    await r.proposals.approve(proposal.id);
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(await statusOf(r, proposal.id)).toBe("approved");
  });
});

describe("proposal: refusal", () => {
  it("a plain refusal queues nothing and takes a waiting run out of the queue", async () => {
    const r = await rig();
    await call(r);
    const proposal = await only(r);
    r.host.running = true;
    await r.proposals.approve(proposal.id);
    expect(r.host.queue).toHaveLength(1);
    const denied = await r.proposals.deny(proposal.id, { revise: false });
    expect(denied.status).toBe("denied");
    expect(denied.reviseRequested).toBe(false);
    expect(r.host.queue).toHaveLength(0);
    await expect(r.proposals.approve(proposal.id)).rejects.toThrow("拒绝过");
    expect(r.host.enqueued).toBe(1);
  });

  it("sending it back for a change queues a run at once, carrying what the person said", async () => {
    const r = await rig();
    await call(r);
    const proposal = await only(r);
    const denied = await r.proposals.deny(proposal.id, { revise: true, note: "语气改一下，别问那么多" });
    expect(denied.status).toBe("denied");
    expect(denied.reviseRequested).toBe(true);
    expect(r.host.enqueued).toBe(1);
    expect(r.host.lastStarted?.text).toContain("语气改一下，别问那么多");
  });

  it("a change needs the change said", async () => {
    const r = await rig();
    await call(r);
    const proposal = await only(r);
    await expect(r.proposals.deny(proposal.id, { revise: true })).rejects.toThrow("修改意见");
    expect(r.host.enqueued).toBe(0);
    expect(await statusOf(r, proposal.id)).toBe("pending");
  });

  it("cannot refuse a step that is already going or gone", async () => {
    const r = await rig();
    await call(r);
    const proposal = await only(r);
    await r.proposals.approve(proposal.id);
    await call(r);
    await expect(r.proposals.deny(proposal.id, { revise: false })).rejects.toThrow("拒绝不了");
  });
});

describe("proposal: the schedule whose run handed the step back", () => {
  const OTHER = { ...ARGS, subject: "周四的更新" };
  const SCHEDULE = "rhy-waits";

  /** A schedule whose last run ended in this conversation, waiting for the person — as the scheduler leaves it. */
  async function waitingSchedule(r: Rig): Promise<void> {
    await r.repos.upsertRhythm({
      id: SCHEDULE, goalId: null, partnerId: "boss", title: "日报", cronExpr: "0 9 * * *", prompt: "", enabled: true,
      lastRunAt: "2026-12-26T01:00:00.000Z", nextRunAt: "2026-12-27T01:00:00.000Z", consecutiveFailures: 0, lastError: null, dedupeKey: SCHEDULE,
    });
    await r.repos.updateRhythmRunState(SCHEDULE, {
      lastStatus: "needs_user",
      lastError: "有 1 步在等你决定",
      lastThreadId: THREAD,
      lastCompletedAt: "2026-12-26T01:00:00.000Z",
    });
  }

  /** Approves the proposal and lets its run take the step. */
  async function taken(r: Rig, proposal: ActionProposalRecord, args: Record<string, unknown> = ARGS): Promise<void> {
    await r.proposals.approve(proposal.id);
    await call(r, args);
    await r.host.endTurn();
  }

  it("is said to wait only while a step does: once the step is sent, its run is finished", async () => {
    const r = await rig();
    await waitingSchedule(r);
    await call(r);
    const proposal = await only(r);
    await taken(r, proposal);
    await r.proposals.onAudit(audit(proposal, { status: "committed" }));
    expect(await r.repos.getRhythm(SCHEDULE)).toMatchObject({ lastStatus: "completed", lastError: null, lastThreadId: THREAD });
    expect((await r.repos.getRhythm(SCHEDULE))?.lastCompletedAt).not.toBe("2026-12-26T01:00:00.000Z");
    expect(r.notified).toContain("rhythms");
  });

  it("goes on waiting while another step handed back in the same conversation still waits", async () => {
    const r = await rig();
    await waitingSchedule(r);
    await call(r);
    await call(r, OTHER);
    const byDigest = async (): Promise<Map<string, ActionProposalRecord>> =>
      new Map((await r.repos.proposals.listByThread(THREAD)).map((row) => [row.inputDigest, row]));
    const other = (await byDigest()).get(computeProposalInputDigest(TOOL, OTHER))!;
    const first = (await byDigest()).get(DIGEST)!;
    await taken(r, other, OTHER);
    await r.proposals.onAudit(audit(other, { status: "committed" }));
    expect((await r.repos.getRhythm(SCHEDULE))?.lastStatus).toBe("needs_user");
    await r.proposals.deny(first.id, { revise: false });
    expect((await r.repos.getRhythm(SCHEDULE))?.lastStatus).toBe("completed");
  });

  it("a refusal finishes it; a step that failed leaves it waiting, since it may be approved again", async () => {
    const r = await rig();
    await waitingSchedule(r);
    await call(r);
    const failed = await only(r);
    await taken(r, failed);
    await r.proposals.onAudit(audit(failed, { status: "failed" }));
    expect((await r.repos.getRhythm(SCHEDULE))?.lastStatus).toBe("needs_user");
    await r.proposals.approve(failed.id);
    await call(r);
    await r.host.endTurn();
    await r.proposals.onAudit(audit(failed, { status: "committed" }));
    await call(r, OTHER);
    const refused = (await r.repos.proposals.listByThread(THREAD)).find((proposal) => proposal.inputDigest === computeProposalInputDigest(TOOL, OTHER));
    await r.proposals.deny(refused!.id, { revise: true, note: "改一下标题" });
    expect(await r.repos.getRhythm(SCHEDULE)).toMatchObject({ lastStatus: "completed", lastError: null });
  });

  it("leaves a schedule alone whose last run ended in another conversation, or did not end waiting", async () => {
    const r = await rig();
    await waitingSchedule(r);
    await call(r);
    const proposal = await only(r);
    // The schedule's last run ended waiting somewhere else.
    await r.repos.updateRhythmRunState(SCHEDULE, { lastThreadId: "thr-other" });
    await r.proposals.deny(proposal.id, { revise: false });
    expect(await r.repos.getRhythm(SCHEDULE)).toMatchObject({ lastStatus: "needs_user", lastThreadId: "thr-other" });

    // …or is not waiting at all.
    r.notified.length = 0;
    await r.repos.updateRhythmRunState(SCHEDULE, { lastStatus: "failed", lastError: "跑失败了", lastThreadId: THREAD });
    await call(r, OTHER);
    const other = (await r.repos.proposals.listByThread(THREAD)).find((row) => row.inputDigest === computeProposalInputDigest(TOOL, OTHER));
    await r.proposals.deny(other!.id, { revise: false });
    expect(await r.repos.getRhythm(SCHEDULE)).toMatchObject({ lastStatus: "failed", lastError: "跑失败了" });
    expect(r.notified).not.toContain("rhythms");
  });
});

describe("proposal: the audit settles the step", () => {
  async function taken(): Promise<{ r: Rig; proposal: ActionProposalRecord }> {
    const r = await rig();
    await call(r);
    const proposal = await only(r);
    await r.proposals.approve(proposal.id);
    await call(r);
    await r.host.endTurn();
    expect(await statusOf(r, proposal.id)).toBe("executing");
    return { r, proposal };
  }

  it("sent", async () => {
    const { r, proposal } = await taken();
    await r.proposals.onAudit(audit(proposal, { status: "committed" }));
    const done = await r.repos.proposals.findById(proposal.id);
    expect(done?.status).toBe("executed");
    expect(done?.executedAt).not.toBeNull();
  });

  it("failed, with what the receipt said — and the person may approve it again", async () => {
    const { r, proposal } = await taken();
    await r.proposals.onAudit(audit(proposal, { status: "failed", externalReceiptJson: JSON.stringify({ preview: "403: 权限不足" }) }));
    const failed = await r.repos.proposals.findById(proposal.id);
    expect(failed?.status).toBe("failed");
    expect(failed?.note).toContain("权限不足");
    await r.proposals.approve(proposal.id);
    expect(await statusOf(r, proposal.id)).toBe("approved");
  });

  it("unknown stays taken until the person says which it was", async () => {
    const { r, proposal } = await taken();
    await r.proposals.onAudit(audit(proposal, { status: "unknown" }));
    expect(await statusOf(r, proposal.id)).toBe("executing");
    await r.proposals.onAudit(
      audit(proposal, {
        status: "unknown",
        verification: { outcome: "confirmed_not_executed", evidence: "已发送里没有", verifiedAt: new Date().toISOString(), operator: "user", source: "manual_verification" },
      }),
    );
    expect(await statusOf(r, proposal.id)).toBe("failed");
  });

  it("an audit under some other approval leaves it alone", async () => {
    const { r, proposal } = await taken();
    await r.proposals.onAudit(audit(proposal, { approvalId: "apr-somebody-else", status: "committed" }));
    expect(await statusOf(r, proposal.id)).toBe("executing");
  });
});

describe("proposal: the same call sent from the conversation", () => {
  it("the person's word on the card is their word on the proposal; nothing is asked for twice", async () => {
    const r = await rig();
    await call(r);
    const proposal = await only(r);
    r.approvals.useRunSource(() => "user");
    const card = call(r);
    await vi.waitFor(async () => expect(await r.repos.listPendingApprovals(THREAD)).toHaveLength(1), { timeout: 2000 });
    const approval = (await r.repos.listPendingApprovals(THREAD))[0]!;
    await vi.waitFor(async () => expect((await r.repos.proposals.findById(proposal.id))?.approvalId).toBe(approval.id), { timeout: 2000 });
    expect(await statusOf(r, proposal.id)).toBe("pending");

    await r.proposals.onAudit(audit(proposal, { approvalId: approval.id, status: "pending" }));
    expect(await statusOf(r, proposal.id)).toBe("executing");
    await r.proposals.onAudit(audit(proposal, { approvalId: approval.id, status: "committed" }));
    expect(await statusOf(r, proposal.id)).toBe("executed");

    // The card itself is answered like any other.
    await r.approvals.resolve(approval.id, "denied");
    expect((await card).status).toBe("denied");
  });
});

describe("proposal: what the last session left in the middle", () => {
  async function leftIn(r: Rig, status: "executing" | "approved"): Promise<ActionProposalRecord> {
    await call(r);
    const proposal = await only(r);
    await r.repos.proposals.transition(proposal.id, ["pending"], "approved", { decidedAt: new Date().toISOString() });
    if (status === "executing") {
      await r.repos.proposals.transition(proposal.id, ["approved"], "executing", { approvalId: `proposal:${proposal.id}` });
    }
    return proposal;
  }

  function auditRow(proposal: ActionProposalRecord, status: "committed" | "unknown") {
    return {
      idempotencyKey: `key-${Math.random()}`,
      approvalId: `proposal:${proposal.id}`,
      threadId: THREAD,
      toolName: TOOL,
      targetSummary: "gmail_send",
      status,
      externalReceiptJson: "{}",
    } as const;
  }

  it("a step that was being taken is settled by its audit", async () => {
    const unknown = await rig();
    const unknownProposal = await leftIn(unknown, "executing");
    await unknown.repos.recordActionAudit(auditRow(unknownProposal, "unknown"));
    await unknown.proposals.reconcileOnStartup();
    expect(await statusOf(unknown, unknownProposal.id)).toBe("failed");
    expect((await unknown.repos.proposals.findById(unknownProposal.id))?.note).toContain("结果未知");

    const sent = await rig();
    const sentProposal = await leftIn(sent, "executing");
    await sent.repos.recordActionAudit(auditRow(sentProposal, "committed"));
    await sent.proposals.reconcileOnStartup();
    expect(await statusOf(sent, sentProposal.id)).toBe("executed");
  });

  it("a step being taken that left no audit did not go out", async () => {
    const r = await rig();
    const proposal = await leftIn(r, "executing");
    await r.proposals.reconcileOnStartup();
    expect(await statusOf(r, proposal.id)).toBe("failed");
    expect((await r.repos.proposals.findById(proposal.id))?.note).toContain("没有发出的记录");
  });

  it("an approved step whose run never began is put back before the person", async () => {
    const r = await rig();
    const proposal = await leftIn(r, "approved");
    expect(await r.proposals.reconcileOnStartup()).toBe(1);
    const back = await r.repos.proposals.findById(proposal.id);
    expect(back?.status).toBe("pending");
    expect(back?.note).toContain("应用重启");
  });

  it("leaves what is still only waiting", async () => {
    const r = await rig();
    await call(r);
    expect(await r.proposals.reconcileOnStartup()).toBe(0);
    expect((await only(r)).status).toBe("pending");
  });
});

describe("proposal store", () => {
  it("a transition out of a status the row has left does nothing", async () => {
    const r = await rig();
    await call(r);
    const proposal = await only(r);
    expect(await r.repos.proposals.transition(proposal.id, ["executing"], "executed")).toBeNull();
    expect(await statusOf(r, proposal.id)).toBe("pending");
  });

  it("keeps one live proposal per conversation, tool and arguments", async () => {
    const r = await rig();
    await call(r);
    const standing = await only(r);
    const again: ProposalInsert = {
      threadId: THREAD,
      partnerId: "boss",
      goalId: null,
      rhythmId: null,
      toolName: TOOL,
      actionSummary: "again",
      payloadJson: "{}",
      inputDigest: DIGEST,
      rawInputJson: JSON.stringify(ARGS),
    };
    await expect(r.repos.proposals.insert(again)).rejects.toThrow();
    expect((await only(r)).id).toBe(standing.id);
  });
});
