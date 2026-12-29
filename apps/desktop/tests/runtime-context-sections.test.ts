import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";
import { expectLog } from "./helpers/strictLogs";
import type { BeforeAgentStartEvent } from "@earendil-works/pi-coding-agent";

import { createInterruptRecoveryExtension } from "../src/main/pi/interruptRecovery";
import { createRuntimeOverviewExtension } from "../src/main/pi/runtimeOverview";
import { openJinnDatabase } from "../src/main/storage/database";
import { JinnOpsRepositories } from "../src/main/storage/opsRepositories";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type Handler = (event: unknown, ctx: unknown) => Promise<unknown>;

/** Collects the before_agent_start handlers of one factory. */
function handlersOf(factory: (pi: never) => void, eventName = "before_agent_start"): Handler[] {
  const handlers: Handler[] = [];
  factory({
    on: (name: string, handler: Handler) => {
      if (name === eventName) handlers.push(handler);
      return () => undefined;
    },
  } as never);
  return handlers;
}

/** Runs the handlers against a session double, returning the last result. */
async function run(handlers: Handler[], entries: unknown[]): Promise<{ message?: { content: string; details?: { runId?: string } } } | undefined> {
  const event = { systemPromptOptions: { sections: {} as Record<string, string> }, prompt: "用户原话" } as unknown as BeforeAgentStartEvent;
  let result: { message?: { content: string; details?: { runId?: string } } } | undefined;
  for (const handler of handlers) {
    result = (await handler(event, { sessionManager: { getEntries: () => entries, getBranch: () => entries } })) as typeof result;
  }
  return result;
}

describe("F-03 runtime_overview：返回值 custom message 通道（不进 sections）", () => {
  it("returns the counters as a hidden custom message; sections stay untouched", async () => {
    const handlers = handlersOf(
      createRuntimeOverviewExtension({
        threadId: "thr-self",
        isAllowed: () => true,
        counts: () => Promise.resolve({ activeThreads: 3, unreadInbox: 1, openTasks: 2, activeRuns: 1 }),
      }) as never,
    );
    const event = { systemPromptOptions: { sections: {} as Record<string, string> } } as unknown as BeforeAgentStartEvent;
    const result = (await run(handlers, [])) as { message?: { content: string } } | undefined;
    void event;
    expect(result?.message?.content).toBe("近 3 天活跃对话：3\n未读收件箱：1\n开放任务：2\n其他进行中运行：1");
    const sectionEvent = { systemPromptOptions: { sections: {} as Record<string, string> } } as unknown as BeforeAgentStartEvent;
    for (const handler of handlers) await handler(sectionEvent, { sessionManager: { getBranch: () => [] } });
    expect(sectionEvent.systemPromptOptions.sections.runtime_overview).toBeUndefined();
  });

  it("keeps the actual input and its reference together when packages also contribute context", async () => {
    const factory = createRuntimeOverviewExtension({
      threadId: "thr", isAllowed: () => true, counts: async () => null,
    });
    const [project] = handlersOf(factory as never, "context_with_system");
    const system = { role: "system" };
    const user = { role: "user", content: "原话" };
    const extra = { role: "custom", customType: "plugin:context" };
    const ref = { role: "custom", customType: "jinn_raw_input" };
    const overview = { role: "custom", customType: "jinn:runtime-overview" };
    const messages = [system, user, extra, ref, overview];
    expect(await project!({ messages }, {})).toEqual({ messages: [system, overview, user, ref, extra] });
    expect(messages).toEqual([system, user, extra, ref, overview]);
    expect(await project!({ messages: [user, system, overview] }, {})).toBeUndefined();
  });

  it("never backfills a missed first turn on restore or after compaction", async () => {
    const factory = createRuntimeOverviewExtension({
      threadId: "thr", isAllowed: () => true,
      counts: async () => ({ activeThreads: 2, unreadInbox: 0, openTasks: 0, activeRuns: 0 }),
    });
    for (const entry of [
      { type: "message", message: { role: "user" } },
      { type: "compaction" },
      { type: "custom_message", customType: "jinn:runtime-overview" },
    ]) {
      expect(await run(handlersOf(factory as never), [entry])).toBeUndefined();
    }
    expect((await run(handlersOf(factory as never), []))?.message?.content).toContain("活跃对话");
  });

  it("gates each counter by the session's own domain capability (R-12)", async () => {
    const handlers = handlersOf(
      createRuntimeOverviewExtension({
        threadId: "thr-self",
        isAllowed: (name) => name === "thread_inspect",
        counts: () => Promise.resolve({ activeThreads: 3, unreadInbox: 9, openTasks: 2, activeRuns: 1 }),
      }) as never,
    );
    const result = await run(handlers, []);
    expect(result?.message?.content).toContain("近 3 天活跃对话：3");
    expect(result?.message?.content).toContain("其他进行中运行：1");
    expect(result?.message?.content).not.toContain("未读收件箱");
    expect(result?.message?.content).not.toContain("开放任务");
  });

  it("all-zero contributes nothing and a counting failure never breaks the turn", async () => {
    for (const counts of [
      () => Promise.resolve({ activeThreads: 0, unreadInbox: 0, openTasks: 0, activeRuns: 0 }),
      () => Promise.reject(new Error("db locked")),
    ]) {
      const handlers = handlersOf(
        createRuntimeOverviewExtension({ threadId: "thr-self", isAllowed: () => true, counts }) as never,
      );
      const result = await run(handlers, []);
      expect(result?.message).toBeUndefined();
    }
    expectLog("[Jinn RuntimeOverview] counts unavailable");
  });

  it("real SQLite: three-day window, archived excluded, own running run excluded (S3 复审三项)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "jinn-overview-sqlite-"));
    tempDirs.push(dir);
    const db = await openJinnDatabase(":memory:");
    try {
      const ops = new JinnOpsRepositories(db.client);
      const now = new Date();
      const iso = (offsetMs: number): string => new Date(now.getTime() + offsetMs).toISOString();
      const insertThread = async (id: string, state: string, updatedAt: string): Promise<void> => {
        await db.client.execute({
          sql: "INSERT INTO threads (id, title, partner_id, state, pinned, pi_session_path, updated_at) VALUES (?, ?, 'boss', ?, 0, '', ?)",
          args: [id, id, state, updatedAt],
        });
      };
      await insertThread("thr-recent", "active", iso(0));
      await insertThread("thr-idle", "idle", iso(-1 * 86_400_000));
      await insertThread("thr-archived", "archived", iso(0));
      await insertThread("thr-old", "active", iso(-5 * 86_400_000));
      const insertRun = async (threadId: string): Promise<void> => {
        await db.client.execute({
          sql: "INSERT INTO run_telemetry (id, thread_id, partner_id, trigger_source, model_id, start_context_tokens, status, created_at) VALUES (?, ?, 'boss', 'user', 'm', 0, 'running', ?)",
          args: [`tel-${threadId}`, threadId, iso(0)],
        });
      };
      await insertRun("thr-self");
      await insertRun("thr-other");

      const counts = await ops.runtimeOverviewCounts("thr-self");
      // recent(1) + idle(1) counted; archived and the 5-day-old one are not.
      expect(counts.activeThreads).toBe(2);
      // this thread's own running row excluded; the other thread's run counted.
      expect(counts.activeRuns).toBe(1);
      expect(counts.unreadInbox).toBe(0);
      expect(counts.openTasks).toBe(0);
    } finally {
      db.close();
    }
  });
});

