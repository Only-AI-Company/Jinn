import { AppWindow, BookOpen, Database, ClipboardList, Inbox, MessageSquare, Settings, Target, Users, type LucideIcon } from "lucide-react";
import type { AppPageId } from "@/store/useAppStore";
export const PAGE_LABELS: Readonly<Record<AppPageId, string>> = {
  chat: "对话", inbox: "收件箱", goals: "目标与定时任务", resources: "任务与产物",
  partners: "伙伴", memory: "记忆", assets: "资产", apps: "轻应用", settings: "设置",
};
export const PRIMARY_NAVIGATION: readonly { readonly id: AppPageId; readonly icon: LucideIcon }[] = [
  { id: "goals", icon: Target },
  { id: "resources", icon: ClipboardList },
  { id: "apps", icon: AppWindow },
  { id: "partners", icon: Users },
  { id: "memory", icon: BookOpen },
  { id: "assets", icon: Database },
  { id: "inbox", icon: Inbox },
];
// The chat route is still reachable from references, history and global search; it is not a sidebar destination.
export const CURRENT_CHAT_SHORTCUT = { id: "chat" as const, icon: MessageSquare, label: "返回当前对话" };
export const SETTINGS_NAVIGATION = { id: "settings" as const, icon: Settings };
