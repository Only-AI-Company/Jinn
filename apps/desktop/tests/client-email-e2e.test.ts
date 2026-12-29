import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import jinnGmailExtension from "../../../packages/pi-ext-gmail/src/index";
import { ArtifactService } from "../src/main/domain/artifactService";
import { DomainChanges } from "../src/main/domain/domainChanges";
import { GoalService } from "../src/main/domain/goalService";
import { TaskService } from "../src/main/domain/taskService";
import { MemoryService } from "../src/main/memory/memoryService";
import { PersonaService } from "../src/main/memory/personaService";
import { resetNotifiedJobReceiptsForTests, wakeBossForFinishedJob } from "../src/main/partners/jobReceipt";
import { PartnerManager } from "../src/main/partners/partnerManager";
import { registerJinnHostBridge } from "../src/main/pi/hostBridge";
import { InboxSourceRegistry } from "../src/main/pi/inboxSourceRegistry";
import { TurnTrustRegistry } from "../src/main/pi/turnTrust";
import { ApprovalService } from "../src/main/safety/approvalService";
import { evaluateSafetyToolCall, type InflightApprovedCall } from "../src/main/safety/toolEvaluator";
import { RhythmScheduler } from "../src/main/scheduler/rhythmScheduler";
import { createRhythmWake } from "../src/main/scheduler/rhythmWake";
import { ArtifactRepository } from "../src/main/storage/artifactRepository";
import { BlobStore } from "../src/main/storage/blobStore";
import { ConfigStore } from "../src/main/storage/configStore";
import { CredentialVault, type VaultKeyProtector } from "../src/main/storage/credentialVault";
import { openJinnDatabase } from "../src/main/storage/database";
import { OAuthLoopbackService } from "../src/main/storage/oauthLoopbackService";
import { resolveJinnPaths } from "../src/main/storage/paths";
import { JinnRepositories } from "../src/main/storage/repositories";
import { TaskRepository } from "../src/main/storage/taskRepository";
import { createCredentialVaultCipher, KeychainVault } from "../src/main/storage/vault";
import { VaultCredentialStore } from "../src/main/storage/vaultCredentialStore";
import { setJinnHostBridge, type JinnHostBridge } from "../src/shared/hostBridge";
import { domainRig } from "./helpers/domainRig";
import { testScopeResolver } from "./helpers/testScope";

/**
 * End-to-end business workflow acceptance test (fix-plan §3 & §5.2):
 *   1. Incoming client email synced twice -> deduplicated to strictly 1 Inbox item.
 *   2. Goal + Task created & bound to thread -> survives full DB/service restart with full context.
 *   3. Partner job hits `needs_user` (returns immediately) -> delivers quote draft file ->
 *      Artifact recorded (`produced`) + Boss woken once + Gmail draft saved silently.
 *   4. Outward `gmail_send` guardrail:
 *        a) User denies -> 0 requests to Gmail transport, 0 committed/pending audits.
 *        b) User approves, transport delivers mail but drops HTTP response (`SEND_UNKNOWN`) ->
 *           `action_audit` stays `unknown` across restart.
 *        c) Retry after restart warns of `unknown` outcome; user rejects blind resend ->
 *           still strictly 1 sent mail on transport.
 *        d) `gmail_verify_sent` confirms the delivered mail -> explicit closure (artifact/task/inbox/goal).
 *   5. Next-day rhythm wake runs against the closed goal without re-sending any email.
 */

interface RegisteredTool {
  readonly name: string;
  readonly annotations?: Record<string, boolean>;
  execute(
    id: string,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
    onUpdate: unknown,
    ctx: unknown,
  ): Promise<{ readonly content: ReadonlyArray<{ readonly text: string }>; readonly details?: Record<string, unknown> }>;
}

const SLOT = "gmail:sales@sample-studio.example";
const FETCH = Symbol.for("jinn.piExtGmail.fetch");
const API = "https://gmail.googleapis.com/gmail/v1/users/me";
const okJson = (data: unknown): Response => new Response(JSON.stringify(data), { status: 200 });

