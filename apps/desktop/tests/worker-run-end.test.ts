import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { AgentSession, AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import type { PartnerConfig, PartnerJobRecord, PartnerRuntimeKind, PartnerTerminalStatus } from "../src/shared/domain";
import { makeApprovalRig } from "./helpers/approvalRig";
import { cleanupTempDirs } from "./helpers/vaultTestKit";
import { PartnerRuntimeRegistry, type PartnerRuntimeContext, type PartnerRuntimeRunResult } from "../src/main/partners/runtimeRegistry";
import { workerRunEnd } from "../src/main/partners/workerRunEnd";
import type { PromptTurnResult, TurnCounters } from "../src/main/pi/promptTurn";
import type { SessionFactory } from "../src/main/pi/sessionFactory";
import { TurnTrustRegistry } from "../src/main/pi/turnTrust";
import { noteToolCallStopped } from "../src/main/safety/toolStops";
import { ConfigStore } from "../src/main/storage/configStore";

/**
 * Nobody watches a worker, so a step of its run that needs approval is handed back instead of
 * asked. What the job reports afterwards is read from here, by the boss model and by the person.
 */

const noSteps = (patch: Partial<TurnCounters> = {}): TurnCounters => ({
  toolCalls: 0,
  toolErrors: 0,
  blockedToolCalls: 0,
  rejectedToolCalls: 0,
  deferredToolCalls: 0,
  writtenDeliverables: 0,
  errorBreakdown: {},
  totalInputTokens: 0,
  totalOutputTokens: 0,
  lastStopReason: undefined,
  lastErrorMessage: undefined,
  ...patch,
});

/** A turn as `runPromptTurn` hands it back: the counts are inside `counters`, never beside `status`. */
const ended = (patch: Partial<PromptTurnResult> = {}, counters: Partial<TurnCounters> = {}): PromptTurnResult => ({
  status: "completed",
  ...patch,
  counters: noSteps(counters),
});

describe("How a worker's run ended", () => {
  it("takes a step handed back for approval as work waiting on the person, whatever the worker's last words say", () => {
    // Until 2026-12-13 only the words were read: a worker that wrote "done" after a handed-back
    // `git push` came back completed.
    expect(workerRunEnd(ended({}, { deferredToolCalls: 1 }), "已全部完成。", false, false)).toEqual({ status: "needs_user", parkedSteps: 1 });
    expect(workerRunEnd(ended({}, { deferredToolCalls: 3 }), "", false, false)).toEqual({ status: "needs_user", parkedSteps: 3 });
    // And the words still count when the worker stops to ask on its own.
    expect(workerRunEnd(ended(), "NEEDS_USER: 请确认是否发布到生产环境", false, false)).toEqual({ status: "needs_user", parkedSteps: 0 });
    expect(workerRunEnd(ended(), "第三步做完了。\n需要用户确认：发布到生产环境", false, false)).toEqual({ status: "needs_user", parkedSteps: 0 });
    expect(workerRunEnd(ended(), "已全部完成。", false, false)).toEqual({ status: "completed", parkedSteps: 0 });
    // A step the boundary stopped, or the person refused, is not a step waiting for the person.
    expect(workerRunEnd(ended({}, { blockedToolCalls: 2, rejectedToolCalls: 1 }), "", false, false).status).toBe("completed");
  });

  it("keeps the endings that say more: time up, cancelled and a failed model come before work waiting", () => {
    const waiting = ended({}, { deferredToolCalls: 2 });
    expect(workerRunEnd(waiting, "", true, false)).toEqual({ status: "failed", parkedSteps: 2 });
    expect(workerRunEnd(waiting, "", false, true).status).toBe<PartnerTerminalStatus>("cancelled");
    expect(workerRunEnd(waiting, "", false, false).status).not.toBe("cancelled");
    expect(workerRunEnd(ended({ status: "failed", error: "boom" }, { deferredToolCalls: 2 }), "", false, false).status).toBe("failed");
    expect(workerRunEnd(ended({ status: "cancelled" }), "", false, false).status).toBe("cancelled");
  });

  it("does not take an answer the model's length limit cut off for a finished one", () => {
    // Until 2026-12-13 a worker whose answer was cut off came back completed, and what it had
    // written up to there was read as its report — as a rhythm's run is not (2026-12-11).
    expect(workerRunEnd(ended({ status: "truncated" }), "第一步做完了，第二步", false, false)).toEqual({ status: "failed", parkedSteps: 0 });
    // Work waiting on the person is still counted beside it.
    expect(workerRunEnd(ended({ status: "truncated" }, { deferredToolCalls: 1 }), "", false, false)).toEqual({ status: "failed", parkedSteps: 1 });
  });
});

describe("What the worker's job reports after its run", () => {
  it("counts the steps that were handed back where the turn wrote them down", async () => {
    // Until 2026-12-13 the job read the count beside the turn's status, where nothing writes it,
    // so no worker ever came back with a step waiting — and one that wrote "done" after two handed-back
    // `git push` calls was reported as completed.
    const waiting = await runWorkerJob(
      [
        { toolName: "bash", input: { command: "git push" } },
        { toolName: "bash", input: { command: "git push --tags" } },
      ],
      "已全部完成。",
    );
    // Both calls were handed back, neither was stopped by a rule: only that counts as waiting.
    expect(waiting.stops).toEqual(["deferred", "deferred"]);
    expect(waiting.result.status).toBe("needs_user");
    expect(waiting.result.summary).toBe("已全部完成。\n\n另有 2 步需要用户决定，没有执行。");

    // A step the boundary stopped waits for nobody: the job is as done as the worker says.
    const stopped = await runWorkerJob([{ toolName: "write", input: { path: "/outside-the-job/notes.txt", content: "x" } }], "都写好了。");
    expect(stopped.stops).toEqual(["blocked"]);
    expect(stopped.result.status).toBe("completed");
    expect(stopped.result.summary).toBe("都写好了。");
  }, 20_000);

  it("reports a worker whose answer was cut off as not known to be finished, and keeps what it wrote", async () => {
    // The model stopped at its length limit mid-answer. Until 2026-12-13 the job said completed.
    const cut = await runWorkerJob([], "第一步做完了，第二步", "length");
    expect(cut.result.status).toBe("failed");
    expect(cut.result.summary).toBe("模型输出被截断，任务可能没有做完；它写到这里的：第一步做完了，第二步");
  }, 20_000);
});

describe("What a worker over ACP reports after its run", () => {
  it("counts a permission request nobody was there to answer as a step waiting for the person, whatever the agent's last words say", async () => {
    // Until 2026-12-13 only the agent's own words were read here, and one that carried on after its
    // request was handed back, and wrote "done", came back completed.
    const rig = await makeWorkerRig("acp");
    try {
      const adapter = new PartnerRuntimeRegistry().get("acp");
      if (!adapter) throw new Error("the ACP worker runtime is missing from the registry");
      const result = await adapter.run({ ...rig.job, prompt: "askthen:已全部完成。" }, rig.partner, "", rig.ctx, () => undefined, () => false);
      expect(result.status).toBe("needs_user");
      expect(result.summary).toBe("已全部完成。\n\n另有 1 步需要用户决定，没有执行。");
    } finally {
      await rig.close();
    }
  }, 20_000);

  it("does not take an agent that asked for nothing and wrote that it was done for one waiting", async () => {
    const rig = await makeWorkerRig("acp");
    try {
      const adapter = new PartnerRuntimeRegistry().get("acp");
      if (!adapter) throw new Error("the ACP worker runtime is missing from the registry");
      const result = await adapter.run({ ...rig.job, prompt: "都做好了。" }, rig.partner, "", rig.ctx, () => undefined, () => false);
    expect(result.status).toBe("completed");
    expect(result.summary).toBe("ACP_OK:都做好了。");
    } finally {
      await rig.close();
    }
  }, 20_000);

  it("keeps the steps handed back in what it reports when the agent is gone before it answers", async () => {
    // It asked for a permission nobody was there to give, and then died. Until 2026-12-14 the count
    // went with the stack: the job told of the agent and nothing of the step that waits.
    const rig = await makeWorkerRig("acp");
    const adapter = new PartnerRuntimeRegistry().get("acp");
    if (!adapter) throw new Error("the ACP worker runtime is missing from the registry");
    const failureOf = async (prompt: string): Promise<Error> => {
      try {
        await adapter.run({ ...rig.job, prompt }, rig.partner, "", rig.ctx, () => undefined, () => false);
      } catch (error) {
        return error instanceof Error ? error : new Error(String(error));
      }
      throw new Error("the run of an agent that is gone did not fail");
    };
    try {
      // The protocol library gives up on the agent first, with a sentence of its own; the step is still said.
      const gone = await failureOf("askdie:git push");
      expect(gone.message).toMatch(/(?:ACP connection closed|意外退出)/u);
      expect(gone.message.endsWith("\n\n另有 1 步需要用户决定，没有执行。")).toBe(true);
      // Gone before it asked for anything: there is no step to speak of, and the error is the error.
      const silent = await failureOf("die:out of memory");
      expect(silent.message).toMatch(/^(?:ACP connection closed|ACP Agent \(.+\) 意外退出（3）。)/u);
      expect(silent.message).not.toContain("需要用户决定");
    } finally {
      await rig.close();
    }
  }, 20_000);
});

/** One tool call the worker's model made: asked of the host's evaluator, then reported to the turn as Pi reports it. */
interface WorkerCall {
  readonly toolName: string;
  readonly input: Record<string, unknown>;
}

type ApprovalRig = Awaited<ReturnType<typeof makeApprovalRig>>;

/** A worker job's whole setting: the host's services on a temporary identity, one job and one worker. */
interface WorkerRig {
  readonly ctx: PartnerRuntimeContext;
  readonly job: PartnerJobRecord;
  readonly partner: PartnerConfig;
  readonly host: ApprovalRig;
  readonly sessionId: string;
  /** What the session's model says when it is asked. */
  readonly answer: (words: string) => void;
  readonly close: () => Promise<void>;
}

/**
 * Runs one worker job on the real path from the job's prompt to its report — real turn, real
 * evaluator, real approval service — with a session in place of the model: it makes the calls it is
 * given, each asked for and handed back the way an unattended run's are, then stops.
 */
async function runWorkerJob(
  calls: readonly WorkerCall[],
  lastWords: string,
  stopReason: "stop" | "length" = "stop",
): Promise<{ readonly result: PartnerRuntimeRunResult; readonly stops: readonly (string | undefined)[] }> {
  const stops: (string | undefined)[] = [];
  const rig = await makeWorkerRig("pi-session", async (emit) => {
    for (const [index, call] of calls.entries()) {
      const toolCallId = `call-${index + 1}`;
      const evaluation = await rig.host.evaluate(rig.sessionId, toolCallId, call.toolName, call.input);
      stops.push(evaluation.stopped);
      // The host's bridge does this for every call it stops, so the turn does not count it as a tool that failed.
      if (!evaluation.allow && evaluation.stopped) noteToolCallStopped(toolCallId, evaluation.stopped);
      emit({ type: "tool_execution_start", toolCallId, toolName: call.toolName });
      emit({
        type: "tool_execution_end",
        toolCallId,
        toolName: call.toolName,
        result: { content: [{ type: "text", text: "这次操作没有执行：…" }], details: {} },
        isError: true,
      });
    }
    emit({ type: "message_end", message: { role: "assistant", stopReason } });
    rig.answer(lastWords);
  });
  try {
    const adapter = new PartnerRuntimeRegistry().get("pi-session");
    if (!adapter) throw new Error("the built-in worker runtime is missing from the registry");
    return { result: await adapter.run(rig.job, rig.partner, "", rig.ctx, () => undefined, () => false), stops };
  } finally {
    await rig.close();
  }
}

/** The setting of one worker job. `onPrompt` is what stands in for its model: it emits the turn's events as Pi would. */
async function makeWorkerRig(runtime: PartnerRuntimeKind, onPrompt?: (emit: (event: unknown) => void) => Promise<void>): Promise<WorkerRig> {
  const host = await makeApprovalRig();
  const turnTrust = new TurnTrustRegistry();
  // Wired as the app wires it: asked about a call, the approval service asks which run the session is in.
  host.approvalService.useRunSource((sessionId) => turnTrust.source(sessionId));

  let listener: ((event: AgentSessionEvent) => void) | undefined;
  let lastText = "";
  const emit = (event: unknown): void => listener?.(event as AgentSessionEvent);
  const session = {
    sessionId: "sess-worker",
    sessionManager: { appendCustomMessageEntry: () => undefined },
    // A real session's extensions are told as it is retired; this one has none to tell.
    extensionRunner: { hasHandlers: () => false },
    subscribe: (handler: (event: AgentSessionEvent) => void) => {
      listener = handler;
      return () => {
        listener = undefined;
      };
    },
    prompt: async () => {
      await onPrompt?.(emit);
    },
    abort: async () => undefined,
    dispose: () => undefined,
    getLastAssistantText: () => lastText,
  } as unknown as AgentSession;

  const configStore = new ConfigStore(host.paths);
  configStore.ensureInitialized();
  configStore.updateConfig({ activeModel: { provider: "test", modelId: "worker-model" } });
  mkdirSync(host.paths.sessionsDir, { recursive: true });
  const ctx: PartnerRuntimeContext = {
    paths: host.paths,
    configStore,
    repos: host.repos,
    sessionFactory: { create: async () => session } as unknown as SessionFactory,
    approvalService: host.approvalService,
    turnTrust,
    appVersion: "test",
  };
  // The runtime now revalidates the parent's grant at dispatch, so create the real parent.
  await host.repos.upsertThread({
    id: "thr-boss",
    title: "Worker fixture",
    partnerId: "boss",
    goalId: null,
    workspacePath: host.dir,
    workspacePaths: [host.dir],
    piSessionPath: join(host.paths.sessionsDir, "thr-boss.jsonl"),
    state: "idle",
    pinned: false,
    updatedAt: new Date().toISOString(),
  });
  const job: PartnerJobRecord = {
    id: "job-1",
    parentThreadId: "thr-boss",
    partnerId: "researcher",
    runtime,
    prompt: "把改动推上去",
    cwd: host.dir,
    externalSessionId: null,
    status: "running",
    resultSummary: null,
    artifacts: [],
    tokenUsageJson: null,
    createdAt: new Date().toISOString(),
    finishedAt: null,
  };
  const partner: PartnerConfig = {
    id: "researcher",
    name: "研究员",
    role: "worker",
    runtime,
    description: "",
    model: null,
    promptFile: join(host.dir, "researcher.md"),
    allowedTools: null,
    defaultSkills: [],
    defaultCwd: null,
    enabled: true,
    // An external agent for the tests, started as the app starts one; see its file for what it answers.
    ...(runtime === "acp" ? { acpCommand: process.execPath, acpArgs: [join(import.meta.dirname, "helpers", "acpAgentStub.mjs")] } : {}),
  };
  return {
    ctx,
    job,
    partner,
    host,
    sessionId: session.sessionId,
    answer: (words) => {
      lastText = words;
    },
    close: async () => {
      await host.close();
      cleanupTempDirs();
    },
  };
}
