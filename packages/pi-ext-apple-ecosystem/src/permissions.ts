import { execFile } from "node:child_process";
import type { JinnHostBridge } from "../../host-sdk/src/index";
import { listCalendarNames } from "./calendarBridge";
import { EXTENSION_ID, type AppleEcosystemConfig } from "./config";
import { AppleEcosystemError, assertMacPlatform, isTccPermissionError, type JxaExecutor } from "./jxaRunner";
import { listReminderListNames } from "./remindersBridge";

const LAST_PROBE_CURSOR = "permission:last_probe";
const AUTOMATION_SETTINGS_URL = "x-apple.systempreferences:com.apple.preference.security?Privacy_Automation";

export type AppleAppAccessStatus = "authorized" | "denied" | "unsupported" | "error" | "unknown";

export interface AppleAppProbeResult {
  readonly status: AppleAppAccessStatus;
  readonly targetName: string;
  readonly targetPresent: boolean;
  readonly containers: readonly string[];
  readonly message: string;
  readonly checkedAt: string | null;
}

export interface ApplePermissionSnapshot {
  readonly calendar: AppleAppProbeResult;
  readonly reminders: AppleAppProbeResult;
  readonly checkedAt: string | null;
}

export type PermissionCursorBridge = Pick<JinnHostBridge, "cursors">;

function unknownAppProbe(targetName: string, label: string): AppleAppProbeResult {
  return {
    status: "unknown",
    targetName,
    targetPresent: false,
    containers: [],
    message: `${label}尚未检测授权`,
    checkedAt: null,
  };
}

function unsupportedAppProbe(targetName: string, label: string, checkedAt: string): AppleAppProbeResult {
  return {
    status: "unsupported",
    targetName,
    targetPresent: false,
    containers: [],
    message: `${label}仅支持 macOS`,
    checkedAt,
  };
}

function describeContainers(label: string, targetName: string, containers: readonly string[]): {
  readonly targetPresent: boolean;
  readonly message: string;
} {
  if (!targetName.trim()) {
    const available = containers.slice(0, 6).join("、");
    const suffix = containers.length > 6 ? ` 等 ${containers.length} 个` : "";
    return {
      targetPresent: false,
      message:
        containers.length > 0
          ? `${label}已授权，尚未选择目标（当前可用：${available}${suffix}）`
          : `${label}已授权，尚未选择目标`,
    };
  }
  const targetPresent = containers.includes(targetName);
  if (targetPresent) {
    return {
      targetPresent: true,
      message: `${label}已授权（已找到「${targetName}」）`,
    };
  }
  const available = containers.slice(0, 6).join("、");
  const suffix = containers.length > 6 ? ` 等 ${containers.length} 个` : "";
  return {
    targetPresent: false,
    message:
      containers.length > 0
        ? `${label}已授权，但未找到「${targetName}」（当前可用：${available}${suffix}）`
        : `${label}已授权，但未找到「${targetName}」`,
  };
}

function classifyAppError(
  error: unknown,
  label: string,
  targetName: string,
  checkedAt: string,
): AppleAppProbeResult {
  if (error instanceof AppleEcosystemError && error.code === "platform_unsupported") {
    return unsupportedAppProbe(targetName, label, checkedAt);
  }
  if (isTccPermissionError(error)) {
    return {
      status: "denied",
      targetName,
      targetPresent: false,
      containers: [],
      message: `${label}未获 macOS 自动化授权`,
      checkedAt,
    };
  }
  const detail = error instanceof Error ? error.message : String(error);
  return {
    status: "error",
    targetName,
    targetPresent: false,
    containers: [],
    message: `${label}检测失败：${detail}`,
    checkedAt,
  };
}

async function probeSingleApp(
  label: string,
  targetName: string,
  listNames: () => Promise<readonly string[]>,
  checkedAt: string,
): Promise<AppleAppProbeResult> {
  try {
    const containers = await listNames();
    const described = describeContainers(label, targetName, containers);
    return {
      status: "authorized",
      targetName,
      targetPresent: described.targetPresent,
      containers,
      message: described.message,
      checkedAt,
    };
  } catch (error) {
    return classifyAppError(error, label, targetName, checkedAt);
  }
}

