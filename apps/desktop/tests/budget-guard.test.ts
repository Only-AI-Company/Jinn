import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";
import type { AgentSession, AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import type { RhythmRecord, ThreadRecord } from "@shared/domain";

import { openJinnDatabase } from "../src/main/storage/database";
import { ConfigStore } from "../src/main/storage/configStore";
import { resolveJinnPaths } from "../src/main/storage/paths";
import { JinnRepositories } from "../src/main/storage/repositories";
import { RunLifecycleRepository } from "../src/main/storage/runLifecycleRepository";
import { computeCostUsd, createRunCostObserver, localDayStartIso, sumCostSince } from "../src/main/safety/budgetGuard";
import { validateUiConfigPatch } from "../src/main/safety/toolGrants";
import { startModelTurn } from "../src/main/pi/turnRunner";
import { RhythmScheduler } from "../src/main/scheduler/rhythmScheduler";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("Slice C v2 — cost accounting without enforcement (S1 松绑)", () => {
  it("computes USD cost accurately from per-million pricing and returns 0 when unconfigured", () => {
    expect(computeCostUsd(1_000, 500, { input: 1, output: 2 })).toBe(0.002);
    expect(computeCostUsd(1_000, 500, { input: 3, output: 15 })).toBe(0.0105);
    expect(computeCostUsd(10_000, 5_000, null)).toBe(0);
    expect(computeCostUsd(10_000, 5_000, {})).toBe(0);
  });

  it("records cost into telemetry but never asks the runner to stop, whatever the spend", async () => {
    const listeners = new Set<(event: AgentSessionEvent) => void>();
    let aborted = false;
    const fakeSession = {
      sessionId: "sess-budget",
      sessionFile: undefined,
      model: { cost: { input: 10, output: 20 } },
      subscribe(fn: (event: AgentSessionEvent) => void) {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      clearQueue: () => ({ steering: [] }),
      abort: async () => {
        aborted = true;
      },
      prompt: async () => {
        for (const fn of listeners) fn({ type: "agent_start" } as AgentSessionEvent);
        // 100k input @ $10/M = $1.00 — far above any old cap; the observer must still not stop it.
        for (const fn of listeners) {
          fn({
            type: "message_end",
            message: {
              role: "assistant",
              usage: { input: 100_000, output: 10_000 },
              stopReason: "stop",
            },
          } as unknown as AgentSessionEvent);
        }
      },
    } as unknown as AgentSession;

    let recordedCost = -1;
    const thread: ThreadRecord = {
      id: "thr-budget",
      title: "预算测试",
      partnerId: "boss",
      goalId: null,
      workspacePath: null,
      workspacePaths: [],
      piSessionPath: "",
      state: "active",
      pinned: false,
      updatedAt: new Date().toISOString(),
    };

    const running = startModelTurn(
      {
        thread,
        session: fakeSession,
        turnId: "turn-budget-1",
        modelId: "expensive-model",
        triggerSource: "user",
        startContextTokens: 100,
        observers: [createRunCostObserver({ pricing: { input: 10, output: 20 } })],
        emit: () => undefined,
        settle: async () => undefined,
        onSessionFileChanged: async () => undefined,
        abandon: async () => undefined,
        markUntrusted: () => undefined,
        recordTelemetry: async (rec) => {
          recordedCost = rec.costUsd ?? -1;
        },
      },
      { text: "run loop" },
    );

    const outcome = await running.outcome;
    expect(aborted).toBe(false);
    expect(outcome.status).toBe("completed");
    expect(recordedCost).toBeCloseTo(1.2, 6);
  });

  it("keeps rhythms running regardless of spend (no daily gate) while cost stats still aggregate", async () => {
    const dir = mkdtempSync(join(tmpdir(), "jinn-budget-rhythm-"));
    tempDirs.push(dir);
    const paths = resolveJinnPaths({ homeDir: join(dir, "home"), userDataDir: join(dir, "data") });
    const configStore = new ConfigStore(paths);
    configStore.ensureInitialized();
    configStore.updateConfig({
      rhythmsEnabled: true,
      // A budget configured for display must not block anything any more.
      budget: { dailyHardCapUsd: 0.01, onDailyCapExceeded: "pause_rhythms" },
    });

    const db = await openJinnDatabase(":memory:");
    try {
      const repos = new JinnRepositories(db.client);
      const lifecycle = new RunLifecycleRepository(db.client);
      const started = await lifecycle.startRun({
        threadId: "thr-1",
        partnerId: "boss",
        triggerSource: "user",
        modelId: "m1",
        startContextTokens: 100,
      });
      await lifecycle.finishRun(started.id, {
        threadId: "thr-1",
        partnerId: "boss",
        triggerSource: "user",
        modelId: "m1",
        startContextTokens: 100,
        totalInputTokens: 100_000,
        totalOutputTokens: 10_000,
        toolCalls: 0,
        toolErrors: 0,
        errorBreakdownJson: "{}",
        status: "completed",
        durationMs: 100,
        costUsd: 1.25,
      });

      const past = new Date(Date.now() - 60_000).toISOString();
      const agentRhythm: RhythmRecord = {
        id: "rhy-agent",
        goalId: null,
        partnerId: "boss",
        title: "每日商业巡检",
        cronExpr: "0 9 * * *",
        prompt: "巡检",
        enabled: true,
        lastRunAt: null,
        nextRunAt: past,
        consecutiveFailures: 0,
        lastError: null,
        dedupeKey: "k-agent",
      };
      const hostRhythm: RhythmRecord = {
        id: "rhy-host",
        goalId: null,
        partnerId: null,
        title: "同步收件箱",
        cronExpr: "*/15 * * * *",
        prompt: "",
        enabled: true,
        lastRunAt: null,
        nextRunAt: past,
        consecutiveFailures: 0,
        lastError: null,
        dedupeKey: "k-host",
        action: { kind: "inbox_sync", sourceId: "gmail", intervalMinutes: 15 },
      };
      await repos.upsertRhythm(agentRhythm);
      await repos.upsertRhythm(hostRhythm);

      const executed: string[] = [];
      const scheduler = new RhythmScheduler(
        configStore,
        { notify: () => undefined },
        repos,
        async (rhythm) => {
          executed.push(rhythm.id);
        },
        30_000,
        () => new Date(),
      );

      await scheduler.tick(new Date());
      await scheduler.whenIdle();

      // Today's spend ($1.25) exceeds the configured $0.01 cap: both rhythms still run, nothing pauses.
      expect(executed).toContain("rhy-agent");
      expect(executed).toContain("rhy-host");
      const updatedAgent = await repos.getRhythm("rhy-agent");
      expect(updatedAgent?.enabled).toBe(true);
      expect(updatedAgent?.lastStatus).not.toBe("skipped");

      // Telemetry summary aggregates total / today / week cost and UI config allows patching `budget`
      const summary = await repos.getTelemetrySummary();
      expect(summary.totalCostUsd).toBeCloseTo(1.25, 6);
      expect(summary.todayCostUsd).toBeCloseTo(1.25, 6);
      expect(summary.weekCostUsd).toBeCloseTo(1.25, 6);
      expect(() => validateUiConfigPatch({ budget: { dailyHardCapUsd: 5 } })).not.toThrow();
      const spentToday = await sumCostSince(db.client, localDayStartIso());
      expect(spentToday).toBeCloseTo(1.25, 6);
    } finally {
      db.close();
    }
  });
});
