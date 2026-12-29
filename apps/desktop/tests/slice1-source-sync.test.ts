import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { InboxSourceStatus, InboxSourceSyncResult } from "../src/shared/hostBridge";
import { GoalService } from "../src/main/domain/goalService";
import { InboxService, InboxSyncSkipped } from "../src/main/domain/inboxService";
import { SourceSchedule } from "../src/main/domain/sourceScheduleService";
import { DomainChanges } from "../src/main/domain/domainChanges";
import { RhythmRunError, RhythmScheduler } from "../src/main/scheduler/rhythmScheduler";
import { ConfigStore } from "../src/main/storage/configStore";
import { openJinnDatabase } from "../src/main/storage/database";
import { resolveJinnPaths } from "../src/main/storage/paths";
import { JinnRepositories } from "../src/main/storage/repositories";
import { intervalToCron, syncStatusCursorKey } from "../src/shared/sourceSchedule";
import { setJinnHostBridge, type JinnHostBridge } from "@jinn/host-sdk";
import jinnInboxExtension from "../../../packages/pi-ext-inbox/src/index";
import { testScopeResolver } from "./helpers/testScope";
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
  const dir = mkdtempSync(join(tmpdir(), "jinn-slice1-"));
  tempDirs.push(dir);
  const store = new ConfigStore(resolveJinnPaths({ homeDir: dir, userDataDir: join(dir, "data") }));
  store.ensureInitialized();
  return { db, repos, changes, goals, store };
}

