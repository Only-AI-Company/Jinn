import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ExtensionConfigAction, ExtensionConfigField, ExtensionConfigPanelStatus } from "../../host-sdk/src/index";
import { getJinnHostBridge, isRefusingFacet } from "../../host-sdk/src/index";
import { DEFAULT_CALENDAR_NAME } from "./calendarBridge";
import { EXTENSION_ID, readAppleConfig, saveAppleConfig, type AppleEcosystemConfig } from "./config";
import { registerAppleInboxSource } from "./inboxSource";
import { createOsascriptExecutor } from "./jxaRunner";
import {
  ApplePermissionTracker,
  formatPermissionReport,
  openMacAutomationSettings,
  type ApplePermissionSnapshot,
} from "./permissions";
import { DEFAULT_REMINDER_LIST_NAME } from "./remindersBridge";
import { registerAppleTools } from "./tools";
import { AppleTriggerController } from "./triggerChannel";

const CONFIG_FIELDS: readonly ExtensionConfigField[] = [
  {
    key: "calendarName",
    label: "日历（写入与监听）",
    type: "select",
    section: "数据源选择",
    placeholder: "请先授权并读取日历列表",
    description: "仅读写所选日历；点击下方「授权并读取列表」后自动列出本机日历。",
  },
  {
    key: "reminderListName",
    label: "提醒清单（同步与监听）",
    type: "select",
    section: "数据源选择",
    placeholder: "请先授权并读取清单列表",
    description: "仅同步与触发所选清单；点击下方「授权并读取列表」后自动列出本机清单。",
  },
  {
    key: "triggerEnabled",
    label: "启用到点自动触发",
    type: "boolean",
    section: "到点自动触发",
    description: "开启后按周期检查已选清单/日历的到期条目（仅回溯 24 小时内），自动唤醒主 Agent 执行。",
  },
  {
    key: "triggerSources",
    label: "到点触发来源",
    type: "select",
    section: "到点自动触发",
    visibleWhen: { fieldKey: "triggerEnabled", equals: true },
    options: [
      { value: "reminders", label: "仅提醒事项（白名单清单）" },
      { value: "calendar", label: "仅日历（白名单日历）" },
      { value: "both", label: "提醒事项 + 日历" },
    ],
    description: "限定监听的来源范围；绝不会扫描非白名单日历或共享日历。",
  },
  {
    key: "triggerPollMinutes",
    label: "检查间隔",
    type: "select",
    section: "到点自动触发",
    visibleWhen: { fieldKey: "triggerEnabled", equals: true },
    options: [
      { value: "1", label: "每 1 分钟" },
      { value: "2", label: "每 2 分钟" },
      { value: "5", label: "每 5 分钟" },
      { value: "15", label: "每 15 分钟" },
    ],
    description: "到点触发轮询周期；iPhone 上创建的提醒经 iCloud 同步到本机后会在下一次检查触发。",
  },
  {
    key: "triggerCompleteOnReply",
    label: "完成后回写提醒并勾选",
    type: "boolean",
    section: "到点自动触发",
    visibleWhen: { fieldKey: "triggerEnabled", equals: true },
    description: "由提醒触发的任务结束后，把简短执行结果追加到原提醒备注；成功时自动勾选完成。",
  },
];

const CONFIG_ACTIONS: readonly ExtensionConfigAction[] = [
  {
    id: "probe_permissions",
    label: "授权并读取列表",
    variant: "default",
  },
  {
    id: "open_automation_settings",
    label: "打开系统自动化设置",
    variant: "secondary",
  },
  {
    id: "poll_triggers_now",
    label: "立即检查到点任务",
    variant: "secondary",
  },
];

function summarizePanelStatus(
  config: AppleEcosystemConfig,
  snapshot: ApplePermissionSnapshot | null,
  triggerRunning: boolean,
  triggerError: string | null,
): { readonly connected: boolean; readonly summary: string } {
  const triggerLabel = !config.triggerEnabled
    ? "到点触发：未开启"
    : triggerError
      ? "到点触发：异常"
      : triggerRunning
        ? `到点触发：运行中（每 ${config.triggerPollMinutes} 分钟）`
        : "到点触发：待启动";

  if (!snapshot) {
    return {
      connected: false,
      summary: `尚未检测 macOS 自动化权限 · ${triggerLabel}`,
    };
  }
  if (snapshot.calendar.status === "unsupported" || snapshot.reminders.status === "unsupported") {
    return {
      connected: false,
      summary: "仅支持 macOS",
    };
  }
  const calOk = snapshot.calendar.status === "authorized";
  const remOk = snapshot.reminders.status === "authorized";
  if (calOk && remOk) {
    const missingParts = [
      !config.calendarName
        ? "尚未选择日历"
        : !snapshot.calendar.targetPresent
          ? `未找到日历「${config.calendarName}」`
          : null,
      !config.reminderListName
        ? "尚未选择清单"
        : !snapshot.reminders.targetPresent
          ? `未找到清单「${config.reminderListName}」`
          : null,
    ].filter((part): part is string => Boolean(part));
    const containerNote =
      missingParts.length > 0
        ? missingParts.join("、")
        : `日历「${config.calendarName}」· 清单「${config.reminderListName}」`;
    return {
      connected: true,
      summary: `已授权 · ${containerNote} · ${triggerLabel}`,
    };
  }
  const issues = [
    snapshot.calendar.status === "denied"
      ? "日历未授权"
      : snapshot.calendar.status === "error"
        ? "日历检测异常"
        : !calOk
          ? "日历未检测"
          : null,
    snapshot.reminders.status === "denied"
      ? "提醒事项未授权"
      : snapshot.reminders.status === "error"
        ? "提醒事项检测异常"
        : !remOk
          ? "提醒事项未检测"
          : null,
  ].filter((item): item is string => Boolean(item));
  return {
    connected: false,
    summary: `${issues.join(" · ")} · ${triggerLabel}`,
  };
}

