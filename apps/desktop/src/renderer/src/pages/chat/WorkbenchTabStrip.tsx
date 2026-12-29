import {
  FolderTree,
  GitCompare,
  Globe,
  Layers,
  Plus,
  Terminal,
  X,
} from "lucide-react";
import { useEffect, useRef, useState, type ReactElement } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/cn";
import { useOverlayGuard } from "@/store/overlayRegistry";
import { type WorkbenchTabId, type WorkbenchTabItem } from "@/store/useAppStore";
import type { BrowserProfileConfig } from "@shared/domain";
import type { BrowserTabSnapshot } from "@shared/ipc";

function TabKindIcon({ kind, favicon }: { readonly kind: WorkbenchTabId; readonly favicon?: string | null }): ReactElement {
  switch (kind) {
    case "browser":
      // Renderer CSP forbids remote img-src; only inline data: favicons are rendered directly.
      if (favicon && /^data:image\//i.test(favicon)) {
        return <img src={favicon} alt="" width={14} height={14} className="size-3.5 shrink-0 rounded-xs object-contain" />;
      }
      return <Globe className="size-3.5 shrink-0" />;
    case "terminal":
      return <Terminal className="size-3.5 shrink-0" />;
    case "files":
      return <FolderTree className="size-3.5 shrink-0" />;
    case "changes":
      return <GitCompare className="size-3.5 shrink-0" />;
    case "live":
      return <Layers className="size-3.5 shrink-0" />;
  }
}

interface WorkbenchTabStripProps {
  readonly tabs: readonly WorkbenchTabItem[];
  readonly activeTabId: string | null;
  readonly browserProfiles: readonly BrowserProfileConfig[];
  readonly browserTabs?: Readonly<Record<string, BrowserTabSnapshot>>;
  readonly agentActingTabId?: string | null;
  readonly defaultBrowserProfileId: string;
  readonly activeWorkspace: string | null;
  readonly onSelectTab: (tabId: string) => void;
  readonly onCloseTab: (tabId: string) => void;
  readonly onCollapse: () => void;
  readonly onNewTerminal: () => void;
  readonly onOpenBrowser: (profileId: string, url?: string) => void;
  readonly onOpenUtility: (kind: "files" | "changes" | "live") => void;
}

