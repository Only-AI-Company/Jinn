import { Archive, ArrowRight, ArrowUpRight, Check, ChevronDown, ChevronRight, ListTodo, Plug, Quote, RotateCcw } from "lucide-react";
import { useState, type ReactElement } from "react";
import type { InboxItemRecord, InboxItemStatus } from "@shared/domain";
import { formatResourceRef } from "@shared/resourceRefs";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { DeleteButton } from "@/components/ui/delete-button";
import { ResourceChip } from "@/components/domains/ResourceChip";
import { cn } from "@/lib/cn";
import { formatDateTime } from "@/lib/datetime";

const STATUS_LABEL: Readonly<Record<InboxItemStatus, string>> = {
  unread: "未读",
  processed: "已处理",
  archived: "已归档",
};

const STATUS_VARIANT: Readonly<Record<InboxItemStatus, "accent" | "success" | "neutral">> = {
  unread: "accent",
  processed: "success",
  archived: "neutral",
};

interface InboxItemRowProps {
  readonly item: InboxItemRecord;
  /** What the item's source is called (the channel name); `手动录入` for a hand-filed item. */
  readonly sourceName: string;
  /** The package or MCP server behind the source, shown as a hint and used as the jump target. */
  readonly sourceExtensionName: string | null;
  /** What the person calls their main agent; the hand-off action names it. */
  readonly agentName: string;
  readonly onOpenSource?: () => void;
  readonly showStatus: boolean;
  readonly selectable: boolean;
  readonly selected: boolean;
  /** A citation just brought the person here; the row is marked for a moment. */
  readonly highlighted?: boolean;
  readonly onToggleSelected: (item: InboxItemRecord, selected: boolean) => void;
  readonly onDelegate: (item: InboxItemRecord) => void;
  readonly onConvertToTask?: (item: InboxItemRecord) => void;
  readonly onMarkProcessed: (item: InboxItemRecord) => void;
  readonly onStatusChange: (item: InboxItemRecord, nextStatus: InboxItemStatus) => void;
  readonly onDelete: (item: InboxItemRecord) => void;
  /**
   * Rollout 08: cites the item into the active conversation's composer. It only inserts the
   * reference text — nothing is sent, delegated, or resolved by itself.
   */
  readonly onCiteToDraft: (item: InboxItemRecord) => void;
}

