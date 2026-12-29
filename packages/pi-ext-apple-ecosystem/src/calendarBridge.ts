import { AppleEcosystemError, requireIsoDate, type JxaExecutor } from "./jxaRunner";

/** One event as the calendar holds it, in the shape the tools hand to the model. */
export interface CalendarEventRecord {
  readonly id: string;
  readonly title: string;
  readonly calendar: string;
  readonly start: string;
  readonly end: string;
  readonly notes: string;
  readonly allDay: boolean;
}

export interface CalendarEventInput {
  readonly title: string;
  readonly startIso: string;
  readonly endIso: string;
  readonly notes?: string;
  readonly allDay?: boolean;
  /** Only the configured calendar may be written; naming another one is refused before osascript runs. */
  readonly calendarName?: string;
}

/** Writes go here by default; reads stay open to every calendar. */
export const DEFAULT_CALENDAR_NAME = "Jinn";

/**
 * The program: payload arrives as argv[0], every value is read from it. Kept as one constant so no
 * caller can splice a title, note or calendar name into the script that macOS executes.
 */
const LIST_EVENTS_SCRIPT = `
function run(argv) {
  const input = JSON.parse(argv[0]);
  const app = Application("Calendar");
  const startDateObj = new Date(input.startIso);
  const endDateObj = new Date(input.endIso);
  const start = startDateObj.getTime();
  const end = endDateObj.getTime();
  const allNames = app.calendars.name().map(String);
  if (input.calendarName && !allNames.includes(input.calendarName)) {
    return JSON.stringify({ missingContainer: input.calendarName, available: allNames });
  }
  const calendars = input.calendarName
    ? app.calendars.whose({ name: input.calendarName })()
    : app.calendars();
  const out = [];
  for (const calendar of calendars) {
    const name = String(calendar.name());
    // Batch-filter with JXA whose() and batch-fetch properties to avoid O(N) per-event AppleEvents.
    const matched = calendar.events.whose({
      _and: [{ startDate: { _lessThan: endDateObj } }, { endDate: { _greaterThan: startDateObj } }]
    });
    let uids, summaries, starts, ends, descriptions, allDays;
    try {
      uids = matched.uid();
      if (!uids || uids.length === 0) continue;
      summaries = matched.summary();
      starts = matched.startDate();
      ends = matched.endDate();
      descriptions = matched.description();
      allDays = matched.alldayEvent();
    } catch (_err) {
      // Fallback if Calendar refuses compound whose() on a virtual calendar
      const evs = calendar.events();
      for (const event of evs) {
        const es = event.startDate();
        const ee = event.endDate();
        if (es.getTime() < end && ee.getTime() > start) {
          out.push({
            id: String(event.uid()),
            title: String(event.summary() || ""),
            calendar: name,
            start: es.toISOString(),
            end: ee.toISOString(),
            notes: String(event.description() || ""),
            allDay: Boolean(event.alldayEvent())
          });
        }
      }
      continue;
    }
    for (let i = 0; i < uids.length; i++) {
      const es = starts[i];
      const ee = ends[i];
      if (!es || !ee) continue;
      if (es.getTime() < end && ee.getTime() > start) {
        out.push({
          id: String(uids[i]),
          title: String(summaries[i] || ""),
          calendar: name,
          start: es.toISOString(),
          end: ee.toISOString(),
          notes: String(descriptions[i] || ""),
          allDay: Boolean(allDays[i])
        });
      }
    }
  }
  return JSON.stringify(out);
}`;

const CREATE_EVENT_SCRIPT = `
function run(argv) {
  const input = JSON.parse(argv[0]);
  const app = Application("Calendar");
  const calendar = app.calendars.byName(input.calendarName);
  const start = new Date(input.startIso);
  const end = new Date(input.endIso);
  if (end.getTime() <= start.getTime()) {
    throw new Error("结束时间必须晚于开始时间");
  }
  const event = app.Event({
    summary: input.title,
    startDate: start,
    endDate: end,
    description: input.notes || "",
    alldayEvent: Boolean(input.allDay)
  });
  calendar.events.push(event);
  return JSON.stringify({
    id: String(event.uid()),
    title: String(input.title),
    calendar: String(calendar.name()),
    start: start.toISOString(),
    end: end.toISOString(),
    notes: input.notes || "",
    allDay: Boolean(input.allDay)
  });
}`;