const tempDirs: string[] = [];

function createStaticProtector(kek: Buffer): VaultKeyProtector {
  return {
    async wrap(dek: Buffer): Promise<Buffer> {
      const nonce = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", kek, nonce);
      return Buffer.concat([nonce, cipher.update(dek), cipher.final(), cipher.getAuthTag()]);
    },
    async unwrap(blob: Buffer): Promise<Buffer> {
      const nonce = blob.subarray(0, 12);
      const tag = blob.subarray(blob.length - 16);
      const encrypted = blob.subarray(12, blob.length - 16);
      const decipher = createDecipheriv("aes-256-gcm", kek, nonce);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(encrypted), decipher.final()]);
    },
  };
}

async function bootStack(opts: {
  readonly homeDir: string;
  readonly userDataDir: string;
  readonly kek: Buffer;
  readonly seedOAuth?: boolean;
}) {
  const paths = resolveJinnPaths({ homeDir: opts.homeDir, userDataDir: opts.userDataDir });
  const configStore = new ConfigStore(paths);
  configStore.ensureInitialized();
  const credVault = new CredentialVault(opts.userDataDir, createStaticProtector(opts.kek));
  await credVault.initialize({ createIfMissing: true, allowUserInteraction: false });
  const credStore = new VaultCredentialStore(opts.userDataDir, credVault);
  if (opts.seedOAuth) {
    await credStore.modify(SLOT, async () => ({
      type: "oauth",
      access: "tok-acme-1",
      refresh: "ref-acme-1",
      expires: Date.now() + 3_600_000,
      tokenEndpoint: "https://oauth2.googleapis.com/token",
      clientId: "cid-e2e",
    }));
  }

  const vault = new KeychainVault(paths.secretsFile, createCredentialVaultCipher(credVault), credStore);
  const db = await openJinnDatabase(paths.databaseFile);
  const repos = new JinnRepositories(db.client);
  const changes = new DomainChanges();
  const goalService = new GoalService(repos, changes);
  const taskService = new TaskService(new TaskRepository(db.client), changes);
  const artifactService = new ArtifactService(new ArtifactRepository(db.client));
  const approvals = new ApprovalService(repos);
  const inboxRegistry = new InboxSourceRegistry();
  const oauth = new OAuthLoopbackService(credStore, { openExternalUrl: async () => undefined });
  const partnerManager = new PartnerManager(paths, configStore, repos, { sessionFactory: {} as never }, approvals, "2.0.0");

  const tools = new Map<string, RegisteredTool>();
  const domain = domainRig(repos, {} as never);
  const bridge: JinnHostBridge = registerJinnHostBridge({
    configStore,
    repos,
    vault,
    blobStore: new BlobStore(paths.blobsDir),
    approvalService: approvals,
    browserManager: {} as never,
    partnerManager,
    // 真宿主恒传入 sessionCanUseOwnerTool（hostBridge.ts 装配）； goalsBridge 现已 fail-closed
    // （GLM S2 R-9），桩必须与真宿主同形——boss 会话按领域工具放行。
    sessionHost: {
      resolveThreadId: (id: string) => id,
      sessionCanUseOwnerTool: () => true,
    } as never,
    inboxSourceRegistry: inboxRegistry,
    oauthService: oauth,
    memoryService: new MemoryService(paths, new TurnTrustRegistry()),
    turnTrust: new TurnTrustRegistry(),
    personaService: new PersonaService(configStore, new TurnTrustRegistry()),
    selfUpdates: { post: () => undefined },
    ...domain,
    goalService,
    taskService,
  } as never);
  setJinnHostBridge(bridge, testScopeResolver);
  jinnGmailExtension({ registerTool: (tool: RegisteredTool) => void tools.set(tool.name, tool) } as never);

  return {
    paths,
    configStore,
    db,
    repos,
    changes,
    goalService,
    taskService,
    artifactService,
    approvals,
    partnerManager,
    tools,
    bridge,
    close: () => {
      approvals.dispose();
      db.close();
    },
  };
}

