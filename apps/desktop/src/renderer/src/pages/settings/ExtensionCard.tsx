import { ArrowRight, ChevronRight, Download, Lock, Pencil, Plus, RefreshCw, SlidersHorizontal } from "lucide-react";
import type { ReactElement } from "react";
import type { ManagedExtensionInfo } from "@shared/domain";
import type { ExtensionConfigPanelSnapshot, InboxSourceStatus } from "@shared/hostBridge";
import type { McpServerView } from "@shared/ipc";
import { formatResourceRef } from "@shared/resourceRefs";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { DeleteButton } from "@/components/ui/delete-button";
import { Switch } from "@/components/ui/switch";
import { formatExtensionDisplayName, formatExtensionStatus } from "@/lib/labels";
import { ExtensionIconTile } from "./ExtensionIconTile";
import { ExtensionConfigPanel } from "./ExtensionConfigPanel";
import { EXTENSION_SOURCE_BADGES } from "./extensionFilters";

interface ExtensionCardProps {
  readonly ext: ManagedExtensionInfo;
  readonly linkedSource: InboxSourceStatus | undefined;
  readonly configPanel: ExtensionConfigPanelSnapshot | undefined;
  readonly isExpanded: boolean;
  /** The rest is for an installed extension. An official plugin that is not installed yet takes `onInstall` alone. */
  readonly onToggleExpanded?: () => void;
  readonly onToggleExtension?: (checked: boolean) => void;
  readonly onRemove?: () => void;
  readonly onGoToInbox?: () => void;
  readonly onConfigUpdated?: () => Promise<void>;
  /** For an official plugin that is not installed yet: installs it. The row offers that and nothing else. */
  readonly onInstall?: () => void;
  /** The stored configuration, when this card is an MCP server the page can edit. */
  readonly mcpConfig?: McpServerView;
  readonly onEditMcp?: (server: McpServerView) => void;
  /** A newer version is available from npm or Git. */
  readonly hasUpdate?: boolean;
  readonly updating?: boolean;
  readonly onUpdate?: () => void;
  readonly onOpenDetail?: () => void;
  readonly onRetryInstall?: () => void;
}