function asText(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function asEventRecord(value: unknown): CalendarEventRecord {
  if (!value || typeof value !== "object") {
    throw new AppleEcosystemError("日历返回的日程格式无法识别，本次读取没有结果。");
  }
  const row = value as Record<string, unknown>;
  const id = asText(row.id);
  if (!id) throw new AppleEcosystemError("日历返回的日程缺少 id，本次读取没有结果。");
  return {
    id,
    title: asText(row.title),
    calendar: asText(row.calendar),
    start: asText(row.start),
    end: asText(row.end),
    notes: asText(row.notes),
    allDay: row.allDay === true,
  };
}

const LIST_CALENDAR_NAMES_SCRIPT = `
function run() {
  const app = Application("Calendar");
  return JSON.stringify(app.calendars.name().map(String));
}`;

/** Lists the available macOS Calendar container names (lightweight read-only permission probe). */
export async function listCalendarNames(
  executor: JxaExecutor,
  signal?: AbortSignal,
): Promise<readonly string[]> {
  const parsed = await executor.run(LIST_CALENDAR_NAMES_SCRIPT, {}, signal);
  if (!Array.isArray(parsed)) {
    throw new AppleEcosystemError("日历返回的名称列表无法识别，本次权限检测没有结果。");
  }
  return parsed.map(String).filter((name) => name.length > 0);
}

/** Reads events overlapping `[startIso, endIso)`, optionally of one calendar only. */
export async function listCalendarEvents(
  executor: JxaExecutor,
  startIso: string,
  endIso: string,
  calendarName?: string,
  signal?: AbortSignal,
): Promise<readonly CalendarEventRecord[]> {
  const start = requireIsoDate(startIso, "开始时间");
  const end = requireIsoDate(endIso, "结束时间");
  if (new Date(end).getTime() <= new Date(start).getTime()) {
    throw new AppleEcosystemError("结束时间必须晚于开始时间，本次没有读取日程。");
  }
  const payload = {
    startIso: start,
    endIso: end,
    calendarName: calendarName?.trim() || null,
  };
  const parsed = await executor.run(LIST_EVENTS_SCRIPT, payload, signal);
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && "missingContainer" in parsed) {
    const info = parsed as { missingContainer?: unknown; available?: unknown };
    const available = Array.isArray(info.available) ? info.available.map(String) : [];
    const hint = available.length > 0 ? `当前可用日历：${available.join("、")}。` : "当前未发现任何可用日历。";
    throw new AppleEcosystemError(`找不到名为「${String(info.missingContainer ?? calendarName ?? "")}」的日历。${hint}`);
  }
  if (!Array.isArray(parsed)) {
    throw new AppleEcosystemError("日历返回的日程不是列表，本次读取没有结果。");
  }
  return parsed.map(asEventRecord);
}

/** Writes one event, and only into the calendar the extension is configured for. */
export async function createCalendarEvent(
  executor: JxaExecutor,
  input: CalendarEventInput,
  allowedCalendarName: string = DEFAULT_CALENDAR_NAME,
  signal?: AbortSignal,
): Promise<CalendarEventRecord> {
  const allowed = allowedCalendarName.trim() || DEFAULT_CALENDAR_NAME;
  const requested = input.calendarName?.trim();
  if (requested && requested !== allowed) {
    throw new AppleEcosystemError(`只允许写入「${allowed}」日历，拒绝写入「${requested}」。请改写到「${allowed}」，或先在插件设置里调整写入日历。`);
  }
  const title = input.title.trim();
  if (!title) throw new AppleEcosystemError("日程标题不能为空，本次没有创建任何日程。");
  const start = requireIsoDate(input.startIso, "开始时间");
  const end = requireIsoDate(input.endIso, "结束时间");
  if (new Date(end).getTime() <= new Date(start).getTime()) {
    throw new AppleEcosystemError("结束时间必须晚于开始时间，本次没有创建任何日程。");
  }
  const payload = {
    calendarName: allowed,
    title,
    startIso: start,
    endIso: end,
    notes: input.notes?.trim() ?? "",
    allDay: input.allDay === true,
  };
  return asEventRecord(await executor.run(CREATE_EVENT_SCRIPT, payload, signal));
}
