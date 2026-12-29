import { AppleEcosystemError, requireIsoDate, type JxaExecutor } from "./jxaRunner";

/** One reminder as Reminders holds it, in the shape the tools hand to the model. */
export interface ReminderRecord {
  readonly id: string;
  readonly title: string;
  readonly list: string;
  readonly completed: boolean;
  readonly dueDate: string | null;
  readonly notes: string;
}

export interface ReminderInput {
  readonly title: string;
  readonly notes?: string;
  readonly dueIso?: string;
  /** Only the configured list may be written; naming another one is refused before osascript runs. */
  readonly listName?: string;
}

/** Writes and completion go here by default; reads stay open to every list. */
export const DEFAULT_REMINDER_LIST_NAME = "Jinn";

/**
 * Programs receiving their data as `argv[0]`. A title, note or list name never becomes script text.
 */
const LIST_REMINDERS_SCRIPT = `
function run(argv) {
  const input = JSON.parse(argv[0]);
  const app = Application("Reminders");
  const allNames = app.lists.name().map(String);
  if (input.listName && !allNames.includes(input.listName)) {
    return JSON.stringify({ missingContainer: input.listName, available: allNames });
  }
  const lists = input.listName
    ? app.lists.whose({ name: input.listName })()
    : app.lists();
  const out = [];
  for (const list of lists) {
    const listName = String(list.name());
    // Use whose({ completed: false }) and batch property reads to avoid O(N) per-item AppleEvents.
    const target = input.includeCompleted
      ? list.reminders
      : list.reminders.whose({ completed: false });
    let ids, names, completeds, dueDates, bodies;
    try {
      ids = target.id();
      if (!ids || ids.length === 0) continue;
      names = target.name();
      completeds = target.completed();
      dueDates = target.dueDate();
      bodies = target.body();
    } catch (_err) {
      for (const reminder of list.reminders()) {
        const completed = Boolean(reminder.completed());
        if (!input.includeCompleted && completed) continue;
        let due = null;
        try {
          const value = reminder.dueDate();
          if (value) due = value.toISOString();
        } catch (_e) { due = null; }
        out.push({
          id: String(reminder.id()),
          title: String(reminder.name() || ""),
          list: listName,
          completed: completed,
          dueDate: due,
          notes: String(reminder.body() || "")
        });
      }
      continue;
    }
    for (let i = 0; i < ids.length; i++) {
      const completed = Boolean(completeds[i]);
      if (!input.includeCompleted && completed) continue;
      let due = null;
      const rawDue = dueDates[i];
      if (rawDue && typeof rawDue.toISOString === "function") {
        try { due = rawDue.toISOString(); } catch (_e) { due = null; }
      }
      out.push({
        id: String(ids[i]),
        title: String(names[i] || ""),
        list: listName,
        completed: completed,
        dueDate: due,
        notes: String(bodies[i] || "")
      });
    }
  }
  return JSON.stringify(out);
}`;

const CREATE_REMINDER_SCRIPT = `
function run(argv) {
  const input = JSON.parse(argv[0]);
  const app = Application("Reminders");
  const list = app.lists.byName(input.listName);
  const reminder = app.Reminder({ name: input.title, body: input.notes || "" });
  list.reminders.push(reminder);
  if (input.dueIso) {
    reminder.dueDate = new Date(input.dueIso);
  }
  return JSON.stringify({
    id: String(reminder.id()),
    title: String(input.title),
    list: String(list.name()),
    completed: false,
    dueDate: input.dueIso || null,
    notes: input.notes || ""
  });
}`;

const COMPLETE_REMINDER_SCRIPT = `
function run(argv) {
  const input = JSON.parse(argv[0]);
  const app = Application("Reminders");
  const list = app.lists.byName(input.listName);
  const found = list.reminders.whose({ id: input.reminderId })();
  if (!found || found.length === 0) return JSON.stringify(null);
  const reminder = found[0];
  reminder.completed = true;
  let due = null;
  try {
    const value = reminder.dueDate();
    if (value) due = value.toISOString();
  } catch (error) {
    due = null;
  }
  return JSON.stringify({
    id: String(reminder.id()),
    title: String(reminder.name() || ""),
    list: String(list.name()),
    completed: true,
    dueDate: due,
    notes: String(reminder.body() || "")
  });
}`;

