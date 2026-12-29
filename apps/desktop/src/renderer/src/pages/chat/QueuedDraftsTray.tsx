import { CornerDownRight, PencilLine, Send } from "lucide-react";
import type { ReactElement } from "react";
import type { QueuedDraftMessage } from "@/store/chatSlice";
import { Button } from "@/components/ui/button";

export interface QueuedDraftsTrayProps {
  readonly items: readonly QueuedDraftMessage[];
  readonly dispatching: boolean;
  readonly onEdit: (messageId: string) => void;
  readonly onSendNow: (messageId: string) => void;
}

/**
 * Compact docked shelf rendered OUTSIDE and directly above the composer card whenever messages are
 * queued during an active turn. Keeps the input box dedicated to typing + its toolbar, with a
 * single flat list layer instead of nested cards inside the textarea container.
 */
export function QueuedDraftsTray({
  items,
  dispatching,
  onEdit,
  onSendNow,
}: QueuedDraftsTrayProps): ReactElement | null {
  if (items.length === 0) return null;

  return (
    <section
      aria-label="等待发送区"
      data-testid="queued-drafts-tray"
      className="mx-3 overflow-hidden rounded-t-xl border border-b-0 border-border/75 bg-card/90 backdrop-blur-sm"
    >
      <div className="flex items-center justify-between gap-2 border-b border-border/50 px-3 py-1.5">
        <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground">
          <CornerDownRight className="size-3 shrink-0" aria-hidden="true" />
          等待发送 · {items.length}
        </span>
        <span className="text-[11px] text-muted-foreground/80">本轮结束后按顺序自动发送</span>
      </div>
      <ul className="max-h-36 divide-y divide-border/50 overflow-y-auto">
        {items.map((message, index) => (
          <li
            key={message.id}
            className="flex items-center justify-between gap-2.5 px-3 py-2 transition-colors hover:bg-surface-recessed/50"
          >
            <div className="min-w-0 flex-1">
              <p className="line-clamp-2 whitespace-pre-wrap break-words text-xs leading-snug text-foreground">
                {message.text.trim() || "（仅附件）"}
              </p>
              {message.resources.length > 0 && (
                <p className="mt-0.5 truncate text-[11px] text-muted-foreground">
                  附件：{message.resources.map((resource) => resource.name).join("、")}
                </p>
              )}
            </div>
            <div className="flex shrink-0 items-center gap-1">
              <Button
                type="button"
                size="xs"
                variant="ghost"
                aria-label={`编辑第 ${index + 1} 条等待消息`}
                title="取回到输入框编辑；不会自动发送"
                className="h-6 rounded-md px-2 text-xs text-muted-foreground hover:text-foreground"
                onClick={() => onEdit(message.id)}
              >
                <PencilLine className="size-3" />
                编辑
              </Button>
              <Button
                type="button"
                size="xs"
                variant="secondary"
                aria-label={`立即发送第 ${index + 1} 条等待消息`}
                disabled={dispatching}
                title="立即发送；执行中会插入当前轮次"
                className="h-6 rounded-md px-2 text-xs"
                onClick={() => onSendNow(message.id)}
              >
                <Send className="size-3" />
                立即发送
              </Button>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}
