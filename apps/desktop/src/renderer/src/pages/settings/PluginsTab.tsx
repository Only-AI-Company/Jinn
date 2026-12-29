import { ArrowUpCircle, Download, Loader2, Plus, RefreshCw } from "lucide-react";
import { useId, useState, type ReactElement } from "react";
import type { ManagedExtensionInfo } from "@shared/domain";
import type { ExtensionConfigPanelSnapshot, InboxSourceStatus } from "@shared/hostBridge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { SearchInput } from "@/components/ui/search-input";
import { formatDateTime } from "@/lib/datetime";
import { ExtensionCard } from "./ExtensionCard";
import { PluginDetailView } from "./PluginDetailView";
import {
  EXTENSION_SOURCE_FILTERS,
  countExtensionSources,
  filterPluginRows,
  listPluginRows,
  resolveExtensionSourceFilter,
  type ExtensionSourceFilter,
} from "./extensionFilters";
import { usePluginManagement, type PluginFilter } from "./usePluginManagement";

interface PluginsTabProps {
  readonly extensions: readonly ManagedExtensionInfo[];
  readonly extensionConfigs: readonly ExtensionConfigPanelSnapshot[];
  readonly expandedConfigId: string | null;
  readonly inboxSources: readonly InboxSourceStatus[];
  readonly pkgInput: string;
  readonly reloading: boolean;
  readonly onExpandedConfigIdChange: (id: string | null) => void;
  readonly onPkgInputChange: (value: string) => void;
  readonly onReload: () => void;
  readonly onAddPackage: () => void;
  readonly onToggleExtension: (ext: ManagedExtensionInfo, checked: boolean) => void;
  readonly onInstallExtension: (ext: ManagedExtensionInfo) => void;
  readonly onRemoveExtension: (ext: ManagedExtensionInfo) => void;
  readonly onGoToInbox: () => void;
  readonly onConfigUpdated: () => Promise<void>;
  readonly onOpenSkill: (skillPath: string) => void;
  /** After an update or uninstall the page takes the listing the host just produced. */
  readonly onExtensionsChanged: (next: readonly ManagedExtensionInfo[]) => Promise<void>;
}

const STATUS_FILTERS: readonly { readonly id: PluginFilter; readonly label: string }[] = [
  { id: "all", label: "全部" },
  { id: "enabled", label: "已启用" },
  { id: "disabled", label: "已停用" },
  { id: "error", label: "有问题" },
  { id: "update", label: "有更新" },
];

/**
 * Plugins, read in the order a person needs them: where to install one, then one list of everything
 * — what this build offers that is not installed yet, what was added, and what is built in — each
 * row with its source, what it adds, and what can be done with it. MCP servers are a separate
 * section: they are configured, not installed.
 */
