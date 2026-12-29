import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentSession, AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import type { RhythmRecord, ThreadRecord } from "@shared/domain";
import { createCommercialWiring } from "../src/main/lifecycle/commercialWiring";
import { recoveryNotices } from "../src/main/lifecycle/startupRecovery";
import { startThreadTurn } from "../src/main/pi/threadTurn";
import type { TurnObserverFactory } from "../src/main/pi/sessionHost";
import { TurnTrustRegistry } from "../src/main/pi/turnTrust";
import type { ActiveThreadSession, WarmSessionPool } from "../src/main/pi/warmSessionPool";
import { RhythmScheduler } from "../src/main/scheduler/rhythmScheduler";
import { ConfigStore } from "../src/main/storage/configStore";
import { openJinnDatabase } from "../src/main/storage/database";
import { resolveJinnPaths } from "../src/main/storage/paths";
import { JinnRepositories } from "../src/main/storage/repositories";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("Commercial wiring — run lifecycle & budget guard", () => {
  it("reconciles interrupted runs at boot, wires budget + lifecycle + browser metrics on turns, and guards rhythms", async () => {
    const dir = mkdtempSync(join(tmpdir(), "jinn-commercial-wiring-"));
    dirs.push(dir);
    const paths = resolveJinnPaths({ homeDir: join(dir, "home"), userDataDir: join(dir, "data") });
    const configStore = new ConfigStore(paths);
    configStore.ensureInitialized();
    configStore.updateConfig({
      rhythmsEnabled: true,
      budget: {
        perRunHardCapUsd: 2.0,
        dailyHardCapUsd: 0.5,
        onDailyCapExceeded: "pause_rhythms",
      },
    });

    const db = await openJinnDatabase(paths.databaseFile);
    try {
      const repos = new JinnRepositories(db.client);
      // Seed one stale running row from a simulated previous crash
      await db.client.execute({
        sql: `INSERT INTO run_telemetry (id, thread_id, partner_id, trigger_source, model_id, status, created_at, started_at, last_step_summary)
              VALUES ('tel-crashed', 'thr-old', 'boss', 'rhythm', 'm1', 'running', '2026-12-10T00:00:00Z', '2026-12-10T00:00:00Z', '调用 gmail_search')`,
      });

      let observerFactory: TurnObserverFactory | undefined;
      const notifiedDomains: string[] = [];
      const notices: { title: string; body: string }[] = [];

      const wiring = createCommercialWiring({
        db: db.client,
        paths,
        configStore,
        repos,
        sessionHost: {
          setTurnObserverFactory: (factory) => {
            observerFactory = factory;
          },
        },
        extensionManager: {},
        domainChanges: {
          notify: (domain) => notifiedDomains.push(domain),
        },
        notify: (n) => notices.push({ title: n.title, body: n.body }),
        browserAccount: () => JSON.stringify({ browserCalls: 2 }),
      });

      // 1. Startup recovery marks stale running row as interrupted and surfaces an actionable recovery notice
      const interruptedCheck = await wiring.interruptedRunsRecovery;
      expect(interruptedCheck).toEqual({
        ok: true,
        count: 1,
        interruptedRuns: [{ runId: "tel-crashed", threadId: "thr-old", lastStepSummary: "调用 gmail_search" }],
      });
      const cards = recoveryNotices({ ok: true, count: 0 }, { ok: true, count: 0 }, interruptedCheck);
      expect(cards).toContainEqual(
        expect.objectContaining({
          title: "有 1 次运行上次异常中断",
          action: "continue-thread",
          actionLabel: "继续执行",
          threadId: "thr-old",
        }),
      );
      expect((await wiring.runLifecycle.getRun("tel-crashed"))?.status).toBe("interrupted");

      // 2. Turn observers record costUsd + browserJson + lastStepSummary via live lifecycle row
      const listeners = new Set<(event: AgentSessionEvent) => void>();
      const fakeSession = {
        sessionId: "sess-w1",
        sessionFile: undefined,
        sessionManager: {
          getEntries: () => [],
          appendCustomEntry: () => "",
          getSessionId: () => "sess-w1",
        },
        model: { cost: { input: 5, output: 10 } },
        subscribe(fn: (event: AgentSessionEvent) => void) {
          listeners.add(fn);
          return () => listeners.delete(fn);
        },
        clearQueue: () => ({ steering: [] }),
        abort: async () => undefined,
        prompt: async () => {
          for (const fn of listeners) fn({ type: "agent_start" } as AgentSessionEvent);
          for (const fn of listeners) {
            fn({ type: "tool_execution_start", toolCallId: "t1", toolName: "grep", args: {} } as AgentSessionEvent);
            fn({ type: "tool_execution_end", toolCallId: "t1", toolName: "grep", isError: false, result: "ok" } as AgentSessionEvent);
            // 100k input @ $5/M + 10k output @ $10/M = $0.60 (exceeds daily $0.50 cap, under per-run $2.00 cap)
            fn({
              type: "message_end",
              message: { role: "assistant", usage: { input: 100_000, output: 10_000 }, stopReason: "stop" },
            } as unknown as AgentSessionEvent);
          }
        },
      } as unknown as AgentSession;

      const thread: ThreadRecord = {
        id: "thr-live",
        title: "实测对话",
        partnerId: "boss",
        goalId: "goal-1",
        workspacePath: null,
        workspacePaths: [],
        piSessionPath: "",
        state: "active",
        pinned: false,
        updatedAt: new Date().toISOString(),
      };
      const active = { session: fakeSession, cwd: dir, workspaces: [], running: true, disposeAfterTurn: false, lastUsedAt: Date.now() } as unknown as ActiveThreadSession;
      const input = {
        thread,
        modelId: "provider/test-model",
        triggerSource: "user" as const,
        startContextTokens: 500,
        goalId: "goal-1",
        text: "go",
        images: undefined,
      };
      let fallbackTelemetryCalled = false;
      const running = startThreadTurn(
        {
          sessions: { retire: () => undefined, trim: async () => undefined, forget: () => undefined } as unknown as WarmSessionPool,
          turnTrust: new TurnTrustRegistry(),
          emitEvent: () => undefined,
          reconcileThreadState: async () => undefined,
          recordTelemetry: async () => {
            fallbackTelemetryCalled = true;
          },
          bindSessionFile: async () => undefined,
          observers: observerFactory?.(active, "turn-w1", input),
        },
        active,
        "turn-w1",
        input,
      );
      expect((await running.outcome).status).toBe("completed");
      expect(fallbackTelemetryCalled).toBe(false);

      const summary = await repos.getTelemetrySummary();
      const liveRow = summary.recentRuns.find((r) => r.turnId === "turn-w1");
      expect(liveRow?.costUsd).toBeCloseTo(0.6, 6);
      expect(liveRow?.lastStepSummary).toBe("grep 已完成");
      expect(JSON.parse(liveRow?.browserJson ?? "{}")).toMatchObject({ browserCalls: 2 });

      // 3. S1 松绑: no interception left in the wiring — none of the turn observers ever stops a run,
      // whatever the spend; cost is recorded instead (createRunCostObserver, no requestStop call).
      const stopping = observerFactory?.(active, "turn-w1", input)!.some((observer) =>
        typeof (observer as unknown as { onEvent?: unknown }).onEvent === "function" &&
        (() => {
          let stopped = false;
          (observer as unknown as { onEvent: (e: unknown, c: { totalInputTokens: number; totalOutputTokens: number }, stop: () => void) => void })
            .onEvent({ type: "message_end" }, { totalInputTokens: 10_000_000, totalOutputTokens: 10_000_000 }, () => { stopped = true; });
          return stopped;
        })(),
      );
      expect(stopping).toBe(false);
    } finally {
      db.close();
    }
  });
});
