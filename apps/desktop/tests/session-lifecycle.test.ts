import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager, type AgentSession, type ModelRuntime } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PartnerJobRecord } from "../src/shared/domain";
import { ExtensionManager } from "../src/main/pi/extensionManager";
import { configToPiModel } from "../src/main/providers/providerModelAdapter";
import { SessionFactory, WORKER_FORBIDDEN_TOOLS } from "../src/main/pi/sessionFactory";
import { WarmSessionPool, type ActiveThreadSession } from "../src/main/pi/warmSessionPool";
import { PartnerManager } from "../src/main/partners/partnerManager";
import type { ProviderManager } from "../src/main/providers/providerManager";
import { ConfigStore } from "../src/main/storage/configStore";
import { resolveJinnPaths } from "../src/main/storage/paths";
import { sseFinish, sseStart, sseText, sseToolCalls, systemText, toolResultTexts } from "./helpers/fakeModel";
import { bootLiveHost, type FakeModelResponder, type LiveHostRig } from "./helpers/liveHost";

/**
 * The session lifecycle after M1, against the real stack (temp profile, real Pi, real SQLite, real
 * Seatbelt): every session is built on its own by `SessionFactory`, the redlines are asserted before
 * a session starts, a worker runs sandboxed under its own persona, and only a bounded number of
 * sessions stays warm.
 */

type Reply = (res: ServerResponse) => void;
type ToolCall = readonly [id: string, name: string, args: Record<string, unknown>];

function scripted(replies: readonly Reply[]): FakeModelResponder {
  return ({ res, index }) => {
    const reply = replies[index - 1];
    if (!reply) {
      res.writeHead(500);
      res.end();
      return;
    }
    reply(res);
  };
}

function toolsReply(calls: readonly ToolCall[]): Reply {
  return (res) => {
    sseStart(res);
    sseToolCalls(res, calls);
    sseFinish(res, "tool_calls");
  };
}

function textReply(text: string): Reply {
  return (res) => {
    sseStart(res);
    sseText(res, text);
    sseFinish(res, "stop");
  };
}

function httpErrorReply(status: number, message: string): Reply {
  return (res) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { message, type: "invalid_request_error" } }));
  };
}

function offeredTools(request: Record<string, unknown>): string[] {
  return (request.tools as Array<{ function: { name: string } }>).map((tool) => tool.function.name);
}

const tempDirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/**
 * A folder outside every temporary area the sandbox allows, where only a sandbox that holds can keep
 * a command from writing. `/Users/Shared` is the one place an ordinary process can make one; nothing
 * of the person's is in it, and the folder is removed with the test.
 */
function outsideProbeDir(): string | null {
  try {
    return tempDirAbsolute(mkdtempSync("/Users/Shared/jinn-unit-worker-"));
  } catch {
    return null;
  }
}

function tempDirAbsolute(dir: string): string {
  tempDirs.push(dir);
  return dir;
}

let rig: LiveHostRig | null = null;

