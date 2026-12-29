import type {
  ChannelInboundMessageInput,
  HostExtensionCursorRecord,
  HostInboxItemRecord,
  InboxSourceRegistration,
  JinnHostBridge,
} from "@jinn/host-sdk";
import { describe, expect, it } from "vitest";
import { createCalendarEvent, listCalendarEvents } from "../../../packages/pi-ext-apple-ecosystem/src/calendarBridge";
import { DEFAULT_CALENDAR_NAME, DEFAULT_REMINDER_LIST_NAME, EXTENSION_ID, readAppleConfig, saveAppleConfig } from "../../../packages/pi-ext-apple-ecosystem/src/config";
import { registerAppleInboxSource, syncRemindersIntoInbox, type ReminderSyncBridge } from "../../../packages/pi-ext-apple-ecosystem/src/inboxSource";
import {
  AppleEcosystemError,
  assertMacPlatform,
  createOsascriptExecutor,
  isTccPermissionError,
  translateOsascriptFailure,
  type JxaExecutor,
} from "../../../packages/pi-ext-apple-ecosystem/src/jxaRunner";
import {
  ApplePermissionTracker,
  formatPermissionReport,
  probeApplePermissions,
} from "../../../packages/pi-ext-apple-ecosystem/src/permissions";
import { completeReminder, createReminder, listReminders } from "../../../packages/pi-ext-apple-ecosystem/src/remindersBridge";
import {
  APPLE_TRIGGER_CHANNEL_ID,
  AppleTriggerController,
  type AppleTriggerBridge,
} from "../../../packages/pi-ext-apple-ecosystem/src/triggerChannel";
import { listOptionalOfficialPackagePaths } from "../src/main/pi/extensionSources";
import { resolveBuiltinPiPackagesDir } from "../src/main/pi/smokeLoader";

interface JxaCall {
  readonly script: string;
  readonly payload: unknown;
}

function mockExecutor(responder: (call: JxaCall) => unknown): { readonly executor: JxaExecutor; readonly calls: JxaCall[] } {
  const calls: JxaCall[] = [];
  return {
    calls,
    executor: {
      async run(script, payload) {
        const call = { script, payload };
        calls.push(call);
        return responder(call);
      },
    },
  };
}

const event = {
  id: "evt-1",
  title: "产品评审",
  calendar: "工作",
  start: "2026-12-11T10:00:00.000Z",
  end: "2026-12-11T11:00:00.000Z",
  notes: "带定价草案",
  allDay: false,
};

const reminder = {
  id: "rem-1",
  title: "发出报价单",
  list: "Jinn",
  completed: false,
  dueDate: "2026-12-11T09:00:00.000Z",
  notes: "附上折扣表",
};

function cursorRecord(extensionId: string, cursorKey: string, cursorValue: string): HostExtensionCursorRecord {
  return {
    extensionId,
    cursorKey,
    cursorValue,
    watchedRefs: [],
    updatedAt: "2026-12-11T00:00:00.000Z",
    lastError: null,
    failCount: 0,
  };
}

function createSyncBridge(): {
  readonly bridge: ReminderSyncBridge;
  readonly ingested: { readonly externalId: string | null; readonly title: string }[];
} {
  const values = new Map<string, string>();
  const ingested: { readonly externalId: string | null; readonly title: string }[] = [];
  const known = new Set<string>();
  const bridge: ReminderSyncBridge = {
    cursors: {
      async get(extensionId, cursorKey) {
        const value = values.get(`${extensionId}:${cursorKey}`);
        return value === undefined ? null : cursorRecord(extensionId, cursorKey, value);
      },
      async set(extensionId, cursorKey, cursorValue) {
        values.set(`${extensionId}:${cursorKey}`, cursorValue);
        return cursorRecord(extensionId, cursorKey, cursorValue);
      },
    },
    inbox: {
      async ingest(input) {
        const deduplicated = input.externalId !== null && known.has(input.externalId);
        if (!deduplicated) {
          if (input.externalId !== null) known.add(input.externalId);
          ingested.push({ externalId: input.externalId, title: input.title });
        }
        const item: HostInboxItemRecord = {
          id: `inbox-${ingested.length}`,
          sourceExtensionId: input.sourceExtensionId,
          externalId: input.externalId,
          title: input.title,
          parts: input.parts,
          snapshotText: input.snapshotText ?? null,
          snapshotStatus: "ok",
          status: "unread",
          threadId: null,
          createdAt: "2026-12-11T00:00:00.000Z",
          updatedAt: "2026-12-11T00:00:00.000Z",
        };
        return { item, deduplicated };
      },
    },
  };
  return { bridge, ingested };
}