/** Multi-tab strip with "+" new tab launcher. */
export function WorkbenchTabStrip({
  tabs,
  activeTabId,
  browserProfiles,
  browserTabs,
  agentActingTabId,
  defaultBrowserProfileId,
  activeWorkspace,
  onSelectTab,
  onCloseTab,
  onCollapse,
  onNewTerminal,
  onOpenBrowser,
  onOpenUtility,
}: WorkbenchTabStripProps): ReactElement {
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [newTabMenuOpen, setNewTabMenuOpen] = useState(false);

  // The "+" New Tab popover covers the native WebContentsView for exactly its lifetime; an unmount
  // with it open still releases, so no second bookkeeping path is needed here.
  useOverlayGuard(newTabMenuOpen);

  const toggleNewTabMenu = (nextOpen: boolean): void => {
    setNewTabMenuOpen(nextOpen);
  };

  useEffect(() => {
    if (!newTabMenuOpen) return;
    const handleOutside = (event: MouseEvent): void => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) {
        toggleNewTabMenu(false);
      }
    };
    const handleKey = (event: KeyboardEvent): void => {
      if (event.key === "Escape") toggleNewTabMenu(false);
    };
    document.addEventListener("mousedown", handleOutside);
    document.addEventListener("keydown", handleKey);
    return () => {
      document.removeEventListener("mousedown", handleOutside);
      document.removeEventListener("keydown", handleKey);
    };
  }, [newTabMenuOpen]);

  return (
    <div className="flex h-11 shrink-0 items-center justify-between gap-1 border-b border-border px-2">
      <div className="flex min-w-0 flex-1 items-center gap-1">
        <div className="flex min-w-0 items-center gap-1 overflow-x-auto">
          {tabs.map((tab) => {
            const isActive = activeTabId === tab.id;
            return (
              <div
                key={tab.id}
                role="tab"
                aria-selected={isActive}
                onClick={() => onSelectTab(tab.id)}
                className={cn(
                  "group flex h-7 max-w-[168px] shrink-0 cursor-pointer items-center gap-1.5 rounded-md border px-2 text-xs transition-colors select-none",
                  isActive
                    ? "border-border bg-secondary text-foreground font-medium"
                    : "border-transparent text-muted-foreground hover:bg-accent/60 hover:text-foreground",
                )}
              >
                <TabKindIcon kind={tab.kind} favicon={tab.kind === "browser" ? browserTabs?.[tab.id]?.favicon : null} />
                {(agentActingTabId === tab.id ||
                  (tab.kind === "terminal" && tab.terminalOwner === "agent" && tab.terminalStatus === "running")) && (
                  <span
                    aria-label="Agent 正在运行此标签"
                    className="size-1.5 shrink-0 animate-pulse rounded-full bg-primary motion-reduce:animate-none"
                  />
                )}
                <span className="truncate">{tab.title}</span>
                <button
                  type="button"
                  aria-label={`关闭标签 ${tab.title}`}
                  title="关闭标签"
                  onClick={(e) => {
                    e.stopPropagation();
                    onCloseTab(tab.id);
                  }}
                  className={cn(
                    "ml-0.5 rounded p-0.5 text-muted-foreground hover:bg-background/80 hover:text-foreground",
                    isActive ? "opacity-80" : "opacity-0 group-hover:opacity-80",
                  )}
                >
                  <X className="size-3" />
                </button>
              </div>
            );
          })}
        </div>

        {/* "+" New Tab Menu placed outside overflow-x-auto so popover never clips (Overlay Guard protected) */}
        <div ref={menuRef} className="relative shrink-0">
          <Button
            size="icon-xs"
            variant={newTabMenuOpen ? "secondary" : "ghost"}
            aria-label="新建工作台标签"
            title="新建标签（浏览器 / 终端 / 变更 / 日志）"
            onClick={() => toggleNewTabMenu(!newTabMenuOpen)}
            className="text-muted-foreground hover:text-foreground"
          >
            <Plus className="size-3.5" />
          </Button>

          {newTabMenuOpen && (
            <div
              className={cn(
                "absolute top-8 z-50 w-56 rounded-xl border border-border bg-popover p-1.5 shadow-xl",
                tabs.length >= 2 ? "right-0" : "left-0",
              )}
            >
              <div className="px-2 py-1 text-[10px] font-medium text-muted-foreground">新建终端</div>
              <button
                type="button"
                onClick={() => {
                  toggleNewTabMenu(false);
                  onNewTerminal();
                }}
                className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs text-foreground hover:bg-accent"
              >
                <Terminal className="size-3.5 text-muted-foreground" />
                <span className="truncate">
                  {activeWorkspace ? `终端 (${activeWorkspace.split("/").pop()})` : "选择目录并打开终端..."}
                </span>
              </button>

              <div className="mt-1 border-t border-border pt-1">
                <div className="px-2 py-1 text-[10px] font-medium text-muted-foreground">新建浏览器标签</div>
                {browserProfiles.length > 0 ? (
                  browserProfiles.map((profile) => (
                    <button
                      key={profile.id}
                      type="button"
                      onClick={() => {
                        toggleNewTabMenu(false);
                        onOpenBrowser(profile.id, profile.defaultUrl);
                      }}
                      className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs text-foreground hover:bg-accent"
                    >
                      <Globe className="size-3.5 text-muted-foreground" />
                      <span className="truncate">{profile.name}</span>
                    </button>
                  ))
                ) : (
                  <button
                    type="button"
                    onClick={() => {
                      toggleNewTabMenu(false);
                      onOpenBrowser(defaultBrowserProfileId);
                    }}
                    className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs text-foreground hover:bg-accent"
                  >
                    <Globe className="size-3.5 text-muted-foreground" />
                    <span>内置浏览器</span>
                  </button>
                )}
              </div>

              <div className="mt-1 border-t border-border pt-1">
                <div className="px-2 py-1 text-[10px] font-medium text-muted-foreground">工作台面板</div>
                <button
                  type="button"
                  onClick={() => {
                    toggleNewTabMenu(false);
                    onOpenUtility("files");
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs text-foreground hover:bg-accent"
                >
                  <FolderTree className="size-3.5 text-muted-foreground" />
                  <span>工作区文件</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    toggleNewTabMenu(false);
                    onOpenUtility("changes");
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs text-foreground hover:bg-accent"
                >
                  <GitCompare className="size-3.5 text-muted-foreground" />
                  <span>Git 变更</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    toggleNewTabMenu(false);
                    onOpenUtility("live");
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs text-foreground hover:bg-accent"
                >
                  <Layers className="size-3.5 text-muted-foreground" />
                  <span>伙伴任务</span>
                </button>
              </div>
            </div>
          )}
        </div>
      </div>

      <Button
        size="icon-xs"
        variant="ghost"
        aria-label="收起工作台"
        title="收起工作台"
        onClick={onCollapse}
        className="shrink-0 text-muted-foreground hover:text-foreground"
      >
        <X className="size-3.5" />
      </Button>
    </div>
  );
}
