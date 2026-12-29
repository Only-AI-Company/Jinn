import {
  Archive,
  ArchiveRestore,
  ChevronDown,
  ChevronRight,
  Copy,
  FileCode2,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRight,
  Pencil,
  Pin,
  Plus,
  Search,
  Settings,
  Trash2,
} from "lucide-react";
import { useEffect, useState, type CSSProperties, type ReactElement, type ReactNode } from "react";
import { toast } from "sonner";
import type { ThreadRecord } from "@shared/domain";
import { PROPOSAL_ACTIONABLE } from "@shared/proposalStatus";
import jinnLogo from "@/assets/brand/jinn-logo.webp";
import { Badge } from "@/components/ui/badge";
import { BounceSidebar, type BounceSidebarItem } from "@/components/ui/bounce-sidebar";
import { Button } from "@/components/ui/button";
import { ApprovalNotice } from "@/components/domains/ApprovalNotice";
import { HandoffNotice } from "@/components/domains/HandoffNotice";
import { NotificationBell } from "@/components/domains/NotificationBell";
import { OwlAvatar } from "@/components/domains/OwlAvatar";
import { cn } from "@/lib/cn";
import { displayThreadTitle } from "@/lib/draftReferences";
import { threadRowMeta, threadRowTitle } from "@/lib/threadRow";
import { groupSidebarThreads } from "@/lib/threadGrouping";
import { useOverlayGuard } from "@/store/overlayRegistry";
import { useAppStore } from "@/store/useAppStore";
import { PAGE_LABELS, PRIMARY_NAVIGATION } from "@/lib/navigation";
import { PinnedAppsBar } from "./PinnedAppsBar";
import { SettingsSidebar } from "./SettingsSidebar";
import { SidebarFooter } from "./SidebarFooter";
import { SidebarThreadSections } from "./SidebarThreadSections";
import { ThemeToggle } from "./ThemeToggle";

export interface AppShellProps {
  readonly children: ReactNode;
}

interface ThreadContextMenuState {
  readonly thread: ThreadRecord;
  readonly title: string;
  readonly x: number;
  readonly y: number;
  readonly confirmDelete?: boolean;
}

