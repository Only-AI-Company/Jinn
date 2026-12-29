import type {
  GoalStatus,
  ManagedExtensionInfo,
  PartnerCapability,
  PartnerJobStatus,
  PartnerRuntimeKind,
  TelemetryRunStatus,
} from "@shared/domain";
import type { HostToolMetadata } from "@shared/hostBridge";
import { staticToolLabel } from "@shared/toolLabels";

/** What each extension tool calls itself; read by `formatToolLabel` before the app's own words for a tool. */
const dynamicToolLabels = new Map<string, string>();

export function setDynamicToolLabels(items: readonly HostToolMetadata[]): void {
  dynamicToolLabels.clear();
  for (const item of items) {
    if (item.name && item.label) {
      dynamicToolLabels.set(item.name, item.label);
    }
  }
}

/** A tool's name for the person: the one the tool gave itself, otherwise the app's words for it. */
export function formatToolLabel(toolName: string): string {
  return dynamicToolLabels.get(toolName) ?? staticToolLabel(toolName);
}

export function formatPartnerRuntime(runtime: PartnerRuntimeKind): string {
  switch (runtime) {
    case "pi-session":
      return "内置 Pi 引擎";
    case "cli":
      return "本地 CLI 代理";
    case "acp":
      return "ACP 协议代理";
    default:
      return runtime;
  }
}

export function formatPartnerCapability(capability: PartnerCapability): string {
  switch (capability) {
    case "design":
      return "设计";
    case "review":
      return "审查";
    case "implement":
      return "实施";
    case "research":
      return "调研";
    default:
      return capability;
  }
}

export function formatPartnerJobStatus(status: PartnerJobStatus): string {
  switch (status) {
    case "queued":
      return "排队中";
    case "running":
      return "执行中";
    case "completed":
      return "已完成";
    case "failed":
      return "执行失败";
    case "cancelled":
      return "已取消";
    case "needs_user":
      return "需要你确认";
  }
}

export function formatGoalStatus(status: GoalStatus): string {
  switch (status) {
    case "active":
      return "推进中";
    case "paused":
      return "已暂停";
    case "achieved":
      return "已达成";
    case "archived":
      return "已归档";
  }
}

export function formatTelemetryStatus(status: TelemetryRunStatus): string {
  switch (status) {
    case "running":
      return "运行中";
    case "completed":
      return "已完成";
    case "failed":
      return "执行失败";
    case "cancelled":
      return "已中止";
    case "interrupted":
      return "已中断";
  }
}

const HOST_FACET_LABELS: Readonly<Record<string, string>> = {
  safety: "安全检查",
  browser: "浏览器",
  terminal: "终端",
  partners: "伙伴",
  inbox: "收件箱",
  secrets: "钥匙串",
  oauth: "OAuth 登录",
  cursors: "同步游标",
  memory: "记忆",
  goals: "目标",
  rhythms: "定时任务",
  ui: "设置面板",
  attachments: "附件解析",
  channels: "交互通道",
  extensions: "扩展管理",
  blobs: "附件存储",
};

/** A host capability as the person reads it; an unknown one is shown as it is. */
export function formatHostFacet(facet: string): string {
  return HOST_FACET_LABELS[facet] ?? facet;
}

export function formatExtensionSource(kind: ManagedExtensionInfo["sourceKind"]): string {
  switch (kind) {
    case "jinn-builtin":
      return "Jinn 基础标准包";
    case "official-optional":
      return "独立官方插件";
    case "community-package":
      return "社区 Pi 扩展包";
    case "local-extension":
      return "本地扩展";
    case "mcp-server":
      return "独立 MCP";
  }
}

const EXTENSION_ACRONYMS = new Set([
  "mcp",
  "ai",
  "api",
  "pdf",
  "url",
  "json",
  "sql",
  "cli",
  "ui",
  "os",
  "db",
  "ssh",
  "cdp",
  "gmail",
]);

/**
 * Turns a raw package or file slug (e.g. `@jinn/pi-ext-office-docs`, `pi-ext-browser`,
 * `linear-helper.ts`) into a clean human-readable fallback name when no explicit `displayName`
 * is provided. Already-humanized labels (e.g. Chinese names or spaced titles) pass through unchanged.
 */
export function formatExtensionNameString(rawName: string): string {
  const trimmed = rawName.trim();
  if (!trimmed) return rawName;
  if (/[\u4e00-\u9fff]/.test(trimmed) || (trimmed.includes(" ") && !trimmed.startsWith("@") && !trimmed.includes("/"))) {
    return trimmed;
  }
  const withoutScope = trimmed.startsWith("@") && trimmed.includes("/") ? trimmed.slice(trimmed.indexOf("/") + 1) : trimmed;
  const withoutFileExt = withoutScope.replace(/\.(?:ts|js|mjs)$/i, "");
  const withoutPrefix = withoutFileExt.replace(/^(?:pi-ext-|jinn-ext-|ext-)/i, "");
  const base = withoutPrefix || withoutFileExt;
  const tokens = base
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[\s_\-.]+/)
    .filter(Boolean);
  if (tokens.length === 0) return trimmed;
  return tokens
    .map((token) => {
      const lower = token.toLowerCase();
      if (lower === "gmail") return "Gmail";
      if (EXTENSION_ACRONYMS.has(lower)) return lower.toUpperCase();
      return `${lower.charAt(0).toUpperCase()}${lower.slice(1)}`;
    })
    .join(" ");
}

/**
 * Human-facing display name for an extension: prefers the extension's own declared `displayName`,
 * keeps user-named MCP servers as-is, and falls back to stripping system prefixes (`@scope/pi-ext-`).
 */
export function formatExtensionDisplayName(
  ext: Pick<ManagedExtensionInfo, "name" | "displayName" | "sourceKind">,
): string {
  const explicit = ext.displayName?.trim();
  if (explicit) return explicit;
  if (ext.sourceKind === "mcp-server") return ext.name;
  return formatExtensionNameString(ext.name);
}

export function formatExtensionStatus(ext: ManagedExtensionInfo): string {
  if (ext.status === "disabled") return "已停用";
  if (ext.status === "error") {
    if (ext.errorKind === "install") return "安装失败";
    return ext.sourceKind === "mcp-server" ? "连接报错" : "加载报错";
  }
  if (ext.status === "configured") return "已配置（待检测）";
  return ext.sourceKind === "mcp-server" ? "已连接" : "运行中";
}
