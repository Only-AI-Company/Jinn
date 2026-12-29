import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { InboxSourceStatus, InboxSourceSyncResult } from "../src/shared/hostBridge";
import { GoalService } from "../src/main/domain/goalService";
import { InboxService, InboxSyncTimeout } from "../src/main/domain/inboxService";
import { SourceSchedule } from "../src/main/domain/sourceScheduleService";
import { DomainChanges } from "../src/main/domain/domainChanges";
import { RhythmRunError, RhythmScheduler } from "../src/main/scheduler/rhythmScheduler";
import { ConfigStore } from "../src/main/storage/configStore";
import { openJinnDatabase } from "../src/main/storage/database";
import { resolveJinnPaths } from "../src/main/storage/paths";
import { JinnRepositories } from "../src/main/storage/repositories";
import { intervalToCron, syncStatusCursorKey } from "../src/shared/sourceSchedule";
import type { RhythmRecord } from "../src/shared/domain";

const tempDirs: string[] = [];
const closers: Array<() => void> = [];
afterEach(() => {
  while (closers.length > 0) closers.pop()?.();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

async function rig() {
  const db = await openJinnDatabase(":memory:");
  closers.push(() => db.close());
  const repos = new JinnRepositories(db.client);
  const changes = new DomainChanges();
  const goals = new GoalService(repos, changes);
  const dir = mkdtempSync(join(tmpdir(), "jinn-slice11-"));
  tempDirs.push(dir);
  const store = new ConfigStore(resolveJinnPaths({ homeDir: dir, userDataDir: join(dir, "data") }));
  store.ensureInitialized();
  return { db, repos, changes, goals, store };
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error("condition not reached in time");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function actionRhythm(overrides: Partial<RhythmRecord> = {}): RhythmRecord {
  return {
    id: "rhy-a",
    goalId: null,
    partnerId: null,
    title: "同步 Mail 到收件箱",
    cronExpr: intervalToCron(15),
    prompt: "",
    enabled: true,
    lastRunAt: null,
    nextRunAt: "2026-12-04T01:00:00.000Z",
    consecutiveFailures: 0,
    lastError: null,
    dedupeKey: "inbox_sync:src-a",
    timeoutMinutes: 10,
    action: { kind: "inbox_sync", sourceId: "src-a", intervalMinutes: 15 },
    ...overrides,
  };
}

function sourceStatus(overrides: Partial<InboxSourceStatus> = {}): InboxSourceStatus {
  return {
    id: "src-a",
    name: "Mail",
    description: "",
    extensionId: "pkg-a",
    sourceExtensionId: "ext-a",
    connected: true,
    accountSummary: null,
    lastSyncAt: null,
    errorMessage: null,
    connectFields: [],
    available: true,
    ...overrides,
  };
}

function fakeSources(sync: () => Promise<InboxSourceSyncResult>) {
  const status = sourceStatus();
  return {
    listStatuses: async () => [status],
    getStatus: async (id: string) => (id === status.id ? status : null),
    heldReason: () => null,
    syncSource: sync,
    connectSource: async () => ({ connected: true, accountSummary: null, message: "" }),
    disconnectSource: async () => ({ disconnected: true, message: "" }),
  };
}

function extensions() {
  return { ensureResolved: async () => undefined, listExtensions: () => [] };
}

function abortWith(controller: AbortController, kind: "timeout" | "cancelled"): void {
  controller.abort(Object.assign(new Error(kind), { kind }));
}

async function readStatus(repos: JinnRepositories): Promise<Record<string, unknown>> {
  const row = await repos.getCursor("ext-a", syncStatusCursorKey("src-a"));
  return JSON.parse(row?.cursorValue ?? "{}") as Record<string, unknown>;
}

describe("lane slot follows the real work", () => {
  it("keeps a timed-out host slot occupied until its held work settles", async () => {
    const { repos, changes, store } = await rig();
    await repos.upsertRhythm(actionRhythm({ id: "rhy-a", dedupeKey: "inbox_sync:src-a" }));
    await repos.upsertRhythm(actionRhythm({ id: "rhy-b", dedupeKey: "inbox_sync:src-b" }));
    await repos.upsertRhythm(actionRhythm({ id: "rhy-c", dedupeKey: "inbox_sync:src-c" }));
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const scheduler = new RhythmScheduler(store, changes, repos, async (_rhythm, ctx) => {
      ctx?.holdUntilSettled(hold);
      throw new RhythmRunError("timeout", "timed out");
    });
    const now = new Date("2026-12-04T09:00:30.000Z");
    await scheduler.tick(now);
    await waitFor(async () => (await repos.listRhythms()).filter((rhythm) => rhythm.lastStatus === "timeout").length === 2);
    const deferred = (await repos.listRhythms()).find((rhythm) => rhythm.lastStatus === null && rhythm.runningSince === null);
    expect(deferred).toBeTruthy();
    expect(scheduler.inflightIds().length).toBe(2);

    // Both slots are still held: the third due action cannot start.
    await scheduler.tick(now);
    expect((await repos.getRhythm(deferred!.id))?.runningSince).toBeNull();

    release();
    await scheduler.whenIdle();
    expect(scheduler.inflightIds()).toEqual([]);
    await scheduler.tick(now);
    await scheduler.whenIdle();
    expect((await repos.listRhythms()).every((rhythm) => rhythm.lastStatus === "timeout")).toBe(true);
  });

  it("cancel waits for the held work before the slot is released", async () => {
    const { repos, changes, store } = await rig();
    await repos.upsertRhythm(actionRhythm());
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const scheduler = new RhythmScheduler(store, changes, repos, async (_rhythm, ctx) => {
      ctx?.holdUntilSettled(hold);
      await new Promise<never>((_, reject) => {
        ctx?.signal.addEventListener(
          "abort",
          () => reject(new RhythmRunError("cancelled", "stopped")),
          { once: true },
        );
      });
    });
    const running = scheduler.triggerNow("rhy-a").catch(() => undefined);
    await waitFor(() => scheduler.inflightIds().includes("rhy-a"));
    let cancelled = false;
    const cancel = scheduler.cancelRhythm("rhy-a").then(() => {
      cancelled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(cancelled).toBe(false);
    release();
    await cancel;
    await running;
    const row = await repos.getRhythm("rhy-a");
    expect(row?.lastStatus).toBe("cancelled");
    expect(row?.consecutiveFailures).toBe(0);
  });
});

describe("late results and cancel status", () => {
  it("a late success overwrites the timeout status and clears failures", async () => {
    const { repos } = await rig();
    let release!: (result: InboxSourceSyncResult) => void;
    const gate = new Promise<InboxSourceSyncResult>((resolve) => {
      release = resolve;
    });
    const inbox = new InboxService(repos, fakeSources(() => gate), extensions(), new DomainChanges());
    const controller = new AbortController();
    const call = inbox.syncSource("src-a", { origin: "manual", signal: controller.signal });
    await waitFor(async () => (await readStatus(repos)).lastResult === null);
    abortWith(controller, "timeout");
    await expect(call).rejects.toBeInstanceOf(InboxSyncTimeout);
    expect(await readStatus(repos)).toMatchObject({ lastResult: "failed", error: "同步超时（等待已结束）" });

    const settled = inbox.whenSyncSettled("src-a");
    release({ sourceId: "src-a", ingestedCount: 2, deduplicatedCount: 1, summary: "ok" });
    await settled;
    await waitFor(async () => (await readStatus(repos)).lastResult === "ok");
    expect(await readStatus(repos)).toMatchObject({ ingested: 2, consecutiveFailures: 0, error: null });
  });

  it("a late failure is recorded once, with its real error", async () => {
    const { repos } = await rig();
    let fail!: (error: Error) => void;
    const gate = new Promise<InboxSourceSyncResult>((_resolve, reject) => {
      fail = reject;
    });
    const inbox = new InboxService(repos, fakeSources(() => gate), extensions(), new DomainChanges());
    const controller = new AbortController();
    const call = inbox.syncSource("src-a", { origin: "manual", signal: controller.signal });
    await waitFor(async () => (await readStatus(repos)).lastResult === null);
    abortWith(controller, "timeout");
    await expect(call).rejects.toBeInstanceOf(InboxSyncTimeout);
    const settled = inbox.whenSyncSettled("src-a");
    fail(new Error("late failure"));
    await settled;
    await waitFor(async () => (await readStatus(repos)).error === "late failure");
    expect(await readStatus(repos)).toMatchObject({ lastResult: "failed", consecutiveFailures: 1 });
  });

  it("a cancelled wait records skipped, not a failure", async () => {
    const { repos } = await rig();
    const gate = new Promise<InboxSourceSyncResult>(() => undefined);
    const inbox = new InboxService(repos, fakeSources(() => gate), extensions(), new DomainChanges());
    const controller = new AbortController();
    const call = inbox.syncSource("src-a", { origin: "manual", signal: controller.signal });
    await waitFor(async () => (await readStatus(repos)).lastResult === null);
    abortWith(controller, "cancelled");
    await expect(call).rejects.toMatchObject({ kind: "cancelled" });
    expect(await readStatus(repos)).toMatchObject({ lastResult: "skipped", error: "已手动停止", consecutiveFailures: 0 });
    expect(await inbox.whenSyncSettled("nope")).toBeUndefined();
  });
});

describe("one plan per source", () => {
  it("concurrent action writes leave exactly one row", async () => {
    const { repos, goals } = await rig();
    await Promise.all([
      goals.upsertActionRhythm({ sourceId: "src-a", sourceName: "Mail", intervalMinutes: 5, enabled: true }),
      goals.upsertActionRhythm({ sourceId: "src-a", sourceName: "Mail", intervalMinutes: 15, enabled: true }),
    ]);
    const rows = (await repos.listRhythms()).filter((rhythm) => rhythm.action?.sourceId === "src-a");
    expect(rows).toHaveLength(1);
    expect([5, 15]).toContain(rows[0]?.action?.intervalMinutes);
  });

  it("concurrent schedule sets leave one row, and an older duplicate collapses", async () => {
    const { repos, goals } = await rig();
    const schedule = new SourceSchedule({ repos, goals, sources: fakeSources(async () => ({ sourceId: "src-a", ingestedCount: 0, deduplicatedCount: 0, summary: "" })) });
    await Promise.all([
      schedule.set("src-a", { enabled: true, intervalMinutes: 5 }),
      schedule.set("src-a", { enabled: true, intervalMinutes: 30 }),
    ]);
    expect((await schedule.list()).length).toBe(1);

    await repos.upsertRhythm(actionRhythm({ id: "dup-1", dedupeKey: "inbox_sync:src-b" }));
    await repos.upsertRhythm(actionRhythm({ id: "dup-2", dedupeKey: "inbox_sync:src-b", action: { kind: "inbox_sync", sourceId: "src-b", intervalMinutes: 5 } }));
    await goals.upsertActionRhythm({ sourceId: "src-b", sourceName: "Mail B", intervalMinutes: 15, enabled: false });
    const rows = (await repos.listRhythms()).filter((rhythm) => rhythm.dedupeKey === "inbox_sync:src-b");
    expect(rows).toHaveLength(1);
    expect(rows[0]?.id).toBe("dup-1");
  });

  it("does not treat a conversational rhythm that shares the key as a plan", async () => {
    const { repos, goals } = await rig();
    await repos.upsertRhythm(
      actionRhythm({ id: "chat-1", dedupeKey: "inbox_sync:src-z", action: null, partnerId: "boss", prompt: "check" }),
    );
    const schedule = new SourceSchedule({
      repos,
      goals,
      sources: fakeSources(async () => ({ sourceId: "src-z", ingestedCount: 0, deduplicatedCount: 0, summary: "" })),
    });
    expect(await schedule.get("src-z")).toBeUndefined();
    expect(await schedule.clear("src-z")).toBe(false);
    expect(await repos.getRhythm("chat-1")).not.toBeNull();
  });

  it("a damaged plan can be deleted and repaired through the source schedule", async () => {
    const { db, repos, goals } = await rig();
    const schedule = new SourceSchedule({ repos, goals, sources: fakeSources(async () => ({ sourceId: "src-a", ingestedCount: 0, deduplicatedCount: 0, summary: "" })) });
    const created = await goals.upsertActionRhythm({ sourceId: "src-a", sourceName: "Mail", intervalMinutes: 15, enabled: true });
    await db.client.execute({ sql: "UPDATE rhythms SET action_json = ? WHERE id = ?", args: ["{bad", created.id] });
    expect(await schedule.get("src-a")).toBeUndefined();
    expect((await schedule.list()).length).toBe(0);

    const repaired = await schedule.set("src-a", { enabled: false, intervalMinutes: 30 });
    expect(repaired?.rhythmId).toBe(created.id);
    expect(repaired?.intervalMinutes).toBe(30);
    const row = await repos.getRhythm(created.id);
    expect(row?.actionInvalid).toBeUndefined();
    expect(row?.action?.intervalMinutes).toBe(30);

    await db.client.execute({ sql: "UPDATE rhythms SET action_json = ? WHERE id = ?", args: ["{bad", created.id] });
    expect(await schedule.clear("src-a")).toBe(true);
    expect(await repos.getRhythm(created.id)).toBeNull();
  });
});
