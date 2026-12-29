import { ArrowLeft, FolderOpen, MessageSquare, Pin, PinOff, RefreshCw, RotateCw, Send, ShieldAlert, Square, Terminal, Wrench } from "lucide-react";
import { useEffect, useRef, useState, type ReactElement } from "react";
import { toast } from "sonner";
import type { LightAppStatus, LightAppView } from "@shared/lightApps";
import { Button } from "@/components/ui/button";
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { getJinnApi } from "@/lib/bridge";
import { cn } from "@/lib/cn";
import { useAgentName } from "@/lib/useAgentName";
import { lightAppTabId } from "@/store/lightAppsSlice";
import { useOverlayGuardActive } from "@/store/overlayRegistry";
import { useAppStore } from "@/store/useAppStore";

interface LightAppStageProps {
  readonly app: LightAppView;
}

const DOT_CLASS: Readonly<Record<LightAppStatus, string>> = {
  running: "bg-emerald-500",
  starting: "bg-amber-400 animate-pulse",
  stopped: "bg-neutral-500 dark:bg-neutral-400",
  error: "bg-destructive",
};

function editAppPrompt(app: LightAppView): string {
  return [
    `请修改轻应用「${app.name}」（目录：${app.dirPath}）。`,
    "先读 app.json 和现有文件，再直接改；保持它可启动：静态应用保留入口文件，服务型应用仍然监听 127.0.0.1 并提供 /health。",
    "完成后说明改了什么，以及是否需要我重新启动它。",
  ].join("\n");
}

/**
 * Full-width native WebContentsView stage for a running light app.
 * Reuses the host's native Chromium pane under a dedicated `light-app:<id>` tab id
 * so fullscreen viewing never clutters the chat workbench strip.
 */
