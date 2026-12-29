import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FAILURES_BEFORE_PAUSE, PAUSED_AFTER_FAILURES, triggerByHand } from "@jinn/host-sdk";
import { rhythmTriggerOutcome } from "../../../packages/pi-ext-memory/src/rhythmTrigger";
import { expectLog } from "./helpers/strictLogs";
import { computeNextCronTime, DEFAULT_MAX_CONCURRENT_RHYTHMS, RhythmRunError, RhythmScheduler } from "../src/main/scheduler/rhythmScheduler";
import { createRhythmWake, resolveRhythmTimeoutMs } from "../src/main/scheduler/rhythmWake";
import { ConfigStore } from "../src/main/storage/configStore";
import { openJinnDatabase } from "../src/main/storage/database";
import { resolveJinnPaths } from "../src/main/storage/paths";
import { JinnRepositories } from "../src/main/storage/repositories";
import type { RhythmRecord } from "../src/shared/domain";

/**
 * The scheduler's two promises: a due rhythm is claimed exactly once however many ticks, triggers or
 * restarts overlap, and "when is the next run" is answered by `cron-parser` rather than a hand-written
 * parser. Real in-memory SQLite, real clock values passed in; nothing sleeps.
 */

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function rhythm(overrides: Partial<RhythmRecord> = {}): RhythmRecord {
  return {
    id: "rhy-a",
    goalId: null,
    partnerId: "boss",
    title: "Probe",
    cronExpr: "0 * * * *",
    prompt: "check",
    enabled: true,
    lastRunAt: null,
    nextRunAt: "2026-12-04T01:00:00.000Z",
    consecutiveFailures: 0,
    lastError: null,
    dedupeKey: "rhy-a",
    ...overrides,
  };
}

async function rig() {
  const dir = mkdtempSync(join(tmpdir(), "jinn-rhythm-"));
  tempDirs.push(dir);
  const paths = resolveJinnPaths({ homeDir: dir, userDataDir: join(dir, "data") });
  const store = new ConfigStore(paths);
  store.ensureInitialized();
  const db = await openJinnDatabase(":memory:");
  const repos = new JinnRepositories(db.client);
  return { paths, store, repos, close: () => db.close() };
}

describe("S1 OL-3 rhythm wall-clock ceiling (R-6 regression guard)", () => {
  it("sets no timeout unless the rhythm explicitly configured timeoutMinutes", () => {
    expect(resolveRhythmTimeoutMs({})).toBeUndefined();
    expect(resolveRhythmTimeoutMs({ timeoutMinutes: null })).toBeUndefined();
    expect(resolveRhythmTimeoutMs({ timeoutMinutes: undefined })).toBeUndefined();
    expect(resolveRhythmTimeoutMs({ timeoutMinutes: 0 })).toBeUndefined();
    expect(resolveRhythmTimeoutMs({ timeoutMinutes: Number.NaN })).toBeUndefined();
    expect(resolveRhythmTimeoutMs({ timeoutMinutes: 20 })).toBe(20 * 60_000);
    expect(resolveRhythmTimeoutMs({ timeoutMinutes: 7.5 })).toBe(450_000);
  });
});

describe("RhythmScheduler: claiming is exactly once", () => {
  it("returns from a manual UI start after the claim is persisted while the Agent run remains active", async () => {
    const { store, repos, close } = await rig();
    try {
      await repos.upsertRhythm(rhythm());
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      let started = false;
      const scheduler = new RhythmScheduler(store, { notify: () => undefined }, repos, async () => {
        started = true;
        await gate;
      });

      await scheduler.startNow("rhy-a");

      expect(started).toBe(true);
      expect(scheduler.inflightIds()).toContain("rhy-a");
      expect((await repos.getRhythm("rhy-a"))?.runningSince).not.toBeNull();
      release();
      await scheduler.whenIdle();
    } finally {
      close();
    }
  });

  it("does not double-claim when a manual start wins during the scheduled workspace lookup", async () => {
    const { store, repos, close } = await rig();
    try {
      await repos.upsertRhythm(rhythm({ goalId: "goal-race" }));
      let enterLookup!: () => void;
      let releaseLookup!: () => void;
      const lookupEntered = new Promise<void>((resolve) => { enterLookup = resolve; });
      const lookupGate = new Promise<void>((resolve) => { releaseLookup = resolve; });
      vi.spyOn(repos, "getGoal").mockImplementation(async () => {
        enterLookup();
        await lookupGate;
        return null;
      });
      let releaseRun!: () => void;
      const runGate = new Promise<void>((resolve) => { releaseRun = resolve; });
      let executions = 0;
      const scheduler = new RhythmScheduler(store, { notify: () => undefined }, repos, async () => {
        executions += 1;
        await runGate;
      });

      const tick = scheduler.tick(new Date("2026-12-04T01:00:30.000Z"));
      await lookupEntered;
      await scheduler.startNow("rhy-a");
      expect(executions).toBe(1);

      releaseLookup();
      await expect(tick).resolves.toEqual([]);
      expect(executions).toBe(1);
      releaseRun();
      await scheduler.whenIdle();
    } finally {
      vi.restoreAllMocks();
      close();
    }
  });

  it("records a failed run when persisting its bound conversation fails", async () => {
    const { store, repos, close } = await rig();
    try {
      await repos.upsertRhythm(rhythm());
      const updateRunState = repos.updateRhythmRunState.bind(repos);
      vi.spyOn(repos, "updateRhythmRunState").mockImplementation(async (id, state) => {
        if (state.lastThreadId) throw new Error("thread binding write failed");
        return updateRunState(id, state);
      });
      const scheduler = new RhythmScheduler(store, { notify: () => undefined }, repos, async (_due, ctx) => {
        await ctx?.onThreadBound("thr-rhy-a");
      });

      await scheduler.startNow("rhy-a");
      await scheduler.whenIdle();

      const saved = await repos.getRhythm("rhy-a");
      expect(saved?.lastStatus).toBe("failed");
      expect(saved?.lastError).toContain("thread binding write failed");
    } finally {
      vi.restoreAllMocks();
      close();
    }
  });

  it("runs each of two rhythms due at the same moment exactly once, across overlapping ticks", async () => {
    const { store, repos, close } = await rig();
    try {
      store.updateConfig({ maxConcurrentRhythms: 2 });
      await repos.upsertRhythm(rhythm({ id: "rhy-a", dedupeKey: "rhy-a" }));
      await repos.upsertRhythm(rhythm({ id: "rhy-b", dedupeKey: "rhy-b", title: "Second" }));
      const executions: string[] = [];
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const scheduler = new RhythmScheduler(store, { notify: () => undefined }, repos, async (due) => {
        executions.push(due.id);
        await gate;
      });

      const now = new Date("2026-12-04T09:00:30.000Z");
      // Three ticks land while the first is still claiming; a manual trigger joins in as well.
      const [first, second, third] = await Promise.all([scheduler.tick(now), scheduler.tick(now), scheduler.tick(now)]);
      // Both runs are held at the gate, so a manual trigger finds the rhythm busy.
      await expect(scheduler.triggerNow("rhy-a")).rejects.toThrow(/正在运行中/);
      release();
      await scheduler.whenIdle();

      expect([...first].sort()).toEqual(["rhy-a", "rhy-b"]);
      // The two later ticks share the first pass's claim instead of racing it — same ids, not new ones.
      expect([...second].sort()).toEqual(["rhy-a", "rhy-b"]);
      expect([...third].sort()).toEqual(["rhy-a", "rhy-b"]);
      expect(executions.sort()).toEqual(["rhy-a", "rhy-b"]);
      // A further tick at the same moment finds nothing due: both slots were written as taken.
      expect(await scheduler.tick(now)).toEqual([]);
      expect(executions).toHaveLength(2);
    } finally {
      close();
    }
  });

  it("records the slot as taken before the run, so a restart mid-run does not fire it again", async () => {
    const { store, repos, close } = await rig();
    try {
      await repos.upsertRhythm(rhythm());
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const scheduler = new RhythmScheduler(store, { notify: () => undefined }, repos, async () => {
        await gate;
      });
      const now = new Date("2026-12-04T09:00:30.000Z");
      await scheduler.tick(now);
      // The run is still going: the row already says this slot ran.
      const duringRun = await repos.getRhythm("rhy-a");
      expect(duringRun?.lastRunAt).toBe(now.toISOString());
      expect(new Date(duringRun!.nextRunAt!).getTime()).toBeGreaterThan(now.getTime());
      release();
      await scheduler.whenIdle();

      // What a restart sees: nothing in flight in this process, the row as written.
      const restarted = new RhythmScheduler(store, { notify: () => undefined }, repos, async () => {
        throw new Error("must not run");
      });
      expect(await restarted.tick(now)).toEqual([]);
    } finally {
      close();
    }
  });

  it("counts the next run from when the run ended, not from when it started", async () => {
    const { store, repos, close } = await rig();
    try {
      await repos.upsertRhythm(rhythm({ cronExpr: "*/5 * * * *", nextRunAt: "2026-12-04T09:00:00.000Z" }));
      let now = new Date("2026-12-04T09:00:20.000Z");
      const scheduler = new RhythmScheduler(
        store,
        { notify: () => undefined },
        repos,
        async () => {
          // The run takes 12 minutes: it spans the 09:05 and 09:10 slots.
          now = new Date("2026-12-04T09:12:20.000Z");
        },
        30_000,
        () => now,
      );
      await scheduler.tick(now);
      await scheduler.whenIdle();
      const after = await repos.getRhythm("rhy-a");
      // Skipped slots are not caught up: the next run is the first one after the run ended.
      expect(after?.nextRunAt).toBe("2026-12-04T09:15:00.000Z");
    } finally {
      close();
    }
  });
});

