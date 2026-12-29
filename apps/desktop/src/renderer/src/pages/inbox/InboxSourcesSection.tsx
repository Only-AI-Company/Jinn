import { ChevronDown, ChevronRight, Inbox } from "lucide-react";
import { useState, type ReactElement } from "react";
import type { ManagedExtensionInfo } from "@shared/domain";
import type { InboxSourceStatus } from "@shared/hostBridge";
import { Button } from "@/components/ui/button";
import { InboxSourceCard } from "./InboxSourceCard";

interface InboxSourcesSectionProps {
  readonly sources: readonly InboxSourceStatus[];
  readonly extensions: readonly ManagedExtensionInfo[];
  readonly reload: () => Promise<void>;
  /** Opens the package or MCP server behind a source in Settings, by its stable id. */
  readonly onOpenExtension: (extensionId: string) => void;
  readonly onManage: () => void;
}

/**
 * Every inbox channel the host knows of, one card each. A channel whose package is switched off
 * stays here with its switch off, so it is always visible where it can be turned back on.
 *
 * Rollout 08: the section folds to one summary line so a healthy setup does not occupy the first
 * screen; it expands by itself while any source is disconnected, and folds and opens on demand.
 */
export function InboxSourcesSection({
  sources,
  extensions,
  reload,
  onOpenExtension,
  onManage,
}: InboxSourcesSectionProps): ReactElement {
  const connectedCount = sources.filter((source) => source.connected).length;
  const disconnectedCount = sources.length - connectedCount;
  // A disconnected source is actionable attention: expanded until it is resolved.
  const [expanded, setExpanded] = useState(disconnectedCount > 0);
  const open = expanded || disconnectedCount > 0;
  const extensionOf = (source: InboxSourceStatus): ManagedExtensionInfo | undefined =>
    extensions.find((ext) => ext.id === source.extensionId || ext.name === source.extensionId);

  if (sources.length === 0) {
    return (
      <section className="space-y-2.5">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <h2 className="text-[14px] font-semibold">来源</h2>
            <p className="text-[11px] text-muted-foreground">
              所有提供收件箱的插件与 MCP 服务都在这里；卡片上的开关只管所属插件本身。
            </p>
          </div>
          <Button size="xs" variant="secondary" onClick={onManage}>
            管理插件
          </Button>
        </div>
        <div className="flex flex-col items-center gap-2 rounded-2xl bg-surface-recessed/65 px-4 py-8 text-center text-xs text-muted-foreground">
          <Inbox className="size-5 opacity-40" />
          <p>还没有可见的来源渠道。</p>
          <p className="text-[11px]">
            启用一个提供收件箱的插件（例如 Gmail）后，它会一直留在这里，可以随时启停、连接账号与同步。
          </p>
          <Button size="xs" variant="secondary" className="rounded-full" onClick={onManage}>
            前往插件设置
          </Button>
        </div>
      </section>
    );
  }

  return (
    <section className="space-y-2.5">
      <div className="flex items-center justify-between gap-3 rounded-2xl bg-surface-recessed/70 px-4 py-3 transition-colors">
        <button
          type="button"
          onClick={() => setExpanded((value) => !value)}
          aria-expanded={open}
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left"
        >
          {open ? <ChevronDown className="size-4 shrink-0 text-muted-foreground" /> : <ChevronRight className="size-4 shrink-0 text-muted-foreground" />}
          <span className="text-[14px] font-semibold">来源</span>
          <span className="truncate text-[11px] text-muted-foreground">
            {sources.length} 个渠道
            {connectedCount > 0 ? ` · ${connectedCount} 个已连接` : ""}
            {disconnectedCount > 0 ? ` · ${disconnectedCount} 个待连接` : ""}
          </span>
        </button>
        <Button size="xs" variant="ghost" onClick={onManage}>
          管理插件
        </Button>
      </div>

      {open && (
        <div className="grid gap-3 md:grid-cols-2">
          {sources.map((source) => {
            const extension = extensionOf(source);
            return (
              <InboxSourceCard
                key={source.id}
                source={source}
                extension={extension}
                onReload={reload}
                onOpenExtension={() => onOpenExtension(extension?.id ?? source.extensionId)}
              />
            );
          })}
        </div>
      )}
    </section>
  );
}
