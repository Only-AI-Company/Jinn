import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { openJinnDatabase } from "../src/main/storage/database";
import { JinnRepositories } from "../src/main/storage/repositories";
import { createRunLifecycleObserver, RunLifecycleRepository } from "../src/main/storage/runLifecycleRepository";
import { UNATTENDED_NOTE } from "../src/main/safety/approvalNotes";
import { ArtifactRepository } from "../src/main/storage/artifactRepository";
import { ArtifactService } from "../src/main/domain/artifactService";
import { inspectThreadRun } from "../src/main/pi/threadInspect";
import { recoveryNotices } from "../src/main/lifecycle/startupRecovery";
import { createRunCostObserver } from "../src/main/safety/budgetGuard";
import { startModelTurn } from "../src/main/pi/turnRunner";
import type { AgentSession, AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import type { ThreadRecord } from "@shared/domain";

describe("Slice B — Run lifecycle state & Artifact registry", () => {
  it("finds execution history directly by task, run and thread rather than a global recent window",async()=>{
    const db=await openJinnDatabase(":memory:");
    try{
      const runs=new RunLifecycleRepository(db.client);
      const repos=new JinnRepositories(db.client);
      const start={threadId:"thr-cold",partnerId:"boss",triggerSource:"user" as const,modelId:"m",startContextTokens:0,taskId:"tsk-history"};
      const earlier=await runs.startRun(start);
      await db.client.execute({sql:"UPDATE run_telemetry SET created_at = '2026-01-01T00:00:00Z', status='completed' WHERE id=?",args:[earlier.id]});
      for(let i=0;i<101;i++)await runs.startRun({...start,threadId:"thr-unrelated",taskId:"tsk-unrelated"});
      await repos.upsertThread({id:"thr-cold",title:"旧任务对话",partnerId:"boss",goalId:null,workspacePath:null,workspacePaths:[],piSessionPath:"",state:"active",pinned:false,updatedAt:new Date().toISOString()});
      const all=await inspectThreadRun(repos,{taskId:"tsk-history"});
      expect(all).toContain(earlier.id);
      expect(all).not.toContain("tsk-unrelated");
      const exact=await inspectThreadRun(repos,{runId:earlier.id});
      expect(exact).toContain("completed");
      expect(exact).toContain("tsk-history");
      const thread=await inspectThreadRun(repos,{threadId:"thr-cold"});
      expect(thread).toContain(earlier.id);
    }finally{db.close();}
  });

  it("tracks running -> step update -> settled terminal status on run_telemetry", async () => {
    const db = await openJinnDatabase(":memory:");
    try {
      const lifecycle = new RunLifecycleRepository(db.client);
      const started = await lifecycle.startRun({
        threadId: "thr-1",
        partnerId: "boss",
        triggerSource: "user",
        modelId: "claude-sonnet-4",
        startContextTokens: 1200,
        turnId: "turn-1",
        goalId: "goal-1",
      });
      expect(started.status).toBe("running");
      expect(started.finishedAt).toBeNull();

      await lifecycle.updateStep(started.id, "调用 gmail_search");
      const mid = await lifecycle.getRun(started.id);
      expect(mid?.status).toBe("running");
      expect(mid?.lastStepSummary).toBe("调用 gmail_search");

      const finished = await lifecycle.finishRun(started.id, {
        threadId: "thr-1",
        partnerId: "boss",
        triggerSource: "user",
        modelId: "claude-sonnet-4",
        startContextTokens: 1200,
        totalInputTokens: 2000,
        totalOutputTokens: 400,
        toolCalls: 1,
        toolErrors: 0,
        errorBreakdownJson: "{}",
        status: "completed",
        durationMs: 3200,
        costUsd: 0.012345,
      });
      expect(finished?.status).toBe("completed");
      expect(finished?.finishedAt).not.toBeNull();
      expect(finished?.lastStepSummary).toBe("调用 gmail_search");
      expect(finished?.costUsd).toBeCloseTo(0.012345, 6);
    } finally {
      db.close();
    }
  });

  it("writes a step that was held back — parked, unanswered or turned down — as not done, not as failed, where a broken-off run says it stopped", async () => {
    const db = await openJinnDatabase(":memory:");
    try {
      const lifecycle = new RunLifecycleRepository(db.client);
      const observer = createRunLifecycleObserver(lifecycle, {
        threadId: "thr-parked",
        partnerId: "boss",
        triggerSource: "rhythm",
        modelId: "m1",
        startContextTokens: 0,
      });
      await observer.onStart!();
      const counters = {} as never;
      const step = (event: AgentSessionEvent): void => observer.onEvent!(event, counters, () => undefined);
      step({ type: "tool_execution_start", toolCallId: "c1", toolName: "bash", args: {} } as AgentSessionEvent);
      // The run is broken off right after a step nobody was there to approve. Until 2026-12-13 what it
      // left behind said "bash 失败", and the notice after a restart read "停在：bash 失败".
      // The result comes as Pi hands it back — `{ content, details }` — not as the bare list of blocks.
      // Until 2026-12-13 only the bare list was read here, so the record of every such run said "bash 失败".
      step({
        type: "tool_execution_end",
        toolCallId: "c1",
        toolName: "bash",
        isError: true,
        result: { content: [{ type: "text", text: `这次操作没有执行：${UNATTENDED_NOTE}` }], details: {} },
      } as AgentSessionEvent);
      const runId = async (): Promise<string> => {
        const rows = await db.client.execute("SELECT id FROM run_telemetry WHERE thread_id = 'thr-parked'");
        return String(rows.rows[0]!.id);
      };
      const stoppedAt = async (): Promise<string | null | undefined> => (await lifecycle.getRun(await runId()))?.lastStepSummary;
      // A record is read back by the model as much as by the person, so it names the one who decides.
      await vi.waitFor(async () => expect(await stoppedAt()).toBe("bash 等用户决定：这一步没有执行"));
      // A step that really failed is still written as one.
      step({
        type: "tool_execution_end",
        toolCallId: "c2",
        toolName: "bash",
        isError: true,
        result: { content: [{ type: "text", text: "命令以状态 1 退出" }], details: {} },
      } as AgentSessionEvent);
      await vi.waitFor(async () => expect(await stoppedAt()).toBe("bash 失败"));
      // A step that was not let through — a card nobody answered, or one the person turned down —
      // did not fail either. Until 2026-12-13 the record said "bash 失败" where the conversation says "未执行".
      for (const said of ["等待批准已经超时。没有任何外部改动。", "被打回了，修改意见是「先别推」。没有任何外部改动。"]) {
        step({
          type: "tool_execution_end",
          toolCallId: "c3",
          toolName: "bash",
          isError: true,
          result: { content: [{ type: "text", text: `这次操作没有执行：${said}` }], details: {} },
        } as AgentSessionEvent);
        await vi.waitFor(async () => expect(await stoppedAt()).toBe("bash 未执行"));
      }
    } finally {
      db.close();
    }
  });

  it("reconciles stale running rows as interrupted on startup and emits a recovery notice", async () => {
    const db = await openJinnDatabase(":memory:");
    try {
      const lifecycle = new RunLifecycleRepository(db.client);
      const crashed = await lifecycle.startRun({
        threadId: "thr-crash",
        partnerId: "boss",
        triggerSource: "rhythm",
        modelId: "gpt-5",
        startContextTokens: 800,
        rhythmId: "rhy-1",
      });
      await lifecycle.updateStep(crashed.id, "调用 mcp__browser__browser_navigate");

      const reconciled = await lifecycle.reconcileInterruptedRuns("进程异常退出");
      expect(reconciled).toHaveLength(1);
      expect(reconciled[0]?.status).toBe("interrupted");
      expect(reconciled[0]?.lastStepSummary).toBe("调用 mcp__browser__browser_navigate");
      expect(reconciled[0]?.finishedAt).not.toBeNull();

      // Idempotent on second boot
      expect(await lifecycle.reconcileInterruptedRuns("进程异常退出")).toHaveLength(0);

      const notices = recoveryNotices(
        { ok: true, count: 0 },
        { ok: true, count: 0 },
        { ok: true, count: reconciled.length },
      );
      expect(notices).toHaveLength(1);
      expect(notices[0]?.title).toContain("1 次运行上次异常中断");
    } finally {
      db.close();
    }
  });

  it("releases orphan running tasks with no telemetry run while sparing tasks with active partner jobs", async () => {
    const db = await openJinnDatabase(":memory:");
    try {
      let releasedNotified = 0;
      const lifecycle = new RunLifecycleRepository(db.client, () => { releasedNotified += 1; });
      const now = new Date().toISOString();
      await db.client.execute({
        sql: `INSERT INTO tasks (id, title, status, created_at, updated_at, partner_job_id)
              VALUES ('t-orphan', '孤儿任务', 'running', ?, ?, NULL),
                     ('t-with-job', '有活跃普通作业', 'running', ?, ?, 'job-live-plain'),
                     ('t-with-collab', '有活跃协作作业', 'running', ?, ?, NULL)`,
        args: [now, now, now, now, now, now],
      });
      await db.client.execute({
        sql: `INSERT INTO partner_jobs (id, parent_thread_id, partner_id, runtime, prompt, cwd, status, artifacts_json, created_at)
              VALUES ('job-live-plain', 'th-1', 'p-1', 'acp', 'p', '/tmp', 'running', '[]', ?),
                     ('job-live-collab', 'th-1', 'p-1', 'acp', 'p', '/tmp', 'queued', '[]', ?)`,
        args: [now, now],
      });
      await db.client.execute({
        sql: `INSERT INTO task_collaboration (task_id, revision, definition_version, phase, hold, roles_json, criteria_json, active_job_id, created_at, updated_at)
              VALUES ('t-with-collab', 1, 1, 'execute', 'none', '{}', '{"schemaVersion":1,"items":[]}', 'job-live-collab', ?, ?)`,
        args: [now, now],
      });

      const reconciled = await lifecycle.reconcileInterruptedRuns("进程异常退出");
      expect(reconciled).toHaveLength(0);
      expect(releasedNotified).toBe(1);

      const rows = await db.client.execute("SELECT id, status FROM tasks ORDER BY id");
      const statusById = Object.fromEntries(rows.rows.map((r) => [String(r.id), String(r.status)]));
      expect(statusById).toEqual({
        "t-orphan": "pending",
        "t-with-collab": "running",
        "t-with-job": "running",
      });
    } finally {
      db.close();
    }
  });

  it("records, filters, notifies, and updates status for artifacts across threads and goals", async () => {
    const db = await openJinnDatabase(":memory:");
    try {
      const service = new ArtifactService(new ArtifactRepository(db.client));
      const seen: string[] = [];
      service.onRecorded((artifact) => seen.push(artifact.id));

      const quote = await service.record({
        runId: "tel-1",
        threadId: "thr-a",
        goalId: "goal-sales",
        kind: "report",
        title: "Q4 B2B 报价方案.pdf",
        location: "/workspace/quotes/q4.pdf",
        mimeType: "application/pdf",
        sizeBytes: 42_000,
        producer: "boss",
        summary: "针对 3 家制造企业的年度报价",
      });
      const diff = await service.record({
        threadId: "thr-b",
        goalId: "goal-sales",
        partnerJobId: "job-9",
        kind: "code_diff",
        title: "落地页价格表更新",
        location: "/workspace/landing",
        producer: "partner:claude-dev",
      });

      expect(seen).toEqual([quote.id, diff.id]);
      expect((await service.list({ threadId: "thr-a" })).map((a) => a.id)).toEqual([quote.id]);
      expect((await service.list({ goalId: "goal-sales" })).map((a) => a.id).sort()).toEqual(
        [quote.id, diff.id].sort(),
      );

      const verified = await service.markStatus(quote.id, "verified");
      expect(verified?.status).toBe("verified");
      expect((await service.list({ status: "verified" })).map((a) => a.id)).toEqual([quote.id]);
    } finally {
      db.close();
    }
  });

  it("composes budget + lifecycle TurnObservers cleanly and excludes running rows from telemetry summary denominators", async () => {
    const db = await openJinnDatabase(":memory:");
    try {
      const repos = new JinnRepositories(db.client);
      const lifecycle = new RunLifecycleRepository(db.client);

      // 1. Direct recordRunTelemetry persists new columns (costUsd, turnId, lastStepSummary)
      const direct = await repos.recordRunTelemetry({
        threadId: "thr-direct",
        partnerId: "boss",
        triggerSource: "user",
        modelId: "m1",
        startContextTokens: 500,
        totalInputTokens: 1000,
        totalOutputTokens: 200,
        toolCalls: 1,
        toolErrors: 0,
        errorBreakdownJson: "{}",
        status: "completed",
        durationMs: 250,
        turnId: "turn-direct",
        costUsd: 0.0042,
        lastStepSummary: "read 已完成",
      });
      expect((await lifecycle.getRun(direct.id))?.costUsd).toBeCloseTo(0.0042, 6);

      // 2. An in-flight running row must not inflate totalRuns in getTelemetrySummary
      await lifecycle.startRun({
        threadId: "thr-inflight",
        partnerId: "boss",
        triggerSource: "rhythm",
        modelId: "m1",
        startContextTokens: 400,
      });
      const summaryBefore = await repos.getTelemetrySummary();
      expect(summaryBefore.totalRuns).toBe(1);

      // 3. Composed observers on startModelTurn: budget patches costUsd -> lifecycle settles row -> fallback recordTelemetry skipped
      const listeners = new Set<(event: AgentSessionEvent) => void>();
      const fakeSession = {
        sessionId: "sess-obs",
        sessionFile: undefined,
        subscribe(fn: (event: AgentSessionEvent) => void) {
          listeners.add(fn);
          return () => listeners.delete(fn);
        },
        clearQueue: () => ({ steering: [] }),
        abort: async () => undefined,
        prompt: async () => {
          for (const fn of listeners) fn({ type: "agent_start" } as AgentSessionEvent);
          for (const fn of listeners) {
            fn({ type: "tool_execution_start", toolCallId: "tc1", toolName: "read", args: {} } as AgentSessionEvent);
            fn({ type: "tool_execution_end", toolCallId: "tc1", toolName: "read", isError: false, result: "ok" } as AgentSessionEvent);
            fn({
              type: "message_end",
              message: { role: "assistant", usage: { input: 1000, output: 500 }, stopReason: "stop" },
            } as unknown as AgentSessionEvent);
          }
        },
      } as unknown as AgentSession;

      const thread: ThreadRecord = {
        id: "thr-composed",
        title: "组合测试",
        partnerId: "boss",
        goalId: "goal-1",
        workspacePath: null,
        workspacePaths: [],
        piSessionPath: "",
        state: "active",
        pinned: false,
        updatedAt: new Date().toISOString(),
      };

      let fallbackCalled = false;
      const turn = startModelTurn(
        {
          thread,
          session: fakeSession,
          turnId: "turn-composed",
          modelId: "m1",
          triggerSource: "user",
          startContextTokens: 600,
          observers: [
            createRunCostObserver({ pricing: { input: 1, output: 2 } }),
            createRunLifecycleObserver(lifecycle, {
              threadId: thread.id,
              partnerId: thread.partnerId,
              triggerSource: "user",
              modelId: "m1",
              startContextTokens: 600,
              turnId: "turn-composed",
              goalId: thread.goalId,
            }),
          ],
          emit: () => undefined,
          settle: async () => undefined,
          onSessionFileChanged: async () => undefined,
          abandon: async () => undefined,
          markUntrusted: () => undefined,
          recordTelemetry: async () => {
            fallbackCalled = true;
          },
        },
        { text: "hello" },
      );

      const outcome = await turn.outcome;
      expect(outcome.status).toBe("completed");
      expect(fallbackCalled).toBe(false);

      const summaryAfter = await repos.getTelemetrySummary();
      expect(summaryAfter.totalRuns).toBe(2);
      const settled = summaryAfter.recentRuns.find((r) => r.turnId === "turn-composed");
      expect(settled?.status).toBe("completed");
      expect(settled?.costUsd).toBeCloseTo(0.002, 6);
      expect(settled?.lastStepSummary).toBe("read 已完成");
    } finally {
      db.close();
    }
  });

  it("records partner delivered files as produced artifacts (deduplicated, empty-file aware, separate from acceptance) (18)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "jinn-partner-artifacts-"));
    const db = await openJinnDatabase(":memory:");
    try {
      writeFileSync(join(dir, "deliverable.md"), "# 方案\n内容", "utf8");
      writeFileSync(join(dir, "empty.txt"), "", "utf8");
      const service = new ArtifactService(new ArtifactRepository(db.client));
      const job = {
        id: "job-art-1",
        parentThreadId: "thr-art",
        partnerId: "claude-dev",
        runtime: "cli" as const,
        prompt: "生成方案",
        cwd: dir,
        externalSessionId: null,
        status: "completed" as const,
        resultSummary: "完成",
        artifacts: ["deliverable.md", "empty.txt", "missing.txt"],
        tokenUsageJson: null,
        createdAt: "2026-12-12T00:00:00Z",
        finishedAt: "2026-12-12T00:01:00Z",
      };

      const first = await service.recordPartnerDeliverables(job, "goal-art");
      expect(first).toHaveLength(3);
      expect(first.every((a) => a.status === "produced" && a.goalId === "goal-art")).toBe(true);
      expect(first.find((a) => a.title === "empty.txt")?.summary).toContain("0 字节");
      expect(first.find((a) => a.title === "missing.txt")?.summary).toContain("不存在");

      // Re-running with same job ID deduplicates cleanly.
      expect(await service.recordPartnerDeliverables(job, "goal-art")).toEqual([]);
      // Cancelled job never records deliverables.
      expect(await service.recordPartnerDeliverables({ ...job, id: "job-art-cancel", status: "cancelled" }, "goal-art")).toEqual([]);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