/** Runs a lightweight read-only probe against both macOS Calendar and Reminders (triggers TCC prompt on first run). */
export async function probeApplePermissions(
  executor: JxaExecutor,
  config: Pick<AppleEcosystemConfig, "calendarName" | "reminderListName">,
  options: { readonly platform?: NodeJS.Platform; readonly signal?: AbortSignal; readonly now?: () => Date } = {},
): Promise<ApplePermissionSnapshot> {
  const platform = options.platform ?? process.platform;
  const checkedAt = (options.now?.() ?? new Date()).toISOString();
  if (platform !== "darwin") {
    return {
      calendar: unsupportedAppProbe(config.calendarName, "日历", checkedAt),
      reminders: unsupportedAppProbe(config.reminderListName, "提醒事项", checkedAt),
      checkedAt,
    };
  }
  const [calendar, reminders] = await Promise.all([
    probeSingleApp("日历", config.calendarName, () => listCalendarNames(executor, options.signal), checkedAt),
    probeSingleApp("提醒事项", config.reminderListName, () => listReminderListNames(executor, options.signal), checkedAt),
  ]);
  return { calendar, reminders, checkedAt };
}

/** Opens macOS System Settings directly on Privacy & Security -> Automation. */
export function openMacAutomationSettings(platform: NodeJS.Platform = process.platform): Promise<void> {
  assertMacPlatform(platform);
  return new Promise<void>((resolve, reject) => {
    execFile("open", [AUTOMATION_SETTINGS_URL], { timeout: 10_000 }, (error) => {
      if (error) {
        reject(new AppleEcosystemError(`无法打开系统设置「自动化」页面：${error.message}`));
        return;
      }
      resolve();
    });
  });
}

function isValidStatus(value: unknown): value is AppleAppAccessStatus {
  return value === "authorized" || value === "denied" || value === "unsupported" || value === "error" || value === "unknown";
}

function parseAppProbe(raw: unknown, fallbackTarget: string, label: string): AppleAppProbeResult {
  if (!raw || typeof raw !== "object") return unknownAppProbe(fallbackTarget, label);
  const obj = raw as Record<string, unknown>;
  const status = isValidStatus(obj.status) ? obj.status : "unknown";
  const containers = Array.isArray(obj.containers)
    ? obj.containers.filter((item): item is string => typeof item === "string")
    : [];
  const targetName = typeof obj.targetName === "string" && obj.targetName ? obj.targetName : fallbackTarget;
  const checkedAt = typeof obj.checkedAt === "string" ? obj.checkedAt : null;
  if (status === "authorized") {
    const described = describeContainers(label, fallbackTarget, containers);
    return {
      status,
      targetName: fallbackTarget,
      targetPresent: containers.length > 0 ? described.targetPresent : obj.targetPresent === true && targetName === fallbackTarget,
      containers,
      message: containers.length > 0 ? described.message : typeof obj.message === "string" ? obj.message : `${label}已授权`,
      checkedAt,
    };
  }
  return {
    status,
    targetName: fallbackTarget,
    targetPresent: false,
    containers,
    message: typeof obj.message === "string" && obj.message ? obj.message : `${label}尚未检测授权`,
    checkedAt,
  };
}

function parseSnapshot(
  raw: string | undefined,
  config: Pick<AppleEcosystemConfig, "calendarName" | "reminderListName">,
): ApplePermissionSnapshot | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") return null;
    return {
      calendar: parseAppProbe(parsed.calendar, config.calendarName, "日历"),
      reminders: parseAppProbe(parsed.reminders, config.reminderListName, "提醒事项"),
      checkedAt: typeof parsed.checkedAt === "string" ? parsed.checkedAt : null,
    };
  } catch {
    return null;
  }
}

/**
 * Tracks real macOS Automation permission state across the config panel, Inbox source, and
 * due-time trigger channel without firing `osascript` passively on every UI render.
 */
