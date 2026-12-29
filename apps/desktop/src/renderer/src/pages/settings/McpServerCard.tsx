import { Pencil } from "lucide-react";
import type { ReactElement } from "react";
import type { ManagedExtensionInfo } from "@shared/domain";
import type { McpServerView } from "@shared/ipc";
import { formatResourceRef } from "@shared/resourceRefs";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { DeleteButton } from "@/components/ui/delete-button";
import { Switch } from "@/components/ui/switch";
import { formatExtensionStatus } from "@/lib/labels";
import { ExtensionIconTile } from "./ExtensionIconTile";
import { mcpAddressOf } from "./extensionFilters";

interface McpServerCardProps {
  readonly ext: ManagedExtensionInfo;
  readonly server: McpServerView | undefined;
  readonly onEdit: (server: McpServerView) => void;
  readonly onToggle: (checked: boolean) => void;
  readonly onRemove: () => void;
  readonly onOpenDetail?: () => void;
}

function transportLabel(server: McpServerView | undefined): string {
  return server?.config.url ? "远程地址" : "本地命令";
}

function exposureBadge(server: McpServerView | undefined): {
  readonly label: string;
  readonly variant: "neutral" | "accent" | "warning";
} {
  switch (server?.config.exposure) {
    case "direct":
      return { label: "直接声明", variant: "accent" };
    case "hidden":
      return { label: "已隐藏", variant: "neutral" };
    case "codemode":
      return { label: "仅脚本（未启用）", variant: "warning" };
    default:
      return { label: "按需搜索", variant: "neutral" };
  }
}

const statusVariant = (ext: ManagedExtensionInfo): "success" | "danger" | "accent" | "neutral" =>
  ext.status === "ready" ? "success" : ext.status === "error" ? "danger" : ext.status === "configured" ? "accent" : "neutral";

/** One configured MCP server as a list row: whether it answers, what it is, where it runs from — then edit, switch and removal. */
export function McpServerCard({ ext, server, onEdit, onToggle, onRemove, onOpenDetail }: McpServerCardProps): ReactElement {
  const address = mcpAddressOf(server?.config);
  const loadout = exposureBadge(server);
  const description = server?.config.description?.trim();
  const strict = server?.config.trust === "strict";
  return (
    <li
      data-extension-name={ext.name}
      data-resource-ref={formatResourceRef({ kind: "extension", target: ext.id })}
      className="flex items-center gap-3 px-2 py-2 transition-colors hover:bg-list-row-hover motion-reduce:transition-none"
    >
      <ExtensionIconTile sourceKind="mcp-server" transport={server?.config.url ? "remote" : "local"} />
      <div className="min-w-0 flex-1 space-y-0.5">
        <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1">
          <span className="text-[13px] font-medium text-foreground">{ext.name}</span>
          {/* First of the badges: whether the service answers is what this page is read for. */}
          <Badge variant={statusVariant(ext)}>{formatExtensionStatus(ext)}</Badge>
          <Badge variant="neutral">{transportLabel(server)}</Badge>
          <Badge variant={loadout.variant}>{loadout.label}</Badge>
          <Badge variant={strict ? "warning" : "neutral"}>{strict ? "每次确认" : "常规放行"}</Badge>
        </div>
        {description && (
          <div className="truncate text-[11px] text-muted-foreground" title={description}>
            {description}
          </div>
        )}
        {(address || ext.tools.length > 0) && (
          <div className="flex min-w-0 items-center gap-1.5 text-[11px] text-muted-foreground">
            {address && (
              <span className="min-w-0 truncate font-mono" title={address}>
                {address}
              </span>
            )}
            {/* The count says what the service adds; the names are on the tooltip, a long list would push the address out of the row. */}
            {address && ext.tools.length > 0 && (
              <span aria-hidden="true" className="shrink-0">
                ·
              </span>
            )}
            {ext.tools.length > 0 && (
              <span className="shrink-0" title={ext.tools.join(", ")}>
                {ext.tools.length} 个工具
              </span>
            )}
          </div>
        )}
        {ext.errorMessage && (
          <div
            className="line-clamp-3 break-all text-[11px] leading-relaxed text-destructive"
            title={ext.errorMessage}
          >
            {ext.errorMessage}
          </div>
        )}
      </div>
      <div className="flex shrink-0 flex-wrap items-center justify-end gap-x-2 gap-y-1.5">
        {onOpenDetail && (
          <Button size="xs" variant="ghost" aria-label={`查看 ${ext.name} 详情`} onClick={onOpenDetail}>
            详情
          </Button>
        )}
        {server && (
          <Button size="xs" variant="secondary" aria-label={`编辑 ${ext.name} 的配置`} onClick={() => onEdit(server)}>
            <Pencil className="size-3" />
            编辑
          </Button>
        )}
        <Switch checked={ext.enabled} aria-label={`启停 ${ext.name}`} onCheckedChange={onToggle} />
        {/* Kept to the closed size: while it asks, the button grows leftwards over its neighbours instead of reflowing the row. */}
        <span className="relative block h-7 w-7 shrink-0">
          <DeleteButton size="sm" className="absolute top-0 right-0" label={`移除 ${ext.name}`} confirmLabel="确认移除" onConfirm={onRemove} />
        </span>
      </div>
    </li>
  );
}