/**
 * Standard Independent Pi 1.11.0 Package: `@jinn/pi-ext-apple-ecosystem`.
 *
 * Host Core stays vendor-agnostic: everything Apple-specific lives here, reaches the person's
 * machine through `osascript` with a JSON payload, and talks to Jinn only through generic bridge
 * facets (`inbox`, `cursors`, `ui`, `channels`, `lifecycle`). Writes and triggers are strictly
 * confined to the whitelisted calendar and reminder list; deleting events or reminders is never offered.
 */
export default function jinnAppleEcosystemExtension(pi: ExtensionAPI): void {
  const executor = createOsascriptExecutor();
  registerAppleTools(pi, executor);

  const bridge = getJinnHostBridge();
  if (!bridge) return;

  const permissions = new ApplePermissionTracker();
  registerAppleInboxSource(bridge, executor, permissions);

  const hasChannels = Boolean(bridge.channels && !isRefusingFacet(bridge.channels));
  const hasLifecycle = Boolean(bridge.lifecycle && !isRefusingFacet(bridge.lifecycle));
  const triggerController = hasChannels ? new AppleTriggerController(bridge, executor, permissions) : null;

  if (triggerController) {
    bridge.channels.registerChannel(triggerController.createChannelRegistration());
    if (hasLifecycle) {
      bridge.lifecycle.register(EXTENSION_ID, triggerController.createLifecycle());
    }
  }

  const reconcileTriggerLifecycle = async (): Promise<void> => {
    if (!triggerController || !hasLifecycle) return;
    await bridge.lifecycle.control(EXTENSION_ID, "reconcile").catch(() => undefined);
  };

  bridge.ui.registerExtensionConfig({
    extensionId: EXTENSION_ID,
    title: "Apple 日历与提醒事项",
    description:
      "读写本机日历与提醒事项，支持权限检测与白名单到点自动触发；写入与触发严格限定在配置的同名日历/清单内，且不提供删除能力。",
    fields: [...CONFIG_FIELDS],
    actions: [...CONFIG_ACTIONS],
    async getStatus(): Promise<ExtensionConfigPanelStatus> {
      const config = await readAppleConfig(bridge);
      const snapshot = await permissions.readSnapshot(bridge, config);
      const summary = summarizePanelStatus(
        config,
        snapshot,
        triggerController?.isRunning() ?? false,
        triggerController?.getLastError() ?? null,
      );
      const uniqueCalendars = Array.from(new Set(snapshot?.calendar.containers ?? []));
      const uniqueReminders = Array.from(new Set(snapshot?.reminders.containers ?? []));
      return {
        summary: summary.summary,
        connected: summary.connected,
        values: {
          calendarName: config.calendarName,
          reminderListName: config.reminderListName,
          triggerEnabled: config.triggerEnabled,
          triggerSources: config.triggerSources,
          triggerPollMinutes: String(config.triggerPollMinutes),
          triggerCompleteOnReply: config.triggerCompleteOnReply,
        },
        configuredSecrets: [],
        dynamicOptions: {
          calendarName: uniqueCalendars.map((name) => ({ value: name, label: name })),
          reminderListName: uniqueReminders.map((name) => ({ value: name, label: name })),
        },
      };
    },
    async saveValues(values) {
      const saved = await saveAppleConfig(bridge, values);
      triggerController?.clearTccBackoff();
      await reconcileTriggerLifecycle();
      return {
        ok: true,
        configurationSaved: true,
        message:
          `已保存：日历「${saved.calendarName}」、清单「${saved.reminderListName}」，到点触发${saved.triggerEnabled ? `已开启（每 ${saved.triggerPollMinutes} 分钟）` : "已关闭"}。`,
      };
    },
    async runAction(actionId, values) {
      if (actionId === "open_automation_settings") {
        try {
          await openMacAutomationSettings();
          return {
            ok: true,
            message: "已打开系统设置 → 隐私与安全性 → 自动化；勾选 Jinn 对「日历」与「提醒事项」的权限后点击「检测并请求权限」。",
          };
        } catch (error) {
          return {
            ok: false,
            message: error instanceof Error ? error.message : "无法打开系统自动化设置。",
          };
        }
      }

      if (actionId === "probe_permissions") {
        let savedConfig: AppleEcosystemConfig;
        let configurationSaved = false;
        if (values && Object.keys(values).length > 0) {
          savedConfig = await saveAppleConfig(bridge, values);
          configurationSaved = true;
        } else {
          savedConfig = await readAppleConfig(bridge);
        }
        const snapshot = await permissions.probeAndSave(bridge, executor, savedConfig);
        const ok = snapshot.calendar.status === "authorized" && snapshot.reminders.status === "authorized";
        if (ok) {
          triggerController?.clearTccBackoff();
          await reconcileTriggerLifecycle();
        }
        return {
          ok,
          configurationSaved,
          message: formatPermissionReport(snapshot),
        };
      }

      if (actionId === "poll_triggers_now") {
        if (!triggerController) {
          return { ok: false, message: "当前宿主未启用通道能力，无法执行到点任务检查。" };
        }
        let configurationSaved = false;
        if (values && Object.keys(values).length > 0) {
          await saveAppleConfig(bridge, values);
          configurationSaved = true;
          await reconcileTriggerLifecycle();
        }
        const result = await triggerController.pollDueOnce({ manual: true });
        return {
          ok: result.errors.length === 0,
          configurationSaved,
          message: result.summary,
        };
      }

      return { ok: false, message: `未知操作：${actionId}` };
    },
  });
}
