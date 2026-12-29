import type { HostInboxPart, JinnHostBridge } from "../../host-sdk/src/index";
import { EXTENSION_ID, readAppleConfig } from "./config";
import type { JxaExecutor } from "./jxaRunner";
import { ApplePermissionTracker } from "./permissions";
import { listReminders, type ReminderRecord } from "./remindersBridge";

const SYNCED_CURSOR = "synced-reminder-ids";
const LAST_SYNC_CURSOR = "last_sync_at";
/** The seen set is a guard against re-ingesting, not a history: older ids age out of the cursor. */
const MAX_REMEMBERED_IDS = 1000;

export interface ReminderSyncResult {
  readonly ingestedCount: number;
  readonly deduplicatedCount: number;
  readonly summary: string;
}

/** Only what a sync uses; a test can stand in without the rest of the Inbox facet. */
export type ReminderSyncBridge = Pick<JinnHostBridge, "cursors"> & {
  readonly inbox: Pick<JinnHostBridge["inbox"], "ingest">;
};

function parseSeen(raw: string | undefined): Set<string> {
  if (!raw) return new Set();
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((id): id is string => typeof id === "string"));
  } catch {
    // The cursor is a cache of what was ingested; a damaged one may only cause a re-check, which
    // the host's externalId deduplication absorbs. Rebuilding from nothing is safe.
    return new Set();
  }
}

function reminderParts(reminder: ReminderRecord): HostInboxPart[] {
  const lines = [`清单：${reminder.list}`, reminder.dueDate ? `截止：${reminder.dueDate}` : null, reminder.notes || null];
  const text = lines.filter((line): line is string => Boolean(line)).join("\n");
  return [{ kind: "text", text }];
}

function reminderSnapshot(reminder: ReminderRecord): string {
  return [
    `清单：${reminder.list}`,
    reminder.dueDate ? `截止：${reminder.dueDate}` : null,
    reminder.notes || null,
  ]
    .filter((line): line is string => Boolean(line))
    .join("\n");
}

/**
 * Pulls the configured list's unfinished reminders into the unified Inbox. The cursor keeps the
 * ids already taken in, so a second sync of an unchanged list calls `ingest` for nothing; a page
 * cut short by `maxResults` leaves the rest unseen for the next sync.
 */
export async function syncRemindersIntoInbox(
  bridge: ReminderSyncBridge,
  executor: JxaExecutor,
  options: { readonly maxResults?: number } = {},
): Promise<ReminderSyncResult> {
  const config = await readAppleConfig(bridge);
  const reminders = await listReminders(executor, config.reminderListName, false);
  const seen = parseSeen((await bridge.cursors.get(EXTENSION_ID, SYNCED_CURSOR))?.cursorValue);
  const limit = Math.max(1, Math.min(100, Math.round(options.maxResults ?? 50)));
  const pending = reminders.filter((reminder) => !seen.has(reminder.id));
  const page = pending.slice(0, limit);

  let ingestedCount = 0;
  let deduplicatedCount = 0;
  for (const reminder of page) {
    const result = await bridge.inbox.ingest({
      sourceExtensionId: EXTENSION_ID,
      externalId: `reminder:${reminder.id}`,
      title: `[提醒事项 · ${reminder.list}] ${reminder.title}`,
      parts: reminderParts(reminder),
      snapshotText: reminderSnapshot(reminder),
    });
    if (result.deduplicated) deduplicatedCount += 1;
    else ingestedCount += 1;
    seen.add(reminder.id);
  }

  if (page.length > 0) {
    await bridge.cursors.set(
      EXTENSION_ID,
      SYNCED_CURSOR,
      JSON.stringify(Array.from(seen).slice(-MAX_REMEMBERED_IDS)),
    );
  }
  const remaining = pending.length - page.length;
  return {
    ingestedCount,
    deduplicatedCount,
    summary:
      `已从「${config.reminderListName}」清单同步：新增 ${ingestedCount} 条，去重跳过 ${deduplicatedCount} 条` +
      (remaining > 0 ? `，还有 ${remaining} 条留待下次同步。` : "。"),
  };
}

/** Registers the Reminders channel with the host; the panel and tools share the same list name. */
export function registerAppleInboxSource(
  bridge: JinnHostBridge,
  executor: JxaExecutor,
  permissions: ApplePermissionTracker = new ApplePermissionTracker(),
): void {
  bridge.inbox.registerSource({
    id: "apple-reminders",
    name: "提醒事项",
    description: "把 macOS「提醒事项」里配置清单的未完成提醒增量汇入 Jinn 统一收件箱",
    extensionId: EXTENSION_ID,
    async getStatus() {
      const [lastSync, config] = await Promise.all([
        bridge.cursors.get(EXTENSION_ID, LAST_SYNC_CURSOR),
        readAppleConfig(bridge),
      ]);
      const snapshot = await permissions.readSnapshot(bridge, config);
      const rem = snapshot?.reminders;
      let connected = false;
      let errorMessage: string | null = null;
      if (rem?.status === "unsupported") {
        connected = false;
        errorMessage = "仅支持 macOS";
      } else if (rem?.status === "authorized") {
        connected = true;
        errorMessage = rem.targetPresent ? null : rem.message;
      } else if (rem?.status === "denied") {
        connected = false;
        errorMessage = "缺少 macOS 自动化权限，请在「Apple 生态」插件设置中授权后重试。";
      } else if (rem?.status === "error") {
        connected = false;
        errorMessage = rem.message;
      } else {
        connected = false;
        errorMessage = "尚未检测「提醒事项」自动化权限，请前往「Apple 生态」插件设置点击「检测并请求权限」或立即同步一次触发授权。";
      }
      return {
        connected,
        accountSummary: config.reminderListName ? `清单：${config.reminderListName}` : "尚未选择清单",
        lastSyncAt: lastSync?.cursorValue ?? null,
        errorMessage,
      };
    },
    async syncNow(options) {
      const config = await readAppleConfig(bridge);
      const snapshot = await permissions.readSnapshot(bridge, config);
      if (snapshot?.reminders.status !== "authorized") {
        throw new Error("尚未授权「提醒事项」自动化访问，请先前往「Apple 生态」插件设置点击「授权并读取列表」。");
      }
      if (!config.reminderListName) {
        throw new Error("尚未选择同步的提醒事项清单，请先在「Apple 生态」插件设置中选择清单。");
      }
      try {
        const result = await syncRemindersIntoInbox(bridge, executor, options);
        await permissions.recordObservation(bridge, "reminders", { ok: true, targetPresent: true }, config);
        await bridge.cursors.set(EXTENSION_ID, LAST_SYNC_CURSOR, new Date().toISOString());
        return {
          ingestedCount: result.ingestedCount,
          deduplicatedCount: result.deduplicatedCount,
          summary: result.summary,
        };
      } catch (error) {
        await permissions.recordObservation(bridge, "reminders", { ok: false, error }, config);
        throw error;
      }
    },
  });
}
