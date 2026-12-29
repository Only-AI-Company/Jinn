import type {
  ChannelRegistration,
  ChannelReplyPayload,
  ChannelStatus,
  ExtensionConfigActionResult,
  ExtensionLifecycle,
  JinnHostBridge,
} from "../../host-sdk/src/index";
import { listCalendarEvents, type CalendarEventRecord } from "./calendarBridge";
import { EXTENSION_ID, readAppleConfig, type AppleEcosystemConfig } from "./config";
import { isTccPermissionError, type JxaExecutor } from "./jxaRunner";
import type { ApplePermissionTracker } from "./permissions";
import { listReminders, updateReminderReceipt, type ReminderRecord } from "./remindersBridge";

export const APPLE_TRIGGER_CHANNEL_ID = "apple-triggers";
const TRIGGERED_EVENTS_CURSOR = "triggered-event-ids";
const LAST_TRIGGER_POLL_CURSOR = "trigger:last_poll_at";

/** Only trigger due items within the past 24h so enabling triggers never unleashes ancient overdue history. */
export const TRIGGER_LOOKBACK_MS = 24 * 60 * 60 * 1000;
const MAX_TRIGGERED_EVENT_IDS = 500;
const MAX_BINDING_KEY_CHARS = 240;
const MAX_RECEIPT_CHARS = 320;

export type AppleTriggerBridge = Pick<JinnHostBridge, "cursors" | "channels">;

export interface AppleTriggerPollResult {
  readonly triggeredCount: number;
  readonly skippedCount: number;
  readonly errors: readonly string[];
  readonly summary: string;
}

function parseTriggeredIds(raw: string | undefined): Set<string> {
  if (!raw) return new Set();
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((item): item is string => typeof item === "string" && item.length > 0));
  } catch {
    return new Set();
  }
}

function sanitizeBindingKey(prefix: "reminder" | "calendar", rawId: string): string {
  const cleaned = rawId.replace(/[\u0000-\u001f]/gu, "").trim();
  const key = `${prefix}:${cleaned}`;
  return key.length <= MAX_BINDING_KEY_CHARS ? key : key.slice(0, MAX_BINDING_KEY_CHARS);
}

function parseReminderIdFromBindingKey(bindingKey: string): string | null {
  if (!bindingKey.startsWith("reminder:")) return null;
  const id = bindingKey.slice("reminder:".length).trim();
  return id || null;
}

function formatReminderTriggerText(reminder: ReminderRecord): string {
  const lines = [
    "[Apple 提醒事项到点触发]",
    `清单：${reminder.list}`,
    `标题：${reminder.title}`,
    reminder.dueDate ? `到期时间：${reminder.dueDate}` : null,
    reminder.notes.trim() ? `备注：\n${reminder.notes.trim()}` : null,
    "说明：这是用户在 Apple 提醒事项白名单清单中设定的到点指令，请直接按内容执行并给出简明结论；涉及高风险外发或未授权目录时仍遵循安全审批规则。",
  ];
  return lines.filter((line): line is string => Boolean(line)).join("\n");
}

function formatCalendarTriggerText(event: CalendarEventRecord): string {
  const lines = [
    "[Apple 日历日程到点触发]",
    `日历：${event.calendar}`,
    `标题：${event.title}`,
    `时间：${event.start} → ${event.end}`,
    event.notes.trim() ? `备注：\n${event.notes.trim()}` : null,
    "说明：这是用户在 Apple 日历白名单中设定的到点日程指令，请直接按内容执行并给出简明结论；涉及高风险外发或未授权目录时仍遵循安全审批规则。",
  ];
  return lines.filter((line): line is string => Boolean(line)).join("\n");
}

function formatCompactReceipt(reply: ChannelReplyPayload): string {
  const at = new Date(reply.createdAt);
  const stamp = Number.isNaN(at.getTime())
    ? ""
    : ` ${String(at.getMonth() + 1).padStart(2, "0")}-${String(at.getDate()).padStart(2, "0")} ${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`;
  const rawBody =
    reply.status === "failed"
      ? reply.error?.trim() || reply.text.trim() || "执行失败"
      : reply.status === "cancelled"
        ? "任务已取消"
        : reply.text.trim() || "已完成";
  const singleLine = rawBody.replace(/\s+/gu, " ").trim();
  const clipped = singleLine.length > MAX_RECEIPT_CHARS ? `${singleLine.slice(0, MAX_RECEIPT_CHARS - 1)}…` : singleLine;
  const tag =
    reply.status === "completed" || reply.status === "truncated"
      ? `Jinn 已完成${stamp}`
      : reply.status === "cancelled"
        ? `Jinn 已取消${stamp}`
        : `Jinn 执行失败${stamp}`;
  return `[${tag}] ${clipped}`;
}

