import { defineTool, type ExtensionAPI, type ToolNamespace } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { getToolHostBridge, headOf, overTextBudget, wrapUntrustedExternalData } from "../../host-sdk/src/index";
import { createCalendarEvent, listCalendarEvents } from "./calendarBridge";
import { readAppleConfig } from "./config";
import { createOsascriptExecutor, type JxaExecutor } from "./jxaRunner";
import { completeReminder, createReminder, listReminders } from "./remindersBridge";

/** One group for the whole ecosystem, so `tool_search` finds it by any of the words people use. */
export const APPLE_NAMESPACE: ToolNamespace = {
  name: "apple",
  aliases: ["日历", "提醒", "calendar", "reminders", "ios"],
  description: "读写 macOS 日历与提醒事项：查日程、把时间块写进日历、同步与完成提醒",
};

const OFFLINE = {
  content: [{ type: "text" as const, text: "Apple 日历与提醒事项只在 Jinn 桌面应用（macOS）里可用。" }],
  details: { ok: false },
};

function jsonText(value: unknown): string {
  return JSON.stringify(value);
}

function boundedUntrustedJson(source: string, value: unknown): string {
  const wrapped = wrapUntrustedExternalData(source, jsonText(value));
  if (!overTextBudget(wrapped)) return wrapped;
  // F-37（S4 复审收口）: 整体截断会把 JSON 切成半截。改为按条保留——尽量装下多少整条就返回
  // 多少条（items/total/omitted），单条本身超限则裁掉该条的 notes 长尾；全部装不下才整体丢弃。
  const items = Array.isArray(value) ? (value as Record<string, unknown>[]) : [value as Record<string, unknown>];
  const kept: Record<string, unknown>[] = [];
  let omitted = 0;
  for (const item of items) {
    const candidate = wrapUntrustedExternalData(source, jsonText([...kept, item]));
    if (!overTextBudget(candidate)) {
      kept.push(item);
      continue;
    }
    const slim = { ...item, notes: undefined };
    if (!overTextBudget(wrapUntrustedExternalData(source, jsonText([...kept, slim])))) {
      kept.push(slim);
      continue;
    }
    omitted += 1;
  }
  if (kept.length === 0) {
    return wrapUntrustedExternalData(
      source,
      `[结果超出工具返回预算，已整条丢弃（共 ${items.length} 条）。请缩小时间窗口或指定单个日历/清单后重查。]`,
    );
  }
  return wrapUntrustedExternalData(source, jsonText({ items: kept, total: items.length, omitted }));
}