/** One inbox item as a list row: source first, then what it is, then the actions for its state. */
export function InboxItemRow({
  item,
  sourceName,
  sourceExtensionName,
  agentName,
  onOpenSource,
  showStatus,
  selectable,
  selected,
  highlighted = false,
  onToggleSelected,
  onDelegate,
  onConvertToTask,
  onMarkProcessed,
  onStatusChange,
  onDelete,
  onCiteToDraft,
}: InboxItemRowProps): ReactElement {
  const archived = item.status === "archived";
  // Rollout 08: clicking the row opens its full, read-only body inline — the original text and
  // links, whatever their length — instead of sending the person to the source's settings.
  const [expanded, setExpanded] = useState(false);
  const body = item.parts
    .map((part) => (part.kind === "url" ? part.url : part.kind === "text" ? part.text : `[${part.kind}]`))
    .join(" · ");
  const canOpenSource = Boolean(onOpenSource) && Boolean(sourceExtensionName) && sourceExtensionName !== "manual";

  return (
    <div
      data-resource-ref={formatResourceRef({ kind: "inbox", target: item.id })}
      data-highlighted={highlighted ? "true" : undefined}
      className={cn(
        "flex items-start gap-3 rounded-xl px-3.5 py-3 transition-colors",
        highlighted ? "bg-primary/10" : selected ? "bg-background shadow-2xs" : "hover:bg-background/70",
      )}
    >
      <div className="flex h-6 items-center">
        {selectable ? (
          <Checkbox
            checked={selected}
            aria-label={`选择 ${item.title}`}
            onCheckedChange={(checked) => onToggleSelected(item, checked === true)}
          />
        ) : (
          <span aria-hidden="true" className="block size-4" />
        )}
      </div>

      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="truncate text-[13px] font-medium">{item.title}</span>
          {(showStatus || item.status !== "unread") && (
            <Badge variant={STATUS_VARIANT[item.status]}>{STATUS_LABEL[item.status]}</Badge>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-[11px] text-muted-foreground">
          <button
            type="button"
            disabled={!canOpenSource}
            onClick={onOpenSource}
            title={canOpenSource && sourceExtensionName ? `在设置中打开 ${sourceExtensionName}` : undefined}
            className={cn(
              "inline-flex max-w-full items-center gap-1 rounded-md px-1 py-0.5 transition-colors",
              canOpenSource
                ? "text-foreground/75 hover:bg-accent hover:text-foreground"
                : "cursor-default text-muted-foreground",
            )}
          >
            <Plug className="size-3 shrink-0" />
            <span className="truncate">{sourceName}</span>
            {canOpenSource && <ArrowUpRight className="size-3 shrink-0" />}
          </button>
          <span aria-hidden="true">·</span>
          <span>{formatDateTime(item.createdAt)}</span>
          {item.threadId && (
            <>
              <span aria-hidden="true">·</span>
              <span className="inline-flex min-w-0 items-center gap-1">
                已在对话中处理
                <ResourceChip ref={formatResourceRef({ kind: "thread", target: item.threadId })} />
              </span>
            </>
          )}
        </div>
        {body.trim() && (
          <button
            type="button"
            onClick={() => setExpanded((value) => !value)}
            aria-expanded={expanded}
            className="flex w-full cursor-pointer items-start gap-1 text-left"
          >
            {expanded ? (
              <ChevronDown className="mt-0.5 size-3 shrink-0 text-muted-foreground" />
            ) : (
              <ChevronRight className="mt-0.5 size-3 shrink-0 text-muted-foreground" />
            )}
            {expanded ? (
              <span className="min-w-0 flex-1 select-text whitespace-pre-line break-words text-xs leading-relaxed text-foreground">
                {item.parts.map((part, index) => {
                  if (part.kind === "url") {
                    return (
                      <span key={`url-${index}`} className="block break-all text-primary">
                        {part.url}
                      </span>
                    );
                  }
                  if (part.kind === "text") {
                    return (
                      <span key={`text-${index}`} className="block whitespace-pre-line">
                        {part.text}
                      </span>
                    );
                  }
                  return (
                    <span key={`part-${index}`} className="block">
                      [{part.kind}]
                    </span>
                  );
                })}
              </span>
            ) : (
              <span className="line-clamp-2 min-w-0 flex-1 whitespace-pre-line text-xs leading-relaxed text-muted-foreground">
                {body}
              </span>
            )}
          </button>
        )}
      </div>

      <div className="flex shrink-0 flex-wrap items-center justify-end gap-1.5">
        {archived ? (
          <>
            <Button size="xs" variant="secondary" onClick={() => onStatusChange(item, "unread")}>
              <RotateCcw className="size-3" />
              恢复未读
            </Button>
            <DeleteButton size="sm" label={`删除条目 ${item.title}`} onConfirm={() => onDelete(item)} />
          </>
        ) : (
          <>
            <Button size="xs" variant="default" onClick={() => onDelegate(item)}>
              交给 {agentName}
              <ArrowRight className="size-3" />
            </Button>
            {onConvertToTask && (
              <Button
                size="xs"
                variant="secondary"
                aria-label={`将 ${item.title} 转为任务`}
                title="直接生成结构化任务并保留收件箱溯源引用"
                onClick={() => onConvertToTask(item)}
              >
                <ListTodo className="size-3" />
                转为任务
              </Button>
            )}
            <Button
              size="xs"
              variant="secondary"
              aria-label={`引用 ${item.title} 到草稿`}
              title="把引用放进当前对话的输入框；不会自动发送"
              onClick={() => onCiteToDraft(item)}
            >
              <Quote className="size-3" />
              引用到草稿
            </Button>
            {item.status === "unread" && (
              <Button size="xs" variant="ghost" onClick={() => onMarkProcessed(item)}>
                <Check className="size-3" />
                标已处理
              </Button>
            )}
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={`归档条目 ${item.title}`}
              title="归档"
              onClick={() => onStatusChange(item, "archived")}
            >
              <Archive className="size-3" />
            </Button>
          </>
        )}
      </div>
    </div>
  );
}