export function AppShell({ children }: AppShellProps): ReactElement {
  const page = useAppStore((s) => s.page);
  const setPage = useAppStore((s) => s.setPage);
  const settingsTab = useAppStore((s) => s.settingsTab);
  const setSettingsTab = useAppStore((s) => s.setSettingsTab);
  const pageBeforeSettings = useAppStore((s) => s.pageBeforeSettings);
  const threads = useAppStore((s) => s.threads);
  const activeThreadId = useAppStore((s) => s.activeThreadId);
  const activeWorkspacePath = useAppStore(
    (s) => s.threads.find((thread) => thread.id === s.activeThreadId)?.workspacePath ?? null,
  );
  const invalidateResources = useAppStore((s) => s.invalidateResources);
  const setActiveThread = useAppStore((s) => s.setActiveThread);
  const createNewThread = useAppStore((s) => s.createNewThread);
  const updateThread = useAppStore((s) => s.updateThread);
  const deleteThread = useAppStore((s) => s.deleteThread);
  const goals = useAppStore((s) => s.goals);
  const unreadInboxCount = useAppStore((s) => s.unreadInboxCount);
  const activeRunningTaskCount = useAppStore((s) => s.activeRunningTaskCount);
  const partners = useAppStore((s) => s.partners);
  const streamingByThread = useAppStore((s) => s.streamingByThread);
  const turnOutcomeByThread = useAppStore((s) => s.turnOutcomeByThread);
  const proposals = useAppStore((s) => s.proposals);
  const resultReadyThreads = useAppStore((s) => s.resultReadyThreads);
  const partnerJobs = useAppStore((s) => s.partnerJobs);
  const setCommandOpen = useAppStore((s) => s.setCommandOpen);
  const workbenchOpen = useAppStore((s) => s.workbenchOpen);
  const setWorkbenchOpen = useAppStore((s) => s.setWorkbenchOpen);
  const setActiveLightAppId = useAppStore((s) => s.setActiveLightAppId);

  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameText, setRenameText] = useState("");
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [threadMenu, setThreadMenu] = useState<ThreadContextMenuState | null>(null);
  useOverlayGuard(threadMenu !== null);

  useEffect(() => {
    if (!threadMenu) return;
    const close = (): void => setThreadMenu(null);
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === "Escape") setThreadMenu(null);
    };
    window.addEventListener("mousedown", close);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", close);
      window.removeEventListener("keydown", onKey);
    };
  }, [threadMenu]);

  const copyToClipboard = async (value: string, label: string): Promise<void> => {
    try {
      await navigator.clipboard.writeText(value);
      toast.success(`已复制${label}：${value}`);
    } catch {
      toast.error(`复制${label}失败，请重试`);
    }
  };
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem("jinn.sidebar.collapsed") === "1";
    } catch {
      return false;
    }
  });

  useEffect(() => {
    try {
      window.localStorage.setItem("jinn.sidebar.collapsed", sidebarCollapsed ? "1" : "0");
    } catch {
      // Ignore storage errors in restricted environments
    }
  }, [sidebarCollapsed]);

  useEffect(() => {
    // A relative file address is resolved against the active conversation's workspace. When that
    // scope changes, the cached label/path belongs to the old workspace and must be read again.
    invalidateResources(["file"]);
  }, [activeThreadId, activeWorkspacePath, invalidateResources]);

  // Sidebar badges represent ONLY live actionable attention (never static configured entity counts)
  const runningJobsCount = partnerJobs.filter((j) => j.status === "running" || j.status === "queued").length;

  const destinations = PRIMARY_NAVIGATION.map(item => ({
    ...item, icon: <item.icon className="size-4" />,
    count:
      item.id === "inbox"
        ? unreadInboxCount
        : item.id === "partners"
          ? runningJobsCount
          : item.id === "resources"
            ? activeRunningTaskCount
            : 0,
  }));
  const navItems: readonly BounceSidebarItem[] = destinations.map(({ id, icon, count = 0 }) => ({
    id, label: PAGE_LABELS[id], icon,
    badge: count > 0 ? <Badge variant="accent">{count}</Badge> : undefined,
  }));
  const activeNavIndex = destinations.findIndex(item => item.id === page);

  const grouped = groupSidebarThreads(
    threads,
    goals,
    // The live "正在执行" fact: streaming starts at turn start, before the persisted state catches
    // up — grouping must react to it so the sidebar moves the moment a turn begins, without a refresh.
    new Set(Object.keys(streamingByThread).filter((id) => streamingByThread[id] === true)),
  );
  const attentionIds = new Set(grouped.attention.map((t) => t.id));

  const commitRename = async (): Promise<void> => {
    if (!renamingId) return;
    const trimmed = renameText.trim();
    const targetId = renamingId;
    setRenamingId(null);
    if (trimmed) {
      await updateThread(targetId, { title: trimmed });
    }
  };

  const renderThreadRow = (
    thread: ThreadRecord,
    options?: { readonly inGoalGroup?: boolean; readonly inRhythmBucket?: boolean; readonly resolveGoalTitle?: boolean },
  ): ReactElement => {
    const selected = page === "chat" && activeThreadId === thread.id;
    const isArchived = thread.state === "archived";
    const threadTitle = displayThreadTitle(threadRowTitle(thread.title), partners);
    // The reserved left gutter carries the breathing light only while there is a state to tell:
    // 执行中 blue, 等你处理 amber, the last turn's outcome green/red, and nothing when idle-quiet.
    const running = thread.state === "active" || streamingByThread[thread.id] === true;
    const threadPartner = partners.find((p) => p.id === thread.partnerId);
    const rowMeta = threadRowMeta(thread, new Date(), {
      inGoalGroup: options?.inGoalGroup === true,
      inRhythmBucket: options?.inRhythmBucket === true,
      // a rhythm lane shows the goal it serves wherever the goal is not the surrounding header
      goalTitle:
        options?.resolveGoalTitle && thread.goalId
          ? goals.find((g) => g.id === thread.goalId)?.title
          : undefined,
      // The counterpart and the last sentence belong to plain conversations; a goal/rhythm/channel
      // row's line 2 already names its relation.
      partnerName: threadPartner && threadPartner.id !== "boss" ? threadPartner.name : undefined,
      preview: !thread.rhythmId && !thread.goalId && !thread.channelBinding ? thread.preview : undefined,
      running,
    });
    // The conversation the person is looking at never shows an outcome light. Amber is a real
    // to-do: a step waits for the person's word. A result left while they were away keeps its green
    // until they open the conversation, across restarts (until 2026-12-26 it lasted one sitting).
    const looking = page === "chat" && activeThreadId === thread.id;
    const outcome = looking ? undefined : turnOutcomeByThread[thread.id];
    const owesWord = proposals.some((proposal) => proposal.threadId === thread.id && PROPOSAL_ACTIONABLE.has(proposal.status));
    const resultUnseen = !looking && resultReadyThreads.includes(thread.id);
    const statusLight = running
      ? "bg-primary"
      : thread.state === "waiting" || owesWord
        ? "bg-warning"
        : outcome?.status === "failed" || outcome?.status === "truncated"
          ? "bg-destructive"
          : outcome || resultUnseen
            ? "bg-success"
            : null;
    const awaitingDelete = confirmDeleteId === thread.id;

    if (renamingId === thread.id) {
      return (
        <div key={thread.id} className="px-1">
          <input
            autoFocus
            value={renameText}
            onChange={(e) => setRenameText(e.target.value)}
            onBlur={() => void commitRename()}
            onKeyDown={(e) => {
              if (e.key === "Enter") void commitRename();
              if (e.key === "Escape") setRenamingId(null);
            }}
            className="h-7 w-full rounded-lg border border-primary bg-surface-recessed px-2 text-xs text-foreground outline-none"
          />
        </div>
      );
    }

    return (
      <div
        key={thread.id}
        className="group relative flex items-center"
        onContextMenu={(event) => {
          event.preventDefault();
          const clampedX = Math.min(event.clientX, window.innerWidth - 216);
          const clampedY = Math.min(event.clientY, window.innerHeight - 252);
          setThreadMenu({
            thread,
            title: threadTitle,
            x: Math.max(8, clampedX),
            y: Math.max(40, clampedY),
          });
        }}
      >
        <Button
          variant="ghost"
          size="sm"
          data-thread-id={thread.id}
          data-current-thread={activeThreadId === thread.id ? "true" : undefined}
          aria-current={selected ? "page" : undefined}
          onClick={() => setActiveThread(thread.id)}
          className={cn(
            "h-auto w-full items-start gap-0 rounded-lg py-1.5 pl-2.5 pr-3 text-left text-xs font-normal transition-colors",
            selected
              ? "bg-background font-medium text-foreground shadow-2xs hover:bg-background"
              : "text-foreground/75 hover:bg-black/[0.045] hover:text-foreground dark:hover:bg-white/[0.06]",
          )}
        >
          <span className="mt-1.5 flex w-4 shrink-0 self-start justify-center">
            {statusLight && <span className={cn("size-1.5 animate-pulse rounded-full", statusLight)} />}
          </span>
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="flex items-center gap-1.5">
              {threadPartner && threadPartner.id !== "boss" && (
                <OwlAvatar avatar={threadPartner.avatar} size="xs" />
              )}
              {thread.pinned && <Pin className="size-3 shrink-0 text-primary" />}
              <span className="truncate leading-tight">{threadTitle}</span>
            </span>
            <span className="truncate text-[10px] leading-tight text-muted-foreground">{rowMeta}</span>
          </span>
        </Button>
        <div
          className={cn(
            "pointer-events-none absolute right-1 top-1/2 flex -translate-y-1/2 items-center gap-0.5 rounded-full px-1 py-0.5 opacity-0 shadow-xs ring-1 ring-border/70 backdrop-blur-md transition-opacity duration-150 group-focus-within:pointer-events-auto group-focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100",
            selected ? "bg-background/95" : "bg-sidebar/95 dark:bg-[#222227]/95",
          )}
        >
          <button
            type="button"
            title={thread.pinned ? "取消置顶" : "置顶对话"}
            onClick={(e) => {
              e.stopPropagation();
              void updateThread(thread.id, { pinned: !thread.pinned });
            }}
            className="rounded-full p-1 text-muted-foreground transition-colors hover:bg-black/[0.06] hover:text-foreground dark:hover:bg-white/[0.09]"
          >
            <Pin className={cn("size-3", thread.pinned && "text-primary")} />
          </button>
          <button
            type="button"
            title="重命名"
            onClick={(e) => {
              e.stopPropagation();
              setRenamingId(thread.id);
              setRenameText(threadTitle);
            }}
            className="rounded-full p-1 text-muted-foreground transition-colors hover:bg-black/[0.06] hover:text-foreground dark:hover:bg-white/[0.09]"
          >
            <Pencil className="size-3" />
          </button>
          <button
            type="button"
            title={isArchived ? "恢复对话" : "归档对话"}
            onClick={(e) => {
              e.stopPropagation();
              void updateThread(thread.id, { archived: !isArchived });
            }}
            className="rounded-full p-1 text-muted-foreground transition-colors hover:bg-black/[0.06] hover:text-foreground dark:hover:bg-white/[0.09]"
          >
            {isArchived ? <ArchiveRestore className="size-3" /> : <Archive className="size-3" />}
          </button>
          <button
            type="button"
            title={awaitingDelete ? "再次点击确认删除" : "删除对话"}
            onClick={(e) => {
              e.stopPropagation();
              if (awaitingDelete) {
                setConfirmDeleteId(null);
                void deleteThread(thread.id);
              } else {
                setConfirmDeleteId(thread.id);
                setTimeout(() => {
                  setConfirmDeleteId((cur) => (cur === thread.id ? null : cur));
                }, 3000);
              }
            }}
            className={cn(
              "rounded-full p-1 transition-colors",
              awaitingDelete
                ? "bg-destructive px-2 py-0.5 text-[10px] font-medium text-destructive-foreground"
                : "text-muted-foreground hover:bg-destructive/15 hover:text-destructive",
            )}
          >
            {awaitingDelete ? "确认?" : <Trash2 className="size-3" />}
          </button>
        </div>
      </div>
    );
  };

  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-sidebar text-foreground">
      {/* Native 40px macOS titlebar fused into the unified chrome with explicit 78px traffic-light safe zone */}
      <header
        className="flex h-[40px] shrink-0 items-center justify-between bg-sidebar pr-2 select-none"
        style={{ WebkitAppRegion: "drag" } as CSSProperties}
      >
        <div className="flex min-w-0 items-center gap-1.5">
          <div className="w-[78px] shrink-0" aria-hidden="true" />
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label={sidebarCollapsed ? "展开侧栏" : "收起侧栏"}
            title={sidebarCollapsed ? "展开侧栏" : "收起侧栏"}
            onClick={() => setSidebarCollapsed((v) => !v)}
            style={{ WebkitAppRegion: "no-drag" } as CSSProperties}
            className="size-6.5 rounded-md text-muted-foreground/80 hover:bg-black/[0.05] hover:text-foreground dark:hover:bg-white/[0.07]"
          >
            {sidebarCollapsed ? <PanelLeftOpen className="size-3.5" /> : <PanelLeftClose className="size-3.5" />}
          </Button>
        </div>

        <PinnedAppsBar />

        <div className="flex items-center gap-1.5" style={{ WebkitAppRegion: "no-drag" } as CSSProperties}>
          {page === "chat" && (
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label={workbenchOpen ? "收起工作台" : "打开工作台"}
              title={workbenchOpen ? "收起工作台" : "打开工作台"}
              onClick={() => setWorkbenchOpen(!workbenchOpen)}
              className="text-muted-foreground hover:bg-black/[0.05] hover:text-foreground dark:hover:bg-white/[0.07]"
            >
              <PanelRight className="size-3.5" />
            </Button>
          )}
          <NotificationBell />
          <Button
            variant="ghost"
            size="xs"
            onClick={() => setCommandOpen(true)}
            className="h-6.5 gap-1.5 rounded-full bg-black/[0.04] px-2.5 text-[11px] font-normal text-muted-foreground hover:bg-black/[0.07] hover:text-foreground dark:bg-white/[0.06] dark:hover:bg-white/[0.1]"
          >
            <Search className="size-3" />
            <span>搜索</span>
            <kbd className="font-mono text-[10px] opacity-70">⌘K</kbd>
          </Button>
        </div>
      </header>


      {/* Main body: borderless unified chrome sidebar + floating island canvas */}
      <div className="flex min-h-0 flex-1 overflow-hidden bg-sidebar pr-2 pb-2">
        <aside
          data-collapsed={sidebarCollapsed ? "true" : "false"}
          className={cn(
            "flex shrink-0 flex-col bg-sidebar transition-[width] duration-150 ease-out",
            sidebarCollapsed ? "w-[56px] items-center px-1.5 py-2" : "w-[232px] px-2.5 pt-1.5 pb-1",
          )}
        >
          {page === "settings" ? (
            <SettingsSidebar
              collapsed={sidebarCollapsed}
              activeTab={settingsTab}
              backTargetLabel={
                pageBeforeSettings === "chat"
                  ? (() => {
                      const active = threads.find((t) => t.id === activeThreadId);
                      return active ? displayThreadTitle(active.title, partners) : PAGE_LABELS.chat;
                    })()
                  : PAGE_LABELS[pageBeforeSettings]
              }
              onSelect={setSettingsTab}
              onBack={() => setPage(pageBeforeSettings)}
            />
          ) : sidebarCollapsed ? (
            <>
              <div
                title="Jinn"
                className="mb-2 flex size-8 items-center justify-center rounded-lg bg-black/[0.04] dark:bg-white/[0.06]"
              >
                <img
                  src={jinnLogo}
                  alt="Jinn"
                  width={18}
                  height={18}
                  className="size-[18px] rounded-[4px] object-cover opacity-90"
                />
              </div>
              <nav aria-label="主导航" className="flex flex-col items-center gap-1">
                {destinations.map((destination) => {
                  const item = { ...destination, label: PAGE_LABELS[destination.id], count: destination.count ?? 0 };
                  const isActive = page === item.id;
                  return (
                    <div key={item.id} className="relative">
                      {isActive && (
                        <span
                          aria-hidden="true"
                          className="absolute top-1/2 -left-1.5 h-4 w-[3px] -translate-y-1/2 rounded-full bg-primary"
                        />
                      )}
                      <Button
                        variant={isActive ? "secondary" : "ghost"}
                        size="icon-sm"
                        aria-label={item.label}
                        aria-current={isActive ? "page" : undefined}
                        title={item.count > 0 ? `${item.label} (${item.count})` : item.label}
                        onClick={() => {
                          if (item.id === "apps") setActiveLightAppId(null);
                          setPage(item.id);
                        }}
                        className={cn(
                          "relative size-9 rounded-lg",
                          isActive ? "text-foreground" : "text-muted-foreground hover:text-foreground",
                        )}
                      >
                        {item.icon}
                        {item.count > 0 && (
                          <span className="absolute top-1 right-1 flex size-2 rounded-full bg-primary ring-2 ring-sidebar" />
                        )}
                      </Button>
                    </div>
                  );
                })}
              </nav>

              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="新对话"
                title="新对话"
                data-sidebar-new-thread="true"
                className="mt-2 size-9 rounded-lg bg-black/[0.05] text-foreground hover:bg-black/[0.09] dark:bg-white/[0.07] dark:hover:bg-white/[0.12]"
                onClick={() => void createNewThread()}
              >
                <Plus className="size-4" />
              </Button>

              <div className="flex-1" />

              <div className="mt-2 flex flex-col items-center gap-1 pt-2">
                <ThemeToggle />
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label="设置"
                  title="设置"
                  onClick={() => setPage("settings")}
                  className="rounded-lg text-muted-foreground hover:text-foreground"
                >
                  <Settings className="size-4" />
                </Button>
              </div>
            </>
          ) : (
            <>
              <BounceSidebar
                aria-label="主导航"
                items={navItems}
                value={activeNavIndex}
                onChange={(index) => {
                  const target = destinations[index]?.id;
                  if (target === "apps") setActiveLightAppId(null);
                  if (target) setPage(target);
                }}
              />

              <SidebarThreadSections
                activeThreadId={activeThreadId}
                grouped={grouped}
                attentionIds={attentionIds}
                onCreateNewThread={() => void createNewThread()}
                renderThreadRow={renderThreadRow}
              />

              <SidebarFooter />
            </>
          )}
        </aside>

        <main className="flex min-w-0 flex-1 flex-col overflow-hidden rounded-2xl bg-background shadow-canvas">{children}</main>
      </div>
      {/* What needs the person, wherever they are: one stack in the corner, nothing covered, nothing blocked. */}
      <div className="pointer-events-none fixed bottom-4 left-4 z-[120] flex w-[min(460px,calc(100vw-2rem))] flex-col gap-2">
        <HandoffNotice />
        <ApprovalNotice />
      </div>

      {threadMenu && (
        <div
          role="menu"
          aria-label="会话操作菜单"
          style={{ left: threadMenu.x, top: threadMenu.y, WebkitAppRegion: "no-drag" } as CSSProperties}
          onMouseDown={(event) => event.stopPropagation()}
          className="fixed z-[200] w-52 rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-lg"
        >
          <button
            type="button"
            role="menuitem"
            className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs hover:bg-accent"
            onClick={() => {
              const id = threadMenu.thread.id;
              setThreadMenu(null);
              void copyToClipboard(id, " Session ID");
            }}
          >
            <Copy className="size-3.5 text-muted-foreground" />
            复制 Session ID
          </button>
          {threadMenu.thread.piSessionPath && (
            <button
              type="button"
              role="menuitem"
              className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs hover:bg-accent"
              onClick={() => {
                const path = threadMenu.thread.piSessionPath;
                setThreadMenu(null);
                void copyToClipboard(path, "会话文件路径");
              }}
            >
              <FileCode2 className="size-3.5 text-muted-foreground" />
              复制会话文件路径
            </button>
          )}
          <div className="my-1 border-t border-border/60" />
          <button
            type="button"
            role="menuitem"
            className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs hover:bg-accent"
            onClick={() => {
              const target = threadMenu.thread;
              setThreadMenu(null);
              void updateThread(target.id, { pinned: !target.pinned });
            }}
          >
            <Pin className={cn("size-3.5 text-muted-foreground", threadMenu.thread.pinned && "text-primary")} />
            {threadMenu.thread.pinned ? "取消置顶" : "置顶对话"}
          </button>
          <button
            type="button"
            role="menuitem"
            className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs hover:bg-accent"
            onClick={() => {
              const { thread: target, title } = threadMenu;
              setThreadMenu(null);
              setRenamingId(target.id);
              setRenameText(title);
            }}
          >
            <Pencil className="size-3.5 text-muted-foreground" />
            重命名
          </button>
          <button
            type="button"
            role="menuitem"
            className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs hover:bg-accent"
            onClick={() => {
              const target = threadMenu.thread;
              const archived = target.state === "archived";
              setThreadMenu(null);
              void updateThread(target.id, { archived: !archived });
            }}
          >
            {threadMenu.thread.state === "archived" ? (
              <ArchiveRestore className="size-3.5 text-muted-foreground" />
            ) : (
              <Archive className="size-3.5 text-muted-foreground" />
            )}
            {threadMenu.thread.state === "archived" ? "恢复对话" : "归档对话"}
          </button>
          <div className="my-1 border-t border-border/60" />
          <button
            type="button"
            role="menuitem"
            className={cn(
              "flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs transition-colors",
              threadMenu.confirmDelete
                ? "bg-destructive font-medium text-destructive-foreground hover:bg-destructive/90"
                : "text-destructive hover:bg-destructive/10",
            )}
            onClick={() => {
              if (threadMenu.confirmDelete) {
                const targetId = threadMenu.thread.id;
                setThreadMenu(null);
                void deleteThread(targetId);
              } else {
                setThreadMenu((prev) => (prev ? { ...prev, confirmDelete: true } : null));
              }
            }}
          >
            <Trash2 className="size-3.5" />
            {threadMenu.confirmDelete ? "再次点击确认删除" : "删除对话"}
          </button>
        </div>
      )}
    </div>
  );
}