export function LightAppStage({ app }: LightAppStageProps): ReactElement {
  const agentName = useAgentName();
  const activeThreadId = useAppStore((s) => s.activeThreadId);
  const pendingApprovals = useAppStore((s) => s.pendingApprovals);
  const setActiveThread = useAppStore((s) => s.setActiveThread);
  const activeBrowserProfileId = useAppStore((s) => s.activeBrowserProfileId);
  const browserProfiles = useAppStore((s) => s.browserProfiles);
  const overlaySnapshotUrl = useAppStore((s) => s.browserState.overlaySnapshotUrl);
  const pinnedLightAppIds = useAppStore((s) => s.pinnedLightAppIds);
  const lightAppBusyId = useAppStore((s) => s.lightAppBusyId);
  const setActiveLightAppId = useAppStore((s) => s.setActiveLightAppId);
  const togglePinLightApp = useAppStore((s) => s.togglePinLightApp);
  const openLightAppInThread = useAppStore((s) => s.openLightAppInThread);
  const handOffLightAppToChat = useAppStore((s) => s.handOffLightAppToChat);
  const restartLightApp = useAppStore((s) => s.restartLightApp);
  const stopLightApp = useAppStore((s) => s.stopLightApp);
  const createNewThread = useAppStore((s) => s.createNewThread);
  const guarding = useOverlayGuardActive();

  const viewportRef = useRef<HTMLDivElement | null>(null);
  const [logsOpen, setLogsOpen] = useState(false);
  const [logs, setLogs] = useState<readonly string[]>([]);
  const [logsLoading, setLogsLoading] = useState(false);
  const loadLogs = async (): Promise<void> => {
    const api = getJinnApi();
    if (!api) return;
    setLogsLoading(true);
    try {
      setLogs(await api.apps.getLogs(app.id));
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLogsLoading(false);
    }
  };
  const openLogs = (): void => {
    setLogsOpen(true);
    void loadLogs();
  };
  const tabId = lightAppTabId(app.id);
  const profileId = activeBrowserProfileId ?? browserProfiles[0]?.id ?? "default";
  const pinned = pinnedLightAppIds.includes(app.id);
  const working = lightAppBusyId === app.id;

  useEffect(() => {
    const api = getJinnApi();
    if (!api || !app.url) return;

    const syncBounds = (): void => {
      const el = viewportRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      if (rect.width < 20 || rect.height < 20) {
        void api.browser.setViewport(null, null);
        return;
      }
      void api.browser.setViewport(
        tabId,
        {
          x: Math.round(rect.left),
          y: Math.round(rect.top),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
        },
        profileId,
      );
    };

    syncBounds();
    const frameId = window.requestAnimationFrame(syncBounds);
    const observer = new ResizeObserver(syncBounds);
    if (viewportRef.current) observer.observe(viewportRef.current);
    window.addEventListener("resize", syncBounds);

    return () => {
      window.cancelAnimationFrame(frameId);
      observer.disconnect();
      window.removeEventListener("resize", syncBounds);
      void api.browser.setViewport(null, null);
    };
  }, [tabId, profileId, app.url]);

  const openDir = async (): Promise<void> => {
    try {
      await getJinnApi()?.apps.openAppDir(app.id);
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : String(cause));
    }
  };

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <div className="flex h-9 shrink-0 items-center justify-between gap-2 border-b border-border bg-sidebar/40 px-3">
        <div className="flex min-w-0 items-center gap-2">
          <Button size="xs" variant="ghost" onClick={() => setActiveLightAppId(null)}>
            <ArrowLeft className="size-3.5" />
            轻应用
          </Button>
          <span className="h-3.5 w-px bg-border" />
          <span className={cn("size-2 shrink-0 rounded-full", DOT_CLASS[app.status])} />
          {app.icon && <span className="text-sm leading-none">{app.icon}</span>}
          <span className="truncate text-xs font-medium">{app.name}</span>
          {app.url && <span className="hidden truncate font-mono text-[11px] text-muted-foreground lg:inline">{app.url}</span>}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {pendingApprovals.length > 0 && (
            <Button
              size="xs"
              variant="outline"
              className="border-warning/50 bg-warning/10 text-warning hover:bg-warning/20 hover:text-warning"
              title="后台对话有待确认操作，点击立即前往拍板"
              onClick={() => {
                const first = pendingApprovals[0];
                setActiveLightAppId(null);
                if (first) setActiveThread(first.threadId);
              }}
            >
              <ShieldAlert className="size-3" />
              待拍板 ({pendingApprovals.length})
            </Button>
          )}
          <Button size="xs" variant="ghost" onClick={openLogs}>
            <Terminal className="size-3" />
            日志
          </Button>
          <Button size="xs" variant="ghost" disabled={working} title="刷新页面" onClick={() => void getJinnApi()?.browser.reload(tabId)}>
            <RefreshCw className={cn("size-3", working && "animate-spin")} />
            刷新
          </Button>
          <Button size="xs" variant="ghost" disabled={working} onClick={() => void restartLightApp(app.id)}>
            <RotateCw className="size-3" />
            重启
          </Button>
          <Button size="xs" variant="ghost" disabled={working} onClick={() => void stopLightApp(app.id)}>
            <Square className="size-3" />
            停止
          </Button>
          <Button
            size="xs"
            variant={pinned ? "secondary" : "ghost"}
            title={pinned ? "取消固定到顶部栏" : "固定到顶部栏"}
            onClick={() => togglePinLightApp(app.id)}
          >
            {pinned ? <PinOff className="size-3" /> : <Pin className="size-3" />}
            {pinned ? "取消固定" : "固定到顶部"}
          </Button>
          {activeThreadId && (
            <Button size="xs" variant="ghost" disabled={working} onClick={() => void openLightAppInThread(app.id)}>
              <MessageSquare className="size-3" />
              在当前会话打开
            </Button>
          )}
          <Button
            size="xs"
            variant="secondary"
            disabled={working}
            title="切入对话并带入该轻应用的最新状态，让助手接着执行"
            onClick={() => void handOffLightAppToChat(app.id)}
          >
            <Send className="size-3" />
            交给 {agentName} 执行
          </Button>
          <Button
            size="xs"
            variant="ghost"
            onClick={() =>
              void createNewThread({
                partnerId: "boss",
                workspacePath: app.dirPath,
                title: `修改轻应用：${app.name}`,
                seedDraft: editAppPrompt(app),
              })
            }
          >
            <Wrench className="size-3" />
            让 {agentName} 修改
          </Button>
          <Button size="xs" variant="ghost" title="打开应用目录" onClick={() => void openDir()}>
            <FolderOpen className="size-3" />
          </Button>
        </div>
      </div>

      <div ref={viewportRef} data-light-app-viewport={app.id} className="relative min-h-0 flex-1 bg-background">
        {guarding && overlaySnapshotUrl && (
          <img
            src={overlaySnapshotUrl}
            alt=""
            className="pointer-events-none absolute inset-0 h-full w-full object-cover"
          />
        )}
      </div>

      <Dialog open={logsOpen} onOpenChange={(open) => { if (!open) setLogsOpen(false); }}>
        <DialogContent className="flex max-h-[75dvh] max-w-2xl flex-col overflow-hidden">
          <DialogHeader>
            <DialogTitle className="text-[15px] font-semibold">运行日志 · {app.name}</DialogTitle>
            <DialogDescription>最近最多 80 行输出；日志只保存在当前运行进程内。</DialogDescription>
          </DialogHeader>
          <DialogBody className="flex-1 overflow-auto">
            {logsLoading && logs.length === 0 ? (
              <p className="py-8 text-center text-xs text-muted-foreground">正在读取日志…</p>
            ) : logs.length === 0 ? (
              <p className="py-8 text-center text-xs text-muted-foreground">还没有运行日志。</p>
            ) : (
              <pre className="rounded-lg border border-border bg-surface-recessed p-3 font-mono text-[11px] leading-relaxed whitespace-pre-wrap break-all">
                {logs.join("\n")}
              </pre>
            )}
          </DialogBody>
          <DialogFooter className="border-t border-border pt-3">
            <Button size="sm" variant="ghost" disabled={logsLoading} onClick={() => void loadLogs()}>
              <RefreshCw className={logsLoading ? "size-3.5 animate-spin motion-reduce:animate-none" : "size-3.5"} />
              刷新
            </Button>
            <Button size="sm" variant="outline" onClick={() => setLogsOpen(false)}>
              关闭
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