describe("computeNextCronTime: cron-parser answers, the host only narrows the accepted forms", () => {
  const after = new Date("2026-12-05T10:00:00"); // Saturday, local time
  const nextHour = (expression: string): string | null => {
    const next = computeNextCronTime(expression, after);
    return next ? `${next.getDay()} ${next.getHours()}:${String(next.getMinutes()).padStart(2, "0")}` : null;
  };

  it("accepts what the product documents: five fields, including step-with-start, names and 7", () => {
    expect(nextHour("5/15 9 * * *")).toBe("0 9:05"); // Sunday, first at :05, then every 15 minutes
    expect(nextHour("0 9 * * MON-FRI")).toBe("1 9:00"); // Monday
    expect(nextHour("0 9 * * 7")).toBe("0 9:00"); // Sunday, the cron-parser spelling of 0
    expect(nextHour("0 9 * * 1-5")).toBe("1 9:00");
    expect(nextHour("@daily")).toBe("0 0:00"); // Sunday at midnight
  });

  it("finds a leap day four years out", () => {
    const leapDay = computeNextCronTime("0 0 29 2 *", new Date("2026-03-01T00:00:00"));
    expect(leapDay && [leapDay.getFullYear(), leapDay.getMonth(), leapDay.getDate()]).toEqual([2028, 1, 29]);
  });

  it("is strictly after the given moment and never returns the moment itself", () => {
    const at = new Date("2026-12-05T09:00:00");
    expect(computeNextCronTime("0 9 * * *", at)?.getTime()).toBeGreaterThan(at.getTime());
  });

  it("refuses what is not a documented schedule instead of guessing one", () => {
    expect(computeNextCronTime("61 9 * * *", after)).toBeNull();
    expect(computeNextCronTime("not a cron", after)).toBeNull();
    expect(computeNextCronTime("* * * *", after)).toBeNull();
    expect(computeNextCronTime("", after)).toBeNull();
    expect(computeNextCronTime("0 0 31 2 *", after)).toBeNull();
  });
});

describe("Rhythm wake: where a due run goes", () => {
  it("never cuts into a thread that is in the middle of a turn: the run goes to the rhythm's own thread", async () => {
    const { paths, repos, close } = await rig();
    try {
      await repos.upsertThread({
        id: "thr-goal",
        title: "目标对话",
        partnerId: "boss",
        goalId: "goal-1",
        workspacePath: null,
        workspacePaths: [],
        piSessionPath: join(paths.sessionsDir, "thr-goal.jsonl"),
        state: "idle",
        pinned: false,
        updatedAt: new Date().toISOString(),
      });
      await repos.upsertGoal({
        id: "goal-1",
        title: "目标",
        objective: "",
        successCriteria: "",
        boundaries: "",
        stage: "启动中",
        status: "active",
        workspacePath: null,
        threadId: "thr-goal",
        assets: [],
      });
      const sent: { threadId: string; triggerSource?: string }[] = [];
      let busy = true;
      const wake = createRhythmWake({
        paths,
        repos,
        sessionHost: {
          isTurnRunning: () => busy,
          sendMessage: async (input) => {
            sent.push({ threadId: input.threadId, triggerSource: input.triggerSource });
          },
        },
      });

      // Busy: not the goal thread.
      await wake(rhythm({ goalId: "goal-1", id: "rhy-goal" }));
      // Idle again: back to the goal thread.
      busy = false;
      await wake(rhythm({ goalId: "goal-1", id: "rhy-goal" }));

      // The first run created the rhythm's own lane with a plain generated id; the second reused it.
      const lane = await repos.getThreadByRhythmId("rhy-goal");
      expect(lane).toMatchObject({ title: "定时任务：Probe", goalId: "goal-1", rhythmId: "rhy-goal" });
      expect(lane?.id.startsWith("thr-rhy-")).toBe(false);
      expect(sent.map((entry) => entry.threadId)).toEqual([lane!.id, "thr-goal"]);
      expect(sent.every((entry) => entry.triggerSource === "rhythm")).toBe(true);
      expect((await repos.listThreads()).length).toBe(2);
    } finally {
      close();
    }
  });
});