export function registerAppleTools(pi: ExtensionAPI, executor: JxaExecutor = createOsascriptExecutor()): void {
  pi.registerTool(
    defineTool({
      name: "apple_calendar_list_events",
      exposure: "deferred",
      namespace: APPLE_NAMESPACE,
      label: "查看日程",
      description: "List macOS Calendar events overlapping a time window [startIso, endIso), optionally of one calendar. Reports available calendars if calendarName does not exist.",
      annotations: { readOnlyHint: true, openWorldHint: false },
      parameters: Type.Object({
        startIso: Type.String({ description: "Window start, ISO 8601 (e.g. 2026-12-11T00:00:00+08:00)" }),
        endIso: Type.String({ description: "Window end, ISO 8601" }),
        calendarName: Type.Optional(Type.String({ description: "Only this calendar; omit to read every calendar" })),
      }),
      async execute(_toolCallId, params, signal) {
        const bridge = getToolHostBridge(signal);
        if (!bridge) return OFFLINE;
        const events = await listCalendarEvents(executor, params.startIso, params.endIso, params.calendarName, signal);
        return {
          content: [{ type: "text", text: boundedUntrustedJson("apple-calendar", events) }],
          details: { ok: true, count: events.length },
        };
      },
    }),
  );

  pi.registerTool(
    defineTool({
      name: "apple_calendar_create_event",
      exposure: "deferred",
      namespace: APPLE_NAMESPACE,
      label: "写入日程",
      description:
        "Create one macOS Calendar event in the configured calendar (default `Jinn`). Writing to another calendar is refused.",
      annotations: { readOnlyHint: false, openWorldHint: false },
      parameters: Type.Object({
        title: Type.String({ description: "Event title" }),
        startIso: Type.String({ description: "Start, ISO 8601" }),
        endIso: Type.String({ description: "End, ISO 8601" }),
        notes: Type.Optional(Type.String({ description: "Optional notes" })),
        allDay: Type.Optional(Type.Boolean({ description: "All-day event" })),
        calendarName: Type.Optional(Type.String({ description: "Must equal the configured calendar, if given" })),
      }),
      async execute(_toolCallId, params, signal) {
        const bridge = getToolHostBridge(signal);
        if (!bridge) return OFFLINE;
        const config = await readAppleConfig(bridge);
        const event = await createCalendarEvent(executor, params, config.calendarName, signal);
        return {
          content: [{ type: "text", text: `已写入「${event.calendar}」日历：${event.title}（${event.start} → ${event.end}）` }],
          details: { ok: true, event },
        };
      },
    }),
  );

  pi.registerTool(
    defineTool({
      name: "apple_reminders_list",
      exposure: "deferred",
      namespace: APPLE_NAMESPACE,
      label: "查看提醒",
      description: "List macOS Reminders, optionally of one list and optionally including completed ones.",
      annotations: { readOnlyHint: true, openWorldHint: false },
      parameters: Type.Object({
        listName: Type.Optional(Type.String({ description: "Only this list; omit to read every list" })),
        includeCompleted: Type.Optional(Type.Boolean({ description: "Include completed reminders (default false)" })),
      }),
      async execute(_toolCallId, params, signal) {
        const bridge = getToolHostBridge(signal);
        if (!bridge) return OFFLINE;
        const reminders = await listReminders(executor, params.listName, params.includeCompleted === true, signal);
        return {
          content: [{ type: "text", text: boundedUntrustedJson("apple-reminders", reminders) }],
          details: { ok: true, count: reminders.length },
        };
      },
    }),
  );

  pi.registerTool(
    defineTool({
      name: "apple_reminders_create",
      exposure: "deferred",
      namespace: APPLE_NAMESPACE,
      label: "新建提醒",
      description:
        "Create one reminder in the configured list (default `Jinn`). Another list is refused; reminders are never deleted.",
      annotations: { readOnlyHint: false, openWorldHint: false },
      parameters: Type.Object({
        title: Type.String({ description: "Reminder title" }),
        notes: Type.Optional(Type.String({ description: "Optional notes" })),
        dueIso: Type.Optional(Type.String({ description: "Optional due time, ISO 8601" })),
        listName: Type.Optional(Type.String({ description: "Must equal the configured list, if given" })),
      }),
      async execute(_toolCallId, params, signal) {
        const bridge = getToolHostBridge(signal);
        if (!bridge) return OFFLINE;
        const config = await readAppleConfig(bridge);
        const reminder = await createReminder(executor, params, config.reminderListName, signal);
        return {
          content: [{ type: "text", text: `已在「${reminder.list}」清单新建提醒：${reminder.title}` }],
          details: { ok: true, reminder },
        };
      },
    }),
  );

  pi.registerTool(
    defineTool({
      name: "apple_reminders_complete",
      exposure: "deferred",
      namespace: APPLE_NAMESPACE,
      label: "完成提醒",
      description:
        "Mark one reminder of the configured list as completed by id. Only that list is searched; reminders are never deleted.",
      annotations: { readOnlyHint: false, openWorldHint: false },
      parameters: Type.Object({
        reminderId: Type.String({ description: "Reminder id, as returned by apple_reminders_list" }),
        listName: Type.Optional(Type.String({ description: "Must equal the configured list, if given" })),
      }),
      async execute(_toolCallId, params, signal) {
        const bridge = getToolHostBridge(signal);
        if (!bridge) return OFFLINE;
        const config = await readAppleConfig(bridge);
        if (params.listName?.trim() && params.listName.trim() !== config.reminderListName) {
          throw new Error(`只允许完成「${config.reminderListName}」清单里的提醒，拒绝操作「${params.listName.trim()}」。`);
        }
        const reminder = await completeReminder(executor, params.reminderId, config.reminderListName, signal);
        return {
          content: [{ type: "text", text: `已完成「${reminder.list}」清单里的提醒：${reminder.title}` }],
          details: { ok: true, reminder },
        };
      },
    }),
  );
}