afterEach(() => {
  setJinnHostBridge(null);
  delete (globalThis as Record<PropertyKey, unknown>)[FETCH];
  resetNotifiedJobReceiptsForTests();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("End-to-end client email business workflow (ingest -> goal -> partner -> approval/unknown/verify -> close -> rhythm)", () => {
  it("completes the full client inquiry lifecycle with zero duplicate sends across restart and next-day wake", async () => {
    const root = mkdtempSync(join(tmpdir(), "jinn-client-e2e-"));
    tempDirs.push(root);
    const homeDir = join(root, "home");
    const userDataDir = join(root, "userData");
    const workspaceDir = join(root, "workspace");
    mkdirSync(workspaceDir, { recursive: true });
    const kek = randomBytes(32);

    // Fake Gmail REST transport state (simulates customer inbox, drafts, and sent mailbox).
    const sentMailbox: Array<{
      readonly id: string;
      readonly to: string;
      readonly subject: string;
      readonly snippet: string;
      readonly internalDate: string;
    }> = [];
    const draftMailbox: Array<{ readonly id: string; readonly raw: string }> = [];
    let sendHttpAttempts = 0;
    let dropNextSendResponse = false;

    const fakeFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === `${API}/profile`) {
        return okJson({ emailAddress: "sales@sample-studio.example", historyId: "5001" });
      }
      if (url.startsWith(`${API}/history?`)) {
        return okJson({ historyId: "5001", history: [] });
      }
      if (url.startsWith(`${API}/messages?`)) {
        if (url.includes("in%3Asent") || url.includes("in:sent")) {
          return okJson({ messages: sentMailbox.map((m) => ({ id: m.id, threadId: "gthr-acme" })) });
        }
        return okJson({ messages: [{ id: "msg-client-001", threadId: "gthr-acme" }] });
      }
      if (url.startsWith(`${API}/messages/msg-client-001`)) {
        return okJson({
          id: "msg-client-001",
          threadId: "gthr-acme",
          snippet: "你好，请提供 Q1 企业版报价单与交付排期。",
          labelIds: ["INBOX", "UNREAD"],
          payload: {
            headers: [
              { name: "Subject", value: "Q1 报价与交付排期咨询" },
              { name: "From", value: "Acme Procurement <buyer@acme.example>" },
              { name: "To", value: "sales@sample-studio.example" },
              { name: "Date", value: "Sat, 12 Dec 2026 09:00:00 +0800" },
              { name: "Message-ID", value: "<acme-001@acme.example>" },
            ],
          },
        });
      }
      if (url.startsWith(`${API}/messages/sent-acme-`)) {
        const msgId = url.slice(`${API}/messages/`.length).split("?")[0]!;
        const found = sentMailbox.find((m) => m.id === msgId);
        if (!found) return new Response("Not Found", { status: 404 });
        return okJson({
          id: found.id,
          threadId: "gthr-acme",
          internalDate: found.internalDate,
          snippet: found.snippet,
          labelIds: ["SENT"],
          payload: {
            headers: [
              { name: "To", value: found.to },
              { name: "Subject", value: found.subject },
              { name: "Date", value: new Date(Number(found.internalDate)).toUTCString() },
            ],
          },
        });
      }
      if (url === `${API}/drafts` && init?.method === "POST") {
        const parsed = JSON.parse(String(init.body ?? "{}")) as { message?: { raw?: string } };
        const id = `draft-acme-${draftMailbox.length + 1}`;
        draftMailbox.push({ id, raw: parsed.message?.raw ?? "" });
        return okJson({ id, message: { id: `dmsg-${draftMailbox.length}`, threadId: "gthr-acme" } });
      }
      if (url === `${API}/messages/send` && init?.method === "POST") {
        sendHttpAttempts += 1;
        const id = `sent-acme-${sendHttpAttempts}`;
        sentMailbox.push({
          id,
          to: "buyer@acme.example",
          subject: "Re: Q1 报价与交付排期咨询",
          snippet: "您好，附上 Q1 企业版标准报价（12 万元）及 3 周交付排期。",
          internalDate: String(Date.now()),
        });
        if (dropNextSendResponse) {
          dropNextSendResponse = false;
          throw new TypeError("fetch failed: socket hang up after server accepted message");
        }
        return okJson({ id, threadId: "gthr-acme" });
      }
      throw new Error(`Unexpected fake Gmail request: ${init?.method ?? "GET"} ${url}`);
    };
    (globalThis as Record<PropertyKey, unknown>)[FETCH] = fakeFetch;

    // ─── Phase 1: Sync incoming client email twice -> strictly 1 inbox item ───
    let stack = await bootStack({ homeDir, userDataDir, kek, seedOAuth: true });
    const syncTool = stack.tools.get("gmail_sync_inbox")!;
    const sync1 = JSON.parse((await syncTool.execute("s1", {}, undefined, undefined, {})).content[0]!.text) as {
      ingestedCount: number;
      deduplicatedCount: number;
    };
    const sync2 = JSON.parse((await syncTool.execute("s2", {}, undefined, undefined, {})).content[0]!.text) as {
      ingestedCount: number;
      deduplicatedCount: number;
    };
    expect(sync1.ingestedCount).toBe(1);
    expect(sync2.ingestedCount).toBe(0);
    const unreadItems = await stack.repos.listInbox("unread");
    expect(unreadItems).toHaveLength(1);
    const clientItem = unreadItems[0]!;
    expect(clientItem.title).toContain("Q1 报价与交付排期咨询");

    // ─── Phase 2: Create thread, bind Goal + Task, keep inbox open, then restart ───
    const thread = await stack.repos.upsertThread({
      id: "thr-acme",
      title: "跟进 Acme Q1 报价",
      partnerId: "boss",
      goalId: null,
      workspacePath: workspaceDir,
      workspacePaths: [workspaceDir],
      piSessionPath: join(stack.paths.sessionsDir, "thr-acme.jsonl"),
      state: "idle",
      pinned: false,
      updatedAt: new Date().toISOString(),
    });
    // Delegate keeps inbox item open (`unread`) while linking threadId (12).
    await stack.repos.updateInboxStatus(clientItem.id, "unread", thread.id);
    const goal = await stack.goalService.upsertGoal({
      title: "完成 Acme Q1 报价回复",
      objective: "发出准确报价并核实送达",
      successCriteria: "已发送邮件核验通过且产物归档",
      boundaries: "不得未经审批外发",
      workspacePath: workspaceDir,
      threadId: thread.id,
    });
    const task = await stack.taskService.upsertTask({
      goalId: goal.id,
      title: "起草并发送 Acme 报价回复",
      status: "running",
      priority: 1,
      threadId: thread.id,
    });
    expect((await stack.repos.getThread(thread.id))?.goalId).toBe(goal.id);

    // Full restart #1: close DB & recreate stack from disk -> Goal/Task/Inbox context survives.
    stack.close();
    stack = await bootStack({ homeDir, userDataDir, kek });
    const ctxAfterRestart = await stack.bridge.goals.getActiveContext!(thread.id);
    expect(ctxAfterRestart?.goal.id).toBe(goal.id);
    expect(ctxAfterRestart?.openTasks.map((t) => t.id)).toEqual([task.id]);
    expect((await stack.repos.getInboxItem(clientItem.id))?.status).toBe("unread");

    // ─── Phase 3: Partner `needs_user` returns immediately -> delivers draft -> Artifact & Gmail Draft ───
    const partnerJob = await stack.repos.createPartnerJob({
      parentThreadId: thread.id,
      partnerId: "claude-dev",
      runtime: "cli",
      prompt: "起草 Acme Q1 报价回复草稿",
      cwd: workspaceDir,
      externalSessionId: null,
    });
    await stack.repos.finishPartnerJob(partnerJob.id, "needs_user", "请确认是否给 Acme 10% 首年折扣");
    const handedBack = await stack.partnerManager.waitJob(partnerJob.id);
    expect(handedBack?.status).toBe("needs_user");

    // After the user confirms discount terms, Boss delegates the follow-up job to write the draft file.
    const draftJob = await stack.repos.createPartnerJob({
      parentThreadId: thread.id,
      partnerId: "claude-dev",
      runtime: "cli",
      prompt: "按确认的 12 万元标准报价生成 acme-quote-draft.md",
      cwd: workspaceDir,
      externalSessionId: null,
    });
    const draftPath = join(workspaceDir, "acme-quote-draft.md");
    writeFileSync(draftPath, "您好，附上 Q1 企业版标准报价（12 万元）及 3 周交付排期。\n", "utf8");
    const completedJob = await stack.repos.finishPartnerJob(
      draftJob.id,
      "completed",
      "已完成 Acme 报价草稿 acme-quote-draft.md",
      ["acme-quote-draft.md"],
    );
    const recordedArtifacts = await stack.artifactService.recordPartnerDeliverables(completedJob, goal.id);
    expect(recordedArtifacts).toHaveLength(1);
    expect(recordedArtifacts[0]?.status).toBe("produced");
    expect(recordedArtifacts[0]?.goalId).toBe(goal.id);

    const bossWakes: string[] = [];
    wakeBossForFinishedJob({ sendMessage: async (msg) => void bossWakes.push(msg.text) }, completedJob);
    wakeBossForFinishedJob({ sendMessage: async (msg) => void bossWakes.push(msg.text) }, completedJob);
    expect(bossWakes).toHaveLength(1);

    // Save Gmail draft (reversible -> passes safety evaluator silently without approval).
    const inflight = new Map<string, InflightApprovedCall>();
    const evalDeps = () => ({
      configStore: stack.configStore,
      repos: stack.repos,
      approvalService: stack.approvals,
      resolveThreadId: (id: string) => id,
      getAuthorizedWorkspaces: async () => [workspaceDir] as readonly string[],
      riskClassifiersFor: () => new Map(),
      resolvePartnerId: () => "boss",
      inflightByCallId: inflight,
    });
    const draftTool = stack.tools.get("gmail_draft_create")!;
    const draftPayload = {
      to: "buyer@acme.example",
      subject: "Re: Q1 报价与交付排期咨询",
      body: "您好，附上 Q1 企业版标准报价（12 万元）及 3 周交付排期。",
      threadId: "gthr-acme",
      replyToMessageId: "msg-client-001",
    };
    const draftGate = await evaluateSafetyToolCall(evalDeps(), {
      toolCallId: "tc-draft-1",
      toolName: "gmail_draft_create",
      input: draftPayload,
      cwd: workspaceDir,
      sessionId: thread.id,
      runKey: "run-1",
      annotations: draftTool.annotations,
    });
    expect(draftGate.allow).toBe(true);
    await draftTool.execute("tc-draft-1", draftPayload, undefined, undefined, {});
    expect(draftMailbox).toHaveLength(1);

    // ─── Phase 4: Outward `gmail_send` -> Deny (0 sends) -> Approve + dropped receipt (`unknown`) -> Restart -> Verify ───
    const sendTool = stack.tools.get("gmail_send")!;
    const sendPayload = {
      to: "buyer@acme.example",
      subject: "Re: Q1 报价与交付排期咨询",
      body: "您好，附上 Q1 企业版标准报价（12 万元）及 3 周交付排期。",
      threadId: "gthr-acme",
      replyToMessageId: "msg-client-001",
    };

    // 4a. User rejects -> 0 HTTP requests, 0 action_audit rows.
    const denyEval = evaluateSafetyToolCall(evalDeps(), {
      toolCallId: "tc-send-deny",
      toolName: "gmail_send",
      input: sendPayload,
      cwd: workspaceDir,
      sessionId: thread.id,
      runKey: "run-2",
      annotations: sendTool.annotations,
    });
    await new Promise((r) => setTimeout(r, 20));
    const pendingDeny = await stack.approvals.listPending(thread.id);
    expect(pendingDeny).toHaveLength(1);
    await stack.approvals.resolve(pendingDeny[0]!.id, "denied", "先确认价格");
    expect((await denyEval).allow).toBe(false);
    expect(sendHttpAttempts).toBe(0);
    expect(await stack.repos.listActionAudits(20)).toHaveLength(0);

    // 4b. User approves, transport delivers mail but drops response -> `SEND_UNKNOWN` -> audit becomes `unknown`.
    dropNextSendResponse = true;
    const approveEval = evaluateSafetyToolCall(evalDeps(), {
      toolCallId: "tc-send-drop",
      toolName: "gmail_send",
      input: sendPayload,
      cwd: workspaceDir,
      sessionId: thread.id,
      runKey: "run-3",
      annotations: sendTool.annotations,
    });
    await new Promise((r) => setTimeout(r, 20));
    const pendingApprove = await stack.approvals.listPending(thread.id);
    expect(pendingApprove).toHaveLength(1);
    await stack.approvals.resolve(pendingApprove[0]!.id, "approved");
    const approvedGate = await approveEval;
    expect(approvedGate.allow).toBe(true);
    expect(approvedGate.idempotencyKey).toBeTruthy();

    let sendErrText = "";
    try {
      await sendTool.execute("tc-send-drop", sendPayload, undefined, undefined, {});
    } catch (err) {
      sendErrText = err instanceof Error ? err.message : String(err);
    }
    expect(sendErrText).toContain("SEND_UNKNOWN");
    expect(sendHttpAttempts).toBe(1);
    expect(sentMailbox).toHaveLength(1);

    // Record the ambiguous failure through the host bridge (same path as `pi-ext-safety`).
    await stack.bridge.safety.finishApprovedToolCall({
      sessionId: thread.id,
      toolCallId: "tc-send-drop",
      toolName: "gmail_send",
      approvalId: approvedGate.approvalId!,
      idempotencyKey: approvedGate.idempotencyKey!,
      targetSummary: `${sendPayload.to} ${sendPayload.subject}`,
      isError: true,
      receiptPreview: sendErrText,
    });
    expect((await stack.repos.listActionAudits(10))[0]?.status).toBe("unknown");

    // 4c. Full restart #2: same runKey retries same unknown action -> blocked with explicit unknown-outcome reason;
    // user declines a fresh run -> still strictly 1 send!
    stack.close();
    stack = await bootStack({ homeDir, userDataDir, kek });
    await stack.approvals.reconcilePendingActionAuditsOnStartup();
    inflight.clear();

    const sameRunRetry = await evaluateSafetyToolCall(evalDeps(), {
      toolCallId: "tc-send-retry-same-run",
      toolName: "gmail_send",
      input: sendPayload,
      cwd: workspaceDir,
      sessionId: thread.id,
      runKey: "run-3",
      annotations: sendTool.annotations,
    });
    expect(sameRunRetry.allow).toBe(false);
    expect(sameRunRetry.reason).toContain("结果未知");
    expect(sendHttpAttempts).toBe(1);

    const newRunEval = evaluateSafetyToolCall(evalDeps(), {
      toolCallId: "tc-send-retry-new-run",
      toolName: "gmail_send",
      input: sendPayload,
      cwd: workspaceDir,
      sessionId: thread.id,
      runKey: "run-4",
      annotations: sendTool.annotations,
    });
    await new Promise((r) => setTimeout(r, 20));
    const retryPending = await stack.approvals.listPending(thread.id);
    expect(retryPending).toHaveLength(1);
    await stack.approvals.resolve(retryPending[0]!.id, "denied", "先核实已发送列表");
    expect((await newRunEval).allow).toBe(false);
    expect(sendHttpAttempts).toBe(1);

    // 4d. Verify sent mailbox via `gmail_verify_sent` -> confirmed delivered!
    const verifyTool = stack.tools.get("gmail_verify_sent")!;
    const verifyRes = JSON.parse(
      (
        await verifyTool.execute(
          "tc-verify-1",
          {
            to: "buyer@acme.example",
            subject: "Re: Q1 报价与交付排期咨询",
            bodyExcerpt: "您好，附上 Q1 企业版标准报价（12 万元）及 3 周交付排期。",
          },
          undefined,
          undefined,
          {},
        )
      ).content[0]!.text,
    ) as { verified: boolean; match?: { id: string } };
    expect(verifyRes.verified).toBe(true);
    expect(verifyRes.match?.id).toBe("sent-acme-1");

    // ─── Phase 5: Close out artifacts, task, inbox, goal -> bound rhythm auto-pauses & exposes status ───
    const createdRhythm = await stack.goalService.upsertRhythm({
      goalId: goal.id,
      partnerId: "boss",
      title: "Acme 报价次日巡检",
      cronExpr: "0 9 * * *",
      prompt: "检查 Acme 报价跟进状态，如已结案则仅记录无需外发。",
      enabled: true,
      nextRunAt: "2026-12-13T01:00:00.000Z",
      dedupeKey: "rhy-acme-followup",
    });

    await stack.artifactService.markStatus(recordedArtifacts[0]!.id, "verified");
    await stack.taskService.upsertTask({ id: task.id, status: "done", progressSummary: "已核验 sent-acme-1 送达" });
    await stack.repos.updateInboxStatus(clientItem.id, "processed", thread.id);
    await stack.goalService.upsertGoal({ id: goal.id, status: "achieved", stage: "已送达并结案" });

    // Closing the goal via `GoalService` automatically disables bound conversational rhythms.
    const pausedRhythm = await stack.repos.getRhythm(createdRhythm.id);
    expect(pausedRhythm?.enabled).toBe(false);
    expect(pausedRhythm?.nextRunAt).toBeNull();

    // Even if a rhythm is re-enabled later, `rhythmWake` exposes `状态：achieved` in its concise goal pointer.
    await stack.repos.upsertRhythm({
      ...pausedRhythm!,
      enabled: true,
      nextRunAt: "2026-12-13T01:00:00.000Z",
    });

    const wakePrompts: string[] = [];
    const wake = createRhythmWake({
      paths: stack.paths,
      repos: stack.repos,
      sessionHost: {
        isTurnRunning: () => false,
        sendMessage: async (msg) => {
          wakePrompts.push(msg.text);
        },
      },
    });
    const scheduler = new RhythmScheduler(stack.configStore, { notify: () => undefined }, stack.repos, wake);
    const fired = await scheduler.tick(new Date("2026-12-13T01:05:00.000Z"));
    await scheduler.whenIdle();

    expect(fired).toEqual([createdRhythm.id]);
    expect(wakePrompts).toHaveLength(1);
    expect(wakePrompts[0]).toContain("完成 Acme Q1 报价回复");
    expect(wakePrompts[0]).toContain("状态：achieved");
    expect(wakePrompts[0]).toContain("已送达并结案");

    // Final cross-surface assertions: storage, sent mailbox, and rhythm state all consistent.
    expect(sendHttpAttempts).toBe(1);
    expect(sentMailbox).toHaveLength(1);
    expect((await stack.repos.getInboxItem(clientItem.id))?.status).toBe("processed");
    expect((await stack.taskService.getTask(task.id))?.status).toBe("done");
    expect((await stack.artifactService.get(recordedArtifacts[0]!.id))?.status).toBe("verified");
    expect((await stack.repos.getGoal(goal.id))?.status).toBe("achieved");
    expect((await stack.repos.getRhythm(createdRhythm.id))?.lastStatus).toBe("completed");

    stack.close();
  });
});
