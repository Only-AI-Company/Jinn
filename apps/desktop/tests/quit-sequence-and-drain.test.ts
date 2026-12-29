import { afterEach, describe, expect, it, vi } from "vitest";
import type { app } from "electron";
import { installQuitSequence, type QuitSequenceDeps } from "../src/main/lifecycle/quitSequence";
import { TaskTriggerDrain, type TaskTriggerDrainDeps } from "../src/main/scheduler/taskTriggerDrain";

function makeDeferred<T = void>(): {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeDrainDeps(overrides: Partial<TaskTriggerDrainDeps> = {}): TaskTriggerDrainDeps {
  return {
    tasks: {
      promoteSatisfiedWaitingTasks: vi.fn(async () => 0),
      listPendingTaskTriggers: vi.fn(async () => []),
      listUnfinishedDependencies: vi.fn(async () => []),
      listDependenciesOf: vi.fn(async () => []),
      get: vi.fn(async () => null),
      getCollaboration: vi.fn(async () => null),
      bindPendingTaskThread: vi.fn(async () => true),
      completeTaskTriggerWake: vi.fn(async () => true),
      rollbackStaleTaskTrigger: vi.fn(async () => true),
      upsert: vi.fn(async () => {
        throw new Error("upsert not expected in this test");
      }),
    },
    repos: {
      getThread: vi.fn(async () => null),
      getGoal: vi.fn(async () => null),
    },
    sessionHost: {
      createThread: vi.fn(async () => ({
        id: "thr-new",
        title: "New",
        partnerId: "boss",
        goalId: null,
        workspacePath: "/tmp/workspace",
        workspacePaths: ["/tmp/workspace"],
        piSessionPath: "/tmp/session.jsonl",
        state: "idle" as const,
        pinned: false,
        updatedAt: "2026-12-24T00:00:00.000Z",
      })),
      acceptMessage: vi.fn(async () => ({ kind: "steered" as const })),
      isTurnRunning: vi.fn(() => false),
    },
    notifications: {
      hasGroupKey: vi.fn(() => false),
      publish: vi.fn(),
    },
    defaultWorkspacePath: "/tmp/workspace",
    ...overrides,
  };
}

function makeFakeElectronApp(): {
  readonly electron: typeof app;
  readonly emitBeforeQuit: () => { readonly defaultPrevented: boolean };
  readonly exitMock: ReturnType<typeof vi.fn>;
} {
  const listeners: Array<(event: { preventDefault(): void }) => void> = [];
  const exitMock = vi.fn();
  const electron = {
    on: (event: string, listener: (ev: { preventDefault(): void }) => void) => {
      if (event === "before-quit") listeners.push(listener);
    },
    exit: exitMock,
  } as unknown as typeof app;

  return {
    electron,
    exitMock,
    emitBeforeQuit: () => {
      let defaultPrevented = false;
      const ev = {
        preventDefault: () => {
          defaultPrevented = true;
        },
      };
      for (const listener of listeners) listener(ev);
      return { defaultPrevented };
    },
  };
}

function makeQuitDeps(overrides: Partial<QuitSequenceDeps> = {}): QuitSequenceDeps {
  return {
    stopScheduler: vi.fn(),
    cancelRhythms: vi.fn(async () => undefined),
    whenRhythmsIdle: vi.fn(async () => undefined),
    whenTaskTriggersIdle: vi.fn(async () => undefined),
    shutdownPartners: vi.fn(async () => undefined),
    disposeTerminals: vi.fn(async () => undefined),
    disposeLightApps: vi.fn(async () => undefined),
    disposeBrowser: vi.fn(async () => undefined),
    disposeApprovals: vi.fn(async () => undefined),
    disposeSessions: vi.fn(async () => undefined),
    disposeExtensionServices: vi.fn(async () => undefined),
    disposeProviders: vi.fn(async () => undefined),
    lockVault: vi.fn(),
    closeDatabase: vi.fn(),
    ...overrides,
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("TaskTriggerDrain.whenIdle", () => {
  it("resolves immediately when no drain or extra tick is in flight", async () => {
    const drain = new TaskTriggerDrain(makeDrainDeps());
    await expect(drain.whenIdle()).resolves.toBeUndefined();
  });

  it("waits for both in-flight drainNow and onTickExtra before resolving", async () => {
    const listGate = makeDeferred<readonly []>();
    const extraGate = makeDeferred<void>();
    const events: string[] = [];

    const drain = new TaskTriggerDrain(
      makeDrainDeps({
        tasks: {
          ...makeDrainDeps().tasks,
          listPendingTaskTriggers: vi.fn(() => {
            events.push("drain-start");
            return listGate.promise;
          }),
        },
        onTickExtra: vi.fn(async () => {
          events.push("extra-start");
          await extraGate.promise;
          events.push("extra-end");
        }),
      }),
    );

    const tickPromise = drain.tick();
    await Promise.resolve();

    let idleSettled = false;
    const idlePromise = drain.whenIdle().then(() => {
      idleSettled = true;
    });

    await Promise.resolve();
    expect(idleSettled).toBe(false);

    listGate.resolve([]);
    await vi.waitFor(() => {
      expect(events).toContain("extra-start");
    });
    expect(idleSettled).toBe(false);

    extraGate.resolve();
    await Promise.all([tickPromise, idlePromise]);
    expect(idleSettled).toBe(true);
    expect(events).toEqual(["drain-start", "extra-start", "extra-end"]);
  });

  it("logs a warning instead of silently swallowing promoteSatisfiedWaitingTasks failures", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const drain = new TaskTriggerDrain(
      makeDrainDeps({
        tasks: {
          ...makeDrainDeps().tasks,
          promoteSatisfiedWaitingTasks: vi.fn(async () => {
            throw new Error("db locked");
          }),
        },
      }),
    );

    const report = await drain.drainNow();
    expect(report).toEqual({ scanned: 0, woken: 0, rolledBack: 0, keptPending: 0 });
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("promoteSatisfiedWaitingTasks failed: db locked"));
  });
});

describe("installQuitSequence", () => {
  it("drains task triggers after stopScheduler and before disposeSessions and closeDatabase", async () => {
    const order: string[] = [];
    const { electron, emitBeforeQuit, exitMock } = makeFakeElectronApp();

    installQuitSequence(
      electron,
      makeQuitDeps({
        stopScheduler: () => order.push("stopScheduler"),
        shutdownPartners: () => void order.push("shutdownPartners"),
        cancelRhythms: async () => void order.push("cancelRhythms"),
        whenRhythmsIdle: () => void order.push("whenRhythmsIdle"),
        whenTaskTriggersIdle: async () => void order.push("whenTaskTriggersIdle"),
        disposeSessions: () => void order.push("disposeSessions"),
        lockVault: () => order.push("lockVault"),
        closeDatabase: () => order.push("closeDatabase"),
      }),
    );

    const { defaultPrevented } = emitBeforeQuit();
    expect(defaultPrevented).toBe(true);

    await vi.waitFor(() => {
      expect(exitMock).toHaveBeenCalledWith(0);
    });

    expect(order.indexOf("stopScheduler")).toBeLessThan(order.indexOf("whenTaskTriggersIdle"));
    expect(order.indexOf("whenRhythmsIdle")).toBeLessThan(order.indexOf("whenTaskTriggersIdle"));
    expect(order.indexOf("whenTaskTriggersIdle")).toBeLessThan(order.indexOf("disposeSessions"));
    expect(order.indexOf("disposeSessions")).toBeLessThan(order.indexOf("closeDatabase"));
  });

  it("bounds a hanging whenTaskTriggersIdle step so shutdown still closes the DB and exits", async () => {
    vi.useFakeTimers();
    const { electron, emitBeforeQuit, exitMock } = makeFakeElectronApp();
    const closeDatabase = vi.fn();

    installQuitSequence(
      electron,
      makeQuitDeps({
        whenTaskTriggersIdle: () => new Promise<void>(() => undefined),
        closeDatabase,
      }),
    );

    emitBeforeQuit();
    await vi.advanceTimersByTimeAsync(2_000);

    expect(closeDatabase).toHaveBeenCalledTimes(1);
    expect(exitMock).toHaveBeenCalledWith(0);
  });
});