/** The list row of one extension: where it comes from, what it adds, and — on the right — what can be done with it. */
export function ExtensionCard({
  ext,
  linkedSource,
  configPanel,
  isExpanded,
  onToggleExpanded,
  onToggleExtension,
  onRemove,
  onGoToInbox,
  onConfigUpdated,
  onInstall,
  mcpConfig,
  onEditMcp,
  hasUpdate = false,
  updating = false,
  onUpdate,
  onOpenDetail,
  onRetryInstall,
}: ExtensionCardProps): ReactElement {
  const displayName = formatExtensionDisplayName(ext);
  // What is named in the configuration can be taken out of it. A package that is merely on disk — an
  // official plugin nobody switched on yet — has nothing to remove: it is switched off instead.
  const removable =
    ext.configured &&
    !ext.locked &&
    (ext.sourceKind === "community-package" || ext.sourceKind === "official-optional" || ext.sourceKind === "mcp-server");
  const uninstall = ext.sourceKind === "community-package";
  /** On disk with the app, but not installed: nothing is loaded, so there is no switch, no detail and no removal. */
  const installable = ext.sourceKind === "official-optional" && !ext.configured;
  const description =
    ext.description || (installable ? "随应用提供的可选插件；安装后立即加载，不需要联网下载。" : "");
  // The switch already says「on」or「off」. A status is repeated as a badge only where it says what the
  // switch cannot: that this one failed to load, or has not been checked yet.
  const needsStatusBadge = ext.status === "error" || ext.status === "configured";
  // The tool names are in the detail page; here a count says how much it adds. The skills stay by name:
  // they are what the skills page sends the person here to find.
  const adds = [
    ext.tools.length > 0 ? `${ext.tools.length} 个工具` : null,
    ext.skills.length > 0 ? `附带技能：${ext.skills.join("、")}` : null,
  ]
    .filter(Boolean)
    .join(" · ");

  const summary = (
    <span className="min-w-0 flex-1 space-y-0.5">
      <span className="flex flex-wrap items-center gap-x-1.5 gap-y-1">
        <span className="text-[13px] font-medium text-foreground">{displayName}</span>
        {installable ? (
          <Badge variant="accent">可安装</Badge>
        ) : (
          <Badge variant={ext.sourceKind === "official-optional" ? "accent" : "neutral"}>
            {EXTENSION_SOURCE_BADGES[ext.sourceKind]}
          </Badge>
        )}
        {ext.version && <Badge variant="neutral">v{ext.version}</Badge>}
        {needsStatusBadge && (
          <Badge variant={ext.status === "error" ? "danger" : "accent"}>{formatExtensionStatus(ext)}</Badge>
        )}
        {hasUpdate && <Badge variant="accent">有更新</Badge>}
        {linkedSource && (
          <Badge variant={linkedSource.connected ? "success" : "warning"}>
            {linkedSource.connected
              ? `收件箱源已连 (${linkedSource.accountSummary ?? linkedSource.name})`
              : "收件箱源待授权"}
          </Badge>
        )}
      </span>
      {(description || adds) && (
        <span className="flex min-w-0 flex-col gap-0.5 text-[11px] text-muted-foreground">
          {description && (
            <span className="min-w-0 max-w-full truncate" title={description}>
              {description}
            </span>
          )}
          {adds && <span className="min-w-0 truncate">{adds}</span>}
        </span>
      )}
    </span>
  );

  const opensDetail = Boolean(onOpenDetail) && !installable;

  return (
    <li
      data-extension-name={ext.name}
      data-resource-ref={formatResourceRef({ kind: "extension", target: ext.id })}
      className="relative px-1 py-2 transition-colors hover:bg-list-row-hover motion-reduce:transition-none"
    >
      {opensDetail && (
        // Covers the row: a click anywhere that is not a control opens the detail page. The controls
        // and the lines below are raised above it (`relative z-10`) and keep their own clicks.
        <button
          type="button"
          aria-label={`查看 ${displayName} 的详情`}
          onClick={onOpenDetail}
          className="absolute inset-0 rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
        />
      )}
      <div className="flex items-center gap-3 px-1">
        <ExtensionIconTile sourceKind={ext.sourceKind} />
        {summary}
        <div className="relative z-10 flex shrink-0 flex-wrap items-center justify-end gap-x-2 gap-y-1.5">
          {installable ? (
            onInstall && (
              <Button size="sm" variant="default" aria-label={`安装 ${displayName}`} onClick={onInstall}>
                <Plus className="size-3.5" />
                安装
              </Button>
            )
          ) : (
            <>
              {hasUpdate && onUpdate && (
                <Button size="xs" variant="default" disabled={updating} onClick={onUpdate}>
                  <Download className="size-3" />
                  {updating ? "更新中…" : "更新"}
                </Button>
              )}
              {ext.errorKind === "install" && onRetryInstall && (
                <Button size="xs" variant="secondary" onClick={onRetryInstall}>
                  <RefreshCw className="size-3" />
                  重试安装
                </Button>
              )}
              {configPanel && (
                <Button
                  size="xs"
                  variant={isExpanded ? "default" : "secondary"}
                  aria-expanded={isExpanded}
                  onClick={onToggleExpanded}
                >
                  <SlidersHorizontal className="size-3" />
                  {isExpanded ? "收起配置" : "配置"}
                </Button>
              )}
              {mcpConfig && onEditMcp && (
                <Button size="xs" variant="secondary" aria-label={`编辑 ${displayName} 的配置`} onClick={() => onEditMcp(mcpConfig)}>
                  <Pencil className="size-3" />
                  编辑
                </Button>
              )}
              {linkedSource && onGoToInbox && (
                <Button size="xs" variant="ghost" onClick={onGoToInbox}>
                  去收件箱配置
                  <ArrowRight className="size-3" />
                </Button>
              )}
              {ext.locked ? (
                <span className="inline-flex items-center gap-1 text-[11px] text-muted-foreground">
                  <Lock className="size-3" /> 核心保护
                </span>
              ) : (
                onToggleExtension && (
                  <Switch checked={ext.enabled} aria-label={`启停 ${displayName}`} onCheckedChange={(checked) => onToggleExtension(checked)} />
                )
              )}
              {removable && (
                // Kept to the closed size: while it asks, the button grows leftwards over its
                // neighbours instead of reflowing the row — which would move it under the pointer.
                <span className="relative block h-7 w-7 shrink-0">
                  <DeleteButton
                    size="sm"
                    className="absolute top-0 right-0"
                    label={uninstall ? `卸载 ${displayName}` : `移除 ${displayName}`}
                    confirmLabel={uninstall ? "确认卸载" : "确认移除"}
                    onConfirm={onRemove}
                  />
                </span>
              )}
            </>
          )}
        </div>
        {/* Last on the row, as on the skills list: it says the rest of the row opens the detail page. */}
        {opensDetail && <ChevronRight className="size-4 shrink-0 text-muted-foreground" />}
      </div>

      {/* Above the row's own button, so the reason stays text that can be read or copied. */}
      {(ext.errorMessage || ext.warningMessage) && (
        <div className="relative z-10 mt-1.5 space-y-1 pl-12">
          {ext.errorMessage && (
            <p className="text-[11px] leading-relaxed text-destructive">
              {ext.errorMessage}
              {removable && ext.errorKind === "install" && " 可以重试安装，或移除它；其余扩展不受影响。"}
            </p>
          )}
          {/* One line here, the whole of it in the detail page: a warning should not make the row three times its height. */}
          {ext.warningMessage && (
            <p className="truncate text-[11px] text-warning" title={ext.warningMessage}>
              {ext.warningMessage}
            </p>
          )}
        </div>
      )}
      {isExpanded && configPanel && onConfigUpdated && (
        <div className="relative z-10 pl-12">
          <ExtensionConfigPanel panel={configPanel} onUpdated={onConfigUpdated} />
        </div>
      )}
    </li>
  );
}
