import type { app } from "electron";

/** What quitting waits for, in order. Each step is bounded, so one that hangs never keeps the app from closing. */
export interface QuitSequenceDeps {
  /** Stops the schedule first, so no new run is claimed while everything winds down. */
  stopScheduler(): void;
  /** Asks every running rhythm to stop; a turn of one that ignores it is force-ended by its own runner. */
  cancelRhythms(): Promise<void>;
  /** Resolves once no rhythm run is in flight. */
  whenRhythmsIdle(): void | Promise<void>;
  /** Resolves once no task-trigger / stage-unlock sweep pass is in flight. */
  whenTaskTriggersIdle?: () => void | Promise<void>;
  shutdownPartners(): void | Promise<void>;
  disposeTerminals(): void | Promise<void>;
  disposeLightApps(): void | Promise<void>;
  disposeBrowser(): void | Promise<void>;
  disposeApprovals(): void | Promise<void>;
  disposeSessions(): void | Promise<void>;
  disposeProviders?: () => void | Promise<void>;
  disposeExtensionServices?: () => void | Promise<void>;
  lockVault(): void;
  closeDatabase(): void;
}

const STEP_TIMEOUTS_MS = {
  partners: 3_000,
  cancelRhythms: 2_500,
  rhythmsIdle: 1_500,
  taskTriggersIdle: 1_500,
  terminals: 2_500,
  lightApps: 4_500,
  browser: 7_000,
  approvals: 1_000,
  sessions: 2_500,
  providers: 2_000,
  extensionServices: 8_000,
} as const;

/**
 * Quits in order, and only once however many times Quit is asked for: partners first (a worker
 * still writing is the costliest to cut off), then the rhythms — stopped before their idle wait, or
 * a rhythm whose turn is still running would hold the app open until the wait's own limit — then the
 * terminals, the browser, what is still waiting for the person, the sessions, and last the vault and
 * the database, which nothing above may need afterwards.
 */
export function installQuitSequence(electron: typeof app, deps: QuitSequenceDeps): void {
  let quitting = false;
  const bounded = (label: string, work: () => void | Promise<void>, timeoutMs: number): Promise<void> =>
    Promise.race([
      Promise.resolve()
        .then(work)
        .catch((err: unknown) => console.warn(`[Jinn Quit] ${label} failed: ${String(err)}`)),
      new Promise<void>((resolve) => setTimeout(resolve, timeoutMs)),
    ]);

  electron.on("before-quit", (event) => {
    if (quitting) return;
    event.preventDefault();
    quitting = true;
    deps.stopScheduler();
    void (async () => {
      await bounded("partnerManager", () => deps.shutdownPartners(), STEP_TIMEOUTS_MS.partners);
      await bounded("rhythmCancel", () => deps.cancelRhythms(), STEP_TIMEOUTS_MS.cancelRhythms);
      await bounded("rhythmScheduler", () => deps.whenRhythmsIdle(), STEP_TIMEOUTS_MS.rhythmsIdle);
      if (deps.whenTaskTriggersIdle) {
        await bounded("taskTriggerDrain", () => deps.whenTaskTriggersIdle?.(), STEP_TIMEOUTS_MS.taskTriggersIdle);
      }
      await bounded("terminalManager", () => deps.disposeTerminals(), STEP_TIMEOUTS_MS.terminals);
      await bounded("lightAppRunner", () => deps.disposeLightApps(), STEP_TIMEOUTS_MS.lightApps);
      await bounded("browserManager", () => deps.disposeBrowser(), STEP_TIMEOUTS_MS.browser);
      await bounded("approvalService", () => deps.disposeApprovals(), STEP_TIMEOUTS_MS.approvals);
      await bounded("sessionHost", () => deps.disposeSessions(), STEP_TIMEOUTS_MS.sessions);
      if (deps.disposeExtensionServices) await bounded("extensionServices", () => deps.disposeExtensionServices?.(), STEP_TIMEOUTS_MS.extensionServices);
      if (deps.disposeProviders) {
        await bounded("providers", () => deps.disposeProviders?.(), STEP_TIMEOUTS_MS.providers);
      }
      try { deps.lockVault(); } catch { /* already locked, or never unlocked: nothing to protect */ }
      try { deps.closeDatabase(); } catch { /* nothing more to write; the process ends next */ }
      electron.exit(0);
    })();
  });
}