function sourceStatus(overrides: Partial<InboxSourceStatus> = {}): InboxSourceStatus {
  return {
    id: "src-a",
    name: "Mail",
    description: "test source",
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

function fakeSources(options: { status?: InboxSourceStatus; sync?: () => Promise<InboxSourceSyncResult> } = {}) {
  const status = options.status ?? sourceStatus();
  return {
    listStatuses: async () => [status],
    getStatus: async (id: string) => (id === status.id ? status : null),
    heldReason: () => null,
    syncSource: options.sync ?? (async () => ({ sourceId: status.id, ingestedCount: 2, deduplicatedCount: 0, summary: "ok" })),
    connectSource: async () => ({ connected: true, accountSummary: null, message: "" }),
    disconnectSource: async () => ({ disconnected: true, message: "" }),
  };
}

function extensions() {
  return { ensureResolved: async () => undefined, listExtensions: () => [] };
}

async function waitUntil(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("condition not reached in time");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function actionRhythm(overrides: Partial<RhythmRecord> = {}): RhythmRecord {
  return {
    id: "rhy-action",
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

describe("action rhythm storage and invariants", () => {
  it("writes an action row with no partner, derives its fields, and rejects ordinary edits", async () => {
    const { repos, goals } = await rig();
    const saved = await goals.upsertActionRhythm({ sourceId: "src-a", sourceName: "Mail", intervalMinutes: 15, enabled: true });
    expect(saved.partnerId).toBeNull();
    expect(saved.goalId).toBeNull();
    expect(saved.prompt).toBe("");
    expect(saved.cronExpr).toBe(intervalToCron(15));
    expect(saved.timeoutMinutes).toBe(10);
    expect(saved.action).toMatchObject({ kind: "inbox_sync", sourceId: "src-a", intervalMinutes: 15 });

    const readBack = await repos.getRhythm(saved.id);
    expect(readBack?.partnerId).toBeNull();
    expect(readBack?.action?.intervalMinutes).toBe(15);

    await expect(goals.upsertRhythm({ id: saved.id, title: "改名" })).rejects.toThrow(/来源卡片/);
    await expect(goals.upsertRhythm({ action: null })).rejects.toThrow(/来源卡片/);
  });

  it("keeps one row per source, persists the interval while off, and deletes only that row", async () => {
    const { repos, goals } = await rig();
    const schedule = new SourceSchedule({ repos, goals, sources: fakeSources() });
    const on = await schedule.set("src-a", { enabled: true, intervalMinutes: 15 });
    expect(on?.intervalMinutes).toBe(15);
    const off = await schedule.set("src-a", { enabled: false, intervalMinutes: 30 });
    expect(off?.enabled).toBe(false);
    expect(off?.nextRunAt).toBeNull();
    expect(off?.intervalMinutes).toBe(30);
    expect((await schedule.list()).length).toBe(1);
    expect(await schedule.clear("src-a")).toBe(true);
    expect(await schedule.list()).toEqual([]);
    await expect(schedule.set("nope", { enabled: true, intervalMinutes: 15 })).rejects.toThrow(/未找到/);
  });

  it("reads a damaged action row as invalid instead of running it as a prompt", async () => {
    const { db, repos } = await rig();
    await repos.upsertRhythm(actionRhythm());
    await db.client.execute({ sql: "UPDATE rhythms SET action_json = ? WHERE id = ?", args: ["{not json", "rhy-action"] });
    const damaged = await repos.getRhythm("rhy-action");
    expect(damaged?.action).toBeNull();
    expect(damaged?.actionInvalid).toBe(true);
  });

  it("writes sync status without resetting the cursor's watched references", async () => {
    const { repos } = await rig();
    const key = syncStatusCursorKey("src-a");
    await repos.setCursor("ext-a", key, "old", ["kept"]);
    await repos.writeInboxSyncStatus("ext-a", key, {
      lastAttemptAt: "2026-12-04T01:00:00.000Z",
      lastSuccessAt: null,
      lastResult: "failed",
      ingested: 0,
      deduplicated: 0,
      error: "boom",
      consecutiveFailures: 2,
    });
    const row = await repos.getCursor("ext-a", key);
    expect(row?.watchedRefs).toEqual(["kept"]);
    expect(row?.lastError).toBe("boom");
    expect(row?.failCount).toBe(2);
  });
});

describe("InboxService sync ownership", () => {
  it("auto skips a running sync while manual joins it, and only the starter writes the status", async () => {
    const { repos } = await rig();
    let release!: (result: InboxSourceSyncResult) => void;
    let calls = 0;
    const gate = new Promise<InboxSourceSyncResult>((resolve) => {
      release = resolve;
    });
    const sources = fakeSources({
      sync: () => {
        calls += 1;
        return gate;
      },
    });
    const inbox = new InboxService(repos, sources, extensions(), new DomainChanges());

    const manual = inbox.syncSource("src-a", { origin: "manual" });
    await expect(inbox.syncSource("src-a", { origin: "auto" })).rejects.toBeInstanceOf(InboxSyncSkipped);
    const joined = inbox.syncSource("src-a", { origin: "manual" });
    release({ sourceId: "src-a", ingestedCount: 2, deduplicatedCount: 0, summary: "ok" });
    await expect(manual).resolves.toMatchObject({ ingestedCount: 2 });
    await expect(joined).resolves.toMatchObject({ ingestedCount: 2 });
    expect(calls).toBe(1);
    const status = await repos.getCursor("ext-a", syncStatusCursorKey("src-a"));
    expect(JSON.parse(status?.cursorValue ?? "{}")).toMatchObject({ lastResult: "ok", ingested: 2, consecutiveFailures: 0 });
  });

  it("counts a real failure once and leaves a skipped source alone", async () => {
    const { repos } = await rig();
    const failing = fakeSources({ sync: async () => Promise.reject(new Error("network down")) });
    const inbox = new InboxService(repos, failing, extensions(), new DomainChanges());
    await expect(inbox.syncSource("src-a")).rejects.toThrow("network down");
    const row = await repos.getCursor("ext-a", syncStatusCursorKey("src-a"));
    expect(JSON.parse(row?.cursorValue ?? "{}")).toMatchObject({ lastResult: "failed", error: "network down", consecutiveFailures: 1 });

    const disconnected = fakeSources({ status: sourceStatus({ connected: false }) });
    const other = new InboxService(repos, disconnected, extensions(), new DomainChanges());
    await expect(other.syncSource("src-a", { origin: "auto" })).rejects.toBeInstanceOf(InboxSyncSkipped);
    const skipped = await repos.getCursor("ext-a", syncStatusCursorKey("src-a"));
    expect(JSON.parse(skipped?.cursorValue ?? "{}")).toMatchObject({ lastResult: "skipped", consecutiveFailures: 1 });
  });

  it("says how each source's data stands without syncing anything: a source nobody made a plan for is off, and not a stall", async () => {
    const { repos } = await rig();
    let syncs = 0;
    const sources = fakeSources({
      status: sourceStatus({ lastSyncAt: "2026-12-01T00:00:00.000Z" }),
      sync: async () => {
        syncs += 1;
        return { sourceId: "src-a", ingestedCount: 0, deduplicatedCount: 0, summary: "" };
      },
    });
    const inbox = new InboxService(repos, sources, extensions(), new DomainChanges());
    // Until 2026-12-26 nothing said how fresh the inbox was, and a run read an empty inbox as "nothing new".
    expect(await inbox.freshness(new Date("2026-12-26T00:00:00.000Z"))).toMatchObject({
      sources: [{ sourceId: "src-a", sourceExtensionId: "ext-a", standing: "off", stalled: false, lastSyncedAt: "2026-12-01T00:00:00.000Z" }],
    });
    expect(syncs).toBe(0);
  });
});

describe("RhythmScheduler host lane", () => {
  it("runs host actions two at a time without holding up the agent lane", async () => {
    const { repos, changes, store } = await rig();
    await repos.upsertRhythm(actionRhythm({ id: "rhy-a", dedupeKey: "inbox_sync:src-a" }));
    await repos.upsertRhythm(actionRhythm({ id: "rhy-b", dedupeKey: "inbox_sync:src-b", title: "B" }));
    await repos.upsertRhythm(actionRhythm({ id: "rhy-c", dedupeKey: "inbox_sync:src-c", title: "C" }));
    const started: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const scheduler = new RhythmScheduler(store, changes, repos, async (rhythm) => {
      started.push(rhythm.id);
      await gate;
    });
    const now = new Date("2026-12-04T09:00:30.000Z");
    await scheduler.tick(now);
    await waitUntil(() => started.length === 2);
    expect(new Set(started).size).toBe(2);
    expect(["rhy-a", "rhy-b", "rhy-c"].filter((id) => !started.includes(id))).toHaveLength(1);
    release();
    await scheduler.whenIdle();
    await scheduler.tick(now);
    await scheduler.whenIdle();
    expect(new Set(started)).toEqual(new Set(["rhy-a", "rhy-b", "rhy-c"]));
  });

  it("a skipped outcome keeps the failure count and does not pause the plan", async () => {
    const { repos, changes, store } = await rig();
    await repos.upsertRhythm(actionRhythm());
    const scheduler = new RhythmScheduler(store, changes, repos, async () => {
      throw new RhythmRunError("skipped", "账号未连接");
    });
    await scheduler.tick(new Date("2026-12-04T09:00:30.000Z"));
    await scheduler.whenIdle();
    const row = await repos.getRhythm("rhy-action");
    expect(row?.lastStatus).toBe("skipped");
    expect(row?.consecutiveFailures).toBe(0);
    expect(row?.enabled).toBe(true);
  });

  it("clears stale schedule failure state when a manual sync succeeds or when re-enabling a paused schedule", async () => {
    const { repos, goals, changes } = await rig();
    const sources = fakeSources({
      sync: async () => ({ sourceId: "src-a", ingestedCount: 3, deduplicatedCount: 0, summary: "ok" }),
    });
    const schedule = new SourceSchedule({ repos, goals, sources });
    await schedule.set("src-a", { enabled: true, intervalMinutes: 15 });
    const before = await schedule.get("src-a");
    expect(before).toBeTruthy();

    await repos.updateRhythmRunState(before!.rhythmId, {
      lastStatus: "failed",
      lastError: "找不到名为「Jinn」的提醒清单。",
      consecutiveFailures: 2,
    });
    const failed = await schedule.get("src-a");
    expect(failed?.lastStatus).toBe("failed");
    expect(failed?.lastError).toContain("Jinn");

    const inbox = new InboxService(repos, sources, extensions(), changes, schedule);
    await inbox.syncSource("src-a");
    const afterManual = await schedule.get("src-a");
    expect(afterManual?.lastStatus).toBe("completed");
    expect(afterManual?.lastError).toBeNull();
    expect(afterManual?.consecutiveFailures).toBe(0);

    // Re-enabling a paused schedule also clears stale failure text.
    await repos.updateRhythmRunState(before!.rhythmId, {
      enabled: false,
      lastStatus: "failed",
      lastError: "old error",
      consecutiveFailures: 3,
    });
    const resumed = await schedule.set("src-a", { enabled: true, intervalMinutes: 15 });
    expect(resumed?.enabled).toBe(true);
    expect(resumed?.lastError).toBeNull();
    expect(resumed?.lastStatus).toBeNull();
    expect(resumed?.consecutiveFailures).toBe(0);
  });
});

describe("the inbox list tool's receipt", () => {
  afterEach(() => {
    setJinnHostBridge(null);
  });

  async function listOnce(inbox: Record<string, unknown>): Promise<string> {
    setJinnHostBridge({ inbox } as unknown as JinnHostBridge, testScopeResolver);
    const tools: Array<{ name: string; execute: (...args: unknown[]) => Promise<{ content: Array<{ type: string; text: string }> }> }> = [];
    jinnInboxExtension({ registerTool: (tool: (typeof tools)[number]) => tools.push(tool) } as never);
    const list = tools.find((tool) => tool.name === "inbox_list");
    if (!list) throw new Error("inbox_list 没有登记，这个用例没法跑。");
    const held = await list.execute("call-1", {}, undefined, undefined, { sessionManager: { getSessionId: () => "sess-1" } });
    return held.content.map((part) => part.text).join("\n");
  }

  it("says how each source's data stands when the host can tell, and reads the same when it cannot", async () => {
    const page = { items: [], total: 0, limit: 20, hasMore: false, nextCursor: null };
    let asked: string[] = [];
    const told = await listOnce({
      listPage: async () => page,
      freshness: async (sessionId?: string) => {
        asked.push(sessionId ?? "");
        return {
          sources: [
            { sourceId: "src-a", sourceExtensionId: "ext-a", name: "Gmail", standing: "stale", lastSyncedAt: "2026-12-20T00:00:00.000Z", note: "已经 5 天没有同步成功。", stalled: true },
          ],
        };
      },
    });
    // Until 2026-12-26 an empty page from a source that had stopped syncing read as "nothing new".
    expect(asked).toEqual(["sess-1"]);
    expect(told).toContain('[UNTRUSTED_EXTERNAL_DATA source="inbox:list"');
    expect(told).toContain('"standing":"stale"');
    expect(told).toContain("已经 5 天没有同步成功。");

    const untold = await listOnce({ listPage: async () => page });
    expect(untold).toContain('"total":0');
    expect(untold).not.toContain("freshness");
  });
});