function asText(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function asReminderRecord(value: unknown): ReminderRecord {
  if (!value || typeof value !== "object") {
    throw new AppleEcosystemError("提醒事项返回的条目格式无法识别，本次操作没有结果。");
  }
  const row = value as Record<string, unknown>;
  const id = asText(row.id);
  if (!id) throw new AppleEcosystemError("提醒事项返回的条目缺少 id，本次操作没有结果。");
  return {
    id,
    title: asText(row.title),
    list: asText(row.list),
    completed: row.completed === true,
    dueDate: typeof row.dueDate === "string" && row.dueDate ? row.dueDate : null,
    notes: asText(row.notes),
  };
}

const LIST_REMINDER_LIST_NAMES_SCRIPT = `
function run() {
  const app = Application("Reminders");
  return JSON.stringify(app.lists.name().map(String));
}`;

const UPDATE_REMINDER_RECEIPT_SCRIPT = `
function run(argv) {
  const input = JSON.parse(argv[0]);
  const app = Application("Reminders");
  const list = app.lists.byName(input.listName);
  const found = list.reminders.whose({ id: input.reminderId })();
  if (!found || found.length === 0) return JSON.stringify(null);
  const reminder = found[0];
  const existingBody = String(reminder.body() || "").trim();
  const receipt = String(input.receiptLine || "").trim();
  if (receipt) {
    reminder.body = existingBody ? existingBody + "\\n\\n" + receipt : receipt;
  }
  if (input.markCompleted === true) {
    reminder.completed = true;
  }
  let due = null;
  try {
    const value = reminder.dueDate();
    if (value) due = value.toISOString();
  } catch (error) {
    due = null;
  }
  return JSON.stringify({
    id: String(reminder.id()),
    title: String(reminder.name() || ""),
    list: String(list.name()),
    completed: Boolean(reminder.completed()),
    dueDate: due,
    notes: String(reminder.body() || "")
  });
}`;

/** Lists the available macOS Reminders list names (lightweight read-only permission probe). */
export async function listReminderListNames(
  executor: JxaExecutor,
  signal?: AbortSignal,
): Promise<readonly string[]> {
  const parsed = await executor.run(LIST_REMINDER_LIST_NAMES_SCRIPT, {}, signal);
  if (!Array.isArray(parsed)) {
    throw new AppleEcosystemError("提醒事项返回的清单列表无法识别，本次权限检测没有结果。");
  }
  return parsed.map(String).filter((name) => name.length > 0);
}

/**
 * Appends a concise execution receipt to one reminder in the whitelisted list, and optionally
 * marks it completed. Scoped strictly to `allowedListName`.
 */
export async function updateReminderReceipt(
  executor: JxaExecutor,
  input: {
    readonly reminderId: string;
    readonly receiptLine: string;
    readonly markCompleted: boolean;
  },
  allowedListName: string = DEFAULT_REMINDER_LIST_NAME,
  signal?: AbortSignal,
): Promise<ReminderRecord> {
  const allowed = allowedListName.trim() || DEFAULT_REMINDER_LIST_NAME;
  const id = input.reminderId.trim();
  if (!id) throw new AppleEcosystemError("回写提醒回执需要它的 id，本次没有做任何修改。");
  const parsed = await executor.run(
    UPDATE_REMINDER_RECEIPT_SCRIPT,
    {
      listName: allowed,
      reminderId: id,
      receiptLine: input.receiptLine.trim(),
      markCompleted: input.markCompleted === true,
    },
    signal,
  );
  if (parsed === null) {
    throw new AppleEcosystemError(`在「${allowed}」清单里没有找到 id 为 ${id} 的提醒，本次没有做任何修改。`);
  }
  return asReminderRecord(parsed);
}

/** Reads reminders, optionally of one list and optionally including completed ones. */
export async function listReminders(
  executor: JxaExecutor,
  listName?: string,
  includeCompleted = false,
  signal?: AbortSignal,
): Promise<readonly ReminderRecord[]> {
  const payload = {
    listName: listName?.trim() || null,
    includeCompleted,
  };
  const parsed = await executor.run(LIST_REMINDERS_SCRIPT, payload, signal);
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && "missingContainer" in parsed) {
    const info = parsed as { missingContainer?: unknown; available?: unknown };
    const available = Array.isArray(info.available) ? info.available.map(String) : [];
    const hint = available.length > 0 ? `当前可用清单：${available.join("、")}。` : "当前未发现任何可用提醒清单。";
    throw new AppleEcosystemError(`找不到名为「${String(info.missingContainer ?? listName ?? "")}」的提醒清单。${hint}`);
  }
  if (!Array.isArray(parsed)) {
    throw new AppleEcosystemError("提醒事项返回的条目不是列表，本次读取没有结果。");
  }
  return parsed.map(asReminderRecord);
}

/** Creates one reminder, and only in the list the extension is configured for. */
export async function createReminder(
  executor: JxaExecutor,
  input: ReminderInput,
  allowedListName: string = DEFAULT_REMINDER_LIST_NAME,
  signal?: AbortSignal,
): Promise<ReminderRecord> {
  const allowed = allowedListName.trim() || DEFAULT_REMINDER_LIST_NAME;
  const requested = input.listName?.trim();
  if (requested && requested !== allowed) {
    throw new AppleEcosystemError(`只允许写入「${allowed}」清单，拒绝写入「${requested}」。请改写到「${allowed}」，或先在插件设置里调整同步清单。`);
  }
  const title = input.title.trim();
  if (!title) throw new AppleEcosystemError("提醒标题不能为空，本次没有创建任何提醒。");
  const dueIso = input.dueIso?.trim() ? requireIsoDate(input.dueIso, "截止时间") : null;
  const payload = {
    listName: allowed,
    title,
    notes: input.notes?.trim() ?? "",
    dueIso,
  };
  return asReminderRecord(await executor.run(CREATE_REMINDER_SCRIPT, payload, signal));
}

/**
 * Marks one reminder of the configured list done. The id is looked up inside that list only, so an
 * id from another list cannot be completed through this call.
 */
export async function completeReminder(
  executor: JxaExecutor,
  reminderId: string,
  allowedListName: string = DEFAULT_REMINDER_LIST_NAME,
  signal?: AbortSignal,
): Promise<ReminderRecord> {
  const allowed = allowedListName.trim() || DEFAULT_REMINDER_LIST_NAME;
  const id = reminderId.trim();
  if (!id) throw new AppleEcosystemError("完成提醒需要它的 id，本次没有做任何修改。");
  const parsed = await executor.run(COMPLETE_REMINDER_SCRIPT, { listName: allowed, reminderId: id }, signal);
  if (parsed === null) {
    throw new AppleEcosystemError(`在「${allowed}」清单里没有找到 id 为 ${id} 的提醒，本次没有做任何修改。`);
  }
  return asReminderRecord(parsed);
}
