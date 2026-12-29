import { AppWindow, AtSign, FileText, Globe, Hash, Inbox, Slash, Sparkles, Target } from "lucide-react";
import type { ReactElement } from "react";
import { OwlAvatar } from "@/components/domains/OwlAvatar";
import { cn } from "@/lib/cn";

export type ComposerTriggerKind = "@" | "/" | "#";

export interface ComposerTriggerItem {
  readonly id: string;
  readonly kind: ComposerTriggerKind;
  readonly label: string;
  readonly sublabel?: string;
  /** What the person sees in the draft: a name or title, never raw address syntax. */
  readonly insertText: string;
  /** The address the inserted label stands for; restored when the message is sent. */
  readonly ref?: string;
  readonly badge?: string;
  readonly partnerId?: string;
  readonly partnerAvatar?: string | null;
  readonly iconType?: "partner" | "browser" | "skill" | "command" | "goal" | "note" | "inbox" | "app";
  readonly immediateAction?: () => void;
}

export interface ActiveTriggerMatch {
  readonly kind: ComposerTriggerKind;
  readonly query: string;
  readonly startIndex: number;
  readonly endIndex: number;
}

/**
 * Detects an active `@`, `/`, or `#` token immediately before the caret position.
 * Only triggers at start-of-input or after whitespace so emails/URLs never false-trigger.
 */
export function detectComposerTrigger(text: string, caretIndex: number): ActiveTriggerMatch | null {
  const before = text.slice(0, caretIndex);
  const match = before.match(/(^|\s)([@/#])([^\s@/#]*)$/);
  if (!match) return null;
  const prefixWhitespace = match[1] ?? "";
  const kind = match[2] as ComposerTriggerKind;
  const query = match[3] ?? "";
  const startIndex = (match.index ?? 0) + prefixWhitespace.length;
  return {
    kind,
    query,
    startIndex,
    endIndex: caretIndex,
  };
}

interface ComposerTriggerMenuProps {
  readonly kind: ComposerTriggerKind;
  readonly items: readonly ComposerTriggerItem[];
  readonly activeIndex: number;
  readonly onSelect: (item: ComposerTriggerItem) => void;
  readonly onHover: (index: number) => void;
}

const TRIGGER_HEADER: Record<ComposerTriggerKind, { readonly title: string; readonly hint: string }> = {
  "@": { title: "提及伙伴或浏览器身份", hint: "↑↓ 选择 · Enter 插入" },
  "/": { title: "调用技能或快捷指令", hint: "↑↓ 选择 · Enter 执行" },
  "#": { title: "引用目标、笔记、收件箱或轻应用", hint: "↑↓ 选择 · Enter 引用" },
};

function renderItemIcon(item: ComposerTriggerItem): ReactElement {
  if (item.iconType === "partner") {
    return <OwlAvatar avatar={item.partnerAvatar} size="xs" className="size-6" />;
  }
  switch (item.iconType) {
    case "browser":
      return <Globe className="size-3.5 shrink-0 text-sky-400" />;
    case "skill":
      return <Sparkles className="size-3.5 shrink-0 text-amber-400" />;
    case "command":
      return <Slash className="size-3.5 shrink-0 text-primary" />;
    case "goal":
      return <Target className="size-3.5 shrink-0 text-emerald-400" />;
    case "note":
      return <FileText className="size-3.5 shrink-0 text-violet-400" />;
    case "inbox":
      return <Inbox className="size-3.5 shrink-0 text-rose-400" />;
    case "app":
      return <AppWindow className="size-3.5 shrink-0 text-cyan-400" />;
    default:
      return item.kind === "@" ? (
        <AtSign className="size-3.5 shrink-0 text-muted-foreground" />
      ) : item.kind === "/" ? (
        <Slash className="size-3.5 shrink-0 text-muted-foreground" />
      ) : (
        <Hash className="size-3.5 shrink-0 text-muted-foreground" />
      );
  }
}

export function ComposerTriggerMenu({
  kind,
  items,
  activeIndex,
  onSelect,
  onHover,
}: ComposerTriggerMenuProps): ReactElement | null {
  const header = TRIGGER_HEADER[kind];
  return (
    <div className="mb-2 overflow-hidden rounded-xl border border-border bg-popover shadow-lg">
      <div className="flex items-center justify-between border-b border-border/70 bg-surface-recessed px-3 py-1.5 text-[11px] text-muted-foreground">
        <span className="font-medium text-foreground/90">{header.title}</span>
        <span>{header.hint}</span>
      </div>
      {items.length === 0 ? (
        <div className="px-3 py-3 text-center text-xs text-muted-foreground">没有匹配项</div>
      ) : (
        <div className="max-h-56 overflow-y-auto p-1">
          {items.map((item, idx) => (
            <button
              key={item.id}
              type="button"
              onMouseDown={(e) => {
                e.preventDefault();
                onSelect(item);
              }}
              onMouseEnter={() => onHover(idx)}
              className={cn(
                "flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition-colors",
                idx === activeIndex ? "bg-accent text-foreground" : "text-foreground/85 hover:bg-accent/60",
              )}
            >
              <div className="flex min-w-0 items-center gap-2">
                {renderItemIcon(item)}
                <div className="min-w-0">
                  <div className="truncate font-medium">{item.label}</div>
                  {item.sublabel && (
                    <div className="truncate text-[11px] text-muted-foreground">{item.sublabel}</div>
                  )}
                </div>
              </div>
              {item.badge && (
                <span className="shrink-0 rounded bg-secondary px-1.5 py-0.5 text-[10px] text-muted-foreground">
                  {item.badge}
                </span>
              )}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