describe("RhythmScheduler: when idle means idle", () => {
  it("whenIdle resolves only after every claimed run has settled its row", async () => {
    const { store, repos, close } = await rig();
    try {
      await repos.upsertRhythm(rhythm({ cronExpr: "0 9 * * *", nextRunAt: "2026-12-04T09:00:00.000Z" }));
      let settled = 0;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const scheduler = new RhythmScheduler(store, { notify: () => undefined }, repos, async () => {
        await gate;
        settled += 1;
      });
      await scheduler.tick(new Date("2026-12-04T09:00:05.000Z"));
      let idleResolved = false;
      const idle = scheduler.whenIdle().then(() => {
        idleResolved = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(idleResolved).toBe(false);
      expect(scheduler.inflightIds()).toEqual(["rhy-a"]);
      release();
      await idle;
      expect(settled).toBe(1);
      expect(scheduler.inflightIds()).toEqual([]);
      expect((await repos.getRhythm("rhy-a"))?.lastRunAt).toBe("2026-12-04T09:00:05.000Z");
    } finally {
      close();
    }
  });
});


/** A scheduler whose runner parks until cancelled, so concurrency can be observed. */
function schedulerOf(
  store: ConfigStore,
  repos: JinnRepositories,
  now: Date,
): { scheduler: RhythmScheduler; claimed: string[] } {
  const claimed: string[] = [];
  const scheduler = new RhythmScheduler(
    store,
    { notify: () => undefined },
    repos,
    async (rhythm, ctx) => {
      claimed.push(rhythm.id);
      // Park until cancelled (cancelAll must be able to end the run) or the failsafe fires.
      await new Promise<void>((resolve) => {
        const done = () => resolve();
        const timer = setTimeout(done, 60_000);
        ctx?.signal.addEventListener("abort", () => {
          clearTimeout(timer);
          done();
        }, { once: true });
      });
    },
    30_000,
    () => now,
  );
  return { scheduler, claimed };
}

describe("P0-3 Rhythm reliability: fail-closed claim, global concurrency, IANA/DST, true turn end, cancel, restart reconcile", () => {
  it("defaults the global concurrency to 3 (S1 松绑)", () => {
    expect(DEFAULT_MAX_CONCURRENT_RHYTHMS).toBe(3);
  });

  it("runs three due rhythms at once on the default config and holds the fourth (S1 行为断言)", async () => {
    const { store, repos, close } = await rig();
    try {
      // Default config: maxConcurrentRhythms = 3 (no explicit override).
      expect(store.getConfig().maxConcurrentRhythms).toBe(3);
      const ids = ["rhy-a", "rhy-b", "rhy-c", "rhy-d"];
      for (const [i, id] of ids.entries()) {
        await repos.upsertRhythm(rhythm({ id, dedupeKey: id, nextRunAt: `2026-12-04T08:0${i}:00.000Z` }));
      }
      const now = new Date("2026-12-04T09:00:00.000Z");
      const first = schedulerOf(store, repos, now);
      try {
        const claimedIds = await first.scheduler.tick(now);
        expect([...claimedIds].sort()).toEqual(["rhy-a", "rhy-b", "rhy-c"]);
        expect([...first.scheduler.inflightIds()].sort()).toEqual(["rhy-a", "rhy-b", "rhy-c"]);
        // The fourth waits: a second tick must not claim past the ceiling.
        expect(await first.scheduler.tick(now)).toEqual([]);
      } finally {
        await first.scheduler.cancelAll();
        await first.scheduler.whenIdle();
      }
    } finally {
      close();
    }
  });

  it("enforces the configured global concurrency of 1 when multiple rhythms are due simultaneously (default is now 3)", async () => {
    const { store, repos, close } = await rig();
    try {
      store.updateConfig({ maxConcurrentRhythms: 1 });
      await repos.upsertRhythm(rhythm({ id: "rhy-1", dedupeKey: "rhy-1", nextRunAt: "2026-12-04T08:00:00.000Z" }));
      await repos.upsertRhythm(rhythm({ id: "rhy-2", dedupeKey: "rhy-2", nextRunAt: "2026-12-04T08:01:00.000Z" }));
      let active = 0;
      let peakActive = 0;
      const order: string[] = [];
      let releaseFirst!: () => void;
      const firstGate = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      const scheduler = new RhythmScheduler(store, { notify: () => undefined }, repos, async (due) => {
        active += 1;
        peakActive = Math.max(peakActive, active);
        order.push(due.id);
        if (due.id === "rhy-1") await firstGate;
        active -= 1;
      });

      const now = new Date("2026-12-04T09:00:00.000Z");
      const firstTick = await scheduler.tick(now);
      expect(firstTick).toEqual(["rhy-1"]);
      expect(scheduler.inflightIds()).toEqual(["rhy-1"]);
      // While rhy-1 is running, a second tick MUST NOT claim rhy-2 (global ceiling = 1).
      expect(await scheduler.tick(now)).toEqual([]);
      // Manual trigger also respects the global concurrency ceiling.
      await expect(scheduler.triggerNow("rhy-2")).rejects.toThrow(/全局并发上限/);

      releaseFirst();
      await scheduler.whenIdle();
      // Next tick picks up rhy-2 cleanly.
      expect(await scheduler.tick(now)).toEqual(["rhy-2"]);
      await scheduler.whenIdle();
      expect(peakActive).toBe(1);
      expect(order).toEqual(["rhy-1", "rhy-2"]);
    } finally {
      close();
    }
  });

  it("does not write a run that finished as one that failed when only its record could not be written", async () => {
    expectLog("could not record how rhy-finished ended");
    const { store, repos, close } = await rig();
    try {
      await repos.upsertRhythm(rhythm({ id: "rhy-finished", dedupeKey: "rhy-finished" }));
      const brokenRepos = Object.create(repos) as JinnRepositories;
      brokenRepos.updateRhythmRunState = async (id: string, state: Parameters<JinnRepositories["updateRhythmRunState"]>[1]) => {
        // Only the write that says the run finished fails; the one before it, the claim, is kept.
        if (state.lastStatus === "completed") throw new Error("SQLITE_BUSY: database is locked");
        return repos.updateRhythmRunState(id, state);
      };
      const scheduler = new RhythmScheduler(store, { notify: () => undefined }, brokenRepos, async () => undefined);
      await scheduler.tick(new Date("2026-12-04T09:00:00.000Z"));
      await scheduler.whenIdle();
      const row = await repos.getRhythm("rhy-finished");
      // Until 2026-12-14 the database's own error became the run's reason, and three such hiccups switched the rhythm off.
      expect(row?.lastStatus).not.toBe("failed");
      expect(row?.lastError).toBeNull();
      expect(row?.consecutiveFailures).toBe(0);
    } finally {
      close();
    }
  });

  it("runs a rhythm again whose earlier run left it marked as running, when nothing of it is in flight", async () => {
    const { store, repos, close } = await rig();
    try {
      await repos.upsertRhythm(rhythm({ id: "rhy-stale", dedupeKey: "rhy-stale" }));
      // What a run leaves whose outcome could not be written: nothing is in flight, and the row says something is.
      await repos.updateRhythmRunState("rhy-stale", { runningSince: "2026-12-04T01:00:00.000Z", lastRunAt: "2026-12-04T01:00:00.000Z" });
      let executions = 0;
      const scheduler = new RhythmScheduler(
        store,
        { notify: () => undefined },
        repos,
        async () => {
          executions += 1;
        },
        30_000,
        () => new Date("2026-12-04T09:00:30.000Z"),
        { beforeAgentClaim: async () => ({ allow: true }) },
      );
      // Until 2026-12-14 the mark kept the rhythm from ever running again until the app was restarted.
      expect(await scheduler.tick(new Date("2026-12-04T09:00:30.000Z"))).toEqual(["rhy-stale"]);
      await scheduler.whenIdle();
      expect(executions).toBe(1);
    } finally {
      close();
    }
  });

  it("ends a run whose outcome cannot be written without leaving a rejected promise behind", async () => {
    expectLog("could not record how rhy-unrecorded ended");
    const { store, repos, close } = await rig();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => { unhandled.push(reason); };
    process.on("unhandledRejection", onUnhandled);
    try {
      await repos.upsertRhythm(rhythm({ id: "rhy-unrecorded" }));
      const brokenRepos = Object.create(repos) as JinnRepositories;
      brokenRepos.updateRhythmRunState = async (id: string, state: Parameters<JinnRepositories["updateRhythmRunState"]>[1]) => {
        if (state.lastStatus !== undefined) throw new Error("disk full");
        return repos.updateRhythmRunState(id, state);
      };
      let executed = 0;
      const scheduler = new RhythmScheduler(store, { notify: () => undefined }, brokenRepos, async () => {
        executed += 1;
        throw new Error("the model failed");
      });
      await scheduler.tick(new Date("2026-12-04T09:00:00.000Z"));
      await scheduler.whenIdle();
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(executed).toBe(1);
      expect(unhandled).toEqual([]);
      // The row still says the rhythm is running, which the next start reads as "needs a check".
      expect((await repos.getRhythm("rhy-unrecorded"))?.runningSince).toEqual(expect.any(String));
    } finally {
      process.off("unhandledRejection", onUnhandled);
      close();
    }
  });

  it("is fail-closed when persisting the claimed slot fails — executor never starts", async () => {
    expectLog("claim persistence failed for rhy-fail-claim");
    const { store, repos, close } = await rig();
    try {
      await repos.upsertRhythm(rhythm({ id: "rhy-fail-claim" }));
      let executed = 0;
      const brokenRepos = Object.create(repos) as JinnRepositories;
      brokenRepos.updateRhythmRunState = async () => {
        throw new Error("SQLITE_BUSY: database is locked");
      };
      const scheduler = new RhythmScheduler(store, { notify: () => undefined }, brokenRepos, async () => {
        executed += 1;
      });
      await scheduler.tick(new Date("2026-12-04T09:00:00.000Z"));
      await scheduler.whenIdle();
      expect(executed).toBe(0);
      await expect(scheduler.triggerNow("rhy-fail-claim")).rejects.toThrow(/SQLITE_BUSY/);
      expect(executed).toBe(0);
    } finally {
      close();
    }
  });

  it("honors explicit IANA timezones including DST transitions and rejects invalid timezone strings", () => {
    // 2026-03-08 02:00 America/New_York is spring-forward (UTC-5 -> UTC-4).
    // Asking for 09:00 America/New_York on 2026-03-08 after 06:00Z (01:00 EST) must land at 13:00Z (09:00 EDT).
    const nySpring = computeNextCronTime("0 9 * * *", new Date("2026-03-08T06:00:00.000Z"), "America/New_York");
    expect(nySpring?.toISOString()).toBe("2026-03-08T13:00:00.000Z");

    // 2026-11-01 America/New_York is fall-back (UTC-4 -> UTC-5).
    // 09:00 America/New_York on 2026-11-01 must land at 14:00Z (09:00 EST).
    const nyFall = computeNextCronTime("0 9 * * *", new Date("2026-11-01T05:00:00.000Z"), "America/New_York");
    expect(nyFall?.toISOString()).toBe("2026-11-01T14:00:00.000Z");

    // Same cron 09:00 in Asia/Shanghai (UTC+8) lands at 01:00Z.
    const shanghai = computeNextCronTime("0 9 * * *", new Date("2026-12-04T00:00:00.000Z"), "Asia/Shanghai");
    expect(shanghai?.toISOString()).toBe("2026-12-04T01:00:00.000Z");

    // Invalid timezone is rejected instead of silently guessed.
    expect(computeNextCronTime("0 9 * * *", new Date("2026-12-04T00:00:00.000Z"), "Mars/Olympus")).toBeNull();
  });

  it("awaits real TurnOutcome via acceptMessage: steered/cancelled/timedOut/failed never mark success", async () => {
    const { paths, repos, close } = await rig();
    try {
      let mode: "steered" | "cancelled" | "timeout" | "failed" | "completed" = "steered";
      let stopCalled = 0;
      const wake = createRhythmWake({
        paths,
        repos,
        sessionHost: {
          isTurnRunning: () => false,
          sendMessage: async () => undefined,
          stop: async () => {
            stopCalled += 1;
          },
          acceptMessage: async () => {
            if (mode === "steered") return { kind: "steered" };
            if (mode === "cancelled") return { kind: "started", outcome: Promise.resolve({ status: "cancelled" }) };
            if (mode === "timeout") return { kind: "started", outcome: Promise.resolve({ status: "failed", timedOut: true, error: "timed out" }) };
            if (mode === "failed") return { kind: "started", outcome: Promise.resolve({ status: "failed", error: "provider 500" }) };
            return { kind: "started", outcome: Promise.resolve({ status: "completed" }) };
          },
        },
      });
      const r = rhythm({ id: "rhy-outcome" });
      await expect(wake(r)).rejects.toThrow(/注入/);
      mode = "cancelled";
      await expect(wake(r)).rejects.toBeInstanceOf(RhythmRunError);
      mode = "timeout";
      await expect(wake(r)).rejects.toMatchObject({ kind: "timeout" });
      mode = "failed";
      await expect(wake(r)).rejects.toThrow(/provider 500/);
      mode = "completed";
      await expect(wake(r)).resolves.toBeUndefined();
      expect(stopCalled).toBe(0);
    } finally {
      close();
    }
  });

  it("says in the rhythm's own record how a run that parked a step for the person ended", async () => {
    const { paths, repos, close } = await rig();
    try {
      const wakeWith = (outcome: { readonly status: "completed"; readonly deferredToolCalls?: number; readonly toolErrors?: number }) =>
        createRhythmWake({
          paths,
          repos,
          sessionHost: {
            isTurnRunning: () => false,
            sendMessage: async () => undefined,
            acceptMessage: async () => ({ kind: "started", outcome: Promise.resolve(outcome) }),
          },
        });
      // Nobody was watching, so the step was handed back: the rest ran. That is how the run ended.
      await expect(wakeWith({ status: "completed", deferredToolCalls: 1 })(rhythm({ id: "rhy-parked-1" }))).resolves.toEqual({
        needsUser: true,
        warning: "其余步骤已完成，有 1 步在等你决定；要做哪一步，到这个对话里回复。",
      });
      // What else went wrong is still said, after it.
      await expect(wakeWith({ status: "completed", deferredToolCalls: 2, toolErrors: 1 })(rhythm({ id: "rhy-parked-2" }))).resolves.toEqual({
        needsUser: true,
        // With something else to report, the rest is not said to be done.
        warning: "有 2 步在等你决定；中途另有 1 次工具失败（请检查运行记录）。",
      });
      // A run with nothing parked ends as it always did.
      await expect(wakeWith({ status: "completed" })(rhythm({ id: "rhy-parked-3" }))).resolves.toBeUndefined();
    } finally {
      close();
    }
  });

  it("a run that parked a step ends the rhythm as needs_user: not a failure, and not a clean completion", async () => {
    const { paths, store, repos, close } = await rig();
    try {
      const wake = createRhythmWake({
        paths,
        repos,
        sessionHost: {
          isTurnRunning: () => false,
          sendMessage: async () => undefined,
          acceptMessage: async () => ({ kind: "started", outcome: Promise.resolve({ status: "completed", deferredToolCalls: 1 }) }),
        },
      });
      await repos.upsertRhythm(rhythm({ id: "rhy-parked", dedupeKey: "rhy-parked", title: "日报" }));
      const settled: string[] = [];
      const scheduler = new RhythmScheduler(store, { notify: () => undefined }, repos, wake, 30_000, () => new Date("2026-12-04T09:00:30.000Z"), {
        onRunSettled: (_rhythm, outcome) => settled.push(outcome.status),
      });
      await scheduler.tick(new Date("2026-12-04T09:00:30.000Z"));
      await scheduler.whenIdle();

      const after = await repos.getRhythm("rhy-parked");
      expect(after?.lastStatus).toBe("needs_user");
      expect(after?.lastError).toBe("其余步骤已完成，有 1 步在等你决定；要做哪一步，到这个对话里回复。");
      // It reached its end: no strike against it, and it is still on its schedule.
      expect(after?.consecutiveFailures).toBe(0);
      expect(after?.enabled).toBe(true);
      expect(after?.nextRunAt).toBeTruthy();
      // The bound lane exists and is the one created this run (found through the foreign key).
      expect(after?.lastThreadId).toBe((await repos.getThreadByRhythmId("rhy-parked"))?.id);
      expect(settled).toEqual(["needs_user"]);
    } finally {
      close();
    }
  });

  it("settles no_progress explicitly without treating it as a clean completion or failure", async () => {
    const { store, repos, close } = await rig();
    try {
      await repos.upsertRhythm(rhythm({ id: "rhy-no-progress", dedupeKey: "rhy-no-progress" }));
      const settled: string[] = [];
      const scheduler = new RhythmScheduler(store, { notify: () => undefined }, repos,
        async () => ({ noProgress: true, warning: "no measurable progress" }), 30_000,
        () => new Date("2026-12-04T09:00:30.000Z"), {
          onRunSettled: (_rhythm, outcome) => settled.push(outcome.status),
        });
      await scheduler.tick(new Date("2026-12-04T09:00:30.000Z"));
      await scheduler.whenIdle();
      expect((await repos.getRhythm("rhy-no-progress"))?.lastStatus).toBe("no_progress");
      expect((await repos.getRhythm("rhy-no-progress"))?.consecutiveFailures).toBe(0);
      expect(settled).toEqual(["no_progress"]);
    } finally { close(); }
  });

  it("supports cancelRhythm without tripping 3-strike breaker, reconciles interrupted runs on startup, and propagates triggerNow errors", async () => {
    const { store, repos, close } = await rig();
    try {
      await repos.upsertRhythm(rhythm({ id: "rhy-cancel", dedupeKey: "rhy-cancel" }));
      let cancelHookCalled = false;
      let releaseRun!: () => void;
      const runGate = new Promise<void>((resolve) => {
        releaseRun = resolve;
      });
      const scheduler = new RhythmScheduler(store, { notify: () => undefined }, repos, async (_due, ctx) => {
        ctx?.onThreadBound("thr-rhy-rhy-cancel");
        ctx?.registerCancel(() => {
          cancelHookCalled = true;
          releaseRun();
        });
        await runGate;
      });
      await scheduler.tick(new Date("2026-12-04T09:00:00.000Z"));
      expect((await repos.getRhythm("rhy-cancel"))?.runningSince).toBeTruthy();

      expect(await scheduler.cancelRhythm("rhy-cancel")).toBe(true);
      expect(cancelHookCalled).toBe(true);
      const afterCancel = await repos.getRhythm("rhy-cancel");
      expect(afterCancel?.runningSince).toBeNull();
      expect(afterCancel?.lastStatus).toBe("cancelled");
      expect(afterCancel?.consecutiveFailures).toBe(0);
      expect(afterCancel?.enabled).toBe(true);

      // Simulate crash while running_since is persisted -> startup reconcile marks needs_verification
      await repos.updateRhythmRunState("rhy-cancel", { runningSince: "2026-12-04T09:05:00.000Z" });
      const reconciled = await scheduler.reconcileOnStartup();
      expect(reconciled.map((item) => item.id)).toEqual(["rhy-cancel"]);
      const afterBoot = await repos.getRhythm("rhy-cancel");
      expect(afterBoot?.runningSince).toBeNull();
      expect(afterBoot?.lastStatus).toBe("needs_verification");

      // triggerNow propagates errors cleanly instead of silently succeeding
      const failingScheduler = new RhythmScheduler(store, { notify: () => undefined }, repos, async () => {
        throw new Error("boom from executor");
      });
      await expect(failingScheduler.triggerNow("rhy-cancel")).rejects.toThrow(/boom from executor/);
    } finally {
      close();
    }
  });

  it("tells the host each time a run settles, with its outcome, so the person can be told out of the app", async () => {
    const dir = mkdtempSync(join(tmpdir(), "jinn-v2-rhy-settle-"));
    const db = await openJinnDatabase(":memory:");
    try {
      const paths = resolveJinnPaths({ homeDir: dir, userDataDir: join(dir, "data") });
      const store = new ConfigStore(paths);
      store.ensureInitialized();
      const repos = new JinnRepositories(db.client);
      await repos.upsertRhythm({
        id: "rhy-settle", goalId: null, partnerId: "boss", title: "Report", cronExpr: "0 9 * * *", prompt: "p",
        enabled: true, lastRunAt: null, nextRunAt: "2026-12-04T01:00:00.000Z", consecutiveFailures: 0,
        lastError: null, dedupeKey: "rhy-settle",
      });
      const settled: { title: string; status: string; error?: string }[] = [];
      let fail = false;
      const scheduler = new RhythmScheduler(
        store, { notify: () => undefined }, repos,
        async (rhythm, ctx) => {
          ctx?.onThreadBound("thr-settle");
          if (fail) throw new Error("model refused");
        },
        undefined,
        undefined,
        { onRunSettled: (rhythm, outcome) => void settled.push({ title: rhythm.title, status: outcome.status, ...("error" in outcome ? { error: outcome.error } : {}) }) },
      );

      await scheduler.triggerNow("rhy-settle");
      expect(settled).toEqual([{ title: "Report", status: "completed" }]);

      fail = true;
      await expect(scheduler.triggerNow("rhy-settle")).rejects.toThrow(/model refused/);
      expect(settled[1]).toEqual({ title: "Report", status: "failed", error: "model refused" });
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("replaces workspace binding and isolates Pi session when a rhythm rebinds goals or unbinds (04)", async () => {
    const { paths, repos, close } = await rig();
    try {
      const dirA = join(paths.homeDir, "proj-a");
      const dirB = join(paths.homeDir, "proj-b");
      await repos.upsertGoal({
        id: "goal-a",
        title: "项目 A",
        objective: "A",
        status: "active",
        stage: "",
        workspacePath: dirA,
        successCriteria: "",
        boundaries: "",
        threadId: "",
        assets: [],
      });
      await repos.upsertGoal({
        id: "goal-b",
        title: "项目 B",
        objective: "B",
        status: "active",
        stage: "",
        workspacePath: dirB,
        successCriteria: "",
        boundaries: "",
        threadId: "",
        assets: [],
      });

      const invalidated: string[] = [];
      const wake = createRhythmWake({
        paths,
        repos,
        sessionHost: {
          sendMessage: async () => undefined,
          isTurnRunning: () => false,
          invalidateThreadSession: (tid) => void invalidated.push(tid),
        },
      });

      await wake(rhythm({ id: "rhy-rebind", goalId: "goal-a", dedupeKey: "rhy-rebind" }));
      const laneOf = async () => await repos.getThreadByRhythmId("rhy-rebind");
      const thrAfterA = await laneOf();
      expect(thrAfterA?.workspacePath).toBe(dirA);
      expect(thrAfterA?.workspacePaths).toEqual([dirA]);
      const sessionA = thrAfterA?.piSessionPath;

      // Rebind A -> B: old workspace dirA must NOT linger, and Pi session must isolate + invalidate.
      await wake(rhythm({ id: "rhy-rebind", goalId: "goal-b", dedupeKey: "rhy-rebind" }));
      const thrAfterB = await laneOf();
      expect(thrAfterB?.id).toBe(thrAfterA?.id);
      expect(thrAfterB?.workspacePath).toBe(dirB);
      expect(thrAfterB?.workspacePaths).toEqual([dirB]);
      expect(thrAfterB?.piSessionPath).not.toBe(sessionA);
      expect(invalidated).toContain(thrAfterA!.id);

      // Unbind goal: workspace returns to unbound (null / []), never falls back to dirB or global default.
      await wake(rhythm({ id: "rhy-rebind", goalId: null, dedupeKey: "rhy-rebind" }));
      const thrUnbound = await laneOf();
      expect(thrUnbound?.workspacePath).toBeNull();
      expect(thrUnbound?.workspacePaths).toEqual([]);
      expect(invalidated.length).toBeGreaterThanOrEqual(2);
    } finally {
      close();
    }
  });

  it("re-verifies rhythm state after async beforeAgentClaim wait so concurrent delete/manual trigger never double-claims (08)", async () => {
    const { store, repos, close } = await rig();
    try {
      await repos.upsertRhythm(rhythm({ id: "rhy-race", dedupeKey: "rhy-race" }));
      let releaseGate!: () => void;
      const gate = new Promise<void>((resolve) => {
        releaseGate = resolve;
      });
      let executions = 0;
      const scheduler = new RhythmScheduler(
        store,
        { notify: () => undefined },
        repos,
        async () => {
          executions += 1;
        },
        30_000,
        () => new Date("2026-12-04T09:00:30.000Z"),
        {
          beforeAgentClaim: async () => {
            await gate;
            return { allow: true };
          },
        },
      );

      const tickPromise = scheduler.tick(new Date("2026-12-04T09:00:30.000Z"));
      await Promise.resolve();
      // While tick is waiting on beforeAgentClaim, the rhythm is deleted.
      await repos.deleteRhythm("rhy-race");
      releaseGate();
      const fired = await tickPromise;
      await scheduler.whenIdle();

      expect(fired).toEqual([]);
      expect(executions).toBe(0);
    } finally {
      close();
    }
  });

  it.each(["manual", "rescheduled", "global pause", "stale denial"] as const)(
    "does not execute or overwrite a stale due slot after the async budget gate: %s",
    async (change) => {
      const { store, repos, close } = await rig();
      let enterGate!: () => void;
      let releaseGate!: () => void;
      const entered = new Promise<void>((resolve) => { enterGate = resolve; });
      const gate = new Promise<void>((resolve) => { releaseGate = resolve; });
      const now = new Date("2026-12-04T09:00:30.000Z");
      const future = "2026-12-04T11:00:00.000Z";
      let executions = 0;
      try {
        await repos.upsertRhythm(rhythm());
        const scheduler = new RhythmScheduler(store, { notify: () => undefined }, repos,
          async () => { executions += 1; }, 30_000, () => now, {
            beforeAgentClaim: async () => {
              enterGate();
              await gate;
              return change === "stale denial" ? { allow: false, pause: true } : { allow: true };
            },
          });
        const tick = scheduler.tick(now);
        await entered;
        try {
          if (change === "manual") await scheduler.triggerNow("rhy-a");
          else if (change === "global pause") store.updateConfig({ rhythmsEnabled: false });
          else await repos.updateRhythmRunState("rhy-a", { nextRunAt: future });
        } finally {
          releaseGate();
        }
        const fired = await tick;
        await scheduler.whenIdle();
        expect(fired).toEqual([]);
        const after = await repos.getRhythm("rhy-a");
        expect(executions).toBe(change === "manual" ? 1 : 0);
        expect(after?.enabled).toBe(true);
        if (change === "rescheduled" || change === "stale denial") {
          expect(after?.nextRunAt).toBe(future);
          expect(after?.lastRunAt).toBeNull();
        }
      } finally {
        close();
      }
    },
  );

  it("aborts wake immediately without sending a model turn when cancelled during thread setup (09)", async () => {
    const { paths, repos, close } = await rig();
    try {
      let sentCount = 0;
      const wake = createRhythmWake({
        paths,
        repos,
        sessionHost: {
          sendMessage: async () => {
            sentCount += 1;
          },
          isTurnRunning: () => false,
        },
      });
      const ac = new AbortController();
      ac.abort(new Error("user cancelled"));
      await expect(
        wake(rhythm({ id: "rhy-abort", dedupeKey: "rhy-abort" }), {
          signal: ac.signal,
          registerCancel: () => undefined,
          onThreadBound: async () => undefined,
          holdUntilSettled: () => undefined,
        }),
      ).rejects.toThrow(/手动停止/);
      expect(sentCount).toBe(0);
    } finally {
      close();
    }
  });
});

/**
 * A run asked for by hand: the scheduler keeps the record, and the page and the boss are told from
 * it. Until 2026-12-13 it was read wrong three ways — a rhythm the person had paused as switched
 * off by the run, a run whose outcome could not be written as finished, and a run the schedule
 * started in the meantime as asked for and finished.
 *
 * The Agent-facing outcome text is asserted by `rhythmTriggerOutcome`; page-level manual starts are
 * covered by `tests/acceptance/09-live-pages.test.ts` through the rhythm card's durable state.
 */
describe("A run asked for by hand: what is said of it is read from the record the scheduler keeps", () => {
  const DAILY = rhythm({ id: "rhy-daily", title: "日报", dedupeKey: "rhy-daily", nextRunAt: "2099-01-01T00:00:00.000Z" });
  const PAUSED_DAILY = { ...DAILY, enabled: false, nextRunAt: null };
  const failure = new Error("模型服务调用失败：boom");
  const saidByHost = { describeRefusal: (error: unknown): string => (error instanceof Error ? error.message : String(error)) };

  /** Reads the records and asks for the run as the page and the boss's tool do; the scheduler is the real one. */
  const askedWith = (repos: JinnRepositories, scheduler: RhythmScheduler): Parameters<typeof triggerByHand>[1] => ({
    list: async () => repos.listRhythms(),
    triggerNow: (id: string) => scheduler.triggerNow(id),
  });

  /** A scheduler whose run stays in flight until its gate opens; `inFlight` says when it has begun. */
  function heldRig() {
    let started!: () => void;
    let release!: () => void;
    const inFlight = new Promise<void>((resolve) => {
      started = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    return {
      inFlight,
      release,
      executor: async (): Promise<void> => {
        started();
        await gate;
      },
    };
  }

  it("says of a rhythm that was paused, and failed once by hand, that it is off — not that the run switched it off", async () => {
    const { store, repos, close } = await rig();
    try {
      await repos.upsertRhythm(PAUSED_DAILY);
      const scheduler = new RhythmScheduler(store, { notify: () => undefined }, repos, async (_due, ctx) => {
        ctx?.onThreadBound("thr-daily");
        throw failure;
      });
      const outcome = await triggerByHand("rhy-daily", askedWith(repos, scheduler), saidByHost);
      expect(outcome).toEqual({
        kind: "ended",
        title: "日报",
        status: "failed",
        error: "模型服务调用失败：boom",
        schedule: "paused",
        conversationId: "thr-daily",
      });
      expect(rhythmTriggerOutcome(outcome)).toBe(
        "定时任务「日报」这次没有跑成：模型服务调用失败：boom。结果在它所属的对话里。它是暂停的，不会自动运行；要不要重新打开由用户决定。",
      );
    } finally {
      close();
    }
  });

  it("points at no conversation for a run that failed before it had one, though the run before wrote to a conversation", async () => {
    // Until 2026-12-14 the conversation of the run before stayed in the record until a run bound its
    // own, so a run that never got that far was reported with that conversation, as if it had written there.
    const { store, repos, close } = await rig();
    try {
      await repos.upsertRhythm({ ...DAILY, lastRunAt: "2026-12-13T09:00:00.000Z", lastStatus: "completed", lastThreadId: "thr-rhy-rhy-daily" });
      const scheduler = new RhythmScheduler(store, { notify: () => undefined }, repos, async () => {
        throw new Error("定时任务执行失败：会话没有建立起来");
      });
      const outcome = await triggerByHand("rhy-daily", askedWith(repos, scheduler), saidByHost);
      expect(outcome).toEqual({
        kind: "ended",
        title: "日报",
        status: "failed",
        error: "定时任务执行失败：会话没有建立起来",
        schedule: "continues",
        conversationId: null,
      });
      // And the page's link to the last run's conversation does not lead to the run before.
      expect((await repos.getRhythm("rhy-daily"))?.lastThreadId).toBeNull();
    } finally {
      close();
    }
  });

  it("names the conversation of a run only once that run has one", async () => {
    const { store, repos, close } = await rig();
    const held = heldRig();
    const scheduler = new RhythmScheduler(store, { notify: () => undefined }, repos, held.executor);
    try {
      await repos.upsertRhythm({ ...DAILY, lastThreadId: "thr-rhy-rhy-daily" });
      // Going, and not yet bound to a conversation: there is none to name — not the run before's.
      void scheduler.triggerNow("rhy-daily").catch(() => undefined);
      await held.inFlight;
      expect(await repos.getRhythm("rhy-daily")).toMatchObject({ runningSince: expect.any(String), lastThreadId: null });

      // The conversation this run bound is the one named from then on, whatever way the run ends.
      await repos.updateRhythmRunState("rhy-daily", { lastThreadId: "thr-goal" });
      held.release();
      await scheduler.whenIdle();
      expect(await repos.getRhythm("rhy-daily")).toMatchObject({ lastThreadId: "thr-goal" });
    } finally {
      held.release();
      await scheduler.whenIdle();
      close();
    }
  });

  it("says of a run on a paused rhythm that was stopped that it is off, not that it will run again", async () => {
    const { store, repos, close } = await rig();
    try {
      await repos.upsertRhythm(PAUSED_DAILY);
      let started!: () => void;
      const inFlight = new Promise<void>((resolve) => {
        started = resolve;
      });
      const scheduler = new RhythmScheduler(
        store,
        { notify: () => undefined },
        repos,
        (_due, ctx) =>
          new Promise<void>((_resolve, reject) => {
            started();
            ctx?.signal.addEventListener("abort", () => reject(ctx.signal.reason));
          }),
      );
      const asking = triggerByHand("rhy-daily", askedWith(repos, scheduler), saidByHost);
      await inFlight;
      await scheduler.cancelRhythm("rhy-daily");
      const outcome = await asking;
      expect(outcome).toEqual({
        kind: "ended",
        title: "日报",
        status: "cancelled",
        error: "定时任务执行已被手动停止。",
        schedule: "paused",
        conversationId: null,
      });
    } finally {
      close();
    }
  });

  it("says a rhythm switched off by this run, after one failure too many, as switched off", async () => {
    const { store, repos, close } = await rig();
    try {
      await repos.upsertRhythm({ ...DAILY, consecutiveFailures: FAILURES_BEFORE_PAUSE - 1 });
      const scheduler = new RhythmScheduler(store, { notify: () => undefined }, repos, async () => {
        throw failure;
      });
      const outcome = await triggerByHand("rhy-daily", askedWith(repos, scheduler), saidByHost);
      expect(outcome).toEqual({
        kind: "ended",
        title: "日报",
        status: "failed",
        error: "模型服务调用失败：boom",
        schedule: "paused-after-failures",
        conversationId: null,
      });
      expect((await repos.getRhythm("rhy-daily"))?.enabled).toBe(false);
      expect(rhythmTriggerOutcome(outcome)).toBe(`定时任务「日报」这次没有跑成：模型服务调用失败：boom。${PAUSED_AFTER_FAILURES}；要不要重新打开由用户决定。`);
    } finally {
      close();
    }
  });

  it("says a run whose outcome could not be written as one whose end is not known, never as finished", async () => {
    expectLog("could not record how rhy-daily ended");
    const { store, repos, close } = await rig();
    try {
      await repos.upsertRhythm(DAILY);
      const brokenRepos = Object.create(repos) as JinnRepositories;
      brokenRepos.updateRhythmRunState = async (id: string, state: Parameters<JinnRepositories["updateRhythmRunState"]>[1]) => {
        if (state.lastStatus !== undefined) throw new Error("disk full");
        return repos.updateRhythmRunState(id, state);
      };
      const scheduler = new RhythmScheduler(store, { notify: () => undefined }, brokenRepos, async (_due, ctx) => {
        ctx?.onThreadBound("thr-unwritten");
        throw failure;
      });
      // Until 2026-12-13 a rhythm that never ran before had no status in its row, and that was read as completed.
      const outcome = await triggerByHand("rhy-daily", askedWith(repos, scheduler), saidByHost);
      expect(outcome).toEqual({ kind: "unrecorded", title: "日报", said: "模型服务调用失败：boom", conversationId: "thr-unwritten" });
      expect(rhythmTriggerOutcome(outcome)).toContain("不要当成已经完成");
      expect(rhythmTriggerOutcome(outcome)).not.toContain("已完成");
    } finally {
      close();
    }
  });

  it("says a request that found the rhythm already running as one that did not start", async () => {
    const { store, repos, close } = await rig();
    const held = heldRig();
    const scheduler = new RhythmScheduler(store, { notify: () => undefined }, repos, held.executor);
    try {
      await repos.upsertRhythm(DAILY);
      void scheduler.triggerNow("rhy-daily").catch(() => undefined);
      await held.inFlight;
      const outcome = await triggerByHand("rhy-daily", askedWith(repos, scheduler), saidByHost);
      expect(outcome).toEqual({ kind: "refused", title: "日报", reason: "它正在运行中，请稍候。" });
    } finally {
      held.release();
      await scheduler.whenIdle();
      close();
    }
  });

  it("does not say a run the schedule started in the meantime was asked for and finished", async () => {
    const { store, repos, close } = await rig();
    const held = heldRig();
    const scheduler = new RhythmScheduler(store, { notify: () => undefined }, repos, held.executor);
    try {
      await repos.upsertRhythm(DAILY);
      // The page reads the record (the rhythm is idle); while its request is on its way, the schedule claims the rhythm.
      const outcome = await triggerByHand(
        "rhy-daily",
        {
          list: async () => repos.listRhythms(),
          triggerNow: async (id: string) => {
            void scheduler.triggerNow(id).catch(() => undefined);
            await held.inFlight;
            await scheduler.triggerNow(id);
          },
        },
        saidByHost,
      );
      // Nothing of the page's ran; what is in the record is the schedule's run, still going. Until
      // 2026-12-13 that row was read as this request's run, finished.
      expect(outcome).toEqual({ kind: "unrecorded", title: "日报", said: "它正在运行中，请稍候。", conversationId: null });
      expect(rhythmTriggerOutcome(outcome)).not.toContain("已完成");
    } finally {
      held.release();
      await scheduler.whenIdle();
      close();
    }
  });

  it("does not read as done, or as never started, a run after which its record is gone", async () => {
    const { store, repos, close } = await rig();
    try {
      await repos.upsertRhythm(DAILY);
      const scheduler = new RhythmScheduler(store, { notify: () => undefined }, repos, async () => {
        await repos.deleteRhythm("rhy-daily");
        throw failure;
      });
      const outcome = await triggerByHand("rhy-daily", askedWith(repos, scheduler), saidByHost);
      expect(outcome).toEqual({ kind: "unrecorded", title: "日报", said: "模型服务调用失败：boom", conversationId: null });
    } finally {
      close();
    }
  });

  it("drops in-flight listRhythms claims when stop() is called mid-tick", async () => {
    const { store, repos, close } = await rig();
    try {
      await repos.upsertRhythm(rhythm({ id: "rhy-stop", dedupeKey: "rhy-stop" }));
      let resolveList!: (rows: readonly RhythmRecord[]) => void;
      const listGate = new Promise<readonly RhythmRecord[]>((resolve) => {
        resolveList = resolve;
      });
      const gatedRepos = Object.create(repos) as JinnRepositories;
      gatedRepos.listRhythms = () => listGate;
      let executed = 0;
      const scheduler = new RhythmScheduler(store, { notify: () => undefined }, gatedRepos, async () => {
        executed += 1;
      });
      const tickPromise = scheduler.tick(new Date("2026-12-04T09:00:30.000Z"));
      scheduler.stop();
      resolveList([rhythm({ id: "rhy-stop", dedupeKey: "rhy-stop" })]);
      const claimed = await tickPromise;
      expect(claimed).toEqual([]);
      expect(executed).toBe(0);
    } finally {
      close();
    }
  });
});