/**
 * Decoupled due-time trigger controller built strictly on `HostBridge.channels` + `HostBridge.cursors`
 * + `HostBridge.lifecycle` (zero Host Core Apple coupling).
 */
export class AppleTriggerController {
  private timer: ReturnType<typeof setInterval> | null = null;
  private activeIntervalMs: number | null = null;
  private inflightPoll: Promise<AppleTriggerPollResult> | null = null;
  private lastPollAt: string | null = null;
  private lastError: string | null = null;
  private pausedByTcc = false;
  private readonly reminderIdByBinding = new Map<string, string>();

  constructor(
    private readonly bridge: AppleTriggerBridge,
    private readonly executor: JxaExecutor,
    private readonly permissions: ApplePermissionTracker,
    private readonly options: {
      readonly platform?: NodeJS.Platform;
      readonly now?: () => number;
      readonly lookbackMs?: number;
    } = {},
  ) {}

  private get platform(): NodeJS.Platform {
    return this.options.platform ?? process.platform;
  }

  private nowMs(): number {
    return this.options.now ? this.options.now() : Date.now();
  }

  private get lookbackMs(): number {
    return this.options.lookbackMs ?? TRIGGER_LOOKBACK_MS;
  }

  clearTccBackoff(): void {
    this.pausedByTcc = false;
    this.lastError = null;
  }

  isRunning(): boolean {
    return this.timer !== null;
  }

  getLastError(): string | null {
    return this.lastError;
  }

  /**
   * Single-flight poll of whitelisted Apple Reminders list and/or Calendar for items due within
   * `[now - lookbackMs, now]`. Never scans non-whitelisted containers.
   */
  async pollDueOnce(options: { readonly manual?: boolean; readonly signal?: AbortSignal } = {}): Promise<AppleTriggerPollResult> {
    if (this.inflightPoll) return this.inflightPoll;
    if (options.manual) this.clearTccBackoff();
    const run = this.runPollDueOnce(options).finally(() => {
      if (this.inflightPoll === run) this.inflightPoll = null;
    });
    this.inflightPoll = run;
    return run;
  }

