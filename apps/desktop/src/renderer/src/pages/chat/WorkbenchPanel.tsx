import { FolderTree, GitCompare, Globe, Layers, Terminal } from "lucide-react";
import type { ReactElement } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { getJinnApi } from "@/lib/bridge";
import { useOverlayGuardActive } from "@/store/overlayRegistry";
import { useAppStore } from "@/store/useAppStore";
import { TerminalPane } from "./TerminalPane";
import { WorkbenchBrowserPane } from "./WorkbenchBrowserPane";
import { WorkbenchChangesPane } from "./WorkbenchChangesPane";
import { WorkbenchFilesPane } from "./WorkbenchFilesPane";
import { WorkbenchJobsPane } from "./WorkbenchJobsPane";
import { WorkbenchTabStrip } from "./WorkbenchTabStrip";

export function WorkbenchPanel(): ReactElement {
  const workbenchTabs = useAppStore((s) => s.workbenchTabs);
  const activeWorkbenchTabId = useAppStore((s) => s.activeWorkbenchTabId);
  const setActiveWorkbenchTab = useAppStore((s) => s.setActiveWorkbenchTab);
  const openBrowserTab = useAppStore((s) => s.openBrowserTab);
  const openTerminalTab = useAppStore((s) => s.openTerminalTab);
  const restartTerminalTab = useAppStore((s) => s.restartTerminalTab);
  const openUtilityTab = useAppStore((s) => s.openUtilityTab);
  const closeWorkbenchTab = useAppStore((s) => s.closeWorkbenchTab);
  const setWorkbenchOpen = useAppStore((s) => s.setWorkbenchOpen);
  const browserProfiles = useAppStore((s) => s.browserProfiles);
  const activeBrowserProfileId = useAppStore((s) => s.activeBrowserProfileId);
  const browserState = useAppStore((s) => s.browserState);
  const guarding = useOverlayGuardActive();
  const partnerJobs = useAppStore((s) => s.partnerJobs);
  const threads = useAppStore((s) => s.threads);
  const activeThreadId = useAppStore((s) => s.activeThreadId);
  const setDraft = useAppStore((s) => s.setDraft);
  const refreshSidebarCounts = useAppStore((s) => s.refreshSidebarCounts);
  const openJobRuntime = useAppStore((s) => s.openJobRuntime);

  const activeTab = workbenchTabs.find((t) => t.id === activeWorkbenchTabId) ?? workbenchTabs[0] ?? null;
  const activeTabBrowserProfileId = activeTab?.profileId ?? activeBrowserProfileId;
  const activeBrowserSnap = activeTab?.kind === "browser" ? browserState.tabs?.[activeTab.id] : undefined;

  const activeThread = threads.find((t) => t.id === activeThreadId);
  const activeWorkspace = activeThread?.workspacePath ?? null;

  const handleNewTerminal = async (): Promise<void> => {
    const api = getJinnApi();
    if (!api) return;
    let targetCwd = activeWorkspace;
    if (!targetCwd) {
      targetCwd = await api.settings.pickDirectory();
      if (!targetCwd) return;
    }
    try {
      await openTerminalTab(targetCwd);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "启动终端失败");
    }
  };

  const handleQuoteTerminalOutput = (tabTitle: string, cleanText: string): void => {
    if (!activeThreadId) return;
    const trimmed = cleanText.trim();
    if (!trimmed) {
      toast.info("该终端当前暂无可引用的输出内容");
      return;
    }
    const snippet = `结合右侧终端「${tabTitle}」最近输出：\n\`\`\`\n${trimmed.slice(-2400)}\n\`\`\``;
    const current = useAppStore.getState().draftsByThread[activeThreadId] ?? "";
    setDraft(activeThreadId, current.trim() ? `${current.trimEnd()}\n\n${snippet}` : snippet);
    toast.success("已把终端最近输出带入对话输入框");
  };

  const handleCancelJob = async (jobId: string): Promise<void> => {
    try {
      await getJinnApi()?.partners.cancelJob(jobId);
      toast.success("已取消该委派任务");
      await refreshSidebarCounts();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "取消任务失败，请重试；已有结果不受影响。");
    }
  };

  return (
    <section className="flex h-full w-full flex-col border-l border-border/60 bg-background">
      <WorkbenchTabStrip
        tabs={workbenchTabs}
        activeTabId={activeTab?.id ?? null}
        browserProfiles={browserProfiles}
        browserTabs={browserState.tabs}
        agentActingTabId={browserState.agentStatus?.mode === "acting" ? browserState.agentStatus.tabId : null}
        defaultBrowserProfileId={activeBrowserProfileId}
        activeWorkspace={activeWorkspace}
        onSelectTab={setActiveWorkbenchTab}
        onCloseTab={(tabId) => void closeWorkbenchTab(tabId)}
        onCollapse={() => setWorkbenchOpen(false)}
        onNewTerminal={() => void handleNewTerminal()}
        onOpenBrowser={(profileId, url) => void openBrowserTab(profileId, url)}
        onOpenUtility={(kind) => openUtilityTab(kind)}
      />

      {/* Empty Workbench Launcher: bare expand lets the user choose what to open */}
      {!activeTab && (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-4 p-6 text-center">
          <p className="text-xs text-muted-foreground">选择要在工作台打开的面板</p>
          <div className="flex flex-wrap justify-center gap-2">
            <Button size="sm" variant="secondary" onClick={() => void handleNewTerminal()}>
              <Terminal className="size-3.5" />
              终端
            </Button>
            <Button size="sm" variant="secondary" onClick={() => void openBrowserTab(activeBrowserProfileId)}>
              <Globe className="size-3.5" />
              浏览器
            </Button>
            <Button size="sm" variant="secondary" onClick={() => openUtilityTab("files")}>
              <FolderTree className="size-3.5" />
              工作区文件
            </Button>
            <Button size="sm" variant="secondary" onClick={() => openUtilityTab("changes")}>
              <GitCompare className="size-3.5" />
              Git 变更
            </Button>
            <Button size="sm" variant="secondary" onClick={() => openUtilityTab("live")}>
              <Layers className="size-3.5" />
              伙伴任务
            </Button>
          </div>
        </div>
      )}

      {/* Multi-Tab Embedded Browser Surface */}
      {activeTab?.kind === "browser" && (
        <WorkbenchBrowserPane
          tab={activeTab}
          profileId={activeTabBrowserProfileId}
          profiles={browserProfiles}
          snapshot={activeBrowserSnap}
          overlaySnapshotUrl={browserState.overlaySnapshotUrl}
          guarding={guarding}
        />
      )}

      {/* Real Interactive PTY Terminal Surface */}
      {activeTab?.kind === "terminal" && activeTab.terminalSessionId && (
        <TerminalPane
          key={activeTab.terminalSessionId}
          sessionId={activeTab.terminalSessionId}
          title={activeTab.title}
          owner={activeTab.terminalOwner}
          sandboxed={activeTab.terminalSandboxed}
          onRestart={() => restartTerminalTab(activeTab.id)}
          onQuoteOutput={
            activeThreadId ? (cleanText) => handleQuoteTerminalOutput(activeTab.title, cleanText) : undefined
          }
          onClose={() => void closeWorkbenchTab(activeTab.id)}
        />
      )}

      {/* Workspace File Tree Surface */}
      {activeTab?.kind === "files" && (
        <WorkbenchFilesPane
          workspacePaths={activeThread?.workspacePaths ?? (activeWorkspace ? [activeWorkspace] : [])}
          activeThreadId={activeThreadId}
        />
      )}

      {/* Git Diff Surface */}
      {activeTab?.kind === "changes" && <WorkbenchChangesPane workspacePath={activeWorkspace} />}

      {/* Live Partner Jobs Surface */}
      {activeTab?.kind === "live" && (
        <WorkbenchJobsPane
          jobs={partnerJobs}
          onInspectJob={(jobId) => openJobRuntime(jobId)}
          onCancelJob={(jobId) => void handleCancelJob(jobId)}
        />
      )}
    </section>
  );
}
