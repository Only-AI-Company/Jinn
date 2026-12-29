import type { JinnHostBridge } from "../../host-sdk/src/index";

/** The id this package keeps its own cursors and settings under. */
export const EXTENSION_ID = "@jinn/pi-ext-apple-ecosystem";

export const DEFAULT_CALENDAR_NAME = "";
export const DEFAULT_REMINDER_LIST_NAME = "";

const CALENDAR_CURSOR = "config:calendarName";
const REMINDER_LIST_CURSOR = "config:reminderListName";
const TRIGGER_ENABLED_CURSOR = "config:triggerEnabled";
const TRIGGER_SOURCES_CURSOR = "config:triggerSources";
const TRIGGER_POLL_MINUTES_CURSOR = "config:triggerPollMinutes";
const TRIGGER_COMPLETE_ON_REPLY_CURSOR = "config:triggerCompleteOnReply";

export type AppleTriggerSourceMode = "reminders" | "calendar" | "both";
export type AppleTriggerPollMinutes = 1 | 2 | 5 | 15;

export interface AppleEcosystemConfig {
  readonly calendarName: string;
  readonly reminderListName: string;
  readonly triggerEnabled: boolean;
  readonly triggerSources: AppleTriggerSourceMode;
  readonly triggerPollMinutes: AppleTriggerPollMinutes;
  readonly triggerCompleteOnReply: boolean;
}

type CursorBridge = Pick<JinnHostBridge, "cursors">;

const VALID_TRIGGER_SOURCES: ReadonlySet<string> = new Set(["reminders", "calendar", "both"]);
const VALID_POLL_MINUTES: ReadonlySet<number> = new Set([1, 2, 5, 15]);

function usableName(value: string | undefined, fallback: string): string {
  return value !== undefined ? value.trim() : fallback;
}

function parseBool(value: string | boolean | undefined, fallback: boolean): boolean {
  if (typeof value === "boolean") return value;
  if (value === "true" || value === "1") return true;
  if (value === "false" || value === "0") return false;
  return fallback;
}

function parseTriggerSources(value: string | boolean | undefined, fallback: AppleTriggerSourceMode): AppleTriggerSourceMode {
  if (typeof value === "string" && VALID_TRIGGER_SOURCES.has(value.trim())) {
    return value.trim() as AppleTriggerSourceMode;
  }
  return fallback;
}

function parsePollMinutes(value: string | boolean | undefined, fallback: AppleTriggerPollMinutes): AppleTriggerPollMinutes {
  if (typeof value === "string") {
    const parsed = Number.parseInt(value.trim(), 10);
    if (VALID_POLL_MINUTES.has(parsed)) return parsed as AppleTriggerPollMinutes;
  }
  return fallback;
}

/** The person's saved names and trigger settings, falling back to safe defaults (`Jinn` / trigger off). */
export async function readAppleConfig(bridge: CursorBridge): Promise<AppleEcosystemConfig> {
  const [calendar, reminders, triggerEnabled, triggerSources, triggerPollMinutes, triggerCompleteOnReply] =
    await Promise.all([
      bridge.cursors.get(EXTENSION_ID, CALENDAR_CURSOR),
      bridge.cursors.get(EXTENSION_ID, REMINDER_LIST_CURSOR),
      bridge.cursors.get(EXTENSION_ID, TRIGGER_ENABLED_CURSOR),
      bridge.cursors.get(EXTENSION_ID, TRIGGER_SOURCES_CURSOR),
      bridge.cursors.get(EXTENSION_ID, TRIGGER_POLL_MINUTES_CURSOR),
      bridge.cursors.get(EXTENSION_ID, TRIGGER_COMPLETE_ON_REPLY_CURSOR),
    ]);
  return {
    calendarName: usableName(calendar?.cursorValue, DEFAULT_CALENDAR_NAME),
    reminderListName: usableName(reminders?.cursorValue, DEFAULT_REMINDER_LIST_NAME),
    triggerEnabled: parseBool(triggerEnabled?.cursorValue, false),
    triggerSources: parseTriggerSources(triggerSources?.cursorValue, "reminders"),
    triggerPollMinutes: parsePollMinutes(triggerPollMinutes?.cursorValue, 2),
    triggerCompleteOnReply: parseBool(triggerCompleteOnReply?.cursorValue, true),
  };
}

/** Saves the names and trigger settings the person gave; an omitted or empty text field keeps what was there. */
export async function saveAppleConfig(
  bridge: CursorBridge,
  values: Readonly<Record<string, string | boolean>>,
): Promise<AppleEcosystemConfig> {
  const current = await readAppleConfig(bridge);
  const calendarName = usableName(typeof values.calendarName === "string" ? values.calendarName : undefined, current.calendarName);
  const reminderListName = usableName(
    typeof values.reminderListName === "string" ? values.reminderListName : undefined,
    current.reminderListName,
  );
  const triggerEnabled = parseBool(values.triggerEnabled, current.triggerEnabled);
  const triggerSources = parseTriggerSources(values.triggerSources, current.triggerSources);
  const triggerPollMinutes = parsePollMinutes(values.triggerPollMinutes, current.triggerPollMinutes);
  const triggerCompleteOnReply = parseBool(values.triggerCompleteOnReply, current.triggerCompleteOnReply);
  await Promise.all([
    bridge.cursors.set(EXTENSION_ID, CALENDAR_CURSOR, calendarName),
    bridge.cursors.set(EXTENSION_ID, REMINDER_LIST_CURSOR, reminderListName),
    bridge.cursors.set(EXTENSION_ID, TRIGGER_ENABLED_CURSOR, String(triggerEnabled)),
    bridge.cursors.set(EXTENSION_ID, TRIGGER_SOURCES_CURSOR, triggerSources),
    bridge.cursors.set(EXTENSION_ID, TRIGGER_POLL_MINUTES_CURSOR, String(triggerPollMinutes)),
    bridge.cursors.set(EXTENSION_ID, TRIGGER_COMPLETE_ON_REPLY_CURSOR, String(triggerCompleteOnReply)),
  ]);
  return {
    calendarName,
    reminderListName,
    triggerEnabled,
    triggerSources,
    triggerPollMinutes,
    triggerCompleteOnReply,
  };
}