  private async runPollDueOnce(options: { readonly manual?: boolean; readonly signal?: AbortSignal }): Promise<AppleTriggerPollResult> {
    if (this.platform !== "darwin") {
      return {
        triggeredCount: 0,
        skippedCount: 0,
        errors: ["Apple 到点触发仅支持 macOS。"],
        summary: "当前系统不是 macOS，未执行到点检查。",
      };
    }
    if (this.pausedByTcc && !options.manual) {
      return {
        triggeredCount: 0,
        skippedCount: 0,
        errors: ["等待 macOS 自动化权限恢复（已自动退避）。"],
        summary: "缺少 macOS 自动化权限，已暂停后台轮询。",
      };
    }

    const config = await readAppleConfig(this.bridge);
    const now = this.nowMs();
    const windowStart = now - this.lookbackMs;
    const triggered = parseTriggeredIds(
      (await this.bridge.cursors.get(EXTENSION_ID, TRIGGERED_EVENTS_CURSOR))?.cursorValue,
    );

    let triggeredCount = 0;
    let skippedCount = 0;
    let cursorDirty = false;
    const errors: string[] = [];

    const checkReminders = config.triggerSources === "reminders" || config.triggerSources === "both";
    const checkCalendar = config.triggerSources === "calendar" || config.triggerSources === "both";

    if (checkReminders) {
      const remSnapshot = await this.permissions.readSnapshot(this.bridge, config);
      if (remSnapshot?.reminders.status !== "authorized") {
        skippedCount += 1;
        errors.push("提醒事项尚未授权，已跳过后台轮询（请先在插件设置点击「授权并读取列表」）。");
      } else if (!config.reminderListName) {
        skippedCount += 1;
        errors.push("尚未选择白名单提醒清单，已跳过后台轮询。");
      } else {
        try {
          const reminders = await listReminders(this.executor, config.reminderListName, false, options.signal);
          await this.permissions.recordObservation(this.bridge, "reminders", { ok: true, targetPresent: true }, config);
          for (const reminder of reminders) {
            if (reminder.completed || !reminder.dueDate) continue;
            const dueMs = Date.parse(reminder.dueDate);
            if (!Number.isFinite(dueMs) || dueMs > now || dueMs < windowStart) continue;
            const eventId = `apple:reminder:${reminder.id}@${reminder.dueDate}`;
            if (triggered.has(eventId)) {
              skippedCount += 1;
              continue;
            }
            const bindingKey = sanitizeBindingKey("reminder", reminder.id);
            this.reminderIdByBinding.set(bindingKey, reminder.id);
            const delivered = await this.bridge.channels.deliverInbound({
              channelId: APPLE_TRIGGER_CHANNEL_ID,
              senderId: "owner",
              accountScope: `reminders:${config.reminderListName}`,
              bindingKey,
              eventId,
              text: formatReminderTriggerText(reminder),
            });
            triggered.add(eventId);
            cursorDirty = true;
            if (delivered.deduplicated) skippedCount += 1;
            else triggeredCount += 1;
          }
        } catch (error) {
          await this.permissions.recordObservation(this.bridge, "reminders", { ok: false, error }, config);
          const msg = error instanceof Error ? error.message : String(error);
          errors.push(`提醒事项检查失败：${msg}`);
          if (isTccPermissionError(error)) this.pausedByTcc = true;
        }
      }
    }

    if (checkCalendar) {
      const calSnapshot = await this.permissions.readSnapshot(this.bridge, config);
      if (calSnapshot?.calendar.status !== "authorized") {
        skippedCount += 1;
        errors.push("日历尚未授权，已跳过后台轮询（请先在插件设置点击「授权并读取列表」）。");
      } else if (!config.calendarName) {
        skippedCount += 1;
        errors.push("尚未选择白名单日历，已跳过后台轮询。");
      } else {
        try {
          const events = await listCalendarEvents(
            this.executor,
            new Date(windowStart).toISOString(),
            new Date(now).toISOString(),
            config.calendarName,
            options.signal,
          );
          await this.permissions.recordObservation(this.bridge, "calendar", { ok: true, targetPresent: true }, config);
          for (const event of events) {
            const startMs = Date.parse(event.start);
            if (!Number.isFinite(startMs) || startMs > now || startMs < windowStart) continue;
            const eventId = `apple:calendar:${event.id}@${event.start}`;
            if (triggered.has(eventId)) {
              skippedCount += 1;
              continue;
            }
            const bindingKey = sanitizeBindingKey("calendar", event.id);
            const delivered = await this.bridge.channels.deliverInbound({
              channelId: APPLE_TRIGGER_CHANNEL_ID,
              senderId: "owner",
              accountScope: `calendar:${config.calendarName}`,
              bindingKey,
              eventId,
              text: formatCalendarTriggerText(event),
            });
            triggered.add(eventId);
            cursorDirty = true;
            if (delivered.deduplicated) skippedCount += 1;
            else triggeredCount += 1;
          }
        } catch (error) {
          await this.permissions.recordObservation(this.bridge, "calendar", { ok: false, error }, config);
          const msg = error instanceof Error ? error.message : String(error);
          errors.push(`日历检查失败：${msg}`);
          if (isTccPermissionError(error)) this.pausedByTcc = true;
        }
      }
    }

    this.lastPollAt = new Date(now).toISOString();
    this.lastError = errors.length > 0 ? errors.join("；") : null;
    if (errors.length === 0) this.pausedByTcc = false;

    const writes: Promise<unknown>[] = [
      this.bridge.cursors.set(EXTENSION_ID, LAST_TRIGGER_POLL_CURSOR, this.lastPollAt).catch(() => undefined),
    ];
    if (cursorDirty) {
      writes.push(
        this.bridge.cursors
          .set(EXTENSION_ID, TRIGGERED_EVENTS_CURSOR, JSON.stringify(Array.from(triggered).slice(-MAX_TRIGGERED_EVENT_IDS)))
          .catch(() => undefined),
      );
    }
    await Promise.all(writes);

    const summary =
      errors.length > 0
        ? `已检查到点任务（触发 ${triggeredCount} 条），但有错误：${errors.join("；")}`
        : triggeredCount > 0
          ? `已触发 ${triggeredCount} 条到点任务${skippedCount > 0 ? `（跳过重复 ${skippedCount} 条）` : ""}。`
          : `当前没有新的到点任务${skippedCount > 0 ? `（已跳过 ${skippedCount} 条已触发记录）` : ""}。`;

    return { triggeredCount, skippedCount, errors, summary };
  }

  /** Writes a concise execution receipt back to the originating whitelisted reminder (never touches other lists). */
  async handleReply(reply: ChannelReplyPayload): Promise<void> {
    if (this.platform !== "darwin") return;
    const config = await readAppleConfig(this.bridge);
    if (!config.triggerCompleteOnReply) return;
    const reminderId = this.reminderIdByBinding.get(reply.bindingKey) ?? parseReminderIdFromBindingKey(reply.bindingKey);
    if (!reminderId) return;
    const markCompleted = reply.status === "completed" || reply.status === "truncated";
    const receiptLine = formatCompactReceipt(reply);
    await updateReminderReceipt(
      this.executor,
      { reminderId, receiptLine, markCompleted },
      config.reminderListName,
    );
  }