afterEach(async () => {
  if (rig) {
    await rig.close();
    rig = null;
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("Session independence", () => {
  it("a deleted thread's session takes nothing down with it: warm and new threads keep using tools", async () => {
    rig = await bootLiveHost();
    const wsOne = tempDir("jinn-ws-one-");
    const wsTwo = tempDir("jinn-ws-two-");
    const first = await rig.sessionHost.createThread({ title: "第一个", workspacePath: wsOne });
    const second = await rig.sessionHost.createThread({ title: "第二个", workspacePath: wsTwo });
    rig.onRespond(
      scripted([
        toolsReply([["c1", "bash", { command: "echo one > a.txt && cat a.txt" }]]),
        textReply("第一个完成。"),
        textReply("第二个已就绪。"),
        toolsReply([["c2", "bash", { command: "echo two > b.txt && cat b.txt" }]]),
        textReply("第二个完成。"),
        toolsReply([["c3", "bash", { command: "cat b.txt" }]]),
        textReply("第三个完成。"),
      ]),
    );

    await rig.sessionHost.sendMessage({ threadId: first.id, text: "跑一条命令", model: rig.model });
    // Requests 1–2. The second thread gets a warm session of its own.
    await rig.sessionHost.sendMessage({ threadId: second.id, text: "热身", model: rig.model });
    // Request 3.

    // Deleting the first thread disposes its session. Before M1 that invalidated the one shared
    // extension runtime, and every other session failed its next tool call with a stale context.
    expect(await rig.sessionHost.deleteThread(first.id)).toBe(true);
    await rig.sessionHost.sendMessage({ threadId: second.id, text: "再跑一条", model: rig.model });
    // Requests 4–5: the tool ran, and its output is what the model was asked about next.
    expect(toolResultTexts(rig.requests[4]!).join("\n")).toContain("two");
    expect(existsSync(join(wsTwo, "b.txt"))).toBe(true);

    const third = await rig.sessionHost.createThread({ title: "第三个", workspacePath: wsTwo });
    await rig.sessionHost.sendMessage({ threadId: third.id, text: "读一下", model: rig.model });
    // Requests 6–7.
    expect(toolResultTexts(rig.requests[6]!).join("\n")).toContain("two");
  }, 20_000);

  it("keeps at most three idle sessions built, the ones used most recently", async () => {
    rig = await bootLiveHost();
    const threads = [];
    for (let index = 0; index < 5; index += 1) {
      threads.push(await rig.sessionHost.createThread({ title: `对话 ${index}` }));
    }
    rig.onRespond(scripted(threads.map((_, index) => textReply(`回复 ${index}`))));
    for (const thread of threads) {
      await rig.sessionHost.sendMessage({ threadId: thread.id, text: "你好", model: rig.model });
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(rig.sessionHost.warmSessionCount()).toBeLessThanOrEqual(3);
    // The thread used last is served without rebuilding: one more message there is one more model
    // request, and no session is built for it.
    const before = rig.requests.length;
    const built = rig.sessionHost.warmSessionCount();
    rig.onRespond(({ res }) => textReply("还在")(res));
    const last = threads[threads.length - 1]!;
    await rig.sessionHost.sendMessage({ threadId: last.id, text: "再来一句", model: rig.model });
    expect(rig.requests.length).toBe(before + 1);
    expect(rig.sessionHost.warmSessionCount()).toBe(built);
    // A thread that was given up is served by building again.
    const givenUp = threads[0]!;
    rig.onRespond(({ res }) => textReply("重建")(res));
    const beforeRebuild = rig.requests.length;
    await rig.sessionHost.sendMessage({ threadId: givenUp.id, text: "再来一句", model: rig.model });
    expect(rig.requests.length).toBe(beforeRebuild + 1);
  }, 20_000);
});

describe("WarmSessionPool", () => {
  function entry(_name: string, lastUsedAt: number, running = false): ActiveThreadSession {
    return {
      // A real session's extensions are told as it is retired; this one has none to tell.
      session: { dispose: vi.fn(), extensionRunner: { hasHandlers: () => false } } as unknown as AgentSession,
      cwd: "/tmp",
      running,
      disposeAfterTurn: false,
      lastUsedAt,
    };
  }

  it("gives up the least recently used idle sessions beyond three, and only those", async () => {
    const owed = new Set(["thr-owed"]);
    const pool = new WarmSessionPool(async (threadId) => owed.has(threadId));
    const entries = {
      oldest: entry("oldest", 1),
      older: entry("older", 2),
      owed: entry("owed", 3),
      recent: entry("recent", 4),
      running: entry("running", 5, true),
      newest: entry("newest", 6),
    };
    for (const [threadId, value] of Object.entries(entries)) pool.park(`thr-${threadId}`, value);

    await pool.trim();

    // Three stay: the two that cannot go, and the one used most recently.
    expect(pool.size).toBe(3);
    expect(pool.get("thr-oldest")).toBeUndefined();
    expect(pool.get("thr-older")).toBeUndefined();
    expect(pool.get("thr-recent")).toBeUndefined();
    // A running turn and an unanswered approval each keep their session, whatever their age.
    expect(pool.get("thr-running")).toBe(entries.running);
    expect(pool.get("thr-owed")).toBe(entries.owed);
    expect(pool.get("thr-newest")).toBe(entries.newest);
    expect(entries.oldest.session.dispose).toHaveBeenCalledTimes(1);
    expect(entries.older.session.dispose).toHaveBeenCalledTimes(1);
    expect(entries.recent.session.dispose).toHaveBeenCalledTimes(1);
    expect(entries.owed.session.dispose).not.toHaveBeenCalled();
    expect(entries.running.session.dispose).not.toHaveBeenCalled();
  });

  it("retires a session exactly once, and dropWhenPossible waits for a running turn to end", async () => {
    const pool = new WarmSessionPool(async () => false);
    const running = entry("running", 1, true);
    pool.park("thr-1", running);
    pool.dropWhenPossible("thr-1");
    expect(running.disposeAfterTurn).toBe(true);
    expect(running.session.dispose).not.toHaveBeenCalled();

    // The turn ended and retired it through retire(); a second retire is a no-op.
    await pool.retire("thr-1", running);
    await pool.retire("thr-1", running);
    expect(pool.size).toBe(0);
    expect(running.session.dispose).toHaveBeenCalledTimes(1);
  });
});

describe("Worker sessions", () => {
  function waitForJob(manager: PartnerManager, jobId: string): Promise<PartnerJobRecord> {
    return new Promise((resolve) => {
      manager.onJobFinished((job) => {
        if (job.id === jobId) resolve(job);
      });
    });
  }

  it("runs a Pi worker in the sandbox, under its own persona, without the boss's management tools, and records usage", async () => {
    rig = await bootLiveHost();
    const workspace = tempDir("jinn-worker-ws-");
    const outside = outsideProbeDir();
    const outsideFile = join(outside ?? join(workspace, "..", "unreachable", "probe.txt"), "probe.txt");
    const boss = await rig.sessionHost.createThread({ title: "委派", workspacePath: workspace });
    rig.configStore.upsertPartner(
      {
        id: "pi-worker",
        name: "Pi 执行者",
        role: "worker",
        runtime: "pi-session",
        description: "测试用",
        model: rig.model,
        promptFile: "partners/pi-worker.md",
        allowedTools: null,
        defaultSkills: [],
        defaultCwd: null,
        enabled: true,
      },
      "WORKER_PERSONA_MARKER 你只负责执行交给你的任务。",
    );
    const manager = new PartnerManager(rig.paths, rig.configStore, rig.repos, rig.sessionHost, undefined, "0.0.0-test");
    rig.onRespond(
      scripted([
        toolsReply([
          ["w1", "bash", { command: "echo in > in.txt && cat in.txt" }],
          ["w2", "bash", { command: `echo out > "${outsideFile}"` }],
        ]),
        textReply("小弟做完了。"),
      ]),
    );

    const job = await manager.delegate({
      partnerId: "pi-worker",
      parentThreadId: boss.id,
      prompt: "在工作目录里写一个文件",
      cwd: workspace,
    });
    const finished = await waitForJob(manager, job.id);

    // The prompt is the worker's own: its persona, never the boss's, and the shell it actually has.
    const workerRequest = rig.requests[0]!;
    const prompt = systemText(workerRequest);
    expect(prompt).toContain("WORKER_PERSONA_MARKER");
    expect(prompt).not.toContain("老板工作准则");
    expect(prompt).toContain(workspace);
    expect(prompt).not.toContain("右侧工作台里的终端");
    // The user turn is the task alone, not a persona pasted in front of it.
    expect(JSON.stringify(workerRequest.messages)).not.toContain("[伙伴职责]");

    const tools = offeredTools(workerRequest);
    expect(tools).toContain("bash");
    for (const forbidden of WORKER_FORBIDDEN_TOOLS) expect(tools).not.toContain(forbidden);
    // Long-term memory and skills are the boss's to write: what a worker could otherwise put there is
    // said to the boss in every later turn.
    expect(tools).not.toContain("memory_write");
    expect(tools).not.toContain("skill_save");

    // The list names real tools — direct ones are offered immediately, deferred ones are reachable via tool_search.
    rig.onRespond(({ res }) => textReply("好。")(res));
    await rig.sessionHost.sendMessage({ threadId: boss.id, text: "老板自己来", model: rig.model });
    const bossTools = offeredTools(rig.requests.at(-1)!);
    expect(bossTools).toContain("tool_search");
    for (const directBossTool of [
      "partner_delegate",
      "partner_status",
      "asset_search",
      "memory_search",
      "memory_record",
      "goal_manage",
      "rhythm_manage",
      "inbox_list",
      "inbox_read",
      "inbox_mark",
      // Low-frequency tools stay deferred and are activated via tool_search on demand.
    ]) {
      expect(bossTools).toContain(directBossTool);
    }
    for (const deferredBossTool of [
      "inbox_ingest",
      "partner_list",
      "partner_wait",
      "artifact_list",
      "memory_note_read",
      "memory_read",
      "extensions_list",
      "light_app_list",
      "asset_overview",
      "asset_get",
      "asset_add",
      "browser_identity",
      "browser_request_scope",
      "browser_handoff",
    ]) {
      expect(bossTools).not.toContain(deferredBossTool);
    }

    // Inside the working directory the shell works; outside it the sandbox refuses, and says so.
    const results = toolResultTexts(rig.requests[1]!);
    expect(results[0]).toContain("in");
    expect(results[1]).toMatch(/沙箱|not permitted/i);
    expect(existsSync(join(workspace, "in.txt"))).toBe(true);
    expect(existsSync(outsideFile)).toBe(false);

    expect(finished.status).toBe("completed");
    expect(finished.resultSummary).toContain("小弟做完了");
    const usage = JSON.parse(finished.tokenUsageJson ?? "null") as { input: number; output: number } | null;
    expect(usage?.input).toBeGreaterThan(0);
    expect(usage?.output).toBeGreaterThan(0);
    // S1：worker 会话以 wf-<jobId>-<rand>.jsonl 落盘，`pi:<文件名>` 引用写在作业的
    // external_session_id 上，显式 continueJobId 即可续接同一文件。
    const sessionFiles = readdirSync(rig.paths.sessionsDir);
    expect(sessionFiles.some((name) => name.startsWith(`wf-${job.id}-`) && name.endsWith(".jsonl"))).toBe(true);
    const telemetry = await rig.repos.getTelemetrySummary();
    expect(telemetry.recentRuns.some((run) => run.triggerSource === "partner_job" && run.partnerId === "pi-worker")).toBe(
      true,
    );
  }, 30_000);

  it("records a worker whose model call fails as failed, with the provider's reason", async () => {
    rig = await bootLiveHost();
    const workspace = tempDir("jinn-worker-ws-");
    const boss = await rig.sessionHost.createThread({ title: "委派", workspacePath: workspace });
    rig.configStore.upsertPartner(
      {
        id: "pi-worker",
        name: "Pi 执行者",
        role: "worker",
        runtime: "pi-session",
        description: "测试用",
        model: rig.model,
        promptFile: "partners/pi-worker.md",
        allowedTools: null,
        defaultSkills: [],
        defaultCwd: null,
        enabled: true,
      },
      "WORKER_PERSONA_MARKER 你只负责执行交给你的任务。",
    );
    const manager = new PartnerManager(rig.paths, rig.configStore, rig.repos, rig.sessionHost, undefined, "0.0.0-test");
    rig.onRespond(({ res }) => httpErrorReply(400, "simulated provider rejection")(res));

    const job = await manager.delegate({
      partnerId: "pi-worker",
      parentThreadId: boss.id,
      prompt: "这个请求会被模型服务拒绝",
      cwd: workspace,
    });
    const finished = await waitForJob(manager, job.id);

    // Pi resolves `prompt()` normally on a provider error; the outcome still comes from the stop reason.
    expect(finished.status).toBe("failed");
    expect(finished.resultSummary).toContain("模型服务调用失败");
    const telemetry = await rig.repos.getTelemetrySummary();
    const run = telemetry.recentRuns.find((entry) => entry.triggerSource === "partner_job");
    expect(run?.status).toBe("failed");
  }, 30_000);
});

describe("Fail-closed redlines", () => {
  /** A model runtime with one model and no network behind it: these sessions never reach a provider. */
  function stubRuntime(): Pick<ProviderManager, "ensureRuntime"> {
    const model = configToPiModel(
      { id: "lifecycle-model", name: "Lifecycle Model" },
      "custom-gw",
      "openai-completions",
      "https://api.example.com/v1",
    );
    return { ensureRuntime: async () => ({ getModel: () => model }) as unknown as ModelRuntime };
  }

  function freshProfile(builtinPackagesDir: string) {
    const home = tempDir("jinn-fc-home-");
    const paths = resolveJinnPaths({ homeDir: home, userDataDir: join(home, "data") });
    const store = new ConfigStore(paths);
    const manager = new ExtensionManager(paths, store, builtinPackagesDir);
    store.ensureInitialized(manager.getBuiltinPackagePaths());
    return { paths, store, manager };
  }

  it("refuses to start a session when the safety extension is not there", async () => {
    rig = await bootLiveHost();
    const { paths, store, manager } = freshProfile(join(tempDir("jinn-fc-empty-"), "packages"));
    await manager.reload();
    const factory = new SessionFactory({
      paths,
      configStore: store,
      providerManager: stubRuntime(),
      extensionManager: manager,
      registerMapping: () => undefined,
    });
    await expect(
      factory.create({
        role: "boss",
        partnerId: "boss",
        threadId: "thr-1",
        cwd: null,
        workspaces: [],
        model: { provider: "custom-gw", modelId: "lifecycle-model" },
        sessionManager: SessionManager.inMemory(),
      }),
    ).rejects.toThrow(/核心安全扩展.*未能在新会话里生效.*未执行任何操作/s);
  }, 20_000);

  it("refuses to start a session when the safety extension loaded without its tool-call gate", async () => {
    rig = await bootLiveHost();
    const builtin = tempDir("jinn-fc-gateless-");
    mkdirSync(join(builtin, "pi-ext-safety", "src"), { recursive: true });
    writeFileSync(
      join(builtin, "pi-ext-safety", "package.json"),
      JSON.stringify({ name: "pi-ext-safety", version: "0.0.0", pi: { extensions: ["./src/index.ts"] } }),
    );
    writeFileSync(
      join(builtin, "pi-ext-safety", "src", "index.ts"),
      'import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";\nexport default function (pi: ExtensionAPI): void { void pi; }\n',
    );
    const { paths, store, manager } = freshProfile(builtin);
    await manager.reload();
    const factory = new SessionFactory({
      paths,
      configStore: store,
      providerManager: stubRuntime(),
      extensionManager: manager,
      registerMapping: () => undefined,
    });
    await expect(
      factory.create({
        role: "boss",
        partnerId: "boss",
        threadId: "thr-1",
        cwd: null,
        workspaces: [],
        model: { provider: "custom-gw", modelId: "lifecycle-model" },
        sessionManager: SessionManager.inMemory(),
      }),
    ).rejects.toThrow(/没有挂上工具调用的检查/s);
  }, 20_000);
});
