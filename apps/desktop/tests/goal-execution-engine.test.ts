import { afterEach, describe, expect, it } from "vitest";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openJinnDatabase } from "../src/main/storage/database";
import { JinnRepositories } from "../src/main/storage/repositories";
import { GoalService } from "../src/main/domain/goalService";
import { DomainChanges } from "../src/main/domain/domainChanges";
import { classifyGoalRunOutcome } from "../src/main/scheduler/goalRunOutcome";
import { formatGoalContextSection } from "../../../packages/pi-ext-memory/src/taskTool";
import { rhythmBridge } from "../src/main/pi/rhythmBridge";
import type { GoalRecord, ThreadRecord } from "../src/shared/domain";
import type { AgentSession, AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { startModelTurn } from "../src/main/pi/turnRunner";
import { TurnEvents } from "../src/main/pi/turnEvents";
import { LATEST_VERSION } from "../src/main/storage/migrations";
import { createRhythmWake } from "../src/main/scheduler/rhythmWake";
import { resolveJinnPaths } from "../src/main/storage/paths";
import type { ChatStreamEvent } from "../src/shared/chatStream";
import memoryExtension from "../../../packages/pi-ext-memory/src/index";
import { setJinnHostBridge, type JinnHostBridge } from "../src/shared/hostBridge";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";

const opened: Array<Awaited<ReturnType<typeof openJinnDatabase>>> = [];
async function fixture(): Promise<{ db: Awaited<ReturnType<typeof openJinnDatabase>>; repos: JinnRepositories; goals: GoalService }> {
  const db = await openJinnDatabase(":memory:");
  opened.push(db);
  const repos = new JinnRepositories(db.client);
  return { db, repos, goals: new GoalService(repos, new DomainChanges()) };
}
afterEach(() => { for (const db of opened.splice(0)) db.close(); });

async function makeGoal(goals: GoalService, id: string): Promise<GoalRecord> {
  return goals.upsertGoal({ id, title: "目标", objective: "达成结果", successCriteria: "可核查", boundaries: "保持授权边界", threadId: `thread-${id}` }, "owner");
}

const lane = {
  id: "lane-a", title: "路径 A", hypothesis: "该路径可行", status: "active" as const,
  expectedTimeToSignal: "两天", nextCommit: "验证首个里程碑", updatedAt: "2026-12-28T00:00:00Z",
};

function toolEvent(type: "tool_execution_start" | "tool_execution_end", toolCallId: string, args: Record<string, unknown>, isError = false): AgentSessionEvent {
  return type === "tool_execution_start"
    ? { type, toolCallId, toolName: "write", args } as AgentSessionEvent
    : { type, toolCallId, toolName: "write", args, isError, result: "ok" } as AgentSessionEvent;
}

describe("durable goal execution state", () => {
  it("migrates, round-trips working state, preserves charter fields, and tolerates corrupted JSON", async () => {
    const { db, repos, goals } = await fixture();
    expect(LATEST_VERSION).toBe(28);
    expect((await db.client.execute("PRAGMA table_info(goals)")).rows.some((row) => row.name === "working_state_json")).toBe(true);
    const goal = await makeGoal(goals, "goal-state");
    const state = await goals.updateGoalWorkingState(goal.id, { lanes: [lane] });
    expect(state.workingState?.lanes).toHaveLength(1);
    expect(state).toMatchObject({ title: goal.title, objective: goal.objective, successCriteria: goal.successCriteria, boundaries: goal.boundaries });
    expect((await repos.getGoal(goal.id))?.workingState?.lanes[0]?.id).toBe("lane-a");
    await db.client.execute({ sql: "UPDATE goals SET working_state_json = ? WHERE id = ?", args: ["{broken", goal.id] });
    expect((await repos.getGoal(goal.id))?.workingState).toBeNull();
  });

  it("round-trips deferred lanes and keeps them out of active sprint context and outcome checks", async () => {
    const { repos, goals } = await fixture();
    const goal = await makeGoal(goals, "goal-deferred");
    await goals.updateGoalWorkingState(goal.id, {
      lanes: [{ ...lane, status: "deferred" }],
      blockers: [{ id: "block-deferred", summary: "等待外部信号", ownerAction: "等待信号后恢复", severity: "hard_stop", raisedAt: new Date().toISOString() }],
    });
    expect((await repos.getGoal(goal.id))?.workingState?.lanes[0]?.status).toBe("deferred");
    const context = formatGoalContextSection({ goal: (await repos.getGoal(goal.id))!, openTasks: [] });
    expect(context).toContain("延后泳道 [lane-a] 路径 A（非当前截止期冲刺）");
    expect(context).not.toContain("工作泳道 路径 A");
    const outcome = await classifyGoalRunOutcome({
      goalId: goal.id, threadId: goal.threadId!, startedAtIso: new Date(Date.now() - 60_000).toISOString(),
      counters: { deferredToolCalls: 0, writtenDeliverables: 0 }, repos, isPartnerWritable: () => false,
    });
    expect(outcome.verdict).toBe("blocker_escalated");
  });

  it("counts successful durable writes before artifacts flush and ignores OS temp writes", async () => {
    const events = new TurnEvents("thread-write", () => undefined);
    events.handle(toolEvent("tool_execution_start", "write-durable", { path: "/workspace/deliverable.md" }));
    events.handle(toolEvent("tool_execution_end", "write-durable", { path: "/workspace/deliverable.md" }));
    events.handle(toolEvent("tool_execution_start", "write-temp", { path: "/tmp/scratch.md" }));
    events.handle(toolEvent("tool_execution_end", "write-temp", { path: "/tmp/scratch.md" }));
    expect(events.counters.writtenDeliverables).toBe(1);

    const { repos, goals } = await fixture();
    const goal = await makeGoal(goals, "goal-in-turn-artifact");
    const outcome = await classifyGoalRunOutcome({
      goalId: goal.id, threadId: goal.threadId!, startedAtIso: new Date(Date.now() - 60_000).toISOString(),
      counters: events.counters, repos, isPartnerWritable: () => false,
    });
    expect(outcome.verdict).toBe("deliverable_built");
  });

  it("injects bounded active, falsified, blocker, and consecutive stall context", () => {
    const goal: GoalRecord = {
      id: "goal-context", title: "Context", objective: "Outcome", successCriteria: "Evidence", boundaries: "Limits",
      stage: "", status: "active", workspacePath: null, threadId: "thread-context", assets: [], updatedAt: "2026-12-28T00:00:00Z",
      workingState: {
        schemaVersion: 1, lanes: [lane, { ...lane, id: "lane-dead", title: "旧路径", status: "falsified", falsifiedReason: "证据不支持" }],
        blockers: [{ id: "block-1", summary: "缺少输入", ownerAction: "提供必要资料", severity: "hard_stop", raisedAt: "2026-12-28T00:00:00Z" }],
        lastRunOutcome: { runId: "run-a", at: "2026-12-28T00:00:00Z", verdict: "no_progress", summary: "只读检查" },
        consecutiveNoProgressRuns: 2, updatedAt: "2026-12-28T00:00:00Z",
      },
    };
    const text = formatGoalContextSection({ goal, openTasks: [] });
    expect(text).toContain("验证首个里程碑");
    expect(text).toContain("已证伪泳道 [lane-dead] 旧路径");
    expect(text).toContain("硬阻塞 [block-1] 缺少输入");
    expect(text).toContain("证据不支持");
    expect(text).toContain("缺少输入");
    expect(text).toContain("连续 2 次运行未产生可核查进展");
  });

  it("adds deadline urgency only for near deadlines with unmet measurable progress and initializes empty work state", () => {
    const base: GoalRecord = {
      id: "goal-deadline", title: "Deadline", objective: "Outcome", successCriteria: "Evidence", boundaries: "Limits",
      stage: "", status: "active", workspacePath: null, threadId: "thread-deadline", assets: [], updatedAt: "2026-12-28T00:00:00Z",
    };
    const progress = {
      spec: { kind: "number" as const, current: 2, target: 10, unit: "items" }, deadline: "2026-12-30",
      updatedAt: "2026-12-28T00:00:00Z", updatedBy: "owner" as const,
    };
    const urgent = formatGoalContextSection({ goal: { ...base, progress }, openTasks: [] }, new Date("2026-12-28T12:00:00Z"));
    expect(urgent).toContain("截止期紧迫：距截止仅剩 2 天");
    expect(urgent).toContain("工作态初始化");
    expect(formatGoalContextSection({ goal: { ...base, progress: { ...progress, deadline: "2027-01-15" } }, openTasks: [] }, new Date("2026-12-28T12:00:00Z"))).not.toContain("截止期紧迫");
    expect(formatGoalContextSection({ goal: { ...base, progress: { ...progress, spec: { ...progress.spec, current: 10 } } }, openTasks: [] }, new Date("2026-12-28T12:00:00Z"))).not.toContain("截止期紧迫");
  });

  it("warns on active lanes whose valid signal time is after the UTC deadline day", () => {
    const goal: GoalRecord = {
      id: "goal-lane-deadline", title: "Deadline", objective: "Outcome", successCriteria: "Evidence", boundaries: "Limits",
      stage: "", status: "active", workspacePath: null, threadId: "thread-lane-deadline", assets: [], updatedAt: "2026-12-28T00:00:00Z",
      progress: { spec: { kind: "number", current: 2, target: 10, unit: "items" }, deadline: "2026-12-30", updatedAt: "2026-12-28T00:00:00Z", updatedBy: "owner" },
      workingState: { schemaVersion: 1, lanes: [{ ...lane, expectedTimeToSignal: "2026-12-31T00:00:00Z" }], blockers: [], consecutiveNoProgressRuns: 0, updatedAt: "2026-12-28T00:00:00Z" },
    };
    const context = formatGoalContextSection({ goal, openTasks: [] }, new Date("2026-12-28T12:00:00Z"));
    expect(context).toContain("工作泳道 [lane-a] 路径 A（active）：该路径可行；信号时间：2026-12-31T00:00:00Z（⚠️ 预计信号晚于目标截止日，应转为 deferred 并释放冲刺名额）");
    expect(formatGoalContextSection({ goal: { ...goal, workingState: { ...goal.workingState!, lanes: [{ ...lane, expectedTimeToSignal: "2026-12-30T23:59:59.999Z" }] } }, openTasks: [] }, new Date("2026-12-28T12:00:00Z"))).not.toContain("⚠️");
  });

  it("reminds about a sprint gap only when no remaining lane is active within the deadline window", () => {
    const goal: GoalRecord = {
      id: "goal-sprint-gap", title: "Deadline", objective: "Outcome", successCriteria: "Evidence", boundaries: "Limits",
      stage: "", status: "active", workspacePath: null, threadId: "thread-sprint-gap", assets: [], updatedAt: "2026-12-28T00:00:00Z",
      progress: { spec: { kind: "number", current: 2, target: 10, unit: "items" }, deadline: "2026-12-30", updatedAt: "2026-12-28T00:00:00Z", updatedBy: "owner" },
      workingState: { schemaVersion: 1, lanes: [
        { ...lane, status: "waiting_owner", expectedTimeToSignal: "2026-12-29T00:00:00Z" },
        { ...lane, id: "lane-late", title: "路径 B", expectedTimeToSignal: "2026-12-31T00:00:00Z" },
        { ...lane, id: "lane-deferred", title: "路径 C", status: "deferred" },
      ], blockers: [], consecutiveNoProgressRuns: 0, updatedAt: "2026-12-28T00:00:00Z" },
    };
    const now = new Date("2026-12-28T12:00:00Z");
    expect(formatGoalContextSection({ goal, openTasks: [] }, now)).toContain("- 冲刺空窗提醒：当前截止期内无正在推进的自主 active 泳道");
    const activeInWindow = { ...goal, workingState: { ...goal.workingState!, lanes: [...goal.workingState!.lanes, { ...lane, id: "lane-open", expectedTimeToSignal: "2026-12-30T23:59:59.999Z" }] } };
    expect(formatGoalContextSection({ goal: activeInWindow, openTasks: [] }, now)).not.toContain("冲刺空窗提醒");
  });

  it("increments consecutive no-progress outcomes and resets the count on substantive progress", async () => {
    const { goals } = await fixture();
    const goal = await makeGoal(goals, "goal-streak");
    await goals.recordGoalRunOutcome(goal.id, { runId: "run-1", at: "2026-12-28T00:00:00Z", verdict: "no_progress", summary: "No durable result" });
    const second = await goals.recordGoalRunOutcome(goal.id, { runId: "run-2", at: "2026-12-28T00:01:00Z", verdict: "no_progress", summary: "No durable result" });
    expect(second.workingState?.consecutiveNoProgressRuns).toBe(2);
    const recovered = await goals.recordGoalRunOutcome(goal.id, { runId: "run-3", at: "2026-12-28T00:02:00Z", verdict: "deliverable_built", summary: "Artifact registered" });
    expect(recovered.workingState?.consecutiveNoProgressRuns).toBe(0);
  });

  it("settles a completed goal wake as no_progress and persists its run outcome", async () => {
    const { repos, goals } = await fixture();
    const goal = await makeGoal(goals, "goal-wake");
    let sawProgressGate = false;
    const wake = createRhythmWake({
      paths: resolveJinnPaths({ homeDir: tmpdir(), userDataDir: join(tmpdir(), "jinn-goal-wake-test") }),
      repos,
      goalService: goals,
      sessionHost: {
        isTurnRunning: () => false,
        sendMessage: async () => undefined,
        acceptMessage: async (input) => {
          sawProgressGate = input.goalId === goal.id && input.checkGoalProgress !== undefined;
          return { kind: "started", outcome: Promise.resolve({ status: "completed", summary: "Only read-only review" }) };
        },
      },
    });
    const result = await wake({
      id: "rhythm-wake", goalId: goal.id, partnerId: "boss", title: "Continue", cronExpr: "0 9 * * *", prompt: "",
      enabled: true, lastRunAt: null, nextRunAt: null, consecutiveFailures: 0, lastError: null, dedupeKey: "rhythm-wake", sessionMode: "dedicated",
    });
    expect(sawProgressGate).toBe(true);
    expect(result).toMatchObject({ noProgress: true, warning: expect.stringContaining("未产生实质推进") });
    expect((await repos.getGoal(goal.id))?.workingState).toMatchObject({ consecutiveNoProgressRuns: 1, lastRunOutcome: { verdict: "no_progress" } });
  });

  it("classifies and records an empty no-progress rhythm outcome", async () => {
    const { repos, goals } = await fixture();
    const goal = await makeGoal(goals, "goal-empty-wake");
    const wake = createRhythmWake({
      paths: resolveJinnPaths({ homeDir: tmpdir(), userDataDir: join(tmpdir(), "jinn-goal-empty-wake-test") }),
      repos, goalService: goals,
      sessionHost: {
        isTurnRunning: () => false, sendMessage: async () => undefined,
        acceptMessage: async () => ({ kind: "started", outcome: Promise.resolve({ status: "completed" }) }),
      },
    });
    const result = await wake({
      id: "rhythm-empty", goalId: goal.id, partnerId: "boss", title: "Continue", cronExpr: "0 9 * * *", prompt: "",
      enabled: true, lastRunAt: null, nextRunAt: null, consecutiveFailures: 0, lastError: null, dedupeKey: "rhythm-empty", sessionMode: "dedicated",
    });
    expect(result).toMatchObject({ noProgress: true });
    expect((await repos.getGoal(goal.id))?.workingState?.lastRunOutcome?.verdict).toBe("no_progress");
  });

  it("classifies all five outcomes and excludes read-only partner work", async () => {
    const { db, repos, goals } = await fixture();
    const startedAtIso = new Date(Date.now() - 60_000).toISOString();
    const check = (goalId: string, deferredToolCalls = 0, writable = false) => classifyGoalRunOutcome({
      goalId, threadId: `thread-${goalId}`, startedAtIso, counters: { deferredToolCalls }, repos,
      isPartnerWritable: () => writable,
    });
    await makeGoal(goals, "goal-none");
    expect((await check("goal-none")).verdict).toBe("no_progress");

    await makeGoal(goals, "goal-world");
    await repos.recordActionAudit({ idempotencyKey: "audit-world", approvalId: null, threadId: "thread-goal-world", toolName: "outbound", targetSummary: "target", status: "committed", externalReceiptJson: "{}" });
    expect((await check("goal-world")).verdict).toBe("world_changed");

    await makeGoal(goals, "goal-proposal");
    expect((await check("goal-proposal", 1)).verdict).toBe("proposal_queued");
    await repos.proposals.insert({
      threadId: "thread-goal-proposal", partnerId: "boss", goalId: "goal-proposal", rhythmId: null,
      toolName: "outbound", actionSummary: "proposal", payloadJson: "{}", inputDigest: "digest-proposal", rawInputJson: "{}",
    });
    expect((await check("goal-proposal")).verdict).toBe("proposal_queued");

    await makeGoal(goals, "goal-artifact-row");
    await db.client.execute({
      sql: "INSERT INTO artifacts (id, run_id, thread_id, goal_id, partner_job_id, kind, title, location, mime_type, size_bytes, producer, status, summary, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      args: ["artifact-row", "run-artifact", "thread-goal-artifact-row", "goal-artifact-row", null, "report", "Deliverable", "artifact:deliverable", null, 20, "agent", "produced", "registered", new Date().toISOString()],
    });
    expect((await check("goal-artifact-row")).verdict).toBe("deliverable_built");

    await makeGoal(goals, "goal-artifact");
    await repos.createPartnerJob({ parentThreadId: "thread-goal-artifact", partnerId: "partner-read", runtime: "test", prompt: "work", cwd: "/tmp", externalSessionId: null, initialStatus: "running" });
    const jobs = await repos.listPartnerJobs("thread-goal-artifact");
    const job = jobs[0];
    if (!job) throw new Error("expected partner job");
    await repos.finishPartnerJob(job.id, "completed", "done");
    expect((await check("goal-artifact", 0, false)).verdict).toBe("no_progress");
    expect((await check("goal-artifact", 0, true)).verdict).toBe("deliverable_built");

    for (const status of ["failed", "cancelled"] as const) {
      const failedGoalId = `goal-job-${status}`;
      await makeGoal(goals, failedGoalId);
      const failedJob = await repos.createPartnerJob({ parentThreadId: `thread-${failedGoalId}`, partnerId: "partner-write", runtime: "test", prompt: "work", cwd: "/tmp", externalSessionId: null, initialStatus: "running" });
      await repos.finishPartnerJob(failedJob.id, status, status);
      expect((await classifyGoalRunOutcome({
        goalId: failedGoalId, threadId: `thread-${failedGoalId}`, startedAtIso: new Date(Date.now() - 60_000).toISOString(),
        counters: { deferredToolCalls: 0 }, repos, isPartnerWritable: () => true,
      })).verdict).toBe("no_progress");
    }

    await makeGoal(goals, "goal-blocked");
    const raisedAt = new Date().toISOString();
    await goals.updateGoalWorkingState("goal-blocked", { lanes: [{ ...lane, status: "waiting_owner" }], blockers: [{ id: "block-hard", summary: "Blocked", ownerAction: "Resolve input", severity: "hard_stop", raisedAt }] });
    expect((await check("goal-blocked")).verdict).toBe("blocker_escalated");

    await makeGoal(goals, "goal-partial-block");
    await goals.updateGoalWorkingState("goal-partial-block", { lanes: [lane], blockers: [{ id: "block-hard-active", summary: "Blocked path", ownerAction: "Resolve input", severity: "hard_stop", raisedAt: new Date().toISOString() }] });
    const partialBlock = await check("goal-partial-block");
    expect(partialBlock.verdict).toBe("no_progress");
    expect(partialBlock.reasons.join(" ")).toContain("仍有 1 条未受阻的 active 泳道");
  });

  it("limits agent one-shot schedules per goal and enforces minimum spacing", async () => {
    const { repos, goals } = await fixture();
    await makeGoal(goals, "goal-schedule");
    const future = new Date(Date.now() + 60 * 60_000).toISOString();
    const bridge = rhythmBridge(goals, repos, undefined, () => true, () => true);
    await expect(bridge.upsert({ goalId: "goal-schedule", partnerId: "boss", title: "Too soon", runOnce: true, runAt: new Date(Date.now() + 60_000).toISOString(), enabled: true }, "session-agent")).rejects.toThrow("10 分钟");
    await goals.upsertRhythm({ goalId: "goal-schedule", partnerId: "boss", title: "A", runOnce: true, runAt: future, enabled: true });
    await goals.upsertRhythm({ goalId: "goal-schedule", partnerId: "boss", title: "B", runOnce: true, runAt: future, enabled: true });
    await expect(bridge.upsert({ goalId: "goal-schedule", partnerId: "boss", title: "C", runOnce: true, runAt: future, enabled: true }, "session-agent")).rejects.toThrow("已有 2 条");
    await makeGoal(goals, "goal-schedule-race");
    const raced = await Promise.allSettled(["D", "E", "F"].map((title) => bridge.upsert({
      goalId: "goal-schedule-race", partnerId: "boss", title, runOnce: true, runAt: future, enabled: true,
    }, "session-agent")));
    expect(raced.filter((result) => result.status === "fulfilled")).toHaveLength(2);
    expect(raced.filter((result) => result.status === "rejected")).toHaveLength(1);
  });

  it("continues a no-progress turn exactly once and records the initial gate verdict", async () => {
    let listener: ((event: AgentSessionEvent) => void) | undefined;
    let prompts = 0;
    const hidden: string[] = [];
    let customMessages = 0;
    const continuationTexts: string[] = [];
    const session = {
      sessionId: "session-gate",
      sessionManager: { appendCustomMessageEntry: (type: string) => hidden.push(type) },
      extensionRunner: { hasHandlers: () => false },
      subscribe: (handler: (event: AgentSessionEvent) => void) => { listener = handler; return () => { listener = undefined; }; },
      prompt: async () => {
        prompts += 1;
        listener?.({ type: "agent_start" } as AgentSessionEvent);
        listener?.({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "已查看。" }] } } as AgentSessionEvent);
      },
      sendCustomMessage: async (message: { customType: string; content?: readonly { type: string; text?: string }[] }) => {
        customMessages += 1;
        hidden.push(message.customType);
        continuationTexts.push(message.content?.map((item) => item.text ?? "").join(" ") ?? "");
        listener?.({ type: "agent_start" } as AgentSessionEvent);
        listener?.({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "已创建交付物。" }] } } as AgentSessionEvent);
      },
      abort: async () => undefined,
      clearQueue: () => ({ steering: [], followUp: [] }),
      dispose: () => undefined,
    } as unknown as AgentSession;
    const events: ChatStreamEvent[] = [];
    let gateCalls = 0;
    const turn = startModelTurn({
      thread: { id: "thread-gate", partnerId: "boss" } as unknown as ThreadRecord,
      session, turnId: "turn-gate", modelId: "model", triggerSource: "rhythm", startContextTokens: 0,
      emit: (event) => events.push(event), settle: async () => undefined, onSessionFileChanged: async () => undefined,
      markUntrusted: () => undefined, abandon: () => undefined, recordTelemetry: async () => undefined,
      checkGoalProgress: async () => { gateCalls += 1; return { verdict: gateCalls === 1 ? "no_progress" : "deliverable_built", reasons: ["checked"] }; },
    }, { text: "推进工作" });
    const outcome = await turn.outcome;
    expect(prompts).toBe(1);
    expect({ customMessages, gateCalls, outcome }).toMatchObject({ customMessages: 1, gateCalls: 2, outcome: { status: "completed" } });
    expect(gateCalls).toBe(2);
    expect(hidden).toEqual(["jinn_goal_outcome_gate"]);
    expect(continuationTexts[0]).toContain("checked");
    expect(outcome.goalOutcomeVerdict).toBe("deliverable_built");
    expect(events.filter((event) => event.type === "turn_end")).toHaveLength(1);
  });

  it("uses the goal outcome gate after a recoverable stream interruption continuation", async () => {
    let listener: ((event: AgentSessionEvent) => void) | undefined;
    let promptCalls = 0;
    const customTypes: string[] = [];
    const session = {
      sessionId: "session-recovery-gate",
      sessionManager: { appendCustomMessageEntry: () => undefined, getBranch: () => [] },
      extensionRunner: { hasHandlers: () => false },
      subscribe: (handler: (event: AgentSessionEvent) => void) => { listener = handler; return () => { listener = undefined; }; },
      prompt: async () => {
        promptCalls += 1;
        if (promptCalls === 1) throw new Error("stream interrupted");
        listener?.({ type: "agent_start" } as AgentSessionEvent);
        listener?.({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "已检查。" }] } } as AgentSessionEvent);
      },
      sendCustomMessage: async (message: { customType: string }) => {
        customTypes.push(message.customType);
        listener?.({ type: "agent_start" } as AgentSessionEvent);
        listener?.({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "已检查。" }] } } as AgentSessionEvent);
      },
      abort: async () => undefined,
      clearQueue: () => ({ steering: [], followUp: [] }),
      dispose: () => undefined,
    } as unknown as AgentSession;
    let gateCalls = 0;
    const turn = startModelTurn({
      thread: { id: "thread-recovery-gate", partnerId: "boss" } as unknown as ThreadRecord,
      session, turnId: "turn-recovery-gate", modelId: "model", triggerSource: "rhythm", startContextTokens: 0,
      emit: () => undefined, settle: async () => undefined, onSessionFileChanged: async () => undefined,
      markUntrusted: () => undefined, abandon: () => undefined, recordTelemetry: async () => undefined,
      modelRecovery: { tier: "reasoning", allowQualityDowngrade: true, maxSwitches: 0, fallbackCandidates: [], requiresImage: false, nextFallback: () => null },
      checkGoalProgress: async () => ({ verdict: ++gateCalls === 1 ? "no_progress" : "deliverable_built", reasons: ["checked"] }),
    }, { text: "推进工作" });
    const result = await turn.outcome;
    expect(result).toMatchObject({ status: "completed", goalOutcomeVerdict: "deliverable_built" });
    expect(customTypes).toEqual(["jinn_model_fallback", "jinn_goal_outcome_gate"]);
    expect(promptCalls).toBe(1);
  });

  it("accepts goal working lanes and blockers without timestamps through goal_manage", async () => {
    const { goals } = await fixture();
    const goal = await makeGoal(goals, "goal-optional-times");
    const tools = new Map<string, ToolDefinition>();
    const pi = { registerTool: (tool: ToolDefinition) => tools.set(tool.name, tool), on: () => undefined } as unknown as ExtensionAPI;
    const bridge = { goals: { updateWorkingState: (id: string, patch: Parameters<GoalService["updateGoalWorkingState"]>[1]) => goals.updateGoalWorkingState(id, patch) } } as unknown as JinnHostBridge;
    setJinnHostBridge(bridge, () => ({ extensionId: "pi-ext-memory", facets: ["goals"] }));
    memoryExtension(pi);
    const tool = tools.get("goal_manage");
    if (!tool) throw new Error("goal_manage was not registered");
    const result = await tool.execute("optional-times", {
      action: "update_state", id: goal.id,
      state: {
        lanes: [{ id: "lane", title: "Lane", hypothesis: "Works", status: "active" }],
        blockers: [{ id: "block", summary: "Need input", ownerAction: "Provide input", severity: "hard_stop" }],
      },
    }, new AbortController().signal, undefined, { sessionManager: { getSessionId: () => "thread-optional-times" } } as never);
    expect(result.details).toMatchObject({ ok: true });
    expect((await goals.getGoal(goal.id))?.workingState?.lanes[0]?.updatedAt).toBeTruthy();
    expect((await goals.getGoal(goal.id))?.workingState?.blockers[0]?.raisedAt).toBeTruthy();
    setJinnHostBridge(null);
  });

  it("preserves an unchanged hard-stop timestamp so it does not re-escalate", async () => {
    const { goals, repos } = await fixture();
    const goal = await makeGoal(goals, "goal-stale-blocker");
    const oldRaisedAt = "2026-12-27T00:00:00.000Z";
    await goals.updateGoalWorkingState(goal.id, { blockers: [{ id: "block", summary: "Waiting", ownerAction: "Supply input", severity: "hard_stop", raisedAt: oldRaisedAt }] });
    const first = await goals.getGoal(goal.id);
    const actualRaisedAt = first?.workingState?.blockers[0]?.raisedAt;
    if (!actualRaisedAt) throw new Error("expected blocker timestamp");
    await goals.updateGoalWorkingState(goal.id, { blockers: [{ id: "block", summary: "Waiting", ownerAction: "Supply input", severity: "hard_stop" }] });
    expect((await goals.getGoal(goal.id))?.workingState?.blockers[0]?.raisedAt).toBe(actualRaisedAt);
    const classification = await classifyGoalRunOutcome({
      goalId: goal.id, threadId: goal.threadId!, startedAtIso: "2030-01-01T00:00:00.000Z",
      counters: { deferredToolCalls: 0 }, repos, isPartnerWritable: () => false,
    });
    expect(classification.verdict).toBe("no_progress");
  });
});
