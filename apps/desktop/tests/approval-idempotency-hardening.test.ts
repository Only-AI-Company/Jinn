import { afterEach, describe, expect, it } from "vitest";
import { setJinnHostBridge } from "@shared/hostBridge";
import { classifyAuditFailureStatus } from "../src/main/safety/redlines";
import { makeApprovalRig } from "./helpers/approvalRig";
import { cleanupTempDirs } from "./helpers/vaultTestKit";
import { recoveryNotices, settledCheck, whenSettled, type StartupCheck } from "../src/main/lifecycle/startupRecovery";
import { expectLog } from "./helpers/strictLogs";

/**
 * What makes an outward action a repeat: its content and the run it belongs to. Two identical calls
 * in one run are one execution; the same content in the next run is a new decision the person makes
 * again. Checked against the real evaluator, approval service and stores.
 */

afterEach(() => {
  setJinnHostBridge(null);
  cleanupTempDirs();
});

describe("Idempotency key semantics (content + run, no toolCallId)", () => {
  it("blocks a content-identical outward action after a committed one, regardless of toolCallId", async () => {
    const rig = await makeApprovalRig();
    try {
      const firstPromise = rig.evaluate("thr-idem", "tc-1", "mcp__gmail__send_email", {
        to: "ceo@example.com",
        subject: "hi",
      });
      await new Promise((r) => setTimeout(r, 30));
      const pending = await rig.approvalService.listPending("thr-idem");
      expect(pending).toHaveLength(1);
      await rig.approvalService.resolve(pending[0]!.id, "approved");
      const first = await firstPromise;
      expect(first.allow).toBe(true);
      // Mirror `finishApprovedToolCall`: the host releases the in-flight fingerprint when the
      // tool result arrives — without it the fingerprint would still be held during the replay.
      rig.approvalService.releaseInflightLock(rig.fingerprintOf("tc-1"));
      await rig.repos.recordActionAudit({
        idempotencyKey: first.idempotencyKey!,
        approvalId: pending[0]!.id,
        threadId: "thr-idem",
        toolName: "mcp__gmail__send_email",
        targetSummary: "send",
        status: "committed",
        externalReceiptJson: '{"messageId":"m-1"}',
      });

      // Same content, different toolCallId, in the same run: recognized as a repeat.
      const replay = await rig.evaluate("thr-idem", "tc-2", "mcp__gmail__send_email", {
        to: "ceo@example.com",
        subject: "hi",
      });
      expect(replay.allow).toBe(false);
      expect(replay.reason).toContain("提交成功");
      expect(await rig.approvalService.listPending("thr-idem")).toHaveLength(0);
    } finally {
      rig.close();
    }
  });

  it("lets a retry through after a FAILED attempt and overwrites the audit receipt on re-commit", async () => {
    const rig = await makeApprovalRig();
    try {
      const firstPromise = rig.evaluate("thr-fail", "tc-f1", "gmail_send", { to: "ceo@example.com" });
      await new Promise((r) => setTimeout(r, 30));
      const pending = await rig.approvalService.listPending("thr-fail");
      await rig.approvalService.resolve(pending[0]!.id, "approved");
      const first = await firstPromise;
      rig.approvalService.releaseInflightLock(rig.fingerprintOf("tc-f1"));
      await rig.repos.recordActionAudit({
        idempotencyKey: first.idempotencyKey!,
        approvalId: pending[0]!.id,
        threadId: "thr-fail",
        toolName: "gmail_send",
        targetSummary: "send",
        status: "failed",
        externalReceiptJson: '{"error":"smtp down"}',
      });

      // A failed attempt does not block: the retry gets a fresh approval under the same run key.
      const retryPromise = rig.evaluate("thr-fail", "tc-f2", "gmail_send", { to: "ceo@example.com" });
      await new Promise((r) => setTimeout(r, 30));
      const retryPending = await rig.approvalService.listPending("thr-fail");
      expect(retryPending).toHaveLength(1);
      await rig.approvalService.resolve(retryPending[0]!.id, "approved");
      const retry = await retryPromise;
      expect(retry.allow).toBe(true);
      expect(retry.idempotencyKey).toBe(first.idempotencyKey);
      rig.approvalService.releaseInflightLock(rig.fingerprintOf("tc-f2"));
      await rig.repos.recordActionAudit({
        idempotencyKey: retry.idempotencyKey!,
        approvalId: retryPending[0]!.id,
        threadId: "thr-fail",
        toolName: "gmail_send",
        targetSummary: "send",
        status: "committed",
        externalReceiptJson: '{"messageId":"m-2"}',
      });
      const audit = await rig.approvalService.checkIdempotency(retry.idempotencyKey!);
      expect(audit?.status).toBe("committed");
      expect(audit?.externalReceiptJson).toBe('{"messageId":"m-2"}');
    } finally {
      rig.close();
    }
  });

  it("the same content in a later run is a new decision: asked again, under its own key", async () => {
    const rig = await makeApprovalRig();
    try {
      // Standing in for a `press Enter` on the same field of the same page: identical arguments each time.
      const send = (toolCallId: string, runKey: string) =>
        rig.evaluate("thr-again", toolCallId, "gmail_send", { to: "ceo@example.com", body: "a reply" }, undefined, runKey);
      const answer = async (promise: Promise<{ allow: boolean; idempotencyKey?: string }>, approve: boolean) => {
        await new Promise((r) => setTimeout(r, 30));
        const pending = await rig.approvalService.listPending("thr-again");
        expect(pending).toHaveLength(1);
        await rig.approvalService.resolve(pending[0]!.id, approve ? "approved" : "denied");
        return promise;
      };

      // Run 0: sent, and committed.
      const first = await answer(send("tc-a1", "run-0"), true);
      expect(first.allow).toBe(true);
      rig.approvalService.releaseInflightLock(rig.fingerprintOf("tc-a1"));
      await rig.repos.recordActionAudit({
        idempotencyKey: first.idempotencyKey!,
        approvalId: "apr-a1",
        threadId: "thr-again",
        toolName: "gmail_send",
        targetSummary: "send",
        status: "committed",
        externalReceiptJson: "{}",
      });

      // Run 1, seconds later: the same `press Enter` on the same field carries a second reply. It used to
      // be refused for five minutes as a repeat of the first.
      const second = await answer(send("tc-a2", "run-1"), true);
      expect(second.allow).toBe(true);
      expect(second.idempotencyKey).not.toBe(first.idempotencyKey);
      rig.approvalService.releaseInflightLock(rig.fingerprintOf("tc-a2"));
      await rig.repos.recordActionAudit({
        idempotencyKey: second.idempotencyKey!,
        approvalId: "apr-a2",
        threadId: "thr-again",
        toolName: "gmail_send",
        targetSummary: "send",
        status: "committed",
        externalReceiptJson: "{}",
      });

      // Run 1 again, same content: a repeat inside the run, blocked without asking.
      const replay = await send("tc-a3", "run-1");
      expect(replay.allow).toBe(false);
      expect(replay.reason).toContain("提交成功");
      expect(await rig.approvalService.listPending("thr-again")).toHaveLength(0);
    } finally {
      rig.close();
    }
  });

  it("a run that ends takes back what it still waits for, and only that", async () => {
    const rig = await makeApprovalRig();
    try {
      const settle = () => new Promise((r) => setTimeout(r, 30));
      const waiting = rig.evaluate("sess-over", "tc-w1", "gmail_send", { to: "ceo@example.com" });
      const live = rig.evaluate("sess-live", "tc-w2", "gmail_send", { to: "cto@example.com" });
      await settle();
      expect(await rig.approvalService.listPending()).toHaveLength(2);

      // The run of `sess-over` ends: its wait is answered as taken back …
      expect(await rig.approvalService.expireApprovalsOfSession("sess-over")).toBe(1);
      const takenBack = await waiting;
      expect(takenBack.allow).toBe(false);
      expect(takenBack.reason).toContain("这一轮已经结束");
      // … and the duplicate lock it held came back with it: the same action is asked for again in a
      // later run instead of being refused as "already being approved or running".
      const again = rig.evaluate("sess-over", "tc-w3", "gmail_send", { to: "ceo@example.com" }, undefined, "run-1");

      // The other session's wait is untouched, and a second call takes back nothing more.
      expect(await rig.approvalService.expireApprovalsOfSession("sess-over")).toBe(0);
      await settle();
      const stillWaiting = await rig.approvalService.listPending();
      expect(stillWaiting.map((item) => item.threadId).sort()).toEqual(["sess-live", "sess-over"]);

      // A decision the person already made is not rewritten when that run ends later: nothing is
      // announced as taken back, and the wait is not answered a second time.
      const finished: string[] = [];
      rig.approvalService.onApprovalFinished((event) => finished.push(event.note ?? ""));
      const livePending = stillWaiting.find((item) => item.threadId === "sess-live")!;
      await rig.approvalService.resolve(livePending.id, "approved");
      expect((await live).allow).toBe(true);
      expect(await rig.approvalService.expireApprovalsOfSession("sess-live")).toBe(0);
      expect(finished.some((note) => note.includes("这一轮已经结束"))).toBe(false);
      expect(await rig.repos.listPendingApprovals("sess-live")).toHaveLength(0);
      const againPending = (await rig.approvalService.listPending("sess-over"))[0]!;
      await rig.approvalService.resolve(againPending.id, "denied");
      expect((await again).allow).toBe(false);
    } finally {
      rig.close();
    }
  });

  it("still blocks a re-evaluation of the same in-flight tool call", async () => {
    const rig = await makeApprovalRig();
    try {
      const firstPromise = rig.evaluate("thr-inflight", "tc-same", "mcp__slack__post_message", {
        channel: "general",
        text: "deploy done",
      });
      // Let the first evaluation reach `requestApproval` and take the in-flight fingerprint
      // before the duplicate hits the evaluator.
      await new Promise((r) => setTimeout(r, 30));
      const duplicate = await rig.evaluate("thr-inflight", "tc-same", "mcp__slack__post_message", {
        channel: "general",
        text: "deploy done",
      });
      expect(duplicate.allow).toBe(false);
      expect(duplicate.reason).toContain("并发去重锁");

      const pending = await rig.approvalService.listPending("thr-inflight");
      expect(pending).toHaveLength(1);
      await rig.approvalService.resolve(pending[0]!.id, "approved");
      const first = await firstPromise;
      expect(first.allow).toBe(true);
    } finally {
      rig.close();
    }
  });

  it("records destructiveHint from tool annotations through the safety evaluator", async () => {
    const rig = await makeApprovalRig();
    try {
      const decisionPromise = rig.evaluate(
        "thr-destr-eval",
        "tc-destr-1",
        "mcp__prod__drop_table",
        { table: "users" },
        { destructiveHint: true },
      );
      await new Promise((r) => setTimeout(r, 30));
      const pending = await rig.approvalService.listPending("thr-destr-eval");
      expect(pending[0]?.destructive).toBe(true);
      await rig.approvalService.resolve(pending[0]!.id, "denied", "先确认再说");
      const decision = await decisionPromise;
      expect(decision.allow).toBe(false);
      expect(decision.reason).toContain("打回");
    } finally {
      rig.close();
    }
  });

  it("writes pre-dispatch pending audit, classifies timeout/SEND_UNKNOWN as unknown, blocks blind replay, and reconciles crash-orphaned pending rows", async () => {
    const rig = await makeApprovalRig();
    try {
      // 1. Ambiguous errors classify as `unknown`; deterministic 4xx/validation errors classify as `failed`.
      expect(classifyAuditFailureStatus("SEND_UNKNOWN: request timed out after 30s")).toBe("unknown");
      expect(classifyAuditFailureStatus("fetch failed: ECONNRESET")).toBe("unknown");
      expect(classifyAuditFailureStatus("Gmail API 503: service unavailable")).toBe("unknown");
      // Gmail's usual transient answer is a 500; any server-side failure leaves the outcome open.
      expect(classifyAuditFailureStatus("Gmail API 500: Backend Error")).toBe("unknown");
      expect(classifyAuditFailureStatus("upstream said 529, try later")).toBe("unknown");
      expect(classifyAuditFailureStatus("Gmail API 400: invalid recipient address")).toBe("failed");

      // 2. Approval writes `pending` audit row BEFORE tool execution returns.
      const firstPromise = rig.evaluate("thr-unk", "tc-u1", "gmail_send", { to: "a@example.com", subject: "invoice" });
      await new Promise((r) => setTimeout(r, 30));
      const pending = await rig.approvalService.listPending("thr-unk");
      await rig.approvalService.resolve(pending[0]!.id, "approved");
      const first = await firstPromise;
      expect(first.allow).toBe(true);
      const preExec = await rig.approvalService.checkIdempotency(first.idempotencyKey!);
      expect(preExec?.status).toBe("pending");

      // 3. Simulating app crash while `pending` -> startup reconciliation marks it `unknown`.
      rig.approvalService.releaseInflightLock(rig.fingerprintOf("tc-u1"));
      const reconciled = await rig.approvalService.reconcilePendingActionAuditsOnStartup();
      expect(reconciled).toBe(1);
      const afterCrash = await rig.approvalService.checkIdempotency(first.idempotencyKey!);
      expect(afterCrash?.status).toBe("unknown");

      // 4. Attempting to replay the same outward call is BLOCKED with verify-first guidance.
      const replay = await rig.evaluate("thr-unk", "tc-u2", "gmail_send", { to: "a@example.com", subject: "invoice" });
      expect(replay.allow).toBe(false);
      expect(replay.stopped).toBe("blocked");
      expect(replay.reason).toContain("结果未知");
      expect(replay.reason).toContain("核验目标平台状态");
      expect(await rig.approvalService.listPending("thr-unk")).toHaveLength(0);
    } finally {
      rig.close();
    }
  });

  it("a later run may ask for the same action again, but the person is told the earlier one is still unconfirmed", async () => {
    const rig = await makeApprovalRig();
    try {
      // Sent in one run; the app quit while it ran.
      const firstPromise = rig.evaluate("thr-later", "tc-l1", "bash", { command: "git push origin main" }, undefined, "run-1");
      await new Promise((r) => setTimeout(r, 30));
      await rig.approvalService.resolve((await rig.approvalService.listPending("thr-later"))[0]!.id, "approved");
      await firstPromise;
      rig.approvalService.releaseInflightLock(rig.fingerprintOf("tc-l1"));

      // Startup says so, as one card for everything that was left open.
      expect(recoveryNotices(await settledCheck("outward", rig.approvalService.reconcilePendingActionAuditsOnStartup()), { ok: true, count: 0 }).map((notice) => notice.title)).toEqual(["有 1 条对外动作的结果待核验"]);
      expect(recoveryNotices(await settledCheck("outward", rig.approvalService.reconcilePendingActionAuditsOnStartup()), { ok: true, count: 0 })).toEqual([]);

      // Another run, same content: asked again, with the earlier attempt named on the card.
      void rig.evaluate("thr-later", "tc-l2", "bash", { command: "git push origin main" }, undefined, "run-2");
      await new Promise((r) => setTimeout(r, 30));
      const [card] = await rig.approvalService.listPending("thr-later");
      expect(card?.actionSummary).toBe('bash: {"command":"git push origin main"}');
      expect(JSON.parse(card!.payloadJson)).toEqual({ command: "git push origin main", unconfirmedNote: expect.stringContaining("结果未知") });
    } finally {
      rig.close();
    }
  });

  it("no outward action is asked for until the last run's records are known to be settled", async () => {
    // A check that cannot be finished is what keeps them held; its failure is reported, once.
    expectLog("could not be checked");
    const rig = await makeApprovalRig();
    try {
      let settle: (count: number) => void = () => undefined;
      let fail: (reason: Error) => void = () => undefined;
      rig.approvalService.holdOutwardUntil(whenSettled(new Promise<StartupCheck>((resolve, reject) => {
        settle = (count) => resolve({ ok: true, count });
        fail = reject;
      })));
      const pending = rig.evaluate("thr-held", "tc-h1", "bash", { command: "git push origin main" });
      await new Promise((r) => setTimeout(r, 30));
      // Nothing is asked while it is not known.
      expect(await rig.approvalService.listPending("thr-held")).toHaveLength(0);

      // The check could not be finished: refused, with why.
      fail(new Error("database is locked"));
      const held = await pending;
      expect(held.allow).toBe(false);
      expect(held.reason).toContain("核对之前不放行");
      // Nobody refused: it is not counted as the person having said no.
      expect(held.stopped).toBe("blocked");

      // Finished: asked as usual.
      rig.approvalService.holdOutwardUntil(Promise.resolve());
      const again = rig.evaluate("thr-held", "tc-h2", "bash", { command: "git push origin main" });
      await new Promise((r) => setTimeout(r, 30));
      expect(await rig.approvalService.listPending("thr-held")).toHaveLength(1);
      await rig.approvalService.resolve((await rig.approvalService.listPending("thr-held"))[0]!.id, "denied");
      await again;
      const failed = await settledCheck("x", Promise.reject(new Error("locked")));
      expect(failed).toEqual({ ok: false, reason: "Error: locked" });
      expect(recoveryNotices(failed, failed).map((notice) => notice.title)).toEqual(["发送、提交这类对外操作暂时不能用", "定时任务暂时没有开启"]);
    } finally {
      rig.close();
    }
  });
});
