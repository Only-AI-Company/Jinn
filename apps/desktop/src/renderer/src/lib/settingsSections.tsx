import { Activity, Archive, Globe, KeyRound, Palette, Plug, Server, Sparkles } from "lucide-react";
import type { ReactNode } from "react";
import type { SettingsTabId } from "@/store/useAppStore";

/**
 * The settings sections, in the order the sidebar lists them and the order they are read in.
 * One source for the sidebar, the page header and the content: adding a section is one entry here
 * plus one branch in SettingsPage.
 */
export type SettingsGroupId = "preferences" | "capabilities" | "system";

export interface SettingsGroup {
  readonly id: SettingsGroupId;
  readonly label: string;
}

export const SETTINGS_GROUPS: readonly SettingsGroup[] = [
  { id: "preferences", label: "偏好设置" },
  { id: "capabilities", label: "能力管理" },
  { id: "system", label: "系统" },
];

export interface SettingsSection {
  readonly id: SettingsTabId;
  readonly group: SettingsGroupId;
  /** What the sidebar row says. */
  readonly label: string;
  /** What the content's heading says. */
  readonly title: string;
  readonly description: string;
  readonly icon: ReactNode;
}

export const SETTINGS_SECTIONS: readonly SettingsSection[] = [
  {
    id: "models",
    group: "preferences",
    label: "模型服务",
    title: "模型服务",
    description: "配置服务商与 API Key，选择新对话默认使用的模型。",
    icon: <KeyRound className="size-4" />,
  },
  {
    id: "appearance",
    group: "preferences",
    label: "外观与目录",
    title: "外观与目录",
    description: "选择主题，查看系统目录与工作目录的分工。",
    icon: <Palette className="size-4" />,
  },
  {
    id: "skills",
    group: "capabilities",
    label: "技能",
    title: "技能",
    description: "浏览与编辑主 Agent 的技能：个人技能可编辑，其他来源的技能由其来源管理。",
    icon: <Sparkles className="size-4" />,
  },
  {
    id: "plugins",
    group: "capabilities",
    label: "插件",
    title: "插件",
    description: "浏览、安装和管理 Pi 扩展包：内置能力、可选官方插件、社区包与本地扩展。",
    icon: <Plug className="size-4" />,
  },
  {
    id: "mcp",
    group: "capabilities",
    label: "MCP 服务",
    title: "MCP 服务",
    description: "添加和管理 MCP 工具服务；本地命令或远程地址均可，密钥只存进钥匙串。",
    icon: <Server className="size-4" />,
  },
  {
    id: "browser",
    group: "system",
    label: "浏览器身份",
    title: "浏览器身份",
    description: "管理 Jinn 浏览器的身份、站点路由与登录态。",
    icon: <Globe className="size-4" />,
  },
  {
    id: "telemetry",
    group: "system",
    label: "运行统计",
    title: "运行统计",
    description: "运行次数、工具调用与最近的外发动作记录。",
    icon: <Activity className="size-4" />,
  },
  {
    id: "backup",
    group: "system",
    label: "备份",
    title: "备份",
    description: "导出设置、知识与数据；密钥不会写进备份。",
    icon: <Archive className="size-4" />,
  },
];

export type SettingsSidebarEntry =
  | { readonly kind: "heading"; readonly groupId: SettingsGroupId; readonly label: string }
  | { readonly kind: "section"; readonly section: SettingsSection };

/** Flattens grouped sections into sidebar entries (group heading followed by its sections) in group order. */
export function buildSettingsSidebarEntries(
  sections: readonly SettingsSection[] = SETTINGS_SECTIONS,
): readonly SettingsSidebarEntry[] {
  const entries: SettingsSidebarEntry[] = [];
  for (const group of SETTINGS_GROUPS) {
    const members = sections.filter((section) => section.group === group.id);
    if (members.length === 0) continue;
    entries.push({ kind: "heading", groupId: group.id, label: group.label });
    for (const section of members) {
      entries.push({ kind: "section", section });
    }
  }
  return entries;
}

export function settingsSection(id: SettingsTabId): SettingsSection {
  return SETTINGS_SECTIONS.find((section) => section.id === id) ?? SETTINGS_SECTIONS[0]!;
}
