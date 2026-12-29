import type { BrowserProfileConfig, PartnerConfig } from "@shared/domain";
import { resourceRefText } from "@shared/resourceRefs";
import type { ActiveTriggerMatch, ComposerTriggerItem } from "./ComposerTriggerMenu";

export interface TriggerItemContext {
  readonly partners: readonly PartnerConfig[];
  readonly browserProfiles: readonly BrowserProfileConfig[];
  readonly skills: readonly { readonly name: string; readonly description: string }[];
  readonly goals: readonly { readonly id: string; readonly title: string; readonly stage: string }[];
  readonly notes: readonly { readonly topic: string; readonly preview: string }[];
  readonly unreadInbox: readonly { readonly id: string; readonly title: string }[];
  readonly lightApps?: readonly { readonly id: string; readonly name: string; readonly description: string }[];
  /** `/new` clears the draft of the thread it leaves and opens a fresh one with the same partner. */
  startNewThread(): void;
}

/** A label inserted into the draft must stay on one line; addresses do the multi-line work. */
function oneLine(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

/** The composer stores `kind:target`; the sent text needs the full address token around it. */
function address(kind: "partner" | "skill" | "goal" | "note" | "inbox" | "app", target: string): string {
  return `{{${resourceRefText(kind, target)}}}`;
}

function matches(item: ComposerTriggerItem, query: string): boolean {
  return (
    !query ||
    item.label.toLowerCase().includes(query) ||
    (item.sublabel ?? "").toLowerCase().includes(query)
  );
}

/** The candidates for the active `@` / `/` / `#` trigger, filtered by what was typed after it. */
export function buildComposerTriggerItems(match: ActiveTriggerMatch, ctx: TriggerItemContext): readonly ComposerTriggerItem[] {
  const query = match.query.toLowerCase();

  if (match.kind === "@") {
    const partnerItems: ComposerTriggerItem[] = ctx.partners
      .filter((p) => p.enabled)
      .map((p) => ({
        id: resourceRefText("partner", p.id),
        kind: "@",
        label: p.name,
        sublabel: p.description,
        insertText: `@${oneLine(p.name)} `,
        ref: address("partner", p.id),
        badge: "伙伴",
        partnerId: p.id,
        partnerAvatar: p.avatar,
        iconType: "partner",
      }));
    const profileItems: ComposerTriggerItem[] = ctx.browserProfiles.map((bp) => ({
      id: `browser:${bp.id}`,
      kind: "@",
      label: `浏览器 · ${bp.name}`,
      sublabel: bp.purpose,
      insertText: `@浏览器:${bp.name} `,
      badge: "身份",
      iconType: "browser",
    }));
    return [...partnerItems, ...profileItems].filter((item) => matches(item, query));
  }

  if (match.kind === "/") {
    const quickCommands: ComposerTriggerItem[] = [
      {
        id: "cmd:new",
        kind: "/",
        label: "/new",
        sublabel: "立即开启一条新对话",
        insertText: "",
        badge: "指令",
        iconType: "command",
        immediateAction: ctx.startNewThread,
      },
      {
        id: "cmd:memory",
        kind: "/",
        label: "/memory",
        sublabel: "读取并检查当前长期记忆 (~/.jinn/MEMORY.md)",
        insertText: "请先读取我当前的长期记忆并汇报要点。",
        badge: "指令",
        iconType: "command",
      },
      {
        id: "cmd:extensions",
        kind: "/",
        label: "/extensions",
        sublabel: "列出当前已启用的扩展、MCP 与可用技能",
        insertText: "请调用 extensions_list 列出当前所有可用扩展、MCP 和技能状态。",
        badge: "指令",
        iconType: "command",
      },
    ];
    const skillItems: ComposerTriggerItem[] = ctx.skills.map((s) => ({
      id: resourceRefText("skill", s.name),
      kind: "/",
      label: `/${s.name}`,
      sublabel: s.description,
      insertText: `/${s.name} `,
      ref: address("skill", s.name),
      badge: "技能",
      iconType: "skill",
    }));
    return [...quickCommands, ...skillItems].filter((item) => matches(item, query));
  }

  const goalItems: ComposerTriggerItem[] = ctx.goals.map((g) => ({
    id: resourceRefText("goal", g.id),
    kind: "#",
    label: g.title,
    sublabel: `推进阶段：${g.stage}`,
    insertText: `#目标:${oneLine(g.title)} `,
    ref: address("goal", g.id),
    badge: "目标",
    iconType: "goal",
  }));
  const noteItems: ComposerTriggerItem[] = ctx.notes.map((n) => ({
    id: resourceRefText("note", n.topic),
    kind: "#",
    label: n.topic,
    sublabel: n.preview,
    insertText: `#笔记:${oneLine(n.topic)} `,
    ref: address("note", n.topic),
    badge: "笔记",
    iconType: "note",
  }));
  const inboxItems: ComposerTriggerItem[] = ctx.unreadInbox.map((item) => ({
    id: resourceRefText("inbox", item.id),
    kind: "#",
    label: item.title,
    sublabel: `未读收件箱条目 (${item.id})`,
    insertText: `#收件箱:${oneLine(item.title)} `,
    ref: address("inbox", item.id),
    badge: "收件箱",
    iconType: "inbox",
  }));
  const appItems: ComposerTriggerItem[] = (ctx.lightApps ?? []).map((app) => ({
    id: resourceRefText("app", app.id),
    kind: "#",
    label: app.name,
    sublabel: app.description || app.id,
    insertText: `#应用:${oneLine(app.name)} `,
    ref: address("app", app.id),
    badge: "轻应用",
    iconType: "app",
  }));
  return [...goalItems, ...noteItems, ...inboxItems, ...appItems].filter((item) => matches(item, query));
}