export function PluginsTab({
  extensions,
  extensionConfigs,
  expandedConfigId,
  inboxSources,
  pkgInput,
  reloading,
  onExpandedConfigIdChange,
  onPkgInputChange,
  onReload,
  onAddPackage,
  onToggleExtension,
  onInstallExtension,
  onRemoveExtension,
  onGoToInbox,
  onConfigUpdated,
  onOpenSkill,
  onExtensionsChanged,
}: PluginsTabProps): ReactElement {
  const management = usePluginManagement({ extensions, onExtensionsChanged });
  const [confirmUpdate, setConfirmUpdate] = useState<{ readonly id?: string } | null>(null);
  const [installOpen, setInstallOpen] = useState(false);
  const [sourceFilter, setSourceFilter] = useState<ExtensionSourceFilter>("all");
  const listHeadingId = useId();

  // The source is one filter and the status another; each narrows on its own, and the search on top.
  const rows = listPluginRows(extensions);
  const counts = countExtensionSources(rows);
  const sourceInForce = resolveExtensionSourceFilter(sourceFilter, counts);
  const visible = filterPluginRows(
    rows,
    sourceInForce,
    management.filter,
    management.query,
    (id) => management.updates.has(id),
  );

  const renderExtensionCard = (ext: ManagedExtensionInfo): ReactElement => {
    const linkedSource = inboxSources.find((src) => src.extensionId === ext.name);
    const configPanel = extensionConfigs.find((cfg) => cfg.extensionId === ext.name);
    const isExpanded = configPanel !== undefined && expandedConfigId === ext.name;
    return (
      <ExtensionCard
        key={ext.id}
        ext={ext}
        linkedSource={linkedSource}
        configPanel={configPanel}
        isExpanded={isExpanded}
        onToggleExpanded={() => onExpandedConfigIdChange(isExpanded ? null : ext.name)}
        onToggleExtension={(checked) => onToggleExtension(ext, checked)}
        onRemove={() =>
          ext.sourceKind === "community-package" ? void management.uninstall(ext) : onRemoveExtension(ext)
        }
        onGoToInbox={onGoToInbox}
        onConfigUpdated={onConfigUpdated}
        onInstall={ext.configured ? undefined : () => onInstallExtension(ext)}
        hasUpdate={management.updates.has(ext.id)}
        updating={management.updatingId === ext.id}
        onUpdate={() => setConfirmUpdate({ id: ext.id })}
        onOpenDetail={() => void management.openDetail(ext.id)}
        onRetryInstall={() => void management.retryInstall(ext)}
      />
    );
  };

  if (management.detail) {
    const detail = management.detail;
    return (
      <>
        <PluginDetailView
          detail={detail}
          hasUpdate={management.updates.has(detail.info.id)}
          updating={management.updatingId === detail.info.id}
          onBack={management.closeDetail}
          onToggle={(checked) => onToggleExtension(detail.info, checked)}
          onUpdate={() => setConfirmUpdate({ id: detail.info.id })}
          onUninstall={() => void management.uninstall(detail.info)}
          onRemove={() => {
            management.closeDetail();
            onRemoveExtension(detail.info);
          }}
          onDeleteLocal={() => void management.deleteLocal(detail.info)}
          onOpenLocal={() => void management.openLocal(detail.info)}
          onRetryInstall={() => void management.retryInstall(detail.info)}
          onGoToInbox={onGoToInbox}
          onConfigUpdated={onConfigUpdated}
          onOpenSkill={onOpenSkill}
        />
        {renderUpdateDialog()}
      </>
    );
  }

  if (management.detailLoading) {
    return (
      <div className="space-y-3">
        <Button
          variant="ghost"
          size="sm"
          className="-ml-2 text-xs font-normal text-muted-foreground"
          onClick={management.closeDetail}
        >
          返回插件列表
        </Button>
        <div className="py-12 text-center text-xs text-muted-foreground">正在读取插件详情…</div>
      </div>
    );
  }

  function renderUpdateDialog(): ReactElement {
    return (
      <Dialog open={confirmUpdate !== null} onOpenChange={(open) => { if (!open) setConfirmUpdate(null); }}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{confirmUpdate?.id ? "更新插件" : "全部更新"}</DialogTitle>
            <DialogDescription>
              会下载并运行新版本代码；当前配置保留。更新过程中不要退出应用。
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setConfirmUpdate(null)}>
              取消
            </Button>
            <Button
              onClick={() => {
                const target = confirmUpdate;
                setConfirmUpdate(null);
                if (target) void management.update(target.id);
              }}
            >
              开始更新
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    );
  }

  const emptyText = (): string => {
    const typed = management.query.trim();
    if (typed) return `没有匹配「${typed}」的扩展；换个词，或清空搜索看全部。`;
    const source = EXTENSION_SOURCE_FILTERS.find((item) => item.value === sourceInForce)?.label;
    const status = STATUS_FILTERS.find((item) => item.id === management.filter)?.label;
    if (sourceInForce !== "all" && management.filter !== "all") {
      return `「${source}」里没有「${status}」的扩展；点「全部」可以放宽条件。`;
    }
    if (sourceInForce !== "all") return `没有「${source}」的扩展；点「全部」可以看所有扩展。`;
    if (management.filter !== "all") return `没有「${status}」的扩展；点「全部」可以看所有扩展。`;
    return "没有可列出的扩展；可以从上方安装一个。";
  };

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <div role="group" aria-label="按来源筛选" className="inline-flex flex-wrap items-center gap-0.5 rounded-full bg-surface-recessed p-1">
          {EXTENSION_SOURCE_FILTERS.filter(({ value }) => value !== "external" || counts.external > 0).map(({ value, label }) => {
            const active = sourceInForce === value;
            return (
              <Button
                key={value}
                type="button"
                size="xs"
                variant="ghost"
                aria-pressed={active}
                aria-label={`${label}（${counts[value]} 个）`}
                onClick={() => setSourceFilter(value)}
                className={
                  active
                    ? "h-6.5 rounded-full bg-background px-2.5 text-[11.5px] font-medium text-foreground shadow-2xs hover:bg-background"
                    : "h-6.5 rounded-full px-2.5 text-[11.5px] text-muted-foreground hover:text-foreground"
                }
              >
                {label}
                <span className="tabular-nums opacity-70">{counts[value]}</span>
              </Button>
            );
          })}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {management.updates.size > 0 && (
            <Button
              size="sm"
              variant="default"
              className="h-8 rounded-full px-3.5 text-xs"
              disabled={management.updatingId !== null}
              onClick={() => setConfirmUpdate({})}
            >
              <Download className="size-3.5" />
              全部更新（{management.updates.size}）
            </Button>
          )}
          <Button
            size="sm"
            variant="ghost"
            className="h-8 rounded-full bg-surface-recessed px-3 text-xs font-medium text-foreground/85 hover:bg-accent hover:text-foreground"
            disabled={management.checking}
            onClick={() => void management.checkUpdates()}
          >
            {management.checking ? (
              <Loader2 className="size-3.5 animate-spin motion-reduce:animate-none" />
            ) : (
              <ArrowUpCircle className="size-3.5 text-muted-foreground" />
            )}
            {management.checking ? "检查中…" : "检查更新"}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            className="h-8 rounded-full bg-surface-recessed px-3 text-xs font-medium text-foreground/85 hover:bg-accent hover:text-foreground"
            disabled={reloading}
            onClick={onReload}
          >
            <RefreshCw className={reloading ? "size-3.5 animate-spin motion-reduce:animate-none" : "size-3.5 text-muted-foreground"} />
            {reloading ? "加载中…" : "重新加载插件"}
          </Button>
          <Button
            size="sm"
            variant="default"
            className="h-8 rounded-full px-3 text-xs"
            onClick={() => setInstallOpen(true)}
          >
            <Plus className="size-3.5" />
            安装插件
          </Button>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <SearchInput
          wrapperClassName="min-w-48"
          value={management.query}
          onChange={(e) => management.setQuery(e.target.value)}
          onClear={() => management.setQuery("")}
          placeholder="搜索扩展名称、包名或描述…"
          aria-label="搜索扩展"
        />
        <div role="group" aria-label="按状态筛选" className="inline-flex flex-wrap items-center gap-0.5 rounded-full bg-surface-recessed p-1">
          {STATUS_FILTERS.map((item) => {
            const active = management.filter === item.id;
            return (
              <Button
                key={item.id}
                type="button"
                size="xs"
                variant="ghost"
                aria-pressed={active}
                onClick={() => management.setFilter(item.id)}
                className={
                  active
                    ? "h-6.5 rounded-full bg-background px-2.5 text-[11.5px] font-medium text-foreground shadow-2xs hover:bg-background"
                    : "h-6.5 rounded-full px-2.5 text-[11.5px] text-muted-foreground hover:text-foreground"
                }
              >
                {item.label}
                {item.id === "update" && management.updates.size > 0 ? ` (${management.updates.size})` : ""}
              </Button>
            );
          })}
        </div>
      </div>

      <section aria-labelledby={listHeadingId} className="space-y-2.5">
        <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
          <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
            <h2 id={listHeadingId} className="text-[13px] font-semibold tracking-tight">
              扩展
              <span className="ml-1.5 text-[11px] font-normal tabular-nums text-muted-foreground">{visible.length} 个</span>
            </h2>
            {management.updateCheck && (
              <span className="text-[11px] text-muted-foreground">
                · {management.updateCheck.offline
                  ? "离线，未检查更新"
                  : `上次检查 ${formatDateTime(management.updateCheck.checkedAt)}`}
              </span>
            )}
          </div>
          <p className="min-w-0 text-[11px] text-muted-foreground">启停变更从下次组装起生效。「移除」只把它从加载列表里去掉，磁盘上的包不动。</p>
        </div>
        {visible.length === 0 ? (
          <p className="rounded-2xl bg-surface-recessed/65 px-4 py-10 text-center text-xs text-muted-foreground">
            {emptyText()}
          </p>
        ) : (
          <ul className="flex flex-col gap-1.5 rounded-2xl bg-surface-recessed/70 p-2">
            {visible.map(renderExtensionCard)}
          </ul>
        )}
      </section>

      <Dialog open={installOpen} onOpenChange={setInstallOpen}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>安装插件</DialogTitle>
            <DialogDescription>
              从 npm 包、Git 仓库或本地扩展目录安装，装好后立即热加载，为 Jinn 增加工具、技能与收件箱来源。
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-2.5">
            <Input
              size="sm"
              autoFocus
              value={pkgInput}
              onChange={(e) => onPkgInputChange(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && pkgInput.trim()) {
                  e.preventDefault();
                  setInstallOpen(false);
                  onAddPackage();
                }
              }}
              placeholder="npm:包名、Git 地址或本地扩展目录"
              aria-label="扩展包地址"
              className="h-9 rounded-lg"
            />
            <p className="text-[11px] leading-relaxed text-muted-foreground">
              例如 <code className="rounded bg-surface-recessed px-1.5 py-0.5 font-mono">npm:@scope/plugin-name</code>、
              <code className="rounded bg-surface-recessed px-1.5 py-0.5 font-mono">https://github.com/you/plugin.git</code>，
              或一个本地扩展目录的绝对路径。
            </p>
          </div>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => setInstallOpen(false)}>
              取消
            </Button>
            <Button
              type="button"
              variant="default"
              disabled={!pkgInput.trim()}
              onClick={() => {
                setInstallOpen(false);
                onAddPackage();
              }}
            >
              <Plus className="size-3.5" />
              添加并加载
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {renderUpdateDialog()}
    </>
  );
}