describe("F-36 中断恢复的一次性模型提示（返回值通道）", () => {
  const HINT = { runId: "tel-1", lastStepSummary: "调用 gmail_search" };

  function rig(
    entries: unknown[],
    injected: Set<string>,
    hint: () => typeof HINT | null,
    isAllowed: (name: string) => boolean = () => true,
  ) {
    const handlers = handlersOf(
      createInterruptRecoveryExtension({ threadId: "thr-1", isAllowed, injectedRunIds: injected, hint }) as never,
    );
    const sent: Array<{ content: string; details?: { runId?: string } }> = [];
    const fire = async (): Promise<{ message?: { content: string; details?: { runId?: string } } } | undefined> => {
      const result = await run(handlers, entries);
      if (result?.message) sent.push(result.message);
      return result;
    };
    return { fire, sent };
  }

  it("returns one hidden custom message with the step and the pointer", async () => {
    const one = rig([], new Set(), () => HINT);
    const result = await one.fire();
    expect(result?.message?.content).toContain("上一轮运行异常中断");
    expect(result?.message?.content).toContain("调用 gmail_search");
    expect(result?.message?.content).toContain("按运行分页核对");
    expect(result?.message?.details).toEqual({ runId: "tel-1" });
    expect(one.sent).toHaveLength(1);
  });

  it("host-level set + session history both stop re-injection; the pointer follows thread_inspect", async () => {
    const injected = new Set<string>(["tel-1"]);
    const guarded = rig([], injected, () => HINT);
    expect((await guarded.fire())?.message).toBeUndefined();

    const withHistory = rig(
      [{ type: "custom_message", customType: "jinn:interrupt-recovery", details: { runId: "tel-1" } }],
      new Set(),
      () => HINT,
    );
    expect((await withHistory.fire())?.message).toBeUndefined();

    const worker = rig([], new Set(), () => HINT, (name) => name !== "thread_inspect");
    const result = await worker.fire();
    expect(result?.message?.content).not.toContain("按运行分页核对");
  });

  it("no interrupted run means no message at all", async () => {
    const none = rig([], new Set(), () => null);
    expect((await none.fire())?.message).toBeUndefined();
    expect(none.sent).toHaveLength(0);
  });
});