describe("Slice 3D — @jinn/pi-ext-apple-ecosystem", () => {
  it("is auto-discovered as an official optional Pi package alongside built-ins", () => {
    const optionalPaths = listOptionalOfficialPackagePaths(resolveBuiltinPiPackagesDir());
    expect(optionalPaths.some((path) => path.endsWith("pi-ext-apple-ecosystem"))).toBe(true);
  });

  it("lists a time window's events and passes the calendar filter as payload, never as script", async () => {
    const { executor, calls } = mockExecutor(() => [event]);
    const events = await listCalendarEvents(executor, "2026-12-11T00:00:00", "2026-12-12T00:00:00", "工作");
    expect(events).toEqual([event]);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.payload).toEqual({
      startIso: "2026-12-11T00:00:00",
      endIso: "2026-12-12T00:00:00",
      calendarName: "工作",
    });
    expect(calls[0]!.script).not.toContain("工作");
  });

  it("writes events only to the whitelisted calendar", async () => {
    const { executor, calls } = mockExecutor(() => event);
    await expect(
      createCalendarEvent(
        executor,
        { title: "深度工作", startIso: "2026-12-11T09:00:00", endIso: "2026-12-11T11:00:00", calendarName: "私人" },
        "Jinn",
      ),
    ).rejects.toThrow(/只允许写入「Jinn」日历/);
    expect(calls).toHaveLength(0);

    const allowed = mockExecutor(() => ({ ...event, calendar: "Jinn" }));
    await createCalendarEvent(
      allowed.executor,
      { title: "深度工作", startIso: "2026-12-11T09:00:00", endIso: "2026-12-11T11:00:00" },
      "Jinn",
    );
    expect((allowed.calls[0]!.payload as { calendarName: string }).calendarName).toBe("Jinn");
  });

  it("creates and completes reminders only inside the whitelisted list", async () => {
    const rejected = mockExecutor(() => reminder);
    await expect(
      createReminder(rejected.executor, { title: "发出报价单", listName: "家庭" }, "Jinn"),
    ).rejects.toThrow(/只允许写入「Jinn」清单/);
    expect(rejected.calls).toHaveLength(0);

    const created = mockExecutor(() => reminder);
    const made = await createReminder(created.executor, { title: "发出报价单", dueIso: "2026-12-11T09:00:00" }, "Jinn");
    expect(made.id).toBe("rem-1");
    expect((created.calls[0]!.payload as { listName: string; dueIso: string }).listName).toBe("Jinn");
    expect((created.calls[0]!.payload as { dueIso: string }).dueIso).toBe("2026-12-11T09:00:00");

    const missing = mockExecutor(() => null);
    await expect(completeReminder(missing.executor, "rem-404", "Jinn")).rejects.toThrow(/没有找到 id 为 rem-404 的提醒/);

    const completed = mockExecutor(() => ({ ...reminder, completed: true }));
    const done = await completeReminder(completed.executor, "rem-1", "Jinn");
    expect(done.completed).toBe(true);
    expect((completed.calls[0]!.payload as { listName: string }).listName).toBe("Jinn");
  });

  it("lists reminders without asking osascript to filter by unvalidated names", async () => {
    const { executor, calls } = mockExecutor(() => [reminder]);
    const reminders = await listReminders(executor, "Jinn", false);
    expect(reminders).toEqual([reminder]);
    expect(calls[0]!.payload).toEqual({ listName: "Jinn", includeCompleted: false });
  });

  it("translates the macOS TCC refusal and refuses to run on non-macOS", async () => {
    const message = translateOsascriptFailure("execution error: Not authorized to send Apple events to Reminders. (-1743)");
    expect(message).toContain("系统设置");
    expect(message).toContain("自动化");
    expect(translateOsascriptFailure("execution error: Can't get object. (-1728)")).toContain("找不到目标日历或提醒清单");

    const executor = createOsascriptExecutor({ platform: "linux" });
    await expect(executor.run("function run() {}", {})).rejects.toThrow(/只在 macOS 上可用/);
    expect(() => assertMacPlatform("linux")).toThrow(/只在 macOS 上可用/);
  });

  it("ingests only reminders not yet synced, so a second sync does not duplicate them", async () => {
    const { bridge, ingested } = createSyncBridge();
    let response = [reminder, { ...reminder, id: "rem-2", title: "整理会议纪要" }];
    const { executor, calls } = mockExecutor(() => response);

    const first = await syncRemindersIntoInbox(bridge, executor);
    expect(first.ingestedCount).toBe(2);
    expect(ingested.map((row) => row.externalId)).toEqual(["reminder:rem-1", "reminder:rem-2"]);
    expect((calls[0]!.payload as { listName: string | null }).listName).toBeNull();

    response = [...response, { ...reminder, id: "rem-3", title: "预约牙医" }];
    const second = await syncRemindersIntoInbox(bridge, executor);
    expect(second.ingestedCount).toBe(1);
    expect(second.deduplicatedCount).toBe(0);
    expect(ingested.map((row) => row.externalId)).toEqual(["reminder:rem-1", "reminder:rem-2", "reminder:rem-3"]);
    expect(ingested.map((row) => row.title)).toContain("[提醒事项 · Jinn] 预约牙医");
  });

  it("reports missing calendar/reminder containers with available names, rejects loose non-ISO dates, and never leaks JXA source", async () => {
    const missingCal = mockExecutor(() => ({ missingContainer: "不存在", available: ["Jinn", "工作"] }));
    await expect(listCalendarEvents(missingCal.executor, "2026-12-11T00:00:00+08:00", "2026-12-12T00:00:00+08:00", "不存在"))
      .rejects.toThrow(/当前可用日历：Jinn、工作/);

    const missingList = mockExecutor(() => ({ missingContainer: "无此清单", available: ["Jinn", "提醒"] }));
    await expect(listReminders(missingList.executor, "无此清单"))
      .rejects.toThrow(/当前可用清单：Jinn、提醒/);

    await expect(listCalendarEvents(missingCal.executor, "next friday", "2026-12-12T00:00:00Z"))
      .rejects.toThrow(/ISO 8601/);

    const sanitized = translateOsascriptFailure("Command failed: osascript -l JavaScript -e function run(){secret}");
    expect(sanitized).not.toContain("function run");
  });

  it("probes macOS Calendar & Reminders permissions truthfully, distinguishing denied vs missing container", async () => {
    const tccErr = new AppleEcosystemError("Not authorized to send Apple events (-1743)", "tcc_denied");
    expect(isTccPermissionError(tccErr)).toBe(true);

    const mixedExecutor: JxaExecutor = {
      async run(script) {
        if (script.includes('Application("Calendar")')) return ["工作", "个人"];
        throw tccErr;
      },
    };
    const snapshot = await probeApplePermissions(
      mixedExecutor,
      { calendarName: "Jinn", reminderListName: "Jinn" },
      { platform: "darwin", now: () => new Date("2026-12-24T12:00:00.000Z") },
    );
    expect(snapshot.calendar.status).toBe("authorized");
    expect(snapshot.calendar.targetPresent).toBe(false);
    expect(snapshot.calendar.containers).toEqual(["工作", "个人"]);
    expect(snapshot.reminders.status).toBe("denied");
    const report = formatPermissionReport(snapshot);
    expect(report).toContain("未找到「Jinn」");
    expect(report).toContain("提醒事项未获 macOS 自动化授权");
    expect(report).toContain("打开系统自动化设置");
  });

  it("triggers only whitelisted due items within the 24h lookback window, deduplicates, backs off on TCC, and writes reply receipts back", async () => {
    const cursorValues = new Map<string, string>();
    const delivered: ChannelInboundMessageInput[] = [];
    const bridge: AppleTriggerBridge = {
      cursors: {
        async get(extensionId, cursorKey) {
          const val = cursorValues.get(`${extensionId}:${cursorKey}`);
          return val === undefined ? null : cursorRecord(extensionId, cursorKey, val);
        },
        async set(extensionId, cursorKey, cursorValue) {
          cursorValues.set(`${extensionId}:${cursorKey}`, cursorValue);
          return cursorRecord(extensionId, cursorKey, cursorValue);
        },
      },
      channels: {
        registerChannel() {},
        unregisterChannel() {},
        async listChannels() { return []; },
        async resolveApproval() { throw new Error("unused"); },
        async deliverInbound(input) {
          delivered.push(input);
          return { threadId: "thr-apple-1", kind: "started" };
        },
      },
    };

    await saveAppleConfig(bridge, {
      calendarName: "Jinn",
      reminderListName: "Jinn",
      triggerEnabled: true,
      triggerSources: "both",
      triggerPollMinutes: "2",
      triggerCompleteOnReply: true,
    });

    const nowMs = Date.parse("2026-12-24T12:00:00.000Z");
    const receiptCalls: unknown[] = [];
    const executor: JxaExecutor = {
      async run(script, payload) {
        if (script.includes("input.receiptLine")) {
          receiptCalls.push(payload);
          return { ...reminder, id: "rem-due", completed: true, notes: "ok" };
        }
        if (script.includes('Application("Reminders")')) {
          return [
            { ...reminder, id: "rem-due", title: "发日报", dueDate: "2026-12-24T11:55:00.000Z", notes: "汇总今天进展" },
            { ...reminder, id: "rem-future", title: "明天开会", dueDate: "2026-12-25T12:00:00.000Z" },
            { ...reminder, id: "rem-ancient", title: "上个月忘勾", dueDate: "2026-11-01T08:00:00.000Z" },
            { ...reminder, id: "rem-nodue", title: "无到期时间", dueDate: null },
          ];
        }
        if (script.includes('Application("Calendar")')) {
          return [
            {
              ...event,
              id: "evt-due",
              calendar: "Jinn",
              title: "检查服务器",
              start: "2026-12-24T11:30:00.000Z",
              end: "2026-12-24T12:30:00.000Z",
              notes: "查看磁盘占用",
            },
          ];
        }
        return [];
      },
    };

    const tracker = new ApplePermissionTracker("darwin");
    await tracker.recordObservation(bridge, "reminders", { ok: true, targetPresent: true }, { calendarName: "Jinn", reminderListName: "Jinn" });
    await tracker.recordObservation(bridge, "calendar", { ok: true, targetPresent: true }, { calendarName: "Jinn", reminderListName: "Jinn" });
    const controller = new AppleTriggerController(bridge, executor, tracker, {
      platform: "darwin",
      now: () => nowMs,
    });

    const first = await controller.pollDueOnce();
    expect(first.errors).toEqual([]);
    expect(first.triggeredCount).toBe(2);
    expect(delivered.map((d) => d.eventId)).toEqual([
      "apple:reminder:rem-due@2026-12-24T11:55:00.000Z",
      "apple:calendar:evt-due@2026-12-24T11:30:00.000Z",
    ]);
    expect(delivered[0]!.channelId).toBe(APPLE_TRIGGER_CHANNEL_ID);
    expect(delivered[0]!.bindingKey).toBe("reminder:rem-due");
    expect(delivered[0]!.text).toContain("汇总今天进展");

    // Second poll skips both already-triggered items.
    const second = await controller.pollDueOnce();
    expect(second.triggeredCount).toBe(0);
    expect(second.skippedCount).toBe(2);
    expect(delivered).toHaveLength(2);

    // Reply writes a compact receipt back to the whitelisted reminder and marks it completed.
    await controller.handleReply({
      threadId: "thr-apple-1",
      bindingKey: "reminder:rem-due",
      status: "completed",
      text: "日报已整理完毕并保存至工作区。",
      createdAt: "2026-12-24T12:01:00.000Z",
    });
    expect(receiptCalls).toHaveLength(1);
    expect(receiptCalls[0]).toMatchObject({
      listName: "Jinn",
      reminderId: "rem-due",
      markCompleted: true,
    });
    expect((receiptCalls[0] as { receiptLine: string }).receiptLine).toContain("日报已整理完毕");

    // TCC denial triggers automatic backoff for background polls until manual retry or clear.
    const deniedController = new AppleTriggerController(
      bridge,
      {
        async run() {
          throw new AppleEcosystemError("Not authorized (-1743)", "tcc_denied");
        },
      },
      new ApplePermissionTracker("darwin"),
      { platform: "darwin", now: () => nowMs },
    );
    const deniedFirst = await deniedController.pollDueOnce();
    expect(deniedFirst.errors.length).toBeGreaterThan(0);
    const status = await deniedController.getChannelStatus();
    expect(status.connected).toBe(false);
    expect(status.errorMessage).toContain("自动化权限");
    const backedOff = await deniedController.pollDueOnce();
    expect(backedOff.summary).toContain("已暂停后台轮询");
  });

  it("defaults to empty container names, gates unauthenticated sync/polling without invoking osascript, and exposes dynamicOptions", async () => {
    const cursorValues = new Map<string, string>();
    const bridgeCursors = {
      async get(extensionId: string, cursorKey: string) {
        const val = cursorValues.get(`${extensionId}:${cursorKey}`);
        return val === undefined ? null : cursorRecord(extensionId, cursorKey, val);
      },
      async set(extensionId: string, cursorKey: string, cursorValue: string) {
        cursorValues.set(`${extensionId}:${cursorKey}`, cursorValue);
        return cursorRecord(extensionId, cursorKey, cursorValue);
      },
    };
    const cfg = await readAppleConfig({ cursors: bridgeCursors });
    expect(cfg.calendarName).toBe(DEFAULT_CALENDAR_NAME);
    expect(cfg.reminderListName).toBe(DEFAULT_REMINDER_LIST_NAME);
    expect(cfg.calendarName).toBe("");
    expect(cfg.reminderListName).toBe("");

    let registeredSource: InboxSourceRegistration | null = null;
    const fakeBridge = {
      cursors: bridgeCursors,
      inbox: {
        registerSource(source: InboxSourceRegistration) {
          registeredSource = source;
        },
        async ingest() {
          throw new Error("should not ingest when unauthorized");
        },
      },
      channels: {
        registerChannel() {},
        unregisterChannel() {},
        async listChannels() { return []; },
        async resolveApproval() { throw new Error("unused"); },
        async deliverInbound() {
          throw new Error("should not deliver when unauthorized");
        },
      },
    } as unknown as JinnHostBridge;

    let osascriptCalls = 0;
    const countingExecutor: JxaExecutor = {
      async run() {
        osascriptCalls += 1;
        return [];
      },
    };

    const tracker = new ApplePermissionTracker("darwin");
    registerAppleInboxSource(fakeBridge, countingExecutor, tracker);
    expect(registeredSource).not.toBeNull();

    await expect(registeredSource!.syncNow()).rejects.toThrow(/尚未授权/);
    expect(osascriptCalls).toBe(0);

    const triggerController = new AppleTriggerController(fakeBridge, countingExecutor, tracker, {
      platform: "darwin",
      now: () => Date.parse("2026-12-24T12:00:00.000Z"),
    });
    await saveAppleConfig(fakeBridge, { triggerEnabled: true, triggerSources: "both" });
    const pollRes = await triggerController.pollDueOnce();
    expect(pollRes.triggeredCount).toBe(0);
    expect(pollRes.skippedCount).toBe(2);
    expect(osascriptCalls).toBe(0);

    // After explicit probe, containers are cached for dynamicOptions deduplication.
    const probed = await tracker.probeAndSave(
      fakeBridge,
      {
        async run(script) {
          if (script.includes('Application("Calendar")')) return ["工作", "工作", "个人"];
          return ["Reminders", "everyday", "Reminders"];
        },
      },
      { calendarName: "工作", reminderListName: "Reminders" },
    );
    expect(Array.from(new Set(probed.calendar.containers))).toEqual(["工作", "个人"]);
    expect(Array.from(new Set(probed.reminders.containers))).toEqual(["Reminders", "everyday"]);
    expect(cursorValues.get(`${EXTENSION_ID}:permission:last_probe`)).toBeTruthy();
  });
});