  async getChannelStatus(): Promise<ChannelStatus> {
    const config = await readAppleConfig(this.bridge);
    if (this.platform !== "darwin") {
      return {
        connected: false,
        ownerSummary: null,
        errorMessage: "仅支持 macOS",
      };
    }
    if (!config.triggerEnabled) {
      return {
        connected: false,
        ownerSummary: null,
        errorMessage: "未开启到点触发（可在 Apple 生态插件设置中启用）",
      };
    }
    const snapshot = await this.permissions.readSnapshot(this.bridge, config);
    const needsReminders = config.triggerSources === "reminders" || config.triggerSources === "both";
    const needsCalendar = config.triggerSources === "calendar" || config.triggerSources === "both";
    const denied =
      this.pausedByTcc ||
      (needsReminders && snapshot?.reminders.status === "denied") ||
      (needsCalendar && snapshot?.calendar.status === "denied");
    const targetParts = [
      needsReminders ? `清单「${config.reminderListName}」` : null,
      needsCalendar ? `日历「${config.calendarName}」` : null,
    ].filter((part): part is string => Boolean(part));
    const ownerSummary = `${targetParts.join(" + ")} · 每 ${config.triggerPollMinutes} 分钟`;
    if (denied) {
      return {
        connected: false,
        ownerSummary,
        errorMessage: "缺少 macOS 自动化权限，请前往插件设置授权并重试",
      };
    }
    return {
      connected: this.isRunning() && !this.lastError,
      ownerSummary,
      errorMessage: this.lastError,
    };
  }

  private async startPoller(config: AppleEcosystemConfig): Promise<ExtensionConfigActionResult> {
    if (this.platform !== "darwin") {
      return { ok: false, message: "Apple 到点触发仅支持 macOS。" };
    }
    const intervalMs = config.triggerPollMinutes * 60_000;
    if (this.timer && this.activeIntervalMs === intervalMs) {
      return { ok: true, message: `到点触发已在运行（每 ${config.triggerPollMinutes} 分钟检查一次）。` };
    }
    this.stopPoller();
    this.clearTccBackoff();
    this.activeIntervalMs = intervalMs;
    this.timer = setInterval(() => {
      void this.pollDueOnce().catch((error: unknown) => {
        console.warn(`[Jinn Apple Trigger] poll failed: ${error instanceof Error ? error.message : String(error)}`);
      });
    }, intervalMs);
    this.timer.unref?.();
    // Run an immediate check in the background so items already due don't wait a full interval.
    void this.pollDueOnce().catch(() => undefined);
    return { ok: true, message: `已启动到点触发（每 ${config.triggerPollMinutes} 分钟检查一次）。` };
  }

  private stopPoller(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.activeIntervalMs = null;
  }

  createLifecycle(): ExtensionLifecycle {
    return {
      isEnabled: async () => {
        if (this.platform !== "darwin") return false;
        const config = await readAppleConfig(this.bridge);
        return config.triggerEnabled;
      },
      start: async (signal) => {
        if (signal.aborted) return { ok: false, message: "到点触发启动已取消。" };
        const config = await readAppleConfig(this.bridge);
        if (!config.triggerEnabled) {
          this.stopPoller();
          return { ok: true, message: "到点触发未开启。" };
        }
        return this.startPoller(config);
      },
      stop: async () => {
        this.stopPoller();
        return { ok: true, message: "已停止 Apple 到点触发。" };
      },
      status: async () => {
        const config = await readAppleConfig(this.bridge);
        if (!config.triggerEnabled) return { ok: true, message: "未开启到点触发" };
        if (this.pausedByTcc) return { ok: false, message: "缺少 macOS 自动化权限，已暂停轮询" };
        return {
          ok: this.isRunning() && !this.lastError,
          message: this.lastError
            ? `运行中但最近一次检查出错：${this.lastError}`
            : this.isRunning()
              ? `运行中（每 ${config.triggerPollMinutes} 分钟${this.lastPollAt ? ` · 上次检查 ${this.lastPollAt}` : ""}）`
              : "未启动",
        };
      },
    };
  }

  createChannelRegistration(): ChannelRegistration {
    return {
      id: APPLE_TRIGGER_CHANNEL_ID,
      name: "Apple 到点触发",
      description: "轮询白名单 Apple 提醒事项清单与日历中的到点条目，自动唤醒主 Agent 执行并回写结果",
      extensionId: EXTENSION_ID,
      capabilities: ["inbound"],
      getStatus: () => this.getChannelStatus(),
      sendReply: (reply) => this.handleReply(reply),
      dispose: () => {
        this.stopPoller();
      },
    };
  }
}