export class ApplePermissionTracker {
  private cached: ApplePermissionSnapshot | null = null;

  constructor(private readonly platform: NodeJS.Platform = process.platform) {}

  async readSnapshot(
    bridge: PermissionCursorBridge,
    config: Pick<AppleEcosystemConfig, "calendarName" | "reminderListName">,
  ): Promise<ApplePermissionSnapshot | null> {
    if (this.platform !== "darwin") {
      return {
        calendar: unsupportedAppProbe(config.calendarName, "日历", new Date().toISOString()),
        reminders: unsupportedAppProbe(config.reminderListName, "提醒事项", new Date().toISOString()),
        checkedAt: null,
      };
    }
    if (this.cached) {
      return {
        calendar: parseAppProbe(this.cached.calendar, config.calendarName, "日历"),
        reminders: parseAppProbe(this.cached.reminders, config.reminderListName, "提醒事项"),
        checkedAt: this.cached.checkedAt,
      };
    }
    const stored = await bridge.cursors.get(EXTENSION_ID, LAST_PROBE_CURSOR).catch(() => null);
    const parsed = parseSnapshot(stored?.cursorValue, config);
    this.cached = parsed;
    return parsed;
  }

  async probeAndSave(
    bridge: PermissionCursorBridge,
    executor: JxaExecutor,
    config: Pick<AppleEcosystemConfig, "calendarName" | "reminderListName">,
    signal?: AbortSignal,
  ): Promise<ApplePermissionSnapshot> {
    const snapshot = await probeApplePermissions(executor, config, { platform: this.platform, signal });
    this.cached = snapshot;
    await bridge.cursors.set(EXTENSION_ID, LAST_PROBE_CURSOR, JSON.stringify(snapshot)).catch(() => undefined);
    return snapshot;
  }

  async recordObservation(
    bridge: PermissionCursorBridge,
    app: "calendar" | "reminders",
    outcome: { readonly ok: true; readonly targetPresent?: boolean } | { readonly ok: false; readonly error: unknown },
    config: Pick<AppleEcosystemConfig, "calendarName" | "reminderListName">,
  ): Promise<void> {
    const nowIso = new Date().toISOString();
    const prior = (await this.readSnapshot(bridge, config)) ?? {
      calendar: unknownAppProbe(config.calendarName, "日历"),
      reminders: unknownAppProbe(config.reminderListName, "提醒事项"),
      checkedAt: null,
    };
    const label = app === "calendar" ? "日历" : "提醒事项";
    const targetName = app === "calendar" ? config.calendarName : config.reminderListName;
    const prevApp = prior[app];
    const nextApp: AppleAppProbeResult = outcome.ok
      ? {
          status: "authorized",
          targetName,
          targetPresent: outcome.targetPresent ?? prevApp.targetPresent,
          containers: prevApp.containers,
          message:
            outcome.targetPresent === true
              ? `${label}已授权（已找到「${targetName}」）`
              : prevApp.status === "authorized" && prevApp.containers.length > 0
                ? describeContainers(label, targetName, prevApp.containers).message
                : `${label}已授权`,
          checkedAt: nowIso,
        }
      : classifyAppError(outcome.error, label, targetName, nowIso);
    const next: ApplePermissionSnapshot = {
      ...prior,
      [app]: nextApp,
      checkedAt: nowIso,
    };
    this.cached = next;
    await bridge.cursors.set(EXTENSION_ID, LAST_PROBE_CURSOR, JSON.stringify(next)).catch(() => undefined);
  }
}

export function formatPermissionReport(snapshot: ApplePermissionSnapshot): string {
  const parts = [snapshot.calendar.message, snapshot.reminders.message];
  const anyDenied = snapshot.calendar.status === "denied" || snapshot.reminders.status === "denied";
  if (anyDenied) {
    parts.push("请点击「打开系统自动化设置」，在 隐私与安全性 → 自动化 中勾选 Jinn 对「日历」与「提醒事项」的权限后重试。");
  }
  return parts.join("；");
}
